# What I need from you

The Bluetooth backend is built and tested against a simulated camera. What's
left is confirming it on the real a7CR. Go in order; each step checks one
thing, and none risk a stuck shutter.

### 1. Camera settings
- Network › Bluetooth › **Bluetooth Function**: On
- Network › Bluetooth › **Bluetooth Rmt Ctrl**: On
- Network › Bluetooth › **Pairing** — open this screen for the first
  connection only

### 2. Can the PC see the camera?
```powershell
npm run bluetooth:check
```
**Send me:** the line it prints for the camera (name, `READY TO PAIR` or
not, protocol and mode byte), or the "No Sony camera found" message.

### 3. Does one normal photo work?
Camera in any normal mode (not BULB), manual focus, pairing screen open:
```powershell
npm run bluetooth:check -- --shutter
```
Press OK on the camera if it asks to pair.
**Send me:** the whole output, especially the `camera says:` lines, and
whether a photo was actually taken.

### 4. Which bulb style does the a7CR use?
Camera in **M**, shutter **BULB**, **BULB Timer off**, drive **Single**,
manual focus. Lens cap on is fine.
```powershell
npm run start:bluetooth
```
Open `http://localhost:8787`, Connect (address empty), set BULB mode on with
**5 seconds delay**, interval 0:20, **Stop after 1** picture, press start.
Watch the camera:
- The exposure ends after about 5 s → the default (`toggle`) is right. 🎉
- It keeps exposing → press stop in the app. If the camera is *still*
  exposing, end it on the camera. Then restart with
  `npm run start:bluetooth -- --bulb-style=hold` and try again.

**Send me:** which one worked, and the message the app showed.

### 5. A short real timelapse
Once step 4 works: BULB 5 s, interval 0:15, stop after 10. Leave it alone.
**Send me:** did all 10 frames get taken, and did the app say
"Finished — 10 pictures taken."?

---

### Decisions I defaulted on (override anytime)
- Bluetooth runs on Windows only for now (the helper uses Windows' own
  Bluetooth). macOS/Linux and a native iPhone app come after it's confirmed.
- Bulb style `toggle`, based on two independent open-source reports — see
  README › Bluetooth › Bulb style.
- Local-only by default; `npm run start:lan` to control it from your phone's
  browser (the PC still talks to the camera).
- The Wi-Fi (`sony`) and USB (`gphoto2`) backends are still unfinished and on
  hold. The Alpha Fairy notes in the session cover what the Wi-Fi one needs,
  if it's ever wanted.
