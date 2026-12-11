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

test("writeTlvHeader refuses a header that does not fit its view, and a type or length out of range, before it writes a byte", () => {
  const backing = new Uint8Array(16);
  const view = backing.subarray(4, 8);
  for (const offset of [0, -1, -4, 1.5, Number.NaN]) {
    assert.throws(() => writeTlvHeader(view, 1, 0, offset), RangeError, `offset ${offset}`);
  }
  for (const type of [-1, 256, 1.5]) assert.throws(() => writeTlvHeader(backing, type, 0), RangeError, `type ${type}`);
  for (const length of [-1, 2 ** 32, 0.5]) assert.throws(() => writeTlvHeader(backing, 1, length), RangeError, `length ${length}`);
  assert.deepEqual([...backing], new Array(16).fill(0), "nothing was written");
  writeTlvHeader(backing.subarray(4, 9), 7, 0xffffffff);
  assert.deepEqual([...backing], [0, 0, 0, 0, 7, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0], "a view that fits is written in place");
});
