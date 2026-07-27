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
npm start
# open http://127.0.0.1:4173 and choose your folder
```

Or skip the picker by naming the folder up front:

```bash
npm start -- "/Users/you/Downloads/Extracted copy"
```

Point it at the folder that *contains* your subfolders (`OBJECTS/`, `Disc 1/`,
`TEXTURES/` …), not at one of them. You can switch folders later by clicking
the path in the top bar.

## How triage works

| | |
|---|---|
| **Keep** <kbd>K</kbd> | Marks the file reviewed. Nothing moves. |
| **Remove** <kbd>X</kbd> | Moves the file to `<library>/_DELETE/<original/path>`. |
| **Undecide** <kbd>U</kbd> | Clears the verdict. If it was removed, the file moves back. |
| **Undo** <kbd>Ctrl</kbd>+<kbd>Z</kbd> | Reverses the last decision — one file or a whole bulk action. |
| **Rename** <kbd>F2</kbd> | Renames the file on disk, keeping it in its folder. |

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

Renaming keeps everything attached: the verdict, view count, note and any
quarantine record follow the file to its new name, and a removed file renames
inside `_DELETE/` and still restores to its original folder.

## Using your catalogs

Drop either of these in the library root and they are picked up automatically.

**`_ASSETS.json`** — `{ "assets": [ … ] }` from your cataloguer. Adds category,
collection, vertex counts, pixel dimensions, quality score, SHA-1 and duplicate
groups.

Records are matched to files on **both** `path` and `source_path`. This matters:
a catalog often describes the library as you intend to *reorganise* it
(`MODELS/LAND/3DLAND.COB`) while the files still sit where they were extracted
(`OBJECTS/LAND/3DLAND.COB`). Matching only on `path` would attach metadata to
almost nothing. Each record is claimed by exactly one file, and the
filename fallback only considers records no exact match already took — so a
leftover file never inherits an unrelated file's metadata.

**`_MANIFEST.csv`** — the extraction manifest, keyed by its `src` column, which
is the on-disk path. This covers *every* file found during extraction, including
the junk that never reached the asset catalog: catalog thumbnails, Mac resource
forks, `.DS_Store`, surface-only objects. Its `bucket` and `note` columns become
filters, so you can isolate everything already classified `_DELETABLE` and clear
it in one action.

With SHA-1s present, the inspector shows byte-identical copies of the selected
file with a one-click **Remove the others**, and the list can be sorted by
duplicate group.

### Bulk removal

Whenever the filters narrow the list, a **Remove all N** button appears next to
the count and applies to the undecided files in view. It asks for confirmation,
and a single <kbd>Ctrl</kbd>+<kbd>Z</kbd> reverses the entire batch. It is
deliberately hidden when nothing is filtered, so it can never mean "everything".

## Development

```bash
npm test                                    # parser unit tests
npm run sample -- /tmp/sample-library       # synthesise a library covering every format
npm start -- /tmp/sample-library            # serve it
npm run smoke -- /tmp/sample-library        # drive the real UI in Chromium
```

To test at realistic scale, rebuild a stand-in for a real library from its own
manifest — files are created at their true `src` paths, with valid format bytes
wherever a fixture exists:

```bash
npm run replica -- _MANIFEST.csv /tmp/replica _ASSETS.json
npm start -- /tmp/replica
npm run scale -- /tmp/replica         # ~17k files: virtualisation, facets, rename
npm run qa -- /tmp/replica            # bulk removal, undo, GPU churn, empty files
npm run picker-test -- /tmp/replica   # the no-arguments startup path
```

Each suite mutates the tree it runs against (that is the point — the file moves
are what's being checked), so rebuild the replica between runs.

These need a Chromium; set `CHROMIUM_PATH` to use one you already have instead
of `npx playwright install`.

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
