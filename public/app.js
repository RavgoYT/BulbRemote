import { SENSORS, sensorForModel, pixelPitchMicrons, exposureLimits, RULES } from './astro.js';
import { ServerBackend, BrowserBackend, NativeBackend } from './backends.js';

const el = (id) => document.getElementById(id);

// localStorage can be missing or throw (private browsing) — never let that break the page.
const storage = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
};

const exposureMinutes = el('exposureMinutes');
const exposureSeconds = el('exposureSeconds');
const exposureRow = document.querySelector('.duration-row');
const exposureCaption = el('exposureCaption');
const bulbModeEnabled = el('bulbModeEnabled');
const gapSeconds = el('gapSeconds');
const summary = el('summary');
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
let backend = null; // ServerBackend, BrowserBackend or NativeBackend, chosen at startup

// How each backend finds the camera — drives the connect dialog's wording.
const CONNECT_COPY = {
  'web-bluetooth': {
    hint: "On the camera: Network › Bluetooth › Bluetooth Function On and Bluetooth Rmt Ctrl On. Press Connect and pick the camera from your browser's list — the first time, confirm pairing if your device asks.",
    picksCamera: true,
  },
  'native-bluetooth': {
    hint: 'On the camera: Network › Bluetooth › Bluetooth Function On and Bluetooth Rmt Ctrl On. The first time, also open Pairing. Press Connect to find the camera, and tap Pair if your iPhone asks. During a shoot, keep BulbRemote open and the iPhone unlocked.',
    picksCamera: true,
  },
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
const connectCopy = () => CONNECT_COPY[backend?.kind] || CONNECT_COPY.default;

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


// --- Preferences (this device): theme, autofocus failure, equipment ---
const PREFS_KEY = 'bulbremote:prefs';
const DEFAULT_PREFS = {
  theme: 'system', // 'system' | 'dark' | 'light' | 'red'
  onFocusFail: 'stop', // 'stop' | 'skip'
  sensor: 'auto', // 'auto' (from the connected camera) or a model like 'ILCE-7CR'
  lastCameraModel: null, // remembered so 'auto' works before connecting
  focalMm: null,
  lensFormat: 'full', // 'full' | 'apsc' (APS-C lens on a full-frame body)
  aperture: null,
  exposureRule: 'manual', // 'manual' | 'npf-complete' | 'npf-simple' | 'rule500'
  declinationDeg: 0, // 0 = worst case, what Michaud recommends when unsure
  k: 2, // NPF tolerance: 1 pinpoint, 2 standard (PhotoPills' default), 3 relaxed
  version: 2,
};
let prefs = { ...DEFAULT_PREFS };
try {
  const saved = JSON.parse(storage.get(PREFS_KEY)) || {};
  // v1 defaulted to k = 1 (half the exposure most apps show); nobody chose
  // that deliberately, so move it to the standard tolerance.
  const needsMigration = !saved.version;
  if (needsMigration) saved.k = DEFAULT_PREFS.k;
  prefs = { ...DEFAULT_PREFS, ...saved, version: DEFAULT_PREFS.version };
  if (needsMigration) storage.set(PREFS_KEY, JSON.stringify(prefs));
} catch { /* defaults */ }

function savePrefs(patch) {
  prefs = { ...prefs, ...patch };
  storage.set(PREFS_KEY, JSON.stringify(prefs));
}

function applyTheme() {
  if (['light', 'dark', 'red'].includes(prefs.theme)) document.documentElement.dataset.theme = prefs.theme;
  else delete document.documentElement.dataset.theme;
  const dark = getComputedStyle(document.documentElement).colorScheme.includes('dark');
  document.querySelector('meta[name="theme-color"]').content = prefs.theme === 'red' ? '#000000' : dark ? '#0e0e0e' : '#f3f3f1';
}
applyTheme();
window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);

/** The sensor in use: chosen explicitly, or from the connected (or last) camera. */
function currentSensor() {
  if (prefs.sensor !== 'auto') return sensorForModel(prefs.sensor);
  return sensorForModel(connection.state === 'connected' ? connection.model : prefs.lastCameraModel);
}

