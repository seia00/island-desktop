# Island Desktop: open-source release

## Why
Seia built a Mac-like GNOME desktop (notch hub + window tools). Make it a public
open-source project anyone on GNOME can install easily.

## What ships (one repo, two extensions)
- **Island** (`island@seia00.github.io`): notch in the top bar. Collapsed: time,
  cover art, visualizer, agent dot. Open: tabs Now Playing, System, Sound, Agents.
  - Agents tab only when Claude Code data (`~/.claude/projects`) or the Qwen
    worker status file exists; otherwise the tab and the dot are absent.
- **Mac Window Tools** (`mac-window-tools@seia00.github.io`): one extension,
  five features, each a module with enable()/disable():
  layouts (green-button tiling menu, traffic lights, pinned top bar, games get
  true fullscreen), spaces, reorder windows, launchpad, screenshot preview.
- Left out: keyd-per-app, vibrant-dock (personal).

## Rules
- GNOME Shell 50 only (`shell-version: ["50"]`), stated in README.
- extensions.gnome.org review rules: no dynamic import of copied code (drop the
  dev loader), no sync spawn on main thread, clean disable().
- MIT license. Fresh git history, author email `seia00@users.noreply.github.com`.
- No personal paths, names or emails in code.
- Install: `./install.sh` (copies both into ~/.local/share/gnome-shell/extensions,
  compiles schemas, enables them, says to log out once). `./install.sh --uninstall`.
- Publishing to GitHub / extensions.gnome.org only on Seia's explicit yes.

## Approaches considered
1. extensions.gnome.org only: best one-click install, but review takes days and
   rejects the dev loader. Later.
2. Distro packages (deb/rpm/AUR): most work per distro. Not now.
3. **GitHub repo + install script, then submit to extensions.gnome.org** (picked):
   works today, same zips feed the store later.
