# What I need from you

### Confirmed on the a7CR
- ✅ Bluetooth pairing, status reports, normal photos.
- ✅ Bulb is press-to-open / press-again-to-close ("toggle").
- ✅ Bulb timelapse through the web app, run on your camera: 3 × 3 s
  exposures measured at 2.99–3.01 s, "Finished — 3 pictures taken."
- ✅ Found and fixed the "didn't open the shutter" failure: the camera was in
  autofocus, and a full press sent before focus locks is ignored. The app now
  waits for focus.

### 1. Try the new layout
```powershell
npm run start:bluetooth
```
- The big **minutes : seconds** timer is the **BULB exposure**.
- **Interval** is the pause after each shot ends.
- The line under the settings shows what you'll get, e.g.
  "One shot every ≈ 9 s (5 s exposure + 3 s interval + ~1 s camera time)".

Try your earlier run: 0:05 exposure, 3 s interval, stop after 10.
**Send me:** anything that feels off or confusing in the layout.

### 2. A real night-style test (when convenient)
Manual focus, a longer exposure (e.g. 0:30), interval 5 s, stop after 20,
and leave it running. That checks the Bluetooth link stays up over several
minutes and the camera doesn't sleep.
**Send me:** whether all frames were taken; if not, the server window output.

### 3. Two quick checks (optional)
- Camera **not** in BULB (e.g. 1/100 s), BULB mode on in the app: it should
  stop after one photo with "The camera took a normal photo instead of
  opening a bulb exposure".
- Autofocus with the lens cap on: it should stop with "Autofocus couldn't
  lock", without taking a picture.

---

### Decisions I defaulted on (override anytime)
- Interval = pause after each shot (your suggestion), not start-to-start.
  Minimum 1 s.
- Autofocus gets 3 s to lock before a shot is skipped and the run stops.
  (Keeping it going and skipping just that frame is an option if you'd prefer.)
- Bluetooth runs on Windows only for now. macOS/Linux and a native iPhone
  app come next once you're happy with how it shoots.
