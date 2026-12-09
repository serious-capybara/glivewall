import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {inspectSourceAsync} from '../core/mediaDetector.js';
import {Playlist} from '../core/playlist.js';
import {
	ensureVideoScreenshotAsync,
	hasCachedScreenshotSync,
	precacheVideoListAsync,
} from '../core/screenshotCache.js';
import {ensureOptimizedVideoAsync, findCachedOptimizedVideoAsync, probeVideoAsync} from '../core/videoOptimizer.js';
import {warn} from '../logger.js';
import {SlideshowPlayer} from './slideshowPlayer.js';
import {VideoPlayer} from './videoPlayer.js';
import {loadImageContentAsync} from './wallpaperSurface.js';

export class PlaybackSession {
	static MAX_RECOVERY_RETRIES = 2;
	static RECOVERY_RETRY_DELAY_MS = 4000;

	constructor({
		settings,
		prefix,
		getSurfaces,
		isExternallyPaused = () => false,
		isOnBattery = () => false,
		onSourceAvailabilityChanged = null,
		onFrameUpdated = null,
		allowNotifications = true,
	}) {
		this._settings = settings;
		this._prefix = prefix;
		this._getSurfaces = getSurfaces;
		this._isExternallyPaused = isExternallyPaused;
		this._isOnBattery = isOnBattery;
		this._onSourceAvailabilityChanged = onSourceAvailabilityChanged;
		this._onFrameUpdated = onFrameUpdated;
		this._allowNotifications = allowNotifications;

		this._destroyed = false;
		this._active = false;
		this._generation = 0;

		this._sourceCancellable = null;
		this._posterCancellable = null;
		this._optimizeCancellable = null;
		this._startupDelayId = 0;
		this._recoveryRetryId = 0;
		this._recoveryRetryCount = 0;
		this._videoLoadFailed = false;

		this._sourceInfo = null;
		this._playlist = null;
		this._videoPlayer = null;
		this._slideshowPlayer = null;
		this._transitionPaused = false;
		this._activeVideoRawPath = null;
		this._activeVideoPlayPath = null;

		this._posterCache = {path: null, content: null, width: 0, height: 0};
		this._activeContent = {content: null, width: 0, height: 0, isVideo: false};
		this._inFallback = false;

		this._connectSettings();
	}

	_key(suffix) {
		return `${this._prefix}-${suffix}`;
	}

	_connectSettings() {
		this._settings.connectObject(
			`changed::${this._key('source-path')}`, () => {
				if (this._active) {
					this.reload();
				}
			},
			`changed::${this._key('playlist-order')}`, () => {
				if (this._playlist) {
					this._playlist.setOrder(this._settings.get_string(this._key('playlist-order')));
				}
			},
			`changed::${this._key('playlist-start')}`, () => {
				if (this._active) {
					this.reload();
				}
			},
			`changed::${this._key('scaling-mode')}`, () => {
				const mode = this._settings.get_string(this._key('scaling-mode'));
				for (const surface of this._getSurfaces()) {
					surface.setScalingMode(mode);
				}
				this._onFrameUpdated?.();
			},
			`changed::${this._key('image-duration')}`, () => {
				this._slideshowPlayer?.setDuration(this._settings.get_int(this._key('image-duration')));
			},
			`changed::${this._key('video-volume')}`, () => {
				this._videoPlayer?.setVolume(this._settings.get_int(this._key('video-volume')));
			},
			`changed::${this._key('action-on-end')}`, () => {
				this._videoPlayer?.setActionOnEnd(this._settings.get_string(this._key('action-on-end')));
			},
			`changed::${this._key('action-on-blank')}`, () => {
				const action = this._settings.get_string(this._key('action-on-blank'));
				for (const surface of this._getSurfaces()) {
					surface.setActionOnBlank(action);
				}
				this._onFrameUpdated?.();
			},
			`changed::${this._key('stop-on-battery')}`, () => {
				this.syncPlaybackState();
			},
			this
		);
	}

	get hasValidSource() {
		return Boolean(this._sourceInfo && this._sourceInfo.items.length > 0);
	}

	setTransitionPaused(paused) {
		this._transitionPaused = Boolean(paused);
		this._videoPlayer?.setTransitionPaused(this._transitionPaused);
	}

	start() {
		if (this._destroyed) {
			return;
		}
		this._active = true;
		this.reload();
	}

	stop() {
		this._active = false;
		this._generation++;
		this._teardownPlayback();
		for (const surface of this._getSurfaces()) {
			surface.clearMedia();
		}
		this._onFrameUpdated?.();
	}

