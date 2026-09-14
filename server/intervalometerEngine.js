import { EventEmitter } from 'node:events';

/**
 * Drives a shooting sequence: waits out the interval, opens/closes bulb (or
 * fires a normal shutter), counts shots, stops on whichever condition fires
 * first. Emits 'update' with the full session state on every change so the
 * server can broadcast it over WebSocket.
 *
 * This has no idea which camera backend it's talking to (Mock / Sony / gphoto2)
 * — it only calls the shared interface (connect/openBulb/closeBulb/triggerShutter/
 * isReachable). That's the point: this file shouldn't need to change as the
 * backends mature.
 */
export class IntervalometerEngine extends EventEmitter {
  constructor(camera) {
    super();
    this.camera = camera;
    this.state = {
      runState: 'idle', // 'idle' | 'running' | 'stopped'
      stopReason: null,
      shotsTaken: 0,
      elapsed: 0,
    };
    this._cancelled = false;
    this._tickInterval = null;
    this._startedAt = null;
  }

  _emitUpdate() {
    this.emit('update', { ...this.state });
  }

  start(settings) {
    const error = validateSettings(settings);
    if (error) {
      this.state = { ...this.state, runState: 'stopped', stopReason: `error: ${error}` };
      this._emitUpdate();
      return;
    }

    this._cancelled = false;
    this.state = { runState: 'running', stopReason: null, shotsTaken: 0, elapsed: 0 };
    this._startedAt = Date.now();
    this._startTick();
    this._emitUpdate();

    this._runLoop(settings).catch((err) => {
      this.state = { ...this.state, runState: 'stopped', stopReason: `error: ${err.message}` };
      this._emitUpdate();
    });
  }

  stop(reason = 'userRequested') {
    this._cancelled = true;
    this._stopTick();
    if (this.state.runState === 'running') {
      this.state = { ...this.state, runState: 'stopped', stopReason: reason };
      this._emitUpdate();
    }
  }

  _startTick() {
    this._stopTick();
    this._tickInterval = setInterval(() => {
      if (!this._startedAt) return;
      this.state = { ...this.state, elapsed: (Date.now() - this._startedAt) / 1000 };
      this._emitUpdate();
    }, 200);
  }

  _stopTick() {
    if (this._tickInterval) clearInterval(this._tickInterval);
    this._tickInterval = null;
  }

  async _runLoop(settings) {
    while (!this._cancelled) {
      const reachable = await this.camera.isReachable();
      if (!reachable) {
        this.stop('cameraDisconnected');
        return;
      }

      if (settings.bulbModeEnabled) {
        await this.camera.openBulb();
        await sleep(settings.bulbDelaySeconds * 1000);
        await this.camera.closeBulb();
      } else {
        await this.camera.triggerShutter();
      }

      if (this._cancelled) return;

      const shotsTaken = this.state.shotsTaken + 1;
      this.state = { ...this.state, shotsTaken };
      this._emitUpdate();

      if (settings.stopAfterEnabled && shotsTaken >= settings.stopAfterCount) {
        this.stop('reachedShotLimit');
        return;
      }

      const intervalSeconds = settings.minutes * 60 + settings.seconds;
      const exposureSeconds = settings.bulbModeEnabled ? settings.bulbDelaySeconds : 0;
      const remaining = Math.max(0, intervalSeconds - exposureSeconds);
      if (remaining > 0) await sleep(remaining * 1000);
    }
  }
}

function validateSettings(settings) {
  if (settings.minutes === 0 && settings.seconds === 0) return 'Interval must be greater than 0 seconds.';
  if (settings.bulbModeEnabled && settings.bulbDelaySeconds <= 0) return 'Bulb delay must be greater than 0 seconds.';
  if (settings.bulbModeEnabled && settings.bulbDelaySeconds >= settings.minutes * 60 + settings.seconds) {
    return 'Bulb delay must be shorter than the interval.';
  }
  if (settings.stopAfterEnabled && settings.stopAfterCount <= 0) return 'Stop-after count must be greater than 0.';
  return null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
