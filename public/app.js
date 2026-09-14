const el = (id) => document.getElementById(id);

// localStorage can be missing or throw (private browsing) — never let that break the page.
const storage = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
};

const minutesInput = el('minutes');
const secondsInput = el('seconds');
const bulbModeEnabled = el('bulbModeEnabled');
const bulbDelay = el('bulbDelay');
const stopAfterEnabled = el('stopAfterEnabled');
const stopAfterCount = el('stopAfterCount');
const soundAlarmOnDisconnect = el('soundAlarmOnDisconnect');
const message = el('message');

const statusDot = el('statusDot');
const statusLabel = el('statusLabel');
const connectBtn = el('connectBtn');
const shutterBtn = el('shutterBtn');
const shotsValue = el('shotsValue');
const timerValue = el('timerValue');
const stepperButtons = [...document.querySelectorAll('.stepper button')];

const connectModal = el('connectModal');
const connectView = el('connectView');
const disconnectView = el('disconnectView');
const hostInput = el('hostInput');
const discoveryStatus = el('discoveryStatus');
const modalConnect = el('modalConnect');
const modalDisconnect = el('modalDisconnect');
const connectedInfo = el('connectedInfo');
const connectHint = el('connectHint');

let isRunning = false;
let connection = { state: 'disconnected' };
let backend = 'mock';

// How each backend finds the camera — drives the connect dialog's wording.
const CONNECT_COPY = {
  bluetooth: {
    hint: 'On the camera: Network › Bluetooth › Bluetooth Function On and Bluetooth Rmt Ctrl On. The first time, also open Pairing. Leave the address empty to find the camera automatically.',
    placeholder: 'Bluetooth address (optional)',
    inputmode: 'text',
    searching: 'Searching for Sony cameras over Bluetooth…',
    none: 'No Sony camera found yet — check the Bluetooth settings above, or press Connect to search again.',
    found: (c) => `Found ${c.name}${c.pairingEnabled ? ' (ready to pair)' : ''}.`,
  },
  default: {
    hint: "Enter the IP address shown on your camera's Wi-Fi remote screen.",
    placeholder: 'e.g. 192.168.122.1',
    inputmode: 'decimal',
    searching: 'Searching for cameras on your network…',
    none: 'No camera found automatically — enter its IP address.',
    found: (c) => `Found a camera at ${c.host}.`,
  },
};
const connectCopy = () => CONNECT_COPY[backend] || CONNECT_COPY.default;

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
    storage.set(TOKEN_KEY, fromLink);
    params.delete('token');
    const query = params.toString();
    history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
    return fromLink;
  }
  return storage.get(TOKEN_KEY) || '';
})();

function showMessage(text, kind = 'error') {
  message.textContent = text || '';
  message.classList.toggle('error', kind === 'error');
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

// --- Settings: form <-> object, remembered between visits ---
const SETTINGS_KEY = 'bulbremote:settings';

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

function fillForm(settings) {
  if (!settings) return;
  const setNumber = (input, value, min) => { if (Number.isFinite(value) && value >= min) input.value = value; };
  setNumber(minutesInput, settings.minutes, 0);
  setNumber(secondsInput, settings.seconds, 0);
  // The server sends 0 for a disabled option's number; keep the field's own value then.
  setNumber(bulbDelay, settings.bulbDelaySeconds, 1);
  setNumber(stopAfterCount, settings.stopAfterCount, 1);
  bulbModeEnabled.checked = !!settings.bulbModeEnabled;
  stopAfterEnabled.checked = !!settings.stopAfterEnabled;
  soundAlarmOnDisconnect.checked = !!settings.soundAlarmOnDisconnect;
}

function saveSettings() {
  storage.set(SETTINGS_KEY, JSON.stringify(currentSettings()));
}

try { fillForm(JSON.parse(storage.get(SETTINGS_KEY))); } catch { /* nothing saved yet */ }

// --- Enabled / disabled controls ---
// While a shoot runs everything is locked, so the screen always shows the
// settings actually in use. When idle, a number field is only editable if
// its toggle is on.
function updateControls() {
  const lock = isRunning;
  [minutesInput, secondsInput, bulbModeEnabled, stopAfterEnabled, soundAlarmOnDisconnect, ...stepperButtons]
    .forEach((control) => { control.disabled = lock; });
  bulbDelay.disabled = lock || !bulbModeEnabled.checked;
  stopAfterCount.disabled = lock || !stopAfterEnabled.checked;
}

document.querySelector('.content').addEventListener('change', () => {
  updateControls();
  saveSettings();
});

// --- Stepper buttons and typed minutes/seconds ---
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

stepperButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = el(btn.dataset.target);
    input.value = clamp((Number(input.value) || 0) + Number(btn.dataset.delta), 0, 59);
    saveSettings();
  });
});

[minutesInput, secondsInput].forEach((input) => {
  input.addEventListener('blur', () => {
    const value = Math.round(Number(input.value));
    input.value = Number.isFinite(value) ? clamp(value, 0, 59) : 0;
    saveSettings();
  });
});

// --- Start/stop ---
shutterBtn.addEventListener('click', async () => {
  showMessage('');
  shutterBtn.disabled = true;
  try {
    if (isRunning) await api('/api/stop', { method: 'POST' });
    else {
      saveSettings();
      await api('/api/start', { method: 'POST', body: currentSettings() });
    }
  } catch (err) {
    showMessage(err.message);
  } finally {
    shutterBtn.disabled = false;
  }
});

