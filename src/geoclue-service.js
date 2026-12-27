import Gio from "gi://Gio";
import Geoclue from "gi://Geoclue";
import GObject from "gi://GObject";

export class GeoclueService {
    constructor(extensionId, refreshSchedule) {
        this._extensionId = extensionId;
        this._refreshScheduleMain = refreshSchedule;

        this._geoclueProxy = null;
        this._signalId = null;
        this.currentLocation = null;
        this._startPromise = null;
        this._cancellable = new Gio.Cancellable();
    }

    start() {
        if (this._startPromise) return this._startPromise;

        this._startPromise = new Promise((resolve, reject) => {
            Geoclue.Simple.new_with_thresholds(this._extensionId, Geoclue.AccuracyLevel.NEIGHBORHOOD, 600, 5000, this._cancellable, (source, result) => {
                try {
                    const geoclueProxy = Geoclue.Simple.new_with_thresholds_finish(result);
                    // destroy() may have run after the request completed but before this callback
                    this._cancellable.set_error_if_cancelled();
                    this._geoclueProxy = geoclueProxy;

                    const location = this._geoclueProxy.get_location();
                    this.currentLocation = { latitude: location.latitude, longitude: location.longitude };

                    this._signalId = this._geoclueProxy.connect("notify::location", (service) => {
                        const newLocation = service.get_location();
                        this.currentLocation = { latitude: newLocation.latitude, longitude: newLocation.longitude };
                        this._refreshScheduleMain();
                    });

                    resolve(this.currentLocation);
                } catch (e) {
                    this._startPromise = null;
                    reject(e);
                }
            });
        });
        return this._startPromise;
    }

    destroy() {
        this._cancellable.cancel();
        if (this._geoclueProxy) {
            if (this._signalId) {
                this._geoclueProxy.disconnect(this._signalId);
                this._signalId = null;
            }
            this._geoclueProxy = null;
        }
        this.currentLocation = null;
        this._startPromise = null;
    }
}
