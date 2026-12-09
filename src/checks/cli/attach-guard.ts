/**
 * Target-safety guards for `attach.check.ts`: parses protected thread IDs from CLI flags and environment,
 * refuses non-local control planes when none are specified, and blocks any command naming a protected thread.
 */

/** Combines thread IDs from `--untouchable` flags and `NEXUS_ATTACH_UNTOUCHABLE` (comma-separated). */
export function parseUntouchable(flags: readonly string[] | undefined, env: string | undefined): readonly string[] {
  const raw = [...flags ?? [], ...env === undefined ? [] : [env]];
  const seen = new Set<string>();
  for (const entry of raw) {
    for (const part of entry.split(",")) {
      const id = part.trim();
      if (id !== "") seen.add(id);
    }
  }
  return [...seen];
}

const localHostnames: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** True only when `url` is an explicit http(s) URL pointing at a loopback host. */
export function isLocalControlPlaneUrl(url: string | undefined): boolean {
  if (url === undefined || url === "") return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && localHostnames.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Preserves `attach.check.ts`'s safety behaviour without hardcoding personal thread IDs: running against a
 * non-local control plane (or an omitted URL that falls back to CLI config) requires at least one protected
 * thread ID via `--untouchable` or `NEXUS_ATTACH_UNTOUCHABLE`.
 */
export function assertAttachTargetSafe(options: {
  url?: string | undefined;
  envUrl?: string | undefined;
  untouchable: readonly string[];
}): void {
  if (options.untouchable.length > 0) return;
  const effectiveUrl = options.url ?? options.envUrl;
  if (!isLocalControlPlaneUrl(effectiveUrl)) {
    throw new Error(
      "refusing to run against a non-local control plane with no protected thread IDs; pass --untouchable <threadId> (or set NEXUS_ATTACH_UNTOUCHABLE), or point --url at a local loopback control plane",
    );
  }
}

/** Refuses any command or script that names an untouchable thread ID. */
export function refuseUntouchable(untouchable: readonly string[], words: readonly string[]): void {
  const named = untouchable.filter((id) => words.some((word) => word.includes(id)));
  if (named.length > 0) throw new Error(`refusing to touch ${named.join(" and ")}, which people work in`);
}
