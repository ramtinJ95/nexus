/**
 * Standalone Type-Length-Value (TLV) framing helper: a 1-byte type, a 4-byte big-endian unsigned length,
 * followed by `length` payload bytes. Browser-safe (no `node:` imports).
 */

export const tlvHeaderBytes = 5;

/** Writes the header at `offset` within `into`'s own view. Throws RangeError when it does not fit, `type` is not a byte, or `length` is not a uint32. */
export function writeTlvHeader(into: Uint8Array, type: number, length: number, offset = 0): void {
  if (!Number.isInteger(offset) || offset < 0 || offset + tlvHeaderBytes > into.byteLength) throw new RangeError(`a TLV header at ${offset} does not fit in ${into.byteLength} bytes`);
  if (!Number.isInteger(type) || type < 0 || type > 0xff) throw new RangeError(`TLV type ${type} is not a byte`);
  if (!Number.isInteger(length) || length < 0 || length > 0xffffffff) throw new RangeError(`TLV length ${length} is not a 32-bit unsigned integer`);
  const view = new DataView(into.buffer, into.byteOffset + offset, tlvHeaderBytes);
  view.setUint8(0, type);
  view.setUint32(1, length, false);
}

export function encodeTlvFrame(type: number, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(tlvHeaderBytes + payload.length);
  writeTlvHeader(bytes, type, payload.length);
  bytes.set(payload, tlvHeaderBytes);
  return bytes;
}
