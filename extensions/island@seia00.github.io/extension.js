// Island Notch: one centered black notch in the top bar.
// Collapsed: [cover] time [visualizer] [agents running]. Hover: it grows into a
// hub with tabs: Now Playing, System, Sound, Agents. Click a tab or scroll to
// switch; the notch reshapes to fit each tab. Click the clock for the calendar.
//
// Performance notes:
// - Idle cost is ~zero: tabs only work while open; in the background only a
//   2 s /proc read (graph history) and a 10 s file-mtime check (agent dot) run.
// - Visualizer runs only while music plays AND the collapsed notch is on screen.
// - Every shape change is one frame-synced timeline that sets size, position,
//   corner radius and content fades together, so nothing drifts or wobbles.
// - The notch follows the top bar's visibility instead of hiding itself in
//   fullscreen, so it comes back with the top bar when that is revealed.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GnomeDesktop from 'gi://GnomeDesktop';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {adjustAnimationTime} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {easeOutBack, easeOutCubic, smooth, label, setText, rgba, Pulse} from './util.js';
import {Media, DEFAULT_ACCENT} from './media.js';
import {SystemTab} from './system.js';
import {SoundTab} from './sound.js';
import {AgentsTab} from './agentsTab.js';

const EXPANDED_WIDTH = 440;
// Motion tuning. Expand: quick start, a ~3% overshoot that settles softly.
// Collapse: a little faster, no overshoot. Hover delays stop accidental opens.
const EXPAND_MS = 440;
const EXPAND_BOUNCE = 0.9;   // easeOutBack strength: 0 = none, 1.7 = a 10% bounce
const COLLAPSE_MS = 320;
const SWITCH_MS = 340;       // changing tab
const RESIZE_MS = 240;       // content changed size (clock, song, lists)
const HOVER_IN_MS = 90;
const HOVER_OUT_MS = 200;
const EXPANDED_SCALE_FROM = 0.95;
const TAB_W = 34, TAB_GAP = 4;
const SCROLL_COOLDOWN_MS = 220;
const VIZ_BARS = 4;
const VIZ_HEIGHT = 14;
const VIZ_FPS = 15;
const TAB_NAMES = ['Now Playing', 'System', 'Sound'];

function hasAgentData() {
    const claudeProjects = GLib.build_filenamev([GLib.get_home_dir(), '.claude', 'projects']);
    const qwenStatus = GLib.build_filenamev([GLib.get_user_cache_dir(), 'qwen-worker', 'status.json']);
    return GLib.file_test(claudeProjects, GLib.FileTest.EXISTS) ||
        GLib.file_test(qwenStatus, GLib.FileTest.EXISTS);
}

// Builds its tab on first use (or when warm() is called), so login only pays
// for the pill. Forwards the tab interface to the real tab once it exists.
class LazyTab {
    constructor(build, title, icon) {
        this.title = title;
        this.icon = icon;
        this._build = build;
        this.real = null;
        this._started = false;
        this._accent = null;
        this.actor = new St.Bin({x_expand: true, y_align: Clutter.ActorAlign.START});
    }

    warm() {
        if (this.real || !this._build)
            return;
        const build = this._build;
        this._build = null;
        this.real = build();
        this.actor.set_child(this.real.actor);
        if (this._accent)
            this.real.setAccent?.(this._accent);
        if (this._started)
            this.real.start();
    }

    start() {
        this._started = true;
        if (this.real)
            this.real.start();
        else
            this.warm();
    }

    stop() {
        this._started = false;
        this.real?.stop();
    }

    setAccent(c) {
        this._accent = c;
        this.real?.setAccent?.(c);
    }

    destroy() {
        this._build = null;
        this.real?.destroy();
        this.real = null;
        this.actor.destroy();
    }
}

