/**
 * Project templates for the pylon VM backend. A build is the fork's `prepare` under the template's ID in
 * <stateRoot>/templates (boot the image, run setup, checkpoint the disk, stop), then a publish of that disk into the
 * artifact store as a hard link to the build's disk, then a destroy of the fork's name for it. Each step starts from
 * what is on disk, so a build that stopped anywhere converges on its next run. A template is a qcow2 overlay on its
 * image's rootfs, and a pylon booted from it gets its own name for the disk, so nothing on the node depends on a
 * published template.
 */
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { refuseShortDisk } from "../../disk-space.ts";
import { JobFailure } from "../../protocol/jobs.ts";
import type { ArtifactDirectory } from "../../image/artifacts.ts";
import type { TemplateManifest } from "../../protocol/images.ts";
import type { ImageId, TemplateId } from "../../foundation/ids.ts";
import { imageLabel, settled, type BootSpec, type Inspection, type SandboxConfig } from "../../pylon-vm/contracts.ts";
import { ControllerUnavailable } from "../../pylon-vm/client.ts";
import { linkOrCopy } from "../../pylon-vm/disk-file.ts";
import { directory, instanceFiles } from "../../pylon-vm/instance-layout.ts";
import { controllerLogTail, type Sandbox } from "./pylon-guest.ts";

const diskFile = "disk.qcow2";

interface TemplatePrepare {
  /** The fork's config for the build: the image, the disk size, and setup as the clone, preSetup and `.nexus/setup`. */
  config: SandboxConfig;
  boot: BootSpec;
  manifest: Omit<TemplateManifest, "builtAt" | "sha256">;
}

/** A failed setup, the 20-minute limit included, is setup-failed with the controller log's tail, and publishes nothing. */
export async function buildTemplate(stateRoot: string, sandbox: Sandbox, store: ArtifactDirectory, prepare: TemplatePrepare, signal: AbortSignal): Promise<void> {
  const name = prepare.manifest.id;
  const dir = directory(stateRoot, "templates", name);
  const destroy = async () => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        return await sandbox({ action: "destroy", kind: "templates", name, confirm: name }, signal);
      } catch (err) {
        if (signal.aborted || Date.now() >= deadline || !(err instanceof ControllerUnavailable)) throw err;
        await delay(100, undefined, { signal });
      }
    }
  };
  let failure: unknown = null;
  for (let attempts = 0; ; attempts++) {
    if (await store.manifest(name) !== null) {
      // Also sweeps the prepared copy that a build which died after publishing left behind.
      await destroy();
      return;
    }
    const found = await settled(async () => (await builds(sandbox)).find((b) => b.name === name) ?? null, ["starting", "unavailable"], signal);
    if (found?.status.state === "prepared") {
      // A hard link: the prepared disk is never written again, and the destroy below only unlinks its name in the build.
      await store.publish(name, async (into) => { await linkOrCopy(instanceFiles(dir).disk, join(into, diskFile)); return { ...prepare.manifest, builtAt: new Date().toISOString() }; }, signal);
      continue;
    }
    if (found !== null) {
      const log = await controllerLogTail(dir);
      await destroy();
      const { state, startupError, startupFailures } = found.status;
      if (state === "failed" && startupFailures?.some((f) => f.kind === "setup")) throw new JobFailure("setup-failed", `the setup of template ${name} failed: ${startupError}`, log);
      // What an earlier, interrupted build left is started over. This build's own attempt is not.
      if (attempts > 0) throw new JobFailure("backend", `template ${name} did not prepare, and its build is ${state}`, log);
    } else if (attempts > 0) {
      throw failure ?? new Error(`template ${name} did not prepare, and its build left nothing`);
    }
    signal.throwIfAborted();
    // Only here, so a replay that publishes or sweeps what an earlier build left is never refused.
    await refuseShortDisk(stateRoot, prepare.config.diskGiB);
    try {
      await sandbox({ action: "prepare", name, config: prepare.config, boot: prepare.boot, labels: { [imageLabel]: prepare.manifest.key.image } }, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      failure = err; // the build's state on disk says what happened, on the next pass
    }
  }
}

/** The disk a pylon booted from `template` copies in. The template must be over the pylon's image. */
export async function templateDisk(store: ArtifactDirectory, template: TemplateId, image: ImageId): Promise<string> {
  const manifest = await store.manifest(template);
  if (manifest === null) throw new JobFailure("artifact-missing", `template ${template} is not on this node`);
  if (manifest.key.image !== image) throw new JobFailure("invalid", `template ${template} is a disk over ${manifest.key.image}, and the pylon boots ${image}`);
  return join(store.path(template), diskFile);
}

/** Template builds that are booted from `image` and not yet published or destroyed. */
export async function buildsFrom(sandbox: Sandbox, image: ImageId): Promise<string[]> {
  return (await builds(sandbox)).filter((b) => b.labels[imageLabel] === image).map((b) => `template build ${b.name}`);
}

const builds = (sandbox: Sandbox): Promise<Inspection[]> => sandbox({ action: "list", kind: "templates" });
