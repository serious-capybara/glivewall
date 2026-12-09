import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {CHILD_ADDED, CHILD_REMOVED, isWidgetLayerActor} from '../compatibility.js';

const SHARED_WALLPAPER_NAME = 'widgets-shared-wallpaper';
const BRIDGE_CLONE_NAME = 'glivewall-gwidgets-wallpaper-clone';
const MIN_GLASS_REFRESH_INTERVAL_MS = 135;

export class GwidgetsBridge {
	constructor(getSurfaceForMonitor) {
		this._getSurfaceForMonitor = getSurfaceForMonitor;
		this._enabled = false;
		this._active = false;
		this._destroyed = false;

		this._syncIdleId = 0;
		this._refreshTimeoutId = 0;
		this._lastRefreshAtMs = 0;
		this._watchedBgGroup = null;
		this._watchedLayers = new Set();
		this._watchedHosts = new Set();
		this._watchedWidgets = new Set();
		this._wallpaperClones = new Map();
		this._redrawTargets = new Set();
	}

	enable() {
		if (this._destroyed || this._enabled) {
			return;
		}
		this._enabled = true;

		const bgGroup = Main.layoutManager._backgroundGroup;
		if (bgGroup) {
			this._watchedBgGroup = bgGroup;
			bgGroup.connectObject(
				CHILD_ADDED, (_group, child) => {
					if (this._active && isWidgetLayerActor(child)) {
						this.queueSync();
					}
				},
				CHILD_REMOVED, (_group, child) => {
					if (this._active && isWidgetLayerActor(child)) {
						this.queueSync();
					}
				},
				this
			);
		}

		if (this._active) {
			this.queueSync();
		}
	}

	setActive(active) {
		const next = Boolean(active);
		if (next === this._active) {
			return;
		}
		this._active = next;

		if (!next) {
			const previousTargets = [...this._redrawTargets];
			this._cancelSync();
			this._cancelDelayedRefresh();
			this._clearClonesAndWatches();
			for (const target of previousTargets) {
				if (target.get_stage?.() && target.visible) {
					target.queue_redraw();
				}
			}
		} else if (this._enabled) {
			this.queueSync();
		}
	}

