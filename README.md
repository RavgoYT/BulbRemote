# BulbRemote (Web)

Browser-based version of the same intervalometer — runs as a local Node
server on your Mac, UI lives in any browser tab. No Xcode, no signing, no
mobile app.

## Why this shape

Browsers can't open raw TCP sockets (permanent platform restriction, not a
"maybe someday"), and Sony's Wi-Fi protocol (PTP-IP) is raw TCP. So a pure
client-side webpage can't talk to the camera directly over Wi-Fi. The fix:
Node.js (which has real socket access) runs the actual camera-talking code
as a tiny local server; your browser tab is just the UI, connected to that
server over `localhost` via WebSocket + a couple of HTTP endpoints.

```
[ Browser tab: UI ]  <--WebSocket + HTTP-->  [ Node server: localhost:8787 ]  <--?-->  [ Camera ]
```

The `<--?-->` leg is one of three interchangeable backends:

| Backend | Transport | Status |
|---|---|---|
| `MockCameraClient` | none (in-memory) | ✅ works today, default in `server/index.js` |
| `SonyCameraClient` | Wi-Fi, PTP-IP over TCP | ✅ handshake/session real, 🚧 bulb opcodes unverified |
| `Gphoto2Client` | USB, via the `gphoto2` CLI | 🚧 needs you to confirm config keys for your model |

Swap which one's active with one line in `server/index.js`.

## Quick start

```bash
cd BulbRemoteWeb
npm install
npm start
```

Then open `http://localhost:8787`. You'll get the full working UI against
the mock backend immediately — settings, shot counter, timer, stop-after
logic, all real. No hardware needed to see it running.

## On the Sony developer registration

I need to correct what I said in the mobile-app version of this: Sony's
official Camera Remote Command reference (the PTP-IP command list) is
**not available to individual/personal developers** — their own FAQ states
it's corporate-customers-only. So that's not a registration you can just
fill out. The realistic path to real opcodes is community reverse-engineering:

- Packet-capture Imaging Edge Mobile talking to the a7CR over Wi-Fi
  (Wireshark, filter on the camera's IP, port 15740) while you trigger a
  bulb shot from the official app
- Cross-reference `github.com/gphoto/libgphoto2` (camlibs/ptp2, search "sony"),
  `github.com/pixeltris/SonyAlphaUSB`, `github.com/jakkuh/sony-alpha-python`

See `NEEDED_FROM_YOU.md` for the concrete next steps.

## What's real vs. stubbed

Same honesty policy as the mobile version:
- PTP-IP packet framing, TCP handshake, standard OpenSession — written
  against the public spec, should work, untested against real hardware.
- SSDP discovery — generic UPnP, may or may not be what the a7CR broadcasts;
  manual IP entry (the connect modal) is the reliable fallback either way.
- Sony bulb/shutter opcodes — placeholders, clearly marked in
  `server/sonyOpcodes.js`, need confirming per the note above.
- gphoto2 USB path — structurally wired up, but the `bulb` config key is a
  guess; `gphoto2 --list-config` on your actual camera will tell you the
  real key name.
