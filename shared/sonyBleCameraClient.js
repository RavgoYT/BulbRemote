import { Emitter } from './emitter.js';
import { bytesToHex, hexToBytes } from './bytes.js';
import {
  REMOTE_SERVICE, COMMAND_CHARACTERISTIC, STATUS_CHARACTERISTIC, Command, parseStatus, parseSonyAdvert,
} from './sonyBleProtocol.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const BULB_STYLES = ['toggle', 'hold'];

const NOT_FIRED_REASONS = 'Common causes: autofocus couldn\'t lock (use manual focus, especially at night or with the lens cap on); '
  + 'the camera is still busy with the previous frame (Long Exposure NR runs as long as the exposure, and big RAW files take a moment to write); '
  + 'for bulb, the camera must be in M with shutter speed BULB and BULB Timer off.';

/** An error after which the shutter is known to be closed — safe to continue after fixing settings. */
function closedByCameraError(message) {
  const err = new Error(message);
  err.shutterClosed = true;
  return err;
}

const NORMAL_PHOTO_MESSAGE = 'The camera took a normal photo instead of opening a bulb exposure. Set the shutter speed to BULB (mode M).';

const COMMAND_NAMES = {
  '0107': 'half press', '0109': 'full press', '0108': 'full release', '0106': 'half release',
};

const DEFAULT_TIMING = {
  scanMs: 5000,
  interCommandMs: 10, // freemote leaves 10 ms between releases
  focusWaitMs: 3000, // after the half press, how long autofocus gets to lock (freemote uses 3 s)
  shutterConfirmMs: 3000, // after the full press, how long to wait for "shutter open"
  connectAttempts: 3,
  connectRetryMs: 1500,
  normalPhotoMaxMs: 1500, // camera closing a "bulb" sooner than this = it took a normal photo
};

function focusNotLockedError(ms) {
  // skippable: nothing was exposed, so an intervalometer may move on to the next frame.
  return Object.assign(closedByCameraError(
    `Autofocus couldn't lock within ${ms / 1000} s, so BulbRemote didn't press the shutter (nothing was exposed). `
    + 'For night shots and timelapses switch to manual focus (MF), or give the camera something to focus on.',
  ), { skippable: true, code: 'FOCUS_NOT_LOCKED' });
}

/**
 * Sony camera over Bluetooth LE — implements the same interface as the other
 * backends (connect / disconnect / triggerShutter / openBulb / closeBulb /
 * isReachable), so the intervalometer engine doesn't change.
 *
 * Camera requirements (see README "Bluetooth"):
 *   Bluetooth Function On, Bluetooth Rmt Ctrl On, paired once via the
 *   camera's Pairing screen; mode M with shutter speed BULB for bulb shots,
 *   BULB Timer off.
 *
 * BULB. Two sources (freemote issue #6 on an a7C, and alpharemote's bulb
 * timer) say a remote bulb exposure is a *click to open, click again to
 * close* — holding the button down doesn't end it. That's the default
 * ('toggle'). 'hold' (press to open, release to close) is available because
 * this hasn't been confirmed on the a7CR; --bulb-style=hold switches it.
 *
 * Safety. With toggle-style bulb, blindly repeating a click can re-open the
 * shutter, so this tracks exactly which buttons the camera has seen pressed:
 *   - an exposure counts as toggled the moment FULL_DOWN is acknowledged;
 *   - buttons whose release didn't go through are released first, before
 *     anything else, on every later command;
 *   - closeBulb() retried after a partial failure only finishes releasing,
 *     it never clicks again.
 * All writes go through one queue, so press/release pairs never interleave.
 */
