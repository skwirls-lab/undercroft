/**
 * forgeGameStore — Zustand store that bridges the Forge server protocol
 * to our existing React UI components.
 *
 * This replaces the local gameStore's engine usage with WebSocket calls.
 * The UI components (GameBoard, PlayerField, Hand, etc.) remain unchanged —
 * they read the same state shape and dispatch the same actions.
 */

import { create } from 'zustand';
import { debugLog } from '@/lib/debug';
import {
  sfxCastSpell, sfxPlayCard, sfxDamage, sfxLifeGain, sfxTurnStart, sfxGameOver,
} from '@/lib/audio';
import {
  ForgeGameClient,
  ForgeGameState,
  ForgeChoiceRequest,
  ForgeGameEvent,
  ForgeCard,
  ForgePlayer,
  ConnectionStatus,
} from '@/lib/forgeClient';
import { adaptForgeState } from '@/lib/forgeStateAdapter';
import { synthesizeGameEvents } from '@/lib/gameEventSynth';
import { useGameStore } from '@/store/gameStore';
import type { GameAction, GameState, CardData, CardInstance } from '@/lib/gameTypes';
import { parseServerError, type ServerError } from '@/lib/serverErrors';
import type { GameOverPayload } from '@/lib/forgeClient';
import { buildMatchRecord, type MatchMeta } from '@/lib/matchHistory';
import { useMatchHistoryStore } from '@/store/matchHistoryStore';
import type { ScryfallCardRecord } from '@/lib/cardTypes';

// ===================================================================
// Image URL cache — persists for the game session so we don't
// re-fetch Firestore for the same card name on every state update
// ===================================================================
const imageUrisCache = new Map<string, CardData['imageUris'] | null>();

/**
 * The art a card record carries, wherever Scryfall put it. A double-faced or modal card
 * (transform, MDFC, "The Emperor of Palamecia") has no top-level `image_uris`: each face has
 * its own, and the front face is the one to show. Reading only the top level left every such
 * card as a blank slab on the board and in prompts.
 */
function toImageUris(card: ScryfallCardRecord | null | undefined): CardData['imageUris'] | null {
  const uris = card?.image_uris ?? card?.card_faces?.[0]?.image_uris;
  if (!uris) return null;
  return {
    artCrop: uris.art_crop || undefined,
    normal: uris.normal || undefined,
    small: uris.small || undefined,
    large: uris.large || undefined,
  };
}

/** Exported for the dev board, which seeds a state by hand and still wants its cards to have art. */
export async function enrichAndUpdateImages(adapted: GameState) {
  const namesToFetch: string[] = [];
  for (const [, instance] of adapted.cardInstances) {
    const name = instance.cardData.name;
    if (!name || name === '???' || imageUrisCache.has(name)) continue;
    namesToFetch.push(name);
  }
  // Also collect names from stack items that may not exist as card instances
  for (const si of adapted.stack) {
    const name = si.cardData?.name;
    if (name && name !== '???' && !imageUrisCache.has(name)) {
      namesToFetch.push(name);
    }
  }

  const uniqueNames = [...new Set(namesToFetch)];
  if (uniqueNames.length > 0) {
    try {
      const { resolveCardNames } = await import('@/lib/firebase/cards');
      const resolved = await resolveCardNames(uniqueNames);

      for (const [name, card] of resolved) {
        imageUrisCache.set(name, toImageUris(card));
      }
    } catch (err) {
      console.error('[ForgeGameStore] Failed to fetch card images:', err);
      return;
    }
  }

  // Enrich card instances that are still missing imageUris
  const enrichedInstances = new Map(adapted.cardInstances);
  let anyChanged = false;

  for (const [id, instance] of enrichedInstances) {
    const name = instance.cardData.name;
    const cachedUris = imageUrisCache.get(name);
    if (cachedUris !== undefined && !instance.cardData.imageUris) {
      enrichedInstances.set(id, {
        ...instance,
        cardData: { ...instance.cardData, imageUris: cachedUris ?? undefined },
      });
      anyChanged = true;
    }
  }

  // Enrich stack items that are missing imageUris
  const enrichedStack = adapted.stack.map((si) => {
    if (!si.cardData || si.cardData.imageUris) return si;
    const cachedUris = imageUrisCache.get(si.cardData.name);
    if (cachedUris !== undefined) {
      anyChanged = true;
      return { ...si, cardData: { ...si.cardData, imageUris: cachedUris ?? undefined } };
    }
    return si;
  });

  if (anyChanged) {
    useGameStore.getState().setForgeState({ ...adapted, cardInstances: enrichedInstances, stack: enrichedStack });
  }
}

