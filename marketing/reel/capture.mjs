// Capture real app screens for the ad. Phone screens at 3x so they stay sharp when zoomed.
// Run from this folder with the app serving mock mode on :3100 (see README.md).
//   node capture.mjs [--only=prefix]
import { mkdirSync, existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { chromium } from 'playwright';
const BASE = 'http://localhost:3100';
const only = (process.argv.find((a) => a.startsWith('--only=')) ?? '').replace('--only=', '');
const P = { tag: 'p', width: 390, height: 844, mobile: true, dsf: 3 };
const D = { tag: 'd', width: 1440, height: 900, mobile: false, dsf: 2 };
const T = { tag: 't', width: 820, height: 1180, mobile: true, dsf: 2 };
const SHOTS = [
  { name: 'landing', vp: P, path: '/', signedOut: true },
  { name: 'dashboard', vp: P, path: '/' },
  { name: 'decks', vp: P, path: '/decks' },
  { name: 'deck', vp: P, path: '/decks/mock-atraxa', rects: { check: '[data-dev-check]' } },
  { name: 'deck-check', vp: P, path: '/decks/mock-atraxa', click: '[data-dev-check]' },
  { name: 'deck-archivist', vp: P, path: '/decks/mock-atraxa?archivist=improve', wait: 5000 },
  { name: 'deck-swaps', vp: P, path: '/decks/mock-atraxa?archivist=swaps', wait: 3000 },
  { name: 'deck-strategy', vp: P, path: '/decks/mock-atraxa?archivist=strategy', wait: 6500 },
  { name: 'setup', vp: P, path: '/game?deck=mock-atraxa', rects: { seat: '[data-dev-seat="0"]' } },
  { name: 'setup-opponent', vp: P, path: '/game?deck=mock-atraxa', click: '[data-dev-seat="0"]' },
  { name: 'board', vp: P, path: '/dev/board?showcase=1&emptystack=1' },
  { name: 'board-me', vp: P, path: '/dev/board?showcase=1&open=me&emptystack=1', rects: { jace: '[data-card-name="Jace, the Mind Sculptor"]' } },
  { name: 'board-opp', vp: P, path: '/dev/board?showcase=1&open=ai-2&emptystack=1' },
  { name: 'board-pw', vp: P, path: '/dev/board?showcase=1&open=me&emptystack=1', click: '[data-card-name="Jace, the Mind Sculptor"]', rects: { loyalty: '[data-dev-card-action]' } },
  { name: 'board-pw-abilities', vp: P, path: '/dev/board?showcase=1&open=me&emptystack=1', clicks: ['[data-card-name="Jace, the Mind Sculptor"]', '[data-dev-card-action]'] },
  { name: 'prompt-mana', vp: P, path: '/dev/board?showcase=1&choice=mana' },
  { name: 'prompt-attackers', vp: P, path: '/dev/board?showcase=1&choice=attackers' },
  { name: 'prompt-targets', vp: P, path: '/dev/board?showcase=1&choice=targets' },
  { name: 'board-archivist', vp: P, path: '/dev/board?showcase=1&archivist=advice', wait: 5000 },
  { name: 'learn', vp: P, path: '/learn' },
  { name: 'learn-turn', vp: P, path: '/learn/the-turn' },
  { name: 'learn-stack', vp: P, path: '/learn/the-stack', scrollTo: '#stack' },
  { name: 'learn-quiz', vp: P, path: '/learn/commander', scrollTo: '#quiz', click: '[data-dev-quiz-choice]:nth-of-type(2)' },
  { name: 'history', vp: P, path: '/history' },
  { name: 'board', vp: D, path: '/dev/board?showcase=1&emptystack=1' },
  { name: 'board-me', vp: D, path: '/dev/board?showcase=1&open=me&emptystack=1' },
  { name: 'deck', vp: D, path: '/decks/mock-atraxa' },
  { name: 'board-me', vp: T, path: '/dev/board?showcase=1&open=me&emptystack=1' },
];
mkdirSync('src', { recursive: true });
const meta = existsSync('src/meta.json') ? JSON.parse(readFileSync('src/meta.json', 'utf8')) : {};
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/opt/pw-browsers/chromium' });
for (const s of SHOTS) {
  const id = `${s.name}-${s.vp.tag}`;
  if (only && !id.startsWith(only)) continue;
  const ctx = await browser.newContext({ viewport: { width: s.vp.width, height: s.vp.height }, isMobile: s.vp.mobile, hasTouch: s.vp.mobile, deviceScaleFactor: s.vp.dsf });
  const page = await ctx.newPage();
  const url = BASE + s.path + (s.signedOut ? (s.path.includes('?') ? '&' : '?') + 'signedOut=1' : '');
  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
    await page.waitForTimeout(1200);
    if (s.click) { await page.locator(s.click).first().click(); await page.waitForTimeout(700); }
    for (const sel of s.clicks ?? []) { await page.locator(sel).first().click(); await page.waitForTimeout(700); }
    if (s.scrollTo) { await page.locator(s.scrollTo).first().scrollIntoViewIfNeeded(); await page.waitForTimeout(400); }
    if (s.wait) await page.waitForTimeout(s.wait);
    // Hide the Next.js dev badge so it never shows in footage.
    await page.addStyleTag({ content: 'nextjs-portal, [data-nextjs-toast], #__next-build-watcher { display: none !important; }' });
    await page.screenshot({ path: `src/${id}.png` });
    for (const [key, sel] of Object.entries(s.rects ?? {})) {
      const box = await page.locator(sel).first().boundingBox().catch(() => null);
      if (box) meta[`${id}:${key}`] = { x: (box.x + box.width / 2) / s.vp.width, y: (box.y + box.height / 2) / s.vp.height };
    }
    console.log('ok  ', id);
  } catch (e) { console.log('FAIL', id, e.message.split('\n')[0]); }
  await ctx.close();
}
writeFileSync('src/meta.json', JSON.stringify(meta, null, 1));
// The five scans fanned across the end card.
mkdirSync('src/cards', { recursive: true });
for (const c of ['atraxa-praetors-voice', 'jace-the-mind-sculptor', 'sol-ring', 'counterspell', 'doubling-season']) {
  const from = `../../public/dev-art/${c}.jpg`;
  if (existsSync(from)) copyFileSync(from, `src/cards/${c}.jpg`);
}
await browser.close();
