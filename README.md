# BulbRemote (Web)

Browser-based intervalometer for the Sony a7CR. A small Node server on your
computer (Windows, macOS or Linux) talks to the camera; the UI runs in any
browser tab — on the same computer, or on your phone over Wi-Fi.

## Why this shape

Browsers can't open raw TCP sockets (permanent platform restriction, not a
"maybe someday"), and Sony's Wi-Fi protocol (PTP-IP) is raw TCP. So a pure
client-side webpage can't talk to the camera directly over Wi-Fi. The fix:
Node.js (which has real socket access) runs the actual camera-talking code
as a tiny local server; your browser tab is just the UI, connected to that
server via WebSocket + a few HTTP endpoints.

```
[ Browser tab: UI ]  <--WebSocket + HTTP-->  [ Node server :8787 ]  <--?-->  [ Camera ]
```

The shoot runs in the server, not the tab — closing or reloading the browser
doesn't interrupt it.

The `<--?-->` leg is one of four interchangeable backends:

| Backend | Start with | Transport | Status |
|---|---|---|---|
| `mock` | `npm start` | none (in-memory) | ✅ works today |
| `bluetooth` | `npm run start:bluetooth` | Bluetooth LE (Sony remote protocol) | ✅ working on a real a7CR: pairing, photos, bulb timelapses (3 s exposures measured at 2.99–3.01 s); Windows only for now |
| `sony` | `npm run start:sony` | Wi-Fi, PTP-IP over TCP | ✅ handshake/session written to spec, 🚧 bulb opcodes unverified |
| `gphoto2` | `npm run start:usb` | USB, via the `gphoto2` CLI | 🚧 config keys unconfirmed; needs WSL on Windows |

**Bluetooth is the recommended backend** — it's how phone intervalometer
apps for Sony work, uses far less camera battery than Wi-Fi, and needs only
two camera settings.

## Quick start (Windows)

1. Install Node.js 20 or newer. In PowerShell:
   ```powershell
   winget install OpenJS.NodeJS.LTS
   ```
   (or download the LTS installer from nodejs.org), then open a **new**
   PowerShell window.
2. In the project folder:
   ```powershell
   npm install
   npm start
   ```
3. Open `http://localhost:8787/app/` for the app (the website is at `http://localhost:8787/`).

You'll get the full working UI against the mock backend immediately —
settings, shot counter, timer, stop-after logic, all real. No hardware needed.

On macOS/Linux it's the same `npm install` / `npm start` (install Node with
`brew install node` or your package manager).

## Options

Pass options after `--` so they work identically in PowerShell, cmd and bash:

```powershell
npm start -- --backend=sony --port=9000
```

| Flag | Env variable | Default | What it does |
|---|---|---|---|
| `--backend=mock\|bluetooth\|sony\|gphoto2` | `BULBREMOTE_BACKEND` | `mock` | which camera backend to use |
| `--bulb-style=toggle\|hold` | `BULBREMOTE_BULB_STYLE` | `toggle` | how a Bluetooth bulb exposure is opened and closed (see below) |
| `--port=N` | `PORT` | `8787` | HTTP port |
| `--lan` | `BULBREMOTE_LAN=1` | off | also listen on your local network |
| `--token=...` | `BULBREMOTE_TOKEN` | generated | access token (see below) |

Setting an env variable in PowerShell: `$env:PORT = 9000; npm start`.

`npm run dev` restarts the server when you edit a file. `npm test` runs the
test suite.

## Bluetooth (recommended)

### Camera setup (a7CR menu names; similar on other recent Sony bodies)

1. **Network › Bluetooth › Bluetooth Function**: On
2. **Network › Bluetooth › Bluetooth Rmt Ctrl**: On
   (enabling other remotes, like the IR remote, can switch this off again)
3. First time only: **Network › Bluetooth › Pairing** — keep this screen open
   while BulbRemote connects, and press OK if the camera asks.
4. For bulb shots: mode **M**, shutter speed **BULB**, **BULB Timer off**
   (Exposure/Color › Exposure › BULB Timer Settings), drive mode **Single**.
5. For long shoots, set **Power Save Start Time** / Auto Power Off to the
   longest option, and use **manual focus** at night — autofocus works, but
   if it can't lock the shot is skipped and the run stops.

