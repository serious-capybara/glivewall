import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import {
	createBlurEffect,
	getBlurEffectRadiusProperty,
	getCoglContext,
	scaleBlurValue,
	setBlurEffectRadius,
} from '../compatibility.js';

const DEFAULT_MAX_IMAGE_DIMENSION = 1920;
const BLUR_EFFECT_NAME = 'glivewall-prompt-blur';

function readFileStreamAsync(file, cancellable) {
	return new Promise((resolve, reject) => {
		file.read_async(GLib.PRIORITY_DEFAULT, cancellable, (src, res) => {
			try {
				resolve(src.read_finish(res));
			} catch (err) {
				reject(err);
			}
		});
	});
}

function pixbufFromStreamAsync(stream, cancellable) {
	return new Promise((resolve, reject) => {
		GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable, (_src, res) => {
			try {
				resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
			} catch (err) {
				reject(err);
			}
		});
	});
}

function closeStreamAsync(stream) {
	return new Promise(resolve => {
		stream.close_async(GLib.PRIORITY_DEFAULT, null, (src, res) => {
			try {
				src.close_finish(res);
			} catch {
				// Best-effort stream close
			}
			resolve();
		});
	});
}

export async function loadImageContentAsync(filePath, cancellable = null, maxDimension = DEFAULT_MAX_IMAGE_DIMENSION) {
	if (typeof filePath !== 'string' || !filePath) {
		return null;
	}
	const coglContext = getCoglContext();
	if (!coglContext) {
		return null;
	}

	const file = Gio.File.new_for_path(filePath);
	const stream = await readFileStreamAsync(file, cancellable);
	let pixbuf;
	try {
		pixbuf = await pixbufFromStreamAsync(stream, cancellable);
	} finally {
		await closeStreamAsync(stream);
	}

	if (!pixbuf || cancellable?.is_cancelled()) {
		return null;
	}

	const oriented = pixbuf.apply_embedded_orientation() ?? pixbuf;
	let finalPixbuf = oriented;
	let width = finalPixbuf.get_width();
	let height = finalPixbuf.get_height();

	if (maxDimension > 0 && (width > maxDimension || height > maxDimension)) {
		const scale = Math.min(maxDimension / width, maxDimension / height);
		const targetW = Math.max(1, Math.round(width * scale));
		const targetH = Math.max(1, Math.round(height * scale));
		const scaled = finalPixbuf.scale_simple(targetW, targetH, GdkPixbuf.InterpType.BILINEAR);
		if (scaled) {
			finalPixbuf = scaled;
			width = finalPixbuf.get_width();
			height = finalPixbuf.get_height();
		}
	}

	if (width <= 0 || height <= 0) {
		return null;
	}

	const hasAlpha = finalPixbuf.get_has_alpha();
	const format = hasAlpha ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888;
	const rowstride = finalPixbuf.get_rowstride();
	const bytes = finalPixbuf.read_pixel_bytes();

	const content = new St.ImageContent({
		preferred_width: width,
		preferred_height: height,
	});
	content.set_bytes(coglContext, bytes, format, width, height, rowstride);
	return {content, width, height};
}

function createMediaLayerActor() {
	const actor = new Clutter.Actor({
		reactive: false,
		visible: false,
	});
	actor.set_content_scaling_filters(
		Clutter.ScalingFilter.LINEAR,
		Clutter.ScalingFilter.LINEAR
	);
	return actor;
}