export class SonyBleCameraClient extends Emitter {
  constructor({ transport, bulbStyle = 'toggle', timing = {}, log = console } = {}) {
    super();
    if (!transport) throw new Error('SonyBleCameraClient needs a transport');
    if (!BULB_STYLES.includes(bulbStyle)) throw new Error(`bulbStyle must be one of ${BULB_STYLES.join(', ')}`);
    this.transport = transport;
    this.bulbStyle = bulbStyle;
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.log = log;
    this.displayName = 'Sony camera (Bluetooth)';

    this.address = null;
    this.connected = false;
    this.status = { focus: null, shutter: null, recording: null };
    this.buttonsDown = new Set(); // 'half' | 'full' — pressed and not yet confirmed released
    this.bulbOpen = false;
    this.bulbUncertain = false; // a toggle press whose effect we can't know
    this.bulbUncertainReason = null;
    this.openedAt = null;
    this.bulbEndedEarly = null; // { afterMs } when the camera closed an exposure itself
    this._closing = false;
    this.writeLatencyMs = 50; // smoothed write round-trip; refined as writes happen
    this._queue = Promise.resolve();

    transport.on('notify', (message) => this._onNotify(message));
    transport.on('connection', ({ connected }) => {
      if (!connected && this.connected) {
        this.connected = false;
        this.emit('disconnected');
      }
    });
    transport.on('pairing', () => this.emit('pairing'));
    transport.on('exit', () => { this.connected = false; });
  }

  // ── Discovery ────────────────────────────────────────────────────────────

  /** Sony cameras in range, strongest signal first. */
  async discover(durationMs = this.timing.scanMs) {
    const found = new Map();
    await this.transport.scan(durationMs, (advert) => {
      const sony = parseSonyAdvert(advert.manufacturerData);
      if (!sony) return;
      const previous = found.get(advert.address);
      found.set(advert.address, {
        host: advert.address,
        name: advert.name || previous?.name || 'Sony camera',
        rssi: advert.rssi,
        ...sony,
      });
    });
    return [...found.values()].sort((a, b) => b.rssi - a.rssi);
  }

  // ── Connection ───────────────────────────────────────────────────────────

  async connect({ host } = {}) {
    let address = normalizeAddress(host);
    let name = null;
    if (host && !address) throw new Error('Enter the camera\'s Bluetooth address (12 hex digits), or leave it empty to search.');

    if (!address && typeof this.transport.chooseDevice === 'function') {
      // Browsers can't scan in the background: the user picks from the browser's list.
      const picked = await this.transport.chooseDevice();
      address = picked.address;
      name = picked.name;
    } else if (!address) {
      const cameras = await this.discover();
      if (cameras.length === 0) {
        throw new Error('No Sony camera found over Bluetooth. On the camera turn on Bluetooth Function and Bluetooth Rmt Ctrl; the first time, also open the Pairing screen. Then try again.');
      }
      const pick = cameras.find((c) => c.pairingEnabled) || cameras[0];
      address = pick.host;
      name = pick.name;
    }

    // Windows sometimes reports a freshly (re)connected camera as
    // "Unreachable" on the first service read; the next attempt a moment
    // later works (seen on an a7CR right after a previous session ended).
    let result;
    for (let attempt = 1; ; attempt++) {
      try {
        result = await this.transport.connect(address);
        await this.transport.subscribe(REMOTE_SERVICE, STATUS_CHARACTERISTIC);
        break;
      } catch (err) {
        // Windows: "Unreachable"; Web Bluetooth: "GATT Server is disconnected" /
        // "GATT operation failed for unknown reason" on a first attempt.
        const transient = /unreachable|not connected|disconnected|timed out|unknown reason/i.test(err.message);
        if (!transient || attempt >= this.timing.connectAttempts) throw err;
        this._trace(`connect attempt ${attempt} failed (${err.message}) — retrying`);
        await wait(this.timing.connectRetryMs);
      }
    }
    this.address = address;

    this.connected = true;
    this.status = { focus: null, shutter: null, recording: null };
    this.buttonsDown.clear();
    this.bulbOpen = false;
    this.bulbUncertain = false;
    this.bulbUncertainReason = null;
    this.openedAt = null;
    this.bulbEndedEarly = null;
    this.displayName = result.name || name || 'Sony camera (Bluetooth)';
  }

  async disconnect() {
    if (this.connected) {
      await this._enqueue(() => this._releaseStuckButtons()).catch(() => {});
    }
    this.connected = false;
    await this.transport.disconnect();
  }

