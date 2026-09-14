// Bluetooth diagnostics — run before your first shoot:
//
//   npm run bluetooth:check                 scan and list Sony cameras
//   npm run bluetooth:check -- --shutter    also connect and take ONE photo
//
// Nothing here opens a bulb exposure.

import { parseArgs } from 'node:util';
import { WindowsBleTransport, ensureBridgeBuilt } from '../server/ble/windowsBleTransport.js';
import { SonyBleCameraClient } from '../server/ble/sonyBleCameraClient.js';

const { values } = parseArgs({ options: { shutter: { type: 'boolean' }, seconds: { type: 'string' } } });
const scanSeconds = Number(values.seconds ?? 8);

const step = (text) => console.log(`\n▸ ${text}`);
const ok = (text) => console.log(`  ✓ ${text}`);
const bad = (text) => console.log(`  ✗ ${text}`);

let transport;
try {
  step('Building the Windows Bluetooth helper');
  ok(await ensureBridgeBuilt());

  transport = new WindowsBleTransport();
  const camera = new SonyBleCameraClient({ transport, timing: { scanMs: scanSeconds * 1000 } });

  step(`Scanning for ${scanSeconds} s…`);
  let devices = 0;
  const addresses = new Set();
  transport.on('advert', (a) => { if (!addresses.has(a.address)) { addresses.add(a.address); devices++; } });
  const cameras = await camera.discover();
  ok(`Bluetooth works — heard ${devices} device${devices === 1 ? '' : 's'} nearby`);

  if (cameras.length === 0) {
    bad('No Sony camera found. On the camera:');
    console.log('    Network › Bluetooth › Bluetooth Function: On');
    console.log('    Network › Bluetooth › Bluetooth Rmt Ctrl: On');
    console.log('    First time only: Network › Bluetooth › Pairing (keep that screen open)');
    process.exitCode = 1;
  } else {
    for (const c of cameras) {
      ok(`${c.name}  address ${c.host}  signal ${c.rssi} dBm  ${c.pairingEnabled ? 'READY TO PAIR' : 'not in pairing mode'}  (protocol 0x${(c.protocolVersion ?? 0).toString(16)}, mode byte 0x${(c.modeByte ?? 0).toString(16)})`);
    }
  }

  if (values.shutter && cameras.length) {
    step(`Connecting to ${cameras[0].name} (confirm pairing on the camera if it asks)`);
    camera.on('pairing', () => console.log('  … pairing requested — press OK on the camera'));
    camera.on('status', (s) => console.log(`  camera says: ${JSON.stringify(s)}`));
    await camera.connect({ host: cameras[0].host });
    ok(`Connected and subscribed to status (${camera.displayName})`);

    step('Taking one photo (camera should NOT be in BULB for this test)');
    await camera.triggerShutter();
    ok('Camera confirmed the shutter fired');
    await camera.disconnect();
  } else if (!values.shutter && cameras.length) {
    console.log('\nNext: npm run bluetooth:check -- --shutter   (takes one photo)');
  }
} catch (err) {
  bad(err.message);
  process.exitCode = 1;
} finally {
  transport?.stop();
}
