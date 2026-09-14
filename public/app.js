const el = (id) => document.getElementById(id);

const minutesInput = el('minutes');
const secondsInput = el('seconds');
const bulbModeEnabled = el('bulbModeEnabled');
const bulbDelay = el('bulbDelay');
const stopAfterEnabled = el('stopAfterEnabled');
const stopAfterCount = el('stopAfterCount');
const soundAlarmOnDisconnect = el('soundAlarmOnDisconnect');
const validationMessage = el('validationMessage');

const statusDot = el('statusDot');
const statusLabel = el('statusLabel');
const connectBtn = el('connectBtn');
const shutterBtn = el('shutterBtn');
const shotsValue = el('shotsValue');
const timerValue = el('timerValue');

const connectModal = el('connectModal');
const hostInput = el('hostInput');
const modalCancel = el('modalCancel');
const modalConnect = el('modalConnect');

let isRunning = false;
let isConnected = false;

// --- Access token ---
// Opened on the server's own computer, the server writes the token into the
// page. Opened from a phone (--lan), it arrives once as ?token=... in the
// link; remember it and tidy the address bar.
const TOKEN_KEY = 'bulbremote:token';
const accessToken = (() => {
  const fromPage = document.querySelector('meta[name="bulbremote-token"]')?.content;
  if (fromPage) return fromPage;
  const params = new URLSearchParams(location.search);
  const fromLink = params.get('token');
  if (fromLink) {
    try { localStorage.setItem(TOKEN_KEY, fromLink); } catch { /* private mode */ }
    params.delete('token');
    const query = params.toString();
    history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
    return fromLink;
  }
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
})();

function showMessage(text) {
  validationMessage.textContent = text || '';
}

/** fetch wrapper: adds the token, parses JSON, throws with the server's message. */
async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: {
        'X-BulbRemote-Token': accessToken,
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

// --- Stepper buttons for minutes/seconds ---
document.querySelectorAll('.stepper button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = el(btn.dataset.target);
    const delta = Number(btn.dataset.delta);
    const next = Math.min(59, Math.max(0, Number(input.value) + delta));
    input.value = next;
  });
});

// --- Settings payload ---
function currentSettings() {
  return {
    minutes: Number(minutesInput.value),
    seconds: Number(secondsInput.value),
    bulbModeEnabled: bulbModeEnabled.checked,
    bulbDelaySeconds: Number(bulbDelay.value),
    stopAfterEnabled: stopAfterEnabled.checked,
    stopAfterCount: Number(stopAfterCount.value),
    soundAlarmOnDisconnect: soundAlarmOnDisconnect.checked,
  };
}

// --- Start/stop ---
shutterBtn.addEventListener('click', async () => {
  showMessage('');
  shutterBtn.disabled = true;
  try {
    if (isRunning) await api('/api/stop', { method: 'POST' });
    else await api('/api/start', { method: 'POST', body: currentSettings() });
  } catch (err) {
    showMessage(err.message);
  } finally {
    shutterBtn.disabled = false;
  }
});

// --- Connect flow ---
connectBtn.addEventListener('click', async () => {
  if (isConnected) return; // already connected, nothing to do from this button
  connectModal.classList.add('open');
  try {
    const { found } = await api('/api/discover');
    if (found.length > 0) hostInput.value = found[0].host;
  } catch {
    // discovery is optional — manual entry still works
  }
});

modalCancel.addEventListener('click', () => connectModal.classList.remove('open'));

modalConnect.addEventListener('click', async () => {
  const host = hostInput.value.trim();
  connectModal.classList.remove('open');
  showMessage('');
  try {
    await api('/api/connect', { method: 'POST', body: { host } });
  } catch (err) {
    showMessage(err.message);
  }
});

// --- WebSocket: live state ---
function connectWebSocket() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${scheme}://${location.host}/ws?token=${encodeURIComponent(accessToken)}`);
  let opened = false;

  ws.onopen = () => {
    opened = true;
    if (validationMessage.dataset.kind === 'offline') {
      showMessage('');
      delete validationMessage.dataset.kind;
    }
  };

  ws.onmessage = (event) => {
    const { type, payload } = JSON.parse(event.data);
    if (type === 'connectionStatus') applyConnectionStatus(payload);
    if (type === 'sessionState') applySessionState(payload);
  };

  ws.onclose = async () => {
    if (!opened) {
      // Refused before opening: the server is down, or the token is wrong.
      // Ask the API which, so the message is useful.
      try {
        await api('/api/state');
      } catch (err) {
        showMessage(err.message);
        validationMessage.dataset.kind = 'offline';
      }
    }
    setTimeout(connectWebSocket, 1000);
  };
}

function applyConnectionStatus(status) {
  isConnected = status.state === 'connected';
  statusDot.className = 'dot ' + (status.state === 'connected' ? 'connected' : status.state === 'connecting' ? 'searching' : status.state === 'failed' ? 'failed' : '');
  statusLabel.textContent = status.state === 'connected' ? (status.model || 'Camera') : 'Camera';
  connectBtn.textContent =
    status.state === 'connected' ? 'Connected' :
    status.state === 'connecting' ? 'Connecting…' :
    status.state === 'failed' ? 'Failed — retry' :
    'Disconnected';
  if (status.state === 'failed' && status.message) showMessage(`Connection failed: ${status.message}`);
  else if (status.state === 'disconnected' && status.message) showMessage(status.message);
}

const STOP_MESSAGES = {
  cameraDisconnected: 'Stopped: the camera disconnected.',
  userDisconnected: 'Stopped: camera disconnected from BulbRemote.',
  serverShutdown: 'Stopped: the BulbRemote server shut down.',
};

let lastStopReason = null;
function applySessionState(state) {
  isRunning = state.runState === 'running';
  shutterBtn.classList.toggle('running', isRunning);
  shutterBtn.setAttribute('aria-label', isRunning ? 'Stop' : 'Start');
  shotsValue.textContent = state.shotsTaken;
  timerValue.textContent = formatElapsed(state.elapsed);

  if (state.runState === 'stopped' && state.stopReason !== lastStopReason) {
    if (state.stopReason?.startsWith('error:')) showMessage(state.stopReason.replace(/^error: /, ''));
    else if (STOP_MESSAGES[state.stopReason]) showMessage(STOP_MESSAGES[state.stopReason]);
  }
  lastStopReason = state.stopReason;

  const controlsDisabled = isRunning;
  [minutesInput, secondsInput, bulbModeEnabled, bulbDelay, stopAfterEnabled, stopAfterCount, soundAlarmOnDisconnect]
    .forEach((input) => { input.disabled = controlsDisabled; });
}

function formatElapsed(seconds) {
  const total = Math.floor(seconds || 0);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

connectWebSocket();
