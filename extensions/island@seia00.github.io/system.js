// System tab: live CPU / GPU graphs with temperature rings, RAM and disk bars,
// network rates. A cheap sampler (file reads only, every 2 s) keeps history so
// graphs are full when the tab opens; the GPU is polled only while it shows.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Cairo from 'cairo';
import {readText, label, setText, fmtGB, fmtRate} from './util.js';

const SAMPLE_S = 2;
const HISTORY = 60;
const GPU_COLOR = {r: 118, g: 227, b: 160};
const NET_COLOR = {r: 255, g: 186, b: 92};

function readCpu() {
    const t = readText('/proc/stat');
    if (!t)
        return null;
    const f = t.slice(0, t.indexOf('\n')).trim().split(/\s+/).slice(1, 9).map(Number);
    return {idle: f[3] + f[4], total: f.reduce((a, b) => a + b, 0)};
}

function readNet() {
    const t = readText('/proc/net/dev');
    if (!t)
        return null;
    let rx = 0, tx = 0;
    for (const line of t.split('\n').slice(2)) {
        const [name, rest] = line.split(':');
        if (!rest || /^(lo|veth|docker|virbr|br-|tailscale|wg)/.test(name.trim()))
            continue;
        const v = rest.trim().split(/\s+/);
        rx += Number(v[0]);
        tx += Number(v[8]);
    }
    return {rx, tx};
}