/** Star-trail limits for the saved equipment, or null if something's missing. */
function currentLimits() {
  const sensor = currentSensor();
  if (!sensor || !(prefs.focalMm > 0) || !(prefs.aperture > 0)) return null;
  return {
    sensor,
    ...exposureLimits({
      focalMm: prefs.focalMm,
      aperture: prefs.aperture,
      sensor,
      declinationDeg: prefs.declinationDeg,
      k: prefs.k,
      rule: prefs.exposureRule === 'manual' ? 'npf-complete' : prefs.exposureRule,
      apsc: prefs.lensFormat === 'apsc',
    }),
  };
}

const autoExposureOn = () => prefs.exposureRule !== 'manual' && bulbModeEnabled.checked;

// --- Settings: form <-> object, remembered between visits ---
// v2: exposure on the big timer, interval = gap after each shot. Settings
// saved by the older layout (interval on the big timer) are ignored.
const SETTINGS_KEY = 'bulbremote:settings:v2';

function currentSettings() {
  return {
    bulbModeEnabled: bulbModeEnabled.checked,
    exposureMinutes: Number(exposureMinutes.value),
    exposureSeconds: Number(exposureSeconds.value),
    gapSeconds: Number(gapSeconds.value),
    stopAfterEnabled: stopAfterEnabled.checked,
    stopAfterCount: Number(stopAfterCount.value),
    soundAlarmOnDisconnect: soundAlarmOnDisconnect.checked,
    onFocusFail: prefs.onFocusFail,
  };
}

function fillForm(settings) {
  if (!settings) return;
  const setNumber = (input, value, min) => { if (Number.isFinite(value) && value >= min) input.value = value; };
  // The server sends 0 for a disabled option's numbers; keep the field's own value then.
  if (settings.bulbModeEnabled) {
    setNumber(exposureMinutes, settings.exposureMinutes, 0);
    setNumber(exposureSeconds, settings.exposureSeconds, 0);
  }
  setNumber(gapSeconds, settings.gapSeconds, 1);
  setNumber(stopAfterCount, settings.stopAfterCount, 1);
  if (typeof settings.bulbModeEnabled === 'boolean') bulbModeEnabled.checked = settings.bulbModeEnabled;
  if (typeof settings.stopAfterEnabled === 'boolean') stopAfterEnabled.checked = settings.stopAfterEnabled;
  soundAlarmOnDisconnect.checked = !!settings.soundAlarmOnDisconnect;
}

function saveSettings() {
  storage.set(SETTINGS_KEY, JSON.stringify(currentSettings()));
}

try { fillForm(JSON.parse(storage.get(SETTINGS_KEY))); } catch { /* nothing saved yet */ }