/**
 * Art for cards the client knows only by name — prompt options from the library, mostly.
 * Shares the session cache with the state enrichment above, so a card seen on the
 * battlefield later costs nothing to show in a tutor prompt, and vice versa.
 */
export async function prefetchImageUris(names: string[]): Promise<Map<string, CardData['imageUris'] | undefined>> {
  const wanted = [...new Set(names.filter((n) => n && n !== '???'))];
  const missing = wanted.filter((n) => !imageUrisCache.has(n));
  if (missing.length > 0) {
    try {
      const { resolveCardNames } = await import('@/lib/firebase/cards');
      const resolved = await resolveCardNames(missing);
      for (const [name, card] of resolved) {
        imageUrisCache.set(name, toImageUris(card));
      }
    } catch (err) {
      console.error('[ForgeGameStore] Failed to fetch prompt card images:', err);
    }
  }
  const out = new Map<string, CardData['imageUris'] | undefined>();
  for (const n of wanted) out.set(n, imageUrisCache.get(n) ?? undefined);
  return out;
}

/** The signed-in player's Firebase ID token, or undefined (dev mock, signed out, or offline). */
async function currentIdToken(): Promise<string | undefined> {
  try {
    const { isDevMock } = await import('@/lib/devMock');
    if (isDevMock()) return undefined;
    const { getFirebaseAuth } = await import('@/lib/firebase/config');
    return (await getFirebaseAuth()?.currentUser?.getIdToken()) ?? undefined;
  } catch (err) {
    console.warn('[ForgeGameStore] could not get a sign-in token:', err);
    return undefined;
  }
}

/** One card's competing legal plays, awaiting a local pick. */
export interface PendingAbilitySelection {
  cardInstanceId: string;
  cardName: string;
  actions: GameAction[];
  /** The card itself, when the chooser should show it (a planeswalker's loyalty abilities). */
  card?: CardInstance;
}

// Re-use existing UI types where possible
export interface ForgeGameStoreState {
  // Connection
  connectionStatus: ConnectionStatus;
  client: ForgeGameClient | null;
  /** A server error the player has to be told about (full, not signed in, game crashed). */
  serverError: ServerError | null;

  // Game state (mapped from Forge server)
  gameState: ForgeGameState | null;
  pendingChoice: ForgeChoiceRequest | null;
  gameEvents: ForgeGameEvent[];
  /** True once the server has sent a described event; the client then stops diffing snapshots for the log. */
  richLog: boolean;
  /** The server's account of the finished game: turns and every seat's outcome. */
  gameOverDetails: GameOverPayload | null;
  /** What the setup screen knew about this match's decks; the record is built from it. */
  matchMeta: MatchMeta | null;
  matchId: string | null;
  matchStartedAt: number | null;
  /** True once this match has been written to the history, so leaving cannot write it twice. */
  matchRecorded: boolean;
  setMatchMeta: (meta: MatchMeta | null) => void;
  /** Build and store the match record. `abandoned` when the player left before the end. */
  recordMatch: (abandoned: boolean) => void;
  isGameOver: boolean;
  winner: string | null;

  /**
   * Client-side disambiguation when one card has several legal plays (kicker, Adventure,
   * MDFC, flashback, cycling, split cards, alternate costs). The server sends one legalPlay
   * per mode, all sharing a cardInstanceId and differing only by forgeAbilityIndex; without
   * this the click handlers took cardActions[0] and the other modes were unreachable.
   * Purely local - it is resolved into a normal performAction, never sent to the server.
   */
  pendingAbilitySelection: PendingAbilitySelection | null;

  /**
   * True from the moment we answer the server until it pushes the next state or prompt.
   * Every interaction in this client is a round-trip to the Forge engine, so without this
   * the UI goes completely inert after a tap — no spinner, no disabled state, and nothing
   * preventing a double-submit.
   */
  isAwaitingServer: boolean;

  /** The last start_game arguments, kept so `rematch()` can replay the same matchup. */
  lastStartPayload: {
    deckList: string[];
    commander?: string;
    playerName?: string;
    aiCount?: number;
    aiDecks?: Array<{ deckList: string[]; commander?: string; name?: string }>;
  } | null;

