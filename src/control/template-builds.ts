/**
 * The template build lane. A building record says its template should be built on its node, and each loop pass over
 * that node moves the record one step from what the record and the node's latest observation show. It keeps no state
 * of its own, so a control plane that restarts anywhere picks up where the record stands: the envelope is saved before
 * it is sent, as tick.ts saves a pylon's, and a build sent again converges on what its node's disk already holds.
 */
import { failureMessage } from "./reconcile.ts";
import { jobOutcome, submitJob } from "./tick.ts";
import { retryable, type JobErrorCode } from "../protocol/jobs.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { githubTokenGrant } from "../protocol/secret-grants.ts";
import type { BuildingTemplate } from "./templates.ts";
import type { Registry } from "./registry.ts";

export interface BuildContext {
  probe: ProbeClient;
  /** The node's latest observation, or null while its probe is unreachable. */
  observation: NodeObservation | null;
  registry: Pick<Registry, "images">;
  /** Mints a short-lived read-only GitHub App installation token for cloning private repositories during template builds. */
  githubAppToken?: (() => Promise<string>) | undefined;
  log(message: string): void;
}

/**
 * - Not sent yet: send it. A busy or expired refusal is sent again on the next pass.
 * - Sent, and unknown to the probe once its envelope has expired: never accepted, or lost in a probe restart, so the
 *   next pass sends it again.
 * - Succeeded: ready once the observation lists the template, so a start in between never finds a ready template its
 *   node does not list and builds the key again.
 * - Failed with a code a retry cannot help: failed with its log, which every later start of its key on the node boots
 *   fresh with.
 * - Failed with a retryable code: the record goes, so the next start of its key builds again instead of an outage
 *   holding the key fresh for good. So does a build with GH_TOKEN that failed because its node holds no value, which
 *   the probe finds before any VM boots, so a start after an admin stores the value builds.
 */
export async function tickTemplateBuild(record: BuildingTemplate, ctx: BuildContext): Promise<void> {
  const { probe, observation, registry, githubAppToken, log } = ctx;
  if (observation === null) return;
  const usesAppToken = record.githubApp === true && githubAppToken !== undefined;
  const forget = () => {
    if (usesAppToken) void probe.dropPylonSecrets(record.id).catch((err: unknown) => log(`${record.id}: dropping GitHub App token on ${record.on} failed: ${(err as Error).message}`));
  };
  if (record.submitted === null) {
    if (usesAppToken) {
      try {
        const token = await githubAppToken();
        await probe.putPylonSecret(record.id, githubTokenGrant.name, token);
      } catch (err) {
        log(`${record.id}: handing GitHub App token to ${record.on} for template build failed (will retry): ${(err as Error).message}`);
        return;
      }
    }
    const sent = await submitJob(probe, { kind: "build-template", template: record.id, inputs: record.inputs }, record.on, (submitted) => registry.images.saveTemplate({ ...record, submitted }));
    if (sent === "accepted") return;
    if (sent !== "retry") {
      forget();
      return failed(record, "invalid", failureMessage(sent.invalid, ""), ctx);
    }
    registry.images.saveTemplate({ ...record, submitted: null });
    return;
  }
  const { jobId, notAfter } = record.submitted;
  const status = await jobOutcome(probe, jobId, notAfter, observation.jobs.find((j) => j.jobId === jobId));
  if (status === "wait") return;
  if (status === "expired") {
    registry.images.saveTemplate({ ...record, submitted: null });
    return;
  }
  switch (status.state) {
    case "running": return;
    case "succeeded":
      if (observation.artifacts.includes(record.id)) {
        forget();
        registry.images.saveTemplate({ id: record.id, key: record.key, state: "ready", builtOn: record.on, builtAt: Date.now(), commit: record.inputs.repo.commit, ...record.defaultHead === true ? { defaultHead: true } : {} });
      }
      return;
    case "failed":
      forget();
      return failed(record, status.code, failureMessage(status.message, status.logTail), ctx);
  }
}

function failed(record: BuildingTemplate, code: JobErrorCode, message: string, { registry, log }: BuildContext) {
  if (retryable[code] || (code === "secret-missing" && record.inputs.github !== undefined)) {
    registry.images.deleteTemplate(record.id);
    log(`${record.id}: the template build on ${record.on} failed with ${code}, so the next thread of its setup builds it again: ${message}`);
    return;
  }
  registry.images.saveTemplate({ id: record.id, key: record.key, state: "failed", on: record.on, failedAt: Date.now(), logTail: message });
  log(`${record.id}: the template build on ${record.on} failed with ${code}, so threads of its setup there boot fresh: ${message}`);
}
