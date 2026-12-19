#!/usr/bin/env bash
# Assembles the GitHub Pages site of the web poker timer into the given directory (default: _site).
# Sounds, fonts and the icon are taken from the Android app, so both share the same assets.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
res="$repo_root/app/src/main/res"
out="${1:-$repo_root/_site}"

rm -rf "$out"
mkdir -p "$out/sounds" "$out/fonts" "$out/img"

cp "$repo_root/web/index.html" "$repo_root/web/style.css" "$repo_root/web/app.js" "$out/"
cp "$res/raw/countdown_fight.wav" "$res/raw/one_minute_warning.wav" "$out/sounds/"
cp "$res/font/dosis.ttf" "$res/font/dosis_extrabold.ttf" "$out/fonts/"
cp "$res/mipmap-xxxhdpi/icon_webp.webp" "$out/img/icon.webp"
touch "$out/.nojekyll"

echo "Site assembled in $out"
