import { test } from "node:test";
import assert from "node:assert/strict";
import { callOf } from "./route.ts";
import { changesBases, changeStatuses, pylonRoutes, statusLetters, type ImageSource } from "./pylon.ts";
import { streamRoutes } from "./streams.ts";
import { imageSourceSchema } from "./pylon-parse.ts";

test("an image link keeps its source's field order, and the server parses it back to the same source", () => {
  const sha256 = "a".repeat(64);
  const sources: ImageSource[] = [
    { source: "transcript", offset: 10, bytes: 20, sha256, index: 0 },
    { source: "harness", entry: 3, message: 1, part: 2, sha256 },
    { source: "file", path: "shots/a b&c.png", base: "turn" },
    { source: "file", path: "shots/a.png" },
  ];
  assert.equal(callOf(pylonRoutes.image, { thread: "th-1", query: sources[0]! }).path, `/v1/threads/th-1/image?source=transcript&offset=10&bytes=20&sha256=${sha256}&index=0`);
  assert.equal(callOf(pylonRoutes.image, { thread: "th-1", query: sources[2]! }).path, "/v1/threads/th-1/image?source=file&path=shots%2Fa+b%26c.png&base=turn");
  for (const source of sources) {
    const { path } = callOf(pylonRoutes.image, { thread: "th-1", query: source });
    assert.deepEqual(imageSourceSchema.parse(pylonRoutes.image.query!.decode(new URL(path, "http://nexus").searchParams)), source, path);
  }
});

test("a checkout read's query decodes on the server to what the client gave", () => {
  const decoded = (path: string, route: { query?: { decode(p: URLSearchParams): unknown } }) => route.query!.decode(new URL(path, "http://nexus").searchParams);
  assert.equal(callOf(pylonRoutes.files, { thread: "th-1", query: { path: "" } }).path, "/v1/threads/th-1/files?path=");
  assert.deepEqual(decoded(callOf(pylonRoutes.files, { thread: "th-1", query: { path: "a b/c" } }).path, pylonRoutes.files), { path: "a b/c" });
  assert.equal(callOf(pylonRoutes.changes, { thread: "th-1", query: { base: "head" } }).path, "/v1/threads/th-1/changes?base=head");
  assert.deepEqual(decoded("/v1/threads/th-1/changes", pylonRoutes.changes), { base: undefined });
  const diff = callOf(pylonRoutes.diff, { thread: "th-1", query: { base: "start", paths: ["new.txt", "old name.txt"] } }).path;
  assert.equal(diff, "/v1/threads/th-1/diff?base=start&path=new.txt&path=old+name.txt");
  assert.deepEqual(decoded(diff, pylonRoutes.diff), { base: "start", paths: ["new.txt", "old name.txt"] });
  assert.equal(callOf(pylonRoutes.unpreview, { thread: "th-1", port: "3000" }).path, "/v1/threads/th-1/previews/3000");
});

test("the events query decodes on the server to what the client gave", () => {
  const path = callOf(streamRoutes.events, { query: { since: "latest", thread: "th-1", project: "nexus", kinds: ["a.b", "c.d"], follow: true } }).path;
  assert.equal(path, "/v1/events?since=latest&thread=th-1&project=nexus&kind=a.b&kind=c.d&follow=true");
  assert.deepEqual(streamRoutes.events.query!.decode(new URL(path, "http://nexus").searchParams), { since: "latest", thread: "th-1", project: "nexus", kinds: ["a.b", "c.d"], follow: true });
  assert.equal(callOf(streamRoutes.events, { query: {} }).path, "/v1/events");
  assert.deepEqual(streamRoutes.events.query!.decode(new URLSearchParams("follow=1")), { since: undefined, thread: undefined, project: undefined, kinds: [], follow: false });
});

test("a call takes the query the client gives, not the raw parameters the server checks", () => {
  // @ts-expect-error a base is one of the three
  assert.equal(callOf(pylonRoutes.changes, { thread: "th-1", query: { base: "bad" } }).path, "/v1/threads/th-1/changes?base=bad");
  // @ts-expect-error an image's source is one of its three kinds
  assert.equal(callOf(pylonRoutes.image, { thread: "th-1", query: { source: "garbage" } }).path, "/v1/threads/th-1/image?source=garbage");
  // @ts-expect-error follow is true or absent
  assert.equal(callOf(streamRoutes.events, { query: { follow: false } }).path, "/v1/events");
});

test("every change status has a letter, and the bases are the three the checkout reads", () => {
  assert.deepEqual(Object.keys(statusLetters), [...changeStatuses]);
  assert.deepEqual([...changesBases], ["start", "head", "turn"]);
});
