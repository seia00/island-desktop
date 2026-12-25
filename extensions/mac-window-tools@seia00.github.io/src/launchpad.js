// Launchpad Grid: a cleaner, Launchpad-like app grid for GNOME 50.
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as IconGrid from 'resource:///org/gnome/shell/ui/iconGrid.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';

const {ControlsState} = OverviewControls;
const ICON_SIZE = 88;   // Launchpad-sized icons (GNOME default is 64)
const LABEL_WIDTH = 144; // GNOME keeps icon+label square, which cuts names short

function widen(item, on) {
    if (item?.icon?.label)
        item.icon.width = on ? LABEL_WIDTH : -1;
}
const Layout = OverviewControls.ControlsManagerLayout ??
    Main.overview._overview._controls.layout_manager.constructor;

export default class LaunchpadExtension {
    constructor(ext) {
        this._ext = ext;
    }

    enable() {
        this._inj = new InjectionManager();
        const controls = Main.overview._overview._controls;
        this._controls = controls;

        // 1. Show every app in the grid, including the ones pinned to the dock.
        this._inj.overrideMethod(AppDisplay.AppDisplay.prototype, '_loadApps', orig => function () {
            const favs = this._appFavorites;
            const isFav = favs.isFavorite;
            favs.isFavorite = () => false;
            try {
                return orig.call(this);
            } finally {
                favs.isFavorite = isFav;
            }
        });

        // Frosted square behind each folder's mini icons.
        this._inj.overrideMethod(AppDisplay.FolderView.prototype, 'createFolderIcon', orig => function (size) {
            const icon = orig.call(this, size);
            icon.add_style_class_name('launchpad-folder-icon');
            return icon;
        });

        // Room for full app names.
        this._inj.overrideMethod(IconGrid.IconGrid.prototype, 'addItem', orig => function (item, ...args) {
            widen(item, true);
            return orig.call(this, item, ...args);
        });

        // 2. No workspace thumbnails above the grid: they fade out and the
        //    grid takes the whole height.
        this._inj.overrideMethod(Layout.prototype, '_getAppDisplayBoxForState', orig => function (state, box, searchHeight, dashHeight, wsBox, spacing) {
            const res = orig.call(this, state, box, searchHeight, dashHeight, wsBox, spacing);
            if (state === ControlsState.APP_GRID) {
                const {y1: startY} = this._workAreaBox;
                const [width, height] = box.get_size();
                res.set_origin(0, startY + searchHeight + spacing);
                res.set_size(width, height - searchHeight - spacing - dashHeight - spacing);
            }
            return res;
        });

        // 3. Frosted, dimmed backdrop that fades in with the grid.
        this._backdrop = new St.Widget({
            style_class: 'launchpad-backdrop',
            opacity: 0,
            visible: false,
            constraints: new Clutter.BindConstraint({
                source: Main.layoutManager.overviewGroup,
                coordinate: Clutter.BindCoordinate.ALL,
            }),
        });
        this._blur = new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, radius: 48, brightness: 0.85});
        this._backdrop.add_effect(this._blur);
        const group = Main.layoutManager.overviewGroup;
        group.insert_child_below(this._backdrop, Main.overview._overview);

        this._stateId = controls._stateAdjustment.connect('notify::value', () => this._sync());
        this._sync();

        this._forEachItem(i => widen(i, true));
        this._setIconSize(ICON_SIZE);
        controls._appDisplay._redisplay();
    }

    _setIconSize(size) {
        const grid = this._controls._appDisplay._grid;
        const lm = grid.layout_manager;
        lm.fixedIconSize = size;
        lm._pageWidth = lm._pageHeight = -1; // force adaptToSize to recompute
        grid.queue_relayout();
    }

    _forEachItem(fn) {
        const display = this._controls._appDisplay;
        for (const item of display._orderedItems ?? []) {
            fn(item);
            for (const sub of item._dialog?._view?._orderedItems ?? item.view?._orderedItems ?? [])
                fn(sub);
        }
    }

    _sync() {
        const controls = this._controls;
        const p = Math.min(Math.max(controls._stateAdjustment.value - 1, 0), 1);
        this._backdrop.visible = p > 0;
        this._backdrop.opacity = Math.round(255 * p);
        const ws = controls._workspacesDisplay;
        if (!controls._searchController.searchActive)
            ws.opacity = Math.round(255 * (1 - p));
        ws.reactive = p < 0.5;
    }

    disable() {
        const controls = this._controls;
        controls._stateAdjustment.disconnect(this._stateId);
        this._inj.clear();
        this._inj = null;
        this._forEachItem(i => widen(i, false));
        this._setIconSize(-1);
        controls._workspacesDisplay.opacity = 255;
        controls._workspacesDisplay.reactive = true;
        this._backdrop.destroy();
        this._backdrop = null;
        this._blur = null;
        controls._appDisplay._redisplay();
        controls.layout_manager.layout_changed();
        this._controls = null;
    }
}
