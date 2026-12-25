#!/usr/bin/env bash
# Install (or remove) Island and Mac Window Tools for the current user.
#   ./install.sh               install both
#   ./install.sh island        install one (island | mac-window-tools)
#   ./install.sh --uninstall   remove both
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
dest="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions"
all=(island@seia00.github.io mac-window-tools@seia00.github.io)

need_gnome() {
    command -v gnome-shell >/dev/null || { echo "GNOME Shell not found. Island needs GNOME Shell 50." >&2; exit 1; }
    local major
    major="$(gnome-shell --version | grep -oE '[0-9]+' | head -1)"
    if [ "${major:-0}" -lt 50 ]; then
        echo "GNOME Shell $major found; Island needs 50 or newer." >&2
        exit 1
    fi
}

pick() {
    case "${1:-}" in
        "") printf '%s\n' "${all[@]}" ;;
        island) echo island@seia00.github.io ;;
        mac-window-tools) echo mac-window-tools@seia00.github.io ;;
        *) echo "Unknown part: $1 (use island or mac-window-tools)" >&2; exit 1 ;;
    esac
}

if [ "${1:-}" = "--uninstall" ]; then
    for uuid in "${all[@]}"; do
        gnome-extensions disable "$uuid" 2>/dev/null || true
        rm -rf "${dest:?}/$uuid"
        echo "Removed $uuid"
    done
    echo "Log out and back in to finish."
    exit 0
fi

need_gnome
mkdir -p "$dest"
for uuid in $(pick "${1:-}"); do
    src="$here/extensions/$uuid"
    rm -rf "${dest:?}/$uuid"
    cp -r "$src" "$dest/$uuid"
    rm -rf "$dest/$uuid/tests" "$dest/$uuid/__pycache__"
    if [ -d "$dest/$uuid/schemas" ]; then
        glib-compile-schemas "$dest/$uuid/schemas"
    fi
    gnome-extensions enable "$uuid" 2>/dev/null || true
    echo "Installed $uuid"
done
echo
echo "Done. Log out and back in once (GNOME loads new extensions at login)."
echo "If they don't appear after that, run: gnome-extensions enable <name>"
