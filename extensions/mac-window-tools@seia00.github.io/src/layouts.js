// Window Layouts: a macOS-style "Move & Resize" menu for GNOME 50.
// Hover the green title-bar button, or press Ctrl+Super+L, and pick a layout.
// Apps that draw their own buttons (Zen, Claude, Discord) get macOS traffic lights.
// In fullscreen, pushing the pointer to the top edge reveals the top bar and the lights.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

Gio._promisify(Shell.Screenshot.prototype, 'pick_color');
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const POLL_MS = 100;
// Where the green (maximize) button sits in GTK/libadwaita title bars with
// the WhiteSur theme and buttons on the left: centre ~(75, 21) from the
// window's top-left corner. The hot zone is a little larger than the button.
const GREEN = {x0: 62, x1: 89, y0: 8, y1: 35};
const CLOSE_GRACE_MS = 350;

// Each layout: name and a rect in fractions of the work area [x, y, w, h].
const ROWS = [
    {title: 'Move & Resize', items: [
        {id: 'left', name: 'Left', r: [0, 0, 0.5, 1]},
        {id: 'right', name: 'Right', r: [0.5, 0, 0.5, 1]},
        {id: 'top', name: 'Top', r: [0, 0, 1, 0.5]},
        {id: 'bottom', name: 'Bottom', r: [0, 0.5, 1, 0.5]},
        {sep: true},
        {id: 'tl', name: 'Top Left', r: [0, 0, 0.5, 0.5]},
        {id: 'tr', name: 'Top Right', r: [0.5, 0, 0.5, 0.5]},
        {id: 'bl', name: 'Bottom Left', r: [0, 0.5, 0.5, 0.5]},
        {id: 'br', name: 'Bottom Right', r: [0.5, 0.5, 0.5, 0.5]},
    ]},
    {title: 'Thirds', items: [
        {id: 'l3', name: 'Left Third', r: [0, 0, 1 / 3, 1]},
        {id: 'c3', name: 'Center Third', r: [1 / 3, 0, 1 / 3, 1]},
        {id: 'r3', name: 'Right Third', r: [2 / 3, 0, 1 / 3, 1]},
        {sep: true},
        {id: 'l23', name: 'Left Two Thirds', r: [0, 0, 2 / 3, 1]},
        {id: 'r23', name: 'Right Two Thirds', r: [1 / 3, 0, 2 / 3, 1]},
    ]},
    {title: 'Fill & Arrange', items: [
        {id: 'fill', name: 'Fill', r: [0, 0, 1, 1]},
        {id: 'center', name: 'Center', icon: [[0.2, 0.15, 0.6, 0.7]]},
        {sep: true},
        {id: 'pair', name: 'Side by Side with Last Window', icon: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]]},
        {id: 'grid', name: 'Arrange All Windows', icon: [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]]},
    ]},
];

const ICON_W = 40, ICON_H = 27, INSET = 3;

function eligible(win) {
    return win && !win.minimized && win.get_window_type() === Meta.WindowType.NORMAL &&
        !win.is_skip_taskbar();
}

// Mutter reports maximized/fullscreen windows as not resizable; they are once restored.
function canResize(win) {
    return win.is_maximized() || win.is_fullscreen() || win.allows_resize();
}

// Windows whose title bar we know: GTK apps (client-drawn, same theme) and
// windows that mutter decorates itself.
function hasKnownTitlebar(win) {
    return !!win.get_gtk_application_id() || win.decorated;
}

// Apps that draw their own title-bar buttons. We put macOS traffic lights on
// them. own: where the app's own buttons are ('left': under our lights,
// 'right': hidden under a patch, 'none': the app hides them itself). A patch
// is a solid block in the title bar's sampled colour. cy: vertical centre of
// the title bar.
const OVERLAY_APPS = [
    // Zen's sidebar is tinted and see-through, so no solid patch can match it.
    // Its userChrome.css hides its own buttons and keeps their space free.
    {re: /^zen/i, own: 'none', cy: 21},
    {re: /^com\.anthropic\.claude/i, own: 'left', cy: 21},
    {re: /^discord/i, own: 'right', cy: 16},
];
const LIGHT = 13, LIGHT_STEP = 22, LIGHT_X = 15;

function overlayProfile(win) {
    if (!eligible(win) || win.get_gtk_application_id() || win.decorated)
        return null;
    const cls = win.get_wm_class() ?? '';
    return OVERLAY_APPS.find(p => p.re.test(cls)) ?? null;
}

