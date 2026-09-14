import express from 'express';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MockCameraClient } from './mockCameraClient.js';
import { SonyCameraClient } from './sonyCameraClient.js';
import { Gphoto2Client } from './gphoto2Client.js';
import { discoverCameras } from './cameraDiscovery.js';
import { IntervalometerEngine } from './intervalometerEngine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8787;

// 🔀 Swap the active backend here. Starts on the mock so `npm start` gives
// you a fully working demo with zero hardware.
//   const camera = new SonyCameraClient();   // Wi-Fi PTP-IP
//   const camera = new Gphoto2Client();      // USB via gphoto2
const camera = new MockCameraClient();

const engine = new IntervalometerEngine(camera);

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

let connectionStatus = { state: 'disconnected' };

app.post('/api/connect', async (req, res) => {
  const { host } = req.body;
  connectionStatus = { state: 'connecting' };
  broadcastStatus();
  try {
    await camera.connect({ host });
    connectionStatus = { state: 'connected', host: host || null, model: 'Sony Camera' };
  } catch (err) {
    connectionStatus = { state: 'failed', message: err.message };
  }
  broadcastStatus();
  res.json(connectionStatus);
});

app.post('/api/disconnect', async (_req, res) => {
  await camera.disconnect();
  connectionStatus = { state: 'disconnected' };
  broadcastStatus();
  res.json(connectionStatus);
});

app.get('/api/discover', async (_req, res) => {
  const found = await discoverCameras();
  res.json({ found });
});

app.post('/api/start', (req, res) => {
  engine.start(req.body);
  res.json({ ok: true });
});

app.post('/api/stop', (_req, res) => {
  engine.stop('userRequested');
  res.json({ ok: true });
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(message) {
  const data = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

function broadcastStatus() {
  broadcast({ type: 'connectionStatus', payload: connectionStatus });
}

engine.on('update', (state) => {
  broadcast({ type: 'sessionState', payload: state });
});

wss.on('connection', (ws) => {
  // Send current state immediately so a newly-opened tab isn't blank.
  ws.send(JSON.stringify({ type: 'connectionStatus', payload: connectionStatus }));
  ws.send(JSON.stringify({ type: 'sessionState', payload: engine.state }));
});

server.listen(PORT, () => {
  console.log(`BulbRemote running at http://localhost:${PORT}`);
});
