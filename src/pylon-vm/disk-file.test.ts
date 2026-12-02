import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { linkOrCopy, qcow2VirtualSizeBytes, shareDisk } from "./disk-file.ts";
import { linksFail, qcow2Header, tempDir } from "../test-support/kit.ts";

const ino = async (path: string) => (await stat(path)).ino;

test("a disk is hard-linked, and copied only where no link can be made, as across two filesystems", async (t) => {
	const dir = await tempDir("nexus-disk-file-", t);
	const src = join(dir, "disk.qcow2");
	await writeFile(src, "template disk");
	assert.equal(await linkOrCopy(src, join(dir, "linked")), "link");
	assert.equal(await ino(join(dir, "linked")), await ino(src));
	for (const code of ["EXDEV", "EPERM", "ENOTSUP"]) {
		const dst = join(dir, `copied-${code}`);
		assert.equal(await linksFail(code, () => linkOrCopy(src, dst)), "copy", code);
		assert.notEqual(await ino(dst), await ino(src));
		assert.equal(await readFile(dst, "utf8"), "template disk");
	}
	await assert.rejects(linkOrCopy(src, join(dir, "linked")), { code: "EEXIST" }, "any other failure is the caller's");
	await assert.rejects(linksFail("EIO", () => linkOrCopy(src, join(dir, "eio"))), { code: "EIO" });
});

test("a template disk is shared with a VM only when its virtual size already holds the VM's disk, and copied otherwise", async (t) => {
	const dir = await tempDir("nexus-disk-share-", t);
	const image = join(dir, "img");
	const src = join(dir, "disk.qcow2");
	await qcow2Header(src, 10, join(image, "rootfs.ext4"));
	assert.equal(qcow2VirtualSizeBytes(src), 10n << 30n);
	assert.equal(await shareDisk(src, join(dir, "same"), 10, image), "link");
	assert.equal(await shareDisk(src, join(dir, "smaller"), 8, image), "link");
	assert.equal(await ino(join(dir, "same")), await ino(src));
	assert.equal(await shareDisk(src, join(dir, "larger"), 11, image), "copy");
	assert.notEqual(await ino(join(dir, "larger")), await ino(src));
	await writeFile(join(dir, "not-qcow2"), "no header");
	assert.equal(await shareDisk(join(dir, "not-qcow2"), join(dir, "unknown"), 1, image), "copy", "a disk whose size cannot be read is copied");
});

test("a template disk is shared only when its header names the image's rootfs from where the VM reads it, since Gondolin rewrites any other in place", async (t) => {
	const dir = await tempDir("nexus-disk-backing-", t);
	const image = join(dir, "img");
	await mkdir(image);
	await mkdir(join(dir, "instance"));
	const share = async (backing: string | undefined, into = dir) => {
		const src = join(dir, `src-${Math.random()}`);
		await qcow2Header(src, 10, backing);
		return shareDisk(src, join(into, `dst-${Math.random()}`), 10, image);
	};
	assert.equal(await share(join(image, "rootfs.ext4")), "link", "an image with no manifest boots rootfs.ext4");
	assert.equal(await share(undefined), "link", "a disk with no backing file is never rebased");
	assert.equal(await share("/var/lib/nexus/other-node/img/rootfs.ext4"), "copy", "a disk copied from a store at another path");
	assert.equal(await share("img/rootfs.ext4"), "link", "a relative backing path read from the VM's directory");
	assert.equal(await share("img/rootfs.ext4", join(dir, "instance")), "copy", "the same relative path read from another directory");
	await writeFile(join(image, "manifest.json"), JSON.stringify({ assets: { kernel: "k", initramfs: "i", rootfs: "root.img" } }));
	assert.equal(await share(join(image, "root.img")), "link", "the rootfs the image's manifest names");
	assert.equal(await share(join(image, "rootfs.ext4")), "copy");
	await writeFile(join(image, "manifest.json"), JSON.stringify({ assets: { rootfs: "/root.img" } }));
	assert.equal(await share("/root.img"), "copy", "a rootfs name is joined to the image's directory, even one that starts with a slash");
	assert.equal(await share(join(image, "root.img")), "link");
	await writeFile(join(image, "manifest.json"), JSON.stringify({ assets: null }));
	assert.equal(await share(join(image, "rootfs.ext4")), "link", "a manifest with no assets boots rootfs.ext4");
	await writeFile(join(image, "manifest.json"), "not JSON");
	assert.equal(await share(join(image, "root.img")), "copy", "an unreadable manifest names no rootfs");
	const src = join(dir, "no-image");
	await qcow2Header(src, 10, join(image, "rootfs.ext4"));
	assert.equal(await shareDisk(src, join(dir, "no-image-dst"), 10, undefined), "copy", "a config with no image names no rootfs");
});
