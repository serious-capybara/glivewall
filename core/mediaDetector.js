import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const VIDEO_EXTENSIONS = new Set([
	'.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v',
	'.ogv', '.mpg', '.mpeg', '.ts', '.flv', '.wmv',
]);

export const IMAGE_EXTENSIONS = new Set([
	'.jpg', '.jpeg', '.png', '.webp', '.avif', '.bmp',
	'.gif', '.svg', '.jxl', '.heic', '.tiff', '.tif',
]);

const MAX_DIRECTORY_ITEMS = 2000;
const ENUMERATE_BATCH_SIZE = 128;

const naturalCollator = new Intl.Collator(undefined, {
	numeric: true,
	sensitivity: 'base',
});

export function resolveSourcePath(rawPath) {
	const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
	if (!trimmed) {
		return '';
	}
	if (trimmed === '~') {
		return GLib.get_home_dir();
	}
	if (trimmed.startsWith('~/')) {
		return GLib.build_filenamev([GLib.get_home_dir(), trimmed.slice(2)]);
	}
	return trimmed;
}

export function getExtension(filename) {
	if (typeof filename !== 'string') {
		return '';
	}
	const dot = filename.lastIndexOf('.');
	if (dot <= 0) {
		return '';
	}
	return filename.slice(dot).toLowerCase();
}

export function isVideoPath(filePath) {
	return VIDEO_EXTENSIONS.has(getExtension(filePath));
}

export function isImagePath(filePath) {
	return IMAGE_EXTENSIONS.has(getExtension(filePath));
}

export function isSupportedMediaPath(filePath) {
	return isVideoPath(filePath) || isImagePath(filePath);
}

function emptyResult(path, exists = false, isDirectory = false, kind = 'none') {
	return {
		path,
		exists,
		isDirectory,
		kind,
		mediaType: 'none',
		items: [],
		count: 0,
	};
}

function classifyFolderItems(dirPath, videos, images) {
	// Important Folder Rule: if a folder contains any videos, enforce video-folder mode
	// and restrict items strictly to supported video files.
	if (videos.length > 0) {
		videos.sort(naturalCollator.compare);
		return {
			path: dirPath,
			exists: true,
			isDirectory: true,
			kind: 'video-folder',
			mediaType: 'video',
			items: videos,
			count: videos.length,
		};
	}

	if (images.length > 0) {
		images.sort(naturalCollator.compare);
		return {
			path: dirPath,
			exists: true,
			isDirectory: true,
			kind: 'image-folder',
			mediaType: 'image',
			items: images,
			count: images.length,
		};
	}

	return emptyResult(dirPath, true, true, 'empty-folder');
}

export function detectSourceSync(rawPath) {
	const resolved = resolveSourcePath(rawPath);
	if (!resolved) {
		return emptyResult('', false, false, 'none');
	}

	const file = Gio.File.new_for_path(resolved);
	let fileType;
	try {
		fileType = file.query_file_type(Gio.FileQueryInfoFlags.NONE, null);
	} catch {
		return emptyResult(resolved, false, false, 'missing');
	}

	if (fileType === Gio.FileType.UNKNOWN) {
		return emptyResult(resolved, false, false, 'missing');
	}

	if (fileType === Gio.FileType.REGULAR) {
		if (isVideoPath(resolved)) {
			return {
				path: resolved,
				exists: true,
				isDirectory: false,
				kind: 'video-file',
				mediaType: 'video',
				items: [resolved],
				count: 1,
			};
		}
		if (isImagePath(resolved)) {
			return {
				path: resolved,
				exists: true,
				isDirectory: false,
				kind: 'image-file',
				mediaType: 'image',
				items: [resolved],
				count: 1,
			};
		}
		return emptyResult(resolved, true, false, 'unsupported');
	}

	if (fileType !== Gio.FileType.DIRECTORY) {
		return emptyResult(resolved, false, false, 'unsupported');
	}

	const videos = [];
	const images = [];
	let enumerator = null;
	try {
		enumerator = file.enumerate_children(
			'standard::name,standard::type',
			Gio.FileQueryInfoFlags.NONE,
			null
		);
		let scanned = 0;
		let info;
		while (scanned < MAX_DIRECTORY_ITEMS && (info = enumerator.next_file(null)) !== null) {
			const name = info.get_name();
			if (!name || name.startsWith('.')) {
				continue;
			}
			const child = file.get_child(name);
			let childType = info.get_file_type();
			if (childType === Gio.FileType.SYMBOLIC_LINK) {
				try {
					childType = child.query_file_type(Gio.FileQueryInfoFlags.NONE, null);
				} catch {
					continue;
				}
			}
			if (childType !== Gio.FileType.REGULAR) {
				continue;
			}
			const childPath = child.get_path();
			if (!childPath) {
				continue;
			}
			scanned++;
			if (isVideoPath(name)) {
				videos.push(childPath);
			} else if (isImagePath(name)) {
				images.push(childPath);
			}
		}
	} catch {
		return emptyResult(resolved, false, true, 'error');
	} finally {
		try {
			enumerator?.close(null);
		} catch {
			// Ignore close errors
		}
	}

	return classifyFolderItems(resolved, videos, images);
}

