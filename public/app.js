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
  if (isRunning) {
    await fetch('/api/stop', { method: 'POST' });
    return;
  }
  validationMessage.textContent = '';
  const res = await fetch('/api/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(currentSettings()),
  });
  await res.json();
});

// --- Connect flow ---
connectBtn.addEventListener('click', async () => {
  if (isConnected) return; // already connected, nothing to do from this button
  connectModal.classList.add('open');
  const res = await fetch('/api/discover');
  const { found } = await res.json();
  if (found.length > 0) {
    hostInput.value = found[0].host;
  }
});

modalCancel.addEventListener('click', () => connectModal.classList.remove('open'));

modalConnect.addEventListener('click', async () => {
  const host = hostInput.value.trim();
  connectModal.classList.remove('open');
  await fetch('/api/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host }),
  });
});

// --- WebSocket: live state ---
function connectWebSocket() {
  const ws = new WebSocket(`ws://${location.host}/ws`);

  ws.onmessage = (event) => {
    const { type, payload } = JSON.parse(event.data);
    if (type === 'connectionStatus') applyConnectionStatus(payload);
    if (type === 'sessionState') applySessionState(payload);
  };

  ws.onclose = () => {
    // Local dev server — just retry, no need for backoff complexity here.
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
}

function applySessionState(state) {
  isRunning = state.runState === 'running';
  shutterBtn.classList.toggle('running', isRunning);
  shotsValue.textContent = state.shotsTaken;
  timerValue.textContent = formatElapsed(state.elapsed);

  if (state.runState === 'stopped' && state.stopReason?.startsWith('error:')) {
    validationMessage.textContent = state.stopReason.replace('error: ', '');
  }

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
