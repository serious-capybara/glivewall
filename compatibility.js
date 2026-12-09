import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

export const SHELL_VERSION = Number.parseInt(Config.PACKAGE_VERSION.split('.')[0], 10) || 45;

export const CHILD_ADDED = GObject.signal_lookup('child-added', Clutter.Actor.$gtype)
	? 'child-added'
	: 'actor-added';

export const CHILD_REMOVED = GObject.signal_lookup('child-removed', Clutter.Actor.$gtype)
	? 'child-removed'
	: 'actor-removed';

export function hasSetting(settings, key) {
	return settings?.settings_schema?.has_key(key) ?? false;
}

export function getCoglContext() {
	const backend = global.stage?.context?.get_backend?.() ?? Clutter.get_default_backend?.();
	return backend?.get_cogl_context?.() ?? null;
}

const blurUsesRadius = 'radius' in Shell.BlurEffect.prototype;

export function createBlurEffect({radius, ...params}) {
	// GNOME 45 Shell.BlurEffect uses sigma (~half of GNOME 46+ radius).
	const size = blurUsesRadius
		? {radius}
		: {sigma: Math.max(0, Math.round(radius / 2))};
	return new Shell.BlurEffect({...params, ...size});
}

export function setBlurEffectRadius(effect, radius) {
	if (!effect) {
		return;
	}
	if (blurUsesRadius) {
		effect.radius = radius;
	} else {
		effect.sigma = Math.max(0, Math.round(radius / 2));
	}
}

export function getBlurEffectRadiusProperty() {
	return blurUsesRadius ? 'radius' : 'sigma';
}

export function scaleBlurValue(radius) {
	return blurUsesRadius ? radius : Math.max(0, Math.round(radius / 2));
}

export function isWidgetLayerActor(actor) {
	if (!actor) {
		return false;
	}
	if (typeof actor.has_style_class_name === 'function' && actor.has_style_class_name('widget-layer')) {
		return true;
	}
	return typeof actor.style_class === 'string' && actor.style_class.split(/\s+/).includes('widget-layer');
}