class TrafficLights {
    constructor(ext, win, actor, profile) {
        this._ext = ext;
        this.win = win;
        this._actor = actor;
        this._p = profile;
        this._ids = [];

        this.root = new St.Widget({name: 'layouts-lights'});
        this._patchL = new St.Widget({style_class: 'layouts-patch', visible: profile.own === 'left'});
        this._patchR = new St.Widget({style_class: 'layouts-patch', visible: profile.own === 'right'});
        this.root.add_child(this._patchL);
        this.root.add_child(this._patchR);

        this._box = new St.BoxLayout({style_class: 'layouts-lights', reactive: true, track_hover: true});
        this.root.add_child(this._box);
        this.close = this._light('close', '\u00d7', () => win.delete(global.get_current_time()));
        this.min = this._light('min', '\u2013', () => win.minimize());
        // Green zooms: maximize, which stops below the pinned top bar. Fullscreen
        // would cover the whole monitor and slide under the bar (it can't be
        // made smaller), so a fullscreen window is brought back to maximized.
        this.green = this._light('max', '+', () => {
            ext.closeMenu();
            if (win.is_fullscreen()) {
                win.unmake_fullscreen();
                win.maximize();
            } else if (win.is_maximized()) {
                win.unmaximize();
            } else {
                win.maximize();
            }
        });
        this._box.connect('notify::hover', () => {
            if (this._box.hover)
                this._box.add_style_pseudo_class('hover');
            else
                this._box.remove_style_pseudo_class('hover');
        });

        actor.add_child(this.root);
        const relayout = () => this._queueLayout();
        this._ids.push([win, win.connect('size-changed', relayout)]);
        this._ids.push([win, win.connect('notify::fullscreen', relayout)]);
        this._ids.push([win, win.connect('notify::appears-focused', () => {
            this._sync();
            this.sample();
        })]);
        this._layout();
        this._sync();
    }

    _light(kind, glyph, cb) {
        const b = new St.Button({style_class: `layouts-light layouts-light-${kind}`, width: LIGHT, height: LIGHT});
        b.set_child(new St.Label({text: glyph, style_class: 'layouts-light-glyph', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
        b.connect('clicked', cb);
        this._box.add_child(b);
        return b;
    }

    _queueLayout() {
        if (this._layoutId)
            return;
        this._layoutId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._layoutId = 0;
            this._layout();
            this._resampleSoon();
            return GLib.SOURCE_REMOVE;
        });
    }

    _resampleSoon() {
        if (this._sampleId)
            GLib.source_remove(this._sampleId);
        this._sampleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._sampleId = 0;
            this.sample();
            return GLib.SOURCE_REMOVE;
        });
    }

    _layout() {
        const f = this.win.get_frame_rect(), b = this.win.get_buffer_rect();
        const ox = f.x - b.x, oy = f.y - b.y;
        const cy = this._p.cy;
        this.root.visible = !this.win.is_fullscreen();
        this._box.set_position(ox + LIGHT_X, oy + Math.round(cy - LIGHT / 2));
        // Covers the app's own buttons (they sit at ~23/60/97 px, 24 px wide).
        this._patchL.set_position(ox + 3, oy + cy - 17);
        this._patchL.set_size(118, 34);
        this._patchR.set_position(ox + f.width - 114, oy + 1);
        this._patchR.set_size(112, cy + 14);
    }

    _sync() {
        if (this.win.appears_focused)
            this._box.remove_style_pseudo_class('backdrop');
        else
            this._box.add_style_pseudo_class('backdrop');
    }

    // Match the patch to the app's title-bar colour, read from a spot next to
    // the app's own buttons (with our overlay hidden for that one read).
    sample() {
        if (this._p.own === 'none' || this._sampling || !this.root.visible || Main.overview.visible)
            return;
        if (Main.layoutManager._startingUp) {
            this._resampleSoon();
            return;
        }
        const f = this.win.get_frame_rect();
        const cy = this._p.cy;
        const x = this._p.own === 'left' ? f.x + 7 : f.x + f.width - 6;
        const y = f.y + cy;
        if (this._ext.windowAt(x, y) !== this.win)
            return;
        this._sampling = true;
        const shooter = new Shell.Screenshot();
        this.root.opacity = 0;
        shooter.pick_color(x, y).then(([c]) => {
            if (c && this.root) {
                const css = `background-color: rgba(${c.red},${c.green},${c.blue},1);`;
                this._patchL.style = css;
                this._patchR.style = css;
            }
        }).catch(() => {}).finally(() => {
            this._sampling = false;
            if (this.root)
                this.root.opacity = 255;
        });
    }

    greenRect() {
        if (!this.root.visible)
            return null;
        const [x, y] = this.green.get_transformed_position();
        return {x, y, w: LIGHT, h: LIGHT};
    }

    destroy() {
        for (const [o, id] of this._ids)
            o.disconnect(id);
        this._ids = [];
        if (this._layoutId)
            GLib.source_remove(this._layoutId);
        if (this._sampleId)
            GLib.source_remove(this._sampleId);
        this.root.destroy();
        this.root = null;
    }
}

// macOS-style fullscreen reveal: push the pointer to the very top of a
// fullscreen window and the top bar slides back, with a strip holding the
// window's traffic lights and title. Moving away hides them again.
const REVEAL_EDGE = 2;         // px from the top edge that trigger it
const REVEAL_DELAY_MS = 150;   // dwell at the edge before revealing
const REVEAL_GRACE_MS = 350;   // time below the strip before hiding
const REVEAL_STRIP_H = 32;
const REVEAL_IN_MS = 260;
const REVEAL_OUT_MS = 200;
// Longest wait for the first painted frame before sliding in anyway.
const REVEAL_START_MAX_MS = 100;

