import { spawn } from 'node:child_process';

/**
 * Keeps the computer from going to sleep while a shoot is running — a
 * sleeping PC stops the intervalometer mid-timelapse. The screen may still
 * turn off; only system sleep is blocked. Closing a laptop lid can still
 * force sleep depending on your power settings.
 *
 * Each platform uses a built-in tool in a child process that holds the
 * "stay awake" request for as long as it lives, and exits by itself if this
 * server dies:
 *   Windows  PowerShell calling SetThreadExecutionState
 *   macOS    caffeinate -i -w <pid>
 *   Linux    systemd-inhibit
 */

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace BulbRemote -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
# ES_CONTINUOUS | ES_SYSTEM_REQUIRED (0x80000001 — written as a uint32 because
# PowerShell reads the hex literal as a negative Int32)
if ([BulbRemote.Power]::SetThreadExecutionState([uint32]2147483649) -eq 0) { throw 'SetThreadExecutionState failed' }
while (Get-Process -Id ${'$'}env:BULBREMOTE_PARENT_PID -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 5 }
`;

function commandFor(platform, pid) {
  switch (platform) {
    case 'win32':
      return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT]];
    case 'darwin':
      return ['caffeinate', ['-i', '-w', String(pid)]];
    case 'linux':
      return ['systemd-inhibit', ['--what=sleep:idle', '--who=BulbRemote', '--why=Timelapse running', 'tail', `--pid=${pid}`, '-f', '/dev/null']];
    default:
      return null;
  }
}

export class KeepAwake {
  constructor({ platform = process.platform, log = console } = {}) {
    this.platform = platform;
    this.log = log;
    this.child = null;
    this.failed = false; // once the helper fails, don't respawn it on every update
  }

  get active() {
    return this.child !== null;
  }

  start() {
    if (this.child || this.failed) return;
    const command = commandFor(this.platform, process.pid);
    if (!command) return;

    const [file, args] = command;
    const child = spawn(file, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: { ...process.env, BULBREMOTE_PARENT_PID: String(process.pid) },
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => this._warn(`${file} unavailable (${err.message})`));
    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = null;
        if (code) this._warn(stderr.trim() || `${file} exited with code ${code}`);
      }
    });
    this.child = child;
  }

  stop() {
    const child = this.child;
    this.child = null;
    child?.kill();
  }

  _warn(message) {
    if (this.failed) return;
    this.failed = true;
    this.log.warn(`[keep-awake] Could not stop the computer from sleeping: ${message}. Disable sleep manually for long shoots.`);
  }
}