export class WallpaperSurface {
	constructor({
		monitorIndex,
		geometry,
		scalingMode = 'cover',
		actionOnBlank = 'cached-screenshot',
		enablePromptEffects = false,
	}) {
		this._monitorIndex = monitorIndex;
		this._x = geometry.x;
		this._y = geometry.y;
		this._width = Math.max(1, geometry.width);
		this._height = Math.max(1, geometry.height);
		this._scalingMode = scalingMode;
		this._actionOnBlank = actionOnBlank;
		this._enablePromptEffects = enablePromptEffects;
		this._destroyed = false;

		this._posterSize = {width: 0, height: 0};
		this._backSize = {width: 0, height: 0};
		this._frontSize = {width: 0, height: 0};
		this._systemBgManager = null;
		this._systemBgHost = null;
		this._blurEffect = null;
		this._dimActor = null;
		this._showingFallback = false;

		this.actor = new St.Widget({
			name: `glivewall-surface-${monitorIndex}`,
			style_class: 'glivewall-surface',
			x: this._x,
			y: this._y,
			width: this._width,
			height: this._height,
			clip_to_allocation: true,
			reactive: false,
			can_focus: false,
			layout_manager: new Clutter.FixedLayout(),
		});

		this._mediaGroup = new St.Widget({
			x: 0,
			y: 0,
			width: this._width,
			height: this._height,
			clip_to_allocation: true,
			reactive: false,
			can_focus: false,
			layout_manager: new Clutter.FixedLayout(),
		});

		this._posterActor = createMediaLayerActor();
		this._backActor = createMediaLayerActor();
		this._frontActor = createMediaLayerActor();

		this._mediaGroup.add_child(this._posterActor);
		this._mediaGroup.add_child(this._backActor);
		this._mediaGroup.add_child(this._frontActor);
		this.actor.add_child(this._mediaGroup);

		if (this._enablePromptEffects) {
			this._blurEffect = createBlurEffect({
				name: BLUR_EFFECT_NAME,
				radius: 0,
				brightness: 1.0,
				mode: Shell.BlurMode.ACTOR,
			});
			this._blurEffect.set_enabled(false);
			this._mediaGroup.add_effect(this._blurEffect);

			this._dimActor = new St.Widget({
				style_class: 'glivewall-dim-overlay',
				x: 0,
				y: 0,
				width: this._width,
				height: this._height,
				opacity: 0,
				visible: false,
				reactive: false,
				can_focus: false,
			});
			this.actor.add_child(this._dimActor);
		}
	}

	get monitorIndex() {
		return this._monitorIndex;
	}

	setGeometry(geometry) {
		if (this._destroyed || !geometry) {
			return;
		}
		this._x = geometry.x;
		this._y = geometry.y;
		this._width = Math.max(1, geometry.width);
		this._height = Math.max(1, geometry.height);

		this.actor.set_position(this._x, this._y);
		this.actor.set_size(this._width, this._height);
		this._mediaGroup.set_size(this._width, this._height);
		this._dimActor?.set_size(this._width, this._height);
		this._systemBgHost?.set_size(this._width, this._height);
		this._relayoutAllLayers();
	}

	setScalingMode(scalingMode) {
		if (this._destroyed || scalingMode === this._scalingMode) {
			return;
		}
		this._scalingMode = scalingMode;
		this._relayoutAllLayers();
	}

	setActionOnBlank(actionOnBlank) {
		if (this._destroyed || actionOnBlank === this._actionOnBlank) {
			return;
		}
		this._actionOnBlank = actionOnBlank;
		if (this._showingFallback) {
			this.showBlankFallback();
		}
	}

	_relayoutAllLayers() {
		this._applyLayerScaling(this._posterActor, this._posterSize.width, this._posterSize.height);
		this._applyLayerScaling(this._backActor, this._backSize.width, this._backSize.height);
		this._applyLayerScaling(this._frontActor, this._frontSize.width, this._frontSize.height);
	}

	_applyLayerScaling(layerActor, srcW, srcH) {
		if (!layerActor) {
			return;
		}
		const W = this._width;
		const H = this._height;

		if (this._scalingMode === 'stretch') {
			layerActor.set_position(0, 0);
			layerActor.set_size(W, H);
			layerActor.set_content_gravity(Clutter.ContentGravity.RESIZE_FILL);
			return;
		}

		if (this._scalingMode === 'fit') {
			layerActor.set_position(0, 0);
			layerActor.set_size(W, H);
			layerActor.set_content_gravity(Clutter.ContentGravity.RESIZE_ASPECT);
			return;
		}

		// 'cover' mode: aspect-preserving crop-to-fill centered inside clip_to_allocation container
		if (srcW > 0 && srcH > 0) {
			const scale = Math.max(W / srcW, H / srcH);
			const drawW = Math.max(W, Math.ceil(srcW * scale));
			const drawH = Math.max(H, Math.ceil(srcH * scale));
			layerActor.set_size(drawW, drawH);
			layerActor.set_position(Math.floor((W - drawW) / 2), Math.floor((H - drawH) / 2));
			layerActor.set_content_gravity(Clutter.ContentGravity.RESIZE_FILL);
		} else {
			layerActor.set_position(0, 0);
			layerActor.set_size(W, H);
			layerActor.set_content_gravity(Clutter.ContentGravity.RESIZE_FILL);
		}
	}