// --- Summary line: what these settings actually do ---
function formatDuration(totalSeconds) {
  const s = Math.round(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function updateSummary() {
  const s = currentSettings();
  const gap = Number.isInteger(s.gapSeconds) && s.gapSeconds > 0 ? s.gapSeconds : null;
  const exposure = s.exposureMinutes * 60 + s.exposureSeconds;
  if (!gap || (s.bulbModeEnabled && !(exposure > 0))) {
    summary.textContent = '';
    return;
  }
  const parts = [];
  // Measured on an a7CR over Bluetooth: focusing plus the open/close
  // commands add about 1 s per shot on top of exposure + interval.
  const COMMAND_OVERHEAD_S = 1;
  if (s.bulbModeEnabled) {
    const cycle = exposure + gap + COMMAND_OVERHEAD_S;
    parts.push(`One shot every ≈ ${cycle} s (${exposure} s exposure + ${gap} s interval + ~1 s camera time)`);
    if (s.stopAfterEnabled && s.stopAfterCount > 0) {
      parts.push(`${s.stopAfterCount} shots ≈ ${formatDuration(s.stopAfterCount * cycle - gap)}`);
    }
  } else {
    parts.push(`${gap} s between shots, at the camera's own shutter speed`);
  }
  summary.textContent = parts.join(' · ');
}

// --- Star-trail limit under the exposure timer; auto exposure ---
const exposureHint = el('exposureHint');
const fmtSeconds = (x) => (x >= 10 ? Math.floor(x) : Math.floor(x * 10) / 10) + ' s';

function setExposureTimer(totalSeconds) {
  exposureMinutes.value = Math.floor(totalSeconds / 60);
  exposureSeconds.value = totalSeconds % 60;
}

function updateExposureHint() {
  exposureHint.replaceChildren();
  if (!bulbModeEnabled.checked) return;
  const limits = currentLimits();
  if (!limits) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'link-btn';
    button.textContent = 'set your lens in Settings';
    button.addEventListener('click', openSettings);
    exposureHint.append('Sharp-star limit: ', button);
    return;
  }

  const apscLens = prefs.lensFormat === 'apsc' && limits.sensor.crop === 1;
  const lens = `${prefs.focalMm} mm f/${prefs.aperture}${apscLens ? ' APS-C' : ''} · ${limits.sensor.name}`;
  if (autoExposureOn()) {
    // Auto: the timer follows the rule and can't be edited.
    if (!isRunning) setExposureTimer(Math.min(limits.seconds, 59 * 60 + 59));
    const strong = document.createElement('strong');
    strong.textContent = `Auto · ${RULES[prefs.exposureRule]}: ${limits.seconds} s`;
    exposureHint.append(strong, ` (${lens})`);
    return;
  }

  // Manual: show the limits as a guide, warn when the timer goes past NPF.
  const npf = limits['npf-complete'];
  const npfWhole = Math.max(1, Math.floor(npf));
  const chosen = Number(exposureMinutes.value) * 60 + Number(exposureSeconds.value);
  const text = document.createElement('span');
  const sharpness = { 1: 'pinpoint', 2: 'standard', 3: 'relaxed' }[prefs.k] || `K ${prefs.k}`;
  text.textContent = `NPF ${fmtSeconds(npf)} (${sharpness}) · 500 rule ${fmtSeconds(limits.rule500)}`;
  exposureHint.append(text);
  if (chosen > npfWhole) {
    const warn = document.createElement('span');
    warn.className = 'warn';
    warn.textContent = 'stars will trail';
    exposureHint.append(warn);
  }
  if (!isRunning && chosen !== npfWhole) {
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'link-btn';
    use.textContent = `use ${npfWhole} s`;
    use.addEventListener('click', () => {
      setExposureTimer(npfWhole);
      saveSettings();
      updateControls();
    });
    exposureHint.append(use);
  }
}

// --- Enabled / disabled controls ---
// While a shoot runs everything is locked, so the screen always shows the
// settings actually in use. When idle, controls that don't apply are dimmed:
// the exposure timer when BULB mode is off, the count when "stop after" is off.
function updateControls() {
  const lock = isRunning;
  const exposureOn = bulbModeEnabled.checked;
  [bulbModeEnabled, gapSeconds, stopAfterEnabled, soundAlarmOnDisconnect]
    .forEach((control) => { control.disabled = lock; });
  const exposureEditable = exposureOn && !autoExposureOn();
  [exposureMinutes, exposureSeconds, ...stepperButtons].forEach((control) => { control.disabled = lock || !exposureEditable; });
  exposureRow.classList.toggle('inactive', !exposureOn);
  exposureCaption.textContent = exposureOn
    ? 'BULB exposure — how long the shutter stays open'
    : "BULB mode is off — the camera uses its own shutter speed";
  stopAfterCount.disabled = lock || !stopAfterEnabled.checked;
  updateExposureHint();
  updateSummary();
}

const content = document.querySelector('.content');
content.addEventListener('change', () => {
  updateControls();
  saveSettings();
});
content.addEventListener('input', () => {
  updateSummary();
  updateExposureHint();
});

// --- Stepper buttons and typed minutes/seconds ---
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

stepperButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = el(btn.dataset.target);
    input.value = clamp((Number(input.value) || 0) + Number(btn.dataset.delta), 0, 59);
    saveSettings();
    updateSummary();
  });
});

[exposureMinutes, exposureSeconds].forEach((input) => {
  input.addEventListener('blur', () => {
    const value = Math.round(Number(input.value));
    input.value = Number.isFinite(value) ? clamp(value, 0, 59) : 0;
    saveSettings();
    updateSummary();
  });
});

gapSeconds.addEventListener('blur', () => {
  const value = Math.round(Number(gapSeconds.value));
  gapSeconds.value = Number.isFinite(value) ? clamp(value, 1, 3600) : 5;
  saveSettings();
  updateSummary();
});