// --- Connect / disconnect dialog ---
let discoveryRun = 0;

function openModal() {
  const connected = connection.state === 'connected';
  connectView.hidden = connected;
  disconnectView.hidden = !connected;
  connectModal.classList.add('open');

  if (connected) {
    connectedInfo.textContent = [connection.model || 'Camera', connection.host && `at ${connection.host}`].filter(Boolean).join(' ')
      + (isRunning ? '. Disconnecting stops the running shoot.' : '.');
    modalDisconnect.focus();
    return;
  }

  const copy = connectCopy();
  connectHint.textContent = copy.hint;
  hostInput.placeholder = copy.placeholder;
  hostInput.setAttribute('inputmode', copy.inputmode);
  hostInput.focus();

  const run = ++discoveryRun;
  discoveryStatus.textContent = copy.searching;
  api('/api/discover')
    .then(({ found }) => {
      if (run !== discoveryRun) return;
      if (found.length === 0) {
        discoveryStatus.textContent = copy.none;
        return;
      }
      discoveryStatus.textContent = copy.found(found[0]);
      if (!hostInput.value.trim()) hostInput.value = found[0].host; // never overwrite what you typed
    })
    .catch(() => {
      if (run === discoveryRun) discoveryStatus.textContent = 'Search unavailable — enter the IP address.';
    });
}

function closeModal() {
  discoveryRun++;
  connectModal.classList.remove('open');
  connectBtn.focus();
}

connectBtn.addEventListener('click', openModal);
connectModal.querySelectorAll('[data-close]').forEach((btn) => btn.addEventListener('click', closeModal));
connectModal.addEventListener('click', (event) => { if (event.target === connectModal) closeModal(); });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && connectModal.classList.contains('open')) closeModal();
});
hostInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') modalConnect.click(); });

modalConnect.addEventListener('click', async () => {
  const host = hostInput.value.trim();
  closeModal();
  showMessage('');
  try {
    await api('/api/connect', { method: 'POST', body: { host } });
  } catch (err) {
    // A failed connection also arrives as a status update; only show
    // errors that didn't (validation, network).
    if (!err.data || err.data.state !== 'failed') showMessage(err.message);
  }
});

modalDisconnect.addEventListener('click', async () => {
  closeModal();
  try {
    await api('/api/disconnect', { method: 'POST' });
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
    if (message.dataset.kind === 'offline') {
      showMessage('');
      delete message.dataset.kind;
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
        message.dataset.kind = 'offline';
      }
    }
    setTimeout(connectWebSocket, 1000);
  };
}

function applyConnectionStatus(status) {
  connection = status;
  const { state } = status;
  statusDot.className = 'dot ' + (state === 'connected' ? 'connected' : state === 'connecting' ? 'searching' : state === 'failed' ? 'failed' : '');
  statusLabel.textContent = state === 'connected' ? (status.model || 'Camera') : 'No camera';
  connectBtn.textContent =
    state === 'connected' ? 'Connected' :
    state === 'connecting' ? 'Connecting…' :
    state === 'failed' ? 'Retry' :
    'Connect';
  connectBtn.classList.toggle('connected', state === 'connected');
  connectBtn.disabled = state === 'connecting';
  if (state === 'failed' && status.message) showMessage(`Connection failed: ${status.message}`);
  else if (state === 'disconnected' && status.message) showMessage(status.message);
  else if (state === 'connecting') showMessage(status.message || 'Connecting to the camera…', 'info');
  else if (state === 'connected' && !message.classList.contains('error')) showMessage('');
}

function describeStop(state) {
  const pictures = `${state.shotsTaken} picture${state.shotsTaken === 1 ? '' : 's'}`;
  switch (state.stopReason) {
    case 'reachedShotLimit': return [`Finished — ${pictures} taken.`, 'info'];
    case 'userRequested': return [`Stopped — ${pictures} taken.`, 'info'];
    case 'cameraDisconnected': return [`Stopped after ${pictures}: the camera disconnected.`, 'error'];
    case 'userDisconnected': return [`Stopped after ${pictures}: camera disconnected from BulbRemote.`, 'error'];
    case 'serverShutdown': return [`Stopped after ${pictures}: the BulbRemote server shut down.`, 'error'];
    default:
      if (state.stopReason?.startsWith('error:')) return [state.stopReason.replace(/^error: /, ''), 'error'];
      return null;
  }
}

let lastRunKey = null;
function applySessionState(state) {
  const wasRunning = isRunning;
  isRunning = state.runState === 'running';

  shutterBtn.classList.toggle('running', isRunning);
  shutterBtn.setAttribute('aria-label', isRunning ? 'Stop' : 'Start');
  shotsValue.textContent = state.shotsTaken;
  timerValue.textContent = formatElapsed(state.elapsed);

  // The server's settings are the truth while a shoot runs — including one
  // started from another device or before this page was reloaded.
  if (isRunning && state.settings && !wasRunning) fillForm(state.settings);

  // Explain how the last shoot ended, once per change (also after a reload,
  // so leftover shot/timer numbers make sense).
  const runKey = `${state.runState}:${state.startedAt}:${state.stopReason}`;
  if (state.runState === 'stopped' && runKey !== lastRunKey) {
    const stop = describeStop(state);
    if (stop) showMessage(...stop);
  }
  lastRunKey = runKey;

  updateControls();
}

function formatElapsed(seconds) {
  const total = Math.floor(seconds || 0);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

updateControls();
connectWebSocket();
api('/api/state').then((s) => { backend = s.backend || backend; }).catch(() => {});
