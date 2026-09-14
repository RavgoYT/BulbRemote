import { EventEmitter } from 'node:events';
import { SONY_COMPANY_ID, REMOTE_SERVICE, COMMAND_CHARACTERISTIC, STATUS_CHARACTERISTIC } from '../server/ble/sonyBleProtocol.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (bytes) => Buffer.from(bytes).toString('hex');

/**
 * A fake Sony camera behind the transport interface (scan / connect /
 * subscribe / write / disconnect + 'notify' / 'connection' events), modelled
 * on the documented behaviour:
 *   - FULL_DOWN after HALF_DOWN takes a picture → notifies shutter active;
 *   - in 'toggle' bulb mode each full press flips the exposure open/closed;
 *   - in 'hold' mode the exposure lasts while FULL is held;
 *   - commands out of order are recorded as protocol violations.
 *
 * Focus, as observed on a real a7CR:
 *   'mf'       half press → focus:false right away; full press fires.
 *   'af'       half press → focus:true after focusDelayMs; a full press that
 *              arrives before focus locks is silently dropped.
 *   'af-fail'  half press → no focus report ever; full presses are dropped.
 */
export class FakeSonyBleCamera extends EventEmitter {
  constructor({
    address = 'D8C1A2B3C4D5',
    name = 'ILCE-7CR',
    bulb = false, // camera set to BULB?
    bulbStyle = 'toggle',
    notifies = true, // any notifications at all
    shutterNotifies = notifies, // shutter open/closed reports
    focusMode = 'mf',
    focusDelayMs = 5,
    latencyMs = 2,
  } = {}) {
    super();
    Object.assign(this, { address, name, bulb, bulbStyle, notifies, shutterNotifies, focusMode, focusDelayMs, latencyMs });
    this.focused = false;
    this.droppedPresses = 0;
    this.writes = []; // hex strings, in order
    this.violations = [];
    this.half = false;
    this.full = false;
    this.exposing = false;
    this.pictures = 0;
    this.connectedTo = null;
    this.subscribed = false;
    this.failNextWrites = []; // e.g. ['0109'] → that write throws once
    this.dropAckFor = []; // write applied by camera, but reported as failed
  }

  advert(overrides = {}) {
    return {
      address: this.address,
      name: this.name,
      rssi: -50,
      // type 0x0003, protocol 0x65, 0x00, model, tag 0x22, mode 0xEF (pairing enabled)
      manufacturerData: [{ companyId: SONY_COMPANY_ID, data: '0300650045312' + '2ef00' }],
      ...overrides,
    };
  }

  async scan(durationMs, onAdvert) {
    await wait(this.latencyMs);
    onAdvert({ address: '112233445566', name: 'Headphones', rssi: -40, manufacturerData: [{ companyId: 0x004c, data: '0215' }] });
    onAdvert(this.advert());
    return { adverts: 2 };
  }

  async connect(address) {
    await wait(this.latencyMs);
    if (address !== this.address) throw new Error(`No Bluetooth LE device at ${address}.`);
    this.connectedTo = address;
    return { name: this.name, paired: true, newlyPaired: false };
  }

  async subscribe(service, characteristic) {
    if (!this.connectedTo) throw new Error('Not connected');
    if (service !== REMOTE_SERVICE || characteristic !== STATUS_CHARACTERISTIC) throw new Error('wrong characteristic');
    this.subscribed = true;
    return {};
  }

  async disconnect() {
    this.connectedTo = null;
  }

  /** Simulates the link dropping. */
  drop() {
    this.connectedTo = null;
    this.emit('connection', { connected: false });
  }

  async write(service, characteristic, bytes) {
    await wait(this.latencyMs);
    if (!this.connectedTo) throw new Error('The Bluetooth device is not connected.');
    if (service !== REMOTE_SERVICE || characteristic !== COMMAND_CHARACTERISTIC) throw new Error('wrong characteristic');
    const code = hex(bytes);

    const failIndex = this.failNextWrites.indexOf(code);
    if (failIndex >= 0) {
      this.failNextWrites.splice(failIndex, 1);
      throw new Error(`Write failed (Unreachable) for ${code}`);
    }

    this.writes.push(code);
    this._apply(code);

    const dropIndex = this.dropAckFor.indexOf(code);
    if (dropIndex >= 0) {
      this.dropAckFor.splice(dropIndex, 1);
      throw new Error(`Timed out writing to the camera (${code})`);
    }
    return { status: 'Success' };
  }

  _apply(code) {
    switch (code) {
      case '0107': // half down
        if (this.half) this.violations.push('half pressed twice');
        this.half = true;
        this._startFocus();
        break;
      case '0109': // full down
        if (!this.half) this.violations.push('full pressed without half');
        if (this.full) this.violations.push('full pressed twice');
        this.full = true;
        // Real a7CR: a full press before focus lock does nothing — except
        // while a bulb exposure is open, where it ends it straight away.
        if (this.focusMode !== 'mf' && !this.focused && !this.exposing) {
          this.droppedPresses++;
          break;
        }
        this._shutterPressed();
        break;
      case '0108': // full up
        if (!this.full) this.violations.push('full released while not pressed');
        this.full = false;
        if (this.bulb && this.bulbStyle === 'hold' && this.exposing) this._setExposing(false);
        break;
      case '0106': // half up
        if (this.full) this.violations.push('half released before full');
        this.half = false;
        clearTimeout(this._focusTimer);
        if (this.focused || this.focusMode === 'mf') this._notify([0x02, 0x3f, 0x00]);
        this.focused = false;
        break;
      default:
        this.violations.push(`unknown command ${code}`);
    }
  }

  _shutterPressed() {
    if (!this.bulb) {
      this.pictures++;
      this._notifyShutter(true);
      setTimeout(() => this._notifyShutter(false), this.latencyMs * 3);
      return;
    }
    if (this.bulbStyle === 'hold') {
      this._setExposing(true);
    } else {
      this._setExposing(!this.exposing);
    }
  }

  _setExposing(open) {
    if (open === this.exposing) return;
    this.exposing = open;
    if (!open) this.pictures++;
    this._notifyShutter(open);
  }

  _startFocus() {
    if (this.focusMode === 'mf') {
      this._notify([0x02, 0x3f, 0x00]);
    } else if (this.focusMode === 'af') {
      this._focusTimer = setTimeout(() => {
        if (!this.half) return;
        this.focused = true;
        this._notify([0x02, 0x3f, 0x20]);
      }, this.focusDelayMs);
    } // 'af-fail': hunts forever, reports nothing
  }

  _notifyShutter(active) {
    if (!this.shutterNotifies) return;
    this._notify([0x02, 0xa0, active ? 0x20 : 0x00]);
  }

  _notify(bytes) {
    if (!this.notifies || !this.subscribed) return;
    setTimeout(() => this.emit('notify', { characteristic: STATUS_CHARACTERISTIC, data: hex(bytes) }), this.latencyMs);
  }
}
