import { Emitter } from './emitter.js';
import { bytesToHex } from './bytes.js';
import { SONY_COMPANY_ID, REMOTE_SERVICE, STATUS_CHARACTERISTIC } from './sonyBleProtocol.js';

const CONNECT_TIMEOUT_MS = 10000;
const PAIRING_TIMEOUT_MS = 60000; // long enough to read and answer the iPhone's pairing alert
const FIRST_WRITE_TIMEOUT_MS = 30000;
const WRITE_TIMEOUT_MS = 5000;

const PAIRING_ADVICE = 'On the camera, open Network › Bluetooth › Pairing, press Connect here again and tap Pair. '
  + 'If this iPhone was paired with the camera before, first remove it in iPhone Settings › Bluetooth (ⓘ › Forget This Device).';

// "disconnected" in the message makes SonyBleCameraClient try again: cameras
// often drop the link once right after pairing.
const droppedWhileConnecting = () => new Error(`The camera disconnected while connecting. If this keeps happening: ${PAIRING_ADVICE}`);

const isPairingError = (err) => /authentic|authoriz|encrypt|pairing/i.test(err?.message || '');

/**
 * Bluetooth LE in the iOS app — the same transport interface as the Windows
 * helper and Web Bluetooth (scan / connect / subscribe / write / disconnect,
 * 'notify' and 'connection' events), so SonyBleCameraClient and the
 * intervalometer engine run unchanged.
 *
 * How iOS differs:
 *   - Cameras are identified by a UUID made up by the iPhone, not by their
 *     Bluetooth address.
 *   - There's no pairing call. iOS shows its pairing alert when a protected
 *     characteristic is first used, and that operation waits for the answer —
 *     so connecting uses one, with a timeout that leaves time to tap Pair.
 *   - A camera another app is already connected to doesn't show up in scans;
 *     iOS lists those separately.
 *
 * `ble` is injected (BleClient from @capacitor-community/bluetooth-le in the
 * app) so this can be tested with a fake.
 */
export class NativeBluetoothTransport extends Emitter {
  constructor({ ble } = {}) {
    super();
    if (!ble) throw new Error('NativeBluetoothTransport needs a Bluetooth client');
    this.ble = ble;
    this.link = null; // { address, dropped, drop, hasWritten } while connected
    this.names = new Map();
    this._initialized = null;
  }

  // The first call makes iOS ask for Bluetooth permission, so it waits for Connect.
  async _ready() {
    if (!this._initialized) {
      // The plugin's own queue would hold up every later call behind one the
      // camera never answers. SonyBleCameraClient already sends one at a time.
      this.ble.disableQueue?.();
      this._initialized = this.ble.initialize();
      this._initialized.catch(() => { this._initialized = null; });
    }
    try {
      await this._initialized;
    } catch (err) {
      if (/denied/i.test(err?.message)) {
        throw new Error("BulbRemote isn't allowed to use Bluetooth. Turn it on in iPhone Settings › Privacy & Security › Bluetooth, then try again.");
      }
      if (/unsupported/i.test(err?.message)) throw new Error("This device doesn't support Bluetooth LE.");
      throw err;
    }
    if (!(await this.ble.isEnabled())) throw new Error('Bluetooth is off. Turn it on in Control Center or Settings, then try again.');
  }

  /** Calls onAdvert for every Sony advertisement heard during durationMs. */
  async scan(durationMs, onAdvert) {
    await this._ready();
    let heard = false;
    try {
      await this.ble.requestLEScan({
        manufacturerData: [{ companyIdentifier: SONY_COMPANY_ID }],
        allowDuplicates: true, // the name and pairing state can arrive in a later advertisement
      }, ({ device, localName, rssi, manufacturerData = {} }) => {
        heard = true;
        const name = localName || device.name;
        if (name) this.names.set(device.deviceId, name);
        onAdvert({
          address: device.deviceId,
          name,
          rssi,
          manufacturerData: Object.entries(manufacturerData).map(([companyId, view]) => ({ companyId: Number(companyId), data: viewToHex(view) })),
        });
      });
      await new Promise((resolve) => setTimeout(resolve, durationMs));
    } finally {
      await this.ble.stopLEScan().catch(() => {});
    }
    if (heard) return;

    // Already connected to this iPhone, e.g. by Sony's own app. Only Sony
    // cameras have the remote service, so report them as one.
    const connected = await this.ble.getConnectedDevices([REMOTE_SERVICE]).catch(() => []);
    for (const device of connected) {
      if (device.name) this.names.set(device.deviceId, device.name);
      onAdvert({ address: device.deviceId, name: device.name, rssi: -127, manufacturerData: [{ companyId: SONY_COMPANY_ID, data: '0300' }] });
    }
  }

