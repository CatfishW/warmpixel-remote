#!/bin/sh
# Installs Warmpixel Remote for the current user (app-menu entry). The first start
# turns on start-at-login with crash restart (switchable in the app settings).
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
D="$HOME/.local/share/warmpixel-remote"
mkdir -p "$D" "$HOME/.local/share/applications"
cp "$SRC/warmpixel-remote" "$SRC/icon.png" "$D/"
cat > "$HOME/.local/share/applications/warmpixel-remote.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Warmpixel Remote
Comment=P2P remote desktop
Exec=$D/warmpixel-remote
Icon=$D/icon.png
Categories=Network;RemoteAccess;
DESK
echo "Installed to $D — open \"Warmpixel Remote\" from your app menu."
echo "Runtime extras: xclip (clipboard), pipewire-pulse or pulseaudio (sound)."
