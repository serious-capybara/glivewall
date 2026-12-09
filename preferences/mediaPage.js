import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {
	IMAGE_EXTENSIONS,
	VIDEO_EXTENSIONS,
	detectSourceSync,
	formatSourceSummary,
} from '../core/mediaDetector.js';
import {ensureVideoScreenshotAsync, precacheVideoListAsync} from '../core/screenshotCache.js';
import {ensureOptimizedVideoAsync} from '../core/videoOptimizer.js';
import {createComboRow, createSpinRow, createSwitchRow, showToast} from './helpers.js';

function createMediaFileFilter(_) {
	const filter = new Gtk.FileFilter();
	filter.set_name(_('Supported videos & photos'));
	for (const ext of VIDEO_EXTENSIONS) {
		filter.add_suffix(ext.slice(1));
	}
	for (const ext of IMAGE_EXTENSIONS) {
		filter.add_suffix(ext.slice(1));
	}
	return filter;
}

function createAllFilesFilter(_) {
	const filter = new Gtk.FileFilter();
	filter.set_name(_('All files'));
	filter.add_pattern('*');
	return filter;
}

export function createMediaPage({settings, window, toastOverlay, prefix, title, iconName, _}) {
	const page = new Adw.PreferencesPage({
		title,
		icon_name: iconName,
	});

	const key = suffix => `${prefix}-${suffix}`;
	const cancellable = new Gio.Cancellable();
	let destroyed = false;

	// 1. Wallpaper Source Group
	const sourceGroup = new Adw.PreferencesGroup({
		title: _('Source'),
		description: _('Choose a video, photo, or folder and configure how it scales and plays.'),
	});

	const sourceRow = new Adw.ActionRow({
		title: _('Source'),
		subtitle: _('No file or folder selected'),
		use_markup: false,
	});

	const buttonBox = new Gtk.Box({
		orientation: Gtk.Orientation.HORIZONTAL,
		spacing: 6,
		valign: Gtk.Align.CENTER,
	});

	const fileBtn = new Gtk.Button({
		label: _('Select File'),
		tooltip_text: _('Choose a video or image file'),
	});

	const folderBtn = new Gtk.Button({
		label: _('Select Folder'),
		tooltip_text: _('Choose a folder containing videos or photos'),
	});

	const clearBtn = new Gtk.Button({
		icon_name: 'user-trash-symbolic',
		tooltip_text: _('Clear source'),
		css_classes: ['flat', 'destructive-action'],
	});

	buttonBox.append(fileBtn);
	buttonBox.append(folderBtn);
	buttonBox.append(clearBtn);
	sourceRow.add_suffix(buttonBox);
	sourceGroup.add(sourceRow);

	const imageDurationRow = createSpinRow(
		settings,
		key('image-duration'),
		_('Image duration (seconds)'),
		_('How long each photo remains visible before advancing to the next image'),
		{lower: 3, upper: 3600, step: 5, page: 30}
	);
	sourceGroup.add(imageDurationRow);

	const scalingRow = createComboRow(
		settings,
		key('scaling-mode'),
		_('Scaling mode'),
		_('How the wallpaper fills the screen: Cover crops to fill, Fit preserves the full frame, and Stretch fills without preserving aspect ratio'),
		[
			{value: 'cover', label: _('Cover')},
			{value: 'fit', label: _('Fit')},
			{value: 'stretch', label: _('Stretch')},
		]
	);
	sourceGroup.add(scalingRow);

	const volumeRow = createSpinRow(
		settings,
		key('video-volume'),
		_('Video volume (%)'),
		_('Audio playback level for video wallpapers (set to 0 to keep muted)'),
		{lower: 0, upper: 100, step: 5, page: 10}
	);
	sourceGroup.add(volumeRow);

	page.add(sourceGroup);

	// 2. Playlist Group
	const playlistGroup = new Adw.PreferencesGroup({
		title: _('Playlist'),
		description: _('Control playback ordering and starting item for folder playlists and slideshows.'),
	});

	const orderRow = createComboRow(
		settings,
		key('playlist-order'),
		_('Order'),
		_('Choose whether folder items play in order, as a non-repeating shuffle, or randomly'),
		[
			{value: 'sequential', label: _('Sequential')},
			{value: 'shuffle', label: _('Shuffle')},
			{value: 'random', label: _('Random')},
		]
	);
	playlistGroup.add(orderRow);

	const startWithRow = createComboRow(
		settings,
		key('playlist-start'),
		_('Start with'),
		_('Select which item begins playback when the wallpaper starts or reloads'),
		[
			{value: 'random', label: _('Random')},
			{value: 'first-by-name', label: _('First by name')},
			{value: 'last-played', label: _('Last played')},
		]
	);
	playlistGroup.add(startWithRow);

	page.add(playlistGroup);

	// 3. Events Group
	const eventsGroup = new Adw.PreferencesGroup({
		title: _('Events'),
		description: _('Configure playback end behavior, fallback handling, and power saving rules.'),
	});

	const actionOnEndRow = createComboRow(
		settings,
		key('action-on-end'),
		_('On playback end'),
		_('What happens when a video finishes playing: repeat, pause on the final frame, or advance to the next video'),
		[
			{value: 'loop', label: _('Loop')},
			{value: 'pause', label: _('Pause')},
			{value: 'next-file', label: _('Next file')},
		]
	);
	eventsGroup.add(actionOnEndRow);

	const actionOnBlankRow = createComboRow(
		settings,
		key('action-on-blank'),
		_('Action on blank'),
		_('Fallback displayed if a video source goes blank, stalls, or fails to load'),
		[
			{value: 'cached-screenshot', label: _('Show cached video screenshot')},
			{value: 'system-wallpaper', label: _('System wallpaper')},
			{value: 'dark-fallback', label: _('Dark fallback')},
		]
	);
	eventsGroup.add(actionOnBlankRow);

	eventsGroup.add(createSwitchRow(
		settings,
		key('stop-on-battery'),
		_('Stop on battery'),
		_('Pause live playback and display a static frame whenever running on battery without AC power')
	));

	page.add(eventsGroup);

	// 4. Optional Password Prompt Group (Lockscreen only)
	let syncPromptSensitivity = null;
	if (prefix === 'lockscreen') {
		const promptGroup = new Adw.PreferencesGroup({
			title: _('Password Prompt'),
			description: _('Adjust playback, dimming, blur, and transition timing when entering your unlock password.'),
		});

		promptGroup.add(createSwitchRow(
			settings,
			'lockscreen-pause-on-prompt',
			_('Pause during password prompt'),
			_('Pause video or slideshow playback while the password input prompt is shown')
		));

		const dimSwitchRow = createSwitchRow(
			settings,
			'lockscreen-dim-on-prompt',
			_('Dim during password prompt'),
			_('Darken the lockscreen wallpaper behind the password entry to improve readability')
		);
		promptGroup.add(dimSwitchRow);

		const dimIntensityRow = createSpinRow(
			settings,
			'lockscreen-dim-intensity',
			_('Dim intensity'),
			_('Strength of the dimming overlay applied during the password prompt (1–100)'),
			{lower: 1, upper: 100, step: 5, page: 10}
		);
		promptGroup.add(dimIntensityRow);

		const blurSwitchRow = createSwitchRow(
			settings,
			'lockscreen-blur-on-prompt',
			_('Blur during password prompt'),
			_('Apply a background blur to the lockscreen wallpaper while the password prompt is active')
		);
		promptGroup.add(blurSwitchRow);

		const blurRadiusRow = createSpinRow(
			settings,
			'lockscreen-blur-radius',
			_('Blur radius'),
			_('Blur strength applied to the lockscreen wallpaper during the password prompt (1–100)'),
			{lower: 1, upper: 100, step: 2, page: 10}
		);
		promptGroup.add(blurRadiusRow);

		promptGroup.add(createSpinRow(
			settings,
			'lockscreen-transition-speed',
			_('Transition animation speed (ms)'),
			_('Duration of the transition animation between normal lockscreen and password prompt (250–1000 ms)'),
			{lower: 250, upper: 1000, step: 25, page: 50}
		));

		syncPromptSensitivity = () => {
			dimIntensityRow.set_sensitive(settings.get_boolean('lockscreen-dim-on-prompt'));
			blurRadiusRow.set_sensitive(settings.get_boolean('lockscreen-blur-on-prompt'));
		};
		syncPromptSensitivity();

		page.add(promptGroup);
	}

	const triggerPrecache = sourceInfo => {
		if (sourceInfo.mediaType !== 'video' || !sourceInfo.items.length) {
			return;
		}
		ensureOptimizedVideoAsync(sourceInfo.items[0], cancellable).catch(() => {});
		if (!settings.get_boolean('precache-screenshots')) {
			return;
		}
		if (sourceInfo.items.length === 1) {
			ensureVideoScreenshotAsync(sourceInfo.items[0], cancellable, false).catch(() => {});
		} else {
			precacheVideoListAsync(sourceInfo.items, cancellable, 6).catch(() => {});
		}
	};

	const syncSourceState = ({precache = false} = {}) => {
		const rawPath = settings.get_string(key('source-path'));
		const info = detectSourceSync(rawPath);
		const hasPath = Boolean(rawPath?.trim());

		sourceRow.set_subtitle(formatSourceSummary(info, _));
		clearBtn.set_sensitive(hasPath);

		const isVideo = info.mediaType === 'video';
		const isImage = info.mediaType === 'image';
		const isMultiItem = info.items.length > 1;

		// Sensitivity rules matching PLAN.md:
		// - Video grays out Image duration and activates Video volume & On playback end
		// - Photo/slideshow grays out Video volume & On playback end
		// - Single-item sources gray out Playlist Order & Start with
		imageDurationRow.set_sensitive(isImage);
		volumeRow.set_sensitive(isVideo);
		actionOnEndRow.set_sensitive(isVideo);
		orderRow.set_sensitive(isMultiItem);
		startWithRow.set_sensitive(isMultiItem);

		if (precache && isVideo) {
			triggerPrecache(info);
		}
	};

	const applySelectedFile = file => {
		const selectedPath = file?.get_path();
		if (!selectedPath) {
			return;
		}
		const info = detectSourceSync(selectedPath);
		if (info.mediaType === 'none') {
			showToast(toastOverlay, _('Selected source contains no supported videos or photos'));
		}
		settings.set_string(key('source-path'), selectedPath);
		syncSourceState({precache: true});
		if (info.mediaType === 'video') {
			showToast(
				toastOverlay,
				settings.get_boolean('precache-screenshots')
					? _('Video selected · optimizing & pre-caching for smooth playback')
					: _('Video selected · optimizing for smooth playback')
			);
		}
	};

	fileBtn.connect('clicked', () => {
		const mediaFilter = createMediaFileFilter(_);
		const allFilter = createAllFilesFilter(_);
		const filters = new Gio.ListStore({item_type: Gtk.FileFilter.$gtype});
		filters.append(mediaFilter);
		filters.append(allFilter);

		const dialog = new Gtk.FileDialog({
			title: _('Select Wallpaper Video or Photo'),
			modal: true,
			default_filter: mediaFilter,
			filters,
		});

		const current = settings.get_string(key('source-path'));
		if (current) {
			const currentFile = Gio.File.new_for_path(current);
			const parent = GLib.file_test(current, GLib.FileTest.IS_DIR) ? currentFile : currentFile.get_parent();
			if (parent) {
				dialog.set_initial_folder(parent);
			}
		}

		dialog.open(window, cancellable, (src, res) => {
			if (destroyed) {
				return;
			}
			try {
				const file = src.open_finish(res);
				applySelectedFile(file);
			} catch (err) {
				if (err instanceof GLib.Error && err.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED)) {
					return;
				}
				console.error(`Unable to open file dialog: ${err.message}`);
			}
		});
	});

	folderBtn.connect('clicked', () => {
		const dialog = new Gtk.FileDialog({
			title: _('Select Wallpaper Folder'),
			modal: true,
		});

		const current = settings.get_string(key('source-path'));
		if (current) {
			const currentFile = Gio.File.new_for_path(current);
			const folder = GLib.file_test(current, GLib.FileTest.IS_DIR) ? currentFile : currentFile.get_parent();
			if (folder) {
				dialog.set_initial_folder(folder);
			}
		}

		dialog.select_folder(window, cancellable, (src, res) => {
			if (destroyed) {
				return;
			}
			try {
				const folder = src.select_folder_finish(res);
				applySelectedFile(folder);
			} catch (err) {
				if (err instanceof GLib.Error && err.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED)) {
					return;
				}
				console.error(`Unable to open folder dialog: ${err.message}`);
			}
		});
	});

	clearBtn.connect('clicked', () => {
		settings.set_string(key('source-path'), '');
		settings.set_string(key('last-played'), '');
		showToast(toastOverlay, _('Wallpaper source cleared'));
	});

	const signalIds = [
		settings.connect(`changed::${key('source-path')}`, () => {
			if (!destroyed) {
				syncSourceState({precache: true});
			}
		}),
	];

	if (syncPromptSensitivity) {
		signalIds.push(
			settings.connect('changed::lockscreen-dim-on-prompt', () => {
				if (!destroyed) {
					syncPromptSensitivity();
				}
			}),
			settings.connect('changed::lockscreen-blur-on-prompt', () => {
				if (!destroyed) {
					syncPromptSensitivity();
				}
			})
		);
	}

	syncSourceState({precache: false});

	page.connect('destroy', () => {
		destroyed = true;
		cancellable.cancel();
		for (const id of signalIds) {
			settings.disconnect(id);
		}
	});

	return page;
}
