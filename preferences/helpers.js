import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

export function showToast(toastOverlay, title) {
	if (!toastOverlay || !title) {
		return;
	}
	toastOverlay.add_toast(new Adw.Toast({title, timeout: 3}));
}

export function createSwitchRow(settings, key, title, subtitle) {
	const row = new Adw.SwitchRow({title, subtitle});
	settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
	return row;
}

export function createSpinRow(settings, key, title, subtitle, {lower, upper, step = 1, page = 10}) {
	const row = new Adw.SpinRow({
		title,
		subtitle,
		adjustment: new Gtk.Adjustment({
			lower,
			upper,
			step_increment: step,
			page_increment: page,
		}),
		digits: 0,
		numeric: true,
	});

	let syncing = false;
	row.set_value(settings.get_int(key));

	row.connect('notify::value', () => {
		if (syncing) {
			return;
		}
		const rounded = Math.max(lower, Math.min(upper, Math.round(row.get_value())));
		if (settings.get_int(key) !== rounded) {
			settings.set_int(key, rounded);
		}
	});

	const signalId = settings.connect(`changed::${key}`, () => {
		const nextValue = settings.get_int(key);
		if (Math.round(row.get_value()) !== nextValue) {
			syncing = true;
			row.set_value(nextValue);
			syncing = false;
		}
	});

	row.connect('destroy', () => {
		settings.disconnect(signalId);
	});

	return row;
}

export function createComboRow(settings, key, title, subtitle, options) {
	const labels = options.map(opt => opt.label);
	const values = options.map(opt => opt.value);

	const row = new Adw.ComboRow({
		title,
		subtitle,
		model: Gtk.StringList.new(labels),
	});

	let syncing = false;
	const syncFromSettings = () => {
		const current = settings.get_string(key);
		const idx = Math.max(0, values.indexOf(current));
		if (row.get_selected() !== idx) {
			syncing = true;
			row.set_selected(idx);
			syncing = false;
		}
	};

	syncFromSettings();

	row.connect('notify::selected', () => {
		if (syncing) {
			return;
		}
		const idx = row.get_selected();
		const nextValue = values[idx];
		if (nextValue !== undefined && settings.get_string(key) !== nextValue) {
			settings.set_string(key, nextValue);
		}
	});

	const signalId = settings.connect(`changed::${key}`, syncFromSettings);
	row.connect('destroy', () => {
		settings.disconnect(signalId);
	});

	return row;
}

export function createLinkRow(window, title, subtitle, iconName, uri) {
	const row = new Adw.ActionRow({
		title,
		subtitle,
		activatable: true,
	});
	row.add_prefix(new Gtk.Image({icon_name: iconName}));
	row.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));

	row.connect('activated', () => {
		const launcher = new Gtk.UriLauncher({uri});
		launcher.launch(window, null, (source, result) => {
			try {
				source.launch_finish(result);
			} catch (err) {
				console.error(`Unable to open ${uri}: ${err.message}`);
			}
		});
	});

	return row;
}

export function confirmActionDialog({window, heading, body, confirmLabel, cancelLabel, onConfirm}) {
	if (typeof Adw.AlertDialog === 'function') {
		const dialog = new Adw.AlertDialog({
			heading,
			body,
		});
		dialog.add_response('cancel', cancelLabel);
		dialog.add_response('confirm', confirmLabel);
		dialog.set_response_appearance('confirm', Adw.ResponseAppearance.DESTRUCTIVE);
		dialog.set_default_response('cancel');
		dialog.set_close_response('cancel');
		dialog.connect('response', (_dlg, response) => {
			if (response === 'confirm') {
				onConfirm?.();
			}
		});
		dialog.present(window);
		return;
	}

	const dialog = new Adw.MessageDialog({
		transient_for: window,
		modal: true,
		heading,
		body,
	});
	dialog.add_response('cancel', cancelLabel);
	dialog.add_response('confirm', confirmLabel);
	dialog.set_response_appearance('confirm', Adw.ResponseAppearance.DESTRUCTIVE);
	dialog.set_default_response('cancel');
	dialog.set_close_response('cancel');
	dialog.connect('response', (_dlg, response) => {
		if (response === 'confirm') {
			onConfirm?.();
		}
	});
	dialog.present();
}

export function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) {
		return '0 B';
	}
	const units = ['B', 'KB', 'MB', 'GB'];
	let value = bytes;
	let unitIdx = 0;
	while (value >= 1024 && unitIdx < units.length - 1) {
		value /= 1024;
		unitIdx++;
	}
	const precision = unitIdx === 0 ? 0 : 1;
	return `${value.toFixed(precision)} ${units[unitIdx]}`;
}
