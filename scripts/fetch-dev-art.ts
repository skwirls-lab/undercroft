/**
 * Download real card images for development mock mode.
 *
 *   npm run dev:art
 *
 * Collects every card name the mock data uses (the pocket card database, the mock game's
 * boards, hands and graveyards), asks Scryfall for them in batches, and saves a full-card
 * scan and an art crop per face into public/dev-art with an index the app reads in mock mode
 * (src/dev/artPack.ts). The folder is ignored by git. Needs network access to
 * api.scryfall.com and cards.scryfall.io; uses curl so it honours the machine's proxy.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MOCK_CARDS } from '../src/dev/mockCards';
import { buildMockGame } from '../src/dev/mockGame';

const OUT = join(process.cwd(), 'public', 'dev-art');
const UA = 'UndercroftDevArt/1.0';
/** Named in the mock data on purpose as a card the database does not know. */
const LEAVE_MISSING = new Set(['Vivi Ornitier']);

function curl(args: string[]): Buffer {
  return execFileSync('curl', ['-sS', '--fail', '-m', '60', '-H', `User-Agent: ${UA}`, ...args], { maxBuffer: 64 * 1024 * 1024 });
}

const names = new Set<string>();
for (const c of MOCK_CARDS) names.add(c.name);
for (const game of [buildMockGame(), buildMockGame({ showcase: true })]) {
  for (const p of game.players) {
    for (const zone of [p.battlefield, p.hand, p.graveyard, p.exile, p.command]) {
      for (const c of zone ?? []) if (c.name && c.name !== '?' && !c.isToken) names.add(c.name);
    }
  }
  for (const s of game.stack ?? []) if (s.cardName) names.add(s.cardName);
}
for (const n of LEAVE_MISSING) names.delete(n);
// Basic lands and anything else the prompts name.
for (const n of process.argv.slice(2)) names.add(n);

const wanted = [...names].sort();
console.log(`${wanted.length} card names`);
mkdirSync(OUT, { recursive: true });

type Raw = Record<string, unknown>;
const cards: Raw[] = [];
const notFound: string[] = [];
for (let i = 0; i < wanted.length; i += 75) {
  const batch = wanted.slice(i, i + 75);
  const body = JSON.stringify({ identifiers: batch.map((name) => ({ name })) });
  const res = JSON.parse(curl(['-H', 'Content-Type: application/json', '-H', 'Accept: application/json', '-d', body, 'https://api.scryfall.com/cards/collection']).toString()) as { data: Raw[]; not_found: Array<{ name: string }> };
  cards.push(...res.data);
  notFound.push(...res.not_found.map((n) => n.name));
  execFileSync('sleep', ['0.2']);
}

/**
 * Scryfall's default printing is often the newest one, which for a staple can be a crossover
 * or a showcase treatment (Cultivate came back as a Star Trek card). Screens meant to be
 * looked at want the card as most players know it: an ordinary frame from an ordinary set.
 */
function isOddPrinting(card: Raw): boolean {
  const effects = (card.frame_effects as string[] | undefined) ?? [];
  const promos = (card.promo_types as string[] | undefined) ?? [];
  return (
    promos.includes('universesbeyond') ||
    ['masterpiece', 'funny', 'memorabilia', 'promo', 'box'].includes(card.set_type as string) ||
    card.security_stamp === 'triangle' ||
    card.set === 'sld' ||
    card.promo === true ||
    card.border_color === 'borderless' ||
    card.full_art === true ||
    card.textless === true ||
    effects.some((e) => ['showcase', 'extendedart', 'etched', 'inverted'].includes(e))
  );
}

function ordinaryPrinting(card: Raw): Raw {
  if (!isOddPrinting(card)) return card;
  // Every paper printing, newest first; the judging is done here, not in the query, so it
  // cannot drift from isOddPrinting.
  const q = `!"${card.name}" game:paper lang:en`;
  try {
    const res = JSON.parse(curl(['-H', 'Accept: application/json', '-G', '--data-urlencode', `q=${q}`, '--data-urlencode', 'unique=prints', '--data-urlencode', 'order=released', '--data-urlencode', 'dir=desc', 'https://api.scryfall.com/cards/search']).toString()) as { data?: Raw[] };
    execFileSync('sleep', ['0.12']);
    const ordinary = (res.data ?? []).filter((c) => !isOddPrinting(c));
    const pick = ordinary.find((c) => c.image_status === 'highres_scan') ?? ordinary[0];
    if (pick) { swapped.push(`${card.name} (${card.set} → ${pick.set})`); return pick; }
  } catch {
    // No ordinary printing exists (a card only ever printed as a crossover): keep what we have.
  }
  return card;
}
const swapped: string[] = [];

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Save the scan and the art crop for one set of image URIs; return URIs that point at the copies. */
function localise(uris: Record<string, string> | undefined, base: string): Record<string, string> | undefined {
  if (!uris) return undefined;
  const full = `${base}.jpg`;
  const art = `${base}-art.jpg`;
  if (!existsSync(join(OUT, full))) writeFileSync(join(OUT, full), curl([uris.large ?? uris.normal]));
  if (!existsSync(join(OUT, art))) writeFileSync(join(OUT, art), curl([uris.art_crop]));
  const f = `/dev-art/${full}`;
  return { small: f, normal: f, large: f, png: f, border_crop: f, art_crop: `/dev-art/${art}` };
}

const index: Record<string, Raw> = {};
for (const original of cards) {
  const card = ordinaryPrinting(original);
  const name = card.name as string;
  const base = slug(name);
  const out: Raw = { ...card, image_uris: localise(card.image_uris as Record<string, string> | undefined, base) };
  if (Array.isArray(card.card_faces)) {
    out.card_faces = (card.card_faces as Raw[]).map((face, i) => ({ ...face, image_uris: localise(face.image_uris as Record<string, string> | undefined, `${base}-face${i}`) }));
  }
  // The mock data names a double-faced card by its front face as well as its full name.
  index[name] = out;
  const front = name.split(' // ')[0];
  if (front !== name && wanted.includes(front)) index[front] = out;
  process.stdout.write('.');
}
writeFileSync(join(OUT, 'index.json'), JSON.stringify(index));
console.log(`\n${Object.keys(index).length} cards saved to public/dev-art`);
if (notFound.length) console.log(`not found on Scryfall: ${notFound.join(', ')}`);
if (swapped.length) console.log(`ordinary printings chosen for: ${swapped.join(', ')}`);
