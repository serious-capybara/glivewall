import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const CACHE_SUBDIR = 'glivewall';
const MAX_CACHE_FILES = 48;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_PRECACHE_PER_FOLDER = 6;

const activeSubprocesses = new Set();
const inFlightExtractions = new Map();

export function getScreenshotCacheDir() {
	return GLib.build_filenamev([GLib.get_user_cache_dir(), CACHE_SUBDIR]);
}

export function getCachedScreenshotPath(videoPath) {
	if (typeof videoPath !== 'string' || !videoPath) {
		return null;
	}
	const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, videoPath, -1);
	return GLib.build_filenamev([getScreenshotCacheDir(), `${hash}.jpg`]);
}

export function hasCachedScreenshotSync(videoPath) {
	const cachePath = getCachedScreenshotPath(videoPath);
	if (!cachePath) {
		return null;
	}
	return GLib.file_test(cachePath, GLib.FileTest.IS_REGULAR) ? cachePath : null;
}

function ensureCacheDir() {
	const dir = getScreenshotCacheDir();
	GLib.mkdir_with_parents(dir, 0o755);
	return dir;
}

function queryInfoAsync(file, attributes, cancellable) {
	return new Promise((resolve, reject) => {
		file.query_info_async(attributes, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (src, res) => {
			try {
				resolve(src.query_info_finish(res));
			} catch (err) {
				reject(err);
			}
		});
	});
}

function moveFileAsync(src, dest, cancellable) {
	return new Promise((resolve, reject) => {
		src.move_async(dest, Gio.FileCopyFlags.OVERWRITE, GLib.PRIORITY_DEFAULT, cancellable, null, (file, res) => {
			try {
				resolve(file.move_finish(res));
			} catch (err) {
				reject(err);
			}
		});
	});
}

function deleteFileAsync(file) {
	return new Promise(resolve => {
		file.delete_async(GLib.PRIORITY_LOW, null, (src, res) => {
			try {
				src.delete_finish(res);
			} catch {
				// Best-effort delete
			}
			resolve();
		});
	});
}

function runSubprocessAsync(argv, cancellable) {
	return new Promise((resolve, reject) => {
		if (cancellable?.is_cancelled()) {
			reject(new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED, 'Cancelled'));
			return;
		}

		let proc;
		try {
			proc = Gio.Subprocess.new(
				argv,
				Gio.SubprocessFlags.STDIN_NONE |
				Gio.SubprocessFlags.STDOUT_SILENCE |
				Gio.SubprocessFlags.STDERR_SILENCE
			);
		} catch (err) {
			reject(err);
			return;
		}

		activeSubprocesses.add(proc);
		let cancelId = 0;
		if (cancellable) {
			cancelId = cancellable.connect(() => {
				try {
					proc.force_exit();
				} catch {
					// Ignore if already exited
				}
			});
		}

		proc.wait_check_async(cancellable, (p, res) => {
			activeSubprocesses.delete(proc);
			if (cancelId && cancellable) {
				cancellable.disconnect(cancelId);
			}
			try {
				resolve(p.wait_check_finish(res));
			} catch (err) {
				reject(err);
			}
		});
	});
}

function isNonEmptyFile(filePath) {
	try {
		const info = Gio.File.new_for_path(filePath).query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
		return info.get_size() > 0;
	} catch {
		return false;
	}
}

async function extractWithFfmpeg(ffmpegBin, videoPath, tmpPath, cancellable) {
	for (const seekSeconds of ['1', '0']) {
		if (cancellable?.is_cancelled()) {
			return false;
		}
		try {
			await runSubprocessAsync([
				ffmpegBin,
				'-nostdin',
				'-hide_banner',
				'-loglevel', 'error',
				'-y',
				'-ss', seekSeconds,
				'-i', videoPath,
				'-frames:v', '1',
				'-vf', "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
				'-q:v', '4',
				'-f', 'image2',
				tmpPath,
			], cancellable);
			if (isNonEmptyFile(tmpPath)) {
				return true;
			}
		} catch (err) {
			if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
				throw err;
			}
		}
	}
	return false;
}

async function extractWithGstLaunch(gstBin, videoPath, tmpPath, cancellable) {
	try {
		await runSubprocessAsync([
			gstBin,
			'-q',
			'filesrc', `location=${videoPath}`,
			'!', 'decodebin',
			'!', 'videoconvert',
			'!', 'jpegenc', 'quality=92', 'snapshot=true',
			'!', 'filesink', `location=${tmpPath}`,
		], cancellable);
		return isNonEmptyFile(tmpPath);
	} catch (err) {
		if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
			throw err;
		}
		return false;
	}
}

async function listCacheEntriesAsync(cancellable) {
	const dirPath = getScreenshotCacheDir();
	const dirFile = Gio.File.new_for_path(dirPath);
	if (!GLib.file_test(dirPath, GLib.FileTest.IS_DIR)) {
		return [];
	}

	const entries = [];
	const enumerator = await new Promise((resolve, reject) => {
		dirFile.enumerate_children_async(
			'standard::name,standard::type,standard::size,time::modified',
			Gio.FileQueryInfoFlags.NONE,
			GLib.PRIORITY_LOW,
			cancellable,
			(src, res) => {
				try {
					resolve(src.enumerate_children_finish(res));
				} catch (err) {
					reject(err);
				}
			}
		);
	});

	try {
		while (true) {
			const batch = await new Promise((resolve, reject) => {
				enumerator.next_files_async(64, GLib.PRIORITY_LOW, cancellable, (src, res) => {
					try {
						resolve(src.next_files_finish(res));
					} catch (err) {
						reject(err);
					}
				});
			});
			if (!batch || batch.length === 0) {
				break;
			}
			for (const info of batch) {
				if (info.get_file_type() !== Gio.FileType.REGULAR) {
					continue;
				}
				const name = info.get_name();
				entries.push({
					file: dirFile.get_child(name),
					name,
					size: info.get_size(),
					mtime: info.get_modification_date_time()?.to_unix() ?? 0,
				});
			}
		}
	} finally {
		await new Promise(resolve => {
			enumerator.close_async(GLib.PRIORITY_LOW, null, (src, res) => {
				try {
					src.close_finish(res);
				} catch {
					// Ignore close error
				}
				resolve();
			});
		});
	}

	return entries;
}

