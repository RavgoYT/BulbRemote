import { EventEmitter } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(here, 'windows', 'BleBridge.cs');
const CACHE_DIR = path.join(here, '..', '..', '.cache');

/**
 * Bluetooth LE on Windows through BleBridge.cs, which is compiled on first
 * use with the C# compiler that ships with Windows — no Visual Studio, no
 * native Node modules (those have no Windows-on-ARM builds). The compiled
 * helper is cached in .cache/, named by a hash of its source, so editing the
 * .cs file rebuilds it automatically.
 *
 * Generic BLE only: scan / connect / subscribe / write, plus 'advert',
 * 'notify', 'connection' and 'pairing' events. Nothing Sony-specific.
 */
export class WindowsBleTransport extends EventEmitter {
  constructor({ log = console } = {}) {
    super();
    this.log = log;
    this.child = null;
    this.ready = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async start() {
    if (this.ready) return this.ready;
    this.ready = this._start().catch((err) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  async _start() {
    if (process.platform !== 'win32') {
      throw new Error('The Bluetooth backend currently runs on Windows only.');
    }
    const exe = await ensureBridgeBuilt();
    const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;

    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });

    const lines = readline.createInterface({ input: child.stdout });
    const readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Bluetooth helper did not start.')), 10000);
      this.once('ready', () => { clearTimeout(timer); resolve(); });
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
    });

    lines.on('line', (line) => this._onLine(line));
    child.on('exit', (code) => {
      this.child = null;
      this.ready = null;
      const error = new Error(`Bluetooth helper exited (code ${code})${stderr ? `: ${stderr.trim().split(/\r?\n/).pop()}` : ''}`);
      for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error); }
      this.pending.clear();
      this.emit('connection', { connected: false });
      this.emit('exit', error);
    });

    await readyPromise;
  }

  _onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.log.warn?.(`[ble] unparseable helper output: ${line}`);
      return;
    }
    if (message.event) {
      this.emit(message.event, message);
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message);
    else entry.reject(new Error(message.error || 'Bluetooth request failed.'));
  }

  async request(cmd, params = {}, timeoutMs = 30000) {
    await this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Bluetooth ${cmd} timed out.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, cmd, ...params }) + '\n');
    });
  }

  /** Scans for durationMs, calling onAdvert for every advertisement heard. */
  async scan(durationMs, onAdvert) {
    await this.start();
    const handler = (advert) => onAdvert(advert);
    this.on('advert', handler);
    try {
      return await this.request('scan', { durationMs }, durationMs + 10000);
    } finally {
      this.off('advert', handler);
    }
  }

  connect(address, timeoutMs = 15000) {
    // Pairing can wait up to 60 s for you to confirm on the camera.
    return this.request('connect', { address, timeoutMs }, timeoutMs + 65000);
  }

  subscribe(service, characteristic) {
    return this.request('subscribe', { service, characteristic });
  }

  write(service, characteristic, bytes) {
    return this.request('write', { service, characteristic, data: Buffer.from(bytes).toString('hex') }, 15000);
  }

  async disconnect() {
    if (!this.child) return;
    await this.request('disconnect', {}, 5000).catch(() => {});
  }

  stop() {
    this.child?.stdin.end();
    this.child?.kill();
    this.child = null;
    this.ready = null;
  }
}

// ── Building the helper ───────────────────────────────────────────────────

let buildPromise = null;

export function ensureBridgeBuilt() {
  buildPromise ??= buildBridge().catch((err) => {
    buildPromise = null;
    throw err;
  });
  return buildPromise;
}

async function buildBridge() {
  const source = fs.readFileSync(SOURCE);
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 12);
  const exe = path.join(CACHE_DIR, `ble-bridge-${hash}.exe`);
  if (fs.existsSync(exe)) return exe;

  const windir = process.env.windir || process.env.SystemRoot || 'C:\\Windows';
  const framework = findFrameworkDir(windir);
  const winmd = path.join(windir, 'System32', 'WinMetadata');
  const references = [
    path.join(framework, 'System.Runtime.dll'),
    path.join(framework, 'System.Runtime.InteropServices.WindowsRuntime.dll'),
    path.join(framework, 'System.Threading.Tasks.dll'),
    path.join(framework, 'System.Web.Extensions.dll'),
    path.join(winmd, 'Windows.Foundation.winmd'),
    path.join(winmd, 'Windows.Devices.winmd'),
    path.join(winmd, 'Windows.Storage.winmd'),
  ];
  const missing = references.filter((file) => !fs.existsSync(file));
  if (missing.length) {
    throw new Error(`Can't build the Bluetooth helper — missing Windows components: ${missing.join(', ')}`);
  }

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const temp = `${exe}.${process.pid}.tmp`;
  try {
    await run(path.join(framework, 'csc.exe'), [
      '/nologo', '/optimize+', '/platform:anycpu', '/target:exe', `/out:${temp}`,
      ...references.map((r) => `/r:${r}`),
      SOURCE,
    ], { windowsHide: true });
    fs.renameSync(temp, exe);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    const output = `${err.stdout || ''}${err.stderr || ''}`.trim();
    throw new Error(`Building the Bluetooth helper failed:\n${output || err.message}`);
  }

  // Remove helpers built from older versions of the source.
  for (const file of fs.readdirSync(CACHE_DIR)) {
    if (/^ble-bridge-[0-9a-f]{12}\.exe$/.test(file) && path.join(CACHE_DIR, file) !== exe) {
      fs.rmSync(path.join(CACHE_DIR, file), { force: true });
    }
  }
  return exe;
}

function findFrameworkDir(windir) {
  const base = path.join(windir, 'Microsoft.NET');
  const candidates = process.arch === 'arm64'
    ? ['FrameworkArm64', 'Framework64', 'Framework']
    : process.arch === 'x64' ? ['Framework64', 'Framework'] : ['Framework'];
  for (const name of candidates) {
    const dir = path.join(base, name, 'v4.0.30319');
    if (fs.existsSync(path.join(dir, 'csc.exe'))) return dir;
  }
  throw new Error('Can\'t build the Bluetooth helper — .NET Framework 4 (part of Windows 10/11) was not found.');
}
