import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {warn} from '../logger.js';

export class PowerMonitor {
	constructor(onChange = null) {
		this._onChange = onChange;
		this._cancellable = new Gio.Cancellable();
		this._destroyed = false;

		this._onBattery = false;
		this._screenBlanked = false;
		this._sleeping = false;

		this._upowerProxy = null;
		this._displaySignalId = 0;
		this._sleepSignalId = 0;
	}

	get onBattery() {
		return this._onBattery;
	}

	get screenBlanked() {
		return this._screenBlanked;
	}

	get sleeping() {
		return this._sleeping;
	}

	enable() {
		this._initUPower();
		this._initDisplayBlankWatch();
		this._initSleepWatch();
	}

	_emitChange() {
		if (this._destroyed) {
			return;
		}
		this._onChange?.({
			onBattery: this._onBattery,
			screenBlanked: this._screenBlanked,
			sleeping: this._sleeping,
		});
	}

	_initUPower() {
		Gio.DBusProxy.new_for_bus(
			Gio.BusType.SYSTEM,
			Gio.DBusProxyFlags.NONE,
			null,
			'org.freedesktop.UPower',
			'/org/freedesktop/UPower',
			'org.freedesktop.UPower',
			this._cancellable,
			(_source, res) => {
				if (this._destroyed) {
					return;
				}
				try {
					const proxy = Gio.DBusProxy.new_for_bus_finish(res);
					this._upowerProxy = proxy;
					const initial = proxy.get_cached_property('OnBattery')?.unpack() ?? false;
					if (initial !== this._onBattery) {
						this._onBattery = Boolean(initial);
						this._emitChange();
					}
					proxy.connectObject('g-properties-changed', () => {
						const next = Boolean(proxy.get_cached_property('OnBattery')?.unpack() ?? false);
						if (next !== this._onBattery) {
							this._onBattery = next;
							this._emitChange();
						}
					}, this);
				} catch (err) {
					if (!err.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
						warn('power-upower', `UPower monitor unavailable: ${err.message}`);
					}
				}
			}
		);
	}

	_initDisplayBlankWatch() {
		this._displaySignalId = Gio.DBus.session.signal_subscribe(
			'org.gnome.Mutter.DisplayConfig',
			'org.freedesktop.DBus.Properties',
			'PropertiesChanged',
			'/org/gnome/Mutter/DisplayConfig',
			null,
			Gio.DBusSignalFlags.NONE,
			(_conn, _sender, _path, _iface, _signal, params) => {
				if (this._destroyed) {
					return;
				}
				try {
					const [, changed] = params.deep_unpack();
					if (!changed || !('PowerSaveMode' in changed)) {
						return;
					}
					const rawMode = changed.PowerSaveMode?.deep_unpack
						? changed.PowerSaveMode.deep_unpack()
						: changed.PowerSaveMode;
					const mode = Number(rawMode);
					const blanked = mode !== 0;
					if (blanked !== this._screenBlanked) {
						this._screenBlanked = blanked;
						this._emitChange();
					}
				} catch {
					// Ignore malformed DBus variant
				}
			}
		);

		Gio.DBus.session.call(
			'org.gnome.Mutter.DisplayConfig',
			'/org/gnome/Mutter/DisplayConfig',
			'org.freedesktop.DBus.Properties',
			'Get',
			new GLib.Variant('(ss)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode']),
			null,
			Gio.DBusCallFlags.NONE,
			2000,
			this._cancellable,
			(conn, res) => {
				if (this._destroyed) {
					return;
				}
				try {
					const reply = conn.call_finish(res);
					const [variant] = reply.deep_unpack();
					const mode = Number(variant.deep_unpack ? variant.deep_unpack() : variant);
					const blanked = mode !== 0;
					if (blanked !== this._screenBlanked) {
						this._screenBlanked = blanked;
						this._emitChange();
					}
				} catch {
					// DisplayConfig PowerSaveMode may not be exposed in all environments
				}
			}
		);
	}

	_initSleepWatch() {
		this._sleepSignalId = Gio.DBus.system.signal_subscribe(
			'org.freedesktop.login1',
			'org.freedesktop.login1.Manager',
			'PrepareForSleep',
			'/org/freedesktop/login1',
			null,
			Gio.DBusSignalFlags.NONE,
			(_conn, _sender, _path, _iface, _signal, params) => {
				if (this._destroyed) {
					return;
				}
				try {
					const [aboutToSleep] = params.deep_unpack();
					const sleeping = Boolean(aboutToSleep);
					if (sleeping !== this._sleeping) {
						this._sleeping = sleeping;
						this._emitChange();
					}
				} catch {
					// Ignore malformed PrepareForSleep payload
				}
			}
		);
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;

		this._cancellable?.cancel();
		this._cancellable = null;

		this._upowerProxy?.disconnectObject(this);
		this._upowerProxy = null;

		if (this._displaySignalId) {
			Gio.DBus.session.signal_unsubscribe(this._displaySignalId);
			this._displaySignalId = 0;
		}
		if (this._sleepSignalId) {
			Gio.DBus.system.signal_unsubscribe(this._sleepSignalId);
			this._sleepSignalId = 0;
		}

		this._onChange = null;
	}
}
