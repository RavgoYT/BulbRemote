import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseStatus, parseSonyAdvert, Command, SONY_COMPANY_ID } from '../server/ble/sonyBleProtocol.js';
import { SonyBleCameraClient, normalizeAddress } from '../server/ble/sonyBleCameraClient.js';
import { IntervalometerEngine } from '../server/intervalometerEngine.js';
import { FakeSonyBleCamera } from './fakeSonyBleCamera.js';

const quietLog = { warn() {}, error() {}, log() {} };
const bulbSettings = (exposureSeconds, gapSeconds, extra = {}) => ({
  bulbModeEnabled: true, exposureMinutes: 0, exposureSeconds, gapSeconds,
  stopAfterEnabled: false, stopAfterCount: 1, soundAlarmOnDisconnect: false, ...extra,
});
const PHOTO = ['0107', '0109', '0108', '0106']; // half down, full down, full up, half up

function makeClient(camera, options = {}) {
  return new SonyBleCameraClient({
    transport: camera,
    log: quietLog,
    timing: { scanMs: 10, interCommandMs: 0, focusWaitMs: 150, shutterConfirmMs: 150 },
    ...options,
  });
}

async function connected(cameraOptions = {}, clientOptions = {}) {
  const camera = new FakeSonyBleCamera(cameraOptions);
  const client = makeClient(camera, clientOptions);
  await client.connect({});
  return { camera, client };
}

// ── Protocol ────────────────────────────────────────────────────────────────

test('protocol: command bytes match the documented remote codes', () => {
  assert.deepEqual(Command.HALF_DOWN, [0x01, 0x07]);
  assert.deepEqual(Command.FULL_DOWN, [0x01, 0x09]);
  assert.deepEqual(Command.FULL_UP, [0x01, 0x08]);
  assert.deepEqual(Command.HALF_UP, [0x01, 0x06]);
});

test('protocol: status notifications', () => {
  assert.deepEqual(parseStatus([0x02, 0xa0, 0x20]), { shutter: true });
  assert.deepEqual(parseStatus([0x02, 0xa0, 0x00]), { shutter: false });
  assert.deepEqual(parseStatus([0x02, 0x3f, 0x20]), { focus: true });
  assert.deepEqual(parseStatus([0x02, 0xd5, 0x00]), { recording: false });
  assert.equal(parseStatus([0x02, 0x99, 0x20]), null);
  assert.equal(parseStatus([0x02, 0xa0]), null);
});

test('protocol: Sony camera advertisement (freemote example, company ID stripped)', () => {
  // freemote README: 2D 01 | 03 00 | 64 | 00 | 45 31 | 22 EF 00 — pairing open
  const open = parseSonyAdvert([{ companyId: SONY_COMPANY_ID, data: '030064004531' + '22ef00' }]);
  assert.equal(open.protocolVersion, 0x64);
  assert.equal(open.pairingSupported, true);
  assert.equal(open.pairingEnabled, true);

  const closed = parseSonyAdvert([{ companyId: SONY_COMPANY_ID, data: '030064004531' + '22af00' }]);
  assert.equal(closed.pairingEnabled, false);

  assert.equal(parseSonyAdvert([{ companyId: 0x004c, data: '030064004531' }]), null, 'not Sony');
  assert.equal(parseSonyAdvert([{ companyId: SONY_COMPANY_ID, data: '0100640045312' }]), null, 'Sony, but not a camera');
  assert.equal(parseSonyAdvert([]), null);
});

test('addresses are normalised', () => {
  assert.equal(normalizeAddress('d8:c1:a2:b3:c4:d5'), 'D8C1A2B3C4D5');
  assert.equal(normalizeAddress('D8C1A2B3C4D5'), 'D8C1A2B3C4D5');
  assert.equal(normalizeAddress('192.168.1.1'), null);
  assert.equal(normalizeAddress(''), null);
});

// ── Connecting ──────────────────────────────────────────────────────────────

test('discover lists only Sony cameras', async () => {
  const client = makeClient(new FakeSonyBleCamera());
  const found = await client.discover();
  assert.equal(found.length, 1);
  assert.equal(found[0].host, 'D8C1A2B3C4D5');
  assert.equal(found[0].pairingEnabled, true);
});