// LayoutManager's record for the top bar; trackFullscreen there is what makes
// GNOME hide it over fullscreen windows.
function panelRecord() {
    return Main.layoutManager._trackedActors?.find(a => a.actor === Main.layoutManager.panelBox) ?? null;
}

// True if the pointer is over shell chrome (top bar, its menus, the island
// notch, our strip) rather than over a window.
function overChrome(x, y) {
    const a = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
    return !!a && Main.layoutManager.uiGroup.contains(a) && !global.window_group.contains(a);
}

// True if the window is a game: Steam (and Proton) games, gamescope, Wine
// programs, Minecraft. Steam marks every game it starts with SteamAppId /
// SteamGameId in the process environment; Proton games also get a
// steam_app_<id> window class. Cached per window.
const GAME_CLASS = /^steam_app_|gamescope|\.exe$|minecraft/i;
const GAME_ENV = /^(SteamAppId|SteamGameId)=(?!0$)\S+/m;
const gameCache = new WeakMap();

function isGame(win) {
    if (gameCache.has(win))
        return gameCache.get(win);
    let game = GAME_CLASS.test(win.get_wm_class() ?? '') ||
        GAME_CLASS.test(win.get_wm_class_instance() ?? '');
    const pid = win.get_pid();
    if (!game && pid > 0) {
        try {
            const [ok, bytes] = GLib.file_get_contents(`/proc/${pid}/environ`);
            if (ok)
                game = GAME_ENV.test(new TextDecoder().decode(bytes).replaceAll('\0', '\n'));
        } catch (e) {}
        if (!game) {
            try {
                game = /wine|proton/i.test(GLib.file_read_link(`/proc/${pid}/exe`));
            } catch (e) {}
        }
    }
    gameCache.set(win, game);
    return game;
}

// Browsers and video players: their fullscreen is mostly video, and a
// browser leaves fullscreen video if the window isn't really fullscreen.
const MEDIA_CLASS = /^(zen|firefox|librewolf|org\.mozilla|chromium|chrome|google-chrome|brave|vivaldi|microsoft-edge|mpv|vlc|celluloid|io\.github\.celluloid|totem|org\.gnome\.totem|com\.github\.rafostar\.clapper|smplayer|kodi)/i;

// Windows that get real fullscreen (top bar hidden). Every other app is
// maximized instead, so it stops below the pinned top bar.
function keepsRealFullscreen(win) {
    return isGame(win) || MEDIA_CLASS.test(win.get_wm_class() ?? '') ||
        MEDIA_CLASS.test(win.get_wm_class_instance() ?? '');
}

// The fullscreen window GNOME is showing on a monitor: the topmost
// non-minimized window there on the current workspace, if it's fullscreen.
function fullscreenWindowOn(index) {
    const ws = global.workspace_manager.get_active_workspace();
    const actors = global.get_window_actors();
    for (let i = actors.length - 1; i >= 0; i--) {
        const w = actors[i].meta_window;
        if (!w || w.minimized || w.get_monitor() !== index || w.is_override_redirect() ||
            w.skip_taskbar || !(w.is_on_all_workspaces() || w.get_workspace() === ws))
            continue;
        return w.is_fullscreen() ? w : null;
    }
    return null;
}

// Keeps the top bar on screen over fullscreen windows, the way a Mac keeps
// its menu bar when "hide in full screen" is off. Games still get the whole
// screen. GNOME hides the bar for fullscreen windows through the panel's
// trackFullscreen flag; we clear it except while a game is fullscreen.
// A fullscreen window may also be scanned out straight to the display,
// which would draw over the bar, so compositing stays on while a
// non-game fullscreen window is on the bar's monitor.
class PinnedPanel {
    constructor() {
        this._rec = panelRecord();
        this._oldTrack = this._rec?.trackFullscreen ?? true;
        this._unredirectOff = false;
        this._game = null;
        this._syncId = 0;
        this._converted = new WeakMap(); // window -> when we last maximized it
        const later = () => this._queueSync();
        this._ids = [
            [global.display, global.display.connect('in-fullscreen-changed', later)],
            [global.display, global.display.connect('notify::focus-window', later)],
            [global.display, global.display.connect('restacked', later)],
            [global.workspace_manager, global.workspace_manager.connect('active-workspace-changed', later)],
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed', later)],
        ];
        this._sync();
    }

    get shown() {
        return false;
    }

    tick() {
        return false;
    }

    hide() {}

