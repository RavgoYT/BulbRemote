// Three ways the app page can drive a camera, behind one interface:
//
//   ServerBackend   the BulbRemote server on this computer does the work
//                   (HTTP + WebSocket). Used when the page is served by it.
//   BrowserBackend  everything runs in the page over Web Bluetooth — no
//                   server. Used when the app is hosted as plain files
//                   (e.g. bulb.ravgo.dev/app) in Chrome or Edge.
//   NativeBackend   the same, over the phone's own Bluetooth. Used inside the
//                   iOS app (ios-app/).
//
// All expose: kind, init(), connect({ host }), disconnect(), discover(),
// start(settings), stop(), and call onConnection(status) / onSession(state)
// with the same shapes the server's WebSocket sends.

export class ServerBackend {
  constructor({ token, onConnection, onSession, onOffline }) {
    this.token = token;
    this.onConnection = onConnection;
    this.onSession = onSession;
    this.onOffline = onOffline;
    this.kind = 'mock';
  }

  async api(path, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: {
          'X-BulbRemote-Token': this.token,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error('Cannot reach the BulbRemote server. Is it still running?');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || data.message || `Request failed (${res.status})`), { data });
    return data;
  }

  async init() {
    this.#openSocket();
    try {
      const state = await this.api('/api/state');
      this.kind = state.backend || this.kind;
    } catch { /* the socket retry reports problems */ }
  }

  #openSocket() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/ws?token=${encodeURIComponent(this.token)}`);
    let opened = false;
    ws.onopen = () => { opened = true; this.onOffline(null); };
    ws.onmessage = (event) => {
      const { type, payload } = JSON.parse(event.data);
      if (type === 'connectionStatus') this.onConnection(payload);
      if (type === 'sessionState') this.onSession(payload);
    };
    ws.onclose = async () => {
      if (!opened) {
        // Refused before opening: server down or wrong token — ask the API which.
        try { await this.api('/api/state'); } catch (err) { this.onOffline(err.message); }
      }
      setTimeout(() => this.#openSocket(), 1000);
    };
  }

  connect({ host }) { return this.api('/api/connect', { method: 'POST', body: { host } }); }
  disconnect() { return this.api('/api/disconnect', { method: 'POST' }); }
  async discover() { return (await this.api('/api/discover')).found; }
  start(settings) { return this.api('/api/start', { method: 'POST', body: settings }); }
  stop() { return this.api('/api/stop', { method: 'POST' }); }
}

export class BrowserBackend {
  kind = 'web-bluetooth';
  connectingMessage = 'Pick your camera in the browser’s list.';
  backgroundNotice = 'Keep this tab open and in front during a shoot — browsers slow background tabs, which can lengthen exposures.';

  constructor({ onConnection, onSession, onNotice }) {
    this.onConnection = onConnection;
    this.onSession = onSession;
    this.onNotice = onNotice;
    this.status = { state: 'disconnected' };
    this.wakeLock = null;
    this.hiddenDuringRun = false;
  }

  static async isSupported() {
    if (!navigator.bluetooth?.requestDevice) return false;
    try {
      return navigator.bluetooth.getAvailability ? await navigator.bluetooth.getAvailability() : true;
    } catch {
      return true;
    }
  }

  async init() {
    // Loaded on demand: server-backed pages never need this code.
    const [transport, { SonyBleCameraClient }, { IntervalometerEngine }] = await Promise.all([
      this._createTransport(),
      import('./shared/sonyBleCameraClient.js'),
      import('./shared/intervalometerEngine.js'),
    ]);
    this.transport = transport;
    this.camera = new SonyBleCameraClient({ transport: this.transport, bulbStyle: 'toggle' });
    this.engine = new IntervalometerEngine(this.camera);

    this.engine.on('update', (state) => {
      this.onSession(state);
      this._keepAwake(state.runState === 'running');
      if (state.stopReason === 'cameraDisconnected' && this.status.state === 'connected') {
        this.#setStatus({ state: 'disconnected', message: 'The camera stopped responding.' });
      }
    });
    this.camera.on('disconnected', () => {
      if (this.status.state === 'connected') this.#setStatus({ state: 'disconnected', message: 'Lost the Bluetooth connection to the camera.' });
    });

    // Browsers slow timers in background tabs — say so if a shoot ran hidden.
    document.addEventListener('visibilitychange', () => {
      if (!this.engine.isRunning) return;
      if (document.hidden) {
        this.hiddenDuringRun = true;
      } else {
        this._keepAwake(true); // wake locks are released while hidden
        if (this.hiddenDuringRun) {
          this.onNotice(this.backgroundNotice);
          this.hiddenDuringRun = false;
        }
      }
    });
    window.addEventListener('beforeunload', (event) => {
      if (this.engine.isRunning || this.camera.bulbOpen) event.preventDefault();
    });
    window.addEventListener('pagehide', () => { this.engine.emergencyStop('pageClosed'); });

    this.onConnection(this.status);
    this.onSession(this.engine.state);
  }

