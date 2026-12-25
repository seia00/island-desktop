// Helper process: the screenshot thumbnail as a real window, because Shell
// actors cannot start a drag into an app. The extension places the window.
// Args: file URI, width, height, seconds on screen.
import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import {programArgs} from 'system';

const LINGER_SECONDS = 60;
const [uri, width, height, seconds] = programArgs;
const file = Gio.File.new_for_uri(uri);
const loop = new GLib.MainLoop(null, false);
Gtk.init();

const css = new Gtk.CssProvider();
css.load_from_string(`
    window { background: rgba(28, 28, 30, 0.85); border-radius: 10px;
             border: 1px solid rgba(255, 255, 255, 0.18); }
    window:hover { border-color: rgba(255, 255, 255, 0.45); }
    picture { margin: 4px; }`);
Gtk.StyleContext.add_provider_for_display(
    Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

// a picture's natural size is its pixel size, so hand it a scaled copy
const small = GdkPixbuf.Pixbuf.new_from_file_at_scale(
    file.get_path(), Number(width), Number(height), true);
const picture = new Gtk.Picture({paintable: Gdk.Texture.new_for_pixbuf(small)});
const window = new Gtk.Window({decorated: false, resizable: false, child: picture});
window.connect('close-request', () => (loop.quit(), false));

let timeoutId = 0;
const stopTimer = () => {
    if (timeoutId)
        GLib.source_remove(timeoutId);
    timeoutId = 0;
};
const startTimer = () => {
    stopTimer();
    timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, Number(seconds), () => {
        loop.quit();
        return GLib.SOURCE_REMOVE;
    });
};

let dragging = false;
const hover = new Gtk.EventControllerMotion();
hover.connect('enter', stopTimer);
hover.connect('leave', () => dragging || startTimer());
window.add_controller(hover);

const drag = new Gtk.DragSource({actions: Gdk.DragAction.COPY});
drag.connect('prepare', () => Gdk.ContentProvider.new_union([
    Gdk.ContentProvider.new_for_value(Gdk.FileList.new_from_array([file])),
    Gdk.ContentProvider.new_for_bytes('text/uri-list',
        new GLib.Bytes(new TextEncoder().encode(`${uri}\r\n`))),
]));
drag.connect('drag-begin', source => {
    dragging = true;
    stopTimer();
    source.set_icon(Gtk.WidgetPaintable.new(picture), 0, 0);
    printerr('screenshot-thumbnail: drag begin');
});
// The app may still be fetching the file after the drop, and a sandboxed one
// reads it through this process, so only hide and exit a while later.
drag.connect('drag-end', () => {
    printerr('screenshot-thumbnail: drag end');
    window.set_visible(false);
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LINGER_SECONDS, () => {
        loop.quit();
        return GLib.SOURCE_REMOVE;
    });
});
// dropped on nothing that takes it: stay, so it can be tried again
drag.connect('drag-cancel', (_source, _drag, reason) => {
    printerr(`screenshot-thumbnail: drag cancel, reason ${reason}`);
    dragging = false;
    startTimer();
    return false;
});
picture.add_controller(drag);

const click = new Gtk.GestureClick({button: 0});
click.connect('released', gesture => {
    const launcher = new Gtk.FileLauncher({file});
    const inFiles = gesture.get_current_button() === Gdk.BUTTON_SECONDARY;
    window.set_visible(false);
    const done = () => loop.quit();
    if (inFiles)
        launcher.open_containing_folder(null, null, done);
    else
        launcher.launch(null, null, done);
});
picture.add_controller(click);

window.present();
printerr('screenshot-thumbnail: shown');
startTimer();
loop.run();
