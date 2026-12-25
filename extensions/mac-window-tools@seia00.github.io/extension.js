// Mac Window Tools: six macOS-style window tools in one extension.
//
// Each feature lives in src/<feature>.js and is started/stopped here.
// A feature that fails to start (or stop) is logged and skipped so the
// remaining features keep working.
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import Layouts from './src/layouts.js';
import Spaces from './src/spaces.js';
import ReorderWindows from './src/reorder-windows.js';
import Launchpad from './src/launchpad.js';
import ScreenshotPreview from './src/screenshot-preview.js';
import MissionControl from './src/mission-control.js';

const FEATURES = [
    ['layouts', Layouts],
    ['spaces', Spaces],
    ['reorder-windows', ReorderWindows],
    ['launchpad', Launchpad],
    ['screenshot-preview', ScreenshotPreview],
    ['mission-control', MissionControl],
];

export default class MacWindowTools extends Extension {
    enable() {
        this._features = [];
        for (const [name, Feature] of FEATURES) {
            try {
                const feature = new Feature(this);
                this._features.push(feature);
                feature.enable();
            } catch (e) {
                console.error(`[mac-window-tools] ${name}: ${e}`);
            }
        }
    }

    disable() {
        for (const feature of this._features.reverse()) {
            try {
                feature.disable();
            } catch (e) {
                console.error(`[mac-window-tools] ${feature?.constructor?.name}: ${e}`);
            }
        }
        this._features = [];
    }
}
