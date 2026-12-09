import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {MonitorGroup as WorkspaceAnimationMonitorGroup} from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import {CHILD_ADDED, CHILD_REMOVED, isWidgetLayerActor} from '../compatibility.js';
import {applyWorkspaceRoundedClip} from '../playback/roundedClipEffect.js';

const ZeroSizeClone = GObject.registerClass(
class GlivewallZeroSizeClone extends Clutter.Clone {
	vfunc_get_preferred_width() {
		return [0, 0];
	}

	vfunc_get_preferred_height() {
		return [0, 0];
	}
});

function isLiveWallSurfaceActor(actor) {
	const name = actor?.get_name?.();
	return typeof name === 'string' && name.startsWith('glivewall-');
}

function isGWidgetsClone(actor) {
	if (!(actor instanceof Clutter.Clone)) {
		return false;
	}
	const src = actor.source;
	return isWidgetLayerActor(src);
}

export class OverviewMirror {
	constructor(getSurfaceForMonitor, {onTransitionActiveChanged = null} = {}) {
		this._getSurfaceForMonitor = getSurfaceForMonitor;
		this._onTransitionActiveChanged = onTransitionActiveChanged;
		this._enabled = false;
		this._active = false;
		this._syncIdleId = 0;
		this._bmsSyncIdleId = 0;
		this._transitionSafetyId = 0;
		this._overviewTransitioning = false;
		this._transitionActive = false;

		this._overviewClones = new Map();
		this._workspaceAnimClones = new Set();
		this._activeWorkspaceAnimGroups = new Set();
		this._bmsClones = new Map();
		this._watchedBmsNodes = new Set();
		this._watchedWorkspacesViews = new Set();
		this._mutedBgActors = new Map();
	}

	enable() {
		if (this._enabled) {
			return;
		}
		this._enabled = true;

		Main.uiGroup.connectObject(
			CHILD_ADDED, (_group, child) => {
				if (!this._active) {
					return;
				}
				if (child instanceof WorkspaceAnimationMonitorGroup) {
					this._trackWorkspaceAnimationGroup(child);
					this._addWorkspaceAnimationMonitorGroup(child);
				}
				if (isBmsActor(child)) {
					this._syncBmsBackgrounds();
				}
			},
			CHILD_REMOVED, (_group, child) => {
				if (this._active && isBmsActor(child)) {
					this.queueBmsSync();
				}
			},
			this
		);

		Main.layoutManager.overviewGroup?.connectObject(
			CHILD_ADDED, (_group, child) => {
				if (!this._active) {
					return;
				}
				if (isBmsActor(child)) {
					this._syncBmsBackgrounds();
				} else if (child?._workspaces || child?._workspace) {
					this._watchWorkspacesView(child);
					this._syncOverviewPreviews();
				}
			},
			CHILD_REMOVED, (_group, child) => {
				if (this._active && isBmsActor(child)) {
					this.queueBmsSync();
				}
			},
			this
		);

		Main.layoutManager.panelBox?.connectObject(
			CHILD_ADDED, (_group, child) => {
				if (this._active && isBmsActor(child)) {
					this.queueBmsSync();
				}
			},
			CHILD_REMOVED, (_group, child) => {
				if (this._active && isBmsActor(child)) {
					this.queueBmsSync();
				}
			},
			this
		);

		const overview = Main.overview;
		if (overview) {
			overview.connectObject(
				'showing', () => {
					this._setOverviewTransitioning(true);
					this._syncOverviewPreviews();
					this._syncBmsBackgrounds();
				},
				'shown', () => {
					this._setOverviewTransitioning(false);
					this._syncOverviewPreviews();
					this._syncBmsBackgrounds();
				},
				'hiding', () => {
					this._setOverviewTransitioning(true);
					this._syncOverviewPreviews();
					this._syncBmsBackgrounds();
				},
				'hidden', () => {
					this._setOverviewTransitioning(false);
					this._clearOverviewClones();
					this._syncBmsBackgrounds();
				},
				this
			);

			const controls = overview._overview?.controls;
			controls?._workspacesDisplay?.connectObject(
				CHILD_ADDED, (_display, child) => {
					if (this._active) {
						this._watchWorkspacesView(child);
						this._syncOverviewPreviews();
					}
				},
				'notify::visible', () => {
					if (this._active && (overview.visible || overview.visibleTarget)) {
						this._syncOverviewPreviews();
					}
				},
				this
			);
			controls?._thumbnailsBox?.connectObject(
				CHILD_ADDED, () => {
					if (this._active) {
						this._syncOverviewPreviews();
					}
				},
				this
			);
			controls?._stateAdjustment?.connectObject(
				'notify::gesture-in-progress', () => {
					if (this._active && controls._stateAdjustment.gesture_in_progress) {
						this._syncOverviewPreviews();
						this._syncBmsBackgrounds();
					}
				},
				'notify::value', () => {
					if (!this._active) {
						return;
					}
					if ((overview.visible || overview.visibleTarget || controls._stateAdjustment.gesture_in_progress) &&
							this._hasUncoveredOverviewTargets()) {
						this._syncOverviewPreviews();
					}
				},
				this
			);
		}

		global.workspace_manager.connectObject(
			'notify::n-workspaces', () => {
				if (this._active) {
					this._syncOverviewPreviews();
				}
			},
			'workspaces-reordered', () => this.queueSync(),
			this
		);
	}

