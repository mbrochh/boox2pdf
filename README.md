# boox2pdf

Turns the notebooks on a BOOX tablet into **vector PDFs** on your Computer.

First, it downloads the entire hidden `.ksync` database that contains all the
pen strokes.

Then it renders every notebook into a PDF.

When you re-run the script, it will only work on new changes since the last 
run.

I found the "Automatically save to PDF" feature of the Boox notes app to be
very unreliable and I suspect that it constantly runs in the background and
drains the battery. Manual exports to PDF also take ridiculously long amounts
of time even for small notebooks and the file sizes are outlandish as well.

While an 18 page personal journal took upwards of 3 minutes to export to PDF
and resulted in a 78MB file, this tool converted ALL MY NOTEBOOKS in about 30
seconds or so and the same notebook resulted in a 12MB file.

**IMPORTANT**: I vibe coded this with Claude. It works grat for my usecase, but
I have not done a full code-review of the codebase.

## Requirements

- Node.js 18 or newer: `brew install node`
- For copying over USB: `brew install android-platform-tools` (adb)

## Turn on USB debugging on the Boox (once)

1. In the Boox settings, search for "USB" and enable "USB Debug Mode" 
2. Connect the cable, run `adb devices` on your terminal, and on the tablet 
   allow USB debugging ("Always allow from this computer").

## Use

The quick way, copying and converting in one step:

```sh
# clone this repo and `cd` into the cloned folder
./sync.sh               # writes to ~/Documents/Boox PDFs
./sync.sh ~/Notes/Boox  # or any folder
```

The tool will create a hidden folder `~/.boox2pdf` where it stores your
`ksync` notes database.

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

## Known limitations

- I don't know what happens to notes inside of PDFs (ie writin gin the margins),
  as I never do that. I can only attest that this exports notes, not marked-up
  PDFs.
- **Text boxes** are written as real, searchable PDF text with their bold,
  italic, underline, size and alignment. They use the built-in PDF fonts
  (Helvetica, Times, Courier), not the tablet's font, so line breaks can
  differ slightly. Characters outside Western European scripts become "?".
- **Charcoal** is drawn as a semi-transparent pressure stroke, not with the
  device's grain texture.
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
- This repo was vibe coded with Claude.
