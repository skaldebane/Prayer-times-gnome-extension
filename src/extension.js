import Gio from "gi://Gio";
import GObject from "gi://GObject";
import GLib from "gi://GLib";
import GnomeDesktop from "gi://GnomeDesktop";
import St from "gi://St";

import { Extension, gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { SettingManager } from "./setting-manager.js";
import { Menu, Indicator } from "./ui.js";
import { MawaqitClient } from "./mawaqit-client.js";
import { GeoclueService } from "./geoclue-service.js";
import { CalcPrayerTimes } from "./calc-prayer-times.js";

export default class PrayerTime extends Extension {
    enable() {
        // GNOME Shell disables and re-enables extensions when another one is disabled or uninstalled.
        // When two of those operations overlap, enable() can be called twice in a row.
        if (this._indicator) this.disable();

        this._settings = new SettingManager(this.getSettings(), this.metadata, this.reloadMain.bind(this));
        this._timeFormat = this._settings.clockFormat === "12h" ? _("%-I:%M %p") : _("%R");

        this._indicator = new Indicator(this.metadata.name);
        this._menu = new Menu(this._indicator, 0.5, St.Side.TOP, this.path, this._timeFormat);
        this._indicator.setMenu(this._menu);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 1, "center");

        this._geoclueService = null;
        this._clockSignalId = null;
        this._soundFile = null;
        this._wakeSignalId = null;
        this._cancellable = null;

        this._wallClock = new GnomeDesktop.WallClock();

        this._source = null;
        this._schedule = {
            prayers: null,
            nextPrayerI: null,
        };
        this._startMain();

        // update extension on system wake
        this._wakeSignalId = Gio.DBus.system.signal_subscribe("org.freedesktop.login1", "org.freedesktop.login1.Manager", "PrepareForSleep", "/org/freedesktop/login1", null, Gio.DBusSignalFlags.NONE, (_connection, _sender, _path, _iface, _signal, parameters) => {
            if (!parameters.recursiveUnpack()[0]) this.refreshSchedule();
        });
    }

    // Runs an async task that is abandoned, without logging, once _destroyMain() cancels it.
    // Tasks must check the cancellable after each await, before touching any state.
    _runTask(label, task) {
        const cancellable = this._cancellable;
        task(cancellable).catch((e) => {
            if (!cancellable.is_cancelled()) console.error(`[${this.metadata.name}]: ${label} error:`, e);
        });
    }

    _startMain() {
        this._cancellable = new Gio.Cancellable();
        this._runTask("Init", (cancellable) => this._init(cancellable));
    }
    async _init(cancellable) {
        this._source = this._settings.source;
        const schedule = await this._resolveCurrentPrayerContext(cancellable);
        if (cancellable.is_cancelled()) return;

        this._schedule = schedule;
        this._menu.populate(this._schedule);

        if (this._settings.isSound) this._soundFile = Gio.File.new_for_path(this.path + "/assets/audio/athan.ogg");

        this._tick();
        this._clockSignalId = this._wallClock.connect("notify::clock", () => this._tick());
    }
    async _resolveCurrentPrayerContext(cancellable) {
        const now = GLib.DateTime.new_now_local();
        const nowUsec = now.to_unix_usec();
        const cache = { mawaqitClient: null }; // cache Mawaqit prayer times for subsequent calls within this method

        const todayTimes = await this._getPrayerTimes(now, cancellable, cache);

        // before today fajr
        if (todayTimes.fajr.to_unix_usec() > nowUsec) {
            const yesterdayTimes = await this._getPrayerTimes(now.add_days(-1), cancellable, cache);
            // edge case when new day but yesterday isha hasn't passed
            if (yesterdayTimes.isha.to_unix_usec() > nowUsec) {
                const prayers = this._buildPrayerList(yesterdayTimes);
                return { prayers, nextPrayerI: prayers.length - 1 };
            }
            // otherwise next is today fajr
            return { prayers: this._buildPrayerList(todayTimes), nextPrayerI: 0 };
        }

        // after today isha
        if (nowUsec >= todayTimes.isha.to_unix_usec()) {
            return {
                prayers: this._buildPrayerList(await this._getPrayerTimes(now.add_days(1), cancellable, cache)),
                nextPrayerI: 0,
            };
        }

        // between today fajr and isha
        const prayers = this._buildPrayerList(todayTimes);
        for (let i = 1; i < prayers.length; i++) {
            if (prayers[i].time.to_unix_usec() > nowUsec) return { prayers, nextPrayerI: i };
        }
    }

    _buildPrayerList(prayerTimes) {
        const fajr = { id: "fajr", name: _("Fajr"), time: prayerTimes.fajr ?? null };
        const dhuhr = {
            id: "dhuhr",
            name: prayerTimes.dhuhr?.get_day_of_week() === 5 ? _("Jumaah") : _("Dhuhr"),
            time: prayerTimes.dhuhr ?? null,
        };
        const asr = { id: "asr", name: _("Asr"), time: prayerTimes.asr ?? null };
        const maghrib = { id: "maghrib", name: _("Maghrib"), time: prayerTimes.maghrib ?? null };
        const isha = { id: "isha", name: _("Isha"), time: prayerTimes.isha ?? null };

        if (!this._settings.isIncludeSunnah) return [fajr, dhuhr, asr, maghrib, isha];
        return [fajr, { id: "duha", name: _("Duha"), time: prayerTimes.duha ?? null }, dhuhr, asr, maghrib, isha];
    }

    async _getPrayerTimes(dateTime, cancellable, cache = { mawaqitClient: null }) {
        const ymd = dateTime.get_ymd();

        // try Mawaqit if selected
        if (this._source === "mawaqit") {
            try {
                if (!cache.mawaqitClient) cache.mawaqitClient = new MawaqitClient(this.metadata.name, this._settings.mawaqitSlug);
                return await cache.mawaqitClient.fetchPrayerTimes(ymd);
            } catch (e) {
                if (cancellable.is_cancelled()) throw e;

                const useAuto = this._settings.isFallbackAutoLocation;

                this._source = useAuto ? "auto" : "manual";

                const msg = useAuto ? _("Failed to connect to Mawaqit. Defaulting to automatic location detection: %s") : _("Failed to connect to Mawaqit. Defaulting to manual location: %s");
                Main.notify(this.metadata.name, msg.format(e.message));
            }
        }

        // try auto location if selected as a source, or if Mawaqit failed
        if (this._source === "auto") {
            try {
                if (!this._geoclueService) this._geoclueService = new GeoclueService(this.metadata.name, this.refreshSchedule.bind(this));
                await this._geoclueService.start();
                return new CalcPrayerTimes(ymd, GLib.TimeZone.new_local(), this._geoclueService.currentLocation, this._settings.calcMethod, this._settings.asrMethod, this._settings.highLatAdjustment);
            } catch (e) {
                if (cancellable.is_cancelled()) throw e;

                if (this._geoclueService) this._destroyGeoclue(); // destroy if initialised before then failed on current run
                this._source = "manual";
                Main.notify(this.metadata.name, _("Failed to find location automatically. Defaulting to manual calculations: %s").format(e.message));
            }
        }

        // final fallback (manual)
        return new CalcPrayerTimes(ymd, GLib.TimeZone.new_local(), this._settings.location, this._settings.calcMethod, this._settings.asrMethod, this._settings.highLatAdjustment);
    }

    _tick() {
        const nextPrayer = this._schedule.prayers[this._schedule.nextPrayerI];
        const diffUsec = nextPrayer.time.to_unix_usec() - GLib.get_real_time();

        // three second buffer
        if (diffUsec <= 3e6) {
            // notify prayer arrival
            const text = _("Time for %s").format(nextPrayer.name);
            this._indicator.text = text;
            if (this._settings.isNotify) Main.notify(this.metadata.name, text);
            if (this._settings.isSound) global.display.get_sound_player().play_from_file(this._soundFile, text, null);

            // shift to tomorrow / next prayer
            if (this._schedule.nextPrayerI === this._schedule.prayers.length - 1) {
                this._runTask("Advance", (cancellable) => this._advanceToNextDay(cancellable));
            } else {
                this._menu.highlightItem(++this._schedule.nextPrayerI);
            }
            return;
        }

        const minutesLeft = Math.ceil(diffUsec / 6e7);

        // prayer reminder
        if (minutesLeft === this._settings.reminder) {
            // minutesLeft will always > 0, so this._settings.reminder > 0 && ... is redundant
            const text = _("%s in %d minutes").format(nextPrayer.name, this._settings.reminder);
            this._indicator.text = text;
            if (this._settings.isNotify) Main.notify(this.metadata.name, text);
            return;
        }

        this._indicator.text =
            this._settings.displayMode === "countdown" //
                ? _("%s in %s").format(nextPrayer.name, `${String((minutesLeft / 60) | 0).padStart(2, "0")}:${String(minutesLeft % 60).padStart(2, "0")}`)
                : _("%s: %s").format(nextPrayer.name, nextPrayer.time.format(this._timeFormat));
    }
    async _advanceToNextDay(cancellable) {
        const prayerTimes = await this._getPrayerTimes(this._schedule.prayers[0].time.add_days(1), cancellable);
        if (cancellable.is_cancelled()) return;

        this._schedule = {
            prayers: this._buildPrayerList(prayerTimes),
            nextPrayerI: 0,
        };
        this._menu.update(this._schedule);
        // the next clock update replaces the "Time for ..." text, as for every other prayer
    }

    refreshSchedule() {
        this._runTask("Refresh", (cancellable) => this._refreshSchedule(cancellable));
    }
    async _refreshSchedule(cancellable) {
        const schedule = await this._resolveCurrentPrayerContext(cancellable);
        if (cancellable.is_cancelled()) return;

        this._schedule = schedule;
        this._menu.update(this._schedule);
        this._tick();
    }

    _destroyGeoclue() {
        if (this._geoclueService) {
            this._geoclueService.destroy();
            this._geoclueService = null;
        }
    }

    _destroyMain() {
        this._cancellable.cancel();

        this._indicator.text = "...";
        this._menu.clear();

        if (this._clockSignalId) {
            this._wallClock.disconnect(this._clockSignalId);
            this._clockSignalId = null;
        }

        this._destroyGeoclue();

        this._source = null;
        this._schedule = null;

        this._soundFile = null;
    }
    reloadMain() {
        this._destroyMain();
        this._startMain();
    }

    disable() {
        // may already be disabled, see enable()
        if (!this._indicator) return;

        if (this._wakeSignalId) {
            Gio.DBus.system.signal_unsubscribe(this._wakeSignalId);
            this._wakeSignalId = null;
        }

        this._destroyMain();
        this._cancellable = null;
        this._wallClock = null;

        // also destroys the menu
        this._indicator.destroy();
        this._indicator = null;
        this._menu = null;

        this._timeFormat = null;

        this._settings.destroy();
        this._settings = null;
    }
}