  // Actions
  connect: (serverUrl: string) => Promise<void>;
  disconnect: () => void;
  startGame: (deckList: string[], commander?: string, playerName?: string, aiCount?: number, aiDecks?: Array<{ deckList: string[]; commander?: string; name?: string }>) => void;
  respondToChoice: (requestId: string, payload: Record<string, unknown>) => void;
  concede: () => void;
  setPendingAbilitySelection: (selection: PendingAbilitySelection | null) => void;
  setAwaitingServer: (awaiting: boolean) => void;
  /**
   * Replay the last start_game payload on the same connection.
   * The server tears down the existing GameSession and starts fresh (ForgeServer
   * .handleStartGame), so this is a genuine rematch with the same decks rather than a
   * round trip back through deck selection.
   */
  rematch: () => void;
  canRematch: () => boolean;

  // Helpers
  getHumanPlayer: () => ForgePlayer | null;
  getAIPlayer: () => ForgePlayer | null;
}

/**
 * Map state-diff events onto sound effects.
 *
 * Deliberately sparse: a Commander board can produce a dozen events in one state push, and
 * playing a sound for each turns a board wipe into noise. Only one sound per category per
 * push, and only the categories a player actually wants feedback on.
 */
function playSfxForEvents(events: ForgeGameEvent[], isHumanTurn: boolean): void {
  const played = { cast: false, play: false, damage: false, gain: false, turn: false, over: false };

  for (const e of events) {
    const type = (e as { eventType?: string }).eventType;
    switch (type) {
      case 'SPELL_CAST':
        if (!played.cast) { sfxCastSpell(); played.cast = true; }
        break;
      case 'CARD_PLAYED':
        if (!played.play) { sfxPlayCard(); played.play = true; }
        break;
      case 'CARD_DESTROYED':
        if (!played.damage) { sfxDamage(); played.damage = true; }
        break;
      case 'LIFE_CHANGED': {
        const delta = (e as { delta?: number }).delta ?? 0;
        if (delta < 0 && !played.damage) { sfxDamage(); played.damage = true; }
        else if (delta > 0 && !played.gain) { sfxLifeGain(); played.gain = true; }
        break;
      }
      case 'TURN_STARTED':
        // Only chime when it becomes the human's turn, not on every AI turn.
        if (!played.turn && isHumanTurn) { sfxTurnStart(); played.turn = true; }
        break;
      case 'GAME_OVER':
        if (!played.over) { sfxGameOver(); played.over = true; }
        break;
    }
  }
}

