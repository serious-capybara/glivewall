import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {PlaybackSession} from '../playback/playbackSession.js';
import {WallpaperSurface} from '../playback/wallpaperSurface.js';

const DIALOG_POLL_INTERVAL_MS = 80;
const MAX_DIALOG_POLL_ATTEMPTS = 50;

export class LockscreenController {
	constructor(settings, powerMonitor) {
		this._settings = settings;
		this._powerMonitor = powerMonitor;
		this._destroyed = false;

		this._sessionLocked = false;
		this._attached = false;
		this._promptVisible = false;
		this._promptPaused = false;

		this._dialog = null;
		this._authPrompt = null;
		this._dialogWaitId = 0;
		this._dialogWaitAttempts = 0;

		this._injectionManager = null;
		this._surfaces = new Map();
		this._hiddenNativeBackgrounds = new WeakSet();
		this._hasPlayableSource = true;

		this._session = new PlaybackSession({
			settings: this._settings,
			prefix: 'lockscreen',
			getSurfaces: () => [...this._surfaces.values()],
			isExternallyPaused: () =>
				!this._sessionLocked ||
				!this._attached ||
				this._promptPaused ||
				this._powerMonitor.screenBlanked ||
				this._powerMonitor.sleeping,
			isOnBattery: () => this._powerMonitor.onBattery,
			onSourceAvailabilityChanged: available => {
				this._hasPlayableSource = Boolean(available);
				this._syncSurfaceVisibility();
			},
			allowNotifications: false,
		});
	}

	enable() {
		if (this._destroyed) {
			return;
		}
		this._settings.connectObject(
			'changed::lockscreen-enabled', () => this._syncState(),
			'changed::lockscreen-source-path', () => this._syncState(),
			'changed::lockscreen-pause-on-prompt', () => this._syncPromptState(false),
			'changed::lockscreen-dim-on-prompt', () => this._syncPromptState(true),
			'changed::lockscreen-dim-intensity', () => this._syncPromptState(true),
			'changed::lockscreen-blur-on-prompt', () => this._syncPromptState(true),
			'changed::lockscreen-blur-radius', () => this._syncPromptState(true),
			'changed::lockscreen-transition-speed', () => this._syncPromptState(false),
			this
		);
		this._syncState();
	}

	setSessionLocked(locked) {
		const next = Boolean(locked);
		if (next === this._sessionLocked) {
			return;
		}
		this._sessionLocked = next;
		this._syncState();
	}

	onPowerChanged() {
		this._session.syncPlaybackState();
	}

	_shouldBeActive() {
		if (this._destroyed || !this._sessionLocked) {
			return false;
		}
		if (!this._settings.get_boolean('lockscreen-enabled')) {
			return false;
		}
		return Boolean(this._settings.get_string('lockscreen-source-path')?.trim());
	}

	_syncState() {
		if (this._destroyed) {
			return;
		}
		if (this._shouldBeActive()) {
			this._activateLockscreen();
		} else {
			this._deactivateLockscreen();
		}
	}