  isReachable() {
    return this.connected;
  }

  // ── Shooting ─────────────────────────────────────────────────────────────

  /** One photo at the camera's own shutter speed. */
  triggerShutter() {
    return this._enqueue(async () => {
      this._requireConnected();
      await this._releaseStuckButtons();
      this._trace('photo');
      const { confirmed } = await this._click({ confirm: true });
      if (!confirmed) {
        throw new Error(`The camera didn't take the picture. ${NOT_FIRED_REASONS}`);
      }
    });
  }

  /**
   * Opens a bulb exposure. Resolves { openedAt } — when the camera
   * acknowledged the press that opened it — so the engine can time the
   * exposure from that moment.
   */
  openBulb() {
    return this._enqueue(async () => {
      this._requireConnected();
      await this._releaseStuckButtons();
      if (this.bulbOpen) throw new Error('A bulb exposure is already open.');
      this._trace(`bulb open (${this.bulbStyle})`);

      if (this.bulbStyle === 'hold') {
        const focusReport = this._waitForFocusReport();
        await this._press('half', Command.HALF_DOWN);
        try {
          await this._requireFocus(focusReport);
        } catch (err) {
          await this._releaseStuckButtons();
          throw err;
        }
        const shutterOpened = this._waitForShutter(true);
        await this._press('full', Command.FULL_DOWN);
        const openedAt = Date.now();
        // Releasing is always safe in hold style, so count it as open either way.
        this.bulbOpen = true;
        this.openedAt = openedAt;
        if (!(await shutterOpened)) {
          throw new Error(`The camera didn't open the shutter. ${NOT_FIRED_REASONS}`);
        }
        return { openedAt };
      }

      const { confirmed, pressedAt } = await this._click({
        confirm: true,
        onAmbiguous: () => this._markUncertain('lost contact with the camera while pressing the shutter'),
      });
      if (!confirmed) {
        // The press went through but the camera never said the shutter
        // opened. It may have opened anyway (then another click closes it)
        // or not (then another click would OPEN an exposure). Unknown — so
        // closeBulb() will refuse to click rather than guess.
        this._markUncertain("the camera didn't confirm the shutter opened");
        throw new Error(`The camera didn't open the shutter. ${NOT_FIRED_REASONS}`);
      }
      if (this.status.shutter === false) {
        // "Open" was followed straight away by "closed": the camera took a
        // normal photo at its own shutter speed. Nothing is open — and
        // pressing again would just take another photo.
        this._trace('camera closed the shutter by itself right away — not in BULB');
        throw closedByCameraError(NORMAL_PHOTO_MESSAGE);
      }
      this.bulbOpen = true;
      this.openedAt = pressedAt;
      return { openedAt: pressedAt };
    });
  }

