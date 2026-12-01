#!/bin/zsh
# Builds Canvas.app and packs it into macos/dist/Canvas-<version>.dmg with a drag-to-Applications
# layout. The relay's /relay/latest.json expects this name on the GitHub release.
set -euo pipefail
cd "${0:A:h}/.."
./macos/build.sh
VERSION=$(node -p "require('./canvas-app/package.json').version")
mkdir -p macos/dist
DMG="macos/dist/Canvas-$VERSION.dmg"
rm -f "$DMG"
STAGE=$(mktemp -d)
cp -R macos/build/Canvas.app "$STAGE/"
create-dmg \
    --volname "Canvas $VERSION" \
    --volicon macos/build/AppIcon.icns \
    --window-size 540 360 \
    --icon-size 112 \
    --icon "Canvas.app" 140 170 \
    --app-drop-link 400 170 \
    --hide-extension "Canvas.app" \
    --no-internet-enable \
    "$DMG" "$STAGE" >/dev/null
rm -rf "$STAGE"
echo "$DMG"
