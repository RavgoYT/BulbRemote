import { Emitter } from './emitter.js';
import { bytesToHex } from './bytes.js';
import { SONY_COMPANY_ID, REMOTE_SERVICE } from './sonyBleProtocol.js';

/**
 * Bluetooth LE through the browser's Web Bluetooth API — the same transport
 * interface as the Windows helper (connect / subscribe / write / disconnect,
 * 'notify' and 'connection' events), so SonyBleCameraClient and the
 * intervalometer engine run in the page unchanged.
 *
 * Differences from native Bluetooth, all imposed by browsers:
 *   - No background scanning. chooseDevice() opens the browser's device
 *     picker, and must be called from a click (user activation).
 *   - No explicit pairing call. The operating system handles bonding: on
 *     Android and Windows, reading the camera's protected characteristics
 *     triggers the system pairing prompt, and a camera already paired with
 *     the device just works.
 *   - Supported in Chrome and Edge (desktop and Android). Not in Safari or
 *     any iOS browser, and not in Firefox.
 *
 * `bluetooth` is injected (navigator.bluetooth in the page) so this can be
 * tested with a fake.
 */
export class WebBluetoothTransport extends Emitter {
  constructor({ bluetooth = globalThis.navigator?.bluetooth } = {}) {
    super();
    this.bluetooth = bluetooth;
    this.device = null;
    this.server = null;
    this.characteristics = new Map();
    this.onDisconnected = () => {
      this.server = null;
      this.characteristics.clear();
      this.emit('connection', { connected: false });
    };
  }

  static isSupported(bluetooth = globalThis.navigator?.bluetooth) {
    return Boolean(bluetooth && typeof bluetooth.requestDevice === 'function');
  }

  /**
   * Opens the browser's picker, filtered to Sony cameras. Resolves
   * { address, name } for the camera the user chose.
   */
  async chooseDevice() {
    if (!WebBluetoothTransport.isSupported(this.bluetooth)) {
      throw new Error('This browser has no Bluetooth support. Use Chrome or Edge on a computer or Android phone.');
    }
    let device;
    try {
      device = await this.bluetooth.requestDevice({
        // Sony company ID with the "camera" device type (0x0003, little-endian).
        filters: [{ manufacturerData: [{ companyIdentifier: SONY_COMPANY_ID, dataPrefix: new Uint8Array([0x03, 0x00]) }] }],
        optionalServices: [REMOTE_SERVICE],
      });
    } catch (err) {
      if (err?.name === 'NotFoundError') {
        throw new Error('No camera was chosen. On the camera, turn on Bluetooth Function and Bluetooth Rmt Ctrl, then press Connect and pick it from the list.');
      }
      if (err?.name === 'TypeError') {
        // Older browsers without manufacturer-data filters: match Sony model names.
        device = await this.bluetooth.requestDevice({
          filters: ['ILCE', 'ILME', 'ZV-', 'DSC'].map((namePrefix) => ({ namePrefix })),
          optionalServices: [REMOTE_SERVICE],
        });
      } else {
        throw err;
      }
    }
    this._adopt(device);
    return { address: device.id, name: device.name || 'Sony camera' };
  }

  _adopt(device) {
    if (this.device && this.device !== device) {
      this.device.removeEventListener?.('gattserverdisconnected', this.onDisconnected);
    }
    this.device = device;
    device.addEventListener('gattserverdisconnected', this.onDisconnected);
  }

  async scan() {
    throw new Error('Browsers cannot scan in the background; use chooseDevice().');
  }

  async connect(address) {
    if (!this.device || (address && this.device.id !== address)) {
      throw new Error('Pick the camera first (press Connect).');
    }
    this.characteristics.clear();
    this.server = await this.device.gatt.connect();
    return { name: this.device.name || 'Sony camera', paired: true, newlyPaired: false };
  }

  async _characteristic(service, characteristic) {
    const key = `${service}/${characteristic}`;
    if (this.characteristics.has(key)) return this.characteristics.get(key);
    if (!this.server?.connected) throw new Error('The camera is not connected.');
    const gattService = await this.server.getPrimaryService(service);
    const found = await gattService.getCharacteristic(characteristic);
    this.characteristics.set(key, found);
    return found;
  }

  async subscribe(service, characteristic) {
    const ch = await this._characteristic(service, characteristic);
    ch.addEventListener('characteristicvaluechanged', (event) => {
      const view = event.target.value;
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      this.emit('notify', { characteristic, data: bytesToHex(bytes) });
    });
    await ch.startNotifications();
    return {};
  }

  async write(service, characteristic, bytes) {
    try {
      const ch = await this._characteristic(service, characteristic);
      await ch.writeValueWithResponse(Uint8Array.from(bytes));
      return { status: 'Success' };
    } catch (err) {
      // Handles can go stale after the camera's "service changed"; re-read next time.
      this.characteristics.delete(`${service}/${characteristic}`);
      throw new Error(`Write failed (${err?.message || err}).`);
    }
  }

  async disconnect() {
    this.characteristics.clear();
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this.server = null;
  }

  stop() {
    this.disconnect();
  }
}