  closeBulb() {
    return this._enqueue(async () => {
      if (this.bulbUncertain) {
        await this._releaseStuckButtons().catch(() => {});
        const err = new Error(
          `BulbRemote didn't press the shutter again because ${this.bulbUncertainReason}: another press could start an exposure instead of ending it. `
          + 'Check the camera — end any running exposure on the camera itself — then reconnect to continue.',
        );
        err.retryable = false;
        throw err;
      }
      if (this.bulbEndedEarly) {
        const { afterMs } = this.bulbEndedEarly;
        this.bulbEndedEarly = null;
        await this._releaseStuckButtons().catch(() => {});
        // A close within moments of opening is the same "normal photo" case
        // as above, whose report just arrived a little later.
        throw closedByCameraError(afterMs < this.timing.normalPhotoMaxMs
          ? NORMAL_PHOTO_MESSAGE
          : `The camera ended the exposure by itself after ${(afterMs / 1000).toFixed(1)} s, before BulbRemote closed it. `
            + 'Set the shutter speed to BULB and turn BULB Timer off.');
      }
      if (!this.bulbOpen) {
        // Nothing open — but a previous close may have been cut off after the
        // toggle registered. Finish releasing; never click again.
        await this._releaseStuckButtons();
        return;
      }
      this._requireConnected();
      this._trace('bulb close');
      this._closing = true;
      try {
        if (this.bulbStyle === 'hold') {
          await this._release('full', Command.FULL_UP);
          this.bulbOpen = false;
          this._traceExposure(Date.now());
          await this._release('half', Command.HALF_UP);
          return;
        }

        await this._releaseStuckButtons();
        const { confirmed } = await this._click({
          confirm: true,
          confirmState: false, // wait for "shutter closed"
          waitForFocus: false, // an open exposure ends on the press; no focusing involved
          onToggled: (at) => { this.bulbOpen = false; this._traceExposure(at); },
          onAmbiguous: () => { this.bulbOpen = false; this._markUncertain('lost contact with the camera while closing the exposure'); },
        });
        if (!confirmed) {
          // Observed on an a7CR: "closed" arrives within ~60 ms of the press.
          // Without it the exposure may still be running; pressing again
          // could just as well re-open it.
          this._markUncertain("the camera didn't confirm the exposure ended");
          const err = new Error("The camera didn't confirm the exposure ended. BulbRemote won't press the shutter again (that could start a new exposure). Check the camera and end the exposure there if it's still running, then reconnect.");
          err.retryable = false;
          throw err;
        }
      } finally {
        this._closing = false;
      }
    });
  }

  /**
   * How long before the intended end of an exposure the engine should start
   * closing, so the close press lands on time: in toggle style a close is
   * two writes (half + full press), in hold style one release.
   */
  get bulbCloseLeadMs() {
    const perWrite = this.writeLatencyMs + (this.timing.interCommandMs || 0);
    return Math.round(this.bulbStyle === 'hold' ? perWrite : perWrite * 2);
  }

  // ── Internals ────────────────────────────────────────────────────────────

  /**
   * half down → full down → full up → half up. Resolves true if the camera
   * reported the shutter active. `onToggled` runs as soon as FULL_DOWN is
   * acknowledged — the point at which the camera has acted. Releases are
   * always attempted, even if something fails in between.
   */
  async _click({ confirm, confirmState = true, waitForFocus = confirm, onToggled, onAmbiguous }) {
    let shutterOpened = Promise.resolve(false);
    try {
      // Listen before pressing: the report can beat the write acknowledgement.
      const focusReport = waitForFocus ? this._waitForFocusReport() : null;
      await this._press('half', Command.HALF_DOWN);
      if (focusReport) await this._requireFocus(focusReport);
      if (confirm) shutterOpened = this._waitForShutter(confirmState);
      try {
        await this._press('full', Command.FULL_DOWN);
      } catch (err) {
        // The write may have reached the camera even though the ack didn't
        // come back — we can't tell whether it acted.
        onAmbiguous?.();
        throw err;
      }
      const pressedAt = Date.now();
      onToggled?.(pressedAt);
      const confirmed = confirm ? await shutterOpened : true;
      const what = confirmState ? 'shutter-open' : 'shutter-closed';
      if (confirm) this._trace(confirmed ? `camera confirmed ${confirmState ? 'shutter open' : 'exposure ended'}` : `no ${what} report within ${this.timing.shutterConfirmMs} ms`);
      return { confirmed, pressedAt };
    } finally {
      await this._releaseStuckButtons();
    }
  }

  _markUncertain(reason) {
    this.bulbUncertain = true;
    this.bulbUncertainReason = reason;
    this._trace(`shutter state unknown: ${reason}`);
  }

  _traceExposure(closedAt) {
    if (this.openedAt) this._trace(`exposure ≈ ${((closedAt - this.openedAt) / 1000).toFixed(2)} s (open press → close press, as acknowledged)`);
    this.openedAt = null;
  }

  _trace(text) {
    this.emit('trace', { at: Date.now(), text });
  }

  async _press(button, bytes) {
    this.buttonsDown.add(button); // assume pressed even if the ack is lost
    await this._write(bytes);
  }

  async _release(button, bytes) {
    await this._write(bytes);
    this.buttonsDown.delete(button);
  }

