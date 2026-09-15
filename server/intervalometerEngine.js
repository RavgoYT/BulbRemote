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
 *
 * Safety rules this file guarantees, because it drives real hardware:
 *   - Only one run loop is ever live. Each start() gets a run id; a loop from
 *     an earlier run exits the moment it notices it's stale.
 *   - Every way a run ends goes through _finish(), which stops the ticker.
 *   - If openBulb() was sent, closeBulb() is attempted (with retries) no
 *     matter how the exposure ends — stop, error, or disconnect.
 *
 * Timing model: the interval is the *gap* after each shot — the next shot
 * starts `gapSeconds` after the previous one ended (after the bulb closed, or
 * after the camera confirmed a normal photo). Exposure + gap can therefore
 * never conflict, and every shot gets the same breathing room for the camera
 * to write the file.
 */

export const LIMITS = {
  maxExposureMinutes: 59,
  maxExposureSeconds: 59,
  minGapSeconds: 1, // Sony bodies miss the next press with no pause at all
  maxGapSeconds: 3600,
  maxStopAfterCount: 100000,
  // In "skip" mode, give up after this many skipped frames in a row (lens cap
  // on, fogged lens, pitch dark) rather than skipping all night.
  maxConsecutiveSkips: 5,
};

export const FOCUS_FAIL_MODES = ['stop', 'skip'];

const CLOSE_BULB_ATTEMPTS = 3;
const CLOSE_BULB_RETRY_MS = 500;
const TICK_MS = 200;

export class IntervalometerEngine extends EventEmitter {
  /**
   * @param camera  any backend implementing the shared interface
   * @param opts.secondMs  real milliseconds per "second" of settings — only
   *        tests change this, so a 1 s interval can run in 50 ms.
   */
  constructor(camera, { closeBulbRetryMs = CLOSE_BULB_RETRY_MS, secondMs = 1000 } = {}) {
    super();
    this.camera = camera;
    this.closeBulbRetryMs = closeBulbRetryMs;
    this.secondMs = secondMs;
    this.state = {
      runState: 'idle', // 'idle' | 'running' | 'stopped'
      stopReason: null,
      shotsTaken: 0,
      shotsSkipped: 0, // frames skipped because the camera couldn't take them (skip mode)
      lastSkipReason: null,
      elapsed: 0,
      startedAt: null,
      nextShotAt: null, // epoch ms of the next scheduled shot, while running
      exposing: false, // bulb currently open
      settings: null, // the validated settings of the current/last run
    };
    this._runId = 0;
    this._tickInterval = null;
    this._wake = null; // resolves the current interruptible sleep
    this._bulbOpen = false;
    this._loopDone = Promise.resolve();
  }

  get isRunning() {
    return this.state.runState === 'running';
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('update', { ...this.state });
  }

  /**
   * Starts a run. Returns { ok: true, settings } or { ok: false, error }
   * instead of throwing, so the HTTP layer can report it directly.
   */
  start(rawSettings) {
    if (this.isRunning) return { ok: false, error: 'A shoot is already running. Stop it first.' };
    if (this._bulbOpen) {
      return { ok: false, error: "The last exposure wasn't confirmed closed. Check the camera, then reconnect it to continue." };
    }

    const { settings, error } = validateSettings(rawSettings);
    if (error) return { ok: false, error };

    const runId = ++this._runId;
    const startedAt = Date.now();
    this._set({
      runState: 'running',
      stopReason: null,
      shotsTaken: 0,
      shotsSkipped: 0,
      lastSkipReason: null,
      elapsed: 0,
      startedAt,
      nextShotAt: startedAt,
      exposing: false,
      settings,
    });
    this._startTick(startedAt);

    this._loopDone = this._runLoop(runId, settings).catch((err) => {
      if (runId === this._runId) this._finish(`error: ${err.message}`);
      // A stuck-open shutter must be reported even if the user already
      // pressed stop (which made this loop stale).
      else if (err.bulbStuck) this._set({ stopReason: `error: ${err.message}` });
    });
    return { ok: true, settings };
  }

