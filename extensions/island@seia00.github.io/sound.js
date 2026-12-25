// Sound tab: output and input volume, mute, and switching devices.
// Uses the shell's own mixer connection (the one Quick Settings uses).
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gvc from 'gi://Gvc';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {label, setText, setStyleIfChanged} from './util.js';

const PROBE_IDS = 64;

class Direction {
    // kind: 'output' | 'input'
    constructor(tab, kind) {
        this._tab = tab;
        this._kind = kind;
        this._control = tab.control;
        this._ids = new Set();
        const out = kind === 'output';
        this._icons = out
            ? ['audio-volume-muted-symbolic', 'audio-volume-low-symbolic', 'audio-volume-medium-symbolic', 'audio-volume-high-symbolic']
            : ['microphone-sensitivity-muted-symbolic', 'microphone-sensitivity-low-symbolic', 'microphone-sensitivity-medium-symbolic', 'microphone-sensitivity-high-symbolic'];

        this.actor = new St.BoxLayout({style_class: 'snd-card', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const head = new St.BoxLayout({style_class: 'snd-head', x_expand: true});
        this._mute = new St.Button({style_class: 'snd-mute', can_focus: true, child: new St.Icon({icon_name: this._icons[3]})});
        this._mute.connect('clicked', () => this._stream?.change_is_muted(!this._stream.is_muted));
        this._devBtn = new St.Button({style_class: 'snd-device', can_focus: true, x_expand: true});
        const devBox = new St.BoxLayout({x_expand: true});
        const titles = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        titles.add_child(label(out ? 'OUTPUT' : 'INPUT', 'snd-kind'));
        this._devName = label('…', 'snd-name', {ellipsize: true});
        titles.add_child(this._devName);
        devBox.add_child(titles);
        this._chevron = new St.Icon({icon_name: 'pan-down-symbolic', style_class: 'snd-chevron', y_align: Clutter.ActorAlign.CENTER});
        devBox.add_child(this._chevron);
        this._devBtn.set_child(devBox);
        this._devBtn.connect('clicked', () => this._toggleList());
        this._pct = label('', 'snd-pct');
        head.add_child(this._mute);
        head.add_child(this._devBtn);
        head.add_child(this._pct);
        this.actor.add_child(head);

        this._slider = new Slider(0);
        this._slider.add_style_class_name('snd-slider');
        this._slider.x_expand = true;
        this._slider.connect('notify::value', () => this._onSlider());
        this.actor.add_child(this._slider);

        this._list = new St.BoxLayout({style_class: 'snd-list', orientation: Clutter.Orientation.VERTICAL, visible: false, x_expand: true});
        this.actor.add_child(this._list);

        this._control.connectObject(
            `${kind}-added`, (_c, id) => {
                this._ids.add(id);
                this._rebuildList();
            },
            `${kind}-removed`, (_c, id) => {
                this._ids.delete(id);
                this._rebuildList();
            },
            `active-${kind}-update`, () => this._rebuildList(),
            out ? 'default-sink-changed' : 'default-source-changed', () => this.readStream(),
            this);
    }

    probe() {
        for (let id = 1; id <= PROBE_IDS; id++) {
            if (this._lookup(id))
                this._ids.add(id);
        }
    }

    _lookup(id) {
        try {
            return this._kind === 'output' ? this._control.lookup_output_id(id) : this._control.lookup_input_id(id);
        } catch (e) {
            return null;
        }
    }

    readStream() {
        const stream = this._kind === 'output' ? this._control.get_default_sink() : this._control.get_default_source();
        if (stream !== this._stream) {
            this._stream?.disconnectObject(this);
            this._stream = stream;
            stream?.connectObject(
                'notify::volume', () => this._sync(),
                'notify::is-muted', () => this._sync(),
                this);
        }
        this._sync();
        this._rebuildList();
    }

    _sync() {
        const s = this._stream;
        this.actor.opacity = s ? 255 : 120;
        this._slider.reactive = !!s;
        if (!s) {
            setText(this._devName, this._kind === 'output' ? 'No output device' : 'No microphone');
            setText(this._pct, '');
            return;
        }
        const dev = this._control.lookup_device_from_stream(s);
        setText(this._devName, dev?.get_description() || s.get_description() || s.get_name() || 'Unknown device');
        const max = this._control.get_vol_max_norm();
        const v = s.is_muted ? 0 : s.volume / max;
        this._syncing = true;
        this._slider.value = Math.min(v, 1);
        this._syncing = false;
        setText(this._pct, s.is_muted ? 'Muted' : `${Math.round(v * 100)}%`);
        const n = s.is_muted || v <= 0 ? 0 : v < 0.34 ? 1 : v < 0.67 ? 2 : 3;
        this._mute.child.icon_name = this._icons[n];
        this._mute[s.is_muted ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('checked');
    }

    _onSlider() {
        const s = this._stream;
        if (this._syncing || !s)
            return;
        const max = this._control.get_vol_max_norm();
        const vol = this._slider.value * max;
        s.volume = vol;
        if (vol > 0 && s.is_muted)
            s.change_is_muted(false);
        else if (vol <= 0 && !s.is_muted)
            s.change_is_muted(true);
        s.push_volume();
    }

    _toggleList() {
        this._list.visible = !this._list.visible;
        this._chevron.rotation_angle_z = this._list.visible ? 180 : 0;
        if (this._list.visible)
            this._rebuildList();
        this._tab.ext.relayout();
    }

    _rebuildList() {
        if (!this._list.visible)
            return;
        this._list.destroy_all_children();
        const active = this._stream ? this._control.lookup_device_from_stream(this._stream)?.get_id() : null;
        const devices = [...this._ids].map(id => this._lookup(id)).filter(Boolean);
        if (!devices.length)
            this._list.add_child(label('No other devices', 'snd-none'));
        for (const dev of devices) {
            const row = new St.Button({style_class: 'snd-row', can_focus: true, x_expand: true});
            const box = new St.BoxLayout({x_expand: true});
            box.add_child(new St.Icon({icon_name: dev.get_icon_name?.() || (this._kind === 'output' ? 'audio-speakers-symbolic' : 'audio-input-microphone-symbolic'), style_class: 'snd-row-icon'}));
            const t = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            t.add_child(label(dev.get_description() || 'Device', 'snd-row-name', {ellipsize: true}));
            if (dev.get_origin())
                t.add_child(label(dev.get_origin(), 'snd-row-sub', {ellipsize: true}));
            box.add_child(t);
            const on = dev.get_id() === active;
            if (on) {
                row.add_style_pseudo_class('checked');
                box.add_child(new St.Icon({icon_name: 'object-select-symbolic', style_class: 'snd-check'}));
            }
            row.set_child(box);
            row.connect('clicked', () => {
                if (this._kind === 'output')
                    this._control.change_output(dev);
                else
                    this._control.change_input(dev);
            });
            this._list.add_child(row);
        }
        this._tab.ext.relayout();
    }

    setAccent(c) {
        setStyleIfChanged(this._slider, `-barlevel-active-background-color: rgb(${c.r}, ${c.g}, ${c.b});`);
    }

    destroy() {
        this._control.disconnectObject(this);
        this._stream?.disconnectObject(this);
        this._stream = null;
    }
}

export class SoundTab {
    constructor(ext) {
        this.ext = ext;
        this.title = 'Sound';
        this.icon = 'audio-volume-high-symbolic';
        this.control = getMixerControl();
        this.actor = new St.BoxLayout({style_class: 'snd-tab', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this._out = new Direction(this, 'output');
        this._in = new Direction(this, 'input');
        this.actor.add_child(this._out.actor);
        this.actor.add_child(this._in.actor);
        this.control.connectObject('state-changed', () => this._ready(), this);
        this._ready();
    }

    _ready() {
        if (this.control.get_state() !== Gvc.MixerControlState.READY)
            return;
        this._out.probe();
        this._in.probe();
        this._out.readStream();
        this._in.readStream();
    }

    setAccent(c) {
        this._out.setAccent(c);
        this._in.setAccent(c);
    }

    start() {
        this._ready();
    }

    stop() {}

    destroy() {
        this.control.disconnectObject(this);
        this._out.destroy();
        this._in.destroy();
        this.actor.destroy();
    }
}