	reload() {
		if (this._destroyed || !this._active) {
			return;
		}
		this._generation++;
		const gen = this._generation;
		this._teardownPlayback();
		this._loadSourceAsync(gen);
	}

	applyToSurface(surface) {
		if (!surface || this._destroyed) {
			return;
		}
		surface.setScalingMode(this._settings.get_string(this._key('scaling-mode')));
		surface.setActionOnBlank(this._settings.get_string(this._key('action-on-blank')));

		if (this._posterCache.content) {
			surface.setPosterContent(this._posterCache.content, this._posterCache.width, this._posterCache.height);
		}

		if (this._inFallback) {
			surface.showBlankFallback();
		} else if (this._activeContent.content) {
			surface.showLiveContent(
				this._activeContent.content,
				this._activeContent.width,
				this._activeContent.height,
				{animate: false}
			);
		}
	}

	syncPlaybackState() {
		if (this._destroyed || !this._active) {
			return;
		}

		const batteryStopped = this._isStoppedForBattery();
		const externalPaused = this._isExternallyPaused();
		const shouldPause = batteryStopped || externalPaused;

		if (batteryStopped) {
			this._inFallback = true;
			this._videoPlayer?.pause();
			this._slideshowPlayer?.pause();
			this._ensureFallbackPosterLoaded();
			for (const surface of this._getSurfaces()) {
				surface.showBlankFallback();
			}
			this._onFrameUpdated?.();
			return;
		}

		if (this._inFallback && !externalPaused && this._sourceInfo?.mediaType === 'video') {
			this._inFallback = false;
			if (this._activeContent.content && this._activeContent.isVideo && !this._videoLoadFailed) {
				for (const surface of this._getSurfaces()) {
					surface.showLiveContent(
						this._activeContent.content,
						this._activeContent.width,
						this._activeContent.height,
						{animate: true}
					);
				}
				this._onFrameUpdated?.();
			}
		}

		if (shouldPause) {
			this._cancelRecoveryRetry();
			this._videoPlayer?.pause();
			this._slideshowPlayer?.pause();
		} else if (this._sourceInfo?.mediaType === 'video' &&
				(this._videoLoadFailed || !this._videoPlayer) && !this._startupDelayId) {
			this._videoLoadFailed = false;
			this._recoveryRetryCount = 0;
			const item = this._playlist?.current();
			if (item) {
				this._startVideoItemAsync(item, this._generation);
			}
		} else {
			this._videoPlayer?.resume();
			this._slideshowPlayer?.resume();
		}
	}

	_isStoppedForBattery() {
		return this._settings.get_boolean(this._key('stop-on-battery')) && this._isOnBattery();
	}

	_shouldPausePlayback() {
		return this._isStoppedForBattery() || this._isExternallyPaused();
	}

	_cancelRecoveryRetry() {
		if (this._recoveryRetryId) {
			GLib.Source.remove(this._recoveryRetryId);
			this._recoveryRetryId = 0;
		}
	}

	_teardownPlayback() {
		if (this._startupDelayId) {
			GLib.Source.remove(this._startupDelayId);
			this._startupDelayId = 0;
		}
		this._cancelRecoveryRetry();
		if (this._posterReleaseId) {
			GLib.Source.remove(this._posterReleaseId);
			this._posterReleaseId = 0;
		}
		this._sourceCancellable?.cancel();
		this._sourceCancellable = null;
		this._posterCancellable?.cancel();
		this._posterCancellable = null;
		this._optimizeCancellable?.cancel();
		this._optimizeCancellable = null;

		this._videoPlayer?.destroy();
		this._videoPlayer = null;
		this._slideshowPlayer?.destroy();
		this._slideshowPlayer = null;

		this._activeVideoRawPath = null;
		this._activeVideoPlayPath = null;
		this._activeContent = {content: null, width: 0, height: 0, isVideo: false};
		this._posterCache = {path: null, content: null, width: 0, height: 0};
		this._inFallback = false;
		this._videoLoadFailed = false;
		this._recoveryRetryCount = 0;
	}

	async _loadSourceAsync(gen) {
		const rawPath = this._settings.get_string(this._key('source-path'));
		const cancellable = new Gio.Cancellable();
		this._sourceCancellable = cancellable;

		let info;
		try {
			info = await inspectSourceAsync(rawPath, cancellable);
		} catch (err) {
			if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
				return;
			}
			warn(`${this._prefix}-source`, `Unable to inspect source "${rawPath}": ${err.message}`);
			return;
		}

