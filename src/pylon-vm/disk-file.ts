/**
 * Giving a template's disk to the path a build publishes it at or a VM boots it from, without copying its bytes. The
 * controller never writes a disk it boots from in place: Gondolin resumes it under a fresh overlay, and a stop writes
 * disk.next.qcow2 and renames it over disk.qcow2. So the store's template, a standby's base disk and an instance's first
 * disk can be one file under several names, which a hard link makes in well under a millisecond on any filesystem.
 * Gondolin does write one disk in place: a resume rewrites the backing path in a disk's header when it is not the
 * image's rootfs, as after a copy from another node's store. shareDisk copies such a disk rather than link it.
 */
import { closeSync, constants, openSync, readFileSync, readSync } from "node:fs";
import { copyFile, link } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * A qcow2 image's virtual disk size (big-endian uint64 at byte 24) and the backing file its header names (offset at byte
 * 8, length at byte 16), or null if the file is missing, unreadable, or not a qcow2 image (magic `QFI\xfb`). Avoids
 * spawning `qemu-img info`.
 */
function qcow2Header(diskPath: string): { virtualSize: bigint; backing: string | null } | null {
	let fd: number | undefined;
	try {
		fd = openSync(diskPath, "r");
		const header = Buffer.alloc(32);
		if (readSync(fd, header, 0, 32, 0) < 32) return null;
		if (header[0] !== 0x51 || header[1] !== 0x46 || header[2] !== 0x49 || header[3] !== 0xfb) return null;
		const virtualSize = header.readBigUInt64BE(24);
		const offset = header.readBigUInt64BE(8);
		const length = header.readUInt32BE(16);
		if (offset === 0n || length === 0) return { virtualSize, backing: null };
		const name = Buffer.alloc(length);
		if (readSync(fd, name, 0, length, Number(offset)) < length) return null;
		return { virtualSize, backing: name.toString("utf8") };
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** A qcow2 image's virtual disk size, or null if the file is missing, unreadable, or not a qcow2 image. */
export function qcow2VirtualSizeBytes(diskPath: string): bigint | null {
	return qcow2Header(diskPath)?.virtualSize ?? null;
}

/**
 * The rootfs Gondolin backs a disk booted from the image in `imageDir` with, worked out as its loadGuestAssets does: the
 * name the image's manifest.json gives under `assets`, joined to the directory, or rootfs.ext4 when there is no manifest
 * or it gives no `assets`. Null when the manifest cannot be read or names no rootfs, so the caller assumes nothing.
 */
function rootfsOf(imageDir: string): string | null {
	const dir = resolve(imageDir);
	let manifest: unknown;
	try {
		manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? join(dir, "rootfs.ext4") : null;
	}
	const assets = (manifest as { assets?: { rootfs?: unknown } | null } | null)?.assets;
	if (assets === undefined || assets === null) return join(dir, "rootfs.ext4");
	return typeof assets.rootfs === "string" ? join(dir, assets.rootfs) : null;
}

/** What a hard link fails with where a copy still works: the paths are on two filesystems, or the filesystem has no hard links. */
const noLink = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "EMLINK"]);

/** `dst` as a hard link to `src`, and only where none can be made a copy, as a reflink where the filesystem has them. */
export async function linkOrCopy(src: string, dst: string): Promise<"link" | "copy"> {
	try {
		await link(src, dst);
		return "link";
	} catch (err) {
		if (!noLink.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
	}
	await copyFile(src, dst, constants.COPYFILE_FICLONE);
	return "copy";
}

/**
 * A template disk for a VM that boots `imageDir`'s image with `diskGiB`, linked only when no boot can write it in place,
 * and copied otherwise:
 * - Its header must name the image's rootfs as its backing file, read from `dst`'s directory as Gondolin reads it, or
 *   Gondolin's resume rewrites that header.
 * - It must be at least `diskGiB` already. Gondolin resizes the overlay it boots, not the disk under it, but a smaller
 *   disk is copied all the same, so the template can never change if that does.
 */
export async function shareDisk(src: string, dst: string, diskGiB: number, imageDir: string | undefined): Promise<"link" | "copy"> {
	const header = qcow2Header(src);
	const rootfs = imageDir === undefined ? null : rootfsOf(imageDir);
	const backed = header !== null && (header.backing === null || (rootfs !== null && resolve(dirname(dst), header.backing) === rootfs));
	if (backed && header.virtualSize >= BigInt(diskGiB) << 30n) return linkOrCopy(src, dst);
	await copyFile(src, dst, constants.COPYFILE_FICLONE);
	return "copy";
}
