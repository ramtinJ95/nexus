/** Parallel artifact deletion in cleanup drop requests. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { artifactCleanup, dropsAtOnce } from "./artifacts-route.ts";
import type { VmBackend } from "../backends/backend.ts";
import type { PortableArtifactId, TemplateId } from "../ids.ts";

test("a request deletes its distinct artifacts at most dropsAtOnce at a time, and answers each in the shape a one-at-a-time delete did", async () => {
  const ids = Array.from({ length: 2 * dropsAtOnce }, (_, i): TemplateId => `tpl-0000000002${i.toString(16).padStart(2, "0")}`);
  const held = new Set<PortableArtifactId>(ids.slice(1));
  let running = 0, most = 0, hasCalls = 0, listCalls = 0;
  const artifacts: VmBackend["artifacts"] = {
    list: async () => { listCalls++; return [...held]; },
    has: async (id) => { hasCalls++; return held.has(id); },
    manifest: async () => null, export: () => assert.fail("no export"), import: () => assert.fail("no import"),
    bytes: async (id) => held.has(id) ? 10 : null,
    async drop(id) {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running--;
      if (id === ids[2]) throw new Error(`${id} is still needed by pylon pylon-th-1`);
      held.delete(id);
    },
  };
  const outcomes = await artifactCleanup(artifacts, () => undefined).drop([...ids, ids[1]!]);
  assert.equal(most, dropsAtOnce);
  assert.deepEqual(Object.keys(outcomes), ids, "one answer for each distinct ID, in the order asked");
  assert.deepEqual(outcomes[ids[0]!], { state: "gone" });
  assert.deepEqual(outcomes[ids[2]!], { state: "skipped", reason: `${ids[2]} is still needed by pylon pylon-th-1` });
  for (const id of ids.slice(1)) if (id !== ids[2]) assert.deepEqual(outcomes[id], { state: "deleted", bytes: 10 });
  assert.deepEqual([listCalls, hasCalls], [0, ids.length], "each item asks only whether the node holds its own ID");
});

test("a request deletes every template before any image, whatever order it names them in, so an image its templates held still goes", async () => {
  const image = "img-000000000301" as PortableArtifactId, template = "tpl-000000000301" as PortableArtifactId;
  const held = new Set<PortableArtifactId>([image, template]);
  const artifacts: VmBackend["artifacts"] = {
    list: async () => [...held], has: async (id) => held.has(id),
    manifest: async () => null, export: () => assert.fail("no export"), import: () => assert.fail("no import"),
    bytes: async (id) => held.has(id) ? 10 : null,
    async drop(id) {
      // As the pylon-vm backend does: an image is refused while a template over it is held.
      if (id === image && held.has(template)) throw new Error(`${image} is still needed by template ${template}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      held.delete(id);
    },
  };
  assert.deepEqual(await artifactCleanup(artifacts, () => undefined).drop([image, template]), { [image]: { state: "deleted", bytes: 10 }, [template]: { state: "deleted", bytes: 10 } });
});
