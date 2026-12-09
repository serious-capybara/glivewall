import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import {getCoglContext} from '../compatibility.js';
import {warn} from '../logger.js';
import {
	buildDirectSourceStage,
	clampBinElementsOnMainThread,
	clampElementMemory,
	computeScaledDimensions,
	ensureGstInitializedAsync,
	getGstModules,
	MAX_TARGET_HEIGHT,
	MAX_TARGET_WIDTH,
	PLAYBIN_AUDIO_VIDEO_FLAGS,
	setPropIfSupported,
} from './gstSupport.js';

const MAX_FRAME_RATE = 24;
const MIN_UPLOAD_INTERVAL_MS = 34;
const INITIAL_FRAME_TIMEOUT_MS = 8000;
const MIDPLAY_STALL_TIMEOUT_MS = 6000;
const STALL_WATCHDOG_INTERVAL_S = 2;
const GC_FRAME_INTERVAL = 4;

let Gst = null;
let GstVideo = null;
let systemGcFn = null;
let systemLoadAttempted = false;

const supportsTextureContent = typeof Clutter.TextureContent?.new_from_texture === 'function';

function ensureSystemGcLoaded() {
	if (systemLoadAttempted) {
		return;
	}
	systemLoadAttempted = true;
	import('system').then(mod => {
		systemGcFn = mod?.default?.gc ?? mod?.gc ?? null;
	}).catch(() => {
		// system module unavailable
	});
}

function triggerGc() {
	try {
		systemGcFn?.();
	} catch {
		// Ignore GC errors
	}
}

async function initVideoGstBindingsAsync() {
	ensureSystemGcLoaded();
	const ok = await ensureGstInitializedAsync();
	if (ok) {
		const mods = getGstModules();
		Gst = mods.Gst;
		GstVideo = mods.GstVideo;
	}
	return ok;
}

export class VideoPlayer {
	constructor({
		onReady = null,
		onSizeChanged = null,
		onFrameUploaded = null,
		onEnded = null,
		onError = null,
		onStalled = null,
	} = {}) {
		this._onReady = onReady;
		this._onSizeChanged = onSizeChanged;
		this._onFrameUploaded = onFrameUploaded;
		this._onEnded = onEnded;
		this._onError = onError;
		this._onStalled = onStalled;

		this._destroyed = false;
		this._paused = false;
		this._transitionPaused = false;
		this._volume = 0;
		this._actionOnEnd = 'loop';
		this._currentPath = null;
		this._lastProbe = null;
		this._loadGeneration = 0;
		this._readyEmitted = false;
		this._reachedPauseEnd = false;
		this._hasFallbackRetried = false;
		this._usingDirectPipeline = false;
		this._elementsClamped = false;

		this._pipeline = null;
		this._audioEnabled = false;
		this._usingDirectPipeline = false;
		this._appsink = null;
		this._emptyBuffer = null;
		this._busWatchId = 0;

		this._frameTimerId = 0;
		this._watchdogId = 0;
		this._idleGcId = 0;

		this._texture = null;
		this._content = null;
		this._width = 0;
		this._height = 0;
		this._cachedCaps = null;
		this._cachedWidth = 0;
		this._cachedHeight = 0;

		this._loadStartedAtMs = 0;
		this._lastFrameAtMs = 0;
		this._lastUploadAtMs = 0;
		this._framesSinceGc = 0;
		this._stalledNotified = false;
	}

	get content() {
		return this._content;
	}

	get width() {
		return this._width;
	}

	get height() {
		return this._height;
	}

	get isPaused() {
		return this._paused;
	}

