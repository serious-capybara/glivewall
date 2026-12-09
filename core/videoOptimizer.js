import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const CACHE_SUBDIR = 'glivewall';
const OPTIMIZED_SUBDIR = 'optimized';
const MAX_OPTIMIZED_FILES = 12;
const MAX_OPTIMIZED_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_WIDTH = 1920;
const DEFAULT_MAX_HEIGHT = 1080;
const DEFAULT_MAX_FPS = 30;
const MAX_DIRECT_BITRATE = 10 * 1000 * 1000;

const activeOptimizers = new Set();
const inFlightJobs = new Map();

export function getOptimizedCacheDir() {
	return GLib.build_filenamev([GLib.get_user_cache_dir(), CACHE_SUBDIR, OPTIMIZED_SUBDIR]);
}

function buildOptimizedKey(videoPath, mtime, size, maxWidth, maxHeight, maxFps) {
	const raw = `${videoPath}\0${mtime}\0${size}\0${maxWidth}x${maxHeight}@${maxFps}`;
	return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, raw, -1);
}

export function getOptimizedPathForMeta(videoPath, mtime, size, maxWidth = DEFAULT_MAX_WIDTH, maxHeight = DEFAULT_MAX_HEIGHT, maxFps = DEFAULT_MAX_FPS) {
	const hash = buildOptimizedKey(videoPath, mtime, size, maxWidth, maxHeight, maxFps);
	return GLib.build_filenamev([getOptimizedCacheDir(), `${hash}.mp4`]);
}

function queryFileMetaAsync(file, cancellable) {
	return new Promise((resolve, reject) => {
		file.query_info_async('standard::size,time::modified', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (src, res) => {
			try {
				const info = src.query_info_finish(res);
				resolve({
					size: info.get_size(),
					mtime: info.get_modification_date_time()?.to_unix() ?? 0,
				});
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
				// Best-effort cleanup
			}
			resolve();
		});
	});
}

function parseFraction(rateStr) {
	if (typeof rateStr !== 'string' || !rateStr) {
		return 0;
	}
	const parts = rateStr.split('/');
	if (parts.length === 2) {
		const num = Number(parts[0]);
		const den = Number(parts[1]);
		if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
			return num / den;
		}
	}
	const parsed = Number(rateStr);
	return Number.isFinite(parsed) ? parsed : 0;
}

function runSubprocessCaptureAsync(argv, cancellable) {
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
				Gio.SubprocessFlags.STDOUT_PIPE |
				Gio.SubprocessFlags.STDERR_SILENCE
			);
		} catch (err) {
			reject(err);
			return;
		}

		activeOptimizers.add(proc);
		let cancelId = 0;
		if (cancellable) {
			cancelId = cancellable.connect(() => {
				try {
					proc.force_exit();
				} catch {
					// Ignore already exited
				}
			});
		}

		proc.communicate_utf8_async(null, cancellable, (p, res) => {
			activeOptimizers.delete(proc);
			if (cancelId && cancellable) {
				cancellable.disconnect(cancelId);
			}
			try {
				const [, stdout] = p.communicate_utf8_finish(res);
				resolve({ok: p.get_successful(), stdout: stdout ?? ''});
			} catch (err) {
				reject(err);
			}
		});
	});
}

