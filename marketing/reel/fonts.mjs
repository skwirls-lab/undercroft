import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('fonts', { recursive: true });
import { chromium } from 'playwright';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/opt/pw-browsers/chromium' });
const page = await browser.newPage();
await page.goto('http://localhost:3100/?signedOut=1', { waitUntil: 'networkidle' });
const faces = await page.evaluate(() => {
  const out = [];
  for (const sheet of document.styleSheets) {
    let rules; try { rules = sheet.cssRules; } catch { continue; }
    for (const r of rules) if (r.constructor.name === 'CSSFontFaceRule') out.push({ href: sheet.href, family: r.style.getPropertyValue('font-family'), weight: r.style.getPropertyValue('font-weight'), style: r.style.getPropertyValue('font-style'), src: r.style.getPropertyValue('src'), range: r.style.getPropertyValue('unicode-range').slice(0, 40) });
  }
  return out;
});
const latin = faces.filter((f) => /U\+0-FF|U\+0000-00FF/i.test(f.range) && !/Fallback/.test(f.family));
const css = [];
for (const f of latin) {
  const url = /url\("?([^")]+)"?\)/.exec(f.src)?.[1];
  if (!url) continue;
  const fam = /spectral/i.test(f.family) ? 'Spectral' : /mono/i.test(f.family) ? 'GeistMono' : 'Geist';
  const name = `${fam}-${f.weight.replace(/\s+/g, '_')}-${f.style}.woff2`;
  const buf = await (await page.request.get(new URL(url, f.href || 'http://localhost:3100').href)).body();
  writeFileSync(`fonts/${name}`, buf);
  css.push(`@font-face{font-family:"${fam}";font-weight:${f.weight};font-style:${f.style};src:url("${name}") format("woff2");}`);
  console.log(fam, f.weight, f.style, buf.length);
}
writeFileSync('fonts/fonts.css', css.join('\n'));
await browser.close();
