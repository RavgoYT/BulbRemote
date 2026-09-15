/**
 * Sony camera Bluetooth LE remote protocol — the one the RMT-P1BT remote and
 * phone intervalometer apps use. Not documented by Sony; these values are
 * cross-checked across independent open-source implementations:
 *
 *   coral/freemote (Apache-2.0), gkoh/furble (MIT),
 *   Staacks/alpharemote (GPL-3.0 — read for protocol facts only, no code
 *   copied), Basheertome/puckjs-sony-remote (MIT), and Greg Leeds'
 *   "Reverse Engineering Sony Camera Bluetooth" write-up.
 *
 * Pure data + parsing, no I/O, so it's fully unit-tested. Runs in Node and
 * the browser (no Buffer).
 */

import { hexToBytes } from './bytes.js';

export const SONY_COMPANY_ID = 0x012d;
const CAMERA_DEVICE_TYPE = 0x0003;

export const REMOTE_SERVICE = '8000ff00-ff00-ffff-ffff-ffffffffffff';
export const COMMAND_CHARACTERISTIC = '0000ff01-0000-1000-8000-00805f9b34fb';
export const STATUS_CHARACTERISTIC = '0000ff02-0000-1000-8000-00805f9b34fb';

/**
 * Button commands: [length = 1, code]. Pressed = released code | 0x01.
 * Every implementation sends a photo as
 *   half down → full down → full up → half up
 * and freemote warns a wrong order can leave the camera "stuck in an
 * inoperable state".
 */
export const Command = {
  HALF_UP: [0x01, 0x06],
  HALF_DOWN: [0x01, 0x07],
  FULL_UP: [0x01, 0x08],
  FULL_DOWN: [0x01, 0x09],
  RECORD_UP: [0x01, 0x0e],
  RECORD_DOWN: [0x01, 0x0f],
  AF_ON_UP: [0x01, 0x14],
  AF_ON_DOWN: [0x01, 0x15],
};

/** Status notifications on FF02: [0x02, type, value]; value & 0x20 = active. */
export const StatusType = {
  FOCUS: 0x3f,
  SHUTTER: 0xa0,
  RECORDING: 0xd5,
};

/**
 * Parses one status notification. Returns { focus | shutter | recording:
 * boolean } or null for anything unrecognised.
 */
export function parseStatus(bytes) {
  const b = Uint8Array.from(bytes);
  if (b.length !== 3 || b[0] !== 0x02) return null;
  const active = (b[2] & 0x20) !== 0;
  switch (b[1]) {
    case StatusType.FOCUS: return { focus: active };
    case StatusType.SHUTTER: return { shutter: active };
    case StatusType.RECORDING: return { recording: active };
    default: return null;
  }
}

/**
 * Recognises a Sony camera advertisement.
 *
 * `manufacturerData` is [{ companyId, data: hex }] with the 2-byte company ID
 * already stripped (as Windows, Android and CoreBluetooth-via-libraries
 * report it). Sony camera payload:
 *   type u16 LE (0x0003 = camera) | protocol version u8 | u8 | model u16 |
 *   … tag 0x22, mode byte, 0x00 …
 * Mode byte bits (furble): 0x80 pairing supported, 0x40 pairing enabled
 * (camera is on its Pairing screen). The "remote enabled" bit is disputed
 * between sources (0x02 vs 0x04), so it's reported raw, never filtered on.
 *
 * Returns null if this isn't a Sony camera.
 */
export function parseSonyAdvert(manufacturerData = []) {
  const entry = manufacturerData.find((m) => m.companyId === SONY_COMPANY_ID);
  if (!entry) return null;
  const d = hexToBytes(entry.data);
  const u16 = (i) => d[i] | (d[i + 1] << 8);
  if (d.length < 2 || u16(0) !== CAMERA_DEVICE_TYPE) return null;

  const tagIndex = d.indexOf(0x22, 6);
  const mode = tagIndex >= 0 && tagIndex + 1 < d.length ? d[tagIndex + 1] : null;
  return {
    protocolVersion: d.length > 2 ? d[2] : null,
    modelCode: d.length >= 6 ? u16(4) : null,
    modeByte: mode,
    pairingSupported: mode !== null && (mode & 0x80) !== 0,
    pairingEnabled: mode !== null && (mode & 0x40) !== 0,
  };
}
