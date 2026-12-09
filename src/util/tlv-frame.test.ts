import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeTlvFrame, tlvHeaderBytes, writeTlvHeader } from "./tlv-frame.ts";

test("encodeTlvFrame encodes empty and non-empty payloads in big-endian", () => {
  const empty = encodeTlvFrame(1, new Uint8Array(0));
  assert.equal(empty.length, tlvHeaderBytes);
  assert.deepEqual([...empty], [1, 0, 0, 0, 0]);

  const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  const encoded = encodeTlvFrame(3, payload);
  assert.deepEqual([...encoded], [3, 0, 0, 0, 4, 0xde, 0xad, 0xbe, 0xef]);
  assert.deepEqual(encoded.subarray(tlvHeaderBytes), payload);
});

test("writeTlvHeader respects byteOffset and large uint32 lengths", () => {
  const backing = new Uint8Array(16);
  const length = 0x01020304;
  writeTlvHeader(backing, 255, length, 4);
  assert.deepEqual([...backing.subarray(4, 9)], [255, 1, 2, 3, 4]);
});
