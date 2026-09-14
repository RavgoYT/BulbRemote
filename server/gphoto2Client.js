import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Wraps the `gphoto2` CLI for USB tethering instead of hand-rolling raw USB
 * PTP framing. gphoto2's Sony support varies a lot by model/firmware — the
 * a7CR is recent enough that I can't tell you with confidence which config
 * keys it exposes for bulb control. First thing to do once the camera is
 * plugged in:
 *
 *   brew install gphoto2
 *   gphoto2 --auto-detect          # confirms it sees the camera at all
 *   gphoto2 --list-config          # full list of controllable properties
 *   gphoto2 --list-config | grep -i bulb   # look for anything bulb-related
 *
 * The config key used below ("bulb") is gphoto2's common convention across
 * several camera families, but confirm it's actually present for your body
 * before trusting openBulb()/closeBulb() — if it's not there, `--capture-image`
 * with a manually-set shutter speed (non-bulb long exposure) may be your
 * more reliable fallback for anything up to the camera's max timed shutter
 * speed (usually 30s), which covers a lot of intervalometer use cases even
 * without true bulb support.
 */
export class Gphoto2Client {
  constructor() {
    this.connected = false;
  }

  async connect() {
    const { stdout } = await run('gphoto2', ['--auto-detect']);
    if (!/usb/i.test(stdout)) {
      throw new Error('gphoto2 did not find a USB-connected camera. Is it in PC Remote / USB tether mode?');
    }
    this.connected = true;
  }

  async disconnect() {
    this.connected = false;
  }

  async openBulb() {
    if (!this.connected) throw new Error('Not connected');
    // 🚧 Verify "bulb" is the right config key for your model (see class doc).
    await run('gphoto2', ['--set-config-value', 'bulb=1']);
  }

  async closeBulb() {
    if (!this.connected) throw new Error('Not connected');
    await run('gphoto2', ['--set-config-value', 'bulb=0']);
  }

  async triggerShutter() {
    if (!this.connected) throw new Error('Not connected');
    await run('gphoto2', ['--capture-image']);
  }

  isReachable() {
    return this.connected;
  }
}
