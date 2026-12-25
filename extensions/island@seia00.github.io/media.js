// Media: follows MPRIS players (music apps, browsers playing video) and
// draws the Now Playing tab: blurred cover backdrop, seek bar, controls.
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import GdkPixbuf from 'gi://GdkPixbuf';
import Soup from 'gi://Soup?version=3.0';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import {label, iconButton, setText, setStyleIfChanged, fmtClock} from './util.js';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const ART_CACHE_KEEP = 40;
const BROWSERS = /^(firefox|zen|chromium|chrome|google-chrome|brave|vivaldi|edge|microsoft-edge|epiphany|opera|librewolf|floorp)/i;
const VIDEO_PLAYERS = /^(mpv|vlc|totem|celluloid|showtime|clapper|haruna|smplayer)/i;
export const DEFAULT_ACCENT = {r: 120, g: 160, b: 255};

// keep only the newest album-art files
function pruneArtCache(dir) {
    try {
        const en = Gio.File.new_for_path(dir).enumerate_children(
            'standard::name,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const files = [];
        let info;
        while ((info = en.next_file(null)))
            files.push([info.get_attribute_uint64('time::modified'), info.get_name()]);
        en.close(null);
        files.sort((a, b) => b[0] - a[0]);
        for (const [, name] of files.slice(ART_CACHE_KEEP))
            Gio.File.new_for_path(GLib.build_filenamev([dir, name])).delete(null);
    } catch (e) {}
}

// A lively colour from the cover: average of the most saturated pixels,
// lifted so it reads on black.
function accentFromFile(path) {
    try {
        const pb = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, 16, 16, false);
        const px = pb.get_pixels();
        const n = pb.get_n_channels(), stride = pb.get_rowstride();
        const samples = [];
        for (let y = 0; y < pb.get_height(); y++) {
            for (let x = 0; x < pb.get_width(); x++) {
                const i = y * stride + x * n;
                const r = px[i], g = px[i + 1], b = px[i + 2];
                const max = Math.max(r, g, b), min = Math.min(r, g, b);
                samples.push({r, g, b, sat: max ? (max - min) / max : 0, lum: max});
            }
        }
        samples.sort((a, b) => b.sat * b.lum - a.sat * a.lum);
        const top = samples.slice(0, Math.max(8, samples.length >> 3));
        let r = 0, g = 0, b = 0;
        for (const s of top) {
            r += s.r;
            g += s.g;
            b += s.b;
        }
        r /= top.length;
        g /= top.length;
        b /= top.length;
        const max = Math.max(r, g, b, 1);
        if (max - Math.min(r, g, b) < 24)
            return DEFAULT_ACCENT; // greyscale cover: keep the default
        const lift = Math.max(1, 210 / max);
        const c = v => Math.min(255, Math.round(v * lift));
        return {r: c(r), g: c(g), b: c(b)};
    } catch (e) {
        return DEFAULT_ACCENT;
    }
}

export class Media {
    // ext: {cacheDir, cancellable, relayout(), onMediaChanged(), setAccent(c), isShowing(tab)}
    constructor(ext) {
        this._ext = ext;
        this.title = 'Playing';
        this.icon = 'audio-x-generic-symbolic';
        this._players = new Map();
        this.state = {player: null, playing: false, artUri: null, isVideo: false};
        pruneArtCache(ext.cacheDir);
        this._buildUi();
        this._watch();
    }

    // ---------- UI ----------

