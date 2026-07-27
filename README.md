# Asset Library Manager

Point it at a local asset folder, look at every file, and sort it into **Keep**
or **Remove**. Removing moves the file into a `_DELETE/` folder inside the
library — nothing is ever deleted, and every removal can be undone.

Built for large retro 3D collections: it previews the formats that browsers,
Finder and Explorer all refuse to open (trueSpace COB, LightWave LWOB, IFF
ILBM, Videoscape, PCX, USGS DEM …) so you can judge a file by looking at it
rather than by its filename.

```bash
npm install
npm start -- /path/to/your/library
# then open http://127.0.0.1:4173
```

## How triage works

| | |
|---|---|
| **Keep** <kbd>K</kbd> | Marks the file reviewed. Nothing moves. |
| **Remove** <kbd>X</kbd> | Moves the file to `<library>/_DELETE/<original/path>`. |
| **Undecide** <kbd>U</kbd> | Clears the verdict. If it was removed, the file moves back. |
| **Undo** <kbd>Ctrl</kbd>+<kbd>Z</kbd> | Reverses the last decision, including the file move. |

Removed files keep their original folder structure inside `_DELETE/`, so once
you're happy you can delete that one folder — or drag pieces of it back out.

Decisions live in `<library>/.asset-triage/state.json`, written atomically as
you go. Quit and restart and you pick up exactly where you left off; removed
files stay listed (struck through) so you can still change your mind. When
you're done, **Export CSV** gives you the full decision log.

Every file you actually open is recorded, so **Not opened** / **Opened**
filters let you find what you haven't looked at yet.

### Keyboard

`↑`/`↓` move · `Enter` reopen · `K` keep · `X` remove · `U` undecide ·
`N` next undecided · `Ctrl+Z` undo · `/` search · `R` reset camera · `?` help

## What it can preview

**Decoded by parsers in `src/`** — written from the format specs and covered by
unit tests in `test/parsers.test.js`:

| Format | Notes |
|---|---|
| trueSpace `.COB` | Binary storage, mesh + group transforms + material colour |
| LightWave `LWOB`/`LWLO` | Pre-6.0 objects, which three.js's LWOLoader does *not* handle |
| Videoscape `3DG1` | ASCII objects, any line ending |
| IFF `ILBM`/`PBM` | Bitplanes, ByteRun1, HAM6/HAM8, Extra-Half-Brite, 24/32-bit |
| ZSoft `PCX` | RLE, EGA and 256-colour VGA palettes, sub-byte planar |
| Windows `ICO`/`CUR` | DIB entries with AND masks, plus embedded PNG |
| USGS `DEM` | Rendered as a coloured, decimated heightfield |
| LightWave `LWS`/`SCN` | Outline of the objects, images and lights a scene depends on |

**Via three.js loaders:** 3DS, LWO2/LWO3, OBJ, STL, TGA, TIFF.
**Via the browser:** JPEG, PNG, GIF, BMP, WebP, and TTF/OTF (rendered as a
type specimen).

**Recognised but not decoded:** QuickDraw PICT, Reflections R4, Sculpt 3D,
Type 1 `.PFB`, Toaster CG fonts, archives. These have no authoritative public
spec bundled here, so instead of guessing, the app says so and shows you the
file's metadata and a hex header — enough to still make a keep/remove call.

Format detection reads magic bytes first and only falls back to the extension,
because extensions in collections like this are frequently wrong. When the
detected format disagrees with your catalog, the inspector says so.

## Using your catalog

If a `_ASSETS.json` sits in the library root (the format your cataloguer
already emits — `{ "assets": [ … ] }`), it is loaded automatically and its
metadata decorates the scan: category, collection, vertex counts, pixel
dimensions, quality score, SHA-1 and duplicate groups. Disk is always the
source of truth for *which files exist*; the catalog only adds detail.

With SHA-1s present, the inspector shows byte-identical copies of the selected
file with a one-click **Remove the others**, and the list can be sorted by
duplicate group.

## Development

```bash
npm test                                    # parser unit tests
npm run sample -- /tmp/sample-library       # synthesise a library covering every format
npm start -- /tmp/sample-library            # serve it
npm run smoke -- /tmp/sample-library        # drive the real UI in Chromium
```

`npm run smoke` needs a Chromium; set `CHROMIUM_PATH` to use one you already
have instead of `npx playwright install`.

### Layout

```
server/     zero-dependency HTTP server; the only code that moves files
src/        format detection, parsers, mesh building — no DOM, no three.js
public/     UI: virtualised list, filters, preview dispatch, three.js stage
test/       spec-derived fixtures and parser tests
```

`src/` is deliberately free of browser and three.js imports so every parser is
testable under plain Node.

## Notes and limits

- The parsers were written from format specifications and verified against
  synthetic files. They have not yet been run against a real-world collection,
  where truncated files and vendor quirks are common. Anything that fails to
  parse shows the reason on screen rather than a blank stage.
- Removal uses `rename`, falling back to copy-and-delete across filesystems.
  Existing files are never overwritten — a name collision in `_DELETE/`
  becomes `NAME (2).ext`.
- The server binds to `127.0.0.1` and serves only files inside the library
  root; every request path is resolved and checked before use.