// --- Start/stop ---
shutterBtn.addEventListener('click', async () => {
  showMessage('');
  shutterBtn.disabled = true;
  try {
    if (isRunning) await backend.stop();
    else {
      saveSettings();
      await backend.start(currentSettings());
    }
  } catch (err) {
    showMessage(err.message);
  } finally {
    shutterBtn.disabled = false;
  }
});

// --- Settings panel ---
const settingsModal = el('settingsModal');
const settingsBtn = el('settingsBtn');
const sensorSelect = el('sensorSelect');
const focalInput = el('focalInput');
const apertureInput = el('apertureInput');
const exposureRuleSelect = el('exposureRuleSelect');
const declinationInput = el('declinationInput');
const declinationSelect = el('declinationSelect');
const declinationCustomField = el('declinationCustomField');
const kSelect = el('kSelect');
const DECLINATION_PRESETS = ['0', '-29', '60'];
const equipmentHint = el('equipmentHint');

function renderSensorOptions() {
  const detected = sensorForModel(connection.state === 'connected' ? connection.model : prefs.lastCameraModel);
  const autoLabel = detected
    ? `Auto — ${detected.name} (${pixelPitchMicrons(detected).toFixed(2)} µm pixels)`
    : 'Auto — from the connected camera';
  sensorSelect.replaceChildren(
    new Option(autoLabel, 'auto'),
    ...SENSORS.map((s) => new Option(`${s.name} — ${pixelPitchMicrons(s).toFixed(2)} µm${s.crop !== 1 ? ', APS-C' : ''}`, s.model)),
  );
  sensorSelect.value = prefs.sensor;
}

function fillSettings() {
  settingsModal.querySelectorAll('input[name="theme"]').forEach((r) => { r.checked = r.value === prefs.theme; });
  settingsModal.querySelectorAll('input[name="onFocusFail"]').forEach((r) => { r.checked = r.value === prefs.onFocusFail; });
  // APS-C bodies are always crop; the lens switch only means something on full frame.
  const bodyIsApsc = currentSensor()?.crop > 1;
  settingsModal.querySelectorAll('input[name="lensFormat"]').forEach((r) => {
    r.checked = r.value === (bodyIsApsc ? 'apsc' : prefs.lensFormat);
    r.disabled = bodyIsApsc;
  });
  renderSensorOptions();
  if (document.activeElement !== focalInput) focalInput.value = prefs.focalMm ?? '';
  if (document.activeElement !== apertureInput) apertureInput.value = prefs.aperture ?? '';
  exposureRuleSelect.value = prefs.exposureRule;
  if (document.activeElement !== declinationInput) declinationInput.value = prefs.declinationDeg;
  kSelect.value = String(prefs.k);
  const preset = DECLINATION_PRESETS.includes(String(prefs.declinationDeg)) && !prefs.declinationCustom;
  declinationSelect.value = preset ? String(prefs.declinationDeg) : 'custom';
  declinationCustomField.hidden = preset;
  const usesNpfComplete = prefs.exposureRule === 'manual' || prefs.exposureRule === 'npf-complete';
  declinationSelect.disabled = !usesNpfComplete;
  declinationInput.disabled = !usesNpfComplete;
  kSelect.disabled = !usesNpfComplete;
  const sensor = currentSensor();
  const notSent = "Focal length and aperture aren't sent over Bluetooth, so enter the lens you're using — the focal length printed on it, not a full-frame equivalent.";
  const apscNote = prefs.lensFormat === 'apsc' && sensor && sensor.crop === 1
    ? ' APS-C crop mode keeps the same pixels, so the NPF limit stays the same; only the 500 rule gets 1.5× stricter.'
    : '';
  equipmentHint.textContent = sensor
    ? `Using ${sensor.name}: ${pixelPitchMicrons(sensor).toFixed(2)} µm pixel pitch. ${notSent}${apscNote}`
    : `Connect the camera (or pick it above) so the sensor is known. ${notSent}`;
}

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const settingsPanel = settingsModal.querySelector('.modal');
let settingsAnimation = null;

/** Transform that shrinks the panel onto the gear button. */
function collapsedOntoButton() {
  const from = settingsBtn.getBoundingClientRect();
  const to = settingsPanel.getBoundingClientRect();
  const dx = from.left + from.width / 2 - (to.left + to.width / 2);
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  const scale = Math.max(from.width / to.width, 0.06);
  return `translate(${dx}px, ${dy}px) scale(${scale})`;
}

