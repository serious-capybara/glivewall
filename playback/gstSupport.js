import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {warn} from '../logger.js';

export const PLAYBIN_AUDIO_VIDEO_FLAGS = 1 | 2 | 16;
export const MAX_TARGET_WIDTH = 1920;
export const MAX_TARGET_HEIGHT = 1080;
const GST_PREWARM_TIMEOUT_MS = 5000;

const DIRECT_DEMUXERS = {
	mp4: 'qtdemux',
	m4v: 'qtdemux',
	mov: 'qtdemux',
	mkv: 'matroskademux',
	webm: 'matroskademux',
};

const DIRECT_DECODERS = {
	h264: ['h264parse', 'avdec_h264 max-threads=1'],
	hevc: ['h265parse', 'avdec_h265 max-threads=1'],
	h265: ['h265parse', 'avdec_h265 max-threads=1'],
	vp9: [null, 'avdec_vp9 max-threads=1'],
	vp8: [null, 'avdec_vp8 max-threads=1'],
};

// VA-API / hardware decoders retain large driver-private heap pools inside gnome-shell
// and require CPU readback anyway because appsink consumes BGRx textures.
const DISABLED_HW_DECODER_FACTORIES = [
	'vah264dec',
	'vah265dec',
	'vahevcdec',
	'vavp9dec',
	'vavp8dec',
	'vaav1dec',
	'vaapih264dec',
	'vaapih265dec',
	'vaapivp9dec',
	'vaapivp8dec',
	'vaapiav1dec',
	'vaapidecodebin',
	'nvdec',
	'nvh264dec',
	'nvh265dec',
];

let Gst = null;
let GstApp = null;
let GstVideo = null;
let gstLoadPromise = null;
let gstAvailable = null;

/**
 * Returns loaded GStreamer GIR modules once initialized.
 */
export function getGstModules() {
	return {Gst, GstApp, GstVideo};
}

/**
 * Validates GStreamer's binary plugin registry in a display-less subprocess before Gst.init()
 * runs inside gnome-shell, preventing Wayland/Vulkan scanner deadlocks at login.
 */