### Check it works

```powershell
npm run bluetooth:check                 # scans; lists Sony cameras it can see
npm run bluetooth:check -- --shutter    # connects and takes ONE normal photo
npm run bluetooth:check -- --bulb       # two 3 s bulb exposures with a timeline
npm run start:bluetooth                 # the app
```

In the app, press **Connect** and leave the address empty — it finds the
camera itself.

### Settings

- **BULB exposure** (the big minutes : seconds timer) — how long the shutter
  stays open.
- **Interval** — seconds to wait after each shot ends before the next one
  starts. Exposure and interval can't conflict, and every shot gets the same
  pause for the camera to write the file.
- Each shot also takes about **1 s** of focusing and Bluetooth commands; the
  summary line under the settings includes it ("3 shots ≈ 0:18").
- With BULB mode off, the camera uses its own shutter speed and the interval
  is the pause between photos.

### Settings panel (gear icon)

- **Appearance** — System / Dark / Light / **Red** (dim red on black for dark-sky sites; every colour, including status, turns red).
- **If autofocus can't lock** — *Stop the shoot* (default) or *Skip that
  frame*. Skipping moves on to the next frame (nothing is exposed for the
  skipped one) and stops after 5 skips in a row, e.g. a lens cap left on.
- **Equipment** — the sensor is picked automatically from the connected
  camera's model name (a7CR → 3.76 µm pixels). Focal length and aperture
  aren't sent over Bluetooth, so you enter them (the focal length printed on
  the lens). **Lens made for: Full frame / APS-C** — an APS-C lens puts a
  full-frame body in crop mode, which makes the 500 rule 1.5× stricter; NPF
  is unchanged because the pixels are the same size.
- **Exposure for sharp stars** — *Manual* shows the NPF and 500-rule limits
  under the timer (with a warning past NPF and a one-tap "use N s"); *Auto*
  sets the exposure from the NPF rule (complete or simplified) or the 500
  rule. Star sharpness defaults to *Standard* (NPF k = 2, PhotoPills'
  default; *Pinpoint* k = 1 halves the time). "Where you're aiming" defaults
  to *Not sure / wide field* (declination 0°, the worst case Michaud
  recommends when unsure). Formulas and source checks: `public/astro.js`,
  `test/astro.test.js`.

### How it works

- Windows' own Bluetooth stack does the talking. On first use the server
  compiles a small helper (`server/ble/windows/BleBridge.cs`) with the C#
  compiler built into Windows and caches it in `.cache/`. Nothing to install,
  and it works on ARM laptops, where Node's Bluetooth libraries have no
  prebuilt versions.
- The Sony remote protocol (`server/ble/sonyBleProtocol.js`) is the one the
  RMT-P1BT remote uses. It isn't published by Sony; the values are
  cross-checked across open-source projects: freemote, furble, alpharemote
  and puckjs-sony-remote.
- Every shot is *half press → wait for focus → full press → full release →
  half release*. What the a7CR reports (measured):
  - **Autofocus:** nothing until focus locks (0.1–1.5 s), then "focus
    locked". A full press sent before that is silently ignored — which is why
    the app waits. No report within 3 s means autofocus can't lock: the app
    releases the button and stops with a clear message (nothing was exposed).
  - **Manual focus:** "not focused" straight away, and the shutter fires.
  - **Shutter:** "open" about 0.15 s after the full press; "closed" when the
    exposure really ends (in BULB, about 0.05 s after the closing press).
- The exposure is timed from the moment the camera acknowledged the opening
  press, minus the measured Bluetooth delay of the closing press.

### Bulb style and safety

On the a7CR a remote bulb exposure is **press to open, press again to
close** (`--bulb-style=toggle`, the default; confirmed). `--bulb-style=hold`
(press to open, release to close) remains for other bodies.

Because a second press can *open* an exposure just as easily as close one,
the app never presses "just in case". Whenever the camera's reports don't
confirm what happened — no "open" after the opening press, no "closed" after
the closing press, or the Bluetooth link dropped mid-command — it stops,
says the shutter state is unknown, and asks you to check the camera and
reconnect. And if the camera ends an exposure by itself (not in BULB, or BULB
Timer on), the app notices the "closed" report and doesn't press again.