function animateSettings(opening) {
  settingsAnimation?.cancel();
  if (reduceMotion.matches) return null;
  const closed = { transform: collapsedOntoButton(), opacity: 0, borderRadius: '40px' };
  const open = { transform: 'none', opacity: 1, borderRadius: '18px' };
  const easing = opening ? 'cubic-bezier(0.2, 0.9, 0.25, 1.05)' : 'cubic-bezier(0.4, 0, 0.9, 0.4)';
  const duration = opening ? 320 : 200;
  settingsModal.animate([{ backgroundColor: 'rgba(0,0,0,0)' }, { backgroundColor: 'rgba(0,0,0,0.6)' }], {
    duration, easing: 'ease-out', direction: opening ? 'normal' : 'reverse', fill: 'both',
  });
  settingsAnimation = settingsPanel.animate(opening ? [closed, open] : [open, closed], { duration, easing, fill: 'both' });
  return settingsAnimation;
}

function openSettings() {
  if (settingsModal.classList.contains('open') && !settingsModal.dataset.closing) return;
  delete settingsModal.dataset.closing;
  fillSettings();
  settingsModal.classList.add('open');
  settingsPanel.scrollTop = 0;
  animateSettings(true);
  settingsModal.querySelector('input[name="theme"]:checked')?.focus({ preventScroll: true });
}

async function closeSettings() {
  if (!settingsModal.classList.contains('open') || settingsModal.dataset.closing) return;
  settingsModal.dataset.closing = '1';
  const animation = animateSettings(false);
  try {
    await animation?.finished;
  } catch {
    return; // cancelled because it was reopened mid-close
  }
  if (!settingsModal.dataset.closing) return;
  delete settingsModal.dataset.closing;
  settingsModal.classList.remove('open');
  settingsModal.getAnimations().forEach((a) => a.cancel());
  settingsPanel.getAnimations().forEach((a) => a.cancel());
  settingsBtn.focus();
}

const positiveNumber = (value) => {
  const n = Number(value);
  return value !== '' && Number.isFinite(n) && n > 0 ? n : null;
};

settingsModal.addEventListener('change', (event) => {
  const t = event.target;
  if (t.name === 'theme') { savePrefs({ theme: t.value }); applyTheme(); }
  else if (t.name === 'onFocusFail') savePrefs({ onFocusFail: t.value });
  else if (t.name === 'lensFormat') savePrefs({ lensFormat: t.value });
  else if (t === sensorSelect) savePrefs({ sensor: t.value });
  else if (t === exposureRuleSelect) savePrefs({ exposureRule: t.value });
  else if (t === kSelect) savePrefs({ k: Number(t.value) });
  else if (t === declinationSelect) {
    savePrefs(t.value === 'custom'
      ? { declinationCustom: true }
      : { declinationDeg: Number(t.value), declinationCustom: false });
  }
  fillSettings();
  updateControls();
  saveSettings();
});
settingsModal.addEventListener('input', (event) => {
  const t = event.target;
  if (t === focalInput) savePrefs({ focalMm: positiveNumber(t.value) });
  else if (t === apertureInput) savePrefs({ aperture: positiveNumber(t.value) });
  else if (t === declinationInput) {
    const d = Number(t.value);
    savePrefs({ declinationDeg: Number.isFinite(d) ? Math.max(-85, Math.min(85, d)) : 0 });
  } else return;
  fillSettings();
  updateControls();
});

settingsBtn.addEventListener('click', openSettings);
settingsModal.querySelector('[data-close-settings]').addEventListener('click', closeSettings);
settingsModal.addEventListener('click', (event) => { if (event.target === settingsModal) closeSettings(); });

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
  // Connect itself finds the camera (the browser's picker, or a search in the iOS app): no address needed.
  hostInput.hidden = Boolean(copy.picksCamera);
  discoveryStatus.hidden = Boolean(copy.picksCamera);
  if (copy.picksCamera) {
    modalConnect.focus();
    return;
  }
  hostInput.placeholder = copy.placeholder;
  hostInput.setAttribute('inputmode', copy.inputmode);
  hostInput.focus();

  const run = ++discoveryRun;
  discoveryStatus.textContent = copy.searching;
  backend.discover()
    .then((found) => {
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
  if (event.key !== 'Escape') return;
  if (connectModal.classList.contains('open')) closeModal();
  if (settingsModal.classList.contains('open')) closeSettings();
});
hostInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') modalConnect.click(); });

