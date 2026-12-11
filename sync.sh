#!/bin/sh
# Copy the Boox's .ksync folder over USB and render changed notebooks.
# Usage: ./sync.sh [output-folder]       (default: ~/Documents/Boox PDFs)
# Needs: adb (brew install android-platform-tools), USB debugging on the Boox, Node 18+.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$HOME/Documents/Boox PDFs}"
COPY="$HOME/.boox2pdf/ksync"
mkdir -p "$COPY"
node "$HERE/dist/boox2pdf.mjs" pull "$COPY/.ksync"
node "$HERE/dist/boox2pdf.mjs" "$COPY/.ksync" "$OUT"
