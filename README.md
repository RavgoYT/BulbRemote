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

The `<--?-->` leg is one of three interchangeable backends:

| Backend | Start with | Transport | Status |
|---|---|---|---|
| `mock` | `npm start` | none (in-memory) | ✅ works today |
| `sony` | `npm run start:sony` | Wi-Fi, PTP-IP over TCP | ✅ handshake/session written to spec, 🚧 bulb opcodes unverified |
| `gphoto2` | `npm run start:usb` | USB, via the `gphoto2` CLI | 🚧 config keys unconfirmed; needs WSL on Windows |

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
3. Open `http://localhost:8787`.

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
| `--backend=mock\|sony\|gphoto2` | `BULBREMOTE_BACKEND` | `mock` | which camera backend to use |
| `--port=N` | `PORT` | `8787` | HTTP port |
| `--lan` | `BULBREMOTE_LAN=1` | off | also listen on your local network |
| `--token=...` | `BULBREMOTE_TOKEN` | generated | access token (see below) |

Setting an env variable in PowerShell: `$env:PORT = 9000; npm start`.

`npm run dev` restarts the server when you edit a file. `npm test` runs the
test suite.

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
  computer** (Wireshark sees the computer's own traffic; see
  `NEEDED_FROM_YOU.md`).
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
  cameraDiscovery.js       SSDP search
  mockCameraClient.js, sonyCameraClient.js, gphoto2Client.js   backends
  ptpip.js, ptpipConnection.js, ptpOperation.js, sonyOpcodes.js
public/                    the browser UI
test/                      node:test suites (npm test)
```
