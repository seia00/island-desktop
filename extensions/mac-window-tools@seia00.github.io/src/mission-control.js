// Mission Control: the macOS habits GNOME's overview is missing.
//
// - Each desktop thumbnail shows its number, left to right.
// - A + button at the top right adds a desktop. Drop a window (or a dock icon)
//   on it to open a new desktop with that window in it.
// - Hover a desktop thumbnail for an x. Its windows move to the neighbor.
// - Drag a desktop thumbnail to reorder desktops.
// - While moving a window, hold it against the left or right screen edge to
//   carry it to the next desktop.
//
// Empty desktops only persist with org.gnome.mutter dynamic-workspaces=false.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ThumbnailsBox, WorkspaceThumbnail} from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const EDGE_PX = 2;
const EDGE_HOLD_MS = 550;
const EDGE_POLL_MS = 50;
const MARGIN = 32;
const SLIDE_MS = 220;  // neighbors making room
const LIFT_MS = 150;   // picking a desktop up
const LIFT_SCALE = 1.12;

export default class MissionControlExtension {
    constructor(ext) {
        this._ext = ext;
    }

    enable() {
        this._inj = new InjectionManager();
        this._decorated = new Map(); // thumbnail -> {button, ids}
        this._edgeId = 0;
        this._patchThumbnails();
        this._addPlusButton();

        global.display.connectObject(
            'grab-op-begin', (_d, win, op) => this._onGrabBegin(win, op),
            'grab-op-end', () => this._stopEdgeWatch(),
            this);
        global.workspace_manager.connectObject(
            'notify::n-workspaces', () => this._renumber(),
            'workspaces-reordered', () => this._renumber(),
            this);
    }

    disable() {
        global.display.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        this._stopEdgeWatch();
        Main.overview.disconnectObject(this);
        this._search?.disconnectObject(this);
        this._search = null;
        this._plus.destroy();
        this._plus = null;
        this._inj.clear();
        this._inj = null;
        for (const thumbnail of [...this._decorated.keys()])
            this._undecorate(thumbnail);
        this._decorated = null;
        this._thumbnailsBox?._updateShouldShow();
    }

    get _thumbnailsBox() {
        return Main.overview._overview?._controls?._thumbnailsBox;
    }

    // ---- desktops ----

    _addDesktop() {
        const manager = global.workspace_manager;
        return manager.append_new_workspace(false, global.get_current_time());
    }

    _removeDesktop(workspace) {
        const manager = global.workspace_manager;
        if (manager.n_workspaces < 2)
            return;
        const index = workspace.index();
        const neighbor = manager.get_workspace_by_index(index > 0 ? index - 1 : 1);
        for (const win of workspace.list_windows()) {
            if (!win.is_on_all_workspaces())
                win.change_workspace(neighbor);
        }
        if (workspace.active)
            neighbor.activate(global.get_current_time());
        manager.remove_workspace(workspace, global.get_current_time());
    }

    // ---- thumbnails ----