function readMem() {
    const mem = readText('/proc/meminfo');
    if (!mem)
        return null;
    const get = k => Number((mem.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')) || [0, 0])[1]) * 1024;
    const total = get('MemTotal');
    return {used: total - get('MemAvailable'), total};
}

function findCpuTempPath() {
    for (let i = 0; i < 32; i++) {
        const name = readText(`/sys/class/hwmon/hwmon${i}/name`)?.trim();
        if (name && ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal'].includes(name))
            return `/sys/class/hwmon/hwmon${i}/temp1_input`;
    }
    return null;
}

function push(ring, v) {
    ring.push(v);
    if (ring.length > HISTORY)
        ring.shift();
}

// ---------- widgets ----------

// Line graph with a soft gradient fill; values 0..1, newest on the right.
class Graph {
    constructor(width, height, color) {
        this.color = color;
        this.values = [];
        this.actor = new St.DrawingArea({width, height, style_class: 'sys-graph'});
        this.actor.connect('repaint', area => this._paint(area));
    }

    set(values, color = this.color) {
        this.values = values;
        this.color = color;
        this.actor.queue_repaint();
    }

    _paint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const {r, g, b} = this.color;
        const vals = this.values;
        // faint grid
        cr.setSourceRGBA(1, 1, 1, 0.05);
        cr.setLineWidth(1);
        for (const f of [0.25, 0.5, 0.75]) {
            cr.moveTo(0, Math.round(h * f) + 0.5);
            cr.lineTo(w, Math.round(h * f) + 0.5);
        }
        cr.stroke();
        if (vals.length >= 2) {
            const step = w / (HISTORY - 1);
            const x0 = w - (vals.length - 1) * step;
            const y = v => h - 2 - Math.min(Math.max(v, 0), 1) * (h - 4);
            const path = () => {
                cr.moveTo(x0, y(vals[0]));
                for (let i = 1; i < vals.length; i++) {
                    // smooth curve through the samples
                    const xp = x0 + (i - 1) * step, xc = x0 + i * step;
                    const xm = (xp + xc) / 2;
                    cr.curveTo(xm, y(vals[i - 1]), xm, y(vals[i]), xc, y(vals[i]));
                }
            };
            path();
            cr.lineTo(w, h);
            cr.lineTo(x0, h);
            cr.closePath();
            const grad = new Cairo.LinearGradient(0, 0, 0, h);
            grad.addColorStopRGBA(0, r / 255, g / 255, b / 255, 0.38);
            grad.addColorStopRGBA(1, r / 255, g / 255, b / 255, 0.0);
            cr.setSource(grad);
            cr.fill();
            path();
            cr.setSourceRGBA(r / 255, g / 255, b / 255, 0.95);
            cr.setLineWidth(1.6);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.stroke();
            // glowing dot on the newest sample
            cr.arc(w - 1.5, y(vals[vals.length - 1]), 2.2, 0, 2 * Math.PI);
            cr.fill();
        }
        cr.$dispose();
    }
}

// Ring gauge with a number in the middle (temperatures).
class Ring {
    constructor(size, color) {
        this.color = color;
        this.value = 0;
        this.actor = new St.Widget({layout_manager: new Clutter.BinLayout(), width: size, height: size});
        this._area = new St.DrawingArea({width: size, height: size});
        this._area.connect('repaint', a => this._paint(a));
        this._label = label('', 'sys-ring-label');
        this._label.x_align = Clutter.ActorAlign.CENTER;
        this.actor.add_child(this._area);
        this.actor.add_child(this._label);
    }

    set(frac, text, color = this.color) {
        frac = Math.min(Math.max(frac, 0), 1);
        setText(this._label, text);
        if (Math.abs(frac - this.value) < 0.002 && color === this.color)
            return;
        this.value = frac;
        this.color = color;
        this._area.queue_repaint();
    }

    _paint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const lw = 3.2, rad = Math.min(w, h) / 2 - lw;
        const start = 0.75 * Math.PI, sweep = 1.5 * Math.PI;
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineWidth(lw);
        cr.setSourceRGBA(1, 1, 1, 0.1);
        cr.arc(w / 2, h / 2, rad, start, start + sweep);
        cr.stroke();
        if (this.value > 0) {
            const {r, g, b} = this.color;
            cr.setSourceRGBA(r / 255, g / 255, b / 255, 1);
            cr.arc(w / 2, h / 2, rad, start, start + sweep * this.value);
            cr.stroke();
        }
        cr.$dispose();
    }
}

// Horizontal usage bar (fill scaled on the GPU: no relayout).
class Bar {
    constructor() {
        this.actor = new St.Widget({style_class: 'sys-bar', x_expand: true, layout_manager: new Clutter.BinLayout()});
        this._fill = new St.Widget({style_class: 'sys-bar-fill', x_expand: true});
        this._fill.set_pivot_point(0, 0.5);
        this._fill.scale_x = 0;
        this.actor.add_child(this._fill);
    }

    set(frac, color) {
        this._fill.ease({scale_x: Math.min(Math.max(frac, 0), 1), duration: 400, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        if (color !== this._color) {
            this._color = color;
            this._fill.set_style(`background-color: rgb(${color.r}, ${color.g}, ${color.b});`);
        }
    }
}

// temperature colour: cool -> warm -> hot
function tempColor(c) {
    if (c >= 85)
        return {r: 255, g: 92, b: 92};
    if (c >= 70)
        return {r: 255, g: 170, b: 80};
    return {r: 110, g: 200, b: 255};
}

// ---------- sampler + tab ----------

export class SystemTab {
    constructor(ext) {
        this._ext = ext;
        this.title = 'System';
        this.icon = 'utilities-system-monitor-symbolic';
        this._cpuTempPath = findCpuTempPath();
        this._hasNvidia = GLib.find_program_in_path('nvidia-smi') !== null;
        this._hist = {cpu: [], gpu: [], rx: []};
        this._buildUi();
        this._sample();
        this._sampler = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, SAMPLE_S, () => {
            this._sample();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _card(title, extra = null) {
        const card = new St.BoxLayout({style_class: 'sys-card', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const top = new St.BoxLayout({style_class: 'sys-card-top'});
        const titles = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        titles.add_child(label(title, 'sys-card-title'));
        const big = label('…', 'sys-big');
        titles.add_child(big);
        top.add_child(titles);
        if (extra)
            top.add_child(extra);
        card.add_child(top);
        return {card, big};
    }

    _buildUi() {
        this.actor = new St.BoxLayout({style_class: 'sys-tab', orientation: Clutter.Orientation.VERTICAL, x_expand: true});

        const row1 = new St.BoxLayout({style_class: 'sys-row', x_expand: true});
        this._cpuRing = new Ring(38, tempColor(40));
        const cpu = this._card('CPU', this._cpuRing.actor);
        this._cpuBig = cpu.big;
        this._cpuGraph = new Graph(176, 46, this._ext.accent);
        cpu.card.add_child(this._cpuGraph.actor);
        row1.add_child(cpu.card);

        this._gpuRing = new Ring(38, tempColor(40));
        const gpu = this._card('GPU', this._gpuRing.actor);
        this._gpuBig = gpu.big;
        this._gpuGraph = new Graph(176, 46, GPU_COLOR);
        gpu.card.add_child(this._gpuGraph.actor);
        this._gpuSub = label(this._hasNvidia ? '' : 'No NVIDIA GPU found', 'sys-sub');
        gpu.card.add_child(this._gpuSub);
        row1.add_child(gpu.card);
        this.actor.add_child(row1);

        const row2 = new St.BoxLayout({style_class: 'sys-row', x_expand: true});
        const mkBarCard = (title) => {
            const card = new St.BoxLayout({style_class: 'sys-card sys-card-slim', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const top = new St.BoxLayout();
            top.add_child(label(title, 'sys-card-title', {expand: true}));
            const val = label('…', 'sys-val');
            top.add_child(val);
            card.add_child(top);
            const bar = new Bar();
            card.add_child(bar.actor);
            row2.add_child(card);
            return {val, bar};
        };
        this._ram = mkBarCard('Memory');
        this._disk = mkBarCard('Disk');
        this.actor.add_child(row2);

        const net = new St.BoxLayout({style_class: 'sys-card sys-card-slim sys-net', x_expand: true});
        const netText = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER});
        netText.add_child(label('Network', 'sys-card-title'));
        this._down = label('↓ …', 'sys-val');
        this._up = label('↑ …', 'sys-sub');
        netText.add_child(this._down);
        netText.add_child(this._up);
        net.add_child(netText);
        this._netGraph = new Graph(260, 34, NET_COLOR);
        this._netGraph.actor.x_expand = true;
        net.add_child(this._netGraph.actor);
        this.actor.add_child(net);
    }

    setAccent(c) {
        this._cpuGraph.set(this._cpuGraph.values, c);
    }

    _sample() {
        const now = GLib.get_monotonic_time();
        const cpu = readCpu();
        if (cpu && this._prevCpu && cpu.total > this._prevCpu.total)
            push(this._hist.cpu, 1 - (cpu.idle - this._prevCpu.idle) / (cpu.total - this._prevCpu.total));
        this._prevCpu = cpu;
        const net = readNet();
        if (net && this._prevNet) {
            const dt = Math.max((now - this._prevT) / 1e6, 0.001);
            this._rx = (net.rx - this._prevNet.rx) / dt;
            this._tx = (net.tx - this._prevNet.tx) / dt;
            push(this._hist.rx, this._rx);
        }
        this._prevNet = net;
        this._prevT = now;
        if (this._showing)
            this._render();
    }

    _render() {
        const h = this._hist;
        const cpuNow = h.cpu.at(-1);
        setText(this._cpuBig, cpuNow === undefined ? '…' : `${Math.round(cpuNow * 100)}%`);
        this._cpuGraph.set(h.cpu, this._ext.accent);
        if (this._cpuTempPath) {
            const t = Number(readText(this._cpuTempPath)) / 1000;
            if (t)
                this._cpuRing.set(t / 100, `${Math.round(t)}°`, tempColor(t));
        } else {
            this._cpuRing.set(0, '–');
        }

        const mem = readMem();
        if (mem) {
            setText(this._ram.val, `${fmtGB(mem.used)} / ${fmtGB(mem.total)} GB`);
            this._ram.bar.set(mem.used / mem.total, this._ext.accent);
        }

        const peak = Math.max(...h.rx, 256 * 1024);
        this._netGraph.set(h.rx.map(v => Math.sqrt(v / peak)));
        if (this._rx !== undefined) {
            setText(this._down, `↓ ${fmtRate(this._rx)}`);
            setText(this._up, `↑ ${fmtRate(this._tx)}`);
        }
    }

    _readDisk() {
        try {
            const info = Gio.File.new_for_path('/').query_filesystem_info('filesystem::size,filesystem::free', null);
            const size = info.get_attribute_uint64('filesystem::size');
            const free = info.get_attribute_uint64('filesystem::free');
            setText(this._disk.val, `${Math.round((size - free) / 1024 ** 3)} / ${Math.round(size / 1024 ** 3)} GB`);
            this._disk.bar.set((size - free) / size, GPU_COLOR);
        } catch (e) {
            setText(this._disk.val, 'n/a');
        }
    }

    // ---- GPU: one streaming nvidia-smi while the tab shows ----

    _startGpu() {
        if (!this._hasNvidia || this._gpuProc)
            return;
        try {
            this._gpuProc = Gio.Subprocess.new(
                ['nvidia-smi', '--query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total',
                    '--format=csv,noheader,nounits', '-lms', String(SAMPLE_S * 1000)],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this._gpuProc = null;
            return;
        }
        const stream = new Gio.DataInputStream({base_stream: this._gpuProc.get_stdout_pipe()});
        const proc = this._gpuProc;
        const readLine = () => {
            stream.read_line_async(GLib.PRIORITY_LOW, this._ext.cancellable, (s, res) => {
                let line;
                try {
                    [line] = s.read_line_finish_utf8(res);
                } catch (e) {
                    return;
                }
                if (line === null || this._gpuProc !== proc)
                    return;
                const [util, temp, used, total] = line.split(',').map(v => Number(v.trim()));
                if (!Number.isNaN(util)) {
                    push(this._hist.gpu, util / 100);
                    setText(this._gpuBig, `${util}%`);
                    this._gpuGraph.set(this._hist.gpu);
                    this._gpuRing.set(temp / 100, `${temp}°`, tempColor(temp));
                    if (total)
                        setText(this._gpuSub, `VRAM ${(used / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} GB`);
                }
                readLine();
            });
        };
        readLine();
    }

    _stopGpu() {
        this._gpuProc?.force_exit();
        this._gpuProc = null;
    }

    start() {
        this._showing = true;
        this._readDisk();
        this._render();
        this._startGpu();
        if (!this._hasNvidia) {
            setText(this._gpuBig, '–');
            this._gpuRing.set(0, '–');
        }
    }

    stop() {
        this._showing = false;
        this._stopGpu();
    }

    destroy() {
        this.stop();
        if (this._sampler) {
            GLib.Source.remove(this._sampler);
            this._sampler = null;
        }
        this.actor.destroy();
    }
}
