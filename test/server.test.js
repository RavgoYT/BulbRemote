import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import { createBulbRemoteServer } from '../server/app.js';
import { IntervalometerEngine } from '../server/intervalometerEngine.js';
import { MockCameraClient } from '../server/mockCameraClient.js';
import { SonyBleCameraClient } from '../server/ble/sonyBleCameraClient.js';
import { FakeSonyBleCamera } from './fakeSonyBleCamera.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const siteDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'site');
const TOKEN = 'a'.repeat(32);
const SETTINGS = {
  bulbModeEnabled: false, exposureMinutes: 0, exposureSeconds: 1, gapSeconds: 30,
  stopAfterEnabled: false, stopAfterCount: 1, soundAlarmOnDisconnect: false,
};
const quietLog = { error() {}, warn() {}, log() {} };

async function startServer({ backend = 'mock', lan = false, camera = new MockCameraClient({ latencyMs: 1 }), discover } = {}) {
  const engine = new IntervalometerEngine(camera);
  const instance = createBulbRemoteServer({
    camera, engine, publicDir, siteDir, log: quietLog,
    config: { backend, lan, token: TOKEN },
    ...(discover ? { discover } : {}),
  });
  await new Promise((r) => instance.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${instance.server.address().port}`;

  const call = async (route, { method = 'GET', body, token = TOKEN, rawBody } = {}) => {
    const res = await fetch(base + route, {
      method,
      headers: {
        ...(token ? { 'X-BulbRemote-Token': token } : {}),
        ...(body !== undefined || rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    return { status: res.status, data: await res.json().catch(() => null), text: res.headers.get('content-type')?.includes('html') ? await res.text() : null };
  };

  const close = async () => {
    await engine.stop();
    for (const client of instance.wss.clients) client.terminate();
    instance.wss.close();
    await new Promise((r) => instance.server.close(r));
  };
  return { ...instance, engine, camera, base, call, close };
}

let s;
before(async () => { s = await startServer(); });
after(async () => { await s.close(); });

test('website at /, app at /app/ (with /app redirecting)', async () => {
  const site = await fetch(s.base + '/');
  assert.equal(site.status, 200);
  const siteHtml = await site.text();
  assert.match(siteHtml, /href="\/?app\/"/, 'website links to the app');
  assert.doesNotMatch(siteHtml, /bulbremote-token/, 'no token on the public website');

  const redirect = await fetch(s.base + '/app', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/app/');
  const withToken = await fetch(s.base + '/app?token=abc', { redirect: 'manual' });
  assert.equal(withToken.headers.get('location'), '/app/?token=abc', 'phone links keep their token');
  const app = await fetch(s.base + '/app/', { redirect: 'manual' });
  assert.equal(app.status, 200, '/app/ itself must not redirect (Express treats /app and /app/ alike)');

  assert.equal((await fetch(s.base + '/app/app.js')).status, 200);
  assert.equal((await fetch(s.base + '/app/vendor/dm-sans/latin-400.css')).status, 200);
});

test('app page opened on localhost has the token written in', async () => {
  const res = await fetch(s.base + '/app/');
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, new RegExp(`<meta name="bulbremote-token" content="${TOKEN}"`));
});

test('API refuses requests without the right token', async () => {
  assert.equal((await s.call('/api/state', { token: null })).status, 401);
  assert.equal((await s.call('/api/state', { token: 'b'.repeat(32) })).status, 401);
  assert.equal((await s.call('/api/stop', { method: 'POST', token: null })).status, 401);
  assert.equal((await s.call('/api/state')).status, 200);
});

test('localhost mode rejects other Host names (DNS rebinding)', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request(s.base + '/api/state', { headers: { Host: 'evil.example:80', 'X-BulbRemote-Token': TOKEN } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

test('start before connecting is refused', async () => {
  const { status, data } = await s.call('/api/start', { method: 'POST', body: SETTINGS });
  assert.equal(status, 409);
  assert.match(data.error, /Connect/);
});

test('connect, bad settings, double start, stop', async () => {
  const connect = await s.call('/api/connect', { method: 'POST', body: {} });
  assert.equal(connect.status, 200);
  assert.equal(connect.data.model, 'Mock camera');

  const empty = await s.call('/api/start', { method: 'POST' });
  assert.equal(empty.status, 400);
  const negative = await s.call('/api/start', { method: 'POST', body: { ...SETTINGS, gapSeconds: -1 } });
  assert.equal(negative.status, 400);
  assert.equal(s.engine.state.shotsTaken, 0);

  assert.equal((await s.call('/api/start', { method: 'POST', body: SETTINGS })).status, 200);
  assert.equal((await s.call('/api/start', { method: 'POST', body: SETTINGS })).status, 409);
  assert.equal((await s.call('/api/connect', { method: 'POST', body: {} })).status, 409);

  const stop = await s.call('/api/stop', { method: 'POST' });
  assert.equal(stop.status, 200);
  assert.equal(stop.data.sessionState.runState, 'stopped');
});

test('malformed JSON gets a 400, not a crash', async () => {
  const { status, data } = await s.call('/api/start', { method: 'POST', rawBody: '{nope' });
  assert.equal(status, 400);
  assert.match(data.error, /JSON/);
});

test('errors inside handlers return 500 and the server keeps running', async () => {
  const camera = new MockCameraClient({ latencyMs: 1 });
  camera.disconnect = async () => { throw new Error('usb gone'); };
  const other = await startServer({ camera, discover: async () => { throw new Error('no network'); } });
  try {
    const discover = await other.call('/api/discover');
    assert.equal(discover.status, 500);
    assert.match(discover.data.error, /no network/);

    // disconnect cleanup errors are swallowed on purpose
    assert.equal((await other.call('/api/disconnect', { method: 'POST' })).status, 200);
    assert.equal((await other.call('/api/state')).status, 200);
  } finally {
    await other.close();
  }
});

test('failed connect leaves the camera disconnected', async () => {
  const camera = new MockCameraClient({ latencyMs: 1 });
  camera.connect = async function () { this.connected = true; throw new Error('OpenSession failed'); };
  const other = await startServer({ camera });
  try {
    const { status, data } = await other.call('/api/connect', { method: 'POST', body: {} });
    assert.equal(status, 502);
    assert.equal(data.state, 'failed');
    assert.equal(camera.isReachable(), false);
  } finally {
    await other.close();
  }
});

test('sony backend requires a valid host', async () => {
  const other = await startServer({ backend: 'sony' });
  try {
    assert.equal((await other.call('/api/connect', { method: 'POST', body: {} })).status, 400);
    assert.equal((await other.call('/api/connect', { method: 'POST', body: { host: 'not a host!' } })).status, 400);
  } finally {
    await other.close();
  }
});

test('bluetooth backend: discover, connect without an address, bulb shot, pairing status', async () => {
  const fake = new FakeSonyBleCamera({ bulb: true, latencyMs: 1 });
  const camera = new SonyBleCameraClient({ transport: fake, log: quietLog, timing: { scanMs: 5, interCommandMs: 0, shutterConfirmMs: 150 } });
  const other = await startServer({ backend: 'bluetooth', camera, discover: () => camera.discover() });
  try {
    const statuses = [];
    camera.on('pairing', () => statuses.push('pairing'));

    const discover = await other.call('/api/discover');
    assert.equal(discover.status, 200);
    assert.deepEqual(discover.data.found.map((c) => c.name), ['ILCE-7CR']);

    fake.connect = async function (address) {
      this.emit('pairing', { state: 'requested' });
      return FakeSonyBleCamera.prototype.connect.call(this, address);
    };
    const connect = await other.call('/api/connect', { method: 'POST', body: { host: '' } });
    assert.equal(connect.status, 200);
    assert.equal(connect.data.model, 'ILCE-7CR');
    assert.deepEqual(statuses, ['pairing']);

    const start = await other.call('/api/start', { method: 'POST', body: { ...SETTINGS, bulbModeEnabled: true, exposureSeconds: 20, gapSeconds: 10 } });
    assert.equal(start.status, 200);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(fake.exposing, true);
    assert.equal((await other.call('/api/stop', { method: 'POST' })).status, 200);
    assert.equal(fake.exposing, false);
    assert.deepEqual(fake.violations, []);

    fake.drop();
    assert.equal(other.getConnectionStatus().state, 'disconnected');
  } finally {
    await other.close();
  }
});

test('port already in use is reported as a server error, not an uncaught exception', async () => {
  const other = await startServer();
  const port = other.server.address().port;
  const second = await startServer();
  await new Promise((r) => second.server.close(r));
  let uncaught = null;
  const onUncaught = (err) => { uncaught = err; };
  process.once('uncaughtException', onUncaught);
  try {
    const error = await new Promise((resolve) => {
      second.server.once('error', resolve);
      setTimeout(() => resolve(null), 1000); // without the fix the error is thrown before our listener runs
      second.server.listen(port, '127.0.0.1');
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(uncaught, null, `uncaught exception: ${uncaught?.message}`);
    assert.equal(error?.code, 'EADDRINUSE');
  } finally {
    process.off('uncaughtException', onUncaught);
    await other.close();
    second.wss.close();
  }
});

test('WebSocket needs the token and sends current state on connect', async () => {
  const wsBase = s.base.replace('http', 'ws');

  const refused = await new Promise((resolve) => {
    const ws = new WebSocket(`${wsBase}/ws`);
    ws.on('open', () => { ws.close(); resolve(false); });
    ws.on('error', () => resolve(true));
  });
  assert.equal(refused, true);

  const crossSite = await new Promise((resolve) => {
    const ws = new WebSocket(`${wsBase}/ws?token=${TOKEN}`, { origin: 'https://evil.example' });
    ws.on('open', () => { ws.close(); resolve(false); });
    ws.on('error', () => resolve(true));
  });
  assert.equal(crossSite, true);

  const types = await new Promise((resolve, reject) => {
    const seen = [];
    const ws = new WebSocket(`${wsBase}/ws?token=${TOKEN}`);
    ws.on('message', (data) => {
      seen.push(JSON.parse(data).type);
      if (seen.length === 2) { ws.close(); resolve(seen); }
    });
    ws.on('error', reject);
  });
  assert.deepEqual(types.sort(), ['connectionStatus', 'sessionState']);
});
