import net from 'node:net';
import { EventEmitter } from 'node:events';
import { encodePacket, parsePacket } from './ptpip.js';

/**
 * Owns one TCP socket to the camera and speaks raw PTP-IP framing over it.
 * Unlike a browser, Node has real socket access — this is a straight port of
 * the logic from the Swift version's NWConnection wrapper, minus the
 * platform-specific bits.
 */
export class PTPIPConnection extends EventEmitter {
  constructor(host, port) {
    super();
    this.host = host;
    this.port = port;
    this.socket = null;
    this.receiveBuffer = Buffer.alloc(0);
  }

  open(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;

      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('Connection timed out'));
      }, timeoutMs);

      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });

      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      socket.on('data', (chunk) => {
        this.receiveBuffer = Buffer.concat([this.receiveBuffer, chunk]);
        this._drain();
      });

      socket.on('close', () => this.emit('close'));
    });
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }

  send(type, payload) {
    return new Promise((resolve, reject) => {
      if (!this.socket) return reject(new Error('Not connected'));
      this.socket.write(encodePacket(type, payload), (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /** Resolves with the payload of the next packet matching `type`. */
  waitForPacket(type, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const handler = (pkt) => {
        if (pkt.type !== type) return;
        cleanup();
        resolve(pkt.payload);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for packet type ${type}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('packet', handler);
      };
      this.on('packet', handler);
    });
  }

  _drain() {
    while (true) {
      const result = parsePacket(this.receiveBuffer);
      if (result.status === 'needsMoreData') return;

      this.receiveBuffer = this.receiveBuffer.subarray(result.consumed);

      if (result.status === 'packet') {
        this.emit('packet', { type: result.type, payload: result.payload });
      }
      // 'skip' just drops the bytes and loops again
    }
  }
}
