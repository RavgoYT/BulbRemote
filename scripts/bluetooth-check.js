// Bluetooth diagnostics — run before your first shoot:
//
//   npm run bluetooth:check                  scan and list Sony cameras
//   npm run bluetooth:check -- --shutter     also connect and take ONE photo
//   npm run bluetooth:check -- --bulb        connect and take TWO short bulb
//                                            exposures, printing a timeline
//        [--bulb-seconds=3] [--gap-seconds=10] [--bulb-style=toggle|hold]
//
// The --bulb test needs the camera in M, shutter speed BULB, BULB Timer off,
// manual focus. Copy the whole output into a message if anything looks off.

import { parseArgs } from 'node:util';
import { WindowsBleTransport, ensureBridgeBuilt } from '../server/ble/windowsBleTransport.js';
import { SonyBleCameraClient, BULB_STYLES } from '../server/ble/sonyBleCameraClient.js';

const { values } = parseArgs({
  options: {
    shutter: { type: 'boolean' },
    bulb: { type: 'boolean' },
    seconds: { type: 'string' },
    'bulb-seconds': { type: 'string' },
    'gap-seconds': { type: 'string' },
    'bulb-style': { type: 'string' },
  },
});
const scanSeconds = Number(values.seconds ?? 8);
const bulbSeconds = Number(values['bulb-seconds'] ?? 3);
const gapSeconds = Number(values['gap-seconds'] ?? 10);
const bulbStyle = values['bulb-style'] ?? 'toggle';
if (!BULB_STYLES.includes(bulbStyle)) throw new Error(`--bulb-style must be ${BULB_STYLES.join(' or ')}`);

const step = (text) => console.log(`\n▸ ${text}`);
const ok = (text) => console.log(`  ✓ ${text}`);
const bad = (text) => console.log(`  ✗ ${text}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let transport;
let camera;
try {
  step('Building the Windows Bluetooth helper');
  ok(await ensureBridgeBuilt());

  transport = new WindowsBleTransport();
  camera = new SonyBleCameraClient({ transport, bulbStyle, timing: { scanMs: scanSeconds * 1000 } });

  step(`Scanning for ${scanSeconds} s…`);
  const addresses = new Set();
  transport.on('advert', (a) => addresses.add(a.address));
  const cameras = await camera.discover();
  ok(`Bluetooth works — heard ${addresses.size} device${addresses.size === 1 ? '' : 's'} nearby`);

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

  if ((values.shutter || values.bulb) && cameras.length) {
    const t0 = Date.now();
    camera.on('trace', ({ at, text }) => console.log(`  ${String(((at - t0) / 1000).toFixed(3)).padStart(8)} s  ${text}`));

    step(`Connecting to ${cameras[0].name} (confirm pairing on the camera if it asks)`);
    camera.on('pairing', () => console.log('  … pairing requested — press OK on the camera'));
    await camera.connect({ host: cameras[0].host });
    ok(`Connected and subscribed to status (${camera.displayName})`);

    if (values.shutter) {
      step('Taking one photo (camera should NOT be in BULB for this test)');
      await camera.triggerShutter();
      ok('Camera confirmed the shutter fired');
    }

    if (values.bulb) {
      for (let i = 1; i <= 2; i++) {
        step(`Bulb exposure ${i} of 2: ${bulbSeconds} s, style ${bulbStyle} — watch the camera`);
        const { openedAt } = await camera.openBulb();
        await wait(openedAt + bulbSeconds * 1000 - camera.bulbCloseLeadMs - Date.now());
        await camera.closeBulb();
        ok(`Close sent. Check on the camera that exposure ${i} ended and lasted about ${bulbSeconds}″.`);
        if (i === 1) {
          step(`Waiting ${gapSeconds} s (lets Long Exposure NR / card writing finish), still recording camera reports`);
          await wait(gapSeconds * 1000);
        }
      }
      step('Watching for late camera reports for 5 s');
      await wait(5000);
      ok('Bulb test finished. Send the whole output, plus the exposure lengths the camera saved.');
    }
    await camera.disconnect();
  } else if (!values.shutter && !values.bulb && cameras.length) {
    console.log('\nNext: npm run bluetooth:check -- --shutter   (takes one photo)');
    console.log('      npm run bluetooth:check -- --bulb      (two short bulb exposures; camera in BULB)');
  }
} catch (err) {
  bad(err.message);
  process.exitCode = 1;
  if (camera?.bulbOpen || camera?.bulbUncertain) {
    bad('An exposure may still be open — check the camera and end it there if needed.');
  }
} finally {
  transport?.stop();
}
