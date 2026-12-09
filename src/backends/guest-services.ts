/**
 * Shared GuestServices supervision, Guest service/preview operations, and boot-policy checks used by both
 * the Docker backend and the pylon-vm backend.
 */
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Guest, PreviewOrigin } from "./backend.ts";
import { JobFailure } from "../protocol/jobs.ts";
import type { ImageId, PylonId, TemplateId } from "../foundation/ids.ts";
import type { ServiceFact } from "../protocol/observations.ts";
import type { TemplateManifest } from "../protocol/images.ts";
import type { ServiceDecl, ServiceName } from "../services-file.ts";
import type { ArtifactDirectory } from "../image/artifacts.ts";
import { parse } from "../foundation/parse.ts";
import { serialQueue } from "../util/single-flight.ts";
import { GuestServices, settled } from "../pylon-vm/services.ts";
import { checkedIn, serviceRoot, type ServiceGuest } from "../pylon-vm/guest.ts";
import { startRelay } from "../pylon-vm/relay.ts";
import { configSchema } from "../pylon-vm/contracts.ts";
import { checkoutDir, servicesFile } from "../../images/pylon/nexus-contract.ts";

/** Boot-policy time limits shared by the Docker and pylon-vm backends. */
export const bootPolicyLimits = {
  setupMs: 20 * 60_000,
  hookMs: 120_000,
  resumeWaitMs: 10_000,
} as const;

/** Reads a template's manifest from `store` and ensures it belongs to `image`. */
export async function requireTemplateManifest(
  store: Pick<ArtifactDirectory, "manifest">,
  template: TemplateId,
  image: ImageId,
  relation: string,
): Promise<TemplateManifest> {
  const manifest = await store.manifest(template);
  if (manifest === null) throw new JobFailure("artifact-missing", `template ${template} is not on this node`);
  if (manifest.key.image !== image) {
    throw new JobFailure("invalid", `template ${template} ${relation} ${manifest.key.image}, and the pylon boots ${image}`);
  }
  return manifest;
}

export interface GuestServiceTransport {
  operate(op: "ensure" | "status" | "restart" | "stop", name?: string): Promise<readonly ServiceFact[]>;
  logs(name: string, lines?: number): Promise<{ output: string }>;
  start(name: ServiceName, decl: ServiceDecl): Promise<readonly ServiceFact[]>;
}

/**
 * Shared Guest.services and Guest.startService implementation over either a controller RPC (pylon-guest.ts)
 * or an in-process GuestServices supervisor (docker-backend.ts), settling starting services after ensure/restart/start.
 */
export function guestServiceOps(transport: GuestServiceTransport): Pick<Guest, "services" | "startService"> {
  const ready = (facts: readonly ServiceFact[]) => settled(facts, () => transport.operate("status"));
  return {
    async services(op, name, lines) {
      if (op !== "logs") {
        const facts = await transport.operate(op === "list" ? "status" : op, name);
        return { services: op === "ensure" || op === "restart" ? await ready(facts) : facts };
      }
      if (name === undefined) throw new Error("service logs needs the service's name");
      const { output } = await transport.logs(name, lines);
      return { services: await transport.operate("status", name), logs: output };
    },
    async startService(name, decl) {
      return ready(await transport.start(name, decl));
    },
  };
}

/**
 * Per-pylon in-process GuestServices supervisors (used by the Docker backend, where no detached controller runs).
 * Each pylon runs one supervisor call at a time on its own serial queue.
 */
export function createServiceSupervisors(
  statePrefix: string,
  makeGuest: (pylonId: PylonId) => ServiceGuest & { close(): Promise<void> },
) {
  const supervisors = new Map<PylonId, { services: GuestServices; guest: ServiceGuest & { close(): Promise<void> } }>();
  const queues = new Map<PylonId, ReturnType<typeof serialQueue>>();
  const stateDir = (pylonId: PylonId) => join(tmpdir(), statePrefix, pylonId);
  const unsupervised = (pylonId: PylonId) => `${pylonId} is not running, or no spawn has reached it since the probe started`;

  function serially<T>(pylonId: PylonId, work: () => Promise<T>): Promise<T> {
    let queue = queues.get(pylonId);
    if (queue === undefined) queues.set(pylonId, queue = serialQueue());
    return queue.run(work);
  }

  const supervised = <T>(pylonId: PylonId, work: (services: GuestServices) => Promise<T>): Promise<T> => serially(pylonId, async () => {
    const found = supervisors.get(pylonId);
    if (found === undefined) throw new Error(unsupervised(pylonId));
    return work(found.services);
  });

  async function close(pylonId: PylonId): Promise<void> {
    const found = supervisors.get(pylonId);
    supervisors.delete(pylonId);
    await found?.services.close();
    await found?.guest.close();
  }

  return {
    /**
     * After every spawn. A boot clears the pid files its disk carried, starts the relay and ensures every service.
     * The first spawn since the probe started restarts every service instead, because the probe forgot which were
     * stopped on purpose and the env each started with. A later spawn gives the supervisor the new URLs.
     */
    supervise(pylonId: PylonId, urls: Record<string, string>, booted: boolean): Promise<void> {
      return serially(pylonId, async () => {
        const current = supervisors.get(pylonId);
        if (current !== undefined && !booted) return current.services.setPublicUrls(urls);
        await close(pylonId);
        const guest = makeGuest(pylonId);
        const services = new GuestServices(guest, stateDir(pylonId), servicesFile, checkoutDir, "user", urls);
        supervisors.set(pylonId, { services, guest });
        try {
          if (booted) {
            await checkedIn(guest, `rm -f ${serviceRoot}/*.pid`);
            await startRelay(guest);
          }
          await mkdir(stateDir(pylonId), { recursive: true });
          await services.initialize();
          await services.operate(booted ? "ensure" : "restart");
        } catch (err) {
          await close(pylonId);
          throw err;
        }
      });
    },

    forget: (pylonId: PylonId) => serially(pylonId, () => close(pylonId)),

    async delete(pylonId: PylonId): Promise<void> {
      await serially(pylonId, () => close(pylonId));
      queues.delete(pylonId);
      await rm(stateDir(pylonId), { recursive: true, force: true });
    },

    guestOps(pylonId: PylonId): Pick<Guest, "services" | "startService" | "linkPort" | "unlinkPort" | "previewOrigin"> {
      return {
        ...guestServiceOps({
          operate: (op, name) => supervised(pylonId, (services) => services.operate(op, name)),
          logs: (name, lines) => supervised(pylonId, (services) => services.logs(name, lines ?? 100)),
          start: (name, decl) => {
            const service = parse(configSchema.shape.services, { [name]: decl }, "service-start")[name]!;
            return supervised(pylonId, (services) => services.adHoc(name, service));
          },
        }),
        linkPort: (port) => supervised(pylonId, (services) => services.attach(port)),
        unlinkPort: (port) => supervised(pylonId, (services) => services.detach(port)),
        previewOrigin(service) {
          const services = supervisors.get(pylonId)?.services;
          if (services === undefined) return { unavailable: unsupervised(pylonId) };
          const origin = services.urls()[service];
          return origin === undefined ? { unavailable: `${pylonId} has no preview of ${service}` } : origin as PreviewOrigin;
        },
      };
    },
  };
}
