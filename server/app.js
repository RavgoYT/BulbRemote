import express from 'express';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { discoverCameras } from './cameraDiscovery.js';
import { hostGuard, requireToken, verifyWebSocketClient, isLoopbackRequest } from './security.js';

/**
 * Builds the HTTP + WebSocket server around one camera and one engine.
 * No listening, no process handlers — index.js owns those — so tests can
 * spin it up on a random port.
 */
export function createBulbRemoteServer({
  camera,
  engine,
  config,
  publicDir,
  siteDir = null,
  keepAwake = null,
  discover = discoverCameras,
  log = console,
}) {
  let connectionStatus = { state: 'disconnected' };
  let connectInFlight = false;

  const app = express();
  app.disable('x-powered-by');
  app.use(hostGuard(config));

  // The page, with the access token written in when it's opened on this
  // computer. Elsewhere (--lan) the token comes from the ?token= link.
  const serveIndex = async (req, res, next) => {
    try {
      let html = await fs.readFile(path.join(publicDir, 'index.html'), 'utf8');
      if (isLoopbackRequest(req)) {
        html = html.replace('</head>', `  <meta name="bulbremote-token" content="${config.token}" />\n</head>`);
      }
      res.set('Cache-Control', 'no-store').type('html').send(html);
    } catch (err) {
      next(err);
    }
  };
  // The app lives at /app/ (the website is at /). Its assets use relative
  // paths, so /app needs the trailing slash.
  // Express matches '/app' and '/app/' as the same route, so only redirect
  // when the slash is really missing (and keep any ?token= query).
  app.get('/app', (req, res, next) => {
    const [pathname, query] = req.originalUrl.split('?');
    if (pathname.endsWith('/')) return next();
    res.redirect(302, `/app/${query ? `?${query}` : ''}`);
  });
  app.get(['/app/', '/app/index.html'], serveIndex);
  app.use('/app', express.static(publicDir, { index: false }));
  // Engine + Sony Bluetooth code shared with the server, for the page's
  // in-browser (Web Bluetooth) mode.
  app.use('/app/shared', express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared')));

  // Fonts are served locally, not from Google: on the camera's own Wi-Fi
  // there's no internet, and the UI would fall back to system fonts.
  for (const pkg of ['dm-sans', 'space-mono']) {
    const dir = path.dirname(fileURLToPath(import.meta.resolve(`@fontsource/${pkg}/package.json`)));
    app.use(`/app/vendor/${pkg}`, express.static(dir, { maxAge: '7d' }));
  }

  // The website (a self-contained static folder, also deployable on its own).
  if (siteDir) app.use(express.static(siteDir));

  const api = express.Router();
  api.use(requireToken(config));
  api.use(express.json({ limit: '16kb' }));

  // Express 4 doesn't catch rejected promises from handlers — without this
  // one bad request (or camera error) would crash the whole server mid-shoot.
  const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  const setStatus = (status) => {
    connectionStatus = status;
    broadcast({ type: 'connectionStatus', payload: connectionStatus });
  };

  api.get('/state', (_req, res) => {
    res.json({ connectionStatus, sessionState: engine.state, backend: config.backend });
  });

  api.post('/connect', route(async (req, res) => {
    if (engine.isRunning) return res.status(409).json({ error: 'Stop the shoot before reconnecting.' });
    if (connectInFlight) return res.status(409).json({ error: 'Already connecting.' });

    const host = typeof req.body?.host === 'string' ? req.body.host.trim() : '';
    if (config.backend === 'sony' && !isValidHost(host)) {
      return res.status(400).json({ error: "Enter the camera's IP address, e.g. 192.168.122.1." });
    }
    // Bluetooth: an empty host means "scan and pick the camera"; the client
    // validates a typed address itself.

    connectInFlight = true;
    setStatus({ state: 'connecting' });
    try {
      await safely(() => camera.disconnect()); // drop any previous session first
      await camera.connect({ host: host || undefined });
      engine.cameraReconnected();
      setStatus({ state: 'connected', host: host || null, model: camera.displayName });
    } catch (err) {
      await safely(() => camera.disconnect()); // a half-open session must not look reachable
      setStatus({ state: 'failed', message: err.message });
    } finally {
      connectInFlight = false;
    }
    res.status(connectionStatus.state === 'connected' ? 200 : 502).json(connectionStatus);
  }));

  api.post('/disconnect', route(async (_req, res) => {
    if (engine.isRunning) await engine.stop('userDisconnected');
    await safely(() => camera.disconnect());
    setStatus({ state: 'disconnected' });
    res.json(connectionStatus);
  }));

  api.get('/discover', route(async (_req, res) => {
    res.json({ found: await discover() });
  }));

  api.post('/start', (req, res) => {
    if (connectionStatus.state !== 'connected') {
      return res.status(409).json({ error: 'Connect to a camera first.' });
    }
    const result = engine.start(req.body);
    if (!result.ok) {
      return res.status(engine.isRunning ? 409 : 400).json({ error: result.error });
    }
    res.json({ ok: true, settings: result.settings });
  });

  api.post('/stop', route(async (_req, res) => {
    await engine.stop('userRequested');
    res.json({ ok: true, sessionState: engine.state });
  }));

  api.use((_req, res) => res.status(404).json({ error: 'Unknown API route.' }));

  app.use('/api', api);

  // Last-resort error handler: log it, answer with JSON, keep running.
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
    log.error(`[server] ${req.method} ${req.originalUrl} failed:`, err);
    if (res.headersSent) return;
    res.status(500).json({ error: err.message || 'Internal server error.' });
  });

  const server = createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', verifyClient: verifyWebSocketClient(config), maxPayload: 4096 });
  // ws re-emits the HTTP server's errors (e.g. port already in use) on the
  // WebSocketServer; with no listener that becomes an uncaught exception and
  // hides index.js's friendly message. The HTTP server's own handler reports it.
  wss.on('error', () => {});

  function broadcast(message) {
    const data = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(data);
    }
  }

  // Backends that can drop or need pairing tell us (the Bluetooth client).
  camera.on?.('pairing', () => {
    if (connectionStatus.state === 'connecting') {
      setStatus({ state: 'connecting', message: 'Confirm the pairing on the camera screen.' });
    }
  });
  camera.on?.('disconnected', () => {
    if (connectionStatus.state === 'connected') {
      setStatus({ state: 'disconnected', message: 'Lost the Bluetooth connection to the camera.' });
    }
  });

  engine.on('update', (state) => {
    broadcast({ type: 'sessionState', payload: state });
    if (state.runState === 'running') keepAwake?.start();
    else keepAwake?.stop();
    if (state.stopReason === 'cameraDisconnected' && connectionStatus.state === 'connected') {
      setStatus({ state: 'disconnected', message: 'The camera stopped responding.' });
    }
  });

  wss.on('connection', (ws) => {
    ws.on('error', () => {}); // a client vanishing must not crash the server
    // Send current state immediately so a newly-opened tab isn't blank.
    ws.send(JSON.stringify({ type: 'connectionStatus', payload: connectionStatus }));
    ws.send(JSON.stringify({ type: 'sessionState', payload: engine.state }));
  });

  return { app, server, wss, getConnectionStatus: () => connectionStatus };
}

function isValidHost(host) {
  return net.isIP(host) !== 0 || /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host);
}

async function safely(fn) {
  try {
    await fn();
  } catch {
    // best-effort cleanup
  }
}
