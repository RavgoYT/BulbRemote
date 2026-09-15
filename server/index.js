import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from './config.js';
import { MockCameraClient } from './mockCameraClient.js';
import { SonyCameraClient } from './sonyCameraClient.js';
import { Gphoto2Client } from './gphoto2Client.js';
import { SonyBleCameraClient } from '../shared/sonyBleCameraClient.js';
import { WindowsBleTransport } from './ble/windowsBleTransport.js';
import { IntervalometerEngine } from '../shared/intervalometerEngine.js';
import { KeepAwake } from './keepAwake.js';
import { createBulbRemoteServer } from './app.js';

const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let config;
try {
  config = loadConfig(rootDir);
} catch (err) {
  console.error(`BulbRemote: ${err.message}`);
  console.error('Usage: npm start -- [--backend=mock|sony|gphoto2] [--port=8787] [--lan] [--token=...]');
  process.exit(1);
}

// Starts on the mock so `npm start` gives you a fully working demo with zero
// hardware. `npm run start:bluetooth` / `start:sony` / `start:usb` pick the others.
const camera = {
  mock: () => new MockCameraClient(),
  bluetooth: () => new SonyBleCameraClient({ transport: new WindowsBleTransport(), bulbStyle: config.bulbStyle }),
  sony: () => new SonyCameraClient(),
  gphoto2: () => new Gphoto2Client(),
}[config.backend]();

const engine = new IntervalometerEngine(camera);

// Bluetooth timeline in the server window: every press/release with its
// round-trip time and every status report from the camera. This is what to
// send when something behaves unexpectedly.
camera.on?.('trace', ({ at, text }) => {
  const time = new Date(at).toTimeString().slice(0, 8) + '.' + String(at % 1000).padStart(3, '0');
  console.log(`  [bluetooth ${time}] ${text}`);
});
const keepAwake = new KeepAwake();
const { server } = createBulbRemoteServer({
  camera,
  engine,
  config,
  keepAwake,
  publicDir: path.join(rootDir, 'public'),
  siteDir: path.join(rootDir, 'site'),
  // Bluetooth finds cameras by scanning; the network backends use SSDP.
  ...(typeof camera.discover === 'function' ? { discover: () => camera.discover() } : {}),
});

// ── Crash and shutdown safety ───────────────────────────────────────────────
// Whatever happens to this process, try to leave the camera with its shutter
// closed.

async function makeCameraSafe(reason) {
  const timeout = new Promise((r) => setTimeout(r, 4000));
  await Promise.race([engine.emergencyStop(reason), timeout]);
  keepAwake.stop();
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nBulbRemote: ${signal} received — closing the shutter and disconnecting…`);
  await makeCameraSafe('serverShutdown');
  await Promise.race([camera.disconnect().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
  server.close();
  process.exit(0);
}

// SIGINT = Ctrl+C everywhere. SIGBREAK = Ctrl+Break on Windows. SIGHUP =
// the console window being closed on Windows (Node gets ~10 s to clean up).
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
  try {
    process.on(signal, () => shutdown(signal));
  } catch {
    // signal not supported on this platform
  }
}

process.on('uncaughtException', async (err) => {
  console.error('BulbRemote: unexpected error — making the camera safe before exiting.', err);
  await makeCameraSafe('error: server crashed');
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  // A bug, but not necessarily fatal: stop any shoot so the camera isn't left
  // in an unknown state, and keep serving the UI so you can see what happened.
  console.error('BulbRemote: unhandled promise rejection — stopping the shoot.', reason);
  makeCameraSafe('error: internal server error');
});

// ── Start ───────────────────────────────────────────────────────────────────

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`BulbRemote: port ${config.port} is already in use — BulbRemote is probably still running in another window.`);
    console.error(`  Stop that one first (Ctrl+C in its window), or run this one on another port: add -- --port=${config.port + 1}`);
  } else if (err.code === 'EACCES') {
    console.error(`BulbRemote: not allowed to listen on port ${config.port}. Try a port above 1024: npm start -- --port=8788`);
  } else {
    console.error('BulbRemote: server error', err);
  }
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  console.log(`BulbRemote running — backend: ${config.backend} (${camera.displayName})`);
  if (config.backend === 'bluetooth') console.log(`  Bulb style: ${config.bulbStyle} (--bulb-style=toggle|hold)`);
  console.log(`  App:      http://localhost:${config.port}/app/`);
  console.log(`  Website:  http://localhost:${config.port}/`);
  if (config.lan) {
    const addresses = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => i.address);
    console.log('  On your phone (same Wi-Fi) — open one of these links:');
    for (const address of addresses) console.log(`    http://${address}:${config.port}/app/?token=${config.token}`);
    console.log('  Anyone with that link can control the camera. Delete .bulbremote-token to change it.');
    if (process.platform === 'win32') {
      console.log('  Windows may ask to allow Node.js through the firewall — allow it on Private networks.');
    }
  } else {
    console.log('  Local only. To use it from your phone: npm run start:lan');
  }
});
