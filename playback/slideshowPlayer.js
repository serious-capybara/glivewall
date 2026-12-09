import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {warn} from '../logger.js';
import {loadImageContentAsync} from './wallpaperSurface.js';

export class SlideshowPlayer {
	constructor({
		onShowImage = null,
		onAdvance = null,
		onError = null,
	} = {}) {
		this._onShowImage = onShowImage;
		this._onAdvance = onAdvance;
		this._onError = onError;

		this._destroyed = false;
		this._playlist = null;
		this._durationSec = 30;
		this._paused = false;

		this._timerId = 0;
		this._cancellable = null;
		this._preloaded = null;
		this._preloadInFlight = false;
		this._generation = 0;
	}

	start(playlist, {durationSec = 30, paused = false} = {}) {
		if (this._destroyed) {
			return;
		}
		this.stop();

		this._playlist = playlist;
		this._durationSec = Math.max(3, Math.min(3600, Math.round(durationSec)));
		this._paused = Boolean(paused);
		this._generation++;

		const current = this._playlist?.current();
		if (!current) {
			this._onError?.('No images available for slideshow');
			return;
		}

		this._showItemAsync(current, this._generation, {animate: false});
	}

	setDuration(durationSec) {
		const next = Math.max(3, Math.min(3600, Math.round(durationSec)));
		if (next === this._durationSec) {
			return;
		}
		this._durationSec = next;
		if (!this._paused && this._playlist?.hasMultiple) {
			this._restartTimer();
		}
	}

	pause() {
		if (this._destroyed || this._paused) {
			return;
		}
		this._paused = true;
		this._stopTimer();
	}

	resume() {
		if (this._destroyed || !this._paused) {
			return;
		}
		this._paused = false;
		if (this._playlist?.hasMultiple) {
			this._restartTimer();
		}
	}

	stop() {
		this._stopTimer();
		this._cancellable?.cancel();
		this._cancellable = null;
		this._preloaded = null;
		this._preloadInFlight = false;
	}

	async _showItemAsync(filePath, generation, {animate = true} = {}) {
		if (this._destroyed || generation !== this._generation) {
			return;
		}

		this._cancellable?.cancel();
		const cancellable = new Gio.Cancellable();
		this._cancellable = cancellable;

		let loaded = null;
		if (this._preloaded && this._preloaded.path === filePath) {
			loaded = this._preloaded.result;
			this._preloaded = null;
		} else {
			this._preloaded = null;
			try {
				loaded = await loadImageContentAsync(filePath, cancellable);
			} catch (err) {
				if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
					return;
				}
				warn('slideshow-load', `Failed to load image ${filePath}: ${err.message}`);
			}
		}

		if (this._destroyed || generation !== this._generation || cancellable.is_cancelled()) {
			return;
		}

		if (!loaded) {
			this._handleLoadFailure(generation);
			return;
		}

		this._onShowImage?.(loaded.content, loaded.width, loaded.height, filePath, animate);

		if (this._playlist?.hasMultiple) {
			this._preloadNextAsync(generation);
			if (!this._paused) {
				this._restartTimer();
			}
		}
	}

	_handleLoadFailure(generation) {
		if (!this._playlist || !this._playlist.hasMultiple) {
			this._onError?.('Image failed to load');
			return;
		}
		// Try the next slide once after a short delay rather than spinning synchronously
		this._stopTimer();
		this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
			this._timerId = 0;
			if (!this._destroyed && generation === this._generation && !this._paused) {
				this._advance();
			}
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._timerId, '[gLiveWall] slideshow retry timer');
	}

	async _preloadNextAsync(generation) {
		if (this._destroyed || this._preloadInFlight || !this._playlist?.hasMultiple) {
			return;
		}
		const nextPath = this._playlist.peekNext();
		if (!nextPath || this._preloaded?.path === nextPath) {
			return;
		}

		this._preloadInFlight = true;
		const cancellable = this._cancellable;
		try {
			const result = await loadImageContentAsync(nextPath, cancellable);
			if (!this._destroyed && generation === this._generation && !cancellable?.is_cancelled() && result) {
				this._preloaded = {path: nextPath, result};
			}
		} catch {
			// Preload failures are handled lazily when the slide becomes active
		} finally {
			this._preloadInFlight = false;
		}
	}

	_restartTimer() {
		this._stopTimer();
		if (this._destroyed || this._paused || !this._playlist?.hasMultiple) {
			return;
		}
		const generation = this._generation;
		this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._durationSec, () => {
			this._timerId = 0;
			if (!this._destroyed && generation === this._generation && !this._paused) {
				this._advance();
			}
			return GLib.SOURCE_REMOVE;
		});
		GLib.Source.set_name_by_id(this._timerId, '[gLiveWall] slideshow timer');
	}

	_stopTimer() {
		if (this._timerId) {
			GLib.Source.remove(this._timerId);
			this._timerId = 0;
		}
	}

	_advance() {
		if (!this._playlist) {
			return;
		}
		const nextPath = this._playlist.next();
		if (!nextPath) {
			return;
		}
		this._onAdvance?.(nextPath);
		this._showItemAsync(nextPath, this._generation, {animate: true});
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;
		this._generation++;
		this.stop();
		this._playlist = null;
		this._onShowImage = null;
		this._onAdvance = null;
		this._onError = null;
	}
}