		if (this._destroyed || !this._active || gen !== this._generation || cancellable.is_cancelled()) {
			return;
		}

		this._sourceInfo = info;
		if (!info.items.length || info.mediaType === 'none') {
			this._onSourceAvailabilityChanged?.(false);
			for (const surface of this._getSurfaces()) {
				surface.clearMedia();
			}
			this._onFrameUpdated?.();
			return;
		}
		this._onSourceAvailabilityChanged?.(true);

		this._playlist = new Playlist({
			items: info.items,
			order: this._settings.get_string(this._key('playlist-order')),
			startWith: this._settings.get_string(this._key('playlist-start')),
			lastPlayed: this._settings.get_string(this._key('last-played')),
		});

		const initialItem = this._playlist.current();
		if (!initialItem) {
			return;
		}
		this._saveLastPlayed(initialItem);

		if (info.mediaType === 'video') {
			await this._startVideoPipelineWithPosterAsync(initialItem, info.items, gen);
		} else {
			this._startSlideshow(gen);
		}
	}

	_saveLastPlayed(filePath) {
		if (!filePath || this._destroyed) {
			return;
		}
		const key = this._key('last-played');
		if (this._settings.get_string(key) !== filePath) {
			this._settings.set_string(key, filePath);
		}
	}

	async _startVideoPipelineWithPosterAsync(videoPath, allVideos, gen) {
		const posterCancellable = new Gio.Cancellable();
		this._posterCancellable = posterCancellable;

		// 1. Display cached screenshot immediately if available
		const cachedPosterPath = hasCachedScreenshotSync(videoPath);
		if (cachedPosterPath) {
			await this._applyPosterFromFileAsync(cachedPosterPath, gen, posterCancellable);
		}

		if (this._destroyed || !this._active || gen !== this._generation) {
			return;
		}

		// 2. Ensure poster cache is generated/refreshed in background
		if (this._settings.get_boolean('precache-screenshots')) {
			this._precacheVideosInBackground(videoPath, allVideos, gen, posterCancellable);
		}

		// 3. If paused by battery right now, display fallback and defer GStreamer startup
		if (this._isStoppedForBattery()) {
			this._inFallback = true;
			for (const surface of this._getSurfaces()) {
				surface.showBlankFallback();
			}
			this._onFrameUpdated?.();
			return;
		}

		// 4. Defer heavy GStreamer pipeline start so GNOME Shell & gWidgets start without contention
		const startupDelayMs = Math.max(0, Math.min(5000, this._settings.get_int('startup-delay-ms')));
		if (startupDelayMs > 0) {
			this._startupDelayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, startupDelayMs, () => {
				this._startupDelayId = 0;
				if (!this._destroyed && this._active && gen === this._generation && !this._shouldPausePlayback()) {
					this._startVideoItemAsync(videoPath, gen);
				}
				return GLib.SOURCE_REMOVE;
			});
			GLib.Source.set_name_by_id(this._startupDelayId, `[gLiveWall] ${this._prefix} startup delay`);
		} else if (!this._shouldPausePlayback()) {
			this._startVideoItemAsync(videoPath, gen);
		}
	}

	async _applyPosterFromFileAsync(posterPath, gen, cancellable) {
		try {
			const loaded = await loadImageContentAsync(posterPath, cancellable, 1280);
			if (!loaded || this._destroyed || !this._active || gen !== this._generation || cancellable.is_cancelled()) {
				return;
			}
			this._posterCache = {
				path: posterPath,
				content: loaded.content,
				width: loaded.width,
				height: loaded.height,
			};
			for (const surface of this._getSurfaces()) {
				surface.setPosterContent(loaded.content, loaded.width, loaded.height);
			}
			this._onFrameUpdated?.();
		} catch (err) {
			if (!(err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))) {
				warn(`${this._prefix}-poster`, `Failed to load cached poster: ${err.message}`);
			}
		}
	}

	async _precacheVideosInBackground(primaryVideo, allVideos, gen, cancellable) {
		try {
			const posterPath = await ensureVideoScreenshotAsync(primaryVideo, cancellable, false);
			if (posterPath && !this._destroyed && this._active && gen === this._generation && !cancellable.is_cancelled()) {
				if (this._posterCache.path !== posterPath) {
					await this._applyPosterFromFileAsync(posterPath, gen, cancellable);
				}
			}
			if (allVideos.length > 1 && !cancellable.is_cancelled()) {
				const remaining = allVideos.filter(v => v !== primaryVideo);
				await precacheVideoListAsync(remaining, cancellable, 5);
			}
		} catch {
			// Background pre-cache errors should never disrupt playback
		}
	}

	async _startVideoItemAsync(videoPath, gen) {
		if (this._destroyed || !this._active || gen !== this._generation) {
			return;
		}

		this._activeVideoRawPath = videoPath;
		this._optimizeCancellable?.cancel();
		const optCancellable = new Gio.Cancellable();
		this._optimizeCancellable = optCancellable;

		// Fast path: if an optimized <=1080p@30fps proxy is already cached on disk,
		// start straight on it without decoding or scaling the raw 4K source first.
		const preCachedOptimized = await findCachedOptimizedVideoAsync(videoPath, optCancellable);
		if (this._destroyed || !this._active || gen !== this._generation || optCancellable.is_cancelled()) {
			return;
		}
		if (preCachedOptimized) {
			this._launchVideoPlayer(preCachedOptimized, {width: 1920, height: 1080, fps: 30, codec: 'h264'}, gen);
			return;
		}

		let probe = null;
		try {
			probe = await probeVideoAsync(videoPath, optCancellable);
		} catch {
			// Best-effort probe
		}

		if (this._destroyed || !this._active || gen !== this._generation || optCancellable.is_cancelled()) {
			return;
		}

		// Start playback immediately (already capped to <=1080p @ 30fps via GStreamer videorate+videoscale),
		// or directly from optimized proxy if already cached!
		this._launchVideoPlayer(videoPath, probe, gen);

		try {
			const result = await ensureOptimizedVideoAsync(videoPath, optCancellable);
			if (this._destroyed || !this._active || gen !== this._generation || optCancellable.is_cancelled()) {
				return;
			}
			if (result?.optimized && result.path && result.path !== this._activeVideoPlayPath &&
					this._activeVideoRawPath === videoPath) {
				const cappedProbe = {
					width: Math.min(result.probe?.width ?? 1920, 1920),
					height: Math.min(result.probe?.height ?? 1080, 1080),
					fps: Math.min(result.probe?.fps ?? 30, 30),
					codec: 'h264',
				};
				this._launchVideoPlayer(result.path, cappedProbe, gen);
			}
		} catch {
			// Background optimization failure leaves direct stream playing cleanly
		}
	}

	_launchVideoPlayer(playPath, probe, gen) {
		if (this._destroyed || !this._active || gen !== this._generation || !playPath) {
			return;
		}
		this._activeVideoPlayPath = playPath;

		if (!this._videoPlayer) {
			this._videoPlayer = new VideoPlayer({
				onReady: (content, width, height) => {
					if (this._destroyed || !this._active || gen !== this._generation) {
						return;
					}
					this._inFallback = false;
					this._videoLoadFailed = false;
					this._recoveryRetryCount = 0;
					this._cancelRecoveryRetry();
					this._activeContent = {content, width, height, isVideo: true};
					for (const surface of this._getSurfaces()) {
						surface.showLiveContent(content, width, height, {animate: true});
					}
					this._schedulePosterRelease(gen);
					this._onFrameUpdated?.();
				},
				onSizeChanged: (content, width, height) => {
					if (this._destroyed || !this._active || gen !== this._generation) {
						return;
					}
					this._activeContent = {content, width, height, isVideo: true};
					for (const surface of this._getSurfaces()) {
						surface.showLiveContent(content, width, height, {animate: false});
					}
					this._onFrameUpdated?.();
				},
				onFrameUploaded: () => {
					if (!this._destroyed && this._active && gen === this._generation) {
						this._onFrameUpdated?.();
					}
				},
				onEnded: () => this._advanceVideoPlaylist(gen),
				onError: () => this._handleVideoBlankOrError(gen),
				onStalled: () => this._handleVideoBlankOrError(gen),
			});
			this._videoPlayer.setTransitionPaused(this._transitionPaused);
		}

		this._videoPlayer.load(playPath, {
			volume: this._settings.get_int(this._key('video-volume')),
			actionOnEnd: this._settings.get_string(this._key('action-on-end')),
			paused: this._shouldPausePlayback(),
			probe,
		});
	}

	_advanceVideoPlaylist(gen) {
		if (this._destroyed || !this._active || gen !== this._generation || !this._playlist) {
			return;
		}
		if (!this._playlist.hasMultiple) {
			this._videoPlayer?.replayFromStart();
			return;
		}

		const nextVideo = this._playlist.next();
		if (!nextVideo) {
			return;
		}
		this._saveLastPlayed(nextVideo);

		if (this._settings.get_boolean('precache-screenshots')) {
			const cached = hasCachedScreenshotSync(nextVideo);
			if (cached) {
				this._applyPosterFromFileAsync(cached, gen, this._posterCancellable);
			} else if (this._posterCancellable) {
				ensureVideoScreenshotAsync(nextVideo, this._posterCancellable, false).catch(() => {});
			}
		}

		this._startVideoItemAsync(nextVideo, gen);
	}

	_schedulePosterRelease(gen) {
		if (this._posterReleaseId) {
			GLib.Source.remove(this._posterReleaseId);
			this._posterReleaseId = 0;
		}
		// Release the decoded startup poster image once the video fade-in finishes;
		// fallback still reloads lazily from disk cache if needed.
		this._posterReleaseId = GLib.timeout_add(GLib.PRIORITY_LOW, 350, () => {
			this._posterReleaseId = 0;
			if (!this._destroyed && this._active && gen === this._generation && !this._inFallback) {
				this._posterCache = {path: null, content: null, width: 0, height: 0};
				for (const surface of this._getSurfaces()) {
					surface.clearPoster();
				}
			}
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._posterReleaseId, `[gLiveWall] release ${this._prefix} poster cache`);
	}

	_ensureFallbackPosterLoaded() {
		if (this._posterCache.content || !this._activeVideoRawPath || !this._posterCancellable) {
			return;
		}
		if (this._settings.get_string(this._key('action-on-blank')) !== 'cached-screenshot') {
			return;
		}
		const cached = hasCachedScreenshotSync(this._activeVideoRawPath);
		if (cached) {
			this._applyPosterFromFileAsync(cached, this._generation, this._posterCancellable);
		}
	}

	_handleVideoBlankOrError(gen) {
		if (this._destroyed || !this._active || gen !== this._generation) {
			return;
		}
		this._inFallback = true;
		this._videoLoadFailed = true;
		this._videoPlayer?.stop();
		this._ensureFallbackPosterLoaded();
		for (const surface of this._getSurfaces()) {
			surface.showBlankFallback();
		}
		this._onFrameUpdated?.();

		if (!this._shouldPausePlayback() &&
				!this._recoveryRetryId &&
				this._recoveryRetryCount < PlaybackSession.MAX_RECOVERY_RETRIES) {
			this._recoveryRetryCount++;
			const retryItem = this._playlist?.current();
			if (retryItem) {
				this._recoveryRetryId = GLib.timeout_add(
					GLib.PRIORITY_DEFAULT,
					PlaybackSession.RECOVERY_RETRY_DELAY_MS,
					() => {
						this._recoveryRetryId = 0;
						if (!this._destroyed && this._active && gen === this._generation &&
								!this._shouldPausePlayback() && this._videoLoadFailed) {
							this._videoLoadFailed = false;
							this._startVideoItemAsync(retryItem, gen);
						}
						return GLib.SOURCE_REMOVE;
					}
				);
				GLib.Source.set_name_by_id(this._recoveryRetryId, `[gLiveWall] retry ${this._prefix} video`);
			}
		}
	}

	_startSlideshow(gen) {
		if (this._destroyed || !this._active || gen !== this._generation || !this._playlist) {
			return;
		}

		this._slideshowPlayer = new SlideshowPlayer({
			onShowImage: (content, width, height, _path, animate) => {
				if (this._destroyed || !this._active || gen !== this._generation) {
					return;
				}
				this._inFallback = false;
				this._activeContent = {content, width, height, isVideo: false};
				for (const surface of this._getSurfaces()) {
					if (animate) {
						surface.crossfadeToContent(content, width, height, 450);
					} else {
						surface.showLiveContent(content, width, height, {animate: true});
					}
				}
				this._onFrameUpdated?.();
			},
			onAdvance: nextPath => this._saveLastPlayed(nextPath),
			onError: () => {
				if (this._destroyed || !this._active || gen !== this._generation) {
					return;
				}
				this._inFallback = true;
				for (const surface of this._getSurfaces()) {
					surface.showBlankFallback();
				}
				this._onFrameUpdated?.();
			},
		});

		this._slideshowPlayer.start(this._playlist, {
			durationSec: this._settings.get_int(this._key('image-duration')),
			paused: this._shouldPausePlayback(),
		});
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;
		this._active = false;
		this._generation++;
		this._settings?.disconnectObject(this);
		this._teardownPlayback();
		this._settings = null;
		this._getSurfaces = null;
		this._isExternallyPaused = null;
		this._isOnBattery = null;
		this._onSourceAvailabilityChanged = null;
		this._onFrameUpdated = null;
	}
}