test('connect with no address finds the camera and subscribes to status', async () => {
  const { camera, client } = await connected();
  assert.equal(client.isReachable(), true);
  assert.equal(camera.subscribed, true);
  assert.equal(client.displayName, 'ILCE-7CR');
});

test('connect retries a transient "Unreachable" from Windows', async () => {
  const camera = new FakeSonyBleCamera();
  let failures = 1;
  const subscribe = camera.subscribe.bind(camera);
  camera.subscribe = async (...args) => {
    if (failures-- > 0) throw new Error('Could not read camera services (Unreachable).');
    return subscribe(...args);
  };
  const client = makeClient(camera, { timing: { scanMs: 10, interCommandMs: 0, focusWaitMs: 150, shutterConfirmMs: 150, connectRetryMs: 5 } });
  await client.connect({});
  assert.equal(client.isReachable(), true);
});

test('connect does not retry real configuration errors', async () => {
  const camera = new FakeSonyBleCamera();
  let calls = 0;
  camera.subscribe = async () => { calls++; throw new Error('The camera does not offer the remote control service.'); };
  const client = makeClient(camera, { timing: { scanMs: 10, interCommandMs: 0, connectRetryMs: 5 } });
  await assert.rejects(client.connect({}), /remote control service/);
  assert.equal(calls, 1);
});

test('connect explains what to do when no camera is found', async () => {
  const camera = new FakeSonyBleCamera();
  camera.scan = async () => ({ adverts: 0 });
  const client = makeClient(camera);
  await assert.rejects(client.connect({}), /Bluetooth Rmt Ctrl/);
});

test('connect rejects an IP address typed into the Bluetooth backend', async () => {
  const client = makeClient(new FakeSonyBleCamera());
  await assert.rejects(client.connect({ host: '192.168.122.1' }), /Bluetooth address/);
});

test('a dropped link makes the camera unreachable', async () => {
  const { camera, client } = await connected();
  camera.drop();
  assert.equal(client.isReachable(), false);
  await assert.rejects(client.triggerShutter(), /Not connected/);
});

// ── Shooting ────────────────────────────────────────────────────────────────

test('photo: exact press/release order, confirmed by the camera', async () => {
  const { camera, client } = await connected();
  await client.triggerShutter();
  assert.deepEqual(camera.writes, PHOTO);
  assert.equal(camera.pictures, 1);
  assert.deepEqual(camera.violations, []);
});