## Using it from your phone

```powershell
npm run start:lan
```

The server prints links like `http://10.0.0.128:8787/?token=…` — open one on
your phone (same Wi-Fi as the computer). Add it to your home screen if you
like; the token is remembered.

- The first time, **Windows Firewall asks whether to allow Node.js**. Allow
  it on *Private networks*. If you dismissed it, allow `node.exe` under
  Windows Security → Firewall & network protection → Allow an app through
  firewall. Make sure your Wi-Fi is set to a *Private* network profile.
- Anyone with that link can control the camera. The token lives in
  `.bulbremote-token`; delete that file and restart to get a new one.
- Without `--lan` the server only listens on `127.0.0.1`, so nothing else on
  the network can reach it.

## Safety

This drives real hardware, so the server is built to fail safe:

- Settings are validated on the server: whole numbers in range, bulb shorter
  than the interval. Bad or missing values are rejected — they can't turn
  into a zero-second interval that fires the shutter nonstop.
- Only one shoot can run at a time; stopping and restarting can't leave a
  second loop running.
- When a bulb exposure is open, the close command is always sent — on stop,
  camera error, `Ctrl+C`, closing the console window, or a server crash — and
  retried if it fails. If it still can't be confirmed, the UI says so and
  won't start a new shoot until you reconnect.
- Shots are scheduled on a fixed grid from the start time, so camera latency
  doesn't add drift over a long timelapse.
- While a shoot runs, the computer is kept from sleeping (Windows:
  `SetThreadExecutionState`; macOS: `caffeinate`; Linux: `systemd-inhibit`).
  The screen may still turn off. **Closing a laptop lid can still force
  sleep** — set "When I close the lid" to *Do nothing* in Windows power
  settings for shoots on a closed laptop.
- The API and WebSocket require the access token, so other websites open in
  your browser can't trigger the camera through `localhost`.

## USB on Windows (gphoto2)

gphoto2 has no Windows build, so on Windows the USB backend runs it inside
WSL and passes the camera's USB connection through with usbipd-win:

```powershell
wsl --install                       # once, then reboot
winget install usbipd               # once
wsl -e sh -c "sudo apt update && sudo apt install -y gphoto2"
usbipd list                         # find the camera's BUSID
usbipd bind --busid <BUSID>         # once, in an *administrator* PowerShell
usbipd attach --wsl --busid <BUSID> # each time you plug the camera in
wsl gphoto2 --auto-detect
npm run start:usb
```

The backend calls `wsl gphoto2 …` automatically on Windows. Set
`GPHOTO2_COMMAND` to use a different command.

## On the Sony developer registration

Sony's official Camera Remote Command reference (the PTP-IP command list) is
**not available to individual/personal developers** — their own FAQ states
it's corporate-customers-only. The realistic paths to real opcodes are:

- Sony's **Camera Remote SDK** (a separate, downloadable C++ SDK) — check
  whether it lists the a7CR and whether individual downloads are allowed.
