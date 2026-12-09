import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {createAboutPage} from './preferences/aboutPage.js';
import {createGeneralPage} from './preferences/generalPage.js';
import {createMediaPage} from './preferences/mediaPage.js';

function createSidebarRow(section) {
	const box = new Gtk.Box({
		orientation: Gtk.Orientation.HORIZONTAL,
		spacing: 12,
		margin_top: 8,
		margin_bottom: 8,
		margin_start: 8,
		margin_end: 8,
	});

	box.append(new Gtk.Image({
		icon_name: section.iconName,
		pixel_size: 16,
	}));

	box.append(new Gtk.Label({
		label: section.title,
		xalign: 0,
		hexpand: true,
		ellipsize: Pango.EllipsizeMode.END,
	}));

	return new Gtk.ListBoxRow({child: box});
}

export default class GLiveWallPreferences extends ExtensionPreferences {
	fillPreferencesWindow(window) {
		const settings = this.getSettings();
		window.set_default_size(940, 680);
		window.set_title(_('gLiveWall'));

		const toastOverlay = new Adw.ToastOverlay();
		const splitView = new Adw.NavigationSplitView({
			min_sidebar_width: 240,
			max_sidebar_width: 290,
		});

		const context = {
			settings,
			window,
			toastOverlay,
			metadata: {...this.metadata, dir: this.dir},
			_,
		};

		const sections = [
			{
				id: 'general',
				title: _('General'),
				iconName: 'preferences-system-symbolic',
				build: () => createGeneralPage(context),
			},
			{
				id: 'desktop',
				title: _('Desktop'),
				iconName: 'preferences-desktop-wallpaper-symbolic',
				build: () => createMediaPage({
					...context,
					prefix: 'desktop',
					title: _('Desktop'),
					iconName: 'preferences-desktop-wallpaper-symbolic',
				}),
			},
			{
				id: 'lockscreen',
				title: _('Lockscreen'),
				iconName: 'system-lock-screen-symbolic',
				build: () => createMediaPage({
					...context,
					prefix: 'lockscreen',
					title: _('Lockscreen'),
					iconName: 'system-lock-screen-symbolic',
				}),
			},
			{
				id: 'about',
				title: _('About'),
				iconName: 'dialog-information-symbolic',
				build: () => createAboutPage(context),
			},
		];

		const stack = new Adw.ViewStack({
			enable_transitions: false,
			hexpand: true,
			vexpand: true,
		});

		const listBox = new Gtk.ListBox({
			selection_mode: Gtk.SelectionMode.SINGLE,
			activate_on_single_click: true,
			css_classes: ['navigation-sidebar'],
		});

		let firstRow = null;
		for (const section of sections) {
			stack.add_named(section.build(), section.id);
			const row = createSidebarRow(section);
			if (!firstRow) {
				firstRow = row;
			}
			listBox.append(row);
		}

		const sidebarToolbar = new Adw.ToolbarView();
		sidebarToolbar.add_top_bar(new Adw.HeaderBar({show_end_title_buttons: false}));
		sidebarToolbar.set_content(new Gtk.ScrolledWindow({
			hscrollbar_policy: Gtk.PolicyType.NEVER,
			vexpand: true,
			child: listBox,
		}));

		const sidebarPage = new Adw.NavigationPage({
			title: _('gLiveWall'),
			child: sidebarToolbar,
		});

		const contentToolbar = new Adw.ToolbarView();
		contentToolbar.add_top_bar(new Adw.HeaderBar({show_start_title_buttons: false}));
		contentToolbar.set_content(stack);

		const contentPage = new Adw.NavigationPage({
			title: sections[0].title,
			child: contentToolbar,
		});

		const activateRow = row => {
			if (!row) {
				return;
			}
			const index = row.get_index();
			const info = index >= 0 && index < sections.length ? sections[index] : null;
			if (!info) {
				return;
			}
			if (stack.visible_child_name !== info.id) {
				stack.set_visible_child_name(info.id);
			}
			if (contentPage.title !== info.title) {
				contentPage.set_title(info.title);
			}
			if (!splitView.show_content) {
				splitView.set_show_content(true);
			}
		};

		listBox.connect('row-selected', (_box, row) => activateRow(row));
		listBox.connect('row-activated', (_box, row) => activateRow(row));

		if (firstRow) {
			listBox.select_row(firstRow);
		}

		splitView.set_sidebar(sidebarPage);
		splitView.set_content(contentPage);
		toastOverlay.set_child(splitView);

		const breakpoint = Adw.Breakpoint.new(Adw.BreakpointCondition.parse('max-width: 640sp'));
		breakpoint.add_setter(splitView, 'collapsed', true);
		window.add_breakpoint(breakpoint);

		// GNOME 51 ExtensionPrefsDialog verifies `window.visible_page` is non-null
		// after fillPreferencesWindow() returns.
		if (!window.visible_page) {
			window.add(new Adw.PreferencesPage());
		}

		window.set_content(toastOverlay);
	}
}
