import assert from 'node:assert';
import { PTPIPPacketType, encodePacket, parsePacket, guidBytes, utf16LEString, uint32LE } from './server/ptpip.js';
import { buildOperationRequest, parseOperationResponse, PTPOperationCode, PTPResponseCode } from './server/ptpOperation.js';
import { IntervalometerEngine } from './server/intervalometerEngine.js';
import { MockCameraClient } from './server/mockCameraClient.js';

// --- 1. Packet round-trip ---
{
  const payload = Buffer.concat([guidBytes('12345678-1234-1234-1234-123456789abc'), utf16LEString('BulbRemote'), uint32LE(0x00010000)]);
  const encoded = encodePacket(PTPIPPacketType.INIT_COMMAND_REQUEST, payload);
  const result = parsePacket(encoded);
  assert.strictEqual(result.status, 'packet');
  assert.strictEqual(result.type, PTPIPPacketType.INIT_COMMAND_REQUEST);
  assert.deepStrictEqual(result.payload, payload);
  assert.strictEqual(result.consumed, encoded.length);
  console.log('✅ packet round-trip OK');
}

// --- 2. Partial buffer -> needsMoreData ---
{
  const encoded = encodePacket(PTPIPPacketType.PING, Buffer.from('hello'));
  const partial = encoded.subarray(0, encoded.length - 2);
  const result = parsePacket(partial);
  assert.strictEqual(result.status, 'needsMoreData');
  console.log('✅ partial-buffer handling OK');
}

// --- 3. Unknown packet type -> skip, not stall ---
{
  const fakePayload = Buffer.from('xx');
  const header = Buffer.alloc(8);
  header.writeUInt32LE(8 + fakePayload.length, 0);
  header.writeUInt32LE(999, 4); // not a real PTPIPPacketType
  const encoded = Buffer.concat([header, fakePayload]);
  const result = parsePacket(encoded);
  assert.strictEqual(result.status, 'skip');
  assert.strictEqual(result.consumed, encoded.length);
  console.log('✅ unknown-type skip (not stall) OK');
}

// --- 4. Operation request/response round-trip ---
{
  const req = buildOperationRequest(PTPOperationCode.OPEN_SESSION, 42, [1]);
  assert.strictEqual(req.length, 4 + 2 + 4 + 4); // dataphase + opcode + txnid + 1 param

  const respPayload = Buffer.concat([
    (() => { const b = Buffer.alloc(2); b.writeUInt16LE(PTPResponseCode.OK, 0); return b; })(),
    uint32LE(42),
  ]);
  const parsed = parseOperationResponse(respPayload);
  assert.strictEqual(parsed.responseCode, PTPResponseCode.OK);
  assert.strictEqual(parsed.transactionID, 42);
  console.log('✅ operation request/response round-trip OK');
}

// --- 5. IntervalometerEngine against MockCameraClient: real timing behavior ---
{
  const camera = new MockCameraClient({ latencyMs: 10 });
  await camera.connect();
  const engine = new IntervalometerEngine(camera);

  const updates = [];
  engine.on('update', (s) => updates.push({ ...s }));

  engine.start({
    minutes: 0, seconds: 1, // 1 second interval
    bulbModeEnabled: false, bulbDelaySeconds: 10,
    stopAfterEnabled: true, stopAfterCount: 3,
    soundAlarmOnDisconnect: false,
  });

  await new Promise((resolve) => {
    engine.on('update', (s) => {
      if (s.runState === 'stopped') resolve();
    });
  });

  const final = updates[updates.length - 1];
  assert.strictEqual(final.runState, 'stopped');
  assert.strictEqual(final.stopReason, 'reachedShotLimit');
  assert.strictEqual(final.shotsTaken, 3);
  console.log(`✅ engine ran to completion: ${final.shotsTaken} shots, stopped for "${final.stopReason}"`);
}

// --- 6. Validation error path ---
{
  const camera = new MockCameraClient({ latencyMs: 5 });
  await camera.connect();
  const engine = new IntervalometerEngine(camera);
  let sawError = false;
  engine.on('update', (s) => {
    if (s.runState === 'stopped' && s.stopReason?.startsWith('error:')) sawError = true;
  });
  engine.start({ minutes: 0, seconds: 0, bulbModeEnabled: false, bulbDelaySeconds: 10, stopAfterEnabled: false, stopAfterCount: 0, soundAlarmOnDisconnect: false });
  assert.strictEqual(sawError, true);
  console.log('✅ validation rejects 0-second interval OK');
}

console.log('\nAll logic tests passed.');
process.exit(0);
