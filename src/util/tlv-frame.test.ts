import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeTlvFrame, readTlvHeader, tlvHeaderBytes, writeTlvHeader } from "./tlv-frame.ts";

test("encodeTlvFrame and readTlvHeader round-trip empty and non-empty payloads in big-endian", () => {
  const empty = encodeTlvFrame(1, new Uint8Array(0));
  assert.equal(empty.length, tlvHeaderBytes);
  assert.deepEqual([...empty], [1, 0, 0, 0, 0]);
  assert.deepEqual(readTlvHeader(empty), { type: 1, length: 0 });

  const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  const encoded = encodeTlvFrame(3, payload);
  assert.deepEqual([...encoded], [3, 0, 0, 0, 4, 0xde, 0xad, 0xbe, 0xef]);
  assert.deepEqual(readTlvHeader(encoded), { type: 3, length: 4 });
  assert.deepEqual(encoded.subarray(tlvHeaderBytes), payload);
});

test("writeTlvHeader and readTlvHeader respect byteOffset and large uint32 lengths", () => {
  const backing = new Uint8Array(16);
  const length = 0x01020304;
  writeTlvHeader(backing, 255, length, 4);
  assert.deepEqual([...backing.subarray(4, 9)], [255, 1, 2, 3, 4]);
  assert.deepEqual(readTlvHeader(backing.subarray(4)), { type: 255, length });
  assert.deepEqual(readTlvHeader(backing, 4), { type: 255, length });
});
