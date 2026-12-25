// Agents tab: running sessions with live timers, recent sessions, and
// estimated spend today / this week / this month. The numbers come from
// agents.py (run out of process, incremental). A cheap mtime check feeds the
// "agents running" dot on the collapsed pill.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import {label, setText, fmtCost, fmtTokens, fmtElapsed, fmtAgo, shortModel, Pulse} from './util.js';

const REFRESH_S = 5;
const WATCH_S = 10;
const ACTIVE_WINDOW_S = 90;
const MAX_RUNNING = 3;
const MAX_RECENT = 5;
const SOURCE_ICON = {claude: 'starred-symbolic', qwen: 'computer-symbolic', opencode: 'utilities-terminal-symbolic'};

// Count sessions whose transcript changed in the last 90 s (plus a running Qwen job).
function countActive() {
    const now = Date.now() / 1000;
    const projects = GLib.build_filenamev([GLib.get_home_dir(), '.claude', 'projects']);
    const active = new Set();
    const scanDir = (dir, onFile, depth) => {
        let en;
        try {
            en = Gio.File.new_for_path(dir).enumerate_children(
                'standard::name,standard::type,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        } catch (e) {
            return;
        }
        let info;
        while ((info = en.next_file(null))) {
            const name = info.get_name();
            const path = GLib.build_filenamev([dir, name]);
            if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                if (depth > 0)
                    scanDir(path, onFile, depth - 1);
            } else if (name.endsWith('.jsonl')) {
                onFile(path, name, info.get_attribute_uint64('time::modified'));
            }
        }
        en.close(null);
    };
    // <project>/<sid>.jsonl and <project>/<sid>/subagents/<x>.jsonl
    scanDir(projects, (path, name, mtime) => {
        if (now - mtime >= ACTIVE_WINDOW_S)
            return;
        const parts = path.split('/');
        active.add(parts.at(-2) === 'subagents' ? parts.at(-3) : name.slice(0, -6));
    }, 3);
    try {
        const [ok, bytes] = GLib.file_get_contents(GLib.build_filenamev([GLib.get_user_cache_dir(), 'qwen-worker', 'status.json']));
        if (ok && JSON.parse(new TextDecoder().decode(bytes)).state === 'running')
            active.add('qwen');
    } catch (e) {}
    return active.size;
}