	setVolume(volumePercent) {
		const clamped = Math.max(0, Math.min(100, Math.round(volumePercent)));
		const hadAudio = this._volume > 0;
		const wantsAudio = clamped > 0;
		this._volume = clamped;

		if (this._destroyed || !this._pipeline) {
			return;
		}

		if (hadAudio !== wantsAudio && this._currentPath) {
			this.load(this._currentPath, {
				volume: clamped,
				actionOnEnd: this._actionOnEnd,
				paused: this._paused,
				probe: this._lastProbe,
			});
			return;
		}

		if (this._audioEnabled) {
			try {
				this._pipeline.set_property('mute', !wantsAudio);
				this._pipeline.set_property('volume', clamped / 100.0);
			} catch (err) {
				warn('video-volume', `Unable to update video volume: ${err.message}`);
			}
		}
	}

	setActionOnEnd(action) {
		this._actionOnEnd = action || 'loop';
	}

	setTransitionPaused(paused) {
		const next = Boolean(paused);
		if (next === this._transitionPaused || this._destroyed) {
			return;
		}
		this._transitionPaused = next;
		if (!next && !this._paused) {
			this._lastUploadAtMs = 0;
			this._pullPendingFrame();
		}
	}

	async load(filePath, {volume = 0, actionOnEnd = 'loop', paused = false, probe = null} = {}) {
		if (this._destroyed || !filePath) {
			return false;
		}
		this._volume = Math.max(0, Math.min(100, Math.round(volume)));
		this._actionOnEnd = actionOnEnd || 'loop';
		this._paused = Boolean(paused);
		this._reachedPauseEnd = false;
		this._currentPath = filePath;
		this._lastProbe = probe;
		this._readyEmitted = false;
		this._stalledNotified = false;
		this._hasFallbackRetried = false;
		this._usingDirectPipeline = false;
		this._elementsClamped = false;
		this._cachedCaps = null;
		this._framesSinceGc = 0;
		const loadGen = ++this._loadGeneration;

		const gstOk = await initVideoGstBindingsAsync();
		if (this._destroyed || loadGen !== this._loadGeneration) {
			return false;
		}
		if (!gstOk) {
			this._onError?.('GStreamer is unavailable');
			return false;
		}

		this._loadStartedAtMs = GLib.get_monotonic_time() / 1000;
		this._lastFrameAtMs = 0;
		this._lastUploadAtMs = 0;

		this._destroyPipeline();
		if (!this._buildPipeline({
			filePath,
			probe,
			enableAudio: this._volume > 0,
		})) {
			this._onError?.('Could not initialize GStreamer video pipeline');
			return false;
		}

		if (this._paused) {
			this._pipeline.set_state(Gst.State.PAUSED);
			this._stopWatchdog();
		} else {
			this._pipeline.set_state(Gst.State.PLAYING);
			this._startFrameLoop();
			this._startWatchdog();
		}

		return true;
	}

	pause() {
		if (this._destroyed || this._paused) {
			return;
		}
		this._paused = true;
		this._stopFrameLoop();
		this._stopWatchdog();
		this._pipeline?.set_state(Gst.State.PAUSED);
		this._scheduleIdleGc();
	}

	resume() {
		if (this._destroyed) {
			return;
		}
		if (!this._paused && !this._reachedPauseEnd) {
			return;
		}
		this._paused = false;
		if (this._reachedPauseEnd) {
			return;
		}
		this._loadStartedAtMs = GLib.get_monotonic_time() / 1000;
		this._stalledNotified = false;
		if (this._pipeline && Gst) {
			this._pipeline.set_state(Gst.State.PLAYING);
			this._startFrameLoop();
			this._startWatchdog();
		}
	}

	stop() {
		if (this._destroyed) {
			return;
		}
		this._loadGeneration++;
		this._paused = true;
		this._stopFrameLoop();
		this._stopWatchdog();
		this._destroyPipeline();
		this._texture = null;
		this._content = null;
		this._width = 0;
		this._height = 0;
		this._cachedCaps = null;
		this._scheduleIdleGc();
	}