// Stand-in for a tab whose constructor threw: says so instead of breaking the notch.
class BrokenTab {
    constructor(title, icon, err) {
        this.title = title;
        this.icon = icon;
        this.actor = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'island-empty', x_expand: true});
        this.actor.add_child(new St.Icon({icon_name: 'dialog-warning-symbolic', style_class: 'island-empty-icon'}));
        this.actor.add_child(label(`${title} couldn't start`, 'island-empty-title', {xAlign: Clutter.ActorAlign.CENTER}));
        this.actor.add_child(label(String(err).slice(0, 80), 'island-empty-sub', {xAlign: Clutter.ActorAlign.CENTER, ellipsize: true}));
    }

    start() {}

    stop() {}

    destroy() {
        this.actor.destroy();
    }
}

export default class IslandExtension extends Extension {
    enable() {
        // if setting up fails halfway, undo what was done so the stock clock comes back
        try {
            this._enable();
        } catch (e) {
            try {
                this.disable();
            } catch (e2) {}
            throw e;
        }
    }

    _enable() {
        this.cancellable = new Gio.Cancellable();
        this.cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'island-notch']);
        GLib.mkdir_with_parents(this.cacheDir, 0o700);
        this.accent = DEFAULT_ACCENT;
        this._expandedState = false;
        this._timeouts = new Set();
        this._radius = -1;
        this._cw = 0;
        this._cur = 0;
        this._agentCount = 0;
        this._agentsAvailable = hasAgentData();

        // Hide the stock clock but keep its button (invisible, under the notch)
        // so the calendar menu still opens centered below the top bar.
        this._dateMenu = Main.panel.statusArea.dateMenu;
        this._dateMenuOpacity = this._dateMenu.opacity;
        this._dateMenu.opacity = 0;

        this._compactH = Math.max(Main.panel.height - 6, 22);
        this._w = 0;
        this._h = this._compactH;
        this._buildUi();

        // a tab that fails to start shows an error card instead of taking the notch down
        const make = (Tab, title, icon) => {
            try {
                return new Tab(this);
            } catch (e) {
                console.error(`[island] ${title} tab failed: ${e}\n${e.stack}`);
                return new BrokenTab(title, icon, e);
            }
        };
        this._media = make(Media, 'Playing', 'audio-x-generic-symbolic');
        if (!(this._media instanceof Media))
            this._media = null;
        const lazy = (Tab, title, icon) => new LazyTab(() => make(Tab, title, icon), title, icon);
        this._tabs = [
            this._media ?? new BrokenTab('Playing', 'audio-x-generic-symbolic', 'Media failed to start'),
            lazy(SystemTab, 'System', 'utilities-system-monitor-symbolic'),
            lazy(SoundTab, 'Sound', 'audio-volume-high-symbolic'),
        ];
        this._tabNames = [...TAB_NAMES];
        if (this._agentsAvailable) {
            this._tabs.push(lazy(AgentsTab, 'Agents', 'system-run-symbolic'));
            this._tabNames.push('Agents');
        }
        this._buildTabs();
        this._warmLater();

        this._clock = new GnomeDesktop.WallClock();
        this._clockId = this._clock.connect('notify::clock', () => this._updateTime());
        this._updateTime();

        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._recenter());
        // Show and slide with the top bar (hidden over fullscreen windows unless revealed).
        this._panelVisId = Main.layoutManager.panelBox.connect('notify::visible', () => this._syncPanel());
        this._panelSlideId = Main.panel.connect('notify::translation-y', () => this._syncPanel());

        this.setAccent(this.accent);
        // settle at the measured size (startup updates may have begun a resize)
        this._stopMorph();
        this._measureCompact();
        this._applyGeometry(this._cw, this._compactH, true);
        this._syncPanel();
    }

    // Build the other tabs once login has settled, one per idle slot, so the
    // agent dot and the graphs' history come alive without competing with
    // the startup animation and apps opening.
    _warmLater() {
        const WARM_DELAY_S = 12;
        const go = () => {
            const id = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, WARM_DELAY_S, () => {
                this._timeouts?.delete(id);
                this._warmNext();
                return GLib.SOURCE_REMOVE;
            });
            this._timeouts.add(id);
        };
        if (Main.layoutManager._startingUp) {
            this._startupId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(this._startupId);
                this._startupId = 0;
                go();
            });
        } else {
            go();
        }
    }

    _warmNext() {
        if (!this._tabs)
            return;
        const next = this._tabs.find(t => t instanceof LazyTab && !t.real);
        if (!next)
            return;
        next.warm();
        const id = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._timeouts?.delete(id);
            this._warmNext();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    disable() {
        if (this._followId)
            GLib.Source.remove(this._followId);
        this._followId = 0;
        if (this._startupId)
            Main.layoutManager.disconnect(this._startupId);
        this._startupId = 0;
        this.cancellable?.cancel();
        this.cancellable = null;
        for (const id of this._timeouts ?? [])
            GLib.Source.remove(id);
        this._timeouts = null;
        this._stopMorph();
        this._stopViz();
        this._agentPulse?.stop();
        for (const t of this._tabs ?? []) {
            try {
                t.stop();
                t.destroy();
            } catch (e) {
                console.error(`[island] ${e}`);
            }
        }
        this._tabs = null;
        this._tabNames = null;
        this._media = null;
        if (this._panelVisId) {
            Main.layoutManager.panelBox.disconnect(this._panelVisId);
            this._panelVisId = null;
        }
        if (this._panelSlideId) {
            Main.panel.disconnect(this._panelSlideId);
            this._panelSlideId = null;
        }
        if (this._clockId) {
            this._clock.disconnect(this._clockId);
            this._clockId = null;
        }
        this._clock = null;
        if (this._monitorsId) {
            Main.layoutManager.disconnect(this._monitorsId);
            this._monitorsId = null;
        }
        if (this._island) {
            Main.layoutManager.removeChrome(this._island);
            this._island.destroy();
            this._island = null;
        }
        if (this._dateMenu) {
            this._dateMenu.opacity = this._dateMenuOpacity ?? 255;
            this._dateMenu = null;
        }
        this._vizBars = null;
    }

    // ---------- API for the tabs ----------

    relayout() {
        if (this._expandedState && !this._morphTl)
            this._settle();
    }

    _followSoon() {
        if (this._followId || !this._expandedState)
            return;
        this._followId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._followId = 0;
            this.relayout();
            return GLib.SOURCE_REMOVE;
        });
    }

    isShowing(tab) {
        const t = this._tabs?.[this._cur];
        return this._expandedState && (t === tab || t?.real === tab);
    }

    onMediaChanged() {
        if (!this._island || !this._media)
            return;
        const st = this._media.state;
        this._artSmall.visible = !!st.player;
        this._artSmall.set_style(st.artUri ? `background-image: url("${st.artUri}");` : '');
        this._artSmall[st.isVideo ? 'add_style_class_name' : 'remove_style_class_name']('island-art-small-video');
        this._viz.visible = !!st.player;
        this._updateViz();
        this._compactChanged();
    }

    setAccent(c) {
        this.accent = c;
        if (!this._island)
            return;
        for (const bar of this._vizBars)
            bar.set_style(`background-color: ${rgba(c)};`);
        this._tabHighlight?.set_style(`background-color: ${rgba(c, 0.22)};`);
        for (const t of this._tabs ?? [])
            t.setAccent?.(c);
    }

    setAgentCount(n) {
        if (!this._island || !this._agentsAvailable || n === this._agentCount)
            return;
        this._agentCount = n;
        this._agents.visible = n > 0;
        setText(this._agentLabel, n > 1 ? String(n) : '');
        this._agentLabel.visible = n > 1;
        if (n > 0)
            this._agentPulse.start();
        else
            this._agentPulse.stop();
        this._compactChanged();
    }

    // ---------- helpers ----------

    _later(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts?.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
        return id;
    }

    _cancelLater(id) {
        if (id && this._timeouts?.has(id)) {
            GLib.Source.remove(id);
            this._timeouts.delete(id);
        }
        return null;
    }

    // ---------- UI ----------

    _buildUi() {
        this._island = new St.Widget({
            style_class: 'island',
            reactive: true,
            track_hover: true,
            clip_to_allocation: true,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._setRadius(this._compactH);

        // collapsed content
        this._compact = new St.BoxLayout({style_class: 'island-compact', height: this._compactH});
        this._artSmall = new St.Bin({style_class: 'island-art-small', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._time = label('', 'island-time');
        this._viz = new St.BoxLayout({style_class: 'island-viz', y_align: Clutter.ActorAlign.CENTER, visible: false, height: VIZ_HEIGHT});
        this._vizBars = [];
        for (let i = 0; i < VIZ_BARS; i++) {
            // fixed-height bars scaled vertically: no relayout per frame
            const bar = new St.Widget({style_class: 'island-viz-bar', height: VIZ_HEIGHT});
            bar.set_pivot_point(0.5, 0.5);
            bar.scale_y = 0.25;
            this._viz.add_child(bar);
            this._vizBars.push(bar);
        }
        this._agents = new St.BoxLayout({style_class: 'island-agents', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._agentDot = new St.Widget({style_class: 'island-agent-dot', y_align: Clutter.ActorAlign.CENTER});
        this._agentLabel = label('', 'island-agent-count');
        // breathes for three slow cycles when the agent count changes, then rests lit
        this._agentPulse = new Pulse(this._agentDot, {min: 90, settleMs: 6600});
        this._agents.add_child(this._agentDot);
        this._agents.add_child(this._agentLabel);
        const compactChildren = [this._artSmall, this._time, this._viz];
        if (this._agentsAvailable)
            compactChildren.push(this._agents);
        for (const a of compactChildren)
            this._compact.add_child(a);
        this._island.add_child(this._compact);

        // expanded content (fixed width so nothing reflows while the notch animates)
        this._expanded = new St.BoxLayout({
            style_class: 'island-expanded',
            orientation: Clutter.Orientation.VERTICAL,
            width: EXPANDED_WIDTH,
            opacity: 0,
            visible: false,
        });
        const header = new St.BoxLayout({style_class: 'island-header', x_expand: true});
        // fixed positions: the highlight sits exactly under tab 0 and slides by
        // translation (a BinLayout would centre it)
        this._tabBar = new St.Widget({style_class: 'island-tabbar', layout_manager: new Clutter.FixedLayout(), y_align: Clutter.ActorAlign.CENTER});
        this._tabHighlight = new St.Widget({style_class: 'island-tab-highlight', x: 0, y: 0, width: TAB_W, height: 28});
        this._tabBox = new St.BoxLayout({style: `spacing: ${TAB_GAP}px;`, x: 0, y: 0});
        this._tabBar.add_child(this._tabHighlight);
        this._tabBar.add_child(this._tabBox);
        this._tabTitle = label('', 'island-tab-title', {expand: true});
        this._clockBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER, reactive: true, style_class: 'island-clockbox'});
        this._bigTime = label('', 'island-bigtime', {xAlign: Clutter.ActorAlign.END});
        this._date = label('', 'island-date', {xAlign: Clutter.ActorAlign.END});
        this._clockBox.add_child(this._bigTime);
        this._clockBox.add_child(this._date);
        header.add_child(this._tabBar);
        header.add_child(this._tabTitle);
        header.add_child(this._clockBox);
        this._expanded.add_child(header);
        this._stack = new St.Widget({style_class: 'island-stack', layout_manager: new Clutter.BinLayout(), x_expand: true});
        this._expanded.add_child(this._stack);
        this._island.add_child(this._expanded);
        // Whenever anything inside asks for a new layout (cover art loaded,
        // buttons shown, a tab's rows changed), re-measure once things are
        // idle, so the notch always fits what it shows.
        this._expanded.connect('queue-relayout', () => this._followSoon());

        this._expanded.set_pivot_point(0.5, 0);
        this._expanded.scale_x = this._expanded.scale_y = EXPANDED_SCALE_FROM;
        this._island.connect('notify::hover', () => this._onHover());
        // hidden in fullscreen / not on screen -> stop the visualizer
        this._island.connect('notify::mapped', () => this._updateViz());
        this._island.connect('scroll-event', (_a, ev) => this._onScroll(ev));
        this._island.connect('button-release-event', (_a, event) => this._onClick(event));

        // No trackFullscreen: _syncPanel ties us to the top bar instead, so a
        // fullscreen reveal brings the notch back along with it.
        Main.layoutManager.addChrome(this._island);
    }

    _buildTabs() {
        this._tabButtons = this._tabs.map((tab, i) => {
            const b = new St.Button({
                style_class: 'island-tab', can_focus: true, width: TAB_W, height: 28,
                child: new St.Icon({icon_name: tab.icon, style_class: 'island-tab-icon'}),
            });
            b.connect('clicked', () => this._selectTab(i));
            this._tabBox.add_child(b);
            tab.actor.visible = i === this._cur;
            this._stack.add_child(tab.actor);
            return b;
        });
        this._markTab();
    }

    _markTab() {
        this._tabButtons.forEach((b, i) => b[i === this._cur ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('checked'));
        setText(this._tabTitle, this._tabNames[this._cur]);
        this._tabHighlight.ease({
            translation_x: this._cur * (TAB_W + TAB_GAP),
            duration: adjustAnimationTime(260), mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    }

    _onClick(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        // buttons, sliders and lists handle their own clicks
        const [x, y] = event.get_coords();
        let onClock = false;
        for (let a = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            a && a !== this._island; a = a.get_parent()) {
            if (a === this._clockBox)
                onClock = true;
            else if (a.can_focus)
                return Clutter.EVENT_PROPAGATE;
        }
        // the clock opens the calendar; elsewhere in the open notch does nothing
        if (this._expandedState && !onClock)
            return Clutter.EVENT_STOP;
        this._collapse();
        this._dateMenu?.menu.toggle();
        return Clutter.EVENT_STOP;
    }

    _onScroll(ev) {
        if (!this._expandedState)
            return Clutter.EVENT_PROPAGATE;
        let step = 0;
        switch (ev.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
        case Clutter.ScrollDirection.LEFT:
            step = -1;
            break;
        case Clutter.ScrollDirection.DOWN:
        case Clutter.ScrollDirection.RIGHT:
            step = 1;
            break;
        case Clutter.ScrollDirection.SMOOTH: {
            const [dx, dy] = ev.get_scroll_delta();
            this._scrollAcc = (this._scrollAcc ?? 0) + (Math.abs(dy) >= Math.abs(dx) ? dy : dx);
            if (Math.abs(this._scrollAcc) >= 1) {
                step = Math.sign(this._scrollAcc);
                this._scrollAcc = 0;
            }
            break;
        }
        }
        const now = GLib.get_monotonic_time() / 1000;
        if (step && now - (this._lastScroll ?? 0) > SCROLL_COOLDOWN_MS) {
            this._lastScroll = now;
            const n = this._tabs.length;
            this._selectTab((this._cur + step + n) % n);
        }
        return Clutter.EVENT_STOP;
    }

    _syncPanel() {
        if (!this._island)
            return;
        const shown = Main.layoutManager.panelBox.visible;
        this._island.translation_y = Main.panel.translation_y;
        if (shown === this._island.visible)
            return;
        this._island.visible = shown;
        if (!shown) {
            this._hoverIn = this._cancelLater(this._hoverIn);
            this._hoverOut = this._cancelLater(this._hoverOut);
            this._snapCollapsed();
        }
    }

    _setRadius(h) {
        // full capsule when collapsed, softer notch corners when expanded;
        // restyle only when the value actually changes (a few frames per animation)
        const r = Math.round(Math.min(h / 2, 30));
        if (r === this._radius)
            return;
        this._radius = r;
        this._island.set_style(`border-radius: ${r}px;`);
    }

    _measureCompact() {
        this._cw = Math.ceil(this._compact.get_preferred_width(-1)[1]);
        return this._cw;
    }

    _measureExpanded() {
        return Math.ceil(this._expanded.get_preferred_height(EXPANDED_WIDTH)[1]);
    }

    _recenter() {
        this._applyGeometry(this._w, this._h, true);
    }

    // Size and place the notch, centered on the primary monitor. Mid-animation
    // the edges move by sub-pixels (smooth, symmetric); at rest x is snapped.
    // Both content layers sit at fixed whole-pixel screen positions, so the
    // text never jitters while the shape grows around it.
    _applyGeometry(w, h, atRest = false) {
        const mon = Main.layoutManager.primaryMonitor;
        if (!this._island || !mon)
            return;
        this._w = w;
        this._h = h;
        const cx = mon.x + mon.width / 2;
        const x = atRest ? Math.round(cx - w / 2) : cx - w / 2;
        this._island.set_position(x, mon.y + Math.round((Main.panel.height - this._compactH) / 2));
        this._island.set_size(w, h);
        this._compact.set_position(Math.round(cx - this._cw / 2) - x, 0);
        this._expanded.set_position(Math.round(cx - EXPANDED_WIDTH / 2) - x, 0);
        this._setRadius(h);
    }

    // call after anything in the collapsed row changes size
    _compactChanged() {
        const old = this._cw;
        if (this._measureCompact() === old || this._expandedState || !this._island)
            return;
        // a morph in flight re-targets itself when it finishes (see _settle)
        if (!this._morphTl)
            this._morph(this._cw, this._compactH, RESIZE_MS, easeOutCubic, []);
    }

    // After a morph: if what we show changed size meanwhile, follow it.
    _settle() {
        if (this._expandedState) {
            const h = this._measureExpanded();
            if (Math.abs(this._h - h) > 1 || Math.abs(this._w - EXPANDED_WIDTH) > 0.5)
                this._morph(EXPANDED_WIDTH, h, RESIZE_MS, easeOutCubic, []);
        } else if (Math.abs(this._w - this._cw) > 0.5) {
            this._morph(this._cw, this._compactH, RESIZE_MS, easeOutCubic, []);
        }
    }

    // ---------- one timeline for every shape change ----------

    // Animate to (toW, toH) with `curve`, plus property tracks that run on the
    // same clock: {actor, prop, to, a, b} goes from its current value to `to`
    // between progress a and b. Starting from current values means an
    // interrupted expand/collapse reverses smoothly from wherever it is.
    _morph(toW, toH, ms, curve, tracks, onDone = null) {
        this._stopMorph();
        const fromW = this._w, fromH = this._h;
        const ts = tracks.map(tr => ({...tr, from: tr.actor[tr.prop]}));
        const step = t => {
            const k = curve(t);
            this._applyGeometry(fromW + (toW - fromW) * k, fromH + (toH - fromH) * k, t >= 1);
            for (const tr of ts) {
                const v = tr.from + (tr.to - tr.from) * smooth(tr.a, tr.b, t);
                tr.actor[tr.prop] = tr.prop === 'opacity' ? Math.round(v) : v;
            }
        };
        const finish = () => {
            step(1);
            onDone?.();
            this._settle();
        };

        const duration = adjustAnimationTime(ms);
        if (!duration || !this._island.mapped) {
            finish();
            return;
        }
        const tl = new Clutter.Timeline({actor: this._island, duration});
        tl.connect('new-frame', () => step(tl.get_progress()));
        tl.connect('completed', () => {
            this._endMorph(tl);
            finish();
        });
        // like the shell's own ease(): keep frames composited (no direct
        // scanout of a fullscreen window under us) while animating
        global.compositor.disable_unredirect();
        global.begin_work();
        this._morphTl = tl;
        tl.start();
    }

    _endMorph(tl) {
        if (!tl || this._morphTl !== tl)
            return;
        this._morphTl = null;
        global.compositor.enable_unredirect();
        global.end_work();
    }

    _stopMorph() {
        const tl = this._morphTl;
        if (!tl)
            return;
        this._endMorph(tl);
        tl.stop();
    }

    // tracks that bring the open notch fully in, whatever state it was in
    _openTracks() {
        const ex = this._expanded;
        return [
            {actor: this._compact, prop: 'opacity', to: 0, a: 0, b: 0.22},
            {actor: ex, prop: 'opacity', to: 255, a: 0.18, b: 0.62},
            {actor: ex, prop: 'scale_x', to: 1, a: 0.1, b: 0.85},
            {actor: ex, prop: 'scale_y', to: 1, a: 0.1, b: 0.85},
        ];
    }

    _snapCollapsed() {
        this._stopMorph();
        if (this._expandedState)
            this._tabs[this._cur].stop();
        this._expandedState = false;
        this._measureCompact();
        this._expanded.visible = false;
        this._expanded.opacity = 0;
        this._expanded.scale_x = this._expanded.scale_y = EXPANDED_SCALE_FROM;
        this._compact.opacity = 255;
        this._tabs.forEach((t, i) => {
            t.actor.visible = i === this._cur;
            t.actor.opacity = 255;
            t.actor.translation_x = 0;
        });
        this._applyGeometry(this._cw, this._compactH, true);
        this._updateViz();
    }

    // ---------- expand / collapse / switch ----------

    _onHover() {
        if (this._island.hover) {
            this._hoverOut = this._cancelLater(this._hoverOut);
            if (!this._expandedState && !this._hoverIn) {
                this._hoverIn = this._later(HOVER_IN_MS, () => {
                    this._hoverIn = null;
                    this._expand();
                });
            }
        } else {
            this._hoverIn = this._cancelLater(this._hoverIn);
            if (this._expandedState && !this._hoverOut) {
                this._hoverOut = this._later(HOVER_OUT_MS, () => {
                    this._hoverOut = null;
                    this._collapse();
                });
            }
        }
    }

    _expand() {
        if (this._expandedState || !this._island)
            return;
        this._expandedState = true;
        this._updateViz();
        this._tabs.forEach((t, i) => {
            t.actor.visible = i === this._cur;
            t.actor.opacity = 255;
            t.actor.translation_x = 0;
        });
        this._expanded.visible = true;
        this._tabs[this._cur].start();
        const height = this._measureExpanded();

        // over everything else in the top layer (e.g. a fullscreen reveal strip)
        const parent = this._island.get_parent();
        if (parent?.contains(global.top_window_group))
            parent.set_child_below_sibling(this._island, global.top_window_group);
        else
            parent?.set_child_above_sibling(this._island, null);

        // the pill's content fades out early, the notch's content fades in once
        // there is room for it, with a slight grow so it settles into place
        this._morph(EXPANDED_WIDTH, height, EXPAND_MS, easeOutBack(EXPAND_BOUNCE), this._openTracks());
    }

    _collapse() {
        if (!this._expandedState || !this._island)
            return;
        this._expandedState = false;
        this._tabs[this._cur].stop();
        const ex = this._expanded;
        this._morph(this._cw, this._compactH, COLLAPSE_MS, easeOutCubic, [
            {actor: ex, prop: 'opacity', to: 0, a: 0, b: 0.35},
            {actor: ex, prop: 'scale_x', to: EXPANDED_SCALE_FROM, a: 0, b: 0.6},
            {actor: ex, prop: 'scale_y', to: EXPANDED_SCALE_FROM, a: 0, b: 0.6},
            {actor: this._compact, prop: 'opacity', to: 255, a: 0.5, b: 1},
        ], () => {
            if (!this._expandedState)
                ex.visible = false;
        });
        this._updateViz();
    }

    _selectTab(i) {
        if (i === this._cur || !this._tabs)
            return;
        const prev = this._cur;
        const oldTab = this._tabs[prev], newTab = this._tabs[i];
        const dir = i > prev ? 1 : -1;
        this._cur = i;
        this._markTab();
        if (!this._expandedState) {
            oldTab.actor.visible = false;
            newTab.actor.visible = true;
            return;
        }
        oldTab.stop();
        // any other tab still fading from an earlier quick switch: hide it now
        this._tabs.forEach((t, k) => {
            if (k !== prev && k !== i)
                t.actor.visible = false;
        });
        newTab.actor.visible = true;
        newTab.actor.opacity = 0;
        newTab.actor.translation_x = dir * 28;
        newTab.start();
        // measure the new tab on its own
        oldTab.actor.visible = false;
        const height = this._measureExpanded();
        oldTab.actor.visible = true;

        this._morph(EXPANDED_WIDTH, height, SWITCH_MS, easeOutCubic, [
            ...this._openTracks(),
            {actor: oldTab.actor, prop: 'opacity', to: 0, a: 0, b: 0.4},
            {actor: oldTab.actor, prop: 'translation_x', to: -dir * 28, a: 0, b: 0.6},
            {actor: newTab.actor, prop: 'opacity', to: 255, a: 0.25, b: 0.95},
            {actor: newTab.actor, prop: 'translation_x', to: 0, a: 0.1, b: 1},
        ], () => {
            if (this._cur !== prev) {
                oldTab.actor.visible = false;
                oldTab.actor.translation_x = 0;
                oldTab.actor.opacity = 255;
            }
        });
    }

    // ---------- time ----------

    _updateTime() {
        if (!this._time)
            return;
        const now = GLib.DateTime.new_now_local();
        const text = (this._clock?.clock ?? now.format('%H:%M')).trim();
        setText(this._time, text);
        setText(this._bigTime, text);
        setText(this._date, now.format('%a %b %-d'));
        this._compactChanged();
    }

    // ---------- visualizer: runs only while playing, collapsed and on screen ----------

    _updateViz() {
        if (!this._island || !this._media)
            return;
        const want = !!this._media?.state.playing && !this._expandedState && this._island.mapped && this._viz.visible;
        if (want)
            this._startViz();
        else
            this._stopViz();
    }

    _startViz() {
        if (this._vizRunning)
            return;
        this._vizRunning = true;
        // a few overlapping waves per bar so it looks musical, no external process
        const t0 = GLib.get_monotonic_time();
        this._vizTimer = GLib.timeout_add(GLib.PRIORITY_LOW, Math.round(1000 / VIZ_FPS), () => {
            const t = (GLib.get_monotonic_time() - t0) / 1e6;
            for (let i = 0; i < VIZ_BARS; i++) {
                const v = 0.5 * Math.sin(t * (5.1 + i * 1.7) + i * 2.1) +
                    0.3 * Math.sin(t * (8.3 - i * 1.1) + i) +
                    0.2 * Math.sin(t * 2.3 + i * 0.7);
                this._vizBars[i].scale_y = 0.3 + 0.7 * Math.abs(v);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopViz() {
        if (!this._vizRunning)
            return;
        this._vizRunning = false;
        if (this._vizTimer) {
            GLib.Source.remove(this._vizTimer);
            this._vizTimer = null;
        }
        this._vizBars?.forEach(b => {
            b.scale_y = 0.25;
        });
    }
}