  async connect(address) {
    await this._ready();
    const link = { address, hasWritten: false };
    link.dropped = new Promise((_, reject) => { link.drop = reject; });
    link.dropped.catch(() => {}); // only matters to operations racing it
    this.link = link;
    const onDisconnect = () => {
      link.drop(Object.assign(new Error('The camera disconnected.'), { dropped: true }));
      if (this.link !== link) return;
      this.link = null;
      this.emit('connection', { connected: false });
    };
    try {
      await this._orDropped(link, this.ble.connect(address, onDisconnect, {
        timeout: CONNECT_TIMEOUT_MS,
        services: [REMOTE_SERVICE],
        skipDescriptorDiscovery: true,
      }));
    } catch (err) {
      if (this.link === link) this.link = null;
      if (err?.dropped) throw droppedWhileConnecting();
      if (isPairingError(err)) throw new Error(`The iPhone couldn't pair with the camera. ${PAIRING_ADVICE}`);
      if (/timeout/i.test(err?.message)) {
        throw new Error("The camera didn't answer. Check that Bluetooth Function and Bluetooth Rmt Ctrl are both On and that no other remote is using it, then try again.");
      }
      throw err;
    }
    const [device] = await this.ble.getDevices([address]).catch(() => []);
    return { name: device?.name || this.names.get(address) || 'Sony camera' };
  }

  /** A dropped connection never answers pending operations, so stop waiting when it drops. */
  _orDropped(link, operation) {
    return Promise.race([operation, link.dropped]);
  }

  _requireLink() {
    if (!this.link) throw new Error('The camera is not connected.');
    return this.link;
  }

  async subscribe(service, characteristic) {
    const link = this._requireLink();
    try {
      await this._orDropped(link, this.ble.startNotifications(link.address, service, characteristic, (view) => {
        this.emit('notify', { characteristic, data: viewToHex(view) });
      }, { timeout: PAIRING_TIMEOUT_MS }));
      if (characteristic === STATUS_CHARACTERISTIC) await this._ensurePaired(link, service, characteristic);
    } catch (err) {
      if (err?.dropped) throw droppedWhileConnecting();
      // Don't stay half connected: iOS hides connected cameras from the next search.
      if (this.link === link) await this.disconnect();
      if (isPairingError(err) || /timeout/i.test(err?.message)) {
        throw new Error(`The iPhone couldn't pair with the camera. ${PAIRING_ADVICE}`);
      }
      throw err;
    }
    return {};
  }

  /**
   * If subscribing didn't need pairing, a read may: better to get the pairing
   * alert out of the way now than on the first shutter press.
   */
  async _ensurePaired(link, service, characteristic) {
    const services = await this._orDropped(link, this.ble.getServices(link.address));
    const found = services.find((s) => s.uuid === service)?.characteristics.find((c) => c.uuid === characteristic);
    if (!found?.properties?.read) return;
    try {
      await this._orDropped(link, this.ble.read(link.address, service, characteristic, { timeout: PAIRING_TIMEOUT_MS }));
    } catch (err) {
      if (isPairingError(err) || this.link !== link) throw err;
      // Anything else only means the value can't be read, which isn't needed.
    }
  }

  async write(service, characteristic, bytes) {
    try {
      const link = this._requireLink();
      const timeout = link.hasWritten ? WRITE_TIMEOUT_MS : FIRST_WRITE_TIMEOUT_MS; // the first may still bring up pairing
      await this._orDropped(link, this.ble.write(link.address, service, characteristic, new DataView(Uint8Array.from(bytes).buffer), { timeout }));
      link.hasWritten = true;
      return { status: 'Success' };
    } catch (err) {
      throw new Error(`Write failed (${err?.message || err}).`);
    }
  }

  async disconnect() {
    const link = this.link;
    this.link = null;
    if (link) await this.ble.disconnect(link.address).catch(() => {});
  }

  stop() {
    return this.disconnect();
  }
}

function viewToHex(view) {
  return bytesToHex(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
}
