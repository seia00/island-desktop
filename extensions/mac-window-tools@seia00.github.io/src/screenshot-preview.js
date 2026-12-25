// Screenshot Preview: macOS-style feedback for GNOME 50 screenshots.
//
// * A camera-shutter sound on every screenshot, played through PipeWire
//   (pw-play) in place of GNOME's own 'screen-capture' theme sound.
// * A thumbnail at the bottom right of the screen for a few seconds instead
//   of GNOME's "Screenshot captured" banner. Drag it into a chat or any drop
//   zone, click it to open the picture, right-click to show it in Files.
//   Hovering keeps it up. It is a small window of its own (thumbnail.js);
//   a clipboard-only screenshot has no file and gets a plain Shell thumbnail.
//
// Every screenshot path in screenshot.js (Print UI, Shift+Print, Alt+Print)
// ends in captureScreenshot() -> _storeScreenshot(), which plays the sound,
// adds the file to recent files and posts the notification. Those are
// module-private functions, so we hook the calls they make instead.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Gettext from 'gettext';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const SHUTTER = '/usr/share/sounds/freedesktop/stereo/camera-shutter.oga';
const SHOW_SECONDS = 5;
const MAX_WIDTH = 220;   // thumbnail size, logical pixels
const MAX_HEIGHT = 150;
const MARGIN = 18;
const HIDE_GNOME_BANNER = true; // false: keep GNOME's top banner as well

// GNOME's own (translated) notification title, to recognise it.
const gs = s => Gettext.dgettext('gnome-shell', s);

export default class ScreenshotPreviewExtension {
    constructor(ext) {
        this._ext = ext;
    }

    enable() {
        this._inj = new InjectionManager();
        this._soundSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.sound'});
        this._preview = null;
        this._timeoutId = 0;
        this._lastUri = null;
        this._lastUriTime = 0;
        this._helper = null; // {client, process}
        const ext = this;

        global.window_manager.connectObject(
            'map', (_wm, actor) => this._placeThumbnail(actor), this);

        // 1. Sound.
        this._inj.overrideMethod(Meta.SoundPlayer.prototype, 'play_from_theme', orig => function (name, ...args) {
            if (name === 'screen-capture' && ext._playShutter())
                return;
            orig.call(this, name, ...args);
        });

        // 2. Learn the saved file: _storeScreenshot adds it to recent files
        //    right after writing it.
        this._inj.overrideMethod(GLib.BookmarkFile.prototype, 'add_application', orig => function (uri, ...args) {
            if (typeof uri === 'string' && uri.endsWith('.png')) {
                ext._lastUri = uri;
                ext._lastUriTime = GLib.get_monotonic_time();
            }
            return orig.call(this, uri, ...args);
        });

        // 3. The "Screenshot captured" notification carries the image.
        this._inj.overrideMethod(MessageTray.Source.prototype, 'addNotification', orig => function (notification) {
            if (notification?.title === gs('Screenshot captured') &&
                notification.gicon instanceof St.ImageContent) {
                try {
                    ext._showPreview(notification.gicon, ext._takeUri());
                    if (HIDE_GNOME_BANNER)
                        return;
                } catch (e) {
                    logError(e, 'screenshot-preview');
                }
            }
            orig.call(this, notification);
        });

        // 4. Never let the thumbnail end up in the next screenshot.
        for (const name of ['screenshot_stage_to_content', 'screenshot', 'screenshot_area']) {
            this._inj.overrideMethod(Shell.Screenshot.prototype, name, orig => function (...args) {
                ext._dismiss(false);
                return orig.apply(this, args);
            });
        }
    }

    disable() {
        this._dismiss(false);
        global.window_manager.disconnectObject(this);
        this._inj.clear();
        this._inj = null;
        this._soundSettings = null;
        this._lastUri = null;
    }

