import { uint16LE, uint32LE } from './ptpip.js';

// Standard PTP (ISO 15740) operation codes — vendor-neutral.
export const PTPOperationCode = {
  GET_DEVICE_INFO: 0x1001,
  OPEN_SESSION: 0x1002,
  CLOSE_SESSION: 0x1003,
  GET_STORAGE_IDS: 0x1004,
  GET_DEVICE_PROP_DESC: 0x1014,
  GET_DEVICE_PROP_VALUE: 0x1015,
  SET_DEVICE_PROP_VALUE: 0x1016,
};

export const PTPResponseCode = {
  OK: 0x2001,
  GENERAL_ERROR: 0x2002,
  SESSION_NOT_OPEN: 0x2003,
  INVALID_TRANSACTION_ID: 0x2004,
  OPERATION_NOT_SUPPORTED: 0x2005,
  PARAMETER_NOT_SUPPORTED: 0x2006,
  DEVICE_BUSY: 0x2019,
};

/**
 * Builds an Operation Request payload:
 *   [UInt32 dataPhaseInfo][UInt16 opCode][UInt32 transactionID][UInt32 param]*(0-5)
 */
export function buildOperationRequest(opCode, transactionID, params = [], dataPhase = 0) {
  const parts = [uint32LE(dataPhase), uint16LE(opCode), uint32LE(transactionID)];
  for (const p of params) parts.push(uint32LE(p));
  return Buffer.concat(parts);
}

/**
 * Parses an Operation Response payload:
 *   [UInt16 responseCode][UInt32 transactionID][UInt32 param]*(0-5)
 */
export function parseOperationResponse(payload) {
  if (payload.length < 6) {
    throw new Error(`Operation response too short (${payload.length} bytes)`);
  }
  const responseCode = payload.readUInt16LE(0);
  const transactionID = payload.readUInt32LE(2);
  const params = [];
  for (let offset = 6; offset + 4 <= payload.length; offset += 4) {
    params.push(payload.readUInt32LE(offset));
  }
  return { responseCode, transactionID, params };
}
