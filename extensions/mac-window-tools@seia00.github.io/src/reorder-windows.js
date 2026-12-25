// Reorder Windows: in the window overview (Ctrl+Up), drag a window onto
// another window on the same workspace to swap them. The order is kept,
// in memory, until the windows close or move to another workspace.
//
// GNOME's WorkspaceLayout places thumbnails by where the windows really
// are on screen (rows by height, then left to right). Once a workspace
// has a custom order, we fill its rows in that order instead.
import Clutter from 'gi://Clutter';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import {WindowPreview} from 'resource:///org/gnome/shell/ui/windowPreview.js';

// Same row filling as GNOME's UnalignedLayoutStrategy.computeLayout, minus
// the two position sorts: windows go into rows in the order given.
function orderedComputeLayout(strategy, windows, numRows) {
    const scaled = windows.map(w => {
        const s = strategy._computeWindowScale(w);
        const box = w.boundingBox;
        return {w, width: box.width * s, height: box.height * s};
    });
    const totalWidth = scaled.reduce((sum, e) => sum + e.width, 0);
    const idealRowWidth = totalWidth / numRows;

    const rows = [];
    let idx = 0;
    for (let i = 0; i < numRows; i++) {
        const row = strategy._newRow();
        rows.push(row);
        for (; idx < scaled.length; idx++) {
            const {w, width, height} = scaled[idx];
            row.fullHeight = Math.max(row.fullHeight, height);
            if (strategy._keepSameRow(row, w, width, idealRowWidth) || i === numRows - 1) {
                row.windows.push(w);
                row.fullWidth += width;
            } else {
                break;
            }
        }
    }

    let gridHeight = 0;
    let maxRow;
    for (const row of rows) {
        if (!maxRow || row.fullWidth > maxRow.fullWidth)
            maxRow = row;
        gridHeight += row.fullHeight;
    }

    return {
        numRows,
        rows,
        maxColumns: maxRow.windows.length,
        gridWidth: maxRow.fullWidth,
        gridHeight,
    };
}

export default class ReorderWindowsExtension {
    constructor(ext) {
        this._ext = ext;
    }