	_activateLockscreen() {
		const dialog = Main.screenShield?._dialog;
		if (dialog) {
			this._cancelDialogWait();
			if (this._dialog !== dialog) {
				this._detachDialog();
				this._attachDialog(dialog);
			}
			return;
		}

		if (this._dialogWaitId) {
			return;
		}

		this._dialogWaitAttempts = 0;
		this._dialogWaitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DIALOG_POLL_INTERVAL_MS, () => {
			if (this._destroyed || !this._shouldBeActive()) {
				this._dialogWaitId = 0;
				return GLib.SOURCE_REMOVE;
			}
			const readyDialog = Main.screenShield?._dialog;
			if (readyDialog) {
				this._dialogWaitId = 0;
				this._attachDialog(readyDialog);
				return GLib.SOURCE_REMOVE;
			}
			this._dialogWaitAttempts++;
			if (this._dialogWaitAttempts >= MAX_DIALOG_POLL_ATTEMPTS) {
				this._dialogWaitId = 0;
				return GLib.SOURCE_REMOVE;
			}
			return GLib.SOURCE_CONTINUE;
		});
		GLib.Source.set_name_by_id(this._dialogWaitId, '[gLiveWall] wait for unlock dialog');
	}

	_deactivateLockscreen(restoreBackgrounds = true) {
		this._cancelDialogWait();
		this._session.stop();
		this._detachDialog(restoreBackgrounds);
	}

	_cancelDialogWait() {
		if (this._dialogWaitId) {
			GLib.Source.remove(this._dialogWaitId);
			this._dialogWaitId = 0;
		}
		this._dialogWaitAttempts = 0;
	}

	_attachDialog(dialog) {
		if (this._destroyed || !dialog) {
			return;
		}

		this._dialog = dialog;
		this._attached = true;
		this._injectionManager = new InjectionManager();
		const controller = this;

		dialog.connectObject('destroy', () => {
			if (this._dialog === dialog) {
				this._deactivateLockscreen(false);
			}
		}, this);

		this._injectionManager.overrideMethod(dialog, '_createBackground', original => {
			return function (monitorIndex) {
				original.call(this, monitorIndex);
				controller._onCreateMonitorBackground(this, monitorIndex);
			};
		});

		this._injectionManager.overrideMethod(dialog, '_showPrompt', original => {
			return function (...args) {
				original.call(this, ...args);
				controller._setPromptVisible(true);
			};
		});

		this._injectionManager.overrideMethod(dialog, '_showClock', original => {
			return function (...args) {
				original.call(this, ...args);
				controller._setPromptVisible(false);
			};
		});

		this._injectionManager.overrideMethod(dialog, '_ensureAuthPrompt', original => {
			return function (...args) {
				original.call(this, ...args);
				controller._connectAuthPrompt(this._authPrompt);
			};
		});

		dialog._swipeTracker?.connectObject('end', () => {
			const isPrompt = Boolean(dialog._activePage && dialog._activePage !== dialog._clock);
			controller._setPromptVisible(isPrompt);
		}, this);

		const themeContext = St.ThemeContext.get_for_stage(global.stage);
		themeContext.connectObject('notify::scale-factor', () => {
			this._syncPromptState(false);
		}, this);

		this._connectAuthPrompt(dialog._authPrompt);

		// Determine initial prompt visibility before rebuilding backgrounds
		this._promptVisible = Boolean(
			(dialog._promptBox && dialog._promptBox.visible) ||
			(dialog._activePage && dialog._activePage !== dialog._clock)
		);
		this._promptPaused = this._promptVisible && this._settings.get_boolean('lockscreen-pause-on-prompt');

		dialog._updateBackgrounds?.();
		this._session.start();
		this._syncPromptState(false);
	}

	_connectAuthPrompt(authPrompt) {
		if (!authPrompt || authPrompt === this._authPrompt) {
			return;
		}
		this._authPrompt?.disconnectObject(this);
		this._authPrompt = authPrompt;
		authPrompt.connectObject(
			'next', () => this._setPromptVisible(true),
			'destroy', () => {
				if (this._authPrompt === authPrompt) {
					this._authPrompt = null;
				}
			},
			this
		);
	}

	_onCreateMonitorBackground(dialog, monitorIndex) {
		if (this._destroyed || dialog !== this._dialog) {
			return;
		}
		const bgGroup = dialog._backgroundGroup;
		const monitor = Main.layoutManager.monitors?.[monitorIndex];
		if (!bgGroup || !monitor) {
			return;
		}

		// Hide stock blurred native background while gLiveWall has a playable source
		for (const child of bgGroup.get_children()) {
			if (!this._hiddenNativeBackgrounds.has(child) && child.has_style_class_name?.('screen-shield-background')) {
				const [cx, cy] = child.get_position();
				if (cx === monitor.x && cy === monitor.y) {
					if (this._hasPlayableSource) {
						child.hide();
					}
					this._hiddenNativeBackgrounds.add(child);
					break;
				}
			}
		}

		const existing = this._surfaces.get(monitorIndex);
		if (existing) {
			existing.destroy();
			this._surfaces.delete(monitorIndex);
		}

		const surface = new WallpaperSurface({
			monitorIndex,
			geometry: monitor,
			scalingMode: this._settings.get_string('lockscreen-scaling-mode'),
			actionOnBlank: this._settings.get_string('lockscreen-action-on-blank'),
			enablePromptEffects: true,
		});
		surface.actor.visible = this._hasPlayableSource;

		this._surfaces.set(monitorIndex, surface);
		bgGroup.add_child(surface.actor);

		surface.actor.connectObject('destroy', () => {
			if (this._surfaces.get(monitorIndex) === surface) {
				this._surfaces.delete(monitorIndex);
			}
		}, this);

		this._session.applyToSurface(surface);
		this._applyPromptEffectsToSurface(surface, false);
	}

	_syncSurfaceVisibility() {
		if (this._destroyed || !this._dialog) {
			return;
		}
		for (const surface of this._surfaces.values()) {
			surface.actor.visible = this._hasPlayableSource;
		}
		const bgGroup = this._dialog._backgroundGroup;
		if (bgGroup) {
			for (const child of bgGroup.get_children()) {
				if (this._hiddenNativeBackgrounds.has(child)) {
					child.visible = !this._hasPlayableSource;
				}
			}
		}
	}

	_setPromptVisible(visible) {
		const next = Boolean(visible);
		if (next === this._promptVisible) {
			return;
		}
		this._promptVisible = next;
		this._syncPromptState(true);
	}

	_syncPromptState(animate = true) {
		if (!this._attached || this._destroyed) {
			return;
		}

		const shouldPause = this._promptVisible && this._settings.get_boolean('lockscreen-pause-on-prompt');
		if (shouldPause !== this._promptPaused) {
			this._promptPaused = shouldPause;
			this._session.syncPlaybackState();
		}

		for (const surface of this._surfaces.values()) {
			this._applyPromptEffectsToSurface(surface, animate);
		}
	}

	_applyPromptEffectsToSurface(surface, animate) {
		if (!surface) {
			return;
		}
		const active = this._promptVisible;
		const dimEnabled = active && this._settings.get_boolean('lockscreen-dim-on-prompt');
		const dimIntensity = this._settings.get_int('lockscreen-dim-intensity');
		const blurEnabled = active && this._settings.get_boolean('lockscreen-blur-on-prompt');
		const blurRadius = this._settings.get_int('lockscreen-blur-radius');
		const durationMs = this._settings.get_int('lockscreen-transition-speed');
		const scaleFactor = St.ThemeContext.get_for_stage(global.stage)?.scale_factor ?? 1;

		surface.setPromptEffects({
			dimOpacity: dimEnabled ? Math.round((dimIntensity / 100) * 255) : 0,
			blurRadius: blurEnabled ? blurRadius : 0,
			durationMs,
			scaleFactor,
			animate,
		});
	}

	_detachDialog(restoreBackgrounds = true) {
		this._attached = false;
		this._promptVisible = false;
		this._promptPaused = false;

		this._injectionManager?.clear();
		this._injectionManager = null;

		const themeContext = St.ThemeContext.get_for_stage(global.stage);
		themeContext?.disconnectObject(this);

		this._authPrompt?.disconnectObject(this);
		this._authPrompt = null;

		const dialog = this._dialog;
		this._dialog = null;

		for (const surface of this._surfaces.values()) {
			surface.destroy();
		}
		this._surfaces.clear();

		if (dialog && restoreBackgrounds) {
			dialog._swipeTracker?.disconnectObject(this);
			dialog.disconnectObject(this);
			const bgGroup = dialog._backgroundGroup;
			if (bgGroup) {
				for (const child of bgGroup.get_children()) {
					if (this._hiddenNativeBackgrounds.has(child)) {
						child.show();
					}
				}
				if (this._sessionLocked) {
					dialog._updateBackgrounds?.();
				}
			}
		} else if (dialog) {
			dialog._swipeTracker?.disconnectObject(this);
			dialog.disconnectObject(this);
		}
		this._hiddenNativeBackgrounds = new WeakSet();
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;
		this._settings?.disconnectObject(this);
		this._deactivateLockscreen(true);
		this._session.destroy();
		this._settings = null;
		this._powerMonitor = null;
	}
}
