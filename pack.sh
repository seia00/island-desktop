#!/usr/bin/env bash
# Build the zips for extensions.gnome.org into dist/.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$here/dist"
for dir in "$here"/extensions/*/; do
    extra=()
    while IFS= read -r f; do
        extra+=("--extra-source=$f")
    done < <(cd "$dir" && find . -maxdepth 1 -mindepth 1 \
        ! -name extension.js ! -name metadata.json ! -name stylesheet.css \
        ! -name schemas ! -name tests ! -name __pycache__ -printf '%P\n')
    gnome-extensions pack --force --out-dir="$here/dist" "${extra[@]}" "$dir"
done
ls "$here/dist"