    _playShutter() {
        if (!this._soundSettings.get_boolean('event-sounds'))
            return false; // sounds are off: leave it to GNOME (which stays quiet)
        try {
            Gio.Subprocess.new(
                ['pw-play', '--media-role=Event', SHUTTER],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            return true;
        } catch (e) {
            logError(e, 'screenshot-preview: pw-play failed, using the theme sound');
            return false;
        }
    }

    _takeUri() {
        const fresh = GLib.get_monotonic_time() - this._lastUriTime < 5 * GLib.USEC_PER_SEC;
        const uri = fresh ? this._lastUri : null;
        this._lastUri = null;
        return uri;
    }

    _showPreview(content, uri) {
        this._dismiss(false);

        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const [, iw, ih] = content.get_preferred_size();
        const fit = Math.min(MAX_WIDTH * scale / iw, MAX_HEIGHT * scale / ih, 1);
        const image = new Clutter.Actor({
            width: Math.round(iw * fit),
            height: Math.round(ih * fit),
            content,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
        });
        image.set_content_scaling_filters(
            Clutter.ScalingFilter.TRILINEAR, Clutter.ScalingFilter.LINEAR);

        if (uri && this._showDraggable(uri, iw * fit / scale, ih * fit / scale))
            return;

        const preview = new St.Button({
            style_class: 'screenshot-preview',
            child: image,
            reactive: true,
            track_hover: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
            opacity: 0,
        });
        this._preview = preview;

        preview.connect('clicked', (_b, button) => {
            this._dismiss(true);
            if (uri)
                this._open(uri, button === Clutter.BUTTON_SECONDARY);
        });
        preview.connect('notify::hover', () => {
            if (preview.hover)
                this._clearTimeout();
            else
                this._startTimeout();
        });
        preview.connect('destroy', () => {
            if (this._preview === preview)
                this._preview = null;
        });

        Main.layoutManager.addTopChrome(preview);
        const wa = Main.layoutManager.getWorkAreaForMonitor(global.display.get_current_monitor());
        const [, width] = preview.get_preferred_width(-1);
        const [, height] = preview.get_preferred_height(width);
        const margin = MARGIN * scale;
        preview.set_position(
            wa.x + wa.width - width - margin,
            wa.y + wa.height - height - margin);

        // Slide in from the right edge.
        preview.translation_x = width + margin;
        preview.ease({
            translation_x: 0,
            opacity: 255,
            duration: 320,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._startTimeout();
    }

    _showDraggable(uri, width, height) {
        try {
            const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
            const client = Meta.WaylandClient.new_subprocess(global.context, launcher, [
                'gjs', '-m', `${this._ext.path}/src/thumbnail.js`, uri,
                `${Math.round(width)}`, `${Math.round(height)}`, `${SHOW_SECONDS}`,
            ]);
            this._helper = {client, process: client.get_subprocess()};
            return true;
        } catch (e) {
            logError(e, 'screenshot-preview: no drag helper, plain thumbnail');
            return false;
        }
    }

    _placeThumbnail(actor) {
        const win = actor.meta_window;
        if (!win || !this._helper?.client.owns_window(win))
            return;
        const previous = global.display.get_tab_list(Meta.TabList.NORMAL, null)
            .find(w => w !== win);
        win.hide_from_window_list();
        win.make_above();
        win.stick();

        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const wa = Main.layoutManager.getWorkAreaForMonitor(global.display.get_current_monitor());
        const {width, height} = win.get_frame_rect();
        const margin = MARGIN * scale;
        win.move_frame(false,
            wa.x + wa.width - width - margin,
            wa.y + wa.height - height - margin);

        // a screenshot must not take the keyboard from the app in use
        if (previous?.located_on_workspace(global.workspace_manager.get_active_workspace()))
            previous.activate(global.get_current_time());
    }

    _open(uri, showInFiles) {
        try {
            const ctx = global.create_app_launch_context(0, -1);
            if (showInFiles) {
                const app = Gio.app_info_get_default_for_type('inode/directory', false);
                app?.launch([Gio.File.new_for_uri(uri)], ctx);
            } else {
                Gio.app_info_launch_default_for_uri(uri, ctx);
            }
            Main.overview.hide();
        } catch (e) {
            logError(e, 'screenshot-preview: could not open screenshot');
        }
    }

    _startTimeout() {
        this._clearTimeout();
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SHOW_SECONDS, () => {
            this._timeoutId = 0;
            this._dismiss(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimeout() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
    }

    _dismiss(animate) {
        this._clearTimeout();
        this._helper?.process.force_exit();
        this._helper = null;
        const preview = this._preview;
        if (!preview)
            return;
        this._preview = null;
        preview.reactive = false;
        if (!animate) {
            preview.destroy();
            return;
        }
        preview.ease({
            translation_x: preview.width + MARGIN,
            opacity: 0,
            duration: 260,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
            onStopped: () => preview.destroy(),
        });
    }
}