  /** Stops the run. Resolves once any open bulb has been closed. */
  async stop(reason = 'userRequested') {
    if (this.isRunning) this._finish(reason);
    await this._loopDone;
  }

  /**
   * Best-effort "make the camera safe" for crashes and shutdown: ends the run
   * and closes the bulb if it's open, without waiting on the loop.
   */
  async emergencyStop(reason = 'serverShutdown') {
    if (this.isRunning) this._finish(reason);
    if (this._bulbOpen) await this._closeBulbWithRetry().catch(() => {});
  }

  /** A fresh camera session means no exposure from the old one is pending. */
  cameraReconnected() {
    if (!this.isRunning) this._bulbOpen = false;
  }

  _finish(reason) {
    this._runId++; // invalidates the live loop
    this._stopTick();
    this._wake?.();
    this._set({ runState: 'stopped', stopReason: reason, nextShotAt: null });
  }

  _startTick(startedAt) {
    this._stopTick();
    this._tickInterval = setInterval(() => {
      this._set({ elapsed: (Date.now() - startedAt) / this.secondMs });
    }, TICK_MS);
  }

  _stopTick() {
    if (this._tickInterval) clearInterval(this._tickInterval);
    this._tickInterval = null;
  }

  /** Sleep that stop() can cut short. Resolves true if it slept the full time. */
  _sleep(ms) {
    if (ms <= 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this._wake = null; resolve(true); }, ms);
      this._wake = () => { clearTimeout(timer); this._wake = null; resolve(false); };
    });
  }

  async _closeBulbWithRetry() {
    let lastError;
    for (let attempt = 1; attempt <= CLOSE_BULB_ATTEMPTS; attempt++) {
      try {
        await this.camera.closeBulb();
        this._bulbOpen = false;
        return;
      } catch (err) {
        // A backend can say retrying is unsafe (e.g. a toggle-style remote,
        // where another press could open the shutter instead of closing it).
        if (err.retryable === false || err.shutterClosed) throw err;
        lastError = err;
        if (attempt < CLOSE_BULB_ATTEMPTS) await wait(this.closeBulbRetryMs);
      }
    }
    throw new Error(`Could not close bulb after ${CLOSE_BULB_ATTEMPTS} attempts (${lastError.message}). Check the camera — the shutter may still be open.`);
  }

  async _takeShot(runId, settings) {
    if (!settings.bulbModeEnabled) {
      await this.camera.triggerShutter();
      return;
    }
    this._bulbOpen = true; // set before the call: a timeout may still have opened it
    let exposureError = null;
    try {
      // Backends may report when the shutter really opened and how long a
      // close takes to reach the camera; time the exposure from those so
      // command latency doesn't lengthen it.
      const opened = await this.camera.openBulb();
      const openedAt = typeof opened?.openedAt === 'number' ? opened.openedAt : Date.now();
      const closeLeadMs = Number.isFinite(this.camera.bulbCloseLeadMs) ? this.camera.bulbCloseLeadMs : 0;
      if (runId === this._runId) this._set({ exposing: true });
      await this._sleep(openedAt + settings.exposureTotalSeconds * this.secondMs - closeLeadMs - Date.now());
    } catch (err) {
      exposureError = err;
    }

    try {
      await this._closeBulbWithRetry();
    } catch (closeError) {
      // The backend knows the shutter is closed (e.g. the camera ended the
      // exposure itself) — report it, but it's not a stuck shutter.
      if (closeError.shutterClosed) {
        this._bulbOpen = false;
        throw closeError;
      }
      closeError.bulbStuck = true;
      if (exposureError) {
        closeError.message = closeError.retryable === false
          ? `${exposureError.message} ${closeError.message}`
          : `${exposureError.message} — and then: ${closeError.message}`;
      }
      throw closeError;
    } finally {
      if (this.state.exposing) this._set({ exposing: false });
    }
    if (exposureError) throw exposureError;
  }

  async _runLoop(runId, settings) {
    const gapMs = settings.gapSeconds * this.secondMs;
    const live = () => runId === this._runId;
    let consecutiveSkips = 0;

    while (live()) {
      const reachable = await this.camera.isReachable();
      if (!live()) return;
      if (!reachable) {
        this._finish('cameraDisconnected');
        return;
      }

      try {
        await this._takeShot(runId, settings);
      } catch (err) {
        // Only errors the backend marks as skippable (nothing was exposed and
        // the shutter is known closed, e.g. autofocus couldn't lock), and only
        // when the user chose to skip. Everything else ends the run.
        if (!(err.skippable && settings.onFocusFail === 'skip') || !live()) throw err;
        consecutiveSkips++;
        this._set({ shotsSkipped: this.state.shotsSkipped + 1, lastSkipReason: err.message });
        if (consecutiveSkips >= LIMITS.maxConsecutiveSkips) {
          throw new Error(`${consecutiveSkips} frames in a row couldn't be taken, so the shoot stopped. Last reason: ${err.message}`);
        }
        const nextShotAt = Date.now() + gapMs;
        this._set({ nextShotAt });
        await this._sleep(nextShotAt - Date.now());
        continue;
      }
      if (!live()) return;
      consecutiveSkips = 0;

      const shotsTaken = this.state.shotsTaken + 1;
      this._set({ shotsTaken });

      if (settings.stopAfterEnabled && shotsTaken >= settings.stopAfterCount) {
        this._finish('reachedShotLimit');
        return;
      }

      // The gap runs from the end of this shot.
      const nextShotAt = Date.now() + gapMs;
      this._set({ nextShotAt });
      await this._sleep(nextShotAt - Date.now());
    }
  }
}