modalConnect.addEventListener('click', async () => {
  const host = hostInput.value.trim();
  closeModal();
  showMessage('');
  try {
    await backend.connect({ host });
  } catch (err) {
    // A failed connection also arrives as a status update; only show
    // errors that didn't (validation, network).
    if (!err.data || err.data.state !== 'failed') showMessage(err.message);
  }
});

modalDisconnect.addEventListener('click', async () => {
  closeModal();
  try {
    await backend.disconnect();
  } catch (err) {
    showMessage(err.message);
  }
});

// --- Live state: from the server, or from the engine running in this page ---
function reportOffline(text) {
  if (text) {
    showMessage(text);
    message.dataset.kind = 'offline';
  } else if (message.dataset.kind === 'offline') {
    showMessage('');
    delete message.dataset.kind;
  }
}

function applyConnectionStatus(status) {
  connection = status;
  const { state } = status;
  if (state === 'connected' && sensorForModel(status.model) && status.model !== prefs.lastCameraModel) {
    savePrefs({ lastCameraModel: status.model });
  }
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
  updateControls(); // the sensor, and so the star-trail limit, may have changed
}

function describeStop(state) {
  const pictures = `${state.shotsTaken} picture${state.shotsTaken === 1 ? '' : 's'}`;
  switch (state.stopReason) {
    case 'reachedShotLimit': return [`Finished — ${pictures} taken.`, 'info'];
    case 'userRequested': return [`Stopped — ${pictures} taken.`, 'info'];
    case 'cameraDisconnected': return [`Stopped after ${pictures}: the camera disconnected.`, 'error'];
    case 'userDisconnected': return [`Stopped after ${pictures}: camera disconnected from BulbRemote.`, 'error'];
    case 'serverShutdown': return [`Stopped after ${pictures}: the BulbRemote server shut down.`, 'error'];
    case 'pageClosed': return [`Stopped after ${pictures}: the page was closed.`, 'error'];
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
  if (isRunning && state.shotsSkipped > 0) {
    showMessage(`Skipped ${state.shotsSkipped} frame${state.shotsSkipped === 1 ? '' : 's'}: ${state.lastSkipReason}`, 'info');
  }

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

/**
 * Pick how this page drives the camera:
 *   - served by the BulbRemote server (it writes a token into the page, or the
 *     page was opened from a ?token= phone link) → the server does it;
 *   - inside the iOS app → the phone's own Bluetooth;
 *   - plain files (e.g. bulb.ravgo.dev/app) → Web Bluetooth in this page.
 */
async function startBackend() {
  // A token only exists where a BulbRemote server issued one: written into the
  // page, carried by a ?token= phone link, or remembered for this origin.
  if (accessToken) {
    backend = new ServerBackend({ token: accessToken, onConnection: applyConnectionStatus, onSession: applySessionState, onOffline: reportOffline });
    await backend.init();
    return;
  }

  const InPageBackend = NativeBackend.isSupported() ? NativeBackend : BrowserBackend;
  if (await InPageBackend.isSupported()) {
    backend = new InPageBackend({ onConnection: applyConnectionStatus, onSession: applySessionState, onNotice: (text) => showMessage(text, 'info') });
    await backend.init();
    return;
  }

  // No server and no Web Bluetooth (Safari, any iPhone browser, Firefox).
  backend = null;
  connectBtn.disabled = true;
  shutterBtn.disabled = true;
  statusLabel.textContent = 'No Bluetooth';
  const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  showMessage(iOS
    ? "iPhone and iPad browsers can't use Bluetooth, so BulbRemote can't reach your camera from here. The iOS app is coming — until then, use Chrome or Edge on a computer or Android phone."
    : "This browser can't use Bluetooth. Open this page in Chrome or Edge on a computer or Android phone to control your camera.", 'error');
}

startBackend().catch((err) => showMessage(err.message));