	setPosterContent(content, width = 0, height = 0) {
		if (this._destroyed) {
			return;
		}
		this._posterSize = {width, height};
		this._posterActor.set_content(content ?? null);
		if (content) {
			this._applyLayerScaling(this._posterActor, width, height);
			this._posterActor.opacity = 255;
			this._posterActor.show();
			this._destroySystemFallback();
		} else {
			this._posterActor.hide();
		}
	}

	showLiveContent(content, width, height, {animate = true} = {}) {
		if (this._destroyed || !content) {
			return;
		}
		this._showingFallback = false;
		this._destroySystemFallback();
		this.actor.remove_style_class_name('glivewall-surface-transparent');

		this._frontActor.remove_transition('opacity');
		this._frontSize = {width, height};
		this._frontActor.set_content(content);
		this._applyLayerScaling(this._frontActor, width, height);

		if (animate && !this._frontActor.visible) {
			this._frontActor.opacity = 0;
			this._frontActor.show();
			this._frontActor.ease({
				opacity: 255,
				duration: 280,
				mode: Clutter.AnimationMode.EASE_OUT_QUAD,
			});
		} else {
			this._frontActor.opacity = 255;
			this._frontActor.show();
		}
	}

	updateLiveSize(width, height) {
		if (this._destroyed) {
			return;
		}
		this._frontSize = {width, height};
		this._applyLayerScaling(this._frontActor, width, height);
	}

	crossfadeToContent(content, width, height, durationMs = 450) {
		if (this._destroyed || !content) {
			return;
		}
		this._showingFallback = false;
		this._destroySystemFallback();
		this.actor.remove_style_class_name('glivewall-surface-transparent');

		this._frontActor.remove_transition('opacity');
		const previousContent = this._frontActor.get_content();

		if (previousContent && this._frontActor.visible) {
			this._backSize = {...this._frontSize};
			this._backActor.set_content(previousContent);
			this._applyLayerScaling(this._backActor, this._backSize.width, this._backSize.height);
			this._backActor.opacity = 255;
			this._backActor.show();

			this._frontSize = {width, height};
			this._frontActor.set_content(content);
			this._applyLayerScaling(this._frontActor, width, height);
			this._frontActor.opacity = 0;
			this._frontActor.show();

			this._frontActor.ease({
				opacity: 255,
				duration: durationMs,
				mode: Clutter.AnimationMode.EASE_OUT_QUAD,
				onComplete: () => {
					if (!this._destroyed) {
						this._backActor.set_content(null);
						this._backActor.hide();
					}
				},
			});
		} else {
			this.showLiveContent(content, width, height, {animate: durationMs > 0});
		}
	}

	showBlankFallback() {
		if (this._destroyed) {
			return;
		}
		this._showingFallback = true;
		this._frontActor.remove_transition('opacity');
		this._frontActor.hide();
		this._frontActor.set_content(null);
		this._backActor.hide();
		this._backActor.set_content(null);

		if (this._actionOnBlank === 'system-wallpaper') {
			this._posterActor.hide();
			this._ensureSystemFallback();
			return;
		}

		this._destroySystemFallback();
		this.actor.remove_style_class_name('glivewall-surface-transparent');

		if (this._actionOnBlank === 'cached-screenshot' && this._posterActor.get_content()) {
			this._posterActor.opacity = 255;
			this._posterActor.show();
		} else {
			// 'dark-fallback' or no cached screenshot available yet
			this._posterActor.hide();
		}
	}