/**
 * Checks and normalizes settings from an untrusted source (the HTTP body).
 * Returns { settings } or { error }. Never lets a missing, negative, NaN or
 * non-integer value through — those used to produce a zero-length interval,
 * i.e. firing the shutter as fast as the camera allows.
 */
export function validateSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Settings are missing.' };

  const int = (key, label, min, max) => {
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isInteger(value)) return { error: `${label} must be a whole number.` };
    if (value < min || value > max) return { error: `${label} must be between ${min} and ${max}.` };
    return { value };
  };
  const bool = (key) => raw[key] === true;

  const gap = int('gapSeconds', 'Interval', LIMITS.minGapSeconds, LIMITS.maxGapSeconds);
  if (gap.error) return gap;

  const settings = {
    bulbModeEnabled: bool('bulbModeEnabled'),
    exposureMinutes: 0,
    exposureSeconds: 0,
    exposureTotalSeconds: 0,
    gapSeconds: gap.value,
    stopAfterEnabled: bool('stopAfterEnabled'),
    stopAfterCount: 0,
    soundAlarmOnDisconnect: bool('soundAlarmOnDisconnect'),
    onFocusFail: FOCUS_FAIL_MODES.includes(raw.onFocusFail) ? raw.onFocusFail : 'stop',
  };

  if (settings.bulbModeEnabled) {
    const minutes = int('exposureMinutes', 'Exposure minutes', 0, LIMITS.maxExposureMinutes);
    if (minutes.error) return minutes;
    const seconds = int('exposureSeconds', 'Exposure seconds', 0, LIMITS.maxExposureSeconds);
    if (seconds.error) return seconds;
    const total = minutes.value * 60 + seconds.value;
    if (total <= 0) return { error: 'BULB exposure must be at least 1 second.' };
    Object.assign(settings, { exposureMinutes: minutes.value, exposureSeconds: seconds.value, exposureTotalSeconds: total });
  }

  if (settings.stopAfterEnabled) {
    const count = int('stopAfterCount', 'Stop-after count', 1, LIMITS.maxStopAfterCount);
    if (count.error) return count;
    settings.stopAfterCount = count.value;
  }

  return { settings };
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