export const useForgeGameStore = create<ForgeGameStoreState>((set, get) => ({
  // Initial state
  connectionStatus: 'disconnected',
  client: null,
  serverError: null,
  gameState: null,
  pendingChoice: null,
  pendingAbilitySelection: null,
  isAwaitingServer: false,
  lastStartPayload: null,
  gameEvents: [],
  richLog: false,
  gameOverDetails: null,
  matchMeta: null,
  matchId: null,
  matchStartedAt: null,
  matchRecorded: false,
  isGameOver: false,
  winner: null,

  setMatchMeta: (meta) => set({ matchMeta: meta }),

  recordMatch: (abandoned) => {
    const s = get();
    if (s.matchRecorded || !s.matchId || !s.matchStartedAt) return;
    // Nothing happened yet: a game left at the mulligan is not a match.
    const turn = s.gameState?.turn.turnNumber ?? 0;
    if (abandoned && turn < 1) return;
    const youName = s.gameState?.players.find((p) => !p.isAI)?.name ?? s.lastStartPayload?.playerName ?? 'Player';
    const record = buildMatchRecord({
      id: s.matchId,
      startedAt: s.matchStartedAt,
      endedAt: Date.now(),
      meta: s.matchMeta,
      youName,
      state: s.gameState,
      events: s.gameEvents,
      outcome: s.gameOverDetails,
      abandoned,
    });
    set({ matchRecorded: true });
    void useMatchHistoryStore.getState().record(record);
  },

  connect: async (serverUrl: string) => {
    const client = new ForgeGameClient(serverUrl, {
      onConnectionChange: (status) => {
        set({ connectionStatus: status });
      },

      onGameState: (state) => {
        const prevState = get().gameState;
        set({ gameState: state, isAwaitingServer: false });

        // Log lines used to be derived by diffing snapshots (gameEventSynth.ts). A server
        // that describes its own events makes that redundant — and wrong, since a diff can
        // only say that life changed, never why. Once one described event has arrived the
        // diff is only used for the opening line.
        const humanId = state.players.find((p) => !p.isAI)?.id;
        const syntheticEvents = get().richLog && prevState ? [] : synthesizeGameEvents(prevState, state);
        if (syntheticEvents.length > 0) {
          set((prev) => ({ gameEvents: [...prev.gameEvents.slice(-190), ...syntheticEvents] }));
          playSfxForEvents(syntheticEvents, humanId != null && state.turn.activePlayerId === humanId);
        }

        // Push adapted state into the main gameStore so existing UI components work
        const adapted = adaptForgeState(state);
        useGameStore.getState().setForgeState(adapted);
        // Async: enrich card instances with Scryfall artwork (cached after first fetch)
        enrichAndUpdateImages(adapted);
        // Diagnostic: trace zone contents
        for (const p of adapted.players) {
          const hand = adapted.zones.get(`${p.id}:hand`);
          const bf = adapted.zones.get(`${p.id}:battlefield`);
          const gy = adapted.zones.get(`${p.id}:graveyard`);
          const cmd = adapted.zones.get(`${p.id}:command`);
          debugLog(`[Forge] game_state zones for ${p.name} (${p.id}): hand=${hand?.cards.length ?? 0}, bf=${bf?.cards.length ?? 0}, gy=${gy?.cards.length ?? 0}, cmd=${cmd?.cards.length ?? 0}, life=${p.life}`);
          if (bf && bf.cards.length > 0) {
            debugLog(`[Forge]   battlefield:`, bf.cards.map(id => {
              const c = adapted.cardInstances.get(id);
              return c ? `${id}(${c.cardData.name}, tapped=${c.tapped})` : id;
            }));
          }
        }
        if (adapted.stack.length > 0) {
          debugLog(`[Forge] stack:`, adapted.stack.map(s => s.cardData?.name ?? s.id));
        }
      },

      onChoiceRequest: (choice) => {
        if (choice.choiceType === 'choose_action') {
          // Convert Forge legalPlays → synthetic GameActions for GameBoard
          const gs = useGameStore.getState();
          const gameState = gs.gameState;
          const data = choice.data as Record<string, unknown>;
          const legalPlays = (data.legalPlays || []) as Array<{
            index: number; description: string; cardName?: string;
            cardId?: number; isSpell?: boolean; isAbility?: boolean;
          }>;
          const canPass = data.canPassPriority as boolean;
          const isMainPhase = data.isMainPhase as boolean;

          // Auto-pass: skip non-main phases / opponent turns when enabled
          if (gs.autoPassUntilNextTurn && canPass) {
            const isMyTurn = gameState?.turn.activePlayerId === 'player-human';
            if (isMainPhase && isMyTurn) {
              useGameStore.getState().setAutoPass(false);
            } else {
              get().client?.sendChoiceResponse(choice.requestId, { pass: true });
              return;
            }
          }

          const actions: GameAction[] = [];
          for (const play of legalPlays) {
            if (play.cardId == null) continue;
            const instanceId = `forge-${play.cardId}`;
            const card = gameState?.cardInstances.get(instanceId);

            let actionType: string;
            if (!card) {
              debugLog(`[Forge] action for ${play.cardName}(${instanceId}): card NOT FOUND in gameState`);
              actionType = play.isSpell ? 'CAST_SPELL' : 'ACTIVATE_ABILITY';
            } else if (card.zone === 'hand') {
              actionType = card.cardData.typeLine?.toLowerCase().includes('land')
                ? 'PLAY_LAND' : 'CAST_SPELL';
            } else if (card.zone === 'battlefield') {
              // NOTE: Mana abilities (TAP_FOR_MANA) are NOT sent from the backend anymore.
              // They are handled separately during mana payment flow.
              // All battlefield abilities from legalPlays are now activated abilities.
              actionType = 'ACTIVATE_ABILITY';
            } else if (card.zone === 'command') {
              actionType = 'CAST_SPELL';
            } else {
              actionType = 'ACTIVATE_ABILITY';
            }

            const payload: Record<string, unknown> = {
              cardInstanceId: instanceId,
              forgeAbilityIndex: play.index,
              // Used to label each option when one card has several legal plays.
              forgeDescription: play.description,
            };
            if (actionType === 'ACTIVATE_ABILITY') payload.ability = 'forge_activated';
            if (card?.zone === 'command') payload.fromZone = 'command';

            actions.push({
              type: actionType as GameAction['type'],
              playerId: 'player-human',
              payload,
              timestamp: Date.now(),
            });
          }

          // Synthetic PASS_PRIORITY so GameBoard's Pass button works
          if (canPass) {
            actions.push({
              type: 'PASS_PRIORITY',
              playerId: 'player-human',
              payload: {},
              timestamp: Date.now(),
            });
          }

          // Push to gameStore — GameBoard will highlight cards & wire clicks
          const respondFn = (rid: string, p: Record<string, unknown>) => {
            debugLog('[Forge] respondFn called', { rid, payload: p, hasClient: !!get().client });
            get().client?.sendChoiceResponse(rid, p);
          };
          debugLog('[Forge] setForgeLegalActions', {
            requestId: choice.requestId,
            actionCount: actions.length,
            actionTypes: actions.map(a => `${a.type}:${a.payload.cardInstanceId}`),
          });
          useGameStore.getState().setForgeLegalActions(actions, choice.requestId, respondFn);
          set({ pendingChoice: null, pendingAbilitySelection: null, isAwaitingServer: false });
        } else {
          // Non-action choices: show overlay, clear forge legal actions
          debugLog('[Forge] non-action choice received', {
            choiceType: choice.choiceType,
            requestId: choice.requestId,
            dataKeys: Object.keys(choice.data || {}),
            data: choice.data,
          });
          useGameStore.getState().clearForgeLegalActions();
          set({ pendingChoice: choice, pendingAbilitySelection: null, isAwaitingServer: false });
        }
      },

      onGameEvent: (event) => {
        // Stamp the turn so the log can be grouped and "since my last turn" filtered.
        const turn = event.turn ?? get().gameState?.turn.turnNumber ?? 0;
        const stamped = { ...event, turn };
        set((prev) => ({
          richLog: prev.richLog || event.rich === true,
          gameEvents: [...prev.gameEvents.slice(-399), stamped],
        }));
        if (event.rich) {
          const gs = get().gameState;
          const humanId = gs?.players.find((p) => !p.isAI)?.id;
          playSfxForEvents([stamped], humanId != null && gs?.turn.activePlayerId === humanId);
        }
      },

      onGameOver: (payload) => {
        sfxGameOver();
        set({
          isGameOver: true,
          winner: payload.winner,
          gameOverDetails: payload,
          pendingChoice: null,
          isAwaitingServer: false,
        });
        get().recordMatch(false);
      },

      onError: (message, payload) => {
        console.error('[ForgeGameStore] Server error:', message);
        const serverError = parseServerError(payload);
        if (!serverError) {
          set({ isAwaitingServer: false });
          return;
        }
        // The game is over as far as the server is concerned: nothing is waiting on a
        // decision, and a game that was under way goes into the history as left.
        if (serverError.code === 'game_crashed' && get().gameState && !get().isGameOver) get().recordMatch(true);
        set({ serverError, pendingChoice: null, pendingAbilitySelection: null, isAwaitingServer: false });
      },
    });

    set({ client });
    await client.connect();
  },

  disconnect: () => {
    const { client, gameState, isGameOver } = get();
    // Walking away from a running game still leaves a line in the history.
    if (gameState && !isGameOver) get().recordMatch(true);
    client?.disconnect();
    imageUrisCache.clear();
    set({
      client: null,
      serverError: null,
      connectionStatus: 'disconnected',
      gameState: null,
      pendingChoice: null,
      isAwaitingServer: false,
      gameEvents: [],
      richLog: false,
      gameOverDetails: null,
      matchId: null,
      matchStartedAt: null,
      matchRecorded: false,
      isGameOver: false,
      winner: null,
    });
  },

  startGame: (deckList, commander, playerName, aiCount, aiDecks) => {
    const { client, gameState, isGameOver } = get();
    if (client) {
      // A rematch from a running game abandons the running one.
      if (gameState && !isGameOver) get().recordMatch(true);
      set({
        matchId: `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        matchStartedAt: Date.now(),
        matchRecorded: false,
        gameState: null,
        pendingChoice: null,
        pendingAbilitySelection: null,
        isAwaitingServer: false,
        gameEvents: [],
        richLog: false,
        gameOverDetails: null,
        isGameOver: false,
        winner: null,
        serverError: null,
        // Remembered so a rematch can replay the exact same matchup.
        lastStartPayload: { deckList, commander, playerName, aiCount, aiDecks },
      });
      // Put the main game store into forge mode so existing UI components render correctly
      useGameStore.getState().enterForgeMode();
      // The game server only starts games for signed-in players; the token is the proof.
      // Fetched fresh each time (Firebase renews it when it is close to expiring).
      void currentIdToken().then((idToken) => {
        if (get().client !== client) return; // left before the token came back
        client.startGame(deckList, commander, playerName, aiCount, aiDecks, idToken);
      });
    }
  },

  canRematch: () => {
    const { client, lastStartPayload, connectionStatus } = get();
    return !!client && !!lastStartPayload && connectionStatus === 'connected';
  },

  rematch: () => {
    const { lastStartPayload } = get();
    if (!lastStartPayload) return;
    const { deckList, commander, playerName, aiCount, aiDecks } = lastStartPayload;
    get().startGame(deckList, commander, playerName, aiCount, aiDecks);
  },

  respondToChoice: (requestId, payload) => {
    const { client } = get();
    if (client) {
      // Clear the prompt and mark that we are waiting, so the priority bar can show its
      // spinner and in-flight panels can disable themselves against double-taps.
      set({ pendingChoice: null, isAwaitingServer: true });
      client.sendChoiceResponse(requestId, payload);
    }
  },

  setAwaitingServer: (awaiting) => set({ isAwaitingServer: awaiting }),

  setPendingAbilitySelection: (selection) => set({ pendingAbilitySelection: selection }),

  concede: () => {
    const { client } = get();
    client?.concede();
  },

  getHumanPlayer: () => {
    const { gameState } = get();
    return gameState?.players.find((p) => !p.isAI) ?? null;
  },

  getAIPlayer: () => {
    const { gameState } = get();
    return gameState?.players.find((p) => p.isAI) ?? null;
  },
}));

// ===================================================================
// Choice type → UI mapping helpers
// These functions help map Forge's choice requests to our existing
// UI components (SearchPicker, CombatControls, confirm dialogs, etc.)
// ===================================================================

export type UIChoiceType =
  | 'action_menu'      // Choose what to play (main priority prompt)
  | 'target_select'    // Choose targets for a spell/ability
  | 'card_select'      // Choose cards from a list (search, discard, sacrifice)
  | 'confirm'          // Yes/no confirmation
  | 'mulligan'         // Keep/mulligan hand
  | 'combat_attack'    // Declare attackers
  | 'combat_block'     // Declare blockers
  | 'damage_assign'    // Assign combat damage
  | 'scry'             // Scry top/bottom
  | 'type_select'      // Choose a card type/color
  | 'mode_select'      // Choose modes for a modal spell
  | 'unknown';

/** Map a Forge choice_request.choiceType to a UI category */
export function mapChoiceToUI(choiceType: string): UIChoiceType {
  switch (choiceType) {
    case 'choose_action':
      return 'action_menu';
    case 'choose_targets':
    case 'choose_single_entity':
      return 'target_select';
    case 'choose_cards':
    case 'choose_entities':
    case 'choose_permanents_sacrifice':
    case 'choose_permanents_destroy':
    case 'choose_discard':
    case 'choose_cards_zone':
    case 'choose_single_card_zone':
    case 'mulligan_tuck':
      return 'card_select';
    case 'confirm_action':
    case 'confirm_replacement':
    case 'play_trigger':
    case 'put_on_top':
      return 'confirm';
    case 'mulligan':
      return 'mulligan';
    case 'declare_attackers':
      return 'combat_attack';
    case 'declare_blockers':
      return 'combat_block';
    case 'assign_combat_damage':
      return 'damage_assign';
    case 'scry':
      return 'scry';
    case 'choose_type':
      return 'type_select';
    case 'choose_modes':
    case 'choose_ability':
    case 'choose_single_spell':
    case 'choose_spell_abilities':
      return 'mode_select';
    default:
      return 'unknown';
  }
}

/** Extract display-friendly prompt from a choice request */
export function getChoicePrompt(choice: ForgeChoiceRequest): string {
  const data = choice.data as Record<string, string>;
  return data.prompt || data.message || `Choose: ${choice.choiceType}`;
}

/** Extract card options from a choice request */
export function getChoiceCards(choice: ForgeChoiceRequest): ForgeCard[] {
  const data = choice.data as Record<string, unknown>;
  return (data.options || data.cards || data.hand || data.possibleAttackers || data.possibleBlockers || []) as ForgeCard[];
}
