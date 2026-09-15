import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IntervalometerEngine, validateSettings } from '../server/intervalometerEngine.js';
import { MockCameraClient } from '../server/mockCameraClient.js';

// One "second" of settings = SECOND real ms, so a 1 s interval runs in 50 ms.
const SECOND = 50;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const BASE = {
  bulbModeEnabled: false,
  exposureMinutes: 0, exposureSeconds: 1,
  gapSeconds: 1,
  stopAfterEnabled: false, stopAfterCount: 1,
  soundAlarmOnDisconnect: false,
};
const bulb = (exposureSeconds, gapSeconds, extra = {}) => ({ ...BASE, bulbModeEnabled: true, exposureSeconds, gapSeconds, ...extra });

/** Mock camera that records every call with start and end timestamps. */
async function recordingCamera({ latencyMs = 1 } = {}) {
  const camera = new MockCameraClient({ latencyMs });
  await camera.connect();
  camera.calls = [];
  for (const name of ['openBulb', 'closeBulb', 'triggerShutter']) {
    const original = camera[name].bind(camera);
    camera[name] = async () => {
      const call = { name, at: Date.now(), end: null };
      camera.calls.push(call);
      const result = await original();
      call.end = Date.now();
      return result;
    };
  }
  return camera;
}

function makeEngine(camera, secondMs = SECOND) {
  return new IntervalometerEngine(camera, { secondMs, closeBulbRetryMs: 5 });
}

function untilStopped(engine) {
  return new Promise((resolve) => {
    if (engine.state.runState === 'stopped') return resolve(engine.state);
    engine.on('update', (s) => { if (s.runState === 'stopped') resolve(s); });
  });
}

const calls = (camera, name) => camera.calls.filter((c) => c.name === name);
const count = (camera, name) => calls(camera, name).length;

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
  await wait(SECOND * 0.3); // first shot done, loop waiting out the gap
  await engine.stop();
  engine.start(BASE);
  await wait(SECOND * 2.7);
  await engine.stop();

  // Restart fires at about 0, 1, 2 → 3 shots, plus the 1 from the first run.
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

test('the interval is the gap after each shot, however long the shot took', async () => {
  // A longer unit here: Windows timers are only ~15 ms precise.
  const unit = 200;
  const camera = await recordingCamera({ latencyMs: unit * 0.4 }); // slow camera
  const engine = makeEngine(camera, unit);
  engine.start({ ...BASE, gapSeconds: 1, stopAfterEnabled: true, stopAfterCount: 4 });
  await untilStopped(engine);

  const shots = calls(camera, 'triggerShutter');
  assert.equal(shots.length, 4);
  for (let i = 1; i < shots.length; i++) {
    const gap = shots[i].at - shots[i - 1].end;
    assert.ok(Math.abs(gap - unit) < unit * 0.25, `gap before shot ${i} was ${gap} ms, wanted ~${unit}`);
  }
});

test('bulb: exposure length, then the gap counted from the close', async () => {
  const unit = 200;
  const camera = await recordingCamera({ latencyMs: 5 });
  const engine = makeEngine(camera, unit);
  engine.start(bulb(2, 1, { stopAfterEnabled: true, stopAfterCount: 2 })); // 400 ms open, 200 ms gap
  await untilStopped(engine);

  const opens = calls(camera, 'openBulb');
  const closes = calls(camera, 'closeBulb');
  assert.equal(opens.length, 2);
  assert.equal(closes.length, 2);
  const exposure = closes[0].at - opens[0].end;
  assert.ok(Math.abs(exposure - 2 * unit) < unit * 0.25, `exposure was ${exposure} ms`);
  const gap = opens[1].at - closes[0].end;
  assert.ok(Math.abs(gap - unit) < unit * 0.25, `gap was ${gap} ms`);
});

test('bulb: stop during an exposure closes the shutter right away', async () => {
  const camera = await recordingCamera();
  const engine = makeEngine(camera);
  engine.start(bulb(20, 5)); // 1 s real exposure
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
  engine.start(bulb(1, 2, { stopAfterEnabled: true, stopAfterCount: 1 }));
  const final = await untilStopped(engine);
  assert.equal(final.stopReason, 'reachedShotLimit');
  assert.equal(count(camera, 'closeBulb'), 3);
});

test('bulb: a close the backend says is unsafe to repeat is not retried', async () => {
  const camera = await recordingCamera();
  const close = camera.closeBulb;
  camera.closeBulb = async () => {
    await close();
    throw Object.assign(new Error('state unknown'), { retryable: false });
  };
  const engine = makeEngine(camera);
  engine.start(bulb(1, 2));
  const final = await untilStopped(engine);
  assert.match(final.stopReason, /state unknown/);
  assert.equal(count(camera, 'closeBulb'), 1);
  assert.equal(engine.start(BASE).ok, false, 'blocked until reconnect');
});

