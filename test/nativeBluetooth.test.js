import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NativeBluetoothTransport } from '../shared/nativeBluetoothTransport.js';
import { SonyBleCameraClient } from '../shared/sonyBleCameraClient.js';
import { IntervalometerEngine } from '../shared/intervalometerEngine.js';
import { REMOTE_SERVICE, STATUS_CHARACTERISTIC, SONY_COMPANY_ID } from '../shared/sonyBleProtocol.js';
import { FakeSonyBleCamera } from './fakeSonyBleCamera.js';

const IOS_ID = '5B0E7C1A-9A52-4B0E-8E0B-0C5F6B0F1D11';
const toView = (hex) => new DataView(Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16))).buffer);

/** A fake BleClient (@capacitor-community/bluetooth-le, iOS) in front of FakeSonyBleCamera. */
function fakeBleClient(camera, { initError, enabled = true, advertises = true, connectError, subscribe = [], readable = false } = {}) {
  const calls = [];
  let onDisconnect = null;
  let onNotify = null;
  camera.on('notify', ({ data }) => onNotify?.(toView(data)));
  camera.on('connection', ({ connected }) => { if (!connected) onDisconnect?.(); });
  const device = { deviceId: IOS_ID, name: camera.name };
  return {
    calls,
    disableQueue() { calls.push('disableQueue'); },
    async initialize() { calls.push('initialize'); if (initError) throw new Error(initError); },
    isEnabled: async () => enabled,
    async requestLEScan(options, callback) {
      calls.push('scan');
      assert.equal(options.manufacturerData[0].companyIdentifier, SONY_COMPANY_ID);
      if (!advertises) return;
      const [{ companyId, data }] = camera.advert().manufacturerData;
      callback({ device, rssi: -50, manufacturerData: { [companyId]: toView(data.slice(0, 24)) } });
    },
    async stopLEScan() { calls.push('stopScan'); },
    getConnectedDevices: async () => (advertises ? [] : [device]),
    getDevices: async () => [device],
    async connect(id, callback, options) {
      calls.push('connect');
      assert.equal(id, IOS_ID);
      assert.deepEqual(options.services, [REMOTE_SERVICE]);
      if (connectError) throw new Error(connectError);
      onDisconnect = callback;
      await camera.connect(camera.address);
    },
    async startNotifications(id, service, characteristic, callback, { timeout }) {
      calls.push('subscribe');
      assert.ok(timeout >= 30000, 'leaves time to answer the pairing alert');
      const outcome = subscribe.shift();
      if (outcome === 'drop') { camera.drop(); return new Promise(() => {}); } // the plugin never answers
      if (outcome) throw new Error(outcome);
      onNotify = callback;
      await camera.subscribe(service, characteristic);
    },
    getServices: async () => [{ uuid: REMOTE_SERVICE, characteristics: [{ uuid: STATUS_CHARACTERISTIC, properties: { read: readable } }] }],
    async read() { calls.push('read'); return toView('02a000'); },
    async write(id, service, characteristic, view) {
      await camera.write(service, characteristic, Array.from(new Uint8Array(view.buffer)));
    },
    async disconnect() { calls.push('disconnect'); await camera.disconnect(); onDisconnect?.(); },
  };
}

function setup(cameraOptions = {}, bleOptions = {}) {
  const camera = new FakeSonyBleCamera({ latencyMs: 1, ...cameraOptions });
  const ble = fakeBleClient(camera, bleOptions);
  const transport = new NativeBluetoothTransport({ ble });
  const client = new SonyBleCameraClient({
    transport,
    log: { warn() {}, error() {}, log() {} },
    timing: { scanMs: 5, interCommandMs: 0, focusWaitMs: 300, shutterConfirmMs: 300, connectRetryMs: 5 },
  });
  return { camera, ble, transport, client };
}

test('iOS: finds the camera, connects and takes a photo', async () => {
  const { camera, ble, client } = setup();
  await client.connect({});
  assert.equal(client.displayName, 'ILCE-7CR');
  assert.deepEqual(ble.calls, ['disableQueue', 'initialize', 'scan', 'stopScan', 'connect', 'subscribe']);
  await client.triggerShutter();
  assert.deepEqual(camera.writes, ['0107', '0109', '0108', '0106']);
  assert.equal(camera.pictures, 1);
});

test('iOS: bulb timelapse through the engine', async () => {
  const { camera, client } = setup({ bulb: true });
  await client.connect({});
  const engine = new IntervalometerEngine(client, { secondMs: 60, closeBulbRetryMs: 5 });
  engine.start({
    bulbModeEnabled: true, exposureMinutes: 0, exposureSeconds: 1, gapSeconds: 2,
    stopAfterEnabled: true, stopAfterCount: 3, soundAlarmOnDisconnect: false,
  });
  await new Promise((resolve) => engine.on('update', (s) => { if (s.runState === 'stopped') resolve(); }));
  assert.equal(engine.state.stopReason, 'reachedShotLimit');
  assert.equal(camera.pictures, 3);
  assert.equal(camera.exposing, false);
  assert.deepEqual(camera.violations, []);
});

test('iOS: a camera another app is connected to is still found', async () => {
  const { client } = setup({}, { advertises: false });
  await client.connect({});
  assert.equal(client.isReachable(), true);
});

test('iOS: the camera dropping the link during pairing is retried, not waited out', async () => {
  const { ble, client } = setup({}, { subscribe: ['drop'] });
  await client.connect({});
  assert.equal(ble.calls.filter((c) => c === 'connect').length, 2);
  assert.equal(client.isReachable(), true);
});

test('iOS: refused pairing says what to do and does not stay half connected', async () => {
  const { ble, client } = setup({}, { subscribe: ['Authentication is insufficient.'] });
  await assert.rejects(client.connect({}), /Forget This Device/);
  assert.equal(ble.calls.filter((c) => c === 'connect').length, 1);
  assert.equal(ble.calls.at(-1), 'disconnect');
  assert.equal(client.isReachable(), false);
});

test('iOS: a readable status brings up pairing while connecting', async () => {
  const { ble, client } = setup({}, { readable: true });
  await client.connect({});
  assert.equal(ble.calls.at(-1), 'read');
});

test('iOS: Bluetooth off, not allowed, or no answer are explained', async () => {
  await assert.rejects(setup({}, { enabled: false }).client.connect({}), /Bluetooth is off/);
  await assert.rejects(setup({}, { initError: 'BLE permission denied' }).client.connect({}), /isn't allowed to use Bluetooth/);
  await assert.rejects(setup({}, { connectError: 'Connection timeout.' }).client.connect({}), /didn't answer/);
});

test('iOS: losing the camera makes it unreachable; reconnecting works', async () => {
  const { camera, client } = setup();
  let lost = 0;
  client.on('disconnected', () => { lost++; });
  await client.connect({});
  camera.drop();
  assert.equal(client.isReachable(), false);
  assert.equal(lost, 1);
  await client.connect({});
  assert.equal(client.isReachable(), true);
  await client.disconnect();
  assert.equal(lost, 1, 'disconnecting on purpose is not a lost connection');
});
