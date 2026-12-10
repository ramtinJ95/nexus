import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

export const kinds = ["instances", "templates"] as const;
export type Kind = (typeof kinds)[number];

export const stateFiles = (root: string) => ({
	kind: (kind: Kind) => join(root, kind),
	scratch: join(root, "tmp"),
	/** Pre-booted air-gapped standby VMs waiting to be claimed by matching template starts. Hidden from backend.list(). */
	standby: join(root, "standby"),
	/** Where the probe listens for the controllers' forwarded requests. Under the private state root, so only the probe's user reaches it. */
	hostBridge: join(root, "host-bridge.sock"),
	/** Nexus's adapter keeps its event journal here. */
	events: join(root, "events.sqlite"),
	/** The logs Nexus's adapter keeps of an instance whose boot never finished, after the instance is removed. */
	keptLogs: join(root, "kept-logs"),
});

export const directory = (root: string, kind: Kind, name: string): string => join(root, kind, name);
/** Where `create` builds an instance before it renames it into place. Hidden, so `list` skips it. */
export const stagingDirectory = (root: string, kind: Kind, name: string): string => join(root, kind, `.${name}.creating`);
/** Where `destroy` renames an instance before it removes it. Hidden, so `list` skips it. */
export const tombstoneDirectory = (root: string, kind: Kind, name: string): string => join(root, kind, `.${name}.deleting`);
export const isTombstone = (name: string): boolean => name.startsWith(".") && name.endsWith(".deleting");
export const stateRootOf = (dir: string): string => dirname(dirname(dir));
/**
 * The controller's TMPDIR. Short, because the instance directory's path would push Gondolin's socket paths past their limit. It lives as long as
 * the controller of `dir`: a launch makes it, and the controller removes it before it gives up its controller.pid.
 */
export const scratchDirectory = (root: string, dir: string): string =>
	join(stateFiles(root).scratch, createHash("sha256").update(dir).digest("hex").slice(0, 12));

export const instanceFiles = (dir: string) => ({
	record: join(dir, "record.json"),
	intent: join(dir, "intent.json"),
	status: join(dir, "status.json"),
	disk: join(dir, "disk.qcow2"),
	nextDisk: join(dir, "disk.next.qcow2"),
	log: join(dir, "controller.log"),
	/** The guest's serial console, which the controller rotates as it does its log. */
	serial: join(dir, "serial.log"),
	pid: join(dir, "controller.pid"),
	socket: join(dir, "control.sock"),
	launchLock: join(dir, "launch.lock"),
	retryStop: join(dir, "retry-stop.json"),
	services: join(dir, "services.json"),
	adHoc: join(dir, "adhoc.json"),
	linked: join(dir, "linked.json"),
	linkedTitles: join(dir, "linked-titles.json"),
	/** Nexus's adapter writes it, and the fork removes it with its instance. */
	checkpoint: join(dir, "nexus-checkpoint.json"),
});
