/**
 * The shared secret between the control plane and each probe. Stored in root-owned files with mode 0640
 * (root:nexus-control on the control plane, root:nexus on each probe) so ordinary local accounts on the
 * control plane's machine cannot impersonate the control plane over the machine's own tailnet address.
 *
 * Uses only Node builtins so deploy scripts can load it before npm ci.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readPrivateFile, writeAtomicFile } from "./private-file.ts";

/** 32 to 256 RFC 6750 b64token chars with up to 2 `=` padding chars (such as 64 hex chars from randomBytes(32)). */
const probeKeyPattern = /^[A-Za-z0-9\-._~+/]{32,256}={0,2}$/;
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

export async function readProbeKey(path: string): Promise<string> {
  return parseProbeKey(path, await readPrivateFile(path));
}

const digestOf = (value: string) => createHash("sha256").update(value).digest();

/** Constant-time check that an Authorization header carries `Bearer <expected>`. */
export function bearerMatches(authorization: string | undefined, expected: string): boolean {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ") || authorization.length > maxBearerLength) return false;
  return timingSafeEqual(digestOf(authorization.slice(7)), digestOf(expected));
}

export async function writeProbeKeyFile(path: string, key: string): Promise<void> {
  parseProbeKey(path, key);
  await writeAtomicFile(path, `${key}\n`, { mode: 0o600, mkdir: true });
}