	_buildPipeline({filePath, probe, enableAudio}) {
		if (!Gst) {
			return false;
		}
		if (!this._emptyBuffer) {
			this._emptyBuffer = Gst.Buffer.new();
		}

		const uri = Gio.File.new_for_path(filePath).get_uri();
		const scaled = probe ? computeScaledDimensions(probe.width, probe.height) : null;
		const needsScale = !probe || scaled !== null;
		const needsRateLimit = !probe || probe.fps > MAX_FRAME_RATE + 1.0;

		let capsStr = 'video/x-raw,format=BGRx';
		if (scaled) {
			capsStr = `video/x-raw,format=BGRx,width=${scaled.width},height=${scaled.height},pixel-aspect-ratio=1/1`;
		} else if (!probe) {
			capsStr = `video/x-raw,format=BGRx,width=[1,${MAX_TARGET_WIDTH}],height=[1,${MAX_TARGET_HEIGHT}]`;
		}

		let pipeline = null;
		let appsink = null;

		if (!enableAudio) {
			// Prefer a single-threaded direct demux+decoder chain (avdec_* max-threads=1)
			// to prevent multi-thread 64MB glibc arenas; fallback to uridecodebin if needed.
			const directStages = !this._hasFallbackRetried
				? buildDirectSourceStage(filePath, probe)
				: null;
			const parts = directStages ? [...directStages] : ['uridecodebin name=src'];
			parts.push('videoconvert n-threads=1');
			if (needsScale) {
				parts.push('videoscale n-threads=1 add-borders=false');
			}
			if (needsRateLimit) {
				parts.push(`videorate drop-only=true skip-to-first=true max-rate=${MAX_FRAME_RATE}`);
			}
			parts.push('capsfilter name=caps');
			parts.push('appsink name=sink emit-signals=false max-buffers=1 drop=true sync=true enable-last-sample=false qos=true');

			this._usingDirectPipeline = Boolean(directStages);
			try {
				pipeline = Gst.parse_launch(parts.join(' ! '));
			} catch {
				if (directStages) {
					this._usingDirectPipeline = false;
					const fallbackParts = [
						'uridecodebin name=src',
						...parts.slice(directStages.length),
					];
					pipeline = Gst.parse_launch(fallbackParts.join(' ! '));
				} else {
					return false;
				}
			}

			const capsfilter = pipeline?.get_by_name('caps');
			appsink = pipeline?.get_by_name('sink');
			const fsrc = pipeline?.get_by_name('fsrc');
			const src = pipeline?.get_by_name('src');
			if (!pipeline || !capsfilter || !appsink || (!fsrc && !src)) {
				return false;
			}
			if (fsrc) {
				fsrc.set_property('location', filePath);
			} else if (src) {
				src.set_property('uri', uri);
				clampElementMemory(src);
			}
			capsfilter.set_property('caps', Gst.Caps.from_string(capsStr));
		} else {
			pipeline = Gst.ElementFactory.make('playbin', 'glivewall-playbin');
			appsink = Gst.ElementFactory.make('appsink', 'glivewall-appsink');
			if (!pipeline || !appsink) {
				return false;
			}
			appsink.set_property('emit-signals', false);
			appsink.set_property('max-buffers', 1);
			appsink.set_property('drop', true);
			appsink.set_property('sync', true);
			setPropIfSupported(appsink, 'enable-last-sample', false);
			setPropIfSupported(appsink, 'qos', true);

			const sinkBin = new Gst.Bin({name: 'glivewall-sink-bin'});
			const chain = [Gst.ElementFactory.make('videoconvert', 'glivewall-convert')];
			if (needsScale) {
				chain.push(Gst.ElementFactory.make('videoscale', 'glivewall-scale'));
			}
			if (needsRateLimit) {
				chain.push(Gst.ElementFactory.make('videorate', 'glivewall-rate'));
			}
			const capsfilter = Gst.ElementFactory.make('capsfilter', 'glivewall-caps');
			chain.push(capsfilter, appsink);

			if (chain.every(Boolean)) {
				chain.forEach(elem => {
					clampElementMemory(elem);
					sinkBin.add(elem);
				});
				setPropIfSupported(chain.find(e => e.get_name() === 'glivewall-scale'), 'add-borders', false);
				const rateElem = chain.find(e => e.get_name() === 'glivewall-rate');
				setPropIfSupported(rateElem, 'drop-only', true);
				setPropIfSupported(rateElem, 'skip-to-first', true);
				setPropIfSupported(rateElem, 'max-rate', MAX_FRAME_RATE);
				capsfilter.set_property('caps', Gst.Caps.from_string(capsStr));

				let linked = true;
				for (let i = 0; i < chain.length - 1; i++) {
					if (!chain[i].link(chain[i + 1])) {
						linked = false;
						break;
					}
				}
				if (linked) {
					sinkBin.add_pad(Gst.GhostPad.new('sink', chain[0].get_static_pad('sink')));
					pipeline.set_property('video-sink', sinkBin);
				} else {
					appsink.set_caps(Gst.Caps.from_string('video/x-raw,format=BGRx'));
					pipeline.set_property('video-sink', appsink);
				}
			} else {
				appsink.set_caps(Gst.Caps.from_string('video/x-raw,format=BGRx'));
				pipeline.set_property('video-sink', appsink);
			}

			clampElementMemory(pipeline);
			setPropIfSupported(pipeline, 'flags', PLAYBIN_AUDIO_VIDEO_FLAGS);
			pipeline.set_property('uri', uri);
			pipeline.set_property('mute', false);
			pipeline.set_property('volume', this._volume / 100.0);
		}

		const bus = pipeline.get_bus();
		this._busWatchId = bus.add_watch(GLib.PRIORITY_DEFAULT, (_bus, msg) => {
			if (this._destroyed || this._pipeline !== pipeline) {
				return false;
			}
			this._handleBusMessage(msg);
			return true;
		});

		this._pipeline = pipeline;
		this._audioEnabled = enableAudio;
		this._appsink = appsink;
		return true;
	}