	clearMedia() {
		if (this._destroyed) {
			return;
		}
		this._showingFallback = false;
		this._frontActor.remove_transition('opacity');
		this._frontActor.hide();
		this._frontActor.set_content(null);
		this._backActor.hide();
		this._backActor.set_content(null);
		this._posterActor.hide();
		this._posterActor.set_content(null);
		this._destroySystemFallback();
	}

	clearPoster() {
		if (this._destroyed) {
			return;
		}
		this._posterSize = {width: 0, height: 0};
		this._posterActor.hide();
		this._posterActor.set_content(null);
	}

	setPromptEffects({dimOpacity = 0, blurRadius = 0, durationMs = 400, scaleFactor = 1, animate = true} = {}) {
		if (this._destroyed || !this._enablePromptEffects) {
			return;
		}

		const clampedOpacity = Math.max(0, Math.min(255, Math.round(dimOpacity)));
		const targetBlur = Math.max(0, Math.round(blurRadius * scaleFactor));
		const duration = animate ? Math.max(0, durationMs) : 0;

		if (this._dimActor) {
			this._dimActor.remove_transition('opacity');
			if (clampedOpacity > 0) {
				this._dimActor.show();
			}
			if (duration > 0) {
				this._dimActor.ease({
					opacity: clampedOpacity,
					duration,
					mode: Clutter.AnimationMode.EASE_OUT_QUAD,
					onComplete: () => {
						if (!this._destroyed && this._dimActor && clampedOpacity === 0) {
							this._dimActor.hide();
						}
					},
				});
			} else {
				this._dimActor.opacity = clampedOpacity;
				if (clampedOpacity === 0) {
					this._dimActor.hide();
				}
			}
		}

		if (this._blurEffect) {
			const prop = getBlurEffectRadiusProperty();
			const transitionKey = `@effects.${BLUR_EFFECT_NAME}.${prop}`;
			this._mediaGroup.remove_transition(transitionKey);

			const scaledValue = scaleBlurValue(targetBlur);
			if (scaledValue > 0) {
				this._blurEffect.set_enabled(true);
			}

			if (duration > 0) {
				this._mediaGroup.ease_property(transitionKey, scaledValue, {
					duration,
					mode: Clutter.AnimationMode.EASE_OUT_QUAD,
					onComplete: () => {
						if (!this._destroyed && this._blurEffect && scaledValue === 0) {
							this._blurEffect.set_enabled(false);
						}
					},
				});
			} else {
				setBlurEffectRadius(this._blurEffect, targetBlur);
				this._blurEffect.set_enabled(scaledValue > 0);
			}
		}
	}

	_ensureSystemFallback() {
		if (this._systemBgManager) {
			this._systemBgHost?.show();
			return;
		}
		try {
			this._systemBgHost = new St.Widget({
				x: 0,
				y: 0,
				width: this._width,
				height: this._height,
				reactive: false,
				can_focus: false,
			});
			this._mediaGroup.insert_child_at_index(this._systemBgHost, 0);
			this._systemBgManager = new Background.BackgroundManager({
				container: this._systemBgHost,
				monitorIndex: this._monitorIndex,
				controlPosition: false,
				useContentSize: false,
			});
		} catch {
			// Fallback to transparent/dark if BackgroundManager is unavailable
			this._destroySystemFallback();
		}
	}

	_destroySystemFallback() {
		if (this._systemBgManager) {
			this._systemBgManager.destroy();
			this._systemBgManager = null;
		}
		if (this._systemBgHost) {
			this._systemBgHost.destroy();
			this._systemBgHost = null;
		}
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;

		this._frontActor?.remove_transition('opacity');
		this._dimActor?.remove_transition('opacity');
		if (this._mediaGroup) {
			const prop = getBlurEffectRadiusProperty();
			this._mediaGroup.remove_transition(`@effects.${BLUR_EFFECT_NAME}.${prop}`);
		}

		this._destroySystemFallback();
		this._frontActor?.set_content(null);
		this._backActor?.set_content(null);
		this._posterActor?.set_content(null);
		this._blurEffect = null;
		this._dimActor = null;
		this._posterActor = null;
		this._backActor = null;
		this._frontActor = null;
		this._mediaGroup = null;
		this.actor?.destroy();
		this.actor = null;
	}
}