async function prewarmGstRegistryAsync() {
	const inspectBin = GLib.find_program_in_path('gst-inspect-1.0');
	if (!inspectBin) {
		return;
	}
	const launcher = new Gio.SubprocessLauncher({
		flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE,
	});
	launcher.unsetenv('WAYLAND_DISPLAY');
	launcher.unsetenv('WAYLAND_SOCKET');
	launcher.unsetenv('DISPLAY');

	let proc = null;
	try {
		proc = launcher.spawnv([inspectBin, 'filesrc']);
	} catch {
		return;
	}

	await new Promise(resolve => {
		let finished = false;
		let timeoutId = 0;
		const finish = () => {
			if (finished) {
				return;
			}
			finished = true;
			if (timeoutId) {
				GLib.Source.remove(timeoutId);
				timeoutId = 0;
			}
			resolve();
		};
		timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, GST_PREWARM_TIMEOUT_MS, () => {
			timeoutId = 0;
			try {
				proc.force_exit();
			} catch {
				// Best-effort abort on slow plugin scan
			}
			finish();
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(timeoutId, '[gLiveWall] prewarm Gst registry timeout');
		proc.wait_async(null, (_obj, res) => {
			try {
				proc.wait_finish(res);
			} catch {
				// Non-fatal; Gst.init() will still run cleanly
			}
			finish();
		});
	});
}

function disableHardwareDecoderPlugins() {
	const registry = Gst?.Registry?.get?.();
	if (!registry) {
		return;
	}
	// Completely remove VA-API / NVDEC plugins from this process's in-memory registry so
	// Intel iHD / libva surface pools (~115MB+ leaked permanently) cannot be loaded.
	for (const pluginName of ['va', 'vaapi', 'nvcodec']) {
		try {
			const plugin = registry.find_plugin?.(pluginName);
			if (plugin) {
				registry.remove_plugin(plugin);
			}
		} catch {
			// Ignore missing plugin
		}
	}
	for (const name of DISABLED_HW_DECODER_FACTORIES) {
		try {
			const factory = registry.find_feature(name, Gst.ElementFactory.$gtype);
			if (factory) {
				factory.set_rank(Gst.Rank.NONE);
			}
		} catch {
			// Ignore missing plugin factory
		}
	}
}

/**
 * Lazily initializes GStreamer bindings after pre-warming the off-thread registry cache.
 */
export async function ensureGstInitializedAsync() {
	if (gstAvailable === true) {
		return true;
	}
	if (gstAvailable === false) {
		return false;
	}
	if (!gstLoadPromise) {
		gstLoadPromise = (async () => {
			try {
				await prewarmGstRegistryAsync();
				const [gstMod, gstAppMod, gstVideoMod] = await Promise.all([
					import('gi://Gst'),
					import('gi://GstApp'),
					import('gi://GstVideo'),
				]);
				Gst = gstMod.default;
				GstApp = gstAppMod.default;
				GstVideo = gstVideoMod.default;
				Gst.init(null);
				disableHardwareDecoderPlugins();
				gstAvailable = Boolean(GstApp);
				return gstAvailable;
			} catch (err) {
				gstAvailable = false;
				warn('gst-init', `GStreamer bindings are unavailable: ${err.message}`);
				return false;
			}
		})();
	}
	return gstLoadPromise;
}

/**
 * Builds a single-thread direct demuxer+decoder pipeline stage list when container and codec allow.
 */
export function buildDirectSourceStage(filePath, probe) {
	if (!filePath || !probe?.codec || !Gst) {
		return null;
	}
	const extIdx = filePath.lastIndexOf('.');
	const ext = extIdx >= 0 ? filePath.slice(extIdx + 1).toLowerCase() : '';
	const demuxer = DIRECT_DEMUXERS[ext];
	const decSpec = DIRECT_DECODERS[probe.codec];
	if (!demuxer || !decSpec) {
		return null;
	}
	const [parser, decoderCmd] = decSpec;
	const decoderName = decoderCmd.split(' ')[0];
	if (!Gst.ElementFactory.find(demuxer) || !Gst.ElementFactory.find(decoderName)) {
		return null;
	}
	if (parser && !Gst.ElementFactory.find(parser)) {
		return null;
	}
	const stages = ['filesrc name=fsrc', demuxer];
	if (parser) {
		stages.push(parser);
	}
	stages.push(decoderCmd);
	return stages;
}

/**
 * Computes aspect-preserving target dimensions capped within the configured maximum bounds.
 */
export function computeScaledDimensions(srcWidth, srcHeight, maxWidth = MAX_TARGET_WIDTH, maxHeight = MAX_TARGET_HEIGHT) {
	if (!Number.isFinite(srcWidth) || !Number.isFinite(srcHeight) || srcWidth <= 0 || srcHeight <= 0) {
		return null;
	}
	if (srcWidth <= maxWidth && srcHeight <= maxHeight) {
		return null;
	}
	const ratio = Math.min(maxWidth / srcWidth, maxHeight / srcHeight);
	return {
		width: Math.max(2, Math.floor((srcWidth * ratio) / 2) * 2),
		height: Math.max(2, Math.floor((srcHeight * ratio) / 2) * 2),
	};
}

/**
 * Safely assigns a GObject property if supported by the element.
 */
export function setPropIfSupported(element, name, value) {
	try {
		if (element?.find_property?.(name)) {
			element.set_property(name, value);
		}
	} catch {
		// Ignore unsupported element property
	}
}

/**
 * Clamps decoder/queue buffering and thread count to keep RSS and glibc arenas minimal.
 */
export function clampElementMemory(element) {
	if (!element) {
		return;
	}
	const factoryName = element.get_factory?.()?.get_name?.() ?? '';
	setPropIfSupported(element, 'max-threads', 1);
	setPropIfSupported(element, 'n-threads', 1);

	if (factoryName === 'multiqueue') {
		setPropIfSupported(element, 'max-size-buffers', 2);
		setPropIfSupported(element, 'max-size-bytes', 1048576);
		setPropIfSupported(element, 'max-size-time', 0);
	} else if (factoryName === 'queue' || factoryName === 'queue2') {
		setPropIfSupported(element, 'max-size-buffers', 2);
		setPropIfSupported(element, 'max-size-bytes', 524288);
		setPropIfSupported(element, 'max-size-time', 0);
	}

	setPropIfSupported(element, 'ring-buffer-max-size', 0);
	if (factoryName === 'uridecodebin' || factoryName === 'decodebin' || factoryName === 'playbin') {
		setPropIfSupported(element, 'buffer-size', 0);
	}
}

/**
 * Applies memory and thread clamps across all elements in a running pipeline bin.
 */
export function clampBinElementsOnMainThread(bin) {
	if (!bin?.iterate_recurse || !Gst) {
		return;
	}
	try {
		const iter = bin.iterate_recurse();
		let resyncs = 0;
		let steps = 0;
		while (iter && steps++ < 128) {
			const [res, elem] = iter.next();
			if (res === Gst.IteratorResult.OK && elem) {
				clampElementMemory(elem);
			} else if (res === Gst.IteratorResult.RESYNC && resyncs++ < 2) {
				iter.resync();
			} else {
				break;
			}
		}
	} catch {
		// Best-effort main-thread element tuning
	}
}
