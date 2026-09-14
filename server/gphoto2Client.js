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
 *   gphoto2 --auto-detect          # confirms it sees the camera at all
 *   gphoto2 --list-config          # full list of controllable properties
 *   gphoto2 --list-config | grep -i bulb   # look for anything bulb-related
 *
 * gphoto2 has no native Windows build. On Windows this runs it inside WSL
 * (`wsl gphoto2 ...`), with the camera's USB device passed through to WSL by
 * usbipd-win — see README. Set GPHOTO2_COMMAND to override the command, e.g.
 * "gphoto2" if it's on PATH some other way.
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
  constructor({ command = process.env.GPHOTO2_COMMAND, platform = process.platform } = {}) {
    const words = (command || (platform === 'win32' ? 'wsl gphoto2' : 'gphoto2')).trim().split(/\s+/);
    this.file = words[0];
    this.prefixArgs = words.slice(1);
    this.displayName = 'USB camera (gphoto2)';
    this.connected = false;
  }

  async _gphoto2(args) {
    try {
      return await run(this.file, [...this.prefixArgs, ...args], { windowsHide: true, timeout: 60000 });
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error(this.file === 'wsl'
          ? 'WSL is not installed. gphoto2 needs WSL on Windows — see README "USB on Windows".'
          : `"${this.file}" was not found. Install gphoto2 or set GPHOTO2_COMMAND.`);
      }
      const detail = (err.stderr || err.message || '').trim().split(/\r?\n/).pop();
      throw new Error(`gphoto2 failed: ${detail}`);
    }
  }

  async connect() {
    const { stdout } = await this._gphoto2(['--auto-detect']);
    if (!/usb/i.test(stdout)) {
      throw new Error('gphoto2 did not find a USB-connected camera. Is it in PC Remote / USB tether mode (and attached to WSL on Windows)?');
    }
    this.connected = true;
  }

  async disconnect() {
    this.connected = false;
  }

  async openBulb() {
    if (!this.connected) throw new Error('Not connected');
    // 🚧 Verify "bulb" is the right config key for your model (see class doc).
    // 🚧 Each call is a separate gphoto2 process; many cameras end the bulb
    //    when that process's USB session closes. See README "What's real vs. stubbed".
    await this._gphoto2(['--set-config-value', 'bulb=1']);
  }

  async closeBulb() {
    if (!this.connected) throw new Error('Not connected');
    await this._gphoto2(['--set-config-value', 'bulb=0']);
  }

  async triggerShutter() {
    if (!this.connected) throw new Error('Not connected');
    await this._gphoto2(['--capture-image']);
  }

  isReachable() {
    return this.connected;
  }
}
