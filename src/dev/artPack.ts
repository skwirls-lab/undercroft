import type { ScryfallCardRecord } from '@/lib/cardTypes';

/**
 * Real card images for development mock mode.
 *
 * Mock mode has no Firestore, so the board showed art-less faces and the deck pages painted
 * placeholder rectangles. That is fine for layout work and useless for anything a person will
 * look at: a screenshot for a release note, footage for an ad. `npm run dev:art` downloads the
 * Scryfall images for every card the mock data names into public/dev-art (ignored by git: the
 * art is Wizards', not ours to commit) and writes an index; this reads the index. Without the
 * folder everything behaves as before.
 */

let pack: Promise<Map<string, ScryfallCardRecord>> | null = null;

export function loadDevArtPack(): Promise<Map<string, ScryfallCardRecord>> {
  pack ??= (async () => {
    const out = new Map<string, ScryfallCardRecord>();
    try {
      const res = await fetch('/dev-art/index.json', { cache: 'no-store' });
      if (!res.ok) return out;
      const raw = (await res.json()) as Record<string, Record<string, unknown>>;
      const { recordFromScryfall } = await import('@/lib/firebase/cards');
      for (const [name, card] of Object.entries(raw)) {
        const rec = recordFromScryfall(card);
        if (rec) out.set(name, rec);
      }
    } catch {
      // No pack fetched: mock mode keeps its placeholders.
    }
    return out;
  })();
  return pack;
}
