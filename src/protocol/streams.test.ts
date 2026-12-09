import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Duplex, PassThrough, Readable } from "node:stream";
import { encodeTlvFrame, tlvHeaderBytes, writeTlvHeader } from "../util/tlv-frame.ts";
import { clientByteStream, frames, serveByteStream, StreamProtocolError, type ByteStream, type StreamEnd } from "./streams.ts";

const frame = (type: number, payload: Uint8Array) => Buffer.from(encodeTlvFrame(type, payload));

const exitFrame = (code: number) => {
  const payload = Buffer.alloc(4);
  payload.writeInt32BE(code);
  return frame(3, payload);
};

/** The client's side of `wire`, which arrives after `head` in chunks of `size` bytes. */
async function decoded(wire: Buffer, size: number, head = Buffer.alloc(0)): Promise<{ output: Buffer; end: StreamEnd }> {
  const socket = new PassThrough();
  const stream = clientByteStream(socket, head);
  for (let at = 0; at < wire.length; at += size) socket.write(wire.subarray(at, at + size));
  socket.end();
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return { output: Buffer.concat(chunks), end: await stream.done };
}

test("a frame larger than any chunk is decoded whole, whatever the chunks' sizes, and the head counts as the first bytes", async () => {
  const payload = Buffer.alloc(8 << 20);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
  const wire = Buffer.concat([frame(0, Buffer.from("first")), frame(0, payload), frame(0, Buffer.alloc(0)), frame(0, Buffer.from("last")), exitFrame(7)]);
  const want = Buffer.concat([Buffer.from("first"), payload, Buffer.from("last")]);
  for (const size of [1 << 14, 65_537]) {
    const { output, end } = await decoded(wire, size);
    assert.deepEqual(end, { kind: "exited", code: 7 }, `chunks of ${size}`);
    assert.ok(output.equals(want), `chunks of ${size} decode the same bytes`);
  }
  const small = Buffer.concat([frame(0, payload.subarray(0, 20_000)), exitFrame(0)]);
  for (const size of [1, 3]) assert.ok((await decoded(small, size)).output.equals(payload.subarray(0, 20_000)), `chunks of ${size} byte(s), headers split too`);
  const { output, end } = await decoded(wire.subarray(2), 1 << 14, wire.subarray(0, 2));
  assert.deepEqual(end, { kind: "exited", code: 7 });
  assert.ok(output.equals(want), "a head that splits the first header");
});

