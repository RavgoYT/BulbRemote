# What I need from you

### Confirmed so far on the a7CR (thanks!)
- ✅ The PC finds the camera over Bluetooth, pairs, and gets status reports.
- ✅ A normal photo works: the camera reports focus → shutter open → shutter closed.
- ✅ A bulb exposure opens with one press and closes with a second press
  ("toggle" style, the default).

### Before the next test
- Close every BulbRemote window (Ctrl+C). Part of the "port already in use"
  error was my own test copies still running in the background; they're
  stopped now.
- Camera: **M**, shutter speed **BULB**, **BULB Timer off**, drive **Single**,
  **manual focus** (MF).
- Tell me: is **Long Exposure NR** on or off? (Exposure/Color menu. When on,
  the camera is busy for as long as the exposure after every frame and
  ignores the shutter meanwhile.)

### 1. Bulb timeline test
```powershell
npm run bluetooth:check -- --bulb
```
It takes two 3-second bulb exposures 10 seconds apart and prints every press
and every camera report with timings.
**Send me:** the whole output, and how long the camera says each saved
exposure was.

### 2. The run that failed before
```powershell
npm run start:bluetooth
```
In the app: interval **0:15**, BULB exposure **5** seconds, stop after **10**.
The server window now prints a `[bluetooth …]` timeline.
**Send me:** whether it finished, what the app said, the saved exposure
lengths (should now be about 5″, not 6″), and the server window output if
anything went wrong.

### About the settings
- The **Interval** (minutes : seconds) is the time from the start of one shot
  to the start of the next — not the exposure length.
- **BULB exposure** is how long the shutter stays open. It has to be shorter
  than the interval; leave a few seconds' gap, and more if Long Exposure NR is
  on.

---

### Decisions I defaulted on (override anytime)
- Bluetooth runs on Windows only for now (the helper uses Windows' own
  Bluetooth). macOS/Linux and a native iPhone app come after it's confirmed.
- If the camera doesn't confirm the shutter opened, BulbRemote stops and asks
  you to check the camera instead of pressing again. With toggle-style bulb,
  a second press could *start* an exposure.
- Local-only by default; `npm run start:lan` to control it from your phone's
  browser (the PC still talks to the camera).
