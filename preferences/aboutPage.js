import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {createLinkRow} from './helpers.js';

const SOURCE_URL = 'https://github.com/serious-capybara/glivewall';
const ISSUES_URL = 'https://github.com/serious-capybara/glivewall/issues';
const GWIDGETS_URL = 'https://github.com/serious-capybara/gwidgets';
const GPL_URL = 'https://www.gnu.org/licenses/gpl-3.0.html';

function resolveIconPath(metadata) {
	const dirPath = metadata?.dir?.get_path?.() ??
		metadata?.path ??
		GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)));
	if (!dirPath) {
		return null;
	}
	const iconPath = GLib.build_filenamev([dirPath, 'icon.svg']);
	return GLib.file_test(iconPath, GLib.FileTest.IS_REGULAR) ? iconPath : null;
}

export function createAboutPage({window, metadata, _}) {
	const page = new Adw.PreferencesPage({
		title: _('About'),
		icon_name: 'dialog-information-symbolic',
	});

	const infoGroup = new Adw.PreferencesGroup({
		title: _('gLiveWall'),
		description: _('Companion live video and slideshow wallpaper extension built for seamless desktop and lockscreen integration alongside gWidgets.'),
	});

	const iconPath = resolveIconPath(metadata);
	if (iconPath) {
		const brandRow = new Adw.ActionRow({
			title: _('gLiveWall'),
			subtitle: _('Desktop and Lockscreen Live Wallpaper Engine'),
		});
		const iconFile = Gio.File.new_for_path(iconPath);
		brandRow.add_prefix(new Gtk.Image({
			gicon: new Gio.FileIcon({file: iconFile}),
			pixel_size: 40,
		}));
		infoGroup.add(brandRow);
	}

	const versionName = metadata?.['version-name'] ?? (metadata?.version ? String(metadata.version) : '0.1.0');
	const versionRow = new Adw.ActionRow({
		title: _('Version'),
		subtitle: versionName,
	});
	versionRow.add_prefix(new Gtk.Image({icon_name: 'dialog-information-symbolic'}));
	infoGroup.add(versionRow);

	infoGroup.add(createLinkRow(
		window,
		_('Source code'),
		_('View gLiveWall on GitHub'),
		'folder-publicshare-symbolic',
		SOURCE_URL
	));

	infoGroup.add(createLinkRow(
		window,
		_('Report a problem'),
		_('Open the GitHub issue tracker'),
		'dialog-warning-symbolic',
		ISSUES_URL
	));

	infoGroup.add(createLinkRow(
		window,
		_('gWidgets'),
		_('Companion Apple-inspired desktop widgets extension (github.com/serious-capybara/gwidgets)'),
		'view-app-grid-symbolic',
		GWIDGETS_URL
	));

	page.add(infoGroup);

	const licenseGroup = new Adw.PreferencesGroup({
		title: _('License and Credits'),
		description: _('Free and open-source software built for GNOME Shell 45 through 51.'),
	});

	licenseGroup.add(createLinkRow(
		window,
		_('GNU General Public License v3.0'),
		_('Licensed under GPL-3.0-or-later'),
		'application-certificate-symbolic',
		GPL_URL
	));

	const creditsRow = new Adw.ActionRow({
		title: _('Author'),
		subtitle: 'serious-capybara',
	});
	creditsRow.add_prefix(new Gtk.Image({icon_name: 'system-users-symbolic'}));
	licenseGroup.add(creditsRow);

	page.add(licenseGroup);
	return page;
}