    enable() {
        this._inj = new InjectionManager();
        this._ranks = new Map();      // Meta.Window -> position on its workspace
        this._ordering = null;        // set while a custom-ordered layout is computed
        this._strategyPatched = false;
        this._hover = null;           // preview highlighted as the drop target
        const ext = this;

        // 1. Lay out custom-ordered workspaces in their saved order.
        this._inj.overrideMethod(Workspace.WorkspaceLayout.prototype, '_createBestLayout', orig => function (area) {
            if (!ext._isOrdered(this))
                return orig.call(this, area);
            if (!ext._strategyPatched) {
                // GNOME doesn't export its layout strategy class: patch it
                // through the instance the first layout creates.
                orig.call(this, area);
                ext._patchStrategy(Object.getPrototypeOf(this._layoutStrategy));
            }
            ext._ordering = (a, b) => ext._compare(a, b);
            try {
                return orig.call(this, area);
            } finally {
                ext._ordering = null;
            }
        });

        // 2. Dragging a window over another window on the same workspace
        //    offers a drop; everything else is left to GNOME.
        this._inj.overrideMethod(WindowPreview.prototype, 'handleDragOver', orig => function (source, actor, x, y, time) {
            if (!ext._canSwap(source, this)) {
                ext._setHover(null);
                return orig.call(this, source, actor, x, y, time);
            }
            ext._setHover(this);
            return DND.DragMotionResult.MOVE_DROP;
        });

        this._inj.overrideMethod(WindowPreview.prototype, 'acceptDrop', orig => function (source, actor, x, y, time) {
            ext._setHover(null);
            if (!ext._canSwap(source, this))
                return orig.call(this, source, actor, x, y, time);
            return ext._swap(source, this, actor);
        });

        // Clear the highlight when the pointer leaves the target or the drag ends.
        this._dragMonitor = {
            dragMotion: ev => {
                if (this._hover && !this._hover.contains(ev.targetActor))
                    this._setHover(null);
                return DND.DragMotionResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._dragMonitor);
        Main.overview.connectObject(
            'window-drag-end', () => this._setHover(null),
            'window-drag-cancelled', () => this._setHover(null),
            this);
    }

    disable() {
        this._setHover(null);
        DND.removeDragMonitor(this._dragMonitor);
        this._dragMonitor = null;
        Main.overview.disconnectObject(this);
        for (const win of this._ranks.keys())
            win.disconnectObject(this);
        this._ranks.clear();
        this._ranks = null;
        this._inj.clear();
        this._inj = null;
        this._relayoutAll();
    }

    _patchStrategy(proto) {
        this._strategyPatched = true;
        const ext = this;
        this._inj.overrideMethod(proto, 'computeLayout', orig => function (windows, params) {
            if (!ext._ordering)
                return orig.call(this, windows, params);
            return orderedComputeLayout(this, windows.slice().sort(ext._ordering), params.numRows);
        });
    }

    _isOrdered(layout) {
        return layout._sortedWindows.some(p => this._ranks.has(p.metaWindow));
    }

    // Ranked windows first, in rank order; windows opened later go last.
    _compare(a, b) {
        const ra = this._ranks.get(a.metaWindow) ?? Infinity;
        const rb = this._ranks.get(b.metaWindow) ?? Infinity;
        if (ra !== rb)
            return ra < rb ? -1 : 1;
        return a.metaWindow.get_stable_sequence() - b.metaWindow.get_stable_sequence();
    }

    _canSwap(source, target) {
        return source instanceof WindowPreview && source !== target &&
            source._workspace === target._workspace;
    }

    _setRank(win, rank) {
        if (!this._ranks.has(win)) {
            const forget = () => {
                win.disconnectObject(this);
                this._ranks?.delete(win);
            };
            win.connectObject(
                'unmanaged', forget,
                'workspace-changed', forget,
                this);
        }
        this._ranks.set(win, rank);
    }

    _swap(source, target, dragActor) {
        const container = target._workspace._container;
        const layout = container.layout_manager;

        // Current on-screen order: slots are in reading order.
        const order = layout._windowSlots.map(s => s[4]);
        for (const p of layout._sortedWindows) {
            if (!order.includes(p))
                order.push(p);
        }
        const i = order.indexOf(source);
        const j = order.indexOf(target);
        if (i < 0 || j < 0)
            return false;
        [order[i], order[j]] = [order[j], order[i]];
        order.forEach((p, rank) => this._setRank(p.metaWindow, rank));

        // Take the dragged thumbnail back ourselves, so it slides from where
        // it was dropped into its new slot instead of fading in at the old one.
        if (dragActor === source && source.get_parent() === Main.uiGroup) {
            const [sx, sy] = source.get_transformed_position();
            const [sw, sh] = source.get_transformed_size();
            const d = source._draggable;
            Main.uiGroup.remove_child(source);
            container.add_child(source);
            source.set_scale(d?._dragOrigScale ?? 1, d?._dragOrigScale ?? 1);
            source.fixed_position_set = false;
            source.set_size(-1, -1);
            source.opacity = d?._dragOrigOpacity ?? 255;
            const [, x1, y1] = container.transform_stage_point(sx, sy);
            const [, x2, y2] = container.transform_stage_point(sx + sw, sy + sh);
            source.allocate(new Clutter.ActorBox({x1, y1, x2, y2}));
        }

        layout.layoutFrozen = false;
        layout._needsLayout = true;
        layout.layout_changed();
        return true;
    }

    _setHover(preview) {
        if (this._hover === preview)
            return;
        if (this._hover?._delegate) // not destroyed meanwhile
            this._hover.hideOverlay(true);
        this._hover = preview;
        this._hover?.showOverlay(true);
    }

    _relayoutAll() {
        const views = Main.overview._overview?._controls?._workspacesDisplay?._workspacesViews ?? [];
        for (const view of views) {
            for (const ws of view._workspaces ?? view._workspacesView?._workspaces ?? []) {
                const layout = ws._container?.layout_manager;
                if (layout) {
                    layout._needsLayout = true;
                    layout.layout_changed();
                }
            }
        }
    }
}
