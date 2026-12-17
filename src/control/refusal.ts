import type { RefusalCode, RequestIdConflict } from "../contract/threads.ts";

/** What a refusal says of the request it refuses. The API answers each kind with one HTTP status, as http-error.ts maps them. */
export type RefusalKind = "invalid" | "forbidden" | "missing" | "method" | "conflict" | "too-large" | "unsupported" | "unprocessable" | "upstream" | "unavailable" | "timeout";

const retryableCodes: Readonly<Record<RefusalCode, boolean>> = {
  "not-running": true, "not-ready": true, moved: true, draining: true,
  blocked: false, queued: false, "landing-off": false, "pylon-agents-only": false, "no-route": false, "no-branch": false, "too-long": false, "probe-too-old": false, "probe-unreachable": false, "probe-forbidden": false, "no-login": false, "solo-install": false, "no-github-app": false,
  "send-uncertain": false, "question-closed": false, "upgrade-required": false, "handing-back": false,
};

export class Refusal extends Error {
  readonly kind: RefusalKind;
  readonly code: RefusalCode | null;
  readonly retryable: boolean;
  readonly conflict: RequestIdConflict | null;
  constructor(kind: RefusalKind, message: string, code: RefusalCode | null = null, conflict: RequestIdConflict | null = null) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.retryable = code !== null && retryableCodes[code];
    this.conflict = conflict;
  }
}

/**
 * A start no node has room for now, though a node refused it for memory alone, so the same start can succeed once room
 * frees, as when running pylons pause. The API answers it as any conflict.
 */
export class NoRoom extends Refusal {}
