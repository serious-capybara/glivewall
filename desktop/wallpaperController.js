import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {CHILD_ADDED, CHILD_REMOVED, isWidgetLayerActor} from '../compatibility.js';
import {warn} from '../logger.js';
import {PlaybackSession} from '../playback/playbackSession.js';
import {WallpaperSurface} from '../playback/wallpaperSurface.js';
import {GwidgetsBridge} from './gwidgetsBridge.js';
import {OverviewMirror} from './overviewMirror.js';

export class DesktopWallpaperController {
	constructor(settings, powerMonitor) {
		this._settings = settings;
		this._powerMonitor = powerMonitor;
		this._destroyed = false;

		this._container = null;
		this._surfaces = new Map();
		this._restackIdleId = 0;
		this._restacking = false;
		this._locked = false;
		this._overviewActive = false;
		this._fullscreenOccluded = false;
		this._hasPlayableSource = false;
		this._waitingForStartup = false;

		this._overviewMirror = new OverviewMirror(
			index => this._surfaces.get(index) ?? null,
			{onTransitionActiveChanged: active => this._session.setTransitionPaused(active)}
		);
		this._mutedDesktopBackgrounds = new Map();
		this._gwidgetsBridge = new GwidgetsBridge(index => this._surfaces.get(index) ?? null);
		this._session = new PlaybackSession({
			settings: this._settings,
			prefix: 'desktop',
			getSurfaces: () => [...this._surfaces.values()],
			isExternallyPaused: () =>
				this._locked ||
				this._powerMonitor.screenBlanked ||
				this._powerMonitor.sleeping ||
				(this._fullscreenOccluded && !this._overviewActive),
			isOnBattery: () => this._powerMonitor.onBattery,
			onSourceAvailabilityChanged: available => {
				this._hasPlayableSource = Boolean(available);
				this._syncContainerVisibility();
			},
			onFrameUpdated: () => {
				this._overviewMirror.notifyFrameUpdated();
				this._gwidgetsBridge.refreshGlass();
			},
			allowNotifications: true,
		});
	}

	enable() {
		if (this._destroyed) {
			return;
		}

		this._createContainer();
		this._rebuildSurfaces();
		this._overviewMirror.enable();
		this._gwidgetsBridge.enable();

		Main.layoutManager.connectObject('monitors-changed', () => {
			this._rebuildSurfaces();
			this._syncFullscreenPause();
		}, this);

		global.display?.connectObject('in-fullscreen-changed', () => {
			this._syncFullscreenPause();
		}, this);

		Main.overview?.connectObject(
			'showing', () => {
				this._overviewActive = true;
				this._session.syncPlaybackState();
			},
			'hidden', () => {
				this._overviewActive = false;
				this._syncFullscreenPause();
			},
			this
		);

		this._overviewActive = Boolean(Main.overview?.visible);
		this._fullscreenOccluded = this._checkAllMonitorsFullscreen();

		this._settings.connectObject(
			'changed::desktop-enabled', () => this._syncActiveState(),
			'changed::desktop-source-path', () => this._syncContainerVisibility(),
			this
		);

		if (Main.layoutManager._startingUp) {
			// Defer backdrop muting and GStreamer playback until GNOME Shell destroys its
			// gray SystemBackground overlay so startup animation never stalls or blanks out.
			this._waitingForStartup = true;
			Main.layoutManager.connectObject('startup-complete', () => {
				if (this._destroyed || !this._waitingForStartup) {
					return;
				}
				this._waitingForStartup = false;
				this._syncActiveState();
			}, this);
		} else {
			this._syncActiveState();
		}
	}

	setLocked(locked) {
		const next = Boolean(locked);
		if (next === this._locked) {
			return;
		}
		this._locked = next;
		this._session.syncPlaybackState();
	}

	onPowerChanged() {
		this._session.syncPlaybackState();
	}

	_checkAllMonitorsFullscreen() {
		const monitors = Main.layoutManager.monitors ?? [];
		if (monitors.length === 0 || !global.display?.get_monitor_in_fullscreen) {
			return false;
		}
		for (let i = 0; i < monitors.length; i++) {
			if (!global.display.get_monitor_in_fullscreen(i)) {
				return false;
			}
		}
		return true;
	}

	_syncFullscreenPause() {
		if (this._destroyed) {
			return;
		}
		const next = this._checkAllMonitorsFullscreen();
		if (next === this._fullscreenOccluded) {
			return;
		}
		this._fullscreenOccluded = next;
		this._session.syncPlaybackState();
	}

	_isDesktopActive() {
		return !this._waitingForStartup &&
			this._settings.get_boolean('desktop-enabled') &&
			Boolean(this._settings.get_string('desktop-source-path')?.trim()) &&
			this._hasPlayableSource;
	}

	_syncActiveState() {
		if (this._destroyed || this._waitingForStartup) {
			return;
		}
		const enabled = this._settings.get_boolean('desktop-enabled');
		if (enabled) {
			this._hasPlayableSource = Boolean(this._settings.get_string('desktop-source-path')?.trim());
			this._syncContainerVisibility();
			this._session.start();
		} else {
			this._hasPlayableSource = false;
			this._syncContainerVisibility();
			this._session.stop();
		}
	}

