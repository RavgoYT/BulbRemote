import { EventEmitter } from 'node:events';
import {
  REMOTE_SERVICE, COMMAND_CHARACTERISTIC, STATUS_CHARACTERISTIC, Command, parseStatus, parseSonyAdvert,
} from './sonyBleProtocol.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const BULB_STYLES = ['toggle', 'hold'];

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
    this.bulbUncertain = false; // a toggle click was sent but not acknowledged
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
      const opened = await this._click({ confirm: true });
      if (!opened) {
        throw new Error("The camera didn't take the picture. If it's autofocusing, it may not have found focus — try manual focus.");
      }
    });
  }

  openBulb() {
    return this._enqueue(async () => {
      this._requireConnected();
      await this._releaseStuckButtons();
      if (this.bulbOpen) throw new Error('A bulb exposure is already open.');

      if (this.bulbStyle === 'hold') {
        await this._press('half', Command.HALF_DOWN);
        const shutterOpened = this._waitForShutter(true);
        await this._press('full', Command.FULL_DOWN);
        this.bulbOpen = true;
        if (!(await shutterOpened)) {
          throw new Error("The camera didn't open the shutter. Is it in M mode with shutter speed BULB?");
        }
        return;
      }

      const opened = await this._click({
        confirm: true,
        onToggled: () => { this.bulbOpen = true; },
        onAmbiguous: () => { this.bulbUncertain = true; },
      });
      if (!opened) {
        throw new Error("The camera didn't open the shutter. Is it in M mode with shutter speed BULB and BULB Timer off?");
      }
    });
  }

  closeBulb() {
    return this._enqueue(async () => {
      if (this.bulbUncertain) {
        // A toggle click whose effect is unknown: clicking again could just
        // as easily open the shutter as close it. Don't guess.
        await this._releaseStuckButtons().catch(() => {});
        throw new Error('Lost contact with the camera mid-command, so the shutter state is unknown. Check the camera and close the exposure by hand if needed.');
      }
      if (!this.bulbOpen) {
        // Nothing open — but a previous close may have been cut off after the
        // toggle registered. Finish releasing; never click again.
        await this._releaseStuckButtons();
        return;
      }
      this._requireConnected();

      if (this.bulbStyle === 'hold') {
        await this._release('full', Command.FULL_UP);
        this.bulbOpen = false;
        await this._release('half', Command.HALF_UP);
        return;
      }

      await this._releaseStuckButtons();
      await this._click({
        confirm: false,
        onToggled: () => { this.bulbOpen = false; },
        onAmbiguous: () => { this.bulbOpen = false; this.bulbUncertain = true; },
      });
    });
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
      onToggled?.();
      return confirm ? await shutterOpened : true;
    } finally {
      await this._releaseStuckButtons();
    }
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
    await this.transport.write(REMOTE_SERVICE, COMMAND_CHARACTERISTIC, bytes);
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