    _buildUi() {
        this.actor = new St.Widget({style_class: 'np-card', layout_manager: new Clutter.BinLayout(), x_expand: true});

        this._backdrop = new St.Widget({style_class: 'np-backdrop', x_expand: true, y_expand: true, opacity: 0});
        this._backdrop.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR, radius: 48, brightness: 0.62}));
        this._shade = new St.Widget({style_class: 'np-shade', x_expand: true, y_expand: true});
        this.actor.add_child(this._backdrop);
        this.actor.add_child(this._shade);

        const body = new St.BoxLayout({style_class: 'np-body', orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this.actor.add_child(body);

        // playing
        this._main = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'np-main', x_expand: true});
        const head = new St.BoxLayout({style_class: 'np-head', x_expand: true});
        this._art = new St.Bin({style_class: 'np-art'});
        const meta = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'np-meta'});
        this._title = label('', 'np-title', {ellipsize: true});
        this._artist = label('', 'np-artist', {ellipsize: true});
        const chipRow = new St.BoxLayout({style_class: 'np-chips'});
        this._appChip = label('', 'np-chip');
        this._kindChip = label('', 'np-chip np-chip-kind');
        // chips never truncate (St labels ellipsize by default)
        for (const c of [this._appChip, this._kindChip])
            c.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        chipRow.add_child(this._appChip);
        chipRow.add_child(this._kindChip);
        meta.add_child(this._title);
        meta.add_child(this._artist);
        meta.add_child(chipRow);
        head.add_child(this._art);
        head.add_child(meta);
        this._main.add_child(head);

        const prog = new St.BoxLayout({style_class: 'np-progress', x_expand: true});
        this._pos = label('0:00', 'np-time');
        this._len = label('0:00', 'np-time');
        this._len.x_align = Clutter.ActorAlign.END;
        this._seek = new Slider(0);
        this._seek.add_style_class_name('np-seek');
        this._seek.x_expand = true;
        this._seek.y_align = Clutter.ActorAlign.CENTER;
        this._seek.connect('drag-begin', () => {
            this._dragging = true;
        });
        this._seek.connect('drag-end', () => {
            this._dragging = false;
            this._seekTo(this._seek.value);
        });
        this._seek.connect('scroll-event', () => Clutter.EVENT_STOP); // wheel switches tabs, not position
        prog.add_child(this._pos);
        prog.add_child(this._seek);
        prog.add_child(this._len);
        this._main.add_child(prog);

        const controls = new St.BoxLayout({style_class: 'np-controls', x_align: Clutter.ActorAlign.CENTER});
        this._shuffleBtn = iconButton('media-playlist-shuffle-symbolic', () => this._toggleShuffle(), 'island-btn island-btn-small');
        this._playBtn = iconButton('media-playback-start-symbolic', () => this._call('PlayPause'), 'island-btn island-btn-play');
        this._loopBtn = iconButton('media-playlist-repeat-symbolic', () => this._cycleLoop(), 'island-btn island-btn-small');
        controls.add_child(this._shuffleBtn);
        controls.add_child(iconButton('media-skip-backward-symbolic', () => this._call('Previous')));
        controls.add_child(this._playBtn);
        controls.add_child(iconButton('media-skip-forward-symbolic', () => this._call('Next')));
        controls.add_child(this._loopBtn);
        this._main.add_child(controls);
        body.add_child(this._main);

        // nothing playing
        this._empty = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'island-empty', x_expand: true});
        this._empty.add_child(new St.Icon({icon_name: 'audio-x-generic-symbolic', style_class: 'island-empty-icon'}));
        this._empty.add_child(label('Nothing playing', 'island-empty-title', {xAlign: Clutter.ActorAlign.CENTER}));
        this._empty.add_child(label('Music and videos from any app show up here', 'island-empty-sub', {xAlign: Clutter.ActorAlign.CENTER}));
        body.add_child(this._empty);
        this._main.visible = false;
    }

    setAccent(c) {
        setStyleIfChanged(this._seek, `-barlevel-active-background-color: rgb(${c.r}, ${c.g}, ${c.b});`);
        setStyleIfChanged(this._kindChip, `color: rgb(${c.r}, ${c.g}, ${c.b}); background-color: rgba(${c.r}, ${c.g}, ${c.b}, 0.16);`);
    }

    // tab shown / hidden (only while the notch is open)
    start() {
        this._stopTick();
        this._updatePosition();
        this._tick = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 1, () => {
            this._updatePosition();
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        this._stopTick();
    }

    _stopTick() {
        if (this._tick) {
            GLib.Source.remove(this._tick);
            this._tick = null;
        }
    }

    destroy() {
        this._stopTick();
        if (this._nameSub) {
            Gio.DBus.session.signal_unsubscribe(this._nameSub);
            this._nameSub = null;
        }
        for (const p of this._players.values())
            p.proxy.disconnect(p.id);
        this._players.clear();
        this._soup?.abort();
        this._soup = null;
        this.actor.destroy();
    }

    // ---------- MPRIS ----------

    _watch() {
        this._nameSub = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged', '/org/freedesktop/DBus',
            'org.mpris.MediaPlayer2', Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE,
            (_c, _s, _p, _i, _sig, params) => {
                const [name, , newOwner] = params.deepUnpack();
                if (newOwner)
                    this._addPlayer(name);
                else
                    this._removePlayer(name);
            });
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'ListNames', null, null, Gio.DBusCallFlags.NONE, -1, this._ext.cancellable, (c, res) => {
                try {
                    const [names] = c.call_finish(res).deepUnpack();
                    names.filter(n => n.startsWith(MPRIS_PREFIX)).forEach(n => this._addPlayer(n));
                } catch (e) {}
            });
    }

    _addPlayer(name) {
        if (this._players.has(name))
            return;
        Gio.DBusProxy.new(Gio.DBus.session, Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES, null,
            name, MPRIS_PATH, PLAYER_IFACE, this._ext.cancellable, (_s, res) => {
                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_finish(res);
                } catch (e) {
                    return;
                }
                if (this._players.has(name) || this._ext.cancellable?.is_cancelled())
                    return;
                const entry = {proxy, name, lastPlaying: 0};
                entry.id = proxy.connect('g-properties-changed', (_p, changed) => {
                    const keys = Object.keys(changed.deepUnpack());
                    if (keys.some(k => ['Metadata', 'PlaybackStatus', 'Shuffle', 'LoopStatus', 'CanSeek'].includes(k)))
                        this._refresh();
                });
                this._players.set(name, entry);
                this._refresh();
            });
    }

    _removePlayer(name) {
        const p = this._players.get(name);
        if (!p)
            return;
        p.proxy.disconnect(p.id);
        this._players.delete(name);
        this._refresh();
    }

    _prop(p, key) {
        return p.proxy.get_cached_property(key);
    }

    _status(p) {
        return this._prop(p, 'PlaybackStatus')?.unpack() ?? 'Stopped';
    }

    _metadata(p) {
        return this._prop(p, 'Metadata')?.recursiveUnpack() ?? {};
    }

    _pick() {
        let best = null;
        for (const p of this._players.values()) {
            const status = this._status(p);
            if (status === 'Playing')
                p.lastPlaying = Date.now();
            if (status === 'Stopped')
                continue;
            const md = this._metadata(p);
            if (!md['xesam:title'])
                continue;
            const score = (status === 'Playing' ? 1e13 : 0) + p.lastPlaying;
            if (!best || score > best.score)
                best = {p, md, status, score};
        }
        return best;
    }

    _refresh() {
        const best = this._pick();
        const md = best?.md ?? {};
        const artist = md['xesam:artist'];
        const artistText = Array.isArray(artist) ? artist.join(', ') : artist ?? '';
        const shuffle = best ? this._prop(best.p, 'Shuffle')?.unpack() : null;
        const loop = best ? this._prop(best.p, 'LoopStatus')?.unpack() : null;
        const sig = best ? [best.p.name, md['xesam:title'], artistText, md['mpris:artUrl'], best.status,
            md['mpris:length'], shuffle, loop].join('\u0001') : '';
        this._player = best?.p ?? null;
        if (sig === this._sig)
            return;
        this._sig = sig;

        const hadPlayer = this._main.visible;
        this._main.visible = !!best;
        this._empty.visible = !best;
        if (!best) {
            this.state = {player: null, playing: false, artUri: null, isVideo: false};
            this._setArt(null);
            this._ext.onMediaChanged();
            if (hadPlayer)
                this._ext.relayout();
            return;
        }

        const appId = best.p.name.slice(MPRIS_PREFIX.length).split('.')[0];
        const isVideo = VIDEO_PLAYERS.test(appId) || (BROWSERS.test(appId) && !md['xesam:album']);
        setText(this._title, md['xesam:title'] ?? '');
        setText(this._artist, artistText || (isVideo ? (md['xesam:url'] ?? '').replace(/^https?:\/\/(www\.)?/, '').split('/')[0] : ''));
        setText(this._appChip, appId.charAt(0).toUpperCase() + appId.slice(1));
        setText(this._kindChip, isVideo ? 'VIDEO' : 'MUSIC');
        this._length = Number(md['mpris:length'] ?? 0);
        this._trackId = md['mpris:trackid'] ?? null;
        setText(this._len, fmtClock(this._length));
        const playing = best.status === 'Playing';
        this._playBtn.child.icon_name = playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        this._shuffleBtn.visible = shuffle !== null && shuffle !== undefined;
        this._loopBtn.visible = loop !== null && loop !== undefined;
        this._shuffleBtn[shuffle ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('checked');
        this._loopBtn[loop && loop !== 'None' ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('checked');
        this._loopBtn.child.icon_name = loop === 'Track' ? 'media-playlist-repeat-song-symbolic' : 'media-playlist-repeat-symbolic';
        const canSeek = this._prop(best.p, 'CanSeek')?.unpack() !== false && this._length > 0;
        this._seek.reactive = canSeek;
        this._seek.opacity = canSeek ? 255 : 110;

        if (isVideo !== this._isVideo) {
            this._isVideo = isVideo;
            this._art[isVideo ? 'add_style_class_name' : 'remove_style_class_name']('np-art-video');
        }
        this.state = {player: best.p, playing, artUri: this._artUri, isVideo};
        this._loadArt(md['mpris:artUrl']);
        this._ext.onMediaChanged();
        if (!hadPlayer)
            this._ext.relayout();
        if (this._ext.isShowing(this))
            this._updatePosition();
    }

    _call(method, params = null) {
        this._player?.proxy.call(method, params, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    _setProp(key, variant) {
        const p = this._player;
        if (!p)
            return;
        Gio.DBus.session.call(p.name, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', [PLAYER_IFACE, key, variant]), null, Gio.DBusCallFlags.NONE, 500, null, null);
    }

    _toggleShuffle() {
        const cur = this._player && this._prop(this._player, 'Shuffle')?.unpack();
        this._setProp('Shuffle', GLib.Variant.new_boolean(!cur));
    }

    _cycleLoop() {
        const cur = (this._player && this._prop(this._player, 'LoopStatus')?.unpack()) ?? 'None';
        const next = {None: 'Playlist', Playlist: 'Track', Track: 'None'}[cur] ?? 'None';
        this._setProp('LoopStatus', GLib.Variant.new_string(next));
    }

    _seekTo(frac) {
        if (!this._player || !this._length || !this._trackId)
            return;
        const pos = Math.round(Math.min(Math.max(frac, 0), 1) * this._length);
        this._call('SetPosition', new GLib.Variant('(ox)', [this._trackId, pos]));
        setText(this._pos, fmtClock(pos));
        // position reads back slightly later; avoid the bar jumping back meanwhile
        this._seekHold = GLib.get_monotonic_time() + 1.2e6;
    }

    _updatePosition() {
        const p = this._player;
        if (!p || this._dragging)
            return;
        Gio.DBus.session.call(p.name, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [PLAYER_IFACE, 'Position']), null, Gio.DBusCallFlags.NONE, 500,
            this._ext.cancellable, (c, res) => {
                try {
                    const [v] = c.call_finish(res).deepUnpack();
                    if (this._dragging || GLib.get_monotonic_time() < (this._seekHold ?? 0))
                        return;
                    const pos = Number(v.unpack());
                    setText(this._pos, fmtClock(pos));
                    this._seek.value = this._length > 0 ? Math.min(pos / this._length, 1) : 0;
                } catch (e) {}
            });
    }

    // ---------- art ----------

    // local files directly, web images cached in ~/.cache/island-notch
    _loadArt(url) {
        if (!url) {
            this._setArt(null);
            return;
        }
        if (url === this._artUrl)
            return;
        this._artUrl = url;
        if (url.startsWith('file://')) {
            this._setArt(url);
            return;
        }
        if (!/^https?:\/\//.test(url)) {
            this._setArt(null);
            return;
        }
        const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, url, -1);
        const path = GLib.build_filenamev([this._ext.cacheDir, hash]);
        if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
            this._setArt(GLib.filename_to_uri(path, null));
            return;
        }
        this._soup ??= new Soup.Session({timeout: 10});
        const msg = Soup.Message.new('GET', url);
        if (!msg)
            return;
        this._soup.send_and_read_async(msg, GLib.PRIORITY_LOW, this._ext.cancellable, (s, res) => {
            try {
                const bytes = s.send_and_read_finish(res);
                if (msg.get_status() !== Soup.Status.OK)
                    return;
                GLib.file_set_contents(path, bytes.get_data());
                if (this._artUrl === url)
                    this._setArt(GLib.filename_to_uri(path, null));
            } catch (e) {}
        });
    }

    _setArt(uri) {
        if (uri === this._artUri)
            return;
        this._artUri = uri;
        if (!uri)
            this._artUrl = null;
        const style = uri ? `background-image: url("${uri}");` : '';
        this._art.set_style(style);
        this._backdrop.set_style(style);
        this._backdrop.ease({opacity: uri ? 255 : 0, duration: 400, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this.state = {...this.state, artUri: uri};
        let accent = DEFAULT_ACCENT;
        if (uri) {
            try {
                accent = accentFromFile(GLib.filename_from_uri(uri)[0]);
            } catch (e) {}
        }
        this._ext.setAccent(accent);
        this._ext.onMediaChanged();
    }
}
