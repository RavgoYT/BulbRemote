import crypto from 'node:crypto';
import { PTPIPConnection } from './ptpipConnection.js';
import { PTPIPPacketType, guidBytes, utf16LEString, uint32LE } from './ptpip.js';
import { PTPOperationCode, PTPResponseCode, buildOperationRequest, parseOperationResponse } from './ptpOperation.js';
import { SonyOpCode, SonyDevicePropCode } from './sonyOpcodes.js';

/**
 * STATUS:
 *   ✅ Socket setup, PTP-IP Init handshake, standard OpenSession/CloseSession
 *      — follows the public spec, should work as-is.
 *   🚧 openBulb / closeBulb / triggerShutter — need the real Sony opcodes.
 *      Right now they send *something* structurally valid but the actual
 *      command semantics are unconfirmed. See sonyOpcodes.js.
 */
export class SonyCameraClient {
  constructor() {
    this.commandChannel = null;
    this.eventChannel = null;
    this.sessionID = 1;
    this.transactionID = 0;
    this.clientGUID = crypto.randomUUID();
    this.friendlyName = 'BulbRemote';
    this.displayName = 'Sony camera (Wi-Fi)';
  }

  _nextTransactionID() {
    this.transactionID += 1;
    return this.transactionID;
  }

  async connect({ host, commandPort = 15740, eventPort = 15740 }) {
    const command = new PTPIPConnection(host, commandPort);
    await command.open();
    this.commandChannel = command;

    // --- Init Command Request/Ack (spec-standard) ---
    const initPayload = Buffer.concat([
      guidBytes(this.clientGUID),
      utf16LEString(this.friendlyName),
      uint32LE(0x00010000), // protocol version 1.0
    ]);
    await command.send(PTPIPPacketType.INIT_COMMAND_REQUEST, initPayload);
    const ack = await command.waitForPacket(PTPIPPacketType.INIT_COMMAND_ACK);
    if (ack.length < 4) throw new Error('Init Command Ack too short');
    const connectionNumber = ack.readUInt32LE(0);

    // --- Second socket for the event channel, per spec ---
    const event = new PTPIPConnection(host, eventPort);
    await event.open();
    this.eventChannel = event;
    await event.send(PTPIPPacketType.INIT_EVENT_REQUEST, uint32LE(connectionNumber));
    await event.waitForPacket(PTPIPPacketType.INIT_EVENT_ACK);

    // --- Standard PTP OpenSession ---
    const openReq = buildOperationRequest(PTPOperationCode.OPEN_SESSION, this._nextTransactionID(), [this.sessionID]);
    await command.send(PTPIPPacketType.OPERATION_REQUEST, openReq);
    const responsePayload = await command.waitForPacket(PTPIPPacketType.OPERATION_RESPONSE);
    const parsed = parseOperationResponse(responsePayload);
    if (parsed.responseCode !== PTPResponseCode.OK) {
      throw new Error(`OpenSession failed: 0x${parsed.responseCode.toString(16)}`);
    }

    // 🚧 TODO: send SonyOpCode.SDIO_CONNECT here to enter the vendor session
    // before attempting bulb/shutter control. Params unconfirmed.
  }

  async disconnect() {
    if (this.commandChannel) {
      try {
        const closeReq = buildOperationRequest(PTPOperationCode.CLOSE_SESSION, this._nextTransactionID(), []);
        await this.commandChannel.send(PTPIPPacketType.OPERATION_REQUEST, closeReq);
      } catch {
        // best-effort
      }
    }
    this.commandChannel?.close();
    this.eventChannel?.close();
    this.commandChannel = null;
    this.eventChannel = null;
  }

  // 🚧 Placeholder — see sonyOpcodes.js for why these params are guesses.
  async openBulb() {
    if (!this.commandChannel) throw new Error('Not connected');
    const req = buildOperationRequest(SonyOpCode.SDIO_CONTROL_DEVICE, this._nextTransactionID(), [
      SonyDevicePropCode.SHUTTER_BUTTON,
      0x02, // hypothetical "full press"
    ]);
    await this.commandChannel.send(PTPIPPacketType.OPERATION_REQUEST, req);
    await this.commandChannel.waitForPacket(PTPIPPacketType.OPERATION_RESPONSE);
  }

  async closeBulb() {
    if (!this.commandChannel) throw new Error('Not connected');
    const req = buildOperationRequest(SonyOpCode.SDIO_CONTROL_DEVICE, this._nextTransactionID(), [
      SonyDevicePropCode.SHUTTER_BUTTON,
      0x00, // hypothetical "release"
    ]);
    await this.commandChannel.send(PTPIPPacketType.OPERATION_REQUEST, req);
    await this.commandChannel.waitForPacket(PTPIPPacketType.OPERATION_RESPONSE);
  }

  async triggerShutter() {
    await this.openBulb();
    await new Promise((r) => setTimeout(r, 50));
    await this.closeBulb();
  }

  isReachable() {
    // 🚧 Only checks that connect() succeeded once — doesn't detect a socket
    // that silently dropped. Wire a lightweight GetDeviceInfo round-trip here
    // for a real check.
    return this.commandChannel !== null;
  }
}