function queryInfoAsync(file, attributes, cancellable) {
	return new Promise((resolve, reject) => {
		file.query_info_async(attributes, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (source, res) => {
			try {
				resolve(source.query_info_finish(res));
			} catch (err) {
				reject(err);
			}
		});
	});
}

function enumerateChildrenAsync(file, cancellable) {
	return new Promise((resolve, reject) => {
		file.enumerate_children_async(
			'standard::name,standard::type',
			Gio.FileQueryInfoFlags.NONE,
			GLib.PRIORITY_DEFAULT,
			cancellable,
			(source, res) => {
				try {
					resolve(source.enumerate_children_finish(res));
				} catch (err) {
					reject(err);
				}
			}
		);
	});
}

function nextFilesAsync(enumerator, cancellable) {
	return new Promise((resolve, reject) => {
		enumerator.next_files_async(ENUMERATE_BATCH_SIZE, GLib.PRIORITY_DEFAULT, cancellable, (source, res) => {
			try {
				resolve(source.next_files_finish(res));
			} catch (err) {
				reject(err);
			}
		});
	});
}

function closeEnumeratorAsync(enumerator) {
	return new Promise(resolve => {
		enumerator.close_async(GLib.PRIORITY_DEFAULT, null, (source, res) => {
			try {
				source.close_finish(res);
			} catch {
				// Best effort close
			}
			resolve();
		});
	});
}

export async function inspectSourceAsync(rawPath, cancellable = null) {
	const resolved = resolveSourcePath(rawPath);
	if (!resolved) {
		return emptyResult('', false, false, 'none');
	}

	const file = Gio.File.new_for_path(resolved);
	let rootInfo;
	try {
		rootInfo = await queryInfoAsync(file, 'standard::type', cancellable);
	} catch (err) {
		if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
			throw err;
		}
		return emptyResult(resolved, false, false, 'missing');
	}

	const fileType = rootInfo.get_file_type();
	if (fileType === Gio.FileType.REGULAR) {
		if (isVideoPath(resolved)) {
			return {
				path: resolved,
				exists: true,
				isDirectory: false,
				kind: 'video-file',
				mediaType: 'video',
				items: [resolved],
				count: 1,
			};
		}
		if (isImagePath(resolved)) {
			return {
				path: resolved,
				exists: true,
				isDirectory: false,
				kind: 'image-file',
				mediaType: 'image',
				items: [resolved],
				count: 1,
			};
		}
		return emptyResult(resolved, true, false, 'unsupported');
	}

	if (fileType !== Gio.FileType.DIRECTORY) {
		return emptyResult(resolved, false, false, 'unsupported');
	}

	const videos = [];
	const images = [];
	let enumerator = null;
	try {
		enumerator = await enumerateChildrenAsync(file, cancellable);
		let scanned = 0;
		while (scanned < MAX_DIRECTORY_ITEMS) {
			const batch = await nextFilesAsync(enumerator, cancellable);
			if (!batch || batch.length === 0) {
				break;
			}
			for (const info of batch) {
				if (scanned >= MAX_DIRECTORY_ITEMS) {
					break;
				}
				const name = info.get_name();
				if (!name || name.startsWith('.')) {
					continue;
				}
				const child = file.get_child(name);
				let childType = info.get_file_type();
				if (childType === Gio.FileType.SYMBOLIC_LINK) {
					try {
						const targetInfo = await queryInfoAsync(child, 'standard::type', cancellable);
						childType = targetInfo.get_file_type();
					} catch (err) {
						if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
							throw err;
						}
						continue;
					}
				}
				if (childType !== Gio.FileType.REGULAR) {
					continue;
				}
				const childPath = child.get_path();
				if (!childPath) {
					continue;
				}
				scanned++;
				if (isVideoPath(name)) {
					videos.push(childPath);
				} else if (isImagePath(name)) {
					images.push(childPath);
				}
			}
		}
	} catch (err) {
		if (err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
			throw err;
		}
		return emptyResult(resolved, false, true, 'error');
	} finally {
		if (enumerator) {
			await closeEnumeratorAsync(enumerator);
		}
	}

	return classifyFolderItems(resolved, videos, images);
}

export function formatSourceSummary(sourceInfo, _ = s => s) {
	if (!sourceInfo || sourceInfo.kind === 'none') {
		return _('No file or folder selected');
	}

	const basename = sourceInfo.path ? GLib.path_get_basename(sourceInfo.path) : '';
	switch (sourceInfo.kind) {
	case 'video-file':
		return `${_('Video')} · ${basename}`;
	case 'video-folder':
		return `${_('Video Folder')} · ${sourceInfo.count} ${sourceInfo.count === 1 ? _('video') : _('videos')} (${basename})`;
	case 'image-file':
		return `${_('Photo')} · ${basename}`;
	case 'image-folder':
		return `${_('Photo Slideshow')} · ${sourceInfo.count} ${sourceInfo.count === 1 ? _('photo') : _('photos')} (${basename})`;
	case 'empty-folder':
		return `${_('Empty Folder')} · ${basename}`;
	case 'unsupported':
		return `${_('Unsupported File')} · ${basename}`;
	case 'missing':
		return `${_('Missing Path')} · ${sourceInfo.path}`;
	default:
		return sourceInfo.path || _('No file or folder selected');
	}
}
