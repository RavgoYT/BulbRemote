import { EventEmitter } from 'node:events';
import {
  REMOTE_SERVICE, COMMAND_CHARACTERISTIC, STATUS_CHARACTERISTIC, Command, parseStatus, parseSonyAdvert,
} from './sonyBleProtocol.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const BULB_STYLES = ['toggle', 'hold'];

const NOT_FIRED_REASONS = 'Common causes: autofocus couldn\'t lock (use manual focus, especially at night or with the lens cap on); '
  + 'the camera is still busy with the previous frame (Long Exposure NR runs as long as the exposure, and big RAW files take a moment to write); '
  + 'for bulb, the camera must be in M with shutter speed BULB and BULB Timer off.';

const COMMAND_NAMES = {
  '0107': 'half press', '0109': 'full press', '0108': 'full release', '0106': 'half release',
};

const DEFAULT_TIMING = {
  scanMs: 5000,
  interCommandMs: 10, // freemote leaves 10 ms between releases
  shutterConfirmMs: 3000, // time to wait for "shutter active" (covers autofocus)
};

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
export class SonyBleCameraClient extends EventEmitter {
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

    if (!address) {
      const cameras = await this.discover();
      if (cameras.length === 0) {
        throw new Error('No Sony camera found over Bluetooth. On the camera turn on Bluetooth Function and Bluetooth Rmt Ctrl; the first time, also open the Pairing screen. Then try again.');
      }
      const pick = cameras.find((c) => c.pairingEnabled) || cameras[0];
      address = pick.host;
      name = pick.name;
    }

    const result = await this.transport.connect(address);
    this.address = address;
    await this.transport.subscribe(REMOTE_SERVICE, STATUS_CHARACTERISTIC);

    this.connected = true;
    this.status = { focus: null, shutter: null, recording: null };
    this.buttonsDown.clear();
    this.bulbOpen = false;
    this.bulbUncertain = false;
    this.bulbUncertainReason = null;
    this.openedAt = null;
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
        await this._press('half', Command.HALF_DOWN);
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
      if (!this.bulbOpen) {
        // Nothing open — but a previous close may have been cut off after the
        // toggle registered. Finish releasing; never click again.
        await this._releaseStuckButtons();
        return;
      }
      this._requireConnected();
      this._trace('bulb close');

      if (this.bulbStyle === 'hold') {
        await this._release('full', Command.FULL_UP);
        this.bulbOpen = false;
        this._traceExposure(Date.now());
        await this._release('half', Command.HALF_UP);
        return;
      }

      await this._releaseStuckButtons();
      await this._click({
        confirm: false,
        onToggled: (at) => { this.bulbOpen = false; this._traceExposure(at); },
        onAmbiguous: () => { this.bulbOpen = false; this._markUncertain('lost contact with the camera while closing the exposure'); },
      });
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
  async _click({ confirm, onToggled, onAmbiguous }) {
    let shutterOpened = Promise.resolve(false);
    try {
      await this._press('half', Command.HALF_DOWN);
      if (confirm) shutterOpened = this._waitForShutter(true);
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
      if (confirm) this._trace(confirmed ? 'camera confirmed shutter open' : `no shutter-open report within ${this.timing.shutterConfirmMs} ms`);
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
    // Smoothed round-trip time of one write, used for bulbCloseLeadMs.
    this.writeLatencyMs = this.writeLatencyMs * 0.7 + took * 0.3;
    this._trace(`→ ${COMMAND_NAMES[Buffer.from(bytes).toString('hex')] || Buffer.from(bytes).toString('hex')} (${took} ms)`);
    if (this.timing.interCommandMs) await wait(this.timing.interCommandMs);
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
    const change = parseStatus(Buffer.from(data, 'hex'));
    this._trace(`← camera ${change ? JSON.stringify(change) : `unrecognised ${data}`}`);
    if (!change) return;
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