    _queueSync() {
        if (this._syncId)
            return;
        this._syncId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._syncId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        const lm = Main.layoutManager;
        const fs = lm.primaryMonitor?.inFullscreen ? fullscreenWindowOn(lm.primaryIndex) : null;
        // A fullscreen window always fills the whole monitor, so the pinned
        // bar would sit on top of it. Apps get maximized instead: the same
        // space minus the bar. Once per window per second, in case an app
        // keeps asking for fullscreen again.
        if (fs && !keepsRealFullscreen(fs)) {
            const now = GLib.get_monotonic_time();
            if (now - (this._converted.get(fs) ?? 0) > 1000000) {
                this._converted.set(fs, now);
                fs.unmake_fullscreen();
                fs.maximize();
                this._queueSync();
                return;
            }
        }
        // games and video keep the whole screen
        const game = !!fs && keepsRealFullscreen(fs);
        if (this._rec)
            this._rec.trackFullscreen = game;
        if (game)
            lm._updateVisibility(); // GNOME hides the bar for the game
        else if (!lm.panelBox.visible)
            lm.panelBox.visible = true; // undo a hide GNOME did earlier
        if (this._game !== game) {
            this._game = game;
            lm._queueUpdateRegions?.();
        }
        this._holdUnredirect(!!lm.primaryMonitor?.inFullscreen && !game);
    }

    _holdUnredirect(want) {
        if (want && !this._unredirectOff) {
            this._unredirectOff = true;
            global.compositor.disable_unredirect();
        } else if (!want && this._unredirectOff) {
            this._unredirectOff = false;
            global.compositor.enable_unredirect();
        }
    }

    destroy() {
        if (this._syncId)
            GLib.source_remove(this._syncId);
        this._syncId = 0;
        for (const [obj, id] of this._ids)
            obj.disconnect(id);
        this._ids = [];
        this._holdUnredirect(false);
        if (this._rec)
            this._rec.trackFullscreen = this._oldTrack;
        Main.layoutManager._updateVisibility();
    }
}

// Old behaviour (bar slides in when the pointer touches the top edge of a
// fullscreen window). Kept for switching back; PinnedPanel is used instead.
class FullscreenReveal {
    constructor() {
        this.win = null;
        this._edgeSince = 0;
        this._awaySince = 0;
        this._bar = null;
        this._mon = null;
    }

    get shown() {
        return !!this.win;
    }

    // Returns true while revealed, so the caller skips its own hover logic.
    tick(x, y, mods, now) {
        if (this.win)
            return this._tickShown(x, y, now);

        const win = global.display.get_focus_window();
        const held = mods & (Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK);
        if (!eligible(win) || !win.is_fullscreen() || held) {
            this._disarm();
            return false;
        }
        const m = Main.layoutManager.monitors[win.get_monitor()];
        if (m && y < m.y + REVEAL_EDGE && x >= m.x && x < m.x + m.width) {
            if (!this._edgeSince) {
                this._edgeSince = now;
                // Switch from direct scanout to compositing now, during the
                // dwell, so that switch doesn't eat the slide's first frames.
                this._holdUnredirect();
            }
            if (now - this._edgeSince >= REVEAL_DELAY_MS)
                this._show(win, m);
        } else {
            this._disarm();
        }
        return false;
    }

    // Pointer left the edge before a reveal.
    _disarm() {
        this._edgeSince = 0;
        // a slide-away still running needs compositing; its end releases it
        if (!this._hiding)
            this._releaseUnredirect();
    }

    // A fullscreen window may be scanned out directly to the display, and
    // then nothing the shell draws over it shows up (the top bar seemed to
    // vanish over Claude). GNOME's own OSDs and notifications turn that off
    // while they're up; so do we.
    _holdUnredirect() {
        if (this._unredirectOff)
            return;
        this._unredirectOff = true;
        global.compositor.disable_unredirect();
    }

    _releaseUnredirect() {
        if (!this._unredirectOff)
            return;
        this._unredirectOff = false;
        global.compositor.enable_unredirect();
    }

    _tickShown(x, y, now) {
        const win = this.win;
        if (!win.get_compositor_private() || !win.is_fullscreen() || win.minimized ||
            global.display.get_focus_window() !== win) {
            this.hide();
            return false;
        }
        // Fallback if we couldn't stop GNOME re-hiding the top bar.
        if (this._withPanel && !Main.layoutManager.panelBox.visible)
            Main.layoutManager.panelBox.visible = true;

        const m = this._mon;
        const bottom = this._bar.y + this._bar.height;
        const inStrip = x >= m.x && x < m.x + m.width && y >= m.y && y < bottom + 6;
        // the expanded island notch hangs below the strip: still "inside"
        if (inStrip || overChrome(x, y)) {
            this._awaySince = 0;
        } else {
            this._awaySince ||= now;
            if (now - this._awaySince > REVEAL_GRACE_MS)
                this.hide(true);
        }
        return true;
    }