test('photo: no confirmation from the camera is an error, and buttons are still released', async () => {
  const { camera, client } = await connected({ shutterNotifies: false });
  await assert.rejects(client.triggerShutter(), /didn't take the picture/);
  assert.deepEqual(camera.writes, PHOTO);
  assert.equal(camera.half || camera.full, false);
});

test('photo: a failed release is finished before the next command', async () => {
  const { camera, client } = await connected();
  camera.failNextWrites = ['0106']; // half up fails once
  await assert.rejects(client.triggerShutter(), /Unreachable/);
  assert.equal(camera.half, true, 'camera still thinks half is pressed');

  await client.triggerShutter();
  assert.deepEqual(camera.writes, [...PHOTO.slice(0, 3), '0106', ...PHOTO]);
  assert.deepEqual(camera.violations, []);
});

test('autofocus: waits for focus to lock before the full press (the real a7CR failure)', async () => {
  // Focus takes longer than the old half→full gap; a full press before lock is dropped.
  const { camera, client } = await connected({ bulb: true, focusMode: 'af', focusDelayMs: 60 });
  const { openedAt } = await client.openBulb();
  assert.ok(openedAt);
  assert.equal(camera.exposing, true);
  assert.equal(camera.droppedPresses, 0, 'full press must not arrive before focus locks');
  await client.closeBulb();
  assert.equal(camera.exposing, false);
  assert.deepEqual(camera.violations, []);
});

test('autofocus that never locks: no full press, clean error, safe to retry', async () => {
  const { camera, client } = await connected({ bulb: true, focusMode: 'af-fail' });
  await assert.rejects(client.openBulb(), (err) => /Autofocus couldn't lock/.test(err.message) && err.shutterClosed === true);
  assert.deepEqual(camera.writes, ['0107', '0106'], 'half press and release only');
  assert.equal(client.bulbUncertain, false, 'nothing was pressed fully, so nothing is unknown');
  await client.closeBulb(); // engine follow-up: no-op
  assert.deepEqual(camera.writes, ['0107', '0106']);
});

test('bulb close the camera never confirms: reported as unknown, never pressed again', async () => {
  const { camera, client } = await connected({ bulb: true });
  await client.openBulb();
  camera.shutterNotifies = false; // the "exposure ended" report never comes
  await assert.rejects(client.closeBulb(), (err) => /didn't confirm the exposure ended/.test(err.message) && err.retryable === false);
  await assert.rejects(client.closeBulb(), (err) => err.retryable === false);
  assert.equal(camera.writes.filter((w) => w === '0109').length, 2, 'open press + one close press, nothing more');
  assert.equal(camera.half || camera.full, false);
});

test('photo with autofocus waits for lock too', async () => {
  const { camera, client } = await connected({ focusMode: 'af', focusDelayMs: 60 });
  await client.triggerShutter();
  assert.equal(camera.pictures, 1);
  assert.equal(camera.droppedPresses, 0);
});

test('engine + Bluetooth: autofocus failure stops cleanly and can restart without reconnecting', async () => {
  const { client } = await connected({ bulb: true, focusMode: 'af-fail', latencyMs: 1 });
  const engine = new IntervalometerEngine(client, { secondMs: 60, closeBulbRetryMs: 5 });
  engine.start(bulbSettings(3, 3, { stopAfterEnabled: true, stopAfterCount: 3 }));
  await new Promise((resolve) => engine.on('update', (s) => { if (s.runState === 'stopped') resolve(); }));
  assert.match(engine.state.stopReason, /Autofocus couldn't lock/);
  assert.doesNotMatch(engine.state.stopReason, /Could not close|didn't press the shutter again/);
  assert.equal(engine.start(bulbSettings(3, 3)).ok, true);
  await engine.stop();
});

test('bulb (toggle): click opens, click closes', async () => {
  const { camera, client } = await connected({ bulb: true });
  await client.openBulb();
  assert.equal(camera.exposing, true);
  await client.closeBulb();
  assert.equal(camera.exposing, false);
  assert.deepEqual(camera.writes, [...PHOTO, ...PHOTO]);
  assert.equal(camera.pictures, 1);
  assert.deepEqual(camera.violations, []);
});

test('bulb (toggle): close is a no-op when nothing is open — never re-opens', async () => {
  const { camera, client } = await connected({ bulb: true });
  await client.closeBulb();
  await client.closeBulb();
  assert.deepEqual(camera.writes, []);
  assert.equal(camera.exposing, false);
});

test('bulb (toggle): retrying a close that registered only finishes releasing', async () => {
  const { camera, client } = await connected({ bulb: true });
  await client.openBulb();
  camera.failNextWrites = ['0108']; // close click: full up fails after the toggle registered
  await assert.rejects(client.closeBulb());
  assert.equal(camera.exposing, false, 'the camera closed the shutter');

  await client.closeBulb(); // what the engine's retry does
  assert.equal(camera.exposing, false, 'retry must not re-open it');
  assert.deepEqual(camera.writes.slice(-2), ['0108', '0106']);
  assert.deepEqual(camera.violations, []);
});

test('bulb (toggle): unknown outcome is reported, not guessed', async () => {
  const { camera, client } = await connected({ bulb: true });
  await client.openBulb();
  camera.dropAckFor = ['0109']; // close press reaches the camera, ack is lost
  await assert.rejects(client.closeBulb(), /Timed out/);
  const writesBefore = camera.writes.length;
  await assert.rejects(client.closeBulb(), (err) => /didn't press the shutter again/.test(err.message) && err.retryable === false);
  assert.equal(camera.writes.filter((w) => w === '0109').length, 2, 'no extra full press on retry');
  assert.ok(camera.writes.length >= writesBefore);

  await client.connect({}); // reconnecting clears the uncertainty
  assert.equal(client.bulbUncertain, false);
});

test('bulb (toggle): unconfirmed open is reported and never followed by another press', async () => {
  // Camera ignores the press (e.g. autofocus can't lock): no shutter report.
  const { camera, client } = await connected({ bulb: true, shutterNotifies: false });
  await assert.rejects(client.openBulb(), /didn't open the shutter[\s\S]*manual focus/);
  await assert.rejects(client.closeBulb(), (err) => err.retryable === false);
  assert.equal(camera.writes.filter((w) => w === '0109').length, 1, 'only the original press');
  assert.equal(camera.half || camera.full, false, 'buttons released');
});

test('engine + Bluetooth: unconfirmed open stops the run without a second press', async () => {
  const { camera, client } = await connected({ bulb: true, shutterNotifies: false, latencyMs: 1 });
  const engine = new IntervalometerEngine(client, { secondMs: 60, closeBulbRetryMs: 5 });
  engine.start(bulbSettings(5, 10, { stopAfterEnabled: true, stopAfterCount: 10 }));
  await new Promise((resolve) => engine.on('update', (s) => { if (s.runState === 'stopped') resolve(); }));
  assert.match(engine.state.stopReason, /didn't open the shutter/);
  assert.match(engine.state.stopReason, /didn't press the shutter again/);
  assert.doesNotMatch(engine.state.stopReason, /after 3 attempts/, 'unsafe close must not be retried');
  assert.equal(camera.writes.filter((w) => w === '0109').length, 1);
  assert.equal(engine.start(bulbSettings(5, 10)).ok, false, 'blocked until reconnect');
});

test('bulb: camera not in BULB takes a normal photo — reported, no second press', async () => {
  // bulb: false → the fake camera fires at its own shutter speed: open, then closed.
  // The camera's "closed" report may arrive before openBulb() finishes or
  // just after; either way the outcome must be the same.
  for (const reportDelay of [5, 60]) {
    const { camera, client } = await connected({ bulb: false, latencyMs: 5 });
    const notifyShutter = camera._notifyShutter.bind(camera);
    camera._notifyShutter = (active) => (active ? notifyShutter(true) : setTimeout(() => notifyShutter(false), reportDelay));

    let error = null;
    try {
      await client.openBulb();
      await new Promise((r) => setTimeout(r, reportDelay + 30)); // engine is now "exposing"
      await client.closeBulb();
    } catch (err) {
      error = err;
    }
    assert.match(error?.message ?? '', /normal photo/, `report delay ${reportDelay} ms`);
    assert.equal(error.shutterClosed, true);
    await client.closeBulb(); // any further close is a no-op
    assert.equal(camera.pictures, 1, 'exactly one photo, not two');
    assert.equal(camera.writes.filter((w) => w === '0109').length, 1, 'no second full press');
    assert.deepEqual(camera.violations, []);
  }
});

test('bulb: camera ends the exposure by itself (e.g. BULB Timer) — no second press', async () => {
  const { camera, client } = await connected(
    { bulb: true, latencyMs: 2 },
    { timing: { scanMs: 10, interCommandMs: 0, focusWaitMs: 150, shutterConfirmMs: 150, normalPhotoMaxMs: 5 } },
  );
  await client.openBulb();
  await new Promise((r) => setTimeout(r, 20));
  camera._setExposing(false); // camera closes on its own mid-exposure
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(client.closeBulb(), (err) => /ended the exposure by itself/.test(err.message) && err.shutterClosed === true);
  assert.equal(camera.exposing, false);
  assert.equal(camera.writes.filter((w) => w === '0109').length, 1, 'no close press that would open a new exposure');
});

test('engine + Bluetooth: not in BULB stops with a clear message and can restart without reconnecting', async () => {
  const { camera, client } = await connected({ bulb: false, latencyMs: 2 });
  const engine = new IntervalometerEngine(client, { secondMs: 60, closeBulbRetryMs: 5 });
  engine.start(bulbSettings(5, 3, { stopAfterEnabled: true, stopAfterCount: 10 }));
  await new Promise((resolve) => engine.on('update', (s) => { if (s.runState === 'stopped') resolve(); }));
  assert.match(engine.state.stopReason, /normal photo/);
  assert.equal(camera.pictures, 1);
  assert.equal(engine.start(bulbSettings(5, 3)).ok, true);
  await engine.stop();
});

test('openBulb reports when the shutter opened; close lead reflects write latency', async () => {
  const { client } = await connected({ bulb: true, latencyMs: 30 });
  const before = Date.now();
  const { openedAt } = await client.openBulb();
  assert.ok(openedAt >= before && openedAt <= Date.now());
  assert.ok(client.bulbCloseLeadMs >= 40, `lead ${client.bulbCloseLeadMs} ms should cover two ~30 ms writes`);
  await client.closeBulb();
});

test('engine + Bluetooth: exposure length is compensated for Bluetooth latency', async () => {
  // Slow writes (120 ms each) make the uncompensated error big — the closing
  // press alone is two writes, so ~240 ms plus the open confirmation — while
  // a 1 s exposure keeps ordinary timer jitter on a busy machine (parallel
  // test files) well inside the margin.
  const { camera, client } = await connected(
    { bulb: true, latencyMs: 120 },
    // Real-camera-like confirmation windows: a report takes write + notify ≈ 240 ms here.
    { timing: { scanMs: 10, interCommandMs: 0, focusWaitMs: 2000, shutterConfirmMs: 2000 } },
  );
  const toggles = [];
  const apply = camera._setExposing.bind(camera);
  camera._setExposing = (open) => { toggles.push(Date.now()); apply(open); };

  const engine = new IntervalometerEngine(client, { secondMs: 500, closeBulbRetryMs: 5 });
  engine.start(bulbSettings(2, 3, { stopAfterEnabled: true, stopAfterCount: 1 })); // 1000 ms "exposure"
  await new Promise((resolve) => engine.on('update', (s) => { if (s.runState === 'stopped') resolve(); }));

  assert.equal(toggles.length, 2);
  const exposure = toggles[1] - toggles[0];
  // Uncompensated this would be ≈ 1250+ ms.
  assert.ok(Math.abs(exposure - 1000) < 120, `exposure was ${exposure} ms, wanted ~1000`);
});

test('bulb (hold): press to open, release to close', async () => {
  const { camera, client } = await connected({ bulb: true, bulbStyle: 'hold' }, { bulbStyle: 'hold' });
  await client.openBulb();
  assert.equal(camera.exposing, true);
  assert.deepEqual(camera.writes, ['0107', '0109']);
  await client.closeBulb();
  assert.equal(camera.exposing, false);
  assert.deepEqual(camera.writes, PHOTO);
  assert.deepEqual(camera.violations, []);
});

test('commands never interleave, even when called concurrently', async () => {
  const { camera, client } = await connected();
  await Promise.all([client.triggerShutter(), client.triggerShutter(), client.triggerShutter()]);
  assert.deepEqual(camera.writes, [...PHOTO, ...PHOTO, ...PHOTO]);
  assert.deepEqual(camera.violations, []);
});

// ── Through the intervalometer engine ───────────────────────────────────────

test('engine + Bluetooth camera: bulb timelapse opens and closes every exposure', async () => {
  const { camera, client } = await connected({ bulb: true, latencyMs: 1 });
  const engine = new IntervalometerEngine(client, { secondMs: 60, closeBulbRetryMs: 5 });
  engine.start(bulbSettings(1, 2, { stopAfterEnabled: true, stopAfterCount: 3 }));
  await new Promise((resolve) => engine.on('update', (s) => { if (s.runState === 'stopped') resolve(); }));
  await engine.stop();

  assert.equal(engine.state.stopReason, 'reachedShotLimit');
  assert.equal(camera.pictures, 3);
  assert.equal(camera.exposing, false);
  assert.deepEqual(camera.violations, []);
});

test('engine + Bluetooth camera: stop mid-exposure closes the shutter', async () => {
  const { camera, client } = await connected({ bulb: true, latencyMs: 1 });
  const engine = new IntervalometerEngine(client, { secondMs: 60, closeBulbRetryMs: 5 });
  engine.start(bulbSettings(20, 10));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(camera.exposing, true);
  await engine.stop();
  assert.equal(camera.exposing, false);
  assert.deepEqual(camera.violations, []);
});