function runSubprocessQuietAsync(argv, cancellable) {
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

		activeOptimizers.add(proc);
		let cancelId = 0;
		if (cancellable) {
			cancelId = cancellable.connect(() => {
				try {
					proc.force_exit();
				} catch {
					// Ignore already exited
				}
			});
		}

		proc.wait_check_async(cancellable, (p, res) => {
			activeOptimizers.delete(proc);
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

export async function probeVideoAsync(videoPath, cancellable = null) {
	const ffprobeBin = GLib.find_program_in_path('ffprobe');
	if (!ffprobeBin || !videoPath) {
		return null;
	}

	const res = await runSubprocessCaptureAsync([
		ffprobeBin,
		'-v', 'error',
		'-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,pix_fmt',
		'-show_entries', 'format=bit_rate',
		'-of', 'json',
		videoPath,
	], cancellable);

	if (!res.ok || !res.stdout) {
		return null;
	}

	let parsed;
	try {
		parsed = JSON.parse(res.stdout);
	} catch {
		return null;
	}

	const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
	const videoStream = streams.find(s => s.codec_type === 'video');
	if (!videoStream) {
		return null;
	}

	const hasAudio = streams.some(s => s.codec_type === 'audio');
	const avgFps = parseFraction(videoStream.avg_frame_rate);
	const rawFps = parseFraction(videoStream.r_frame_rate);
	const fps = avgFps > 0 ? avgFps : rawFps;
	const bitRate = Number(parsed?.format?.bit_rate ?? 0) || 0;

	return {
		width: Number(videoStream.width ?? 0) || 0,
		height: Number(videoStream.height ?? 0) || 0,
		fps,
		codec: String(videoStream.codec_name ?? '').toLowerCase(),
		pixFmt: String(videoStream.pix_fmt ?? '').toLowerCase(),
		bitRate,
		hasAudio,
	};
}

export function needsOptimization(probe, maxWidth = DEFAULT_MAX_WIDTH, maxHeight = DEFAULT_MAX_HEIGHT, maxFps = DEFAULT_MAX_FPS) {
	if (!probe || probe.width <= 0 || probe.height <= 0) {
		return false;
	}
	if (probe.width > maxWidth || probe.height > maxHeight) {
		return true;
	}
	if (probe.fps > maxFps + 1.0) {
		return true;
	}
	if (probe.codec !== 'h264' || probe.pixFmt !== 'yuv420p') {
		return true;
	}
	if (probe.bitRate > MAX_DIRECT_BITRATE) {
		return true;
	}
	return false;
}

async function listOptimizedEntriesAsync(cancellable) {
	const dirPath = getOptimizedCacheDir();
	if (!GLib.file_test(dirPath, GLib.FileTest.IS_DIR)) {
		return [];
	}
	const dirFile = Gio.File.new_for_path(dirPath);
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

export async function pruneOptimizedCacheAsync(cancellable = null) {
	let entries;
	try {
		entries = await listOptimizedEntriesAsync(cancellable);
	} catch {
		return;
	}

	const staleCutoffUs = GLib.get_real_time() - (10 * 60 * 1_000_000);
	const active = [];
	for (const entry of entries) {
		if (entry.name.includes('.tmp.')) {
			if (entry.mtime < staleCutoffUs) {
				await deleteFileAsync(entry.file);
			}
		} else {
			active.push(entry);
		}
	}

	active.sort((a, b) => b.mtime - a.mtime);
	let totalBytes = 0;
	for (let i = 0; i < active.length; i++) {
		totalBytes += active[i].size;
		if (i >= MAX_OPTIMIZED_FILES || totalBytes > MAX_OPTIMIZED_BYTES) {
			await deleteFileAsync(active[i].file);
		}
	}
}

export async function getOptimizedCacheStatsAsync(cancellable = null) {
	const entries = await listOptimizedEntriesAsync(cancellable);
	let count = 0;
	let totalBytes = 0;
	for (const entry of entries) {
		if (!entry.name.includes('.tmp.')) {
			count++;
			totalBytes += entry.size;
		}
	}
	return {count, totalBytes};
}

export async function clearOptimizedCacheAsync(cancellable = null) {
	const entries = await listOptimizedEntriesAsync(cancellable);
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

export async function findCachedOptimizedVideoAsync(
	videoPath,
	cancellable = null,
	{maxWidth = DEFAULT_MAX_WIDTH, maxHeight = DEFAULT_MAX_HEIGHT, maxFps = DEFAULT_MAX_FPS} = {}
) {
	if (!videoPath || typeof videoPath !== 'string') {
		return null;
	}
	try {
		const file = Gio.File.new_for_path(videoPath);
		const meta = await queryFileMetaAsync(file, cancellable);
		const targetPath = getOptimizedPathForMeta(videoPath, meta.mtime, meta.size, maxWidth, maxHeight, maxFps);
		if (GLib.file_test(targetPath, GLib.FileTest.IS_REGULAR)) {
			const info = Gio.File.new_for_path(targetPath).query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
			if (info.get_size() > 0) {
				return targetPath;
			}
		}
	} catch {
		// Fall back to raw probe/transcode path
	}
	return null;
}

export async function ensureOptimizedVideoAsync(
	videoPath,
	cancellable = null,
	{maxWidth = DEFAULT_MAX_WIDTH, maxHeight = DEFAULT_MAX_HEIGHT, maxFps = DEFAULT_MAX_FPS} = {}
) {
	if (!videoPath || typeof videoPath !== 'string') {
		return {path: videoPath, optimized: false, probe: null};
	}

	const file = Gio.File.new_for_path(videoPath);
	const meta = await queryFileMetaAsync(file, cancellable);
	const targetPath = getOptimizedPathForMeta(videoPath, meta.mtime, meta.size, maxWidth, maxHeight, maxFps);

	// Fast path if already cached (and non-empty)
	if (GLib.file_test(targetPath, GLib.FileTest.IS_REGULAR)) {
		try {
			const info = Gio.File.new_for_path(targetPath).query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
			if (info.get_size() > 0) {
				return {path: targetPath, optimized: true, probe: null};
			}
		} catch {
			// Re-generate below if stat fails
		}
	}

	const probe = await probeVideoAsync(videoPath, cancellable);
	if (!probe || !needsOptimization(probe, maxWidth, maxHeight, maxFps)) {
		return {path: videoPath, optimized: false, probe};
	}

	const ffmpegBin = GLib.find_program_in_path('ffmpeg');
	if (!ffmpegBin) {
		return {path: videoPath, optimized: false, probe};
	}

	if (inFlightJobs.has(targetPath)) {
		return await inFlightJobs.get(targetPath);
	}

	const job = (async () => {
		GLib.mkdir_with_parents(getOptimizedCacheDir(), 0o755);
		const unique = Math.floor(Math.random() * 1e6).toString(36);
		const tmpPath = `${targetPath}.tmp.${Date.now()}.${unique}.mp4`;
		const tmpFile = Gio.File.new_for_path(tmpPath);
		const targetFile = Gio.File.new_for_path(targetPath);

		const filters = [
			`scale='min(${maxWidth},iw)':'min(${maxHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
		];
		if (probe.fps > maxFps + 1.0) {
			filters.push(`fps=${maxFps}`);
		}
		filters.push('format=yuv420p');

		const niceBin = GLib.find_program_in_path('nice');
		const argv = niceBin ? [niceBin, '-n', '15', ffmpegBin] : [ffmpegBin];
		argv.push(
			'-nostdin',
			'-hide_banner',
			'-loglevel', 'error',
			'-y',
			'-i', videoPath,
			'-threads', '2',
			'-vf', filters.join(','),
			'-c:v', 'libx264',
			'-preset', 'veryfast',
			'-crf', '21',
			'-tune', 'fastdecode',
			'-bf', '0',
			'-g', '60',
			'-movflags', '+faststart'
		);
		if (probe.hasAudio) {
			argv.push('-c:a', 'aac', '-b:a', '128k');
		} else {
			argv.push('-an');
		}
		argv.push(tmpPath);

		try {
			await runSubprocessQuietAsync(argv, cancellable);
			const tmpInfo = tmpFile.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
			if (tmpInfo.get_size() <= 0) {
				await deleteFileAsync(tmpFile);
				return {path: videoPath, optimized: false, probe};
			}
			await moveFileAsync(tmpFile, targetFile, cancellable);
			await pruneOptimizedCacheAsync(cancellable);
			return {path: targetPath, optimized: true, probe};
		} catch (err) {
			await deleteFileAsync(tmpFile);
			if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
				throw err;
			}
			return {path: videoPath, optimized: false, probe};
		} finally {
			inFlightJobs.delete(targetPath);
		}
	})();

	inFlightJobs.set(targetPath, job);
	return await job;
}

export function terminateActiveOptimizers() {
	for (const proc of [...activeOptimizers]) {
		try {
			proc.force_exit();
		} catch {
			// Ignore already exited
		}
	}
	activeOptimizers.clear();
}