	_syncContainerVisibility() {
		if (!this._container) {
			return;
		}
		const visible = this._isDesktopActive();
		this._container.visible = visible;
		this._overviewMirror.setActive(visible);
		this._gwidgetsBridge.setActive(visible);
		const bgGroup = Main.layoutManager._backgroundGroup;
		if (!visible && bgGroup) {
			this._restoreDesktopBackgrounds();
		} else if (visible && bgGroup) {
			this._restackBackdrop();
			this._muteDesktopBackgrounds();
		}
	}

	_muteDesktopBackgrounds() {
		const bgGroup = Main.layoutManager._backgroundGroup;
		if (!bgGroup) {
			return;
		}
		for (const child of bgGroup.get_children()) {
			if (child !== this._container && child instanceof Meta.BackgroundActor &&
					!this._mutedDesktopBackgrounds.has(child)) {
				this._mutedDesktopBackgrounds.set(child, child.opacity);
				child.opacity = 0;
				child.connectObject('destroy', () => {
					this._mutedDesktopBackgrounds.delete(child);
				}, this);
			}
		}
	}

	_restoreDesktopBackgrounds() {
		for (const [actor, orig] of [...this._mutedDesktopBackgrounds]) {
			this._mutedDesktopBackgrounds.delete(actor);
			actor.disconnectObject?.(this);
			try {
				actor.opacity = orig;
			} catch {
				// Already disposed
			}
		}
	}

	_createContainer() {
		const bgGroup = Main.layoutManager._backgroundGroup;
		if (!bgGroup) {
			warn('desktop-bg-missing', 'GNOME Shell _backgroundGroup is unavailable');
			return;
		}

		this._container = new St.Widget({
			name: 'glivewall-desktop-backdrop',
			style_class: 'glivewall-backdrop',
			reactive: false,
			can_focus: false,
			visible: false,
			layout_manager: new Clutter.FixedLayout(),
		});

		bgGroup.add_child(this._container);
		bgGroup.connectObject(
			CHILD_ADDED, (_group, child) => {
				if (child !== this._container) {
					this._restackBackdrop();
					if (this._isDesktopActive()) {
						this._muteDesktopBackgrounds();
					}
				}
			},
			CHILD_REMOVED, (_group, child) => {
				if (child !== this._container) {
					this._queueRestack();
				}
			},
			this
		);
		this._restackBackdrop();
	}

	_queueRestack() {
		if (this._destroyed || !this._container || this._restackIdleId) {
			return;
		}
		this._restackIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
			this._restackIdleId = 0;
			this._restackBackdrop();
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._restackIdleId, '[gLiveWall] restack desktop backdrop');
	}

	_restackBackdrop() {
		const bgGroup = Main.layoutManager._backgroundGroup;
		if (!bgGroup || !this._container || this._container.get_parent() !== bgGroup || this._restacking) {
			return;
		}

		this._restacking = true;
		try {
			const children = bgGroup.get_children();
			const myIndex = children.indexOf(this._container);
			if (myIndex < 0) {
				return;
			}

			// Stay above Meta.BackgroundActors and strictly below any gWidgets .widget-layer.
			let widgetLayer = null;
			let widgetLayerIndex = -1;
			for (let i = 0; i < children.length; i++) {
				if (children[i] !== this._container && isWidgetLayerActor(children[i])) {
					widgetLayer = children[i];
					widgetLayerIndex = i;
					break;
				}
			}

			if (widgetLayer) {
				if (myIndex !== widgetLayerIndex - 1) {
					bgGroup.set_child_below_sibling(this._container, widgetLayer);
				}
			} else if (myIndex !== children.length - 1) {
				bgGroup.set_child_above_sibling(this._container, null);
			}
		} finally {
			this._restacking = false;
		}
	}

	_rebuildSurfaces() {
		if (this._destroyed || !this._container) {
			return;
		}

		const monitors = Main.layoutManager.monitors ?? [];
		for (const [index, surface] of [...this._surfaces]) {
			if (index >= monitors.length) {
				surface.destroy();
				this._surfaces.delete(index);
			}
		}

		for (let i = 0; i < monitors.length; i++) {
			const monitor = monitors[i];
			let surface = this._surfaces.get(i);
			if (surface) {
				surface.setGeometry(monitor);
			} else {
				surface = new WallpaperSurface({
					monitorIndex: i,
					geometry: monitor,
					scalingMode: this._settings.get_string('desktop-scaling-mode'),
					actionOnBlank: this._settings.get_string('desktop-action-on-blank'),
					enablePromptEffects: false,
				});
				this._surfaces.set(i, surface);
				this._container.add_child(surface.actor);
				this._session.applyToSurface(surface);
			}
		}

		this._restackBackdrop();
		this._overviewMirror.queueSync();
		this._gwidgetsBridge.queueSync();
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;

		if (this._restackIdleId) {
			GLib.Source.remove(this._restackIdleId);
			this._restackIdleId = 0;
		}

		this._settings?.disconnectObject(this);
		Main.layoutManager.disconnectObject(this);
		Main.layoutManager._backgroundGroup?.disconnectObject(this);
		global.display?.disconnectObject(this);
		Main.overview?.disconnectObject(this);

		this._overviewMirror.destroy();
		this._gwidgetsBridge.destroy();
		this._session.destroy();
		this._restoreDesktopBackgrounds();

		for (const surface of this._surfaces.values()) {
			surface.destroy();
		}
		this._surfaces.clear();

		this._container?.destroy();
		this._container = null;
		this._settings = null;
		this._powerMonitor = null;
	}
}
