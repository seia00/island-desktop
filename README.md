# Island Desktop

A Mac-like touch for GNOME: a notch that does things, and window tools that
feel like home.

> Screenshots coming soon.

## Island

A black notch in the middle of the top bar.

- **Collapsed:** the time, the cover of what's playing, a small visualizer, and
  a green dot while an AI coding agent is working.
- **Hover to open**, then click a tab or scroll to switch:
  - **Now Playing:** music and video from any app (Spotify, browsers, players),
    with seek, shuffle and repeat. Colours follow the cover art.
  - **System:** live CPU and GPU graphs, temperatures, memory, disk, network.
  - **Sound:** output and microphone volume, mute, and device switching.
  - **Agents:** running and recent Claude Code sessions with estimated cost at
    API prices. Only shows up if Claude Code is installed.

## Mac Window Tools

- **Layouts:** hover the green title-bar button (or press Ctrl+Super+L) for a
  tiling menu. Apps that draw their own title bar get traffic-light buttons.
- **Top bar stays visible** over fullscreen apps; games still get true
  fullscreen.
- **Spaces:** fullscreen or maximized windows get their own desktop.
- **Reorder windows:** in the overview, drag a window onto another to swap.
- **Launchpad:** a full-screen grid of all apps.
- **Screenshot preview:** shutter sound and a thumbnail in the corner that you
  can drag into a chat or any drop zone.
- **Mission Control:** in the overview, a + button adds a desktop, numbered
  thumbnails can be dragged to reorder or removed, and a window held at the
  screen edge moves to the next desktop. Empty desktops only stay if dynamic
  workspaces are off:
  `gsettings set org.gnome.mutter dynamic-workspaces false`

## Install

Needs **GNOME Shell 50** (Ubuntu 26.04, Fedora 44 or newer). Optional:
`nvidia-smi` for GPU stats, `python3` for the Agents tab.

```bash
git clone https://github.com/seia00/island-desktop.git
cd island-desktop
./install.sh
```

Then log out and back in once. Install only one part with
`./install.sh island` or `./install.sh mac-window-tools`.

Remove: `./install.sh --uninstall`

## License

MIT
