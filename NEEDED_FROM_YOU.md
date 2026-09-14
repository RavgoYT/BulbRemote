# What I need from you

### 1. Node.js on the Mac
If not already installed: `brew install node` (or download from nodejs.org).
Anything Node 18+ works — the code uses native `fetch`, ESM, etc.

### 2. Try it running against the mock first
```bash
cd BulbRemoteWeb
npm install
npm start
```
Open `http://localhost:8787` — confirm the UI feels right before we wire up
real hardware. Easy to iterate on layout/behavior here since there's no
Xcode rebuild cycle at all, just refresh the tab.

### 3. Pick a backend to actually test, and gather what it needs

**If USB first (recommended — less guesswork):**
```bash
brew install gphoto2
gphoto2 --auto-detect     # camera should show up over USB
gphoto2 --list-config     # find the actual bulb-related config key
```
Send me what `--list-config` shows (specifically anything with "bulb",
"shutter", "release", or "exposure" in the name) and I'll correct
`server/gphoto2Client.js` to use the real key.

**If Wi-Fi first:**
- Put the camera in Wi-Fi remote mode (Ctrl w/ Smartphone / remote shoot in
  the menu), note the IP it shows on its own screen
- Try the "Disconnected" button in the UI → manual connect modal → punch in
  that IP, see if the handshake in `SonyCameraClient` completes at all
  (OpenSession succeeding is a good sign the transport layer is solid, even
  before bulb control works)

### 4. Packet capture, if/when you want the real bulb opcodes
Mac + phone both on the camera's Wi-Fi, Wireshark running, filter on the
camera's IP, open Imaging Edge Mobile, do a remote bulb shot. The real
opcodes Sony's own app sends will be visible in the PTP-IP frames. Send me
what you capture and I'll fill in `server/sonyOpcodes.js` for real.

### 5. Decisions I defaulted on (override anytime)
- Port: `8787`, change via `PORT=xxxx npm start` or editing `server/index.js`
- Active backend: mock, until you tell me which of the other two to switch to
- No auth/access control on the local server — fine for `localhost`-only use,
  would need adding if you ever wanted to reach it from another device on
  your LAN (e.g. controlling from your phone's browser instead of the Mac)

---

Once you've got either the gphoto2 config keys or a packet capture, send them
over and I'll make the real backend actually work instead of guessing.
