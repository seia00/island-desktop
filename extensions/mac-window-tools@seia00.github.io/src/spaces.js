// Fullscreen Spaces: macOS-style spaces for fullscreen / maximized windows.
//
// - The new space is inserted directly to the right of the current desktop, so it
//   always slides exactly one step right (and back left on exit), like macOS.
// - GNOME's separate "grow in place" effect is skipped for windows that change
//   desktop: it would leave a fading ghost copy on screen during the slide.
// - The slide starts only once the app has redrawn at its new size (usually within
//   a frame or two), so the window rides the slide already at its final size and
//   position instead of popping into shape halfway through.
// - The original desktop is remembered as an object, so shifting indexes never
//   send a window to the wrong place.
// - A space made here is removed once its window leaves it, even with fixed
//   (non-dynamic) workspaces.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MAX_WAIT_MS = 250; // fallback if an app never reports its new size
const REMOVE_DELAY_MS = 500; // let the slide back finish first

export default class SpacesExtension {
    constructor(ext) {
        this._ext = ext;
    }

    enable() {
        this._home = new Map();     // MetaWindow -> MetaWorkspace it came from
        this._pending = new Map();  // actor -> {target, timeoutId}
        this._removals = new Set(); // timeout ids
        global.window_manager.connectObject(
            'size-change', (_wm, actor, change) => this._onSizeChange(actor, change),
            'size-changed', (_wm, actor) => this._finishMove(actor),
            'map', (_wm, actor) => this._onMap(actor),
            'destroy', (_wm, actor) => this._onDestroy(actor),
            this);
    }

    disable() {
        global.window_manager.disconnectObject(this);
        for (const actor of [...(this._pending?.keys() ?? [])])
            this._finishMove(actor);
        for (const id of this._removals)
            GLib.Source.remove(id);
        this._removals = null;
        this._pending = null;
        this._home = null;
    }

    _eligible(win) {
        return win &&
            win.window_type === Meta.WindowType.NORMAL &&
            !win.is_skip_taskbar() &&
            !win.is_always_on_all_workspaces() &&
            !win.get_transient_for() &&
            win.get_monitor() === global.display.get_primary_monitor();
    }

    _isBig(win) {
        return win.is_fullscreen() || win.is_maximized();
    }

    _othersOn(ws, win) {
        return ws.list_windows().filter(w => w !== win &&
            !w.is_always_on_all_workspaces() &&
            w.window_type === Meta.WindowType.NORMAL &&
            w.get_monitor() === win.get_monitor()).length;
    }

    _alive(ws) {
        const mgr = global.workspace_manager;
        const i = ws?.index() ?? -1;
        return i >= 0 && i < mgr.get_n_workspaces() && mgr.get_workspace_by_index(i) === ws;
    }

    // ---- decide ----

    _onMap(actor) {
        const win = actor.meta_window;
        if (!this._eligible(win) || !this._isBig(win))
            return;
        const target = this._ownSpaceFor(win);
        if (target)
            this._move(win, target); // opened already big: no resize to wait for
    }

    _onSizeChange(actor, change) {
        const win = actor.meta_window;
        if (!this._eligible(win))
            return;
        let target = null;
        if (change === Meta.SizeChange.FULLSCREEN || change === Meta.SizeChange.MAXIMIZE)
            target = this._ownSpaceFor(win);
        else if (!this._isBig(win))
            target = this._homeFor(win);
        if (!target)
            return;

        // drop GNOME's in-place resize effect (it would ghost during the slide)
        if (typeof Main.wm?._sizeChangeWindowDone === 'function')
            Main.wm._sizeChangeWindowDone(global.window_manager, actor);

        // hide for the frame or two until the app has redrawn at its new size
        this._cancelPending(actor);
        actor.opacity = 0;
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MAX_WAIT_MS, () => {
            const p = this._pending?.get(actor);
            if (p)
                p.timeoutId = 0;
            this._finishMove(actor);
            return GLib.SOURCE_REMOVE;
        });
        this._pending.set(actor, {target, timeoutId});
    }

    // a fresh space right of the current desktop, or null if no move is needed
    _ownSpaceFor(win) {
        if (this._home.has(win))
            return null; // already in its own space (e.g. maximized -> fullscreen)
        const ws = win.get_workspace();
        if (!ws || this._othersOn(ws, win) === 0)
            return null; // already alone: nothing to move
        const mgr = global.workspace_manager;
        const space = mgr.append_new_workspace(false, global.get_current_time());
        mgr.reorder_workspace(space, ws.index() + 1);
        this._home.set(win, ws);
        return space;
    }

    // the desktop it came from, or null if it should stay
    _homeFor(win) {
        const home = this._home.get(win);
        if (!home)
            return null;
        this._home.delete(win);
        const here = win.get_workspace();
        if (!here || this._othersOn(here, win) > 0)
            return null;
        const mgr = global.workspace_manager;
        const target = this._alive(home) ? home : mgr.get_workspace_by_index(Math.max(0, here.index() - 1));
        if (!target || target === here)
            return null;
        this._removeLater(here);
        return target;
    }

    _removeLater(space) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REMOVE_DELAY_MS, () => {
            this._removals.delete(id);
            if (this._alive(space) && !space.active &&
                space.list_windows().every(w => w.is_on_all_workspaces()))
                global.workspace_manager.remove_workspace(space, global.get_current_time());
            return GLib.SOURCE_REMOVE;
        });
        this._removals.add(id);
    }

    // ---- act ----

    _finishMove(actor) {
        const p = this._pending?.get(actor);
        if (!p)
            return;
        this._cancelPending(actor);
        actor.opacity = 255;
        const win = actor.meta_window;
        if (win && this._alive(p.target))
            this._move(win, p.target);
    }

    _cancelPending(actor) {
        const p = this._pending?.get(actor);
        if (!p)
            return;
        if (p.timeoutId)
            GLib.Source.remove(p.timeoutId);
        this._pending.delete(actor);
    }

    _move(win, target) {
        const time = global.get_current_time();
        win.change_workspace(target);
        target.activate_with_focus(win, time);
    }

    _onDestroy(actor) {
        this._cancelPending(actor);
        const win = actor.meta_window;
        const home = this._home?.get(win);
        if (!home)
            return;
        this._home.delete(win);
        const space = win.get_workspace();
        if (this._alive(home) && global.workspace_manager.get_active_workspace() === space)
            home.activate(global.get_current_time());
        if (space && space !== home)
            this._removeLater(space);
    }
}