export async function pruneScreenshotCacheAsync(cancellable = null) {
	let entries;
	try {
		entries = await listCacheEntriesAsync(cancellable);
	} catch {
		return;
	}

	// Clean stale .tmp files first
	const active = [];
	for (const entry of entries) {
		if (entry.name.includes('.tmp.')) {
			await deleteFileAsync(entry.file);
		} else {
			active.push(entry);
		}
	}

	active.sort((a, b) => b.mtime - a.mtime);
	let totalBytes = 0;
	for (let i = 0; i < active.length; i++) {
		totalBytes += active[i].size;
		if (i >= MAX_CACHE_FILES || totalBytes > MAX_CACHE_BYTES) {
			await deleteFileAsync(active[i].file);
		}
	}
}

export async function ensureVideoScreenshotAsync(videoPath, cancellable = null, force = false) {
	if (typeof videoPath !== 'string' || !videoPath) {
		return null;
	}

	const cachePath = getCachedScreenshotPath(videoPath);
	if (!cachePath) {
		return null;
	}

	const videoFile = Gio.File.new_for_path(videoPath);
	const cacheFile = Gio.File.new_for_path(cachePath);

	let videoMtime = 0;
	try {
		const videoInfo = await queryInfoAsync(videoFile, 'time::modified', cancellable);
		videoMtime = videoInfo.get_modification_date_time()?.to_unix() ?? 0;
	} catch (err) {
		if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
			throw err;
		}
		return null;
	}

	if (!force) {
		try {
			const cacheInfo = await queryInfoAsync(cacheFile, 'standard::size,time::modified', cancellable);
			const cacheMtime = cacheInfo.get_modification_date_time()?.to_unix() ?? 0;
			if (cacheInfo.get_size() > 0 && cacheMtime >= videoMtime) {
				return cachePath;
			}
		} catch (err) {
			if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
				throw err;
			}
		}
	}

	if (inFlightExtractions.has(cachePath)) {
		return await inFlightExtractions.get(cachePath);
	}

	const job = (async () => {
		ensureCacheDir();
		const tmpPath = `${cachePath}.tmp.${Date.now()}.${Math.floor(Math.random() * 10000)}`;
		const tmpFile = Gio.File.new_for_path(tmpPath);
		try {
			let extracted = false;
			const ffmpegBin = GLib.find_program_in_path('ffmpeg');
			if (ffmpegBin) {
				extracted = await extractWithFfmpeg(ffmpegBin, videoPath, tmpPath, cancellable);
			}
			if (!extracted) {
				const gstBin = GLib.find_program_in_path('gst-launch-1.0');
				if (gstBin) {
					extracted = await extractWithGstLaunch(gstBin, videoPath, tmpPath, cancellable);
				}
			}
			if (!extracted) {
				await deleteFileAsync(tmpFile);
				return hasCachedScreenshotSync(videoPath);
			}

			await moveFileAsync(tmpFile, cacheFile, cancellable);
			await pruneScreenshotCacheAsync(cancellable);
			return cachePath;
		} catch (err) {
			await deleteFileAsync(tmpFile);
			if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
				throw err;
			}
			return hasCachedScreenshotSync(videoPath);
		} finally {
			inFlightExtractions.delete(cachePath);
		}
	})();

	inFlightExtractions.set(cachePath, job);
	return await job;
}

export async function precacheVideoListAsync(videoPaths, cancellable = null, maxCount = MAX_PRECACHE_PER_FOLDER) {
	if (!Array.isArray(videoPaths) || videoPaths.length === 0) {
		return [];
	}

	const results = [];
	const limit = Math.min(videoPaths.length, maxCount);
	for (let i = 0; i < limit; i++) {
		if (cancellable?.is_cancelled()) {
			break;
		}
		try {
			const cached = await ensureVideoScreenshotAsync(videoPaths[i], cancellable, false);
			if (cached) {
				results.push(cached);
			}
		} catch (err) {
			if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
				break;
			}
		}
	}
	return results;
}

export async function getCacheStatsAsync(cancellable = null) {
	const entries = await listCacheEntriesAsync(cancellable);
	let totalBytes = 0;
	let count = 0;
	for (const entry of entries) {
		if (!entry.name.includes('.tmp.')) {
			count++;
			totalBytes += entry.size;
		}
	}
	return {count, totalBytes};
}

export async function clearScreenshotCacheAsync(cancellable = null) {
	const entries = await listCacheEntriesAsync(cancellable);
	let removedCount = 0;
	let freedBytes = 0;
	for (const entry of entries) {
		if (cancellable?.is_cancelled()) {
			break;
		}
		await deleteFileAsync(entry.file);
		removedCount++;
		freedBytes += entry.size;
	}
	return {removedCount, freedBytes};
}

export function terminateActiveExtractors() {
	for (const proc of [...activeSubprocesses]) {
		try {
			proc.force_exit();
		} catch {
			// Ignore already-exited processes
		}
	}
	activeSubprocesses.clear();
}
