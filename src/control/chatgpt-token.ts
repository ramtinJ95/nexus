/**
 * Hands a held login's token to every probe under its grant: the access token of the harness's own Sign in with
 * ChatGPT, or of the install's Sign in with Google for Antigravity, which a pylon granted it reaches the grant's hosts
 * with through its placeholder, so it never enters a pylon. Every poll puts the current token to every probe. That is
 * idempotent, so a pylon that booted while the token was refreshed has the current one by the next poll. A probe that
 * has none, as one that just started, sets a poll off.
 */
import type { SecretGrant } from "../protocol/secret-grants.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { singleFlight } from "../util/single-flight.ts";

export function tokenHandoff(options: { grant: SecretGrant; probes(): readonly Pick<ProbeClient, "node" | "putSecret">[]; token(): Promise<string | undefined>; log?: (message: string) => void }) {
  const { grant: { name }, probes, token, log = (message: string) => console.error(message) } = options;
  async function tick() {
    let value: string | undefined;
    try {
      value = await token();
    } catch (err) {
      log(`the token of ${name} could not be read: ${(err as Error).message}`);
      return;
    }
    if (value === undefined) return;
    await Promise.all(probes().map(async (probe) => {
      try {
        await probe.putSecret(name, value);
      } catch (err) {
        log(`handing ${name} to ${probe.node} failed: ${(err as Error).message}`);
      }
    }));
  }
  const ticks = singleFlight(tick);
  return {
    close: ticks.settled,
    poll: ticks.join,
    /** The login changed, as at a sign-in or logout, so a poll in flight may hand what it was: one more runs after it. */
    changed: () => ticks.rerun(),
    /** A probe without the token showed up, which a poll in flight may have failed to reach before it restarted. */
    observed(o: Pick<NodeObservation, "grants" | "heldSecrets">) {
      if (!o.heldSecrets.includes(name) || o.grants.secrets.includes(name)) return;
      void ticks.rerun();
    },
  };
}