	setActive(active) {
		const next = Boolean(active);
		if (next === this._active) {
			return;
		}
		this._active = next;

		if (!next) {
			this._cancelSync();
			this._cancelBmsSync();
			this._resetTransitionState();
			this._clearOverviewClones();
			this._clearWorkspaceAnimClones();
			this._clearBmsClones();
			this._restoreAllMutedBackgrounds();
		} else {
			this.queueBmsSync();
			if (Main.overview?.visible || Main.overview?.visibleTarget) {
				this.queueSync();
			}
		}
	}

	notifyFrameUpdated() {
		if (!this._enabled || !this._active || this._bmsClones.size === 0) {
			return;
		}
		const nowMs = GLib.get_monotonic_time() / 1000;
		if (nowMs - (this._lastBmsNotifyMs ?? 0) < 42) {
			return;
		}
		this._lastBmsNotifyMs = nowMs;
		for (const record of this._bmsClones.values()) {
			this._redrawBmsRecord(record, {requireMapped: true});
		}
	}

	_redrawBmsRecord(record, {requireMapped = true} = {}) {
		const {redrawTarget, sourceContainer, clone} = record;
		if (!redrawTarget?.get_stage?.() || !redrawTarget.visible || (requireMapped && !redrawTarget.mapped)) {
			return;
		}
		redrawTarget.queue_redraw();
		for (const effect of redrawTarget.get_effects?.() ?? []) {
			effect.queue_repaint?.();
		}
		if (redrawTarget !== sourceContainer) {
			for (const child of redrawTarget.get_children()) {
				if (child !== sourceContainer && child !== clone && child.visible &&
					(child instanceof Clutter.Clone || (child.get_effects?.().length ?? 0) > 0)) {
					child.queue_redraw();
					for (const effect of child.get_effects?.() ?? []) {
						effect.queue_repaint?.();
					}
				}
			}
		}
	}

