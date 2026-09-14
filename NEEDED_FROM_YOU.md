# What I need from you

### 1. Node.js on your Windows PC
In PowerShell: `winget install OpenJS.NodeJS.LTS` (or the LTS installer from
nodejs.org). Node 20 or newer. Open a new PowerShell window afterwards so
`node` and `npm` are on your PATH.

### 2. Try it running against the mock first
```powershell
npm install
npm start
```
Open `http://localhost:8787` and confirm the UI feels right before we wire up
real hardware. Just refresh the tab after UI changes, or use `npm run dev` to
auto-restart the server when server files change.

### 3. Pick a backend to actually test, and gather what it needs

**If Wi-Fi first (easiest on Windows — no extra installs):**
- Put the camera in PC remote over Wi-Fi mode, and connect the PC to the
  camera's network (or put both on the same router). Note the IP the camera
  shows on its screen.
- `npm run start:sony`, click **Disconnected** → enter that IP → **Connect**.
- Tell me what happens. OpenSession succeeding is a good sign the transport
  layer is solid, even before bulb control works. If it fails, copy the
  error from the page and the server window.

**If USB first:**
Needs WSL + usbipd-win on Windows — follow README → "USB on Windows". Then:
```powershell
wsl gphoto2 --auto-detect     # camera should show up over USB
wsl gphoto2 --list-config     # find the actual bulb-related config key
```
Send me what `--list-config` shows (specifically anything with "bulb",
"shutter", "release", "capture" or "exposure" in the name) and I'll correct
`server/gphoto2Client.js`.

### 4. Getting the real Sony commands

A Windows PC's Wi-Fi card generally **can't see traffic between your phone and
the camera** (that needs monitor mode), so capturing Sony's phone app from the
PC won't work. Capture Sony software running *on the PC* instead — Wireshark
always sees the computer's own traffic:

1. Install Wireshark (`winget install WiresharkFoundation.Wireshark`). For USB
   captures, tick USBPcap in its installer.
2. Install Sony **Imaging Edge Desktop** (its "Remote" app does PC tethered
   shooting) and connect it to the camera over Wi-Fi or USB.
3. Start a Wireshark capture — on the Wi-Fi adapter with filter
   `tcp.port == 15740`, or on USBPcap for USB.
4. In Imaging Edge Remote, take a bulb shot (set BULB on the camera, press and
   hold the shutter in the app for a few seconds, release).
5. Stop the capture, File → Save As `.pcapng`, and send it over. I'll fill in
   `server/sonyOpcodes.js` from the real frames.

Also worth a look: Sony's Camera Remote SDK download page — whether it lists
the a7CR and whether individuals can download it. If yes, that may skip
reverse-engineering entirely.

### 5. Decisions I defaulted on (override anytime)
- Port `8787` — `npm start -- --port=9000`.
- Backend: mock, until you tell me which of the other two to switch to.
- Local-only by default. `npm run start:lan` to use your phone; it needs the
  token link the server prints. Allow Node.js through Windows Firewall on
  Private networks when asked.

---

Once you've got either the gphoto2 config keys, a connect attempt result, or a
packet capture, send them over and I'll make the real backend actually work
instead of guessing.
