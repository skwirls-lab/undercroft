// Render stills at given times (seconds) into one contact sheet, for review.
//   node stills.mjs 0.5 1.5 2.5 ...
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';
const times = process.argv.slice(2).filter((a) => !a.startsWith('--')).map(Number);
const tag = (process.argv.find((a) => a.startsWith('--tag=')) ?? '--tag=a').slice(6);
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/opt/pw-browsers/chromium' });
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
await page.goto('http://localhost:3200/ad.html');
await page.evaluate(() => window.ready);
const names = [];
for (const t of times) {
  await page.evaluate((t) => window.setTime(t), t);
  const f = `out/still-${tag}-${String(t).replace('.', '_')}.jpg`;
  await page.screenshot({ path: f, type: 'jpeg', quality: 88 });
  names.push([t, f]);
}
const html = `<body style="margin:0;background:#333;display:flex;flex-wrap:wrap;gap:6px;padding:6px;font:13px sans-serif;color:#fff">${names.map(([t, f]) => `<div style="width:270px"><div>t=${t}s</div><img src="http://localhost:3200/${f}" style="width:270px;display:block"></div>`).join('')}</body>`;
writeFileSync('out/_stills.html', html);
const cols = Math.min(5, names.length);
const sheet = await browser.newPage({ viewport: { width: cols * 276 + 12, height: Math.ceil(names.length / cols) * 500 + 12 } });
await sheet.goto('http://localhost:3200/out/_stills.html');
await sheet.waitForTimeout(400);
await sheet.screenshot({ path: `out/stills-${tag}.png` });
await browser.close();
console.log('ok', names.length);
