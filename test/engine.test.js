import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IntervalometerEngine, validateSettings } from '../server/intervalometerEngine.js';
import { MockCameraClient } from '../server/mockCameraClient.js';

// One "second" of settings = SECOND real ms, so a 1 s interval runs in 50 ms.
const SECOND = 50;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const BASE = {
  minutes: 0, seconds: 1,
  bulbModeEnabled: false, bulbDelaySeconds: 1,
  stopAfterEnabled: false, stopAfterCount: 1,
  soundAlarmOnDisconnect: false,
};

/** Mock camera that records every call with a timestamp. */
async function recordingCamera({ latencyMs = 1 } = {}) {
  const camera = new MockCameraClient({ latencyMs });
  await camera.connect();
  camera.calls = [];
  for (const name of ['openBulb', 'closeBulb', 'triggerShutter']) {
    const original = camera[name].bind(camera);
    camera[name] = async () => { camera.calls.push({ name, at: Date.now() }); return original(); };
  }
  return camera;
}

function makeEngine(camera) {
  return new IntervalometerEngine(camera, { secondMs: SECOND, closeBulbRetryMs: 5 });
}

function untilStopped(engine) {
  return new Promise((resolve) => {
    if (engine.state.runState === 'stopped') return resolve(engine.state);
    engine.on('update', (s) => { if (s.runState === 'stopped') resolve(s); });
  });
}

const count = (camera, name) => camera.calls.filter((c) => c.name === name).length;

test('runs to the shot limit and stops', async () => {
  const camera = await recordingCamera();
  const engine = makeEngine(camera);
  const result = engine.start({ ...BASE, stopAfterEnabled: true, stopAfterCount: 3 });
  assert.equal(result.ok, true);

  const final = await untilStopped(engine);
  assert.equal(final.stopReason, 'reachedShotLimit');
  assert.equal(final.shotsTaken, 3);
  assert.equal(count(camera, 'triggerShutter'), 3);
});

test('stop then immediate restart never runs two loops', async () => {
  const camera = await recordingCamera();
  const engine = makeEngine(camera);
  engine.start(BASE);
  await wait(SECOND * 0.3); // first shot done, loop sleeping until the next slot
  await engine.stop();
  engine.start(BASE);
  await wait(SECOND * 2.7);
  await engine.stop();

  // Restart fires at 0, 1, 2 → 3 shots, plus the 1 from the first run.
  const shots = count(camera, 'triggerShutter');
  assert.ok(shots <= 4, `expected at most 4 shots, got ${shots}`);
});

test('start while running is refused', async () => {
  const camera = await recordingCamera();
  const engine = makeEngine(camera);
  engine.start(BASE);
  const second = engine.start(BASE);
  assert.equal(second.ok, false);
  assert.match(second.error, /already running/);
  await engine.stop();
});

test('camera error stops the run and the ticker', async () => {
  const camera = await recordingCamera();
  camera.triggerShutter = async () => { throw new Error('boom'); };
  const engine = makeEngine(camera);
  engine.start(BASE);
  const final = await untilStopped(engine);
  assert.equal(final.stopReason, 'error: boom');

  let updates = 0;
  engine.on('update', () => updates++);
  await wait(500);
  assert.equal(updates, 0, 'no updates should be emitted after the run ends');
});

test('disconnected camera stops with cameraDisconnected', async () => {
  const camera = await recordingCamera();
  await camera.disconnect();
  const engine = makeEngine(camera);
  engine.start(BASE);
  const final = await untilStopped(engine);
  assert.equal(final.stopReason, 'cameraDisconnected');
  assert.equal(count(camera, 'triggerShutter'), 0);
});

test('shots follow an absolute schedule despite camera latency', async () => {
  // Each shutter call takes 40% of the interval; relative scheduling would
  // drift by that much per shot.
  // A longer unit here: Windows timers are only ~15 ms precise.
  const unit = 200;
  const camera = await recordingCamera({ latencyMs: unit * 0.4 });
  const engine = new IntervalometerEngine(camera, { secondMs: unit });
  const startedAt = Date.now();
  engine.start({ ...BASE, stopAfterEnabled: true, stopAfterCount: 5 });
  await untilStopped(engine);

  const shots = camera.calls.filter((c) => c.name === 'triggerShutter');
  assert.equal(shots.length, 5);
  shots.forEach((shot, i) => {
    const expected = startedAt + i * unit;
    assert.ok(Math.abs(shot.at - expected) < unit * 0.25, `shot ${i} was ${shot.at - expected} ms off schedule`);
  });
  // Relative scheduling would put shot 4 about 4 × 80 ms = 320 ms late.
  assert.ok(shots[4].at - (startedAt + 4 * unit) < unit * 0.25);
});

