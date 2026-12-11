# Vendored: BOOX Notes Sync (Obsidian plugin)

- Source: https://github.com/Bratet/obsidian-boox-cloud-sync
- Version: 1.4.0, commit 91ae25667deb15b9e3d2c40f527ce39a2472e802
- License: MIT, Copyright (c) 2026 Ahmed Mrabet (see LICENSE in this folder)

Copied files: sqlite.ts, fleece.ts, cblite.ts, manifest.ts, types.ts, hash.ts,
handwriting.ts, tablet.ts, pdf-highlights.ts.

## Local changes (keep this list short so upstream updates are easy to merge)

1. handwriting.ts – `Point` gains optional `tiltX`/`tiltY`, and `parsePoints`
   keeps the two tilt bytes of each point. Needed for the calligraphy pens.
   Lines are marked `// boox2pdf`.

Nothing else is modified. The canvas renderer in handwriting.ts
(`renderCloudPage`) is not used by boox2pdf; a type shim in
src/obsidian-shim.d.ts keeps it compiling.

## Updating

Copy the same files from a newer upstream commit, re-apply the change above,
update the commit hash here, and run `npm test`.
