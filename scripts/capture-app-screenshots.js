// Captures the phone screenshots used on the website from a running
// BulbRemote server (any backend — the mock is fine):
//
//   npm start                                   (in another window)
//   node scripts/capture-app-screenshots.js [http://localhost:8787]
//
// Drives headless Chrome/Edge over the DevTools protocol: an iPhone-width
// viewport 797 px tall — an iPhone's 844 px screen minus the 47 px status bar
// the website's phone frame draws above it — example lens settings, connects the server's camera, then saves
// site/assets/app-dark.png and site/assets/app-red.png.
//
// With the mock backend the header would read "Mock camera"; the capture
// shows "ILCE-7CR" instead — what the app displays when connected to an a7CR.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = (process.argv[2] || 'http://localhost:8787').replace(/\/$/, '');
const out = path.join(root, 'site', 'assets');
fs.mkdirSync(out, { recursive: true });

const browserPath = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
].find((p) => fs.existsSync(p));
if (!browserPath) throw new Error('Needs Google Chrome or Microsoft Edge.');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9333;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bulbremote-shots-'));
const chrome = spawn(browserPath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, 'about:blank',
], { stdio: 'ignore' });

async function devtools() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
      if (res.ok) return (await res.json()).webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await wait(200);
  }
  throw new Error('Headless browser did not start.');
}

function session(url) {
  const ws = new WebSocket(url);
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      listeners.get(msg.method).splice(0).forEach((fn) => fn(msg.params));
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const once = (method) => new Promise((resolve) => {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(resolve);
  });
  return new Promise((resolve) => ws.on('open', () => resolve({ send, once, close: () => ws.close() })));
}

const evaluate = async (page, expression) => {
  const { result, exceptionDetails } = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
};

async function load(page, url) {
  const loaded = page.once('Page.loadEventFired');
  await page.send('Page.navigate', { url });
  await loaded;
  await evaluate(page, 'document.fonts.ready.then(() => true)');
}

async function capture(page, file, theme) {
  await evaluate(page, `(() => {
    localStorage.setItem('bulbremote:prefs', JSON.stringify({
      version: 2, theme: ${JSON.stringify(theme)}, sensor: 'ILCE-7CR', focalMm: 20, aperture: 1.8,
      k: 2, exposureRule: 'manual', declinationDeg: 0, lensFormat: 'full', onFocusFail: 'skip',
    }));
    localStorage.setItem('bulbremote:settings:v2', JSON.stringify({
      bulbModeEnabled: true, exposureMinutes: 0, exposureSeconds: 8, gapSeconds: 3,
      stopAfterEnabled: true, stopAfterCount: 300, soundAlarmOnDisconnect: true,
    }));
    return true;
  })()`);
  await load(page, `${base}/app/`);
  await wait(1200); // WebSocket state + hint rendering
  await evaluate(page, `(() => {
    const label = document.getElementById('statusLabel');
    if (label.textContent !== 'No camera') label.textContent = 'ILCE-7CR';
    document.getElementById('message').textContent = '';
    return true;
  })()`);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(out, file), Buffer.from(data, 'base64'));
  console.log(`saved site/assets/${file}`);
}

try {
  const page = await session(await devtools());
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 797, deviceScaleFactor: 2, mobile: true });

  await load(page, `${base}/app/`);
  // Connect the server's camera so the header shows a connected state.
  await evaluate(page, `fetch('/api/connect', {
    method: 'POST',
    headers: { 'X-BulbRemote-Token': document.querySelector('meta[name="bulbremote-token"]').content, 'Content-Type': 'application/json' },
    body: '{}',
  }).then((r) => r.status)`);

  await capture(page, 'app-dark.png', 'dark');
  await capture(page, 'app-red.png', 'red');
  page.close();
} finally {
  chrome.kill();
  await wait(500);
  fs.rmSync(profile, { recursive: true, force: true });
}
