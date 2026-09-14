// Packet types defined by the CIPA/USB-IF PTP-IP specification (DC-X005-2005).
// Vendor-neutral, part of the open standard, consistent across every public
// PTP-IP implementation (libgphoto2, ptp-ip, etc).
export const PTPIPPacketType = {
  INIT_COMMAND_REQUEST: 1,
  INIT_COMMAND_ACK: 2,
  INIT_EVENT_REQUEST: 3,
  INIT_EVENT_ACK: 4,
  INIT_FAIL: 5,
  OPERATION_REQUEST: 6,
  OPERATION_RESPONSE: 7,
  EVENT: 8,
  START_DATA_PACKET: 9,
  DATA_PACKET: 10,
  CANCEL_TRANSACTION: 11,
  END_DATA_PACKET: 12,
  PING: 13,
  PONG: 14,
};

const TYPE_NAME_BY_VALUE = Object.fromEntries(
  Object.entries(PTPIPPacketType).map(([name, value]) => [value, name])
);

/**
 * Encodes one packet. Wire format is little-endian throughout:
 *   [UInt32 totalLength][UInt32 packetType][payload...]
 * totalLength includes the 8-byte header itself.
 */
export function encodePacket(type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(8 + payload.length, 0);
  header.writeUInt32LE(type, 4);
  return Buffer.concat([header, payload]);
}

/**
 * Parses one full packet from the front of `buffer`.
 * Returns one of:
 *   { status: 'packet', type, payload, consumed }
 *   { status: 'skip', consumed }        -- unrecognized type, still consumed
 *   { status: 'needsMoreData' }
 */
export function parsePacket(buffer) {
  if (buffer.length < 8) return { status: 'needsMoreData' };

  const length = buffer.readUInt32LE(0);
  if (length < 8 || buffer.length < length) return { status: 'needsMoreData' };

  const type = buffer.readUInt32LE(4);
  if (!(type in TYPE_NAME_BY_VALUE)) {
    return { status: 'skip', consumed: length };
  }

  const payload = buffer.subarray(8, length);
  return { status: 'packet', type, payload, consumed: length };
}

// --- Payload helpers -------------------------------------------------------

export function guidBytes(uuid) {
  // uuid: standard "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" string
  const hex = uuid.replace(/-/g, '');
  return Buffer.from(hex, 'hex');
}

export function utf16LEString(str) {
  const buf = Buffer.alloc(str.length * 2 + 2); // + null terminator
  buf.write(str, 0, 'utf16le');
  return buf;
}

export function uint32LE(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0, 0);
  return b;
}

export function uint16LE(value) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value & 0xffff, 0);
  return b;
}