- Packet-capturing Sony's own software talking to the camera **from this
  computer** (Wireshark sees the computer's own traffic).
- Cross-referencing `github.com/gphoto/libgphoto2` (camlibs/ptp2, search
  "sony"), `github.com/pixeltris/SonyAlphaUSB`.

## What's real vs. stubbed

- PTP-IP packet framing, TCP handshake, standard OpenSession — written
  against the public spec, untested against real hardware.
- **No PTP data-phase support yet** — commands that send or receive a data
  block (GetDeviceInfo, Sony's SDIO handshake, setting a property value)
  can't be sent until that's added.
- SSDP discovery — generic UPnP searching for Sony's older ScalarWebAPI
  service, which newer bodies may not advertise. Sent on every network
  adapter. Manual IP entry is the reliable fallback.
- Sony bulb/shutter opcodes — placeholders, clearly marked in
  `server/sonyOpcodes.js`.
- gphoto2 USB path — structurally wired up, but the `bulb` config key is a
  guess, and each command is a separate gphoto2 process; many cameras end a
  bulb exposure when that process's USB session closes, so real bulb control
  likely needs one long-running gphoto2 invocation.
- "Sound alarm if camera disconnects" — the setting is sent but not
  implemented yet.

## Project layout

```
server/
  index.js                 entry: config, backend choice, crash/shutdown safety
  app.js                   HTTP API + WebSocket
  config.js                flags / env variables / token
  security.js              token, Host and Origin checks
  intervalometerEngine.js  shooting loop + settings validation
  keepAwake.js             stop the computer sleeping during a shoot
  ble/sonyBleProtocol.js   Sony Bluetooth remote: UUIDs, commands, parsing
  ble/sonyBleCameraClient.js  Bluetooth camera backend (press/release safety)
  ble/windowsBleTransport.js  builds + talks to the Windows Bluetooth helper
  ble/windows/BleBridge.cs    the helper (scan, pair, connect, write, notify)
  cameraDiscovery.js       SSDP search
  mockCameraClient.js, sonyCameraClient.js, gphoto2Client.js   backends
  ptpip.js, ptpipConnection.js, ptpOperation.js, sonyOpcodes.js
public/                    the app UI, served at /app/ (astro.js: NPF / 500 rule, logo.svg, favicon.svg)
site/                      the website, served at / — self-contained static folder (fonts, assets)
scripts/bluetooth-check.js Bluetooth diagnostics (npm run bluetooth:check)
scripts/build-logo.js      regenerates the logos (add --png for 1024 px PNGs)
scripts/build-site-assets.js  copies fonts, tab icon and a 512 px logo into site/
scripts/capture-app-screenshots.js  phone screenshots for the site (needs a running server)
branding/                  logo-rose / logo-spectrum as SVG + PNG (public/logo.svg is the tab icon)
test/                      node:test suites (npm test), incl. a simulated Sony camera
```

## Website

The marketing site lives in `site/` and is served at `/` by the same server
(the app is at `/app/`). It's a plain static folder, so it can also be
hosted on its own, e.g. at bulb.ravgo.dev.

- Refresh its assets after changing the logo: `node scripts/build-site-assets.js`
- Refresh the phone screenshots (with `npm start` running in another window):
  `node scripts/capture-app-screenshots.js`

Note: the app at `/app/` needs the BulbRemote server running on the computer
next to the camera — that server does the Bluetooth. A copy of `site/`
hosted elsewhere will show the website, but its "Open in browser" link only
works where the server runs. The App Store / Google Play buttons are
"coming soon" placeholders; when the apps are published, replace them with
Apple's and Google's official badge artwork, as their guidelines require.

## In-browser mode (Web Bluetooth)

The app also runs with no server at all: the page talks to the camera directly over Web Bluetooth.

- `npm run build:site` builds `dist-site/` (website at `/`, app at `/app/`); `npm run preview:site` serves it on http://localhost:8080.
- Works in Chrome or Edge on desktop and Android. Not on iOS (no browser there supports Web Bluetooth), Safari or Firefox.
- Must be served over HTTPS (localhost is fine for testing).
- Press Connect and pick the camera from the browser's list; the list only opens from a direct tap.
- Keep the tab open and in front during a shoot — background tabs are throttled.

### Hosting on GitHub Pages

`.github/workflows/pages.yml` runs the tests, builds `dist-site/` and publishes it
on every push to `main`. In the repository settings, set Pages → Source to
**GitHub Actions**. `site/CNAME` points the site at `bulb.ravgo.dev`, which needs a
DNS CNAME record for `bulb` → `ravgoyt.github.io`.

## iOS app

`ios-app/` wraps the same page in a native app (Capacitor), because iPhone
browsers can't use Bluetooth. The engine and Sony protocol are the shared code;
only `shared/nativeBluetoothTransport.js` is specific to it. Needs iOS 16 or later.

- **Get the IPA:** GitHub → Actions → "Build iOS app" → latest run → Artifacts →
  `BulbRemote-ipa`. No Mac needed. It's unsigned; Sideloadly signs it with your
  Apple ID when installing. With a free Apple ID it stops opening after 7 days —
  install it again to renew.
- **Build on a Mac:** `npm ci`, then in `ios-app/`: `npm ci && npm run build:web &&
  npx cap sync ios && npx cap open ios`.
- **During a shoot** keep the app open and the iPhone unlocked. The app stops the
  screen from sleeping, but iOS pauses it if you lock the phone or switch apps, and
  an open bulb exposure then runs until you come back.