    _patchThumbnails() {
        const ext = this;

        // macOS always shows the strip, even with one desktop
        this._inj.overrideMethod(ThumbnailsBox.prototype, '_updateShouldShow', () => function () {
            if (!this._shouldShow) {
                this._shouldShow = true;
                this.notify('should-show');
            }
        });
        this._thumbnailsBox?._updateShouldShow();

        this._inj.overrideMethod(ThumbnailsBox.prototype, 'addThumbnails', orig => function (start, count) {
            orig.call(this, start, count);
            this._thumbnails.forEach(t => ext._decorate(t));
        });

        // In the strip you drag whole desktops, not the little windows in them
        this._inj.overrideMethod(WorkspaceThumbnail.prototype, '_addWindowClone', orig => function (win) {
            const clone = orig.call(this, win);
            clone.reactive = false;
            return clone;
        });

        // desktops make room as you drag, so the strip shows where it will land
        const reorder = (box, source, x) => {
            const index = box._thumbnails.findIndex(t => x < t.x + t.width);
            const target = index < 0 ? box._thumbnails.length - 1 : index;
            if (source.metaWorkspace.index() === target)
                return;

            // slide from where each one is now to its new slot
            const slots = box._thumbnails.map(t => t.x);
            const before = new Map(box._thumbnails.map(t => [t, t.x + t.translation_x]));
            const active = () => box._thumbnails.find(t => t.metaWorkspace.active);
            const activeBefore = before.get(active());
            global.workspace_manager.reorder_workspace(source.metaWorkspace, target);
            box._thumbnails.forEach((t, i) => slide(t, before.get(t) - slots[i]));
            const activeAfter = slots[box._thumbnails.indexOf(active())];
            slide(box._indicator, activeBefore - activeAfter);
        };
        const slide = (actor, from) => {
            if (!Number.isFinite(from))
                return;
            actor.remove_transition('translation-x');
            actor.translation_x = from;
            actor.ease({
                translation_x: 0,
                duration: SLIDE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        };

        this._inj.overrideMethod(ThumbnailsBox.prototype, 'handleDragOver', orig => function (source, actor, x, y, time) {
            if (!(source instanceof WorkspaceThumbnail))
                return orig.call(this, source, actor, x, y, time);
            reorder(this, source, x);
            return DND.DragMotionResult.MOVE_DROP;
        });

        this._inj.overrideMethod(ThumbnailsBox.prototype, 'acceptDrop', orig => function (source, actor, x, y, time) {
            if (!(source instanceof WorkspaceThumbnail))
                return orig.call(this, source, actor, x, y, time);
            reorder(this, source, x);
            return true;
        });
    }

    _decorate(thumbnail) {
        if (this._decorated.has(thumbnail))
            return;
        const button = new St.Button({
            style_class: 'mc-close',
            child: new St.Icon({icon_name: 'window-close-symbolic'}),
            accessible_name: 'Remove desktop',
            visible: false,
        });
        button.connect('clicked', () => this._removeDesktop(thumbnail.metaWorkspace));
        thumbnail.add_child(button);
        const number = new St.Label({style_class: 'mc-number'});
        for (const [axis, factor] of [[Clutter.AlignAxis.X_AXIS, 0.5], [Clutter.AlignAxis.Y_AXIS, 1]])
            number.add_constraint(new Clutter.AlignConstraint({source: thumbnail, align_axis: axis, factor}));
        thumbnail.add_child(number);
        thumbnail.reactive = true;
        thumbnail.track_hover = true;

        // restoreOnSuccess: on drop the desktop glides into its new slot
        const draggable = DND.makeDraggable(thumbnail, {restoreOnSuccess: true});
        // size from the allocation: .width reports the unscaled desktop inside
        let ghost = null;
        thumbnail.getDragActor = () => {
            const box = thumbnail.get_allocation_box();
            ghost = new Clutter.Clone({
                source: thumbnail,
                width: box.get_width(),
                height: box.get_height(),
                pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            });
            ghost.connect('destroy', () => (ghost = null));
            return ghost;
        };
        thumbnail.getDragActorSource = () => thumbnail;

        draggable.connect('drag-begin', () => {
            button.visible = false;
            thumbnail.ease({opacity: 90, duration: LIFT_MS}); // its place while in the air
            ghost?.ease({
                scale_x: LIFT_SCALE,
                scale_y: LIFT_SCALE,
                duration: LIFT_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });
        draggable.connect('drag-end', () => thumbnail.ease({opacity: 255, duration: LIFT_MS}));

        const ids = [
            thumbnail.connect('notify::hover', () => {
                button.visible = thumbnail.hover && global.workspace_manager.n_workspaces > 1;
            }),
            thumbnail.connect('destroy', () => this._decorated?.delete(thumbnail)),
        ];
        this._decorated.set(thumbnail, {button, number, draggable, ids});
        this._renumber();
    }

    _renumber() {
        for (const [thumbnail, {number}] of this._decorated) {
            const index = thumbnail.metaWorkspace.index();
            if (index >= 0) // -1: removed, still animating out
                number.text = `${index + 1}`;
        }
    }

    _undecorate(thumbnail) {
        const {button, number, ids} = this._decorated.get(thumbnail);
        this._decorated.delete(thumbnail);
        ids.forEach(id => thumbnail.disconnect(id));
        button.destroy();
        number.destroy();
        delete thumbnail.getDragActor;
        delete thumbnail.getDragActorSource;
        thumbnail.reactive = false;
    }

    // ---- the + button ----

    _addPlusButton() {
        this._plus = new St.Button({
            style_class: 'mc-add',
            child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 20}),
            accessible_name: 'New desktop',
            visible: false,
        });
        this._plus.connect('clicked', () => this._addDesktop());
        this._plus._delegate = {
            handleDragOver: source => {
                if (!source.metaWindow && !source.app?.can_open_new_window())
                    return DND.DragMotionResult.CONTINUE;
                this._plus.add_style_class_name('drop');
                return source.metaWindow
                    ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.COPY_DROP;
            },
            acceptDrop: source => this._dropOnPlus(source),
        };
        Main.layoutManager.overviewGroup.add_child(this._plus);

        this._search = Main.overview._overview?._controls?._searchController;
        this._search?.connectObject('notify::search-active',
            () => (this._plus.visible = !this._search.searchActive), this);

        const unmark = () => this._plus.remove_style_class_name('drop');
        Main.overview.connectObject(
            'showing', () => this._showPlus(),
            'hiding', () => this._plus.hide(),
            'window-drag-end', unmark,
            'window-drag-cancelled', unmark,
            'item-drag-end', unmark,
            'item-drag-cancelled', unmark,
            this);
    }

    _showPlus() {
        const monitor = Main.layoutManager.primaryMonitor;
        const top = Main.panel.height + 64; // below the search entry
        this._plus.set_position(
            monitor.x + monitor.width - 48 - MARGIN, monitor.y + top);
        Main.layoutManager.overviewGroup.set_child_above_sibling(this._plus, null);
        this._plus.show();
    }

    _dropOnPlus(source) {
        if (!source.metaWindow && !source.app?.can_open_new_window())
            return false;
        const index = this._addDesktop().index();
        if (source.metaWindow) {
            Main.moveWindowToMonitorAndWorkspace(source.metaWindow,
                Main.layoutManager.primaryIndex, index);
        } else {
            source.app.open_new_window(index);
        }
        return true;
    }

    // ---- carry a window across the screen edge ----

    _onGrabBegin(win, op) {
        this._stopEdgeWatch();
        const moving = (op & ~Meta.GrabOp.WINDOW_FLAG_UNCONSTRAINED) === Meta.GrabOp.MOVING;
        if (!moving || !win || win.is_on_all_workspaces())
            return;

        let side = 0;
        let held = 0;
        let armed = true; // one step per visit to the edge
        this._edgeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, EDGE_POLL_MS, () => {
            const [x] = global.get_pointer();
            const now = this._edgeAt(x);
            if (now !== side) {
                side = now;
                held = 0;
                armed = true;
            }
            if (side !== 0 && armed && (held += EDGE_POLL_MS) >= EDGE_HOLD_MS) {
                armed = false;
                this._carry(win, side);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _edgeAt(x) {
        if (x <= EDGE_PX)
            return -1;
        return x >= global.stage.width - 1 - EDGE_PX ? 1 : 0;
    }

    _carry(win, step) {
        const manager = global.workspace_manager;
        const index = win.get_workspace().index() + step;
        if (index < 0 || index >= manager.n_workspaces)
            return;
        const target = manager.get_workspace_by_index(index);
        win.change_workspace(target);
        target.activate_with_focus(win, global.get_current_time());
    }

    _stopEdgeWatch() {
        if (this._edgeId)
            GLib.Source.remove(this._edgeId);
        this._edgeId = 0;
    }
}