export class AgentsTab {
    // ext: {path, cancellable, relayout(), setAgentCount(n), accent}
    constructor(ext) {
        this._ext = ext;
        this.title = 'Agents';
        this.icon = 'system-run-symbolic';
        this._script = GLib.build_filenamev([ext.path, 'agents.py']);
        this._python = GLib.find_program_in_path('python3');
        this._buildUi();
        this._watch();
        this._watchTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, WATCH_S, () => {
            this._watch();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _buildUi() {
        this.actor = new St.BoxLayout({style_class: 'ag-tab', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const totals = new St.BoxLayout({style_class: 'ag-totals', x_expand: true});
        this._totals = {};
        for (const [key, name] of [['today', 'Today'], ['week', 'This week'], ['month', 'This month']]) {
            const card = new St.BoxLayout({style_class: 'ag-total', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            card.add_child(label(name.toUpperCase(), 'ag-total-name'));
            const cost = label('…', 'ag-total-cost');
            const sub = label('', 'ag-total-sub');
            card.add_child(cost);
            card.add_child(sub);
            totals.add_child(card);
            this._totals[key] = {cost, sub};
        }
        this.actor.add_child(totals);
        this._note = label('Estimated at API prices', 'ag-note');
        this.actor.add_child(this._note);

        this._runHead = label('RUNNING', 'ag-section');
        this._running = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'ag-list'});
        this._recentHead = label('RECENT', 'ag-section');
        this._recent = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'ag-list'});
        this._empty = label('No agent sessions yet', 'island-empty-sub');
        for (const a of [this._runHead, this._running, this._recentHead, this._recent, this._empty])
            this.actor.add_child(a);
        this._runHead.visible = this._running.visible = false;
    }

    setAccent(c) {
        this._accent = c;
    }

    _watch() {
        // the tab's own data is fresher while it is open
        if (this._showing)
            return;
        this._ext.setAgentCount(countActive());
    }

    start() {
        this._showing = true;
        this._pulses?.forEach(p => p.start());
        this._refresh();
        this._refreshTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, REFRESH_S, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._clockTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 1, () => {
            this._tickClocks();
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        this._showing = false;
        this._pulses?.forEach(p => p.stop());
        for (const k of ['_refreshTimer', '_clockTimer']) {
            if (this[k]) {
                GLib.Source.remove(this[k]);
                this[k] = null;
            }
        }
    }

    destroy() {
        this.stop();
        if (this._watchTimer) {
            GLib.Source.remove(this._watchTimer);
            this._watchTimer = null;
        }
        this.actor.destroy();
    }

    _refresh() {
        if (this._busy || !this._python)
            return;
        this._busy = true;
        let proc;
        try {
            proc = Gio.Subprocess.new([this._python, '-I', this._script],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this._busy = false;
            return;
        }
        proc.communicate_utf8_async(null, this._ext.cancellable, (p, res) => {
            this._busy = false;
            try {
                const [, out] = p.communicate_utf8_finish(res);
                this._render(JSON.parse(out));
            } catch (e) {
                setText(this._note, 'Could not read agent sessions');
            }
        });
    }

    _render(data) {
        if (!this._showing)
            return;
        for (const k of ['today', 'week', 'month']) {
            const t = data.totals?.[k] ?? {cost: 0, tokens: 0, sessions: 0};
            setText(this._totals[k].cost, fmtCost(t.cost));
            setText(this._totals[k].sub, `${fmtTokens(t.tokens)} tok · ${t.sessions} ${t.sessions === 1 ? 'session' : 'sessions'}`);
        }
        const sessions = data.sessions ?? [];
        const running = sessions.filter(s => s.active).slice(0, MAX_RUNNING);
        const recent = sessions.filter(s => !s.active).slice(0, MAX_RECENT);
        this._ext.setAgentCount(sessions.filter(s => s.active).length);

        // only rebuild rows when the list changed (timers tick on their own)
        const sig = JSON.stringify([running, recent].map(l => l.map(s => [s.id, s.title, s.model, s.cost, s.tokens, s.active])));
        const shapeChanged = sig !== this._sig;
        this._sig = sig;
        this._data = {running, recent, now: data.generated};
        if (shapeChanged) {
            this._pulses?.forEach(p => p.stop());
            this._pulses = [];
            this._running.destroy_all_children();
            this._recent.destroy_all_children();
            this._clocks = [];
            for (const s of running)
                this._running.add_child(this._row(s, true));
            for (const s of recent)
                this._recent.add_child(this._row(s, false));
            this._runHead.visible = this._running.visible = running.length > 0;
            this._recentHead.visible = this._recent.visible = recent.length > 0;
            this._empty.visible = !running.length && !recent.length;
            this._ext.relayout();
        }
        this._tickClocks();
    }

    _row(s, live) {
        const row = new St.BoxLayout({style_class: `ag-row${live ? ' ag-row-live' : ''}`, x_expand: true});
        if (live) {
            const dot = new St.Widget({style_class: 'ag-dot', y_align: Clutter.ActorAlign.CENTER});
            row.add_child(dot);
            const pulse = new Pulse(dot, {min: 70, period: 900});
            this._pulses.push(pulse);
            if (this._showing)
                pulse.start();
        } else {
            row.add_child(new St.Icon({icon_name: SOURCE_ICON[s.source] ?? 'system-run-symbolic', style_class: 'ag-src', y_align: Clutter.ActorAlign.CENTER}));
        }
        const text = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        text.add_child(label(s.title, 'ag-title', {ellipsize: true}));
        const sub = new St.BoxLayout({style_class: 'ag-sub-row'});
        sub.add_child(label(s.source === 'claude' ? shortModel(s.model) : s.model, 'ag-model'));
        const when = label('', 'ag-sub');
        sub.add_child(when);
        text.add_child(sub);
        row.add_child(text);
        const right = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER});
        right.add_child(label(s.source === 'qwen' ? 'free' : fmtCost(s.cost), 'ag-cost', {xAlign: Clutter.ActorAlign.END}));
        right.add_child(label(s.tokens ? `${fmtTokens(s.tokens)} tok` : 'local', 'ag-sub', {xAlign: Clutter.ActorAlign.END}));
        row.add_child(right);
        this._clocks.push({when, s, live});
        return row;
    }

    _tickClocks() {
        const now = Date.now() / 1000;
        for (const {when, s, live} of this._clocks ?? [])
            setText(when, live ? `· running ${fmtElapsed(now - (s.since ?? s.start ?? now))}` : `· ${fmtAgo(now - (s.last ?? now))}`);
    }
}