  /** Full before half, matching every reference implementation. */
  async _releaseStuckButtons() {
    if (this.buttonsDown.has('full')) await this._release('full', Command.FULL_UP);
    if (this.buttonsDown.has('half')) await this._release('half', Command.HALF_UP);
  }

  async _write(bytes) {
    const started = Date.now();
    await this.transport.write(REMOTE_SERVICE, COMMAND_CHARACTERISTIC, bytes);
    const took = Date.now() - started;
    // Smoothed round-trip time of one write, used for bulbCloseLeadMs. The
    // first write after connecting is a warm-up outlier (~590 ms on an a7CR
    // vs ~100 ms after); capping samples keeps it from shortening the first
    // exposure.
    this.writeLatencyMs = this.writeLatencyMs * 0.7 + Math.min(took, 250) * 0.3;
    this._trace(`→ ${COMMAND_NAMES[bytesToHex(bytes)] || bytesToHex(bytes)} (${took} ms)`);
    if (this.timing.interCommandMs) await wait(this.timing.interCommandMs);
  }

  /**
   * The first focus report after a half press — 'locked', 'manual' or
   * 'timeout'. Observed on an a7CR:
   *   autofocus:     no report until focus locks (0.1–1.5 s), then focus:true;
   *                  a full press sent before that is silently dropped;
   *   manual focus:  focus:false straight away, and the shutter fires.
   * So `false` as the first report means "not autofocusing — go ahead", and
   * no report at all means autofocus is still hunting.
   */
  _waitForFocusReport() {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.off('status', onStatus); resolve('timeout'); }, this.timing.focusWaitMs);
      const onStatus = (change) => {
        if (typeof change.focus !== 'boolean') return;
        clearTimeout(timer);
        this.off('status', onStatus);
        resolve(change.focus ? 'locked' : 'manual');
      };
      this.on('status', onStatus);
    });
  }

  async _requireFocus(focusReport) {
    const focus = await focusReport;
    if (focus === 'timeout') {
      this._trace(`no focus report within ${this.timing.focusWaitMs} ms — not pressing fully`);
      throw focusNotLockedError(this.timing.focusWaitMs);
    }
    this._trace(focus === 'locked' ? 'focus locked' : 'camera reports no autofocus (manual focus) — pressing');
  }

  /** Waits for a fresh notification (not a remembered state) saying the shutter is `active`. */
  _waitForShutter(active) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.off('status', onStatus); resolve(false); }, this.timing.shutterConfirmMs);
      const onStatus = (change) => {
        if (change.shutter !== active) return;
        clearTimeout(timer);
        this.off('status', onStatus);
        resolve(true);
      };
      this.on('status', onStatus);
    });
  }

  _onNotify({ data }) {
    const change = parseStatus(hexToBytes(data));
    this._trace(`← camera ${change ? JSON.stringify(change) : `unrecognised ${data}`}`);
    if (!change) return;
    // Verified on an a7CR: in BULB the camera reports "shutter closed" only
    // when the exposure really ends. So "closed" while we hold an exposure
    // open (and aren't closing it) means the camera ended it by itself.
    if (change.shutter === false && this.bulbOpen && !this._closing) {
      this.bulbOpen = false;
      this.bulbEndedEarly = { afterMs: this.openedAt ? Date.now() - this.openedAt : 0 };
      this.openedAt = null;
      this._trace('camera ended the exposure by itself');
    }
    this.status = { ...this.status, ...change };
    this.emit('status', change);
  }

  _requireConnected() {
    if (!this.connected) throw new Error('Not connected');
  }

  _enqueue(task) {
    const run = this._queue.then(task, task);
    this._queue = run.catch(() => {});
    return run;
  }
}

/** "AA:BB:CC:DD:EE:FF", "aabbccddeeff" → "AABBCCDDEEFF"; anything else → null. */
export function normalizeAddress(host) {
  if (typeof host !== 'string') return null;
  const hex = host.replace(/[:\-\s]/g, '').toUpperCase();
  return /^[0-9A-F]{12}$/.test(hex) ? hex : null;
}