test('bulb: every open is paired with a close', async () => {
  const camera = await recordingCamera();
  const engine = makeEngine(camera);
  engine.start({ ...BASE, seconds: 3, bulbModeEnabled: true, bulbDelaySeconds: 1, stopAfterEnabled: true, stopAfterCount: 2 });
  await untilStopped(engine);
  await engine.stop();
  assert.equal(count(camera, 'openBulb'), 2);
  assert.equal(count(camera, 'closeBulb'), 2);
});

test('bulb: stop during an exposure closes the shutter right away', async () => {
  const camera = await recordingCamera();
  const engine = makeEngine(camera);
  engine.start({ ...BASE, seconds: 30, bulbModeEnabled: true, bulbDelaySeconds: 20 }); // 1 s real exposure
  await wait(SECOND);
  assert.equal(engine.state.exposing, true);

  const stoppedAt = Date.now();
  await engine.stop();
  assert.equal(count(camera, 'closeBulb'), 1);
  assert.ok(Date.now() - stoppedAt < SECOND * 2, 'close should not wait for the full exposure');
  assert.equal(engine.state.exposing, false);
});

test('bulb: a failing close is retried', async () => {
  const camera = await recordingCamera();
  let failures = 2;
  const close = camera.closeBulb;
  camera.closeBulb = async () => {
    await close();
    if (failures-- > 0) throw new Error('busy');
  };
  const engine = makeEngine(camera);
  engine.start({ ...BASE, seconds: 3, bulbModeEnabled: true, bulbDelaySeconds: 1, stopAfterEnabled: true, stopAfterCount: 1 });
  const final = await untilStopped(engine);
  assert.equal(final.stopReason, 'reachedShotLimit');
  assert.equal(count(camera, 'closeBulb'), 3);
});

test('bulb: close failure after stop is still reported and blocks restart', async () => {
  const camera = await recordingCamera();
  camera.closeBulb = async () => { throw new Error('link dropped'); };
  const engine = makeEngine(camera);
  engine.start({ ...BASE, seconds: 30, bulbModeEnabled: true, bulbDelaySeconds: 20 });
  await wait(SECOND);
  await engine.stop();

  assert.match(engine.state.stopReason, /Could not close bulb/);
  const restart = engine.start(BASE);
  assert.equal(restart.ok, false);
  assert.match(restart.error, /reconnect/);

  engine.cameraReconnected();
  assert.equal(engine.start(BASE).ok, true);
  await engine.stop();
});

test('emergencyStop closes an open bulb', async () => {
  const camera = await recordingCamera();
  const engine = makeEngine(camera);
  engine.start({ ...BASE, seconds: 30, bulbModeEnabled: true, bulbDelaySeconds: 20 });
  await wait(SECOND);
  await engine.emergencyStop();
  assert.equal(engine.state.runState, 'stopped');
  assert.ok(count(camera, 'closeBulb') >= 1);
});

test('validation rejects unsafe or malformed settings', () => {
  const bad = [
    [undefined, /missing/],
    [{}, /Minutes/],
    [{ ...BASE, seconds: 0 }, /greater than 0/],
    [{ ...BASE, minutes: -1, seconds: 10 }, /between/],
    [{ ...BASE, seconds: 1.5 }, /whole number/],
    [{ ...BASE, seconds: '10' }, /whole number/],
    [{ ...BASE, seconds: NaN }, /whole number/],
    [{ ...BASE, minutes: 60 }, /between/],
    [{ ...BASE, seconds: 10, bulbModeEnabled: true, bulbDelaySeconds: 0 }, /between/],
    [{ ...BASE, seconds: 10, bulbModeEnabled: true, bulbDelaySeconds: 10 }, /needs an interval longer than 10 s/],
    [{ ...BASE, stopAfterEnabled: true, stopAfterCount: 0 }, /between/],
  ];
  for (const [input, pattern] of bad) {
    const { error } = validateSettings(input);
    assert.match(error ?? '', pattern, `for ${JSON.stringify(input)}`);
  }
});

test('validation ignores fields for disabled options and coerces flags', () => {
  const { settings, error } = validateSettings({ ...BASE, bulbDelaySeconds: 'junk', stopAfterCount: -5, bulbModeEnabled: 'yes' });
  assert.equal(error, undefined);
  assert.equal(settings.bulbModeEnabled, false);
  assert.equal(settings.stopAfterEnabled, false);
});

test('start with a bad body does not fire the shutter', async () => {
  const camera = await recordingCamera();
  const engine = makeEngine(camera);
  const result = engine.start({});
  assert.equal(result.ok, false);
  await wait(100);
  assert.equal(camera.calls.length, 0);
  assert.equal(engine.state.runState, 'idle');
});