  #setStatus(status) {
    this.status = status;
    this.onConnection(status);
  }

  async _createTransport() {
    const { WebBluetoothTransport } = await import('./shared/webBluetoothTransport.js');
    return new WebBluetoothTransport({ bluetooth: navigator.bluetooth });
  }

  async _keepAwake(on) {
    try {
      if (on && !this.wakeLock && 'wakeLock' in navigator && !document.hidden) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
      } else if (!on && this.wakeLock) {
        await this.wakeLock.release();
        this.wakeLock = null;
      }
    } catch { /* not allowed (battery saver, etc.) — the shoot still runs */ }
  }

  // Must run straight from a click: the browser's device picker needs user activation.
  async connect() {
    if (this.engine.isRunning) throw new Error('Stop the shoot before reconnecting.');
    this.#setStatus({ state: 'connecting', message: this.connectingMessage });
    try {
      // No awaits before the picker opens: browsers only allow it right after a click.
      if (this.camera.isReachable()) await this.camera.disconnect().catch(() => {});
      await this.camera.connect({});
      this.engine.cameraReconnected();
      this.#setStatus({ state: 'connected', host: null, model: this.camera.displayName });
    } catch (err) {
      const message = /user gesture/i.test(err.message)
        ? 'Your browser needs a direct tap to open its Bluetooth list — press Connect again.'
        : err.message;
      this.#setStatus({ state: 'failed', message });
      throw Object.assign(new Error(message), { data: { state: 'failed' } });
    }
    return this.status;
  }

  async disconnect() {
    if (this.engine.isRunning) await this.engine.stop('userDisconnected');
    await this.camera.disconnect().catch(() => {});
    this.#setStatus({ state: 'disconnected' });
    return this.status;
  }

  async discover() { return []; }

  async start(settings) {
    if (this.status.state !== 'connected') throw new Error('Connect to a camera first.');
    const result = this.engine.start(settings);
    if (!result.ok) throw new Error(result.error);
    return result;
  }

  async stop() {
    await this.engine.stop('userRequested');
    return { ok: true };
  }
}

/** Inside the iOS app: the same in-page engine, over the phone's own Bluetooth. */
export class NativeBackend extends BrowserBackend {
  kind = 'native-bluetooth';
  connectingMessage = 'Searching for your camera… If your iPhone asks to pair, tap Pair.';
  backgroundNotice = 'Keep BulbRemote open and in front during a shoot — iOS pauses apps in the background, which can lengthen exposures.';
  awake = false;

  static isSupported() {
    return Boolean(globalThis.Capacitor?.isNativePlatform?.());
  }

  async _createTransport() {
    // native.js is bundled by ios-app/build-web.js and only exists in the app.
    const [{ NativeBluetoothTransport }, native] = await Promise.all([
      import('./shared/nativeBluetoothTransport.js'),
      import('./native/native.js'),
    ]);
    this.native = native;
    native.matchStatusBarToTheme();
    return new NativeBluetoothTransport({ ble: native.BleClient });
  }

  async _keepAwake(on) {
    if (on === this.awake) return; // called several times a second during a shoot
    this.awake = on;
    try {
      await (on ? this.native.KeepAwake.keepAwake() : this.native.KeepAwake.allowSleep());
    } catch { this.awake = !on; }
  }
}
