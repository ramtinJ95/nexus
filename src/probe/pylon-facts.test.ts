import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createPylonStates } from "./pylon-facts.ts";
import { fakeGuest } from "../test-support/fake-guest.ts";
import type { BackendPylon, VmBackend } from "../backends/backend.ts";
import type { ImageId, PylonId } from "../foundation/ids.ts";
import type { PylonObservation, ServiceFact } from "../protocol/observations.ts";

const pylonId = "pylon-unit" as PylonId;
const image: ImageId = "img-000000000000";
const up: BackendPylon = { pylonId, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" };
const down: BackendPylon = { pylonId, vm: "stopped", checkpoint: "ckpt-unit-1", image, sessions: null };
/** The limit of a services read (pylon-facts.ts). */
const limitMs = 5_000;

test("a pylon whose services read exceeded its limit holds up no later observation until a read answers in time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // Each services read waits for the test to answer it. Every other read fails at once, which an observation reports as unread.
  const asked: PromiseWithResolvers<{ services: readonly ServiceFact[] }>[] = [];
  const guest = { ...fakeGuest(() => ({ exitCode: 1, output: "" })), services: () => { asked.push(Promise.withResolvers()); return asked.at(-1)!.promise; } };
  let changes = 0;
  const states = createPylonStates({ backend: { guest: () => guest } as unknown as VmBackend, log: () => {}, redacted: (text) => text, changed: () => { changes++; } });
  /** The observation's services, or "waits" when it has not settled once everything but a timer has run. */
  const services = async (observing: Promise<PylonObservation>) => {
    const observed = await Promise.race([observing, nextTurn().then(() => nextTurn()).then(() => "waits" as const)]);
    return observed === "waits" ? observed : observed.phase === "running" ? observed.services : assert.fail("the pylon runs");
  };

  const first = states.observation(up);
  assert.equal(await services(first), "waits", "the first read is waited for");
  t.mock.timers.tick(limitMs);
  assert.equal(await services(first), null, "and gives up at its limit");
  assert.equal(await services(states.observation(up)), null, "nothing waits behind a read still outstanding");
  assert.equal(asked.length, 1);

  // The guest call ends, as at its own longer limit, and the next observation asks again without waiting for the answer.
  asked[0]!.reject(new Error("no answer"));
  await nextTurn();
  assert.equal(await services(states.observation(up)), null, "an observation after a late read does not wait for the next one");
  assert.equal(asked.length, 2, "which it started");

  // An answer past the limit leaves the pylon late, and asks for no snapshot.
  t.mock.timers.tick(limitMs + 1);
  asked[1]!.resolve({ services: [] });
  await nextTurn();
  assert.equal(changes, 0);
  assert.equal(await services(states.observation(up)), null);
  assert.equal(asked.length, 3);

  // An answer within the limit asks for a snapshot, whose read is waited for again.
  asked[2]!.resolve({ services: [] });
  await nextTurn();
  assert.equal(changes, 1, "the probe is told once the pylon answers in time");
  const answered = states.observation(up);
  assert.equal(await services(answered), "waits");
  asked[3]!.resolve({ services: [] });
  assert.deepEqual(await services(answered), []);
  assert.equal(changes, 1);

  // A pause ends the run the late reads were of.
  const late = states.observation(up);
  await nextTurn();
  t.mock.timers.tick(limitMs);
  assert.equal(await services(late), null);
  asked[4]!.reject(new Error("no answer"));
  await nextTurn();
  await states.observation(down);
  assert.equal(await services(states.observation(up)), "waits", "the next boot's first read is waited for");
  assert.equal(changes, 1);
});