	queueBmsSync() {
		if (!this._enabled || !this._active || this._bmsSyncIdleId) {
			return;
		}

		this._bmsSyncIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
			this._bmsSyncIdleId = 0;
			if (this._enabled && this._active) {
				this._syncBmsBackgrounds();
			}
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._bmsSyncIdleId, '[gLiveWall] sync shell blur backdrops');
	}

	queueSync() {
		const overview = Main.overview;
		if (!this._enabled || !this._active || !overview || this._syncIdleId ||
			(!overview.visible && !overview.visibleTarget)) {
			return;
		}

		this._syncIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
			this._syncIdleId = 0;
			if (this._enabled && this._active && (overview.visible || overview.visibleTarget)) {
				this._syncOverviewPreviews();
			}
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._syncIdleId, '[gLiveWall] sync overview clones');
	}

	_cancelSync() {
		if (this._syncIdleId) {
			GLib.Source.remove(this._syncIdleId);
			this._syncIdleId = 0;
		}
	}

	_cancelBmsSync() {
		if (this._bmsSyncIdleId) {
			GLib.Source.remove(this._bmsSyncIdleId);
			this._bmsSyncIdleId = 0;
		}
	}

	_setOverviewTransitioning(transitioning) {
		this._overviewTransitioning = Boolean(transitioning);
		this._refreshTransitionState(800);
	}

	_trackWorkspaceAnimationGroup(monitorGroup) {
		if (this._activeWorkspaceAnimGroups.has(monitorGroup)) {
			return;
		}
		this._activeWorkspaceAnimGroups.add(monitorGroup);
		monitorGroup.connectObject('destroy', () => {
			this._activeWorkspaceAnimGroups.delete(monitorGroup);
			this._refreshTransitionState(0);
		}, this);
		this._refreshTransitionState(1200);
	}

	_resetTransitionState() {
		if (this._transitionSafetyId) {
			GLib.Source.remove(this._transitionSafetyId);
			this._transitionSafetyId = 0;
		}
		this._overviewTransitioning = false;
		for (const group of this._activeWorkspaceAnimGroups) {
			group.disconnectObject?.(this);
		}
		this._activeWorkspaceAnimGroups.clear();
		if (this._transitionActive) {
			this._transitionActive = false;
			this._onTransitionActiveChanged?.(false);
		}
	}

	_refreshTransitionState(safetyTimeoutMs) {
		const next = this._enabled && this._active &&
			(this._overviewTransitioning || this._activeWorkspaceAnimGroups.size > 0);

		if (this._transitionSafetyId) {
			GLib.Source.remove(this._transitionSafetyId);
			this._transitionSafetyId = 0;
		}
		if (next && safetyTimeoutMs > 0) {
			this._transitionSafetyId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, safetyTimeoutMs, () => {
				this._transitionSafetyId = 0;
				this._overviewTransitioning = false;
				this._activeWorkspaceAnimGroups.clear();
				if (this._transitionActive) {
					this._transitionActive = false;
					this._onTransitionActiveChanged?.(false);
				}
				return GLib.SOURCE_REMOVE;
			});
			GLib.Source.set_name_by_id(this._transitionSafetyId, '[gLiveWall] transition pause failsafe');
		}

		if (next !== this._transitionActive) {
			this._transitionActive = next;
			this._onTransitionActiveChanged?.(next);
		}
	}

	_muteNativeBackgrounds(container) {
		if (!container) {
			return;
		}
		for (const child of container.get_children?.() ?? []) {
			if (child instanceof Meta.BackgroundActor && !this._mutedBgActors.has(child)) {
				this._mutedBgActors.set(child, child.opacity);
				child.opacity = 0;
				child.connectObject('destroy', () => {
					this._mutedBgActors.delete(child);
				}, this);
			}
		}
	}

	_restoreContainerBackgrounds(container) {
		if (!container) {
			return;
		}
		for (const child of container.get_children?.() ?? []) {
			if (this._mutedBgActors.has(child)) {
				const orig = this._mutedBgActors.get(child);
				this._mutedBgActors.delete(child);
				child.disconnectObject?.(this);
				if (child.get_stage?.() || !child._destroyed) {
					try {
						child.opacity = orig;
					} catch {
						// Actor already disposed
					}
				}
			}
		}
	}

	_restoreAllMutedBackgrounds() {
		for (const [actor, orig] of [...this._mutedBgActors]) {
			this._mutedBgActors.delete(actor);
			actor.disconnectObject?.(this);
			try {
				actor.opacity = orig;
			} catch {
				// Actor already disposed
			}
		}
	}

	_watchWorkspacesView(view) {
		if (!view || this._watchedWorkspacesViews.has(view)) {
			return;
		}
		this._watchedWorkspacesViews.add(view);
		view.connectObject(
			CHILD_ADDED, () => {
				if (this._active) {
					this._syncOverviewPreviews();
				}
			},
			'destroy', () => {
				this._watchedWorkspacesViews.delete(view);
			},
			this
		);
	}

	_collectMonitorViews() {
		const controls = Main.overview?._overview?.controls;
		if (!controls) {
			return [];
		}
		const views = new Set();
		const display = controls._workspacesDisplay;
		for (const v of display?._workspacesViews ?? []) {
			if (v) {
				views.add(v);
			}
		}
		for (const v of display?.get_children?.() ?? []) {
			if (v?._workspaces || v?._workspace) {
				views.add(v);
			}
		}
		for (const v of Main.layoutManager.overviewGroup?.get_children?.() ?? []) {
			if (v?._workspaces || v?._workspace) {
				views.add(v);
			}
		}
		return [...views];
	}

	_hasUncoveredOverviewTargets() {
		const controls = Main.overview?._overview?.controls;
		if (!controls) {
			return false;
		}
		for (const view of this._collectMonitorViews()) {
			const workspaces = view._workspaces ?? (view._workspace ? [view._workspace] : []);
			for (const ws of workspaces) {
				const container = ws?._background?._backgroundGroup;
				if (container && !this._overviewClones.has(container)) {
					return true;
				}
			}
		}
		for (const thumb of controls._thumbnailsBox?._thumbnails ?? []) {
			const container = thumb?._contents;
			if (container && !this._overviewClones.has(container)) {
				return true;
			}
		}
		return false;
	}

	_clearBmsClones() {
		for (const node of [...this._watchedBmsNodes]) {
			node.disconnectObject?.(this);
		}
		this._watchedBmsNodes.clear();

		for (const {clone, redrawTarget, sourceContainer} of [...this._bmsClones.values()]) {
			this._restoreContainerBackgrounds(sourceContainer);
			clone.destroy();
			if (redrawTarget?.get_stage?.()) {
				redrawTarget.queue_redraw();
			}
		}
		this._bmsClones.clear();
	}

	_clearOverviewClones() {
		for (const [container, {clone}] of [...this._overviewClones]) {
			this._restoreContainerBackgrounds(container);
			clone.destroy();
		}
		this._overviewClones.clear();
	}

	_clearWorkspaceAnimClones() {
		for (const clone of [...this._workspaceAnimClones]) {
			const parent = clone.get_parent?.();
			this._restoreContainerBackgrounds(parent);
			clone.destroy();
		}
		this._workspaceAnimClones.clear();
	}

	_restackCloneInContainer(container, clone, {belowWindows = false} = {}) {
		if (!container || clone.get_parent() !== container) {
			return;
		}
		const children = container.get_children();
		const myIdx = children.indexOf(clone);
		if (myIdx < 0) {
			return;
		}

		let lastBgActor = null;
		let firstUpperActor = null;

		for (const child of children) {
			if (child === clone) {
				continue;
			}
			if (child instanceof Meta.BackgroundActor) {
				lastBgActor = child;
				continue;
			}
			if (isGWidgetsClone(child) || (belowWindows && !isLiveWallSurfaceActor(child))) {
				if (!firstUpperActor) {
					firstUpperActor = child;
				}
			}
		}

		if (firstUpperActor) {
			const targetIdx = children.indexOf(firstUpperActor);
			if (myIdx > targetIdx || (lastBgActor && myIdx < children.indexOf(lastBgActor))) {
				container.set_child_below_sibling(clone, firstUpperActor);
			}
		} else if (lastBgActor) {
			const bgIdx = children.indexOf(lastBgActor);
			if (myIdx < bgIdx) {
				container.set_child_above_sibling(clone, lastBgActor);
			}
		}
	}

	_addWorkspaceAnimationMonitorGroup(monitorGroup) {
		const monitorIndex = monitorGroup?.index;
		const source = this._getSurfaceForMonitor?.(monitorIndex)?.actor;
		const monitor = Main.layoutManager.monitors?.[monitorIndex];
		if (!source || !monitor) {
			return;
		}

		for (const workspaceGroup of monitorGroup._workspaceGroups ?? []) {
			const workspaceBg = workspaceGroup?._background;
			if (!workspaceBg) {
				continue;
			}
			const legacy = workspaceBg instanceof Meta.BackgroundGroup;
			const bgGroup = legacy ? workspaceBg : workspaceBg.get_first_child();
			if (!bgGroup) {
				continue;
			}

			const clone = new Clutter.Clone({
				source,
				reactive: false,
				x: 0,
				y: 0,
				width: monitor.width,
				height: monitor.height,
			});

			bgGroup.add_child(clone);
			this._restackCloneInContainer(bgGroup, clone);
			this._muteNativeBackgrounds(bgGroup);

			bgGroup.connectObject(CHILD_ADDED, (_actor, child) => {
				if (child !== clone && clone.get_parent() === bgGroup) {
					this._restackCloneInContainer(bgGroup, clone);
					this._muteNativeBackgrounds(bgGroup);
				}
			}, clone);

			clone.connectObject('destroy', () => {
				this._workspaceAnimClones.delete(clone);
			}, clone);

			this._workspaceAnimClones.add(clone);
		}
	}

	_overviewPreviewTargets() {
		const targets = new Map();
		const controls = Main.overview?._overview?.controls;
		if (!controls || !this._active) {
			return targets;
		}

		const monitors = Main.layoutManager.monitors ?? [];
		const fallbackMonitor = Main.layoutManager.primaryIndex ?? 0;
		for (const view of this._collectMonitorViews()) {
			this._watchWorkspacesView(view);
			const workspaces = view._workspaces ?? (view._workspace ? [view._workspace] : []);
			for (const workspace of workspaces) {
				const monitorIndex = workspace?.monitorIndex ?? view?._monitorIndex ?? fallbackMonitor;
				const monitor = monitors[monitorIndex];
				const source = this._getSurfaceForMonitor?.(monitorIndex)?.actor;
				const container = workspace?._background?._backgroundGroup;
				if (monitor && source && container) {
					targets.set(container, {
						source,
						workspaceBackground: workspace._background,
						monitorIndex,
						fillContainer: true,
						belowWindows: false,
						x: 0,
						y: 0,
						width: monitor.width,
						height: monitor.height,
					});
				}
			}
		}

		for (const thumbnail of controls._thumbnailsBox?._thumbnails ?? []) {
			const monitorIndex = thumbnail.monitorIndex;
			const monitor = monitors[monitorIndex];
			const source = this._getSurfaceForMonitor?.(monitorIndex)?.actor;
			const container = thumbnail._contents;
			if (monitor && source && container) {
				targets.set(container, {
					source,
					fillContainer: false,
					belowWindows: true,
					x: monitor.x,
					y: monitor.y,
					width: monitor.width,
					height: monitor.height,
				});
			}
		}

		return targets;
	}

	_addOverviewClone(container, target) {
		const clone = target.fillContainer
			? new ZeroSizeClone({
				source: target.source,
				reactive: false,
				x_expand: true,
				y_expand: true,
				x_align: Clutter.ActorAlign.FILL,
				y_align: Clutter.ActorAlign.FILL,
			})
			: new Clutter.Clone({
				source: target.source,
				reactive: false,
			});

		const record = {clone, target};
		if (!target.fillContainer) {
			clone.set_position(target.x, target.y);
			clone.set_size(target.width, target.height);
		}

		container.add_child(clone);
		this._restackCloneInContainer(container, clone, target);
		this._muteNativeBackgrounds(container);
		if (target.workspaceBackground) {
			applyWorkspaceRoundedClip(clone, target.workspaceBackground, target.monitorIndex);
		}

		container.connectObject(CHILD_ADDED, (_actor, child) => {
			if (child !== clone && clone.get_parent() === container) {
				this._restackCloneInContainer(container, clone, record.target);
				this._muteNativeBackgrounds(container);
			}
		}, clone);

		clone.connectObject('destroy', () => {
			this._restoreContainerBackgrounds(container);
			if (this._overviewClones.get(container)?.clone === clone) {
				this._overviewClones.delete(container);
			}
		}, clone);

		this._overviewClones.set(container, record);
	}

	_syncOverviewPreviews() {
		if (!this._active) {
			this._clearOverviewClones();
			return;
		}

		const targets = this._overviewPreviewTargets();
		for (const [container, record] of [...this._overviewClones]) {
			const nextTarget = targets.get(container);
			if (!nextTarget || record.clone.source !== nextTarget.source) {
				record.clone.destroy();
			}
		}

		for (const [container, target] of targets) {
			const record = this._overviewClones.get(container);
			if (!record) {
				this._addOverviewClone(container, target);
				continue;
			}
			record.target = target;
			if (!target.fillContainer) {
				record.clone.set_position(target.x, target.y);
				record.clone.set_size(target.width, target.height);
			}
			this._restackCloneInContainer(container, record.clone, record.target);
		}
	}

	_syncBmsBackgrounds() {
		if (!this._enabled || !this._active) {
			this._clearBmsClones();
			return;
		}

		const targets = this._collectBmsTargets();
		for (const [sourceContainer, record] of [...this._bmsClones]) {
			const next = targets.get(sourceContainer);
			if (!next || record.clone.source !== next.source) {
				record.clone.destroy();
				if (record.redrawTarget?.get_stage?.()) {
					record.redrawTarget.queue_redraw();
				}
			}
		}

		for (const [sourceContainer, target] of targets) {
			const existing = this._bmsClones.get(sourceContainer);
			if (existing) {
				existing.redrawTarget = target.redrawTarget;
				existing.clone.set_position(target.x, target.y);
				existing.clone.set_size(target.width, target.height);
				this._restackBmsClone(sourceContainer, existing.clone);
				continue;
			}
			this._addBmsClone(sourceContainer, target);
		}
		this.notifyFrameUpdated();
	}

	_collectBmsTargets() {
		const targets = new Map();
		const monitors = Main.layoutManager.monitors ?? [];
		const roots = [
			Main.layoutManager.overviewGroup,
			Main.layoutManager.panelBox,
			Main.uiGroup,
		].filter(Boolean);

		const visited = new Set();
		const scan = (actor, depth, bmsAncestor) => {
			if (!actor || visited.has(actor) || depth > 4) {
				return;
			}
			visited.add(actor);

			let isBms = false;
			let children = [];
			try {
				if (isLiveWallSurfaceActor(actor) ||
						actor === Main.layoutManager._backgroundGroup ||
						actor === Main.overview?._overview) {
					return;
				}
				isBms = Boolean(bmsAncestor) || isBmsActor(actor);
				children = actor.get_children?.() ?? [];
			} catch {
				return;
			}
			const nextBmsAncestor = bmsAncestor ?? (isBms ? actor : null);

			if (isBms) {
				this._watchBmsNode(actor);
				const bgActor = children.find(child => child instanceof Meta.BackgroundActor);
				if (bgActor) {
					const redrawTarget = findBmsRedrawTarget(actor, bmsAncestor);
					const monitorIndex = resolveMonitorIndexForActor(redrawTarget, bgActor, monitors);
					const monitor = monitors[monitorIndex];
					const source = this._getSurfaceForMonitor?.(monitorIndex)?.actor;
					if (monitor && source) {
						targets.set(actor, {
							source,
							redrawTarget,
							x: bgActor.x,
							y: bgActor.y,
							width: bgActor.width > 0 ? bgActor.width : monitor.width,
							height: bgActor.height > 0 ? bgActor.height : monitor.height,
						});
					}
					return;
				}
			}

			for (const child of children) {
				if (depth === 0 && !isBmsActor(child)) {
					continue;
				}
				scan(child, depth + 1, nextBmsAncestor);
			}
		};

		for (const root of roots) {
			scan(root, 0, null);
		}
		return targets;
	}

	_watchBmsNode(actor) {
		if (this._watchedBmsNodes.has(actor)) {
			return;
		}
		this._watchedBmsNodes.add(actor);
		actor.connectObject(
			CHILD_ADDED, () => this.queueBmsSync(),
			CHILD_REMOVED, () => this.queueBmsSync(),
			'destroy', () => {
				this._watchedBmsNodes.delete(actor);
			},
			this
		);
	}

	_addBmsClone(sourceContainer, target) {
		const clone = new Clutter.Clone({
			source: target.source,
			reactive: false,
			x: target.x,
			y: target.y,
			width: target.width,
			height: target.height,
		});
		const record = {
			clone,
			sourceContainer,
			redrawTarget: target.redrawTarget,
		};

		sourceContainer.add_child(clone);
		this._restackBmsClone(sourceContainer, clone);
		this._muteNativeBackgrounds(sourceContainer);

		sourceContainer.connectObject(CHILD_ADDED, (_actor, child) => {
			if (child !== clone && clone.get_parent() === sourceContainer) {
				this._restackBmsClone(sourceContainer, clone);
				this._muteNativeBackgrounds(sourceContainer);
			}
		}, clone);

		target.redrawTarget?.connectObject('notify::mapped', () => {
			if (target.redrawTarget.mapped) {
				this._redrawBmsRecord(record, {requireMapped: false});
			}
		}, clone);

		clone.connectObject('destroy', () => {
			this._restoreContainerBackgrounds(sourceContainer);
			if (this._bmsClones.get(sourceContainer)?.clone === clone) {
				this._bmsClones.delete(sourceContainer);
			}
		}, clone);

		this._bmsClones.set(sourceContainer, record);
		this._redrawBmsRecord(record, {requireMapped: false});
	}

	_restackBmsClone(container, clone) {
		if (!container || clone.get_parent() !== container) {
			return;
		}
		const children = container.get_children();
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
			container.set_child_above_sibling(clone, lastBgActor);
		}
	}

	destroy() {
		if (!this._enabled) {
			return;
		}
		this._enabled = false;
		this._active = false;
		this._cancelSync();
		this._cancelBmsSync();
		this._resetTransitionState();

		Main.uiGroup.disconnectObject(this);
		Main.layoutManager.overviewGroup?.disconnectObject(this);
		Main.layoutManager.panelBox?.disconnectObject(this);
		const overview = Main.overview;
		if (overview) {
			const controls = overview._overview?.controls;
			controls?._workspacesDisplay?.disconnectObject(this);
			controls?._thumbnailsBox?.disconnectObject(this);
			controls?._stateAdjustment?.disconnectObject(this);
			overview.disconnectObject(this);
		}
		for (const view of this._watchedWorkspacesViews) {
			view.disconnectObject?.(this);
		}
		this._watchedWorkspacesViews.clear();
		global.workspace_manager.disconnectObject(this);

		this._clearOverviewClones();
		this._clearWorkspaceAnimClones();
		this._clearBmsClones();
		this._restoreAllMutedBackgrounds();
		this._onTransitionActiveChanged = null;
		this._getSurfaceForMonitor = null;
	}
}

