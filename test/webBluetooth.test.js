import { test } from 'node:test';
import assert from 'node:assert/strict';

import { WebBluetoothTransport } from '../shared/webBluetoothTransport.js';
import { SonyBleCameraClient } from '../shared/sonyBleCameraClient.js';
import { IntervalometerEngine } from '../shared/intervalometerEngine.js';
import { REMOTE_SERVICE, COMMAND_CHARACTERISTIC, STATUS_CHARACTERISTIC, SONY_COMPANY_ID } from '../shared/sonyBleProtocol.js';
import { Emitter } from '../shared/emitter.js';
import { FakeSonyBleCamera } from './fakeSonyBleCamera.js';

/**
 * A fake navigator.bluetooth in front of FakeSonyBleCamera, shaped like the
 * real Web Bluetooth API: requestDevice → device.gatt.connect →
 * getPrimaryService → getCharacteristic → writeValueWithResponse /
 * startNotifications + 'characteristicvaluechanged'.
 */
function fakeWebBluetooth(camera, { userPicks = true } = {}) {
  const calls = { requestDevice: [] };
  const deviceEvents = new Emitter();
  const charListeners = { [STATUS_CHARACTERISTIC]: [] };
  let connected = false;

  camera.on('notify', ({ characteristic, data }) => {
    const bytes = Uint8Array.from(data.match(/../g).map((h) => parseInt(h, 16)));
    const event = { target: { value: new DataView(bytes.buffer) } };
    (charListeners[characteristic] || []).forEach((fn) => fn(event));
  });
  camera.on('connection', ({ connected: c }) => {
    if (!c && connected) { connected = false; deviceEvents.emit('gattserverdisconnected'); }
  });

  const characteristic = (uuid) => ({
    uuid,
    addEventListener: (type, fn) => { if (type === 'characteristicvaluechanged') charListeners[uuid].push(fn); },
    startNotifications: async () => { await camera.subscribe(REMOTE_SERVICE, uuid); },
    writeValueWithResponse: async (bytes) => { await camera.write(REMOTE_SERVICE, uuid, Array.from(bytes)); },
  });

  const server = {
    get connected() { return connected; },
    getPrimaryService: async (uuid) => {
      if (!connected) throw new Error('GATT Server is disconnected.');
      if (uuid !== REMOTE_SERVICE) throw new Error('No service');
      return { getCharacteristic: async (c) => characteristic(c) };
    },
  };

  const device = {
    id: 'web-device-id==',
    name: camera.name,
    addEventListener: (type, fn) => deviceEvents.on(type, fn),
    removeEventListener: (type, fn) => deviceEvents.off(type, fn),
    gatt: {
      get connected() { return connected; },
      connect: async () => { await camera.connect(camera.address); connected = true; return server; },
      disconnect: () => { connected = false; camera.connectedTo = null; },
    },
  };

  return {
    calls,
    requestDevice: async (options) => {
      calls.requestDevice.push(options);
      if (!userPicks) throw Object.assign(new Error('User cancelled the requestDevice() chooser.'), { name: 'NotFoundError' });
      return device;
    },
  };
}

function setup(cameraOptions = {}, bluetoothOptions = {}) {
  const camera = new FakeSonyBleCamera({ latencyMs: 1, ...cameraOptions });
  const bluetooth = fakeWebBluetooth(camera, bluetoothOptions);
  const transport = new WebBluetoothTransport({ bluetooth });
  const client = new SonyBleCameraClient({
    transport,
    log: { warn() {}, error() {}, log() {} },
    timing: { interCommandMs: 0, focusWaitMs: 300, shutterConfirmMs: 300 },
  });
  return { camera, bluetooth, transport, client };
}

test('requestDevice asks for Sony cameras and the remote service', async () => {
  const { bluetooth, client } = setup();
  await client.connect({});
  const [options] = bluetooth.calls.requestDevice;
  assert.equal(options.filters[0].manufacturerData[0].companyIdentifier, SONY_COMPANY_ID);
  assert.deepEqual(Array.from(options.filters[0].manufacturerData[0].dataPrefix), [0x03, 0x00]);
  assert.deepEqual(options.optionalServices, [REMOTE_SERVICE]);
  assert.equal(client.isReachable(), true);
  assert.equal(client.displayName, 'ILCE-7CR');
});

test('cancelling the browser picker gives a helpful message', async () => {
  const { client } = setup({}, { userPicks: false });
  await assert.rejects(client.connect({}), /Bluetooth Rmt Ctrl/);
  assert.equal(client.isReachable(), false);
});

test('photo over Web Bluetooth: same press order, confirmed by camera notifications', async () => {
  const { camera, client } = setup();
  await client.connect({});
  await client.triggerShutter();
  assert.deepEqual(camera.writes, ['0107', '0109', '0108', '0106']);
  assert.equal(camera.pictures, 1);
});

test('bulb timelapse over Web Bluetooth through the engine', async () => {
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

test('the browser dropping the connection makes the camera unreachable', async () => {
  const { camera, client } = setup();
  await client.connect({});
  camera.drop();
  assert.equal(client.isReachable(), false);
});

test('isSupported reflects navigator.bluetooth', () => {
  assert.equal(WebBluetoothTransport.isSupported(undefined), false);
  assert.equal(WebBluetoothTransport.isSupported({}), false);
  assert.equal(WebBluetoothTransport.isSupported({ requestDevice() {} }), true);
});

test('shared modules have no Node-only dependencies', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const dir = new URL('../shared/', import.meta.url);
  for (const file of fs.readdirSync(dir)) {
    // Strip comments so prose mentioning "Buffer" or "node:events" doesn't count.
    const code = fs.readFileSync(new URL(file, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /from ['"]node:|require\(|\bBuffer\s*\.|\bprocess\./, `${path.basename(file)} must run in the browser`);
  }
});

test('server serves the shared code for the in-browser mode', async () => {
  const { createBulbRemoteServer } = await import('../server/app.js');
  const { MockCameraClient } = await import('../server/mockCameraClient.js');
  const camera = new MockCameraClient({ latencyMs: 1 });
  const instance = createBulbRemoteServer({
    camera, engine: new IntervalometerEngine(camera), config: { backend: 'mock', lan: false, token: 'a'.repeat(32) },
    publicDir: new URL('../public', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'),
    log: { error() {} },
  });
  await new Promise((r) => instance.server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${instance.server.address().port}`;
    for (const file of ['webBluetoothTransport.js', 'sonyBleCameraClient.js', 'intervalometerEngine.js', 'emitter.js', 'bytes.js']) {
      const res = await fetch(`${base}/app/shared/${file}`);
      assert.equal(res.status, 200, file);
    }
    assert.equal((await fetch(`${base}/app/backends.js`)).status, 200);
  } finally {
    instance.wss.close();
    await new Promise((r) => instance.server.close(r));
  }
});
