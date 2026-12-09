import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {clearScreenshotCacheAsync, getCacheStatsAsync} from '../core/screenshotCache.js';
import {clearOptimizedCacheAsync, getOptimizedCacheStatsAsync} from '../core/videoOptimizer.js';
import {confirmActionDialog, createSpinRow, createSwitchRow, formatBytes, showToast} from './helpers.js';

export function createGeneralPage({settings, window, toastOverlay, _}) {
	const page = new Adw.PreferencesPage({
		title: _('General'),
		icon_name: 'preferences-system-symbolic',
	});

	const cancellable = new Gio.Cancellable();
	let destroyed = false;

	const activationGroup = new Adw.PreferencesGroup({
		title: _('Wallpaper Activation'),
		description: _('Choose where live video or photo slideshow wallpapers are active.'),
	});

	activationGroup.add(createSwitchRow(
		settings,
		'desktop-enabled',
		_('Enable desktop live wallpaper'),
		_('Play live video or photo slideshow wallpapers behind desktop icons and gWidgets')
	));

	activationGroup.add(createSwitchRow(
		settings,
		'lockscreen-enabled',
		_('Enable lockscreen live wallpaper'),
		_('Play an independent live video or photo slideshow on the lockscreen')
	));
	page.add(activationGroup);

	const performanceGroup = new Adw.PreferencesGroup({
		title: _('Performance and Startup'),
		description: _('Optimize login responsiveness and manage cached video startup frames.'),
	});

	performanceGroup.add(createSpinRow(
		settings,
		'startup-delay-ms',
		_('Startup video delay (ms)'),
		_('Display the cached still frame immediately at startup and wait before starting video decoding'),
		{lower: 0, upper: 5000, step: 50, page: 250}
	));

	performanceGroup.add(createSwitchRow(
		settings,
		'precache-screenshots',
		_('Pre-cache video screenshots automatically'),
		_('Capture a high-quality startup and fallback frame whenever a video source is selected')
	));

	const cacheRow = new Adw.ActionRow({
		title: _('Clear media cache'),
		subtitle: _('Inspecting cached frames and optimized videos…'),
		use_markup: false,
	});

	const clearCacheBtn = new Gtk.Button({
		label: _('Clear'),
		valign: Gtk.Align.CENTER,
		css_classes: ['destructive-action'],
	});

	const refreshCacheStats = async () => {
		try {
			const [frameStats, videoStats] = await Promise.all([
				getCacheStatsAsync(cancellable),
				getOptimizedCacheStatsAsync(cancellable),
			]);
			if (destroyed) {
				return;
			}
			const totalCount = frameStats.count + videoStats.count;
			const totalBytes = frameStats.totalBytes + videoStats.totalBytes;
			if (totalCount === 0) {
				cacheRow.set_subtitle(_('No cached preview frames or optimized videos stored on disk'));
				clearCacheBtn.set_sensitive(false);
			} else {
				const frameWord = frameStats.count === 1 ? _('frame') : _('frames');
				const videoWord = videoStats.count === 1 ? _('optimized video') : _('optimized videos');
				cacheRow.set_subtitle(
					_('%d %s, %d %s (%s)')
						.replace('%d', String(frameStats.count))
						.replace('%s', frameWord)
						.replace('%d', String(videoStats.count))
						.replace('%s', videoWord)
						.replace('%s', formatBytes(totalBytes))
				);
				clearCacheBtn.set_sensitive(true);
			}
		} catch (err) {
			if (!(err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))) {
				cacheRow.set_subtitle(_('Remove cached video preview frames and optimized proxies to free disk space'));
			}
		}
	};

	clearCacheBtn.connect('clicked', async () => {
		clearCacheBtn.set_sensitive(false);
		try {
			const [frameRes, videoRes] = await Promise.all([
				clearScreenshotCacheAsync(cancellable),
				clearOptimizedCacheAsync(cancellable),
			]);
			if (destroyed) {
				return;
			}
			const removedCount = frameRes.removedCount + videoRes.removedCount;
			const freedBytes = frameRes.freedBytes + videoRes.freedBytes;
			const itemWord = removedCount === 1 ? _('item') : _('items');
			showToast(
				toastOverlay,
				removedCount > 0
					? _('Cleared %d cached %s (%s freed)').replace('%d', String(removedCount)).replace('%s', itemWord).replace('%s', formatBytes(freedBytes))
					: _('Media cache is already empty')
			);
			await refreshCacheStats();
		} catch (err) {
			if (!(err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))) {
				showToast(toastOverlay, _('Failed to clear media cache'));
				clearCacheBtn.set_sensitive(true);
			}
		}
	});

	cacheRow.add_suffix(clearCacheBtn);
	performanceGroup.add(cacheRow);
	page.add(performanceGroup);

	const maintenanceGroup = new Adw.PreferencesGroup({
		title: _('Maintenance'),
		description: _('Restore all extension preferences to their factory defaults.'),
	});

	const resetRow = new Adw.ActionRow({
		title: _('Reset all settings'),
		subtitle: _('Restore the default gLiveWall configuration across General, Desktop, and Lockscreen'),
	});

	const resetBtn = new Gtk.Button({
		label: _('Reset'),
		valign: Gtk.Align.CENTER,
		css_classes: ['destructive-action'],
	});

	resetBtn.connect('clicked', () => {
		confirmActionDialog({
			window,
			heading: _('Reset all settings?'),
			body: _('This will restore every gLiveWall setting, including source paths and lockscreen effects, back to its default value.'),
			confirmLabel: _('Reset Settings'),
			cancelLabel: _('Cancel'),
			onConfirm: () => {
				const keys = settings.settings_schema?.list_keys?.() ?? [];
				for (const key of keys) {
					settings.reset(key);
				}
				showToast(toastOverlay, _('All gLiveWall settings restored to defaults'));
			},
		});
	});

	resetRow.add_suffix(resetBtn);
	maintenanceGroup.add(resetRow);
	page.add(maintenanceGroup);

	refreshCacheStats();

	page.connect('destroy', () => {
		destroyed = true;
		cancellable.cancel();
	});

	return page;
}
