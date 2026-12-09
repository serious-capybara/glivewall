import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {PowerMonitor} from './core/powerMonitor.js';
import {terminateActiveExtractors} from './core/screenshotCache.js';
import {terminateActiveOptimizers} from './core/videoOptimizer.js';
import {DesktopWallpaperController} from './desktop/wallpaperController.js';
import {LockscreenController} from './lockscreen/lockscreenController.js';
import {configureLogger, resetLogger} from './logger.js';

export default class GLiveWallExtension extends Extension {
	enable() {
		this._disabled = false;
		configureLogger(this.getLogger?.() ?? null);
		this._settings = this.getSettings();

		this._powerMonitor = new PowerMonitor(() => {
			this._desktopController?.onPowerChanged();
			this._lockscreenController?.onPowerChanged();
		});
		this._powerMonitor.enable();

		this._desktopController = new DesktopWallpaperController(this._settings, this._powerMonitor);
		this._lockscreenController = new LockscreenController(this._settings, this._powerMonitor);

		this._desktopController.enable();
		this._lockscreenController.enable();

		Main.sessionMode.connectObject('updated', () => this._syncSessionMode(), this);
		Main.screenShield?.connectObject(
			'locked-changed', () => this._syncSessionMode(),
			'active-changed', () => this._syncSessionMode(),
			this
		);
		Main.uiGroup?.connectObject('destroy', () => this.disable(), this);
		globalThis.global?.connectObject?.('shutdown', () => this.disable(), this);

		this._syncSessionMode();
	}

	_syncSessionMode() {
		const isUnlockMode = Main.sessionMode.currentMode === 'unlock-dialog';
		const isShieldLocked = Boolean(Main.screenShield?.locked);
		const locked = isUnlockMode || isShieldLocked;

		this._desktopController?.setLocked(locked);
		this._lockscreenController?.setSessionLocked(locked);
	}

	disable() {
		if (this._disabled) {
			return;
		}
		this._disabled = true;

		Main.uiGroup?.disconnectObject?.(this);
		globalThis.global?.disconnectObject?.(this);
		Main.sessionMode.disconnectObject(this);
		Main.screenShield?.disconnectObject(this);

		this._lockscreenController?.destroy();
		this._lockscreenController = null;

		this._desktopController?.destroy();
		this._desktopController = null;

		this._powerMonitor?.destroy();
		this._powerMonitor = null;

		terminateActiveExtractors();
		terminateActiveOptimizers();
		this._settings = null;
		resetLogger();
	}
}
