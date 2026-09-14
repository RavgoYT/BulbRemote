import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PTPIPPacketType, encodePacket, parsePacket, guidBytes, utf16LEString, uint32LE } from '../server/ptpip.js';
import { buildOperationRequest, parseOperationResponse, PTPOperationCode, PTPResponseCode } from '../server/ptpOperation.js';

test('packet round-trip', () => {
  const payload = Buffer.concat([guidBytes('12345678-1234-1234-1234-123456789abc'), utf16LEString('BulbRemote'), uint32LE(0x00010000)]);
  const encoded = encodePacket(PTPIPPacketType.INIT_COMMAND_REQUEST, payload);
  const result = parsePacket(encoded);
  assert.equal(result.status, 'packet');
  assert.equal(result.type, PTPIPPacketType.INIT_COMMAND_REQUEST);
  assert.deepEqual(result.payload, payload);
  assert.equal(result.consumed, encoded.length);
});

test('partial buffer waits for more data', () => {
  const encoded = encodePacket(PTPIPPacketType.PING, Buffer.from('hello'));
  const result = parsePacket(encoded.subarray(0, encoded.length - 2));
  assert.equal(result.status, 'needsMoreData');
});

test('unknown packet type is skipped, not stalled on', () => {
  const fakePayload = Buffer.from('xx');
  const header = Buffer.alloc(8);
  header.writeUInt32LE(8 + fakePayload.length, 0);
  header.writeUInt32LE(999, 4); // not a real PTPIPPacketType
  const encoded = Buffer.concat([header, fakePayload]);
  const result = parsePacket(encoded);
  assert.equal(result.status, 'skip');
  assert.equal(result.consumed, encoded.length);
});

test('operation request/response round-trip', () => {
  const req = buildOperationRequest(PTPOperationCode.OPEN_SESSION, 42, [1]);
  assert.equal(req.length, 4 + 2 + 4 + 4); // dataphase + opcode + txnid + 1 param

  const code = Buffer.alloc(2);
  code.writeUInt16LE(PTPResponseCode.OK, 0);
  const parsed = parseOperationResponse(Buffer.concat([code, uint32LE(42)]));
  assert.equal(parsed.responseCode, PTPResponseCode.OK);
  assert.equal(parsed.transactionID, 42);
});
