// Small helpers shared by the notch and its tabs.
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

const decoder = new TextDecoder();

export function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch (e) {
        return null;
    }
}

export const easeOutCubic = t => 1 - (1 - t) ** 3;
export const easeOutBack = s => t => {
    const u = t - 1;
    return 1 + (s + 1) * u ** 3 + s * u ** 2;
};

// 0 before a, 1 after b, smooth in between
export function smooth(a, b, t) {
    const x = Math.min(Math.max((t - a) / (b - a), 0), 1);
    return x * x * (3 - 2 * x);
}

export function label(text, style, {ellipsize = false, xAlign = null, expand = false} = {}) {
    const l = new St.Label({text, style_class: style, y_align: Clutter.ActorAlign.CENTER, x_expand: expand});
    if (ellipsize)
        l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    if (xAlign)
        l.x_align = xAlign;
    return l;
}

export function iconButton(icon, cb, style = 'island-btn') {
    const b = new St.Button({style_class: style, can_focus: true, child: new St.Icon({icon_name: icon})});
    b.connect('clicked', () => cb(b));
    return b;
}

export function setText(l, text) {
    if (l.text !== text)
        l.text = text;
}

export function setStyleIfChanged(actor, style) {
    if (actor._islandStyle === style)
        return;
    actor._islandStyle = style;
    actor.set_style(style);
}

export const fmtGB = b => `${(b / 1024 ** 3).toFixed(1)}`;
export const fmtRate = b => (b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB/s` : `${Math.round(b / 1024)} KB/s`);

export function fmtClock(usec) {
    if (!usec || usec < 0)
        return '0:00';
    const s = Math.floor(usec / 1e6);
    const h = Math.floor(s / 3600);
    const m = Math.floor(s / 60) % 60;
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function fmtTokens(n) {
    if (n >= 1e9)
        return `${(n / 1e9).toFixed(1)}B`;
    if (n >= 1e6)
        return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3)
        return `${Math.round(n / 1e3)}K`;
    return `${n}`;
}

export function fmtCost(usd) {
    if (usd >= 100)
        return `$${Math.round(usd)}`;
    if (usd >= 0.995)
        return `$${usd.toFixed(2)}`;
    if (usd > 0)
        return `${Math.max(1, Math.round(usd * 100))}¢`;
    return '$0';
}

export function fmtElapsed(sec) {
    sec = Math.max(0, Math.floor(sec));
    if (sec < 60)
        return `${sec}s`;
    if (sec < 3600)
        return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s`;
    return `${Math.floor(sec / 3600)}h ${String(Math.floor(sec / 60) % 60).padStart(2, '0')}m`;
}

export function fmtAgo(sec) {
    if (sec < 60)
        return 'now';
    if (sec < 3600)
        return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400)
        return `${Math.floor(sec / 3600)}h ago`;
    return `${Math.floor(sec / 86400)}d ago`;
}

// claude-opus-5-5 -> Opus 5.5
export function shortModel(model) {
    const m = (model || '').replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '');
    const hit = m.match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?$/);
    if (!hit)
        return m || '?';
    return `${hit[1][0].toUpperCase()}${hit[1].slice(1)} ${hit[2]}${hit[3] ? `.${hit[3]}` : ''}`;
}

// A colour (r, g, b 0..255) as css rgba()
export const rgba = (c, a = 1) => `rgba(${c.r}, ${c.g}, ${c.b}, ${a})`;

// Gentle opacity pulse for "live" dots. A plain 20 fps timer instead of an
// infinite ease(): the shell's ease() turns off direct scanout for as long as
// it runs, which an endless pulse must not do. Skips frames while unmapped.
// settleMs: stop breathing after about that long and rest fully lit. Every
// pulse step makes the whole screen redraw, which on this NVIDIA card costs
// real CPU, so an always-on dot shouldn't animate forever.
export class Pulse {
    constructor(actor, {min = 80, period = 1100, settleMs = 0} = {}) {
        this._actor = actor;
        this._min = min;
        this._period = period * 1000;
        this._settle = settleMs * 1000;
        this._id = null;
    }

    start() {
        if (this._id)
            return;
        const t0 = GLib.get_monotonic_time();
        this._id = GLib.timeout_add(GLib.PRIORITY_LOW, 50, () => {
            const el = GLib.get_monotonic_time() - t0;
            const ph = (el % (2 * this._period)) / this._period;
            const t = ph < 1 ? ph : 2 - ph;
            const opacity = Math.round(255 - (255 - this._min) * smooth(0, 1, t));
            // end on a fully lit step, so there's no jump
            if (this._settle && el >= this._settle && opacity >= 250) {
                this._id = null;
                this._actor.opacity = 255;
                return GLib.SOURCE_REMOVE;
            }
            if (this._actor.mapped)
                this._actor.opacity = opacity;
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this._id) {
            GLib.Source.remove(this._id);
            this._id = null;
        }
        this._actor.opacity = 255;
    }
}