	queueSync() {
		if (this._destroyed || !this._enabled || !this._active || this._syncIdleId) {
			return;
		}
		this._syncIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
			this._syncIdleId = 0;
			if (!this._destroyed && this._enabled && this._active) {
				this._sync();
			}
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._syncIdleId, '[gLiveWall] sync gWidgets bridge');
	}

	refreshGlass(force = false) {
		if (this._destroyed || !this._enabled || !this._active ||
				(this._wallpaperClones.size === 0 && this._redrawTargets.size === 0)) {
			return;
		}
		const nowMs = GLib.get_monotonic_time() / 1000;
		if (!force && nowMs - this._lastRefreshAtMs < MIN_GLASS_REFRESH_INTERVAL_MS) {
			return;
		}
		this._lastRefreshAtMs = nowMs;

		for (const {clone} of this._wallpaperClones.values()) {
			clone.queue_redraw();
		}

		let pruned = false;
		for (const target of [...this._redrawTargets]) {
			if (!target.get_stage?.()) {
				this._redrawTargets.delete(target);
				pruned = true;
				continue;
			}
			if (target.visible && target.mapped && (target.opacity ?? 255) > 0) {
				target.queue_redraw();
			}
		}
		if (pruned && this._redrawTargets.size === 0) {
			this.queueSync();
		}
	}

	_cancelSync() {
		if (this._syncIdleId) {
			GLib.Source.remove(this._syncIdleId);
			this._syncIdleId = 0;
		}
	}

	_cancelDelayedRefresh() {
		if (this._refreshTimeoutId) {
			GLib.Source.remove(this._refreshTimeoutId);
			this._refreshTimeoutId = 0;
		}
	}

	_scheduleDelayedRefresh() {
		if (this._destroyed || !this._enabled || !this._active || this._refreshTimeoutId) {
			return;
		}
		this._refreshTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 160, () => {
			this._refreshTimeoutId = 0;
			if (!this._destroyed && this._enabled && this._active) {
				this._sync();
				this.refreshGlass(true);
			}
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._refreshTimeoutId, '[gLiveWall] refresh gWidgets glass');
	}

	_clearClonesAndWatches() {
		for (const node of [...this._watchedLayers, ...this._watchedHosts, ...this._watchedWidgets]) {
			node.disconnectObject?.(this);
		}
		this._watchedLayers.clear();
		this._watchedHosts.clear();
		this._watchedWidgets.clear();

		for (const {clone} of [...this._wallpaperClones.values()]) {
			clone.destroy();
		}
		this._wallpaperClones.clear();
		this._redrawTargets.clear();
	}

	_sync() {
		if (this._destroyed || !this._enabled || !this._active) {
			return;
		}

		const bgGroup = Main.layoutManager._backgroundGroup;
		if (!bgGroup) {
			return;
		}

		const monitors = Main.layoutManager.monitors ?? [];
		const activeWallpapers = new Map();
		const nextTargets = new Set();

		for (const layer of bgGroup.get_children()) {
			if (!isWidgetLayerActor(layer)) {
				continue;
			}
			this._watchLayer(layer);
			const monitorIndex = resolveMonitorIndexForLayer(layer, monitors);
			const surface = this._getSurfaceForMonitor?.(monitorIndex);
			const source = surface?.actor ?? null;

			for (const child of layer.get_children()) {
				const name = child.get_name?.();
				if (name === SHARED_WALLPAPER_NAME) {
					this._watchHost(child);
					const wallpaper = child.get_first_child?.();
					if (wallpaper && source) {
						const monitor = monitors[monitorIndex];
						activeWallpapers.set(wallpaper, {
							source,
							width: wallpaper.width > 0 ? wallpaper.width : (monitor?.width ?? 0),
							height: wallpaper.height > 0 ? wallpaper.height : (monitor?.height ?? 0),
						});
					}
					continue;
				}
				if (typeof name === 'string' && name.startsWith('glivewall-')) {
					continue;
				}
				this._watchWidgetSubtree(child);
				collectRedrawTargets(child, nextTargets, false, 0);
			}
		}

		this._redrawTargets = nextTargets;

		for (const [wallpaper, record] of [...this._wallpaperClones]) {
			const next = activeWallpapers.get(wallpaper);
			if (!next || record.clone.source !== next.source) {
				record.clone.destroy();
			}
		}

		let addedOrUpdated = false;
		for (const [wallpaper, target] of activeWallpapers) {
			const existing = this._wallpaperClones.get(wallpaper);
			if (existing) {
				if (target.width > 0 && target.height > 0) {
					existing.clone.set_size(target.width, target.height);
				}
				this._restackClone(wallpaper, existing.clone);
				continue;
			}
			this._addWallpaperClone(wallpaper, target);
			addedOrUpdated = true;
		}

		if (addedOrUpdated) {
			this.refreshGlass();
			this._scheduleDelayedRefresh();
		}
	}

	_watchLayer(layer) {
		if (this._watchedLayers.has(layer)) {
			return;
		}
		this._watchedLayers.add(layer);
		layer.connectObject(
			CHILD_ADDED, () => {
				this.queueSync();
				this._scheduleDelayedRefresh();
			},
			CHILD_REMOVED, () => this.queueSync(),
			'destroy', () => {
				this._watchedLayers.delete(layer);
			},
			this
		);
	}

	_watchHost(host) {
		if (this._watchedHosts.has(host)) {
			return;
		}
		this._watchedHosts.add(host);
		host.connectObject(
			CHILD_ADDED, () => this.queueSync(),
			CHILD_REMOVED, () => this.queueSync(),
			'destroy', () => {
				this._watchedHosts.delete(host);
			},
			this
		);
	}

	_watchWidgetSubtree(widget) {
		if (this._watchedWidgets.has(widget)) {
			return;
		}
		this._watchedWidgets.add(widget);
		widget.connectObject(
			CHILD_ADDED, () => this._scheduleDelayedRefresh(),
			CHILD_REMOVED, () => this._scheduleDelayedRefresh(),
			'destroy', () => {
				this._watchedWidgets.delete(widget);
			},
			this
		);
	}

	_addWallpaperClone(wallpaper, target) {
		const clone = new Clutter.Clone({
			name: BRIDGE_CLONE_NAME,
			source: target.source,
			reactive: false,
			x: 0,
			y: 0,
			width: target.width,
			height: target.height,
		});

		wallpaper.add_child(clone);
		this._restackClone(wallpaper, clone);

		wallpaper.connectObject(
			'notify::width', () => {
				if (wallpaper.width > 0) {
					clone.width = wallpaper.width;
				}
			},
			'notify::height', () => {
				if (wallpaper.height > 0) {
					clone.height = wallpaper.height;
				}
			},
			CHILD_ADDED, (_actor, child) => {
				if (child !== clone && clone.get_parent() === wallpaper) {
					this._restackClone(wallpaper, clone);
				}
			},
			clone
		);

		clone.connectObject('destroy', () => {
			if (this._wallpaperClones.get(wallpaper)?.clone === clone) {
				this._wallpaperClones.delete(wallpaper);
			}
		}, clone);

		this._wallpaperClones.set(wallpaper, {clone});
	}

	_restackClone(wallpaper, clone) {
		if (!wallpaper || clone.get_parent() !== wallpaper) {
			return;
		}
		const children = wallpaper.get_children();
		let lastBgActor = null;
		for (const child of children) {
			if (child instanceof Meta.BackgroundActor) {
				lastBgActor = child;
			}
		}
		if (!lastBgActor) {
			return;
		}
		const myIdx = children.indexOf(clone);
		const bgIdx = children.indexOf(lastBgActor);
		if (myIdx >= 0 && myIdx < bgIdx) {
			wallpaper.set_child_above_sibling(clone, lastBgActor);
		}
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;
		this._enabled = false;
		this._active = false;
		this._cancelSync();
		this._cancelDelayedRefresh();
		this._watchedBgGroup?.disconnectObject(this);
		this._watchedBgGroup = null;
		this._clearClonesAndWatches();
		this._getSurfaceForMonitor = null;
	}
}

function resolveMonitorIndexForLayer(layer, monitors) {
	if (!monitors.length) {
		return 0;
	}
	if ((layer.width ?? 0) > 0 && (layer.height ?? 0) > 0) {
		const cx = (layer.x ?? 0) + layer.width / 2;
		const cy = (layer.y ?? 0) + layer.height / 2;
		for (let i = 0; i < monitors.length; i++) {
			const m = monitors[i];
			if (cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height) {
				return i;
			}
		}
	}
	return Main.layoutManager.primaryIndex ?? 0;
}

function collectRedrawTargets(actor, targets, insideZeroOpacity, depth) {
	if (!actor || depth > 8) {
		return;
	}
	const zeroOpacity = insideZeroOpacity || (actor.opacity ?? 255) === 0;
	const hasEffects = (actor.get_effects?.().length ?? 0) > 0;
	if (hasEffects || (!zeroOpacity && actor instanceof Clutter.Clone)) {
		targets.add(actor);
	}
	for (const child of actor.get_children?.() ?? []) {
		collectRedrawTargets(child, targets, zeroOpacity, depth + 1);
	}
}