function isBmsActor(actor) {
	try {
		const name = actor?.get_name?.();
		return typeof name === 'string' && name.startsWith('bms-');
	} catch {
		return false;
	}
}

function findBmsRedrawTarget(sourceContainer, fallbackAncestor) {
	let cur = sourceContainer;
	while (cur) {
		const name = cur.get_name?.();
		if (typeof name === 'string' && name.endsWith('-blurred-widget')) {
			return cur;
		}
		if (cur === fallbackAncestor) {
			break;
		}
		cur = cur.get_parent?.();
	}
	return sourceContainer;
}

function resolveMonitorIndexForActor(widget, bgActor, monitors) {
	if (!monitors.length) {
		return 0;
	}
	let cx = 0;
	let cy = 0;
	if (widget?.get_stage?.() && widget.mapped) {
		const [tx, ty] = widget.get_transformed_position();
		cx = tx + Math.max(1, widget.width) / 2;
		cy = ty + Math.max(1, widget.height) / 2;
	} else {
		const rx = widget?.x ?? bgActor?.x ?? 0;
		const ry = widget?.y ?? bgActor?.y ?? 0;
		cx = rx + Math.max(1, widget?.width ?? bgActor?.width ?? 1) / 2;
		cy = ry + Math.max(1, widget?.height ?? bgActor?.height ?? 1) / 2;
	}

	for (let i = 0; i < monitors.length; i++) {
		const m = monitors[i];
		if (cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height) {
			return i;
		}
	}
	return Main.layoutManager.primaryIndex ?? 0;
}