test('bulb: camera closed the shutter itself — reported, not treated as stuck', async () => {
  const camera = await recordingCamera();
  camera.closeBulb = async () => {
    throw Object.assign(new Error('The camera ended the exposure by itself'), { shutterClosed: true });
  };
  const engine = makeEngine(camera);
  engine.start(bulb(1, 2));
  const final = await untilStopped(engine);
  assert.match(final.stopReason, /ended the exposure by itself/);
  assert.doesNotMatch(final.stopReason, /Could not close/);
  assert.equal(engine.start(BASE).ok, true, 'fix the camera setting and go again — no reconnect needed');
  await engine.stop();
});

test('bulb: close failure after stop is still reported and blocks restart', async () => {
  const camera = await recordingCamera();
  camera.closeBulb = async () => { throw new Error('link dropped'); };
  const engine = makeEngine(camera);
  engine.start(bulb(20, 5));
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
  engine.start(bulb(20, 5));
  await wait(SECOND);
  await engine.emergencyStop();
  assert.equal(engine.state.runState, 'stopped');
  assert.ok(count(camera, 'closeBulb') >= 1);
});

test('skip mode: a skippable failure skips the frame and carries on', async () => {
  const camera = await recordingCamera();
  let attempt = 0;
  camera.triggerShutter = async () => {
    attempt++;
    if (attempt === 2) throw Object.assign(new Error("Autofocus couldn't lock"), { skippable: true, shutterClosed: true });
  };
  const engine = makeEngine(camera);
  engine.start({ ...BASE, onFocusFail: 'skip', stopAfterEnabled: true, stopAfterCount: 3 });
  const final = await untilStopped(engine);
  assert.equal(final.stopReason, 'reachedShotLimit');
  assert.equal(final.shotsTaken, 3, 'stop-after counts pictures actually taken');
  assert.equal(final.shotsSkipped, 1);
  assert.match(final.lastSkipReason, /Autofocus/);
});

test('stop mode (default): the same failure ends the run', async () => {
  const camera = await recordingCamera();
  camera.triggerShutter = async () => { throw Object.assign(new Error("Autofocus couldn't lock"), { skippable: true }); };
  const engine = makeEngine(camera);
  engine.start({ ...BASE, stopAfterEnabled: true, stopAfterCount: 3 });
  const final = await untilStopped(engine);
  assert.match(final.stopReason, /Autofocus/);
  assert.equal(final.shotsSkipped, 0);
});

test('skip mode gives up after too many skipped frames in a row', async () => {
  const camera = await recordingCamera();
  camera.triggerShutter = async () => { throw Object.assign(new Error('lens cap on?'), { skippable: true }); };
  const engine = makeEngine(camera);
  engine.start({ ...BASE, onFocusFail: 'skip' });
  const final = await untilStopped(engine);
  assert.match(final.stopReason, /5 frames in a row/);
  assert.equal(final.shotsSkipped, 5);
});

test('skip mode never skips errors that are not marked skippable', async () => {
  const camera = await recordingCamera();
  camera.triggerShutter = async () => { throw new Error('link dropped'); };
  const engine = makeEngine(camera);
  engine.start({ ...BASE, onFocusFail: 'skip' });
  const final = await untilStopped(engine);
  assert.equal(final.stopReason, 'error: link dropped');
  assert.equal(final.shotsSkipped, 0);
});

test('validation rejects unsafe or malformed settings', () => {
  const bad = [
    [undefined, /missing/],
    [{}, /Interval/],
    [{ ...BASE, gapSeconds: 0 }, /between 1/],
    [{ ...BASE, gapSeconds: -5 }, /between/],
    [{ ...BASE, gapSeconds: 1.5 }, /whole number/],
    [{ ...BASE, gapSeconds: '10' }, /whole number/],
    [{ ...BASE, gapSeconds: NaN }, /whole number/],
    [{ ...BASE, gapSeconds: 3601 }, /between/],
    [bulb(0, 5), /at least 1 second/],
    [bulb(60, 5), /between/],
    [{ ...bulb(10, 5), exposureMinutes: -1 }, /between/],
    [{ ...bulb(10, 5), exposureMinutes: 60 }, /between/],
    [{ ...BASE, stopAfterEnabled: true, stopAfterCount: 0 }, /between/],
  ];
  for (const [input, pattern] of bad) {
    const { error } = validateSettings(input);
    assert.match(error ?? '', pattern, `for ${JSON.stringify(input)}`);
  }
});

test('validation: exposure + interval can never conflict', () => {
  // The old model rejected a 10 s exposure with a 10 s interval.
  const { settings, error } = validateSettings(bulb(10, 1));
  assert.equal(error, undefined);
  assert.equal(settings.exposureTotalSeconds, 10);
  assert.equal(settings.gapSeconds, 1);

  const long = validateSettings({ ...bulb(30, 3), exposureMinutes: 2 });
  assert.equal(long.settings.exposureTotalSeconds, 150);
});

test('validation ignores fields for disabled options and coerces flags', () => {
  const { settings, error } = validateSettings({ ...BASE, exposureSeconds: 'junk', stopAfterCount: -5, bulbModeEnabled: 'yes' });
  assert.equal(error, undefined);
  assert.equal(settings.bulbModeEnabled, false);
  assert.equal(settings.stopAfterEnabled, false);
  assert.equal(settings.exposureTotalSeconds, 0);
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
