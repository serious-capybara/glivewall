import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UNIFORMS = `
	uniform float width;
	uniform float height;
	uniform float radius;
	uniform float bounds_x;
	uniform float bounds_y;
	uniform float bounds_w;
	uniform float bounds_h;
`;

const FRAGMENT_CLIP = `
	vec2 size = max(vec2(width, height), vec2(1.0));
	vec2 pos = cogl_tex_coord_in[0].st * size;
	vec2 bSize = max(vec2(bounds_w, bounds_h), vec2(1.0));
	vec2 rectCenter = vec2(bounds_x, bounds_y) + bSize * 0.5;
	vec2 halfSize = bSize * 0.5;
	float r = clamp(radius, 0.0, min(halfSize.x, halfSize.y));
	vec2 q = abs(pos - rectCenter) - (halfSize - vec2(r));
	float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
	float coverage = 1.0 - smoothstep(-1.0, 0.0, d);
`;

function setFloatUniform(effect, name, value) {
	const v = Number.isFinite(value) ? value : 0;
	if (typeof effect.set_uniform_float === 'function') {
		effect.set_uniform_float(name, 1, [v]);
	} else {
		// In GJS, exact integers get converted to int GValues; add tiny epsilon for float uniforms.
		effect.set_uniform_value(name, v + 0.0001);
	}
}

let sharedSnippet = null;
function getSharedSnippet() {
	if (!sharedSnippet) {
		sharedSnippet = Cogl.Snippet.new(
			Cogl.SnippetHook.FRAGMENT,
			UNIFORMS,
			`${FRAGMENT_CLIP} cogl_color_out *= coverage;`
		);
	}
	return sharedSnippet;
}

const RoundedClipEffect = typeof Clutter.ShaderEffect.prototype.set_shader_source === 'function'
	? GObject.registerClass(class GlivewallRoundedClipLegacy extends Clutter.ShaderEffect {
		_init() {
			super._init();
			this.set_shader_source(`
				uniform sampler2D tex;
				${UNIFORMS}
				void main() {
					${FRAGMENT_CLIP}
					cogl_color_out = texture2D(tex, cogl_tex_coord_in[0].st) * cogl_color_in * coverage;
				}
			`);
			this.set_uniform_value('tex', 0);
		}
	})
	: GObject.registerClass(class GlivewallRoundedClipSnippet extends Clutter.ShaderEffect {
		vfunc_get_static_snippet() {
			return getSharedSnippet();
		}
	});

export function applyWorkspaceRoundedClip(clone, workspaceBackground, monitorIndex) {
	if (!clone || !workspaceBackground) {
		return () => {};
	}

	const effect = new RoundedClipEffect();
	let attached = false;
	let destroyed = false;
	let boundBgContent = null;
	const contentSignalToken = {};

	const syncUniforms = () => {
		if (destroyed || !attached || !clone.get_stage()) {
			return;
		}
		const w = Math.max(1, clone.width);
		const h = Math.max(1, clone.height);
		setFloatUniform(effect, 'width', w);
		setFloatUniform(effect, 'height', h);

		const monitor = Main.layoutManager.monitors?.[monitorIndex];
		const workarea = workspaceBackground._workarea ??
			Main.layoutManager.getWorkAreaForMonitor?.(monitorIndex);

		const sx = monitor?.width > 0 ? w / monitor.width : 1;
		const sy = monitor?.height > 0 ? h / monitor.height : 1;

		let bx = 0;
		let by = 0;
		let bw = w;
		let bh = h;
		if (monitor && workarea) {
			bx = Math.max(0, (workarea.x - monitor.x) * sx);
			by = Math.max(0, (workarea.y - monitor.y) * sy);
			bw = Math.min(w - bx, workarea.width * sx);
			bh = Math.min(h - by, workarea.height * sy);
		}
		setFloatUniform(effect, 'bounds_x', bx);
		setFloatUniform(effect, 'bounds_y', by);
		setFloatUniform(effect, 'bounds_w', bw);
		setFloatUniform(effect, 'bounds_h', bh);

		const bgContent = workspaceBackground._bgManager?.backgroundActor?.content;
		const rawRadius = Number(bgContent?.rounded_clip_radius ?? 0);
		const radius = rawRadius * Math.min(sx, sy);
		setFloatUniform(effect, 'radius', radius);
		effect.set_enabled?.(radius > 0.01 || bx > 0.5 || by > 0.5 || bw < w - 0.5 || bh < h - 0.5);
		clone.queue_redraw();
	};

	const bindBgContent = () => {
		const bgContent = workspaceBackground._bgManager?.backgroundActor?.content ?? null;
		if (bgContent === boundBgContent) {
			return;
		}
		boundBgContent?.disconnectObject(contentSignalToken);
		boundBgContent = bgContent;
		boundBgContent?.connectObject('notify::rounded-clip-radius', syncUniforms, contentSignalToken);
	};

	const attachIfMapped = () => {
		if (destroyed || attached || !clone.get_stage()) {
			return;
		}
		attached = true;
		clone.add_effect_with_name('glivewall-overview-rounded-clip', effect);
		bindBgContent();
		syncUniforms();
	};

	clone.connectObject(
		'notify::mapped', attachIfMapped,
		'parent-set', attachIfMapped,
		'notify::width', syncUniforms,
		'notify::height', syncUniforms,
		'destroy', () => {
			destroyed = true;
			boundBgContent?.disconnectObject(contentSignalToken);
			boundBgContent = null;
			workspaceBackground._stateAdjustment?.disconnectObject(clone);
			workspaceBackground._bgManager?.disconnectObject(clone);
			global.display?.disconnectObject(clone);
		},
		clone
	);

	workspaceBackground._stateAdjustment?.connectObject('notify::value', syncUniforms, clone);
	workspaceBackground._bgManager?.connectObject('changed', () => {
		bindBgContent();
		syncUniforms();
	}, clone);
	global.display?.connectObject('workareas-changed', syncUniforms, clone);

	attachIfMapped();
}