	_destroyPipeline() {
		if (this._busWatchId) {
			GLib.Source.remove(this._busWatchId);
			this._busWatchId = 0;
		}
		if (this._pipeline && Gst) {
			try {
				this._pipeline.set_state(Gst.State.NULL);
				this._pipeline.get_state(0);
			} catch {
				// Ignore teardown error
			}
		}
		this._pipeline = null;
		this._audioEnabled = false;
		this._usingDirectPipeline = false;
		this._appsink = null;
		this._cachedCaps = null;
		this._elementsClamped = false;
	}

	_scheduleIdleGc() {
		if (this._idleGcId || !systemGcFn) {
			return;
		}
		this._idleGcId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
			this._idleGcId = 0;
			if (!this._destroyed) {
				triggerGc();
			}
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._idleGcId, '[gLiveWall] reclaim video buffers');
	}

	_handleBusMessage(msg) {
		switch (msg.type) {
		case Gst.MessageType.ASYNC_DONE:
			if (!this._elementsClamped && this._pipeline) {
				this._elementsClamped = true;
				clampBinElementsOnMainThread(this._pipeline);
			}
			break;
		case Gst.MessageType.EOS:
			this._handleEos();
			break;
		case Gst.MessageType.ERROR: {
			const [err] = msg.parse_error();
			const message = err?.message ?? 'Unknown playback error';
			if (this._usingDirectPipeline && !this._readyEmitted && !this._hasFallbackRetried && this._currentPath) {
				this._hasFallbackRetried = true;
				this._destroyPipeline();
				if (this._buildPipeline({filePath: this._currentPath, probe: this._lastProbe, enableAudio: this._volume > 0})) {
					this._pipeline.set_state(this._paused ? Gst.State.PAUSED : Gst.State.PLAYING);
					break;
				}
			}
			warn('video-gst-error', `Video playback failed for ${this._currentPath}: ${message}`);
			this._stopFrameLoop();
			this._stopWatchdog();
			this._pipeline?.set_state(Gst.State.NULL);
			this._onError?.(message);
			break;
		}
		default:
			break;
		}
	}

	_handleEos() {
		if (this._destroyed) {
			return;
		}
		if (this._actionOnEnd === 'pause') {
			this._reachedPauseEnd = true;
			this._stopFrameLoop();
			this._stopWatchdog();
			this._pipeline?.set_state(Gst.State.PAUSED);
			this._scheduleIdleGc();
			return;
		}
		if (this._actionOnEnd === 'next-file') {
			this._onEnded?.();
			return;
		}
		this.replayFromStart();
	}

	replayFromStart() {
		if (this._destroyed || !this._pipeline || !Gst) {
			return;
		}
		this._reachedPauseEnd = false;
		const seekOk = this._pipeline.seek_simple(
			Gst.Format.TIME,
			Gst.SeekFlags.FLUSH | Gst.SeekFlags.KEY_UNIT,
			0
		);
		if (!seekOk) {
			this._pipeline.set_state(Gst.State.READY);
			this._pipeline.set_state(this._paused ? Gst.State.PAUSED : Gst.State.PLAYING);
		}
	}

	_startFrameLoop() {
		if (this._destroyed || this._frameTimerId) {
			return;
		}
		// Poll appsink on the target frame cadence instead of a 60Hz stage Timeline
		// so Clutter's stage clock sleeps cleanly between video frames.
		const intervalMs = Math.max(16, Math.round(1000 / MAX_FRAME_RATE));
		this._frameTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, intervalMs, () => {
			if (this._destroyed || !this._frameTimerId) {
				this._frameTimerId = 0;
				return GLib.SOURCE_REMOVE;
			}
			if (!this._paused && !this._transitionPaused) {
				this._pullPendingFrame();
			}
			return GLib.SOURCE_CONTINUE;
		});
		GLib.Source.set_name_by_id(this._frameTimerId, '[gLiveWall] video frame tick');
	}

	_stopFrameLoop() {
		if (this._frameTimerId) {
			GLib.Source.remove(this._frameTimerId);
			this._frameTimerId = 0;
		}
	}

	_startWatchdog() {
		if (this._destroyed || this._watchdogId) {
			return;
		}
		this._watchdogId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, STALL_WATCHDOG_INTERVAL_S, () => {
			if (this._destroyed) {
				this._watchdogId = 0;
				return GLib.SOURCE_REMOVE;
			}
			if (this._paused || this._reachedPauseEnd) {
				return GLib.SOURCE_CONTINUE;
			}
			const nowMs = GLib.get_monotonic_time() / 1000;
			if (!this._readyEmitted) {
				if (nowMs - this._loadStartedAtMs > INITIAL_FRAME_TIMEOUT_MS && !this._stalledNotified) {
					this._stalledNotified = true;
					this._onStalled?.('Timed out waiting for initial video frame');
				}
			} else if (!this._transitionPaused && this._lastFrameAtMs > 0 &&
					nowMs - this._lastFrameAtMs > MIDPLAY_STALL_TIMEOUT_MS && !this._stalledNotified) {
				this._stalledNotified = true;
				this._onStalled?.('Video stream stalled');
			}
			return GLib.SOURCE_CONTINUE;
		});
		GLib.Source.set_name_by_id(this._watchdogId, '[gLiveWall] video stall watchdog');
	}

	_stopWatchdog() {
		if (this._watchdogId) {
			GLib.Source.remove(this._watchdogId);
			this._watchdogId = 0;
		}
	}

	_uploadFrame(coglContext, data, width, height, stride) {
		const sizeChanged = width !== this._width || height !== this._height;

		if (supportsTextureContent) {
			if (!this._texture || !this._content || sizeChanged) {
				this._width = width;
				this._height = height;
				const texture = Cogl.Texture2D.new_with_size(coglContext, width, height);
				texture.set_components(Cogl.TextureComponents.RGB);
				texture.allocate();
				this._texture = texture;
				this._content = Clutter.TextureContent.new_from_texture(texture, null);
			}
			this._texture.set_region(
				0, 0,
				0, 0,
				width, height,
				width, height,
				Cogl.PixelFormat.BGRX_8888,
				stride,
				data
			);
			this._content.invalidate();
			return sizeChanged;
		}

		// GNOME 45 fallback via St.ImageContent
		if (!this._content || sizeChanged) {
			this._width = width;
			this._height = height;
			this._content = new St.ImageContent({
				preferred_width: width,
				preferred_height: height,
			});
		}
		this._content.set_data(
			coglContext,
			data,
			Cogl.PixelFormat.BGRX_8888,
			width,
			height,
			stride
		);
		return sizeChanged;
	}

	_resolveFrameDimensions(caps) {
		if (caps === this._cachedCaps && this._cachedWidth > 0 && this._cachedHeight > 0) {
			return {width: this._cachedWidth, height: this._cachedHeight};
		}
		let info;
		try {
			info = GstVideo.VideoInfo.new_from_caps(caps);
		} catch {
			return null;
		}
		if (info.width <= 0 || info.height <= 0) {
			return null;
		}
		this._cachedCaps = caps;
		this._cachedWidth = info.width;
		this._cachedHeight = info.height;
		return {width: info.width, height: info.height};
	}

	_pullPendingFrame() {
		if (!this._appsink || !Gst || !GstVideo) {
			return;
		}
		const nowMs = GLib.get_monotonic_time() / 1000;
		if (this._readyEmitted && nowMs - this._lastUploadAtMs < MIN_UPLOAD_INTERVAL_MS) {
			return;
		}

		const sample = this._appsink.try_pull_sample(0);
		if (!sample) {
			return;
		}

		try {
			const caps = sample.get_caps();
			if (!caps) {
				return;
			}
			const dims = this._resolveFrameDimensions(caps);
			if (!dims) {
				return;
			}
			const buffer = sample.get_buffer();
			if (!buffer) {
				return;
			}
			const coglContext = getCoglContext();
			if (!coglContext) {
				return;
			}

			const [mapped, mapInfo] = buffer.map(Gst.MapFlags.READ);
			if (!mapped) {
				return;
			}

			try {
				const data = mapInfo.data;
				const stride = Math.max(dims.width * 4, Math.floor(data.length / dims.height));
				const sizeChanged = this._uploadFrame(coglContext, data, dims.width, dims.height, stride);

				this._lastFrameAtMs = nowMs;
				this._lastUploadAtMs = nowMs;
				this._stalledNotified = false;

				if (!this._readyEmitted) {
					this._readyEmitted = true;
					this._onReady?.(this._content, dims.width, dims.height);
				} else if (sizeChanged) {
					this._onSizeChanged?.(this._content, dims.width, dims.height);
				} else {
					this._onFrameUploaded?.();
				}
			} catch (err) {
				warn('video-frame-upload', `Failed to upload video frame: ${err.message}`);
			} finally {
				buffer.unmap(mapInfo);
			}
		} finally {
			try {
				if (this._emptyBuffer && sample.is_writable?.()) {
					sample.set_buffer(this._emptyBuffer);
				}
			} catch {
				// Best-effort release
			}
		}

		this._framesSinceGc++;
		if (this._framesSinceGc >= GC_FRAME_INTERVAL) {
			this._framesSinceGc = 0;
			triggerGc();
		}
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;
		this._loadGeneration++;

		if (this._idleGcId) {
			GLib.Source.remove(this._idleGcId);
			this._idleGcId = 0;
		}

		this._stopFrameLoop();
		this._stopWatchdog();
		this._destroyPipeline();

		this._emptyBuffer = null;
		this._texture = null;
		this._content = null;
		this._lastProbe = null;
		this._onReady = null;
		this._onSizeChanged = null;
		this._onFrameUploaded = null;
		this._onEnded = null;
		this._onError = null;
		this._onStalled = null;
		triggerGc();
	}
}
