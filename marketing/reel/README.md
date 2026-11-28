# Reel ad

A 30-second, 1080×1920 ad for Instagram and Facebook Reels, cut from real screens of the app.
Nothing here is a video editor project: `ad.html` is the whole ad as a timeline, and the scripts
film it one frame at a time.

The footage, fonts and output are not in git. Card art belongs to Wizards of the Coast and is
downloaded from Scryfall when needed.

## Re-render

From the repository root, with network access to `api.scryfall.com` and `cards.scryfall.io`:

```bash
npm run dev:art                                   # real card images for mock mode
NEXT_PUBLIC_DEV_MOCK_AUTH=1 npx next dev -p 3100  # the app, in mock mode (leave running)
```

Then, in this folder:

```bash
python3 -m http.server 3200 --bind 127.0.0.1 &    # serves ad.html to the renderer
node fonts.mjs                                    # the app's own fonts, from the dev server
node capture.mjs                                  # films every screen the ad uses into src/
node stills.mjs 0 1 2.5 5.6 8.6 11 14 18 21 27 29.5   # optional: a contact sheet in out/
node render.mjs out/undercroft-reel.mp4           # about two minutes
```

Chromium is found at `/opt/pw-browsers/chromium`; set `CHROME_PATH` to use another.

## Changing it

Everything is in `ad.html`, near the top of the script:

- `SITE` is the address shown in the address bar and on the end card.
- `CAPS` is the caption for each beat: the words, when they start and end, which line is gold.
- `SHOTS` is the footage: which screen, when, and where the camera looks (`z` is zoom, `fx`/`fy`
  the point of the screen held in the middle of the panel).
- The end card's text is in the HTML under `#cta`.

The demo board comes from `/dev/board?showcase=1` (see `src/dev/mockGame.ts`): a full table with
no tokens, so every card has art.

## Placement notes

Text stays between 14% from the top and 35% from the bottom, where Reels draws its own
interface. The video has a silent audio track; add music from Meta's Sound Collection when
building the ad. The end card carries the Wizards Fan Content Policy notice.