    _show(win, m) {
        this._finishHide();
        this.win = win;
        this._mon = m;
        this._awaySince = 0;
        this._edgeSince = 0;

        this._holdUnredirect();

        const panelBox = Main.layoutManager.panelBox;
        this._withPanel = m.index === Main.layoutManager.primaryIndex;
        const top = m.y + (this._withPanel ? panelBox.height : 0);
        // The top bar and the strip start the same distance above their spot
        // and move together, like one sheet.
        const dist = top - m.y + REVEAL_STRIP_H;
        if (this._withPanel) {
            // stop GNOME re-hiding it under us; restored in hide()
            this._panelRec = panelRecord();
            if (this._panelRec)
                this._panelRec.trackFullscreen = false;
            Main.panel.remove_all_transitions();
            Main.panel.translation_y = -dist;
            panelBox.visible = true;
        }

        const bar = new St.BoxLayout({
            style_class: 'layouts-reveal',
            reactive: true,
            x: m.x, y: top, width: m.width, height: REVEAL_STRIP_H,
        });
        const lights = new St.BoxLayout({
            style_class: 'layouts-lights',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        lights.connect('notify::hover', () => {
            if (lights.hover)
                lights.add_style_pseudo_class('hover');
            else
                lights.remove_style_pseudo_class('hover');
        });
        const light = (kind, glyph, cb) => {
            const b = new St.Button({style_class: `layouts-light layouts-light-${kind}`, width: LIGHT, height: LIGHT});
            b.set_child(new St.Label({text: glyph, style_class: 'layouts-light-glyph', x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
            b.connect('clicked', () => {
                this.hide(false);
                cb();
            });
            lights.add_child(b);
        };
        light('close', '\u00d7', () => win.delete(global.get_current_time()));
        light('min', '\u2013', () => win.minimize());
        light('max', '+', () => win.unmake_fullscreen());

        const title = new St.Label({
            text: win.get_title() ?? '',
            style_class: 'layouts-reveal-title',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // Same width as the lights on the right, so the title stays centred.
        const spacer = new St.Widget({width: 3 * LIGHT + 2 * 9});
        bar.add_child(lights);
        bar.add_child(title);
        bar.add_child(spacer);

        this._bar = bar;
        // addChrome (not addTopChrome) so the island notch can sit above the strip
        bar.translation_y = -dist;
        Main.layoutManager.addChrome(bar);
        this._slideInSoon();
    }

    // Showing the top bar and the new strip makes one slow frame (layout,
    // styles, the panel blur's buffers). Wait until that frame has been
    // painted, with both still off screen, then slide; otherwise the slow
    // frame lands inside the animation and it jumps.
    _slideInSoon() {
        const bar = this._bar, withPanel = this._withPanel;
        const go = () => {
            this._cancelSlideIn();
            const p = {translation_y: 0, duration: REVEAL_IN_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC};
            bar.ease(p);
            if (withPanel)
                Main.panel.ease(p);
        };
        this._paintId = global.stage.connect('after-paint', go);
        this._slideTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REVEAL_START_MAX_MS, () => {
            this._slideTimeoutId = 0;
            go();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelSlideIn() {
        if (this._paintId) {
            global.stage.disconnect(this._paintId);
            this._paintId = 0;
        }
        if (this._slideTimeoutId) {
            GLib.source_remove(this._slideTimeoutId);
            this._slideTimeoutId = 0;
        }
    }

    // animate: slide away (pointer left). Without it (window left fullscreen,
    // overview, button clicked) everything goes at once.
    hide(animate = false) {
        if (!this.win)
            return;
        this.win = null;
        this._cancelSlideIn();
        const bar = this._bar, withPanel = this._withPanel, mon = this._mon;
        const panelRec = this._panelRec;
        this._bar = null;
        this._withPanel = false;
        this._mon = null;
        this._panelRec = null;

        const done = () => {
            if (this._hiding !== done)
                return;
            this._hiding = null;
            if (bar) {
                Main.layoutManager.removeChrome(bar);
                bar.destroy();
            }
            if (withPanel) {
                Main.panel.remove_all_transitions();
                Main.panel.translation_y = 0;
                if (panelRec && Main.layoutManager._trackedActors?.includes(panelRec))
                    panelRec.trackFullscreen = true;
                // Let GNOME decide again whether the top bar belongs on screen.
                if (Main.layoutManager._updateVisibility)
                    Main.layoutManager._updateVisibility();
                else
                    Main.layoutManager.panelBox.visible = !Main.layoutManager.primaryMonitor?.inFullscreen;
            }
            this._releaseUnredirect();
        };
        this._hiding = done;

        if (!animate || !bar) {
            done();
            return;
        }
        // same distance for both, so they leave together as they came
        const p = {
            translation_y: -(bar.y - mon.y + bar.height),
            duration: REVEAL_OUT_MS,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
        };
        bar.ease({...p, onStopped: done});
        if (withPanel)
            Main.panel.ease(p);
    }

    // complete a slide-away right now (re-reveal, disable)
    _finishHide() {
        this._hiding?.();
    }

    destroy() {
        this.hide(false);
        this._finishHide();
        this._cancelSlideIn();
        this._edgeSince = 0;
        this._releaseUnredirect();
    }
}

class LayoutMenu {
    constructor(ext, win, anchor, viaKeyboard) {
        this._ext = ext;
        this.win = win;
        this._keyboard = viaKeyboard;

        this.actor = new St.BoxLayout({
            style_class: 'layouts-menu',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            opacity: 0,
        });
        this._blur = new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, radius: 40, brightness: 0.9});
        this.actor.add_effect(this._blur);

        this._first = null;
        for (const row of ROWS) {
            this.actor.add_child(new St.Label({text: row.title, style_class: 'layouts-title'}));
            const box = new St.BoxLayout({style_class: 'layouts-row'});
            for (const item of row.items) {
                if (item.sep) {
                    box.add_child(new St.Widget({style_class: 'layouts-sep'}));
                    continue;
                }
                const b = this._makeButton(item);
                this._first ??= b;
                box.add_child(b);
            }
            this.actor.add_child(box);
        }

        const foot = new St.BoxLayout({style_class: 'layouts-footer', orientation: Clutter.Orientation.VERTICAL});
        foot.add_child(this._textButton('Enter Full Screen', 'fullscreen'));
        if (ext.hasSaved(win))
            foot.add_child(this._textButton('Return to Previous Size', 'restore'));
        this.actor.add_child(foot);

        this._hint = new St.Label({style_class: 'layouts-hint', text: ' '});
        this.actor.add_child(this._hint);

        Main.layoutManager.addTopChrome(this.actor);
        this._place(anchor);
        this.actor.set_pivot_point(0.5, 0);
        this.actor.scale_x = this.actor.scale_y = 0.92;
        this.actor.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});

        if (viaKeyboard) {
            this._grab = Main.pushModal(this.actor, {actionMode: Shell.ActionMode.POPUP});
            this.actor.connect('key-press-event', (_a, ev) => this._onKey(ev));
            this._stageId = global.stage.connect('captured-event', (_s, ev) => {
                if (ev.type() === Clutter.EventType.BUTTON_PRESS) {
                    const [x, y] = ev.get_coords();
                    if (!this.contains(x, y)) {
                        this._ext.closeMenu();
                        return Clutter.EVENT_STOP;
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            });
            this._first?.grab_key_focus();
        }

        this._unmanagedId = win.connect('unmanaged', () => this._ext.closeMenu());
    }

    _makeButton(item) {
        const b = new St.Button({style_class: 'layouts-tile', can_focus: true, track_hover: true});
        const screen = new St.Widget({style_class: 'layouts-screen', width: ICON_W, height: ICON_H});
        const parts = item.icon ?? [item.r];
        parts.forEach((r, i) => {
            const w = new St.Widget({style_class: i === 0 ? 'layouts-region' : 'layouts-region-dim'});
            const iw = ICON_W - 2 * INSET, ih = ICON_H - 2 * INSET;
            w.set_position(Math.round(INSET + r[0] * iw), Math.round(INSET + r[1] * ih));
            w.set_size(Math.max(2, Math.round(r[2] * iw) - (r[2] < 1 ? 1 : 0)),
                Math.max(2, Math.round(r[3] * ih) - (r[3] < 1 ? 1 : 0)));
            screen.add_child(w);
        });
        b.set_child(screen);
        const hint = () => {
            this._hint.text = b.hover || b.has_key_focus() ? item.name : ' ';
        };
        b.connect('notify::hover', hint);
        b.connect('key-focus-in', hint);
        b.connect('clicked', () => this._ext.run(this.win, item));
        return b;
    }

    _textButton(label, id) {
        const b = new St.Button({style_class: 'layouts-text', label, can_focus: true, x_expand: true});
        b.connect('clicked', () => this._ext.run(this.win, {id}));
        return b;
    }

    _place([ax, ay]) {
        const [, natW] = this.actor.get_preferred_width(-1);
        const [, natH] = this.actor.get_preferred_height(natW);
        const mon = Main.layoutManager.monitors[this.win.get_monitor()] ?? Main.layoutManager.primaryMonitor;
        let x = Math.round(ax - natW / 2);
        let y = Math.round(ay);
        x = Math.max(mon.x + 8, Math.min(x, mon.x + mon.width - natW - 8));
        y = Math.max(mon.y + 8, Math.min(y, mon.y + mon.height - natH - 8));
        this.actor.set_position(x, y);
    }

    _onKey(ev) {
        const sym = ev.get_key_symbol();
        const dirs = {
            [Clutter.KEY_Left]: St.DirectionType.LEFT, [Clutter.KEY_Right]: St.DirectionType.RIGHT,
            [Clutter.KEY_Up]: St.DirectionType.UP, [Clutter.KEY_Down]: St.DirectionType.DOWN,
        };
        if (sym === Clutter.KEY_Escape) {
            this._ext.closeMenu();
            return Clutter.EVENT_STOP;
        }
        if (sym in dirs) {
            const focus = global.stage.get_key_focus();
            this.actor.navigate_focus(focus, dirs[sym], false);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    get viaKeyboard() {
        return this._keyboard;
    }

    contains(x, y) {
        const [ax, ay] = this.actor.get_transformed_position();
        const [w, h] = this.actor.get_transformed_size();
        return x >= ax - 6 && x <= ax + w + 6 && y >= ay - 6 && y <= ay + h + 6;
    }

    destroy() {
        if (this._stageId)
            global.stage.disconnect(this._stageId);
        if (this._grab)
            Main.popModal(this._grab);
        this._grab = null;
        this.win.disconnect(this._unmanagedId);
        const a = this.actor;
        a.ease({
            opacity: 0, duration: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => a.destroy(),
        });
    }
}

export default class LayoutsExtension {
    constructor(ext) {
        this._ext = ext;
    }

    enable() {
        this._settings = this._ext.getSettings();
        this._saved = new WeakMap();
        this._menu = null;
        this._hoverWin = null;
        this._hoverSince = 0;
        this._outsideSince = 0;

        Main.wm.addKeybinding('show-layouts', this._settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL, () => this._openForFocus());

        this._poll = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            try {
                this._tick();
            } catch (e) {
                console.error(`[layouts] ${e}`);
            }
            return GLib.SOURCE_CONTINUE;
        });

        this._reveal = new PinnedPanel();
        this._overviewId = Main.overview.connect('showing', () => {
            this.closeMenu();
            this._reveal?.hide();
        });
        this._wsId = global.workspace_manager.connect('active-workspace-changed', () => {
            this.closeMenu();
            this._reveal?.hide();
        });

        this._lights = new Map();
        this._createdId = global.display.connect('window-created', (_d, win) => this._watch(win));
        for (const a of global.get_window_actors())
            this._watch(a.meta_window);
        // Keep the patch colour in step with the focused window's title bar.
        // Each sample renders and reads back a pixel (a dropped frame), so
        // sample when focus changes, plus a slow refresh (every 2 minutes)
        // for apps that recolour their title bar on their own.
        this._focusId = global.display.connect('notify::focus-window', () => {
            this._lights.get(global.display.get_focus_window())?._resampleSoon();
        });
        this._sampleTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 120, () => {
            const f = global.display.get_focus_window();
            this._lights.get(f)?.sample();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _watch(win) {
        if (!win || win._layoutsWatched)
            return;
        win._layoutsWatched = true;
        const tryAttach = () => {
            if (this._lights?.has(win) || !this._lights)
                return;
            const actor = win.get_compositor_private();
            const p = overlayProfile(win);
            if (!actor || !p)
                return;
            this._lights.set(win, new TrafficLights(this, win, actor, p));
        };
        const ids = [
            win.connect('notify::wm-class', tryAttach),
            win.connect('shown', tryAttach),
            win.connect('unmanaged', () => {
                ids.forEach(id => win.disconnect(id));
                this._lights?.get(win)?.destroy();
                this._lights?.delete(win);
                delete win._layoutsWatched;
            }),
        ];
        win._layoutsIds = ids;
        tryAttach();
    }

    disable() {
        Main.wm.removeKeybinding('show-layouts');
        GLib.source_remove(this._poll);
        Main.overview.disconnect(this._overviewId);
        global.workspace_manager.disconnect(this._wsId);
        this.closeMenu();
        this._reveal.destroy();
        this._reveal = null;
        global.display.disconnect(this._createdId);
        GLib.source_remove(this._sampleTimer);
        global.display.disconnect(this._focusId);
        for (const t of this._lights.values())
            t.destroy();
        for (const a of global.get_window_actors()) {
            const w = a.meta_window;
            w._layoutsIds?.forEach(id => w.disconnect(id));
            delete w._layoutsIds;
            delete w._layoutsWatched;
        }
        this._lights = null;
        this._settings = null;
        this._saved = null;
    }

    hasSaved(win) {
        return this._saved.has(win);
    }

    // ---- hover detection ----

    _windowAt(x, y) {
        const ws = global.workspace_manager.get_active_workspace();
        const actors = global.get_window_actors();
        for (let i = actors.length - 1; i >= 0; i--) {
            const win = actors[i].meta_window;
            if (!win || win.minimized || !actors[i].visible || !win.located_on_workspace(ws))
                continue;
            const r = win.get_frame_rect();
            if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height)
                return win;
        }
        return null;
    }

    windowAt(x, y) {
        return this._windowAt(x, y);
    }

    // Screen rect of the window's green button, or null if we don't know it.
    _greenRect(win) {
        if (!eligible(win) || win.is_fullscreen())
            return null;
        const t = this._lights.get(win);
        if (t)
            return t.greenRect();
        if (!hasKnownTitlebar(win))
            return null;
        const r = win.get_frame_rect();
        return {x: r.x + GREEN.x0, y: r.y + GREEN.y0, w: GREEN.x1 - GREEN.x0, h: GREEN.y1 - GREEN.y0};
    }

    _inGreenZone(win, x, y) {
        const g = this._greenRect(win);
        const m = 4;
        return !!g && x >= g.x - m && x <= g.x + g.w + m && y >= g.y - m && y <= g.y + g.h + m;
    }

    _tick() {
        if (Main.overview.visible || Main.modalCount > (this._menu?.viaKeyboard ? 1 : 0))
            return;
        const [x, y, mods] = global.get_pointer();
        const now = GLib.get_monotonic_time() / 1000;

        if (!this._menu && this._reveal.tick(x, y, mods, now))
            return;

        if (this._menu) {
            if (this._menu.viaKeyboard)
                return;
            const inside = this._menu.contains(x, y) || this._inGreenZone(this._menu.win, x, y);
            if (inside) {
                this._outsideSince = 0;
            } else {
                this._outsideSince ||= now;
                if (now - this._outsideSince > CLOSE_GRACE_MS)
                    this.closeMenu();
            }
            return;
        }

        // Don't pop up while a button is held (dragging, selecting).
        if (mods & (Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK)) {
            this._hoverWin = null;
            return;
        }

        const win = this._windowAt(x, y);
        if (win && this._inGreenZone(win, x, y)) {
            if (this._hoverWin !== win) {
                this._hoverWin = win;
                this._hoverSince = now;
            } else if (now - this._hoverSince >= this._settings.get_int('hover-delay')) {
                const g = this._greenRect(win);
                this._open(win, [g.x + g.w / 2, g.y + g.h + 6], false);
            }
        } else {
            this._hoverWin = null;
        }
    }

    _openForFocus() {
        const win = global.display.get_focus_window();
        if (!eligible(win))
            return;
        if (this._menu) {
            this.closeMenu();
            return;
        }
        const r = win.get_frame_rect();
        const mon = Main.layoutManager.monitors[win.get_monitor()];
        const ax = Math.min(Math.max(r.x + r.width / 2, mon.x), mon.x + mon.width);
        const ay = Math.max(r.y + 40, mon.y + 40);
        this._open(win, [ax, ay], true);
    }

    _open(win, anchor, viaKeyboard) {
        this.closeMenu();
        this._outsideSince = 0;
        this._menu = new LayoutMenu(this, win, anchor, viaKeyboard);
    }

    closeMenu() {
        this._menu?.destroy();
        this._menu = null;
        this._hoverWin = null;
    }

    // ---- layouts ----

    run(win, item) {
        this.closeMenu();
        if (!win.get_compositor_private())
            return;
        const ws = win.get_workspace();
        switch (item.id) {
        case 'fullscreen':
            win.make_fullscreen();
            return;
        case 'restore': {
            const r = this._saved.get(win);
            if (r) {
                this._prepare(win);
                win.move_resize_frame(true, r.x, r.y, r.width, r.height);
                this._saved.delete(win);
            }
            return;
        }
        case 'center': {
            const wa = win.get_work_area_current_monitor();
            const f = win.get_frame_rect();
            const w = Math.min(f.width, Math.round(wa.width * 0.8));
            const h = Math.min(f.height, Math.round(wa.height * 0.85));
            this._remember(win);
            this._prepare(win);
            win.move_resize_frame(true, wa.x + Math.round((wa.width - w) / 2), wa.y + Math.round((wa.height - h) / 2), w, h);
            return;
        }
        case 'pair': {
            this._tile(win, [0, 0, 0.5, 1]);
            const other = global.display.get_tab_list(Meta.TabList.NORMAL, ws)
                .find(w => w !== win && eligible(w) && w.get_monitor() === win.get_monitor());
            if (other)
                this._tile(other, [0.5, 0, 0.5, 1]);
            return;
        }
        case 'grid': {
            const wins = global.display.get_tab_list(Meta.TabList.NORMAL, ws)
                .filter(w => eligible(w) && w.get_monitor() === win.get_monitor() && canResize(w));
            wins.sort((a, b) => (a === win ? -1 : b === win ? 1 : 0));
            const n = wins.length;
            const cols = Math.ceil(Math.sqrt(n));
            const rows = Math.ceil(n / cols);
            wins.forEach((w, i) => {
                const row = Math.floor(i / cols);
                const inRow = row === rows - 1 ? n - row * cols : cols; // last row stretches
                const col = i - row * cols;
                this._tile(w, [col / inRow, row / rows, 1 / inRow, 1 / rows]);
            });
            win.activate(global.get_current_time());
            return;
        }
        default:
            if (item.r)
                this._tile(win, item.r);
        }
    }

    _remember(win) {
        if (!this._saved.has(win) && !win.is_maximized() && !win.is_fullscreen())
            this._saved.set(win, win.get_frame_rect());
    }

    _prepare(win) {
        if (win.is_fullscreen())
            win.unmake_fullscreen();
        if (win.is_maximized())
            win.unmaximize();
    }

    _tile(win, [fx, fy, fw, fh]) {
        if (!canResize(win) && !(fx === 0 && fy === 0 && fw === 1 && fh === 1))
            return;
        const wa = win.get_work_area_current_monitor();
        const g = this._settings.get_int('gap');
        // Outer margin g, gap between tiles g.
        const ax = wa.x + g / 2, ay = wa.y + g / 2, aw = wa.width - g, ah = wa.height - g;
        const x = Math.round(ax + fx * aw + g / 2);
        const y = Math.round(ay + fy * ah + g / 2);
        const w = Math.round(fw * aw - g);
        const h = Math.round(fh * ah - g);
        this._remember(win);
        this._prepare(win);
        win.move_resize_frame(true, x, y, w, h);
    }
}
