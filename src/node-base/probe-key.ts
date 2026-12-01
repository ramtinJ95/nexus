/**
 * The shared secret between the control plane and each probe. Stored in root-owned files with mode 0640
 * (root:nexus-control on the control plane, root:nexus on each probe) so ordinary local accounts on the
 * control plane's machine cannot impersonate the control plane over the machine's own tailnet address.
 *
 * Uses only Node builtins so deploy scripts can load it before npm ci.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** 32 to 256 RFC 6750 b64token chars with up to 2 `=` padding chars (such as 64 hex chars from randomBytes(32)). */
export const probeKeyPattern = /^[A-Za-z0-9\-._~+/]{32,256}={0,2}$/;
const maxBearerLength = "Bearer ".length + 258;

export function newProbeKey(): string {
  return randomBytes(32).toString("hex");
}

export function parseProbeKey(path: string, text: string): string {
  const key = text.trim();
  if (!probeKeyPattern.test(key)) {
    throw new Error(`${path} must hold a probe key of 32 to 256 token characters (letters, digits and -._~+/)`);
  }
  return key;
}

/**
 * Reads a probe key file from a single open descriptor without following symlinks or blocking on FIFOs.
 * Refuses any file readable or writable by others (`o-rwx`).
 */
export async function readProbeKey(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ELOOP") throw new Error(`${path} is not a regular file (refusing symlink)`);
    throw err;
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    if ((stat.mode & 0o007) !== 0) {
      throw new Error(`${path} has mode ${(stat.mode & 0o777).toString(8)}, so every user on this node can reach it. Run chmod o-rwx ${path}`);
    }
    return parseProbeKey(path, await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

const digestOf = (value: string) => createHash("sha256").update(value).digest();

/** Constant-time check that an Authorization header carries `Bearer <expected>`. */
export function bearerMatches(authorization: string | undefined, expected: string): boolean {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ") || authorization.length > maxBearerLength) return false;
  return timingSafeEqual(digestOf(authorization.slice(7)), digestOf(expected));
}

/** Writes a probe key atomically at mode 0600 (never world-readable at any point). */
export async function writeProbeKeyFile(path: string, key: string): Promise<void> {
  parseProbeKey(path, key);
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  const temp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
  await writeFile(temp, `${key}\n`, { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, path);
}
