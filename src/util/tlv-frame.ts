/**
 * Standalone Type-Length-Value (TLV) framing helper: a 1-byte type, a 4-byte big-endian unsigned length,
 * followed by `length` payload bytes. Browser-safe (no `node:` imports).
 */

export const tlvHeaderBytes = 5;

/** Writes a 5-byte TLV header (uint8 type, uint32BE length) into `into` at `offset`. */
export function writeTlvHeader(into: Uint8Array, type: number, length: number, offset = 0): void {
  const view = new DataView(into.buffer, into.byteOffset + offset, tlvHeaderBytes);
  view.setUint8(0, type);
  view.setUint32(1, length, false);
}

/** Reads a 5-byte TLV header (uint8 type, uint32BE length) from `bytes` at `offset`. */
export function readTlvHeader(bytes: Uint8Array, offset = 0): { type: number; length: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, tlvHeaderBytes);
  return { type: view.getUint8(0), length: view.getUint32(1, false) };
}

/** Encodes one TLV frame as a single Uint8Array. */
export function encodeTlvFrame(type: number, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(tlvHeaderBytes + payload.length);
  writeTlvHeader(bytes, type, payload.length);
  bytes.set(payload, tlvHeaderBytes);
  return bytes;
}
