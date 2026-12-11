# boox2pdf

Turns the notebooks on a BOOX tablet into **vector PDFs** on your Mac, from a
copy of the tablet's hidden `.ksync` folder. You don't need the BOOX cloud or
the tablet's slow export.

- Pen strokes are vector, with widths that follow each BOOX pen (ballpoint,
  fountain pen, marker, highlighter, calligraphy brushes, charcoal, fill).
- Page templates (lines, grids, dots) and imported-PDF / image backgrounds
  are drawn underneath the strokes.
- Notebook folders on the tablet become folders in the output.
- Only notebooks that changed since the last run are rendered again.

> **Status: untested on a real tablet.** It has been tested on synthetic
> data built to match what the BOOX Notes Sync plugin reads. The decoder
> it reuses has been confirmed on a Note Air 6C with firmware 4.3.1. How
> templates and imported PDFs are stored inside `.ksync` is a guess. See
> "Testing on your tablet" below.

## Requirements

- Node.js 18 or newer: `brew install node`
- For copying over USB: `brew install android-platform-tools` (adb)

You don't need `npm install`: `dist/boox2pdf.mjs` is a single self-contained file.

## Turn on USB debugging on the Boox (once)

1. Boox hides Android's developer options and has its own switch, **USB Debug
   Mode**. Search Settings for "USB" or "debug". Depending on firmware it is
   under App Management (in the Apps screen's ⋮ menu) or More Settings.
2. Connect the cable, run `adb devices` on the Mac, and on the tablet allow
   USB debugging ("Always allow from this computer").

## Use

The quick way, copying and converting in one step:

```sh
./sync.sh                         # writes to ~/Documents/Boox PDFs
./sync.sh ~/Notes/Boox            # or any folder
```

Or step by step:

```sh
node dist/boox2pdf.mjs pull ~/boox-copy/.ksync        # copies only new or changed files
node dist/boox2pdf.mjs ~/boox-copy/.ksync ~/Documents/Boox\ PDFs
```

`pull` lists the tablet's files with their sizes and dates in one adb call,
then copies only what changed (as a tar stream) and removes files deleted on
the tablet. The first run copies everything once. The note databases in
`couch/` change on almost every edit, so they are copied each time.

BooxDrop works too, if it shows the hidden `.ksync` folder. Copy the whole
folder, including `couch/`, `document/` and `point/`.

Options:

| Option | What it does |
|---|---|
| `--only TEXT` | only notebooks whose title contains TEXT |
| `--force` | re-render everything |
| `--pdf-dir DIR` | a folder with your original PDFs, used if an imported PDF isn't stored inside `.ksync` (repeatable) |
| `--no-backgrounds` | skip templates and backgrounds |
| `--no-memos` | skip calendar memos |
| `--simplify PTS` | drop stroke points closer than PTS to the line (default 0.15; 0 keeps all) |
| `--verbose` | show what was found for each notebook |

The output folder holds a small `.boox2pdf-state.json`, which records what was
written. If you rename or move a notebook on the tablet, its old PDF is
replaced.

## Testing on your tablet

1. Run it on your copy with `--verbose` and compare a few PDFs with the tablet,
   especially notebooks that use a template and notebooks made from an
   imported PDF.
2. If backgrounds are missing or in the wrong place, make a report:

   ```sh
   node dist/boox2pdf.mjs inspect ~/boox-copy/.ksync --only "notebook title" --report report.txt
   ```

   The report lists file names, sizes and the readable metadata of the chosen
   notebooks: database fields, page and template settings. It leaves out
   stroke coordinates, but it does include notebook titles. Read it before
   sharing it.
3. To tune stroke widths, export one notebook from the tablet as PDF and
   compare the two side by side.

## Known limitations

- **Geometric shapes** drawn with the shape tool (pen type 40) are not drawn
  yet. They are stored differently from pen strokes.
- **Text boxes** are written as real, searchable PDF text with their bold,
  italic, underline, size and alignment. They use the built-in PDF fonts
  (Helvetica, Times, Courier), not the tablet's font, so line breaks can
  differ slightly. Characters outside Western European scripts become "?".
- **Charcoal** is drawn as a semi-transparent pressure stroke, not with the
  device's grain texture.
- **Templates:** names containing line / grid / dot / point are drawn as faint
  gray lines, grids or dots at the stored spacing. Other templates are reported
  and skipped. The real template artwork lives on BOOX's server and is not
  downloaded.
- **Imported PDFs:** found by the `docBKGround` resource ID, by a PDF file name
  in the notebook's data, or by a PDF inside the notebook's folder. Each
  notebook page shows the PDF page with the same number unless the page's data
  names another one. All of this is unconfirmed on real data.
- **Infinite-canvas notebooks** are cropped to their ink, without backgrounds,
  as the decoder does.
- The `.ksync` format is private to BOOX, and a firmware update can change it.

## How it's built

```
vendor/boox-notes-sync/   decoder copied from the BOOX Notes Sync Obsidian plugin (MIT),
                          see VENDORED.md for version and the one local change
src/pens.ts               vector pen rendering; widths from the Boox Note Optimizer's
                          published measurements (MIT)
src/backgrounds.ts        templates and background files
src/render.ts             PDF assembly (pdf-lib)
src/cli.ts, inspect.ts    command line
test/make_fixture.py      synthetic .ksync for tests
```

Development: `npm install`, `npm run check` (types), `npm run build`, `npm test`.

## Credits

- Decoder from [BOOX Notes Sync](https://github.com/Bratet/obsidian-boox-cloud-sync)
  by Ahmed Mrabet, MIT.
- Pen width models and format notes from
  [Boox Note Optimizer](https://github.com/nrontsis/boox-note-optimizer) by
  Nikitas Rontsis, MIT.