test("a stream that ends inside a frame, announces one over the limit, or sends an unknown type is lost with a protocolError distinct from a clean disconnect", async () => {
  const cut = Buffer.concat([frame(0, Buffer.from("whole")), frame(0, Buffer.alloc(100_000)).subarray(0, 50_000)]);
  assert.deepEqual((await decoded(cut, 4096)).end, { kind: "lost", protocolError: "the stream ended inside a frame" });
  assert.deepEqual((await decoded(Buffer.concat([frame(0, Buffer.from("x")), Buffer.from([0, 0])]), 1)).end, { kind: "lost", protocolError: "the stream ended inside a frame" }, "a header cut short");
  const huge = Buffer.from([0, 0x01, 0x00, 0x00, 0x01]);
  assert.deepEqual((await decoded(huge, 2)).end, { kind: "lost", protocolError: `stream frame of ${16 * 1024 * 1024 + 1} bytes is over ${16 * 1024 * 1024}` }, "16 MiB and one byte is refused from its header alone");

  const clientErrors: StreamProtocolError[] = [];
  const badTypeSocket = new PassThrough();
  const badStream = clientByteStream(badTypeSocket, Buffer.alloc(0), { onProtocolError: (err) => clientErrors.push(err) });
  badTypeSocket.end(frame(99, Buffer.alloc(0)));
  for await (const _ of badStream) { /* drain */ }
  assert.deepEqual(await badStream.done, { kind: "lost", protocolError: "unexpected stream frame type 99" });
  assert.equal(clientErrors.length, 1);
  assert.ok(clientErrors[0] instanceof StreamProtocolError);

  // A protocol violation arriving AFTER an exit frame still surfaces as a protocol error, never a clean exit.
  const afterExitErrors: StreamProtocolError[] = [];
  const afterExitBadType = new PassThrough();
  const afterExitStream = clientByteStream(afterExitBadType, Buffer.alloc(0), { onProtocolError: (err) => afterExitErrors.push(err) });
  afterExitBadType.end(Buffer.concat([exitFrame(0), frame(255, Buffer.alloc(0))]));
  for await (const _ of afterExitStream) { /* drain */ }
  assert.deepEqual(await afterExitStream.done, { kind: "lost", protocolError: "unexpected stream frame type 255" });
  assert.equal(afterExitErrors.length, 1);

  const afterExitTruncated = Buffer.concat([exitFrame(0), Buffer.from([0, 0])]);
  assert.deepEqual((await decoded(afterExitTruncated, 4)).end, { kind: "lost", protocolError: "the stream ended inside a frame" });

  // Server side: protocol error triggers onProtocolError while still closing stream input; a clean disconnect does not.
  const runServer = async (sendWire: (socket: Duplex) => void) => {
    let closed = false;
    const protocolErrors: StreamProtocolError[] = [];
    const output = new PassThrough();
    const guest: ByteStream = {
      [Symbol.asyncIterator]: () => output[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>,
      write: async () => undefined,
      close: async () => { closed = true; output.end(); },
      abort: () => undefined,
      done: new Promise((resolve) => output.on("end", () => resolve({ kind: "exited", code: 0 }))),
    };
    const socket = new Duplex({ read() {}, write(_chunk, _enc, cb) { cb(); } });
    const served = serveByteStream(socket, Buffer.alloc(0), guest, { onProtocolError: (err) => protocolErrors.push(err) });
    sendWire(socket);
    await served;
    return { closed, protocolErrors };
  };
  const proto = await runServer((s) => { s.push(frame(99, Buffer.alloc(0))); s.push(null); });
  assert.equal(proto.closed, true);
  assert.equal(proto.protocolErrors.length, 1);
  assert.match(proto.protocolErrors[0]!.message, /unexpected stream frame type 99/);

  const disconnect = await runServer((s) => { s.destroy(new Error("ECONNRESET")); });
  assert.equal(disconnect.closed, true);
  assert.deepEqual(disconnect.protocolErrors, []);
});

test("the probe's side sends output and the exit code in frames, and reads stdin and its end", async () => {
  const written: Buffer[] = [];
  const output = new PassThrough();
  const stream: ByteStream = {
    [Symbol.asyncIterator]: () => output[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>,
    write: async (chunk) => { written.push(Buffer.from(chunk)); },
    close: async () => { output.end(); },
    abort: () => {},
    done: new Promise((resolve) => output.on("end", () => resolve({ kind: "exited", code: 3 }))),
  };
  const sent: Buffer[] = [];
  const socket = new Duplex({ read() {}, write(chunk: Buffer, _encoding, written) { sent.push(chunk); written(); } });
  output.write(Buffer.from("out"));
  const served = serveByteStream(socket, Buffer.alloc(0), stream);
  socket.push(Buffer.concat([frame(0, Buffer.from("in")), frame(1, Buffer.alloc(0))]));
  // The control plane hangs up once it has the exit frame, which the probe ends its side after.
  await once(socket, "finish");
  socket.push(null);
  await served;
  assert.deepEqual(written.map(String), ["in"]);
  const { output: back, end } = await decoded(Buffer.concat(sent), 7);
  assert.equal(back.toString(), "out");
  assert.deepEqual(end, { kind: "exited", code: 3 });
});

test("a write or close on a socket already destroyed rejects, and the socket emits no error", async () => {
  const socket = new PassThrough();
  const errors: Error[] = [];
  socket.on("error", (err) => errors.push(err));
  const stream = clientByteStream(socket, Buffer.alloc(0));
  socket.destroy();
  await assert.rejects(stream.write(Buffer.from("keys")), { code: "ERR_STREAM_DESTROYED" });
  await assert.rejects(stream.close(), { code: "ERR_STREAM_DESTROYED" });
  assert.deepEqual(await stream.done, { kind: "lost" });
  assert.deepEqual(errors, []);
});

test("encodeTlvFrame and writeTlvHeader round-trip through the production frame decoder", async () => {
  const empty = encodeTlvFrame(1, new Uint8Array(0));
  const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  const nonEmpty = encodeTlvFrame(3, payload);
  const backing = new Uint8Array(16);
  const offsetPayload = new Uint8Array([0xca, 0xfe]);
  writeTlvHeader(backing, 7, offsetPayload.length, 4);
  backing.set(offsetPayload, 4 + tlvHeaderBytes);
  const atOffset = backing.subarray(4, 4 + tlvHeaderBytes + offsetPayload.length);

  const wire = Buffer.concat([empty, nonEmpty, atOffset]);
  const decodedFrames: { type: number; payload: number[] }[] = [];
  for await (const f of frames(Readable.from([wire]))) decodedFrames.push({ type: f.type, payload: [...f.payload] });
  assert.deepEqual(decodedFrames, [
    { type: 1, payload: [] },
    { type: 3, payload: [0xde, 0xad, 0xbe, 0xef] },
    { type: 7, payload: [0xca, 0xfe] },
  ]);

  // A large big-endian uint32 written at a byteOffset is decoded with the same length by the production decoder.
  const large = new Uint8Array(16);
  writeTlvHeader(large, 255, 0x01020304, 4);
  await assert.rejects(
    async () => { for await (const _ of frames(Readable.from([Buffer.from(large.subarray(4, 4 + tlvHeaderBytes))]))) { /* drain */ } },
    /stream frame of 16909060 bytes is over/,
  );
});
