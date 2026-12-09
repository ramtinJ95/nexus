/**
 * CLI error types, exit codes and transport-failure hints. No Node I/O and no imports from `src/cli/`.
 */
import type { RefusalCode, RequestIdConflict } from "../contract/threads.ts";

/** Each kind has its own exit code, so a caller can tell them apart without parsing text. */
export type ErrorKind = "failed" | "unreachable" | "refused" | "not-found" | "conflict" | "invalid";
export const exitCodes: Readonly<Record<ErrorKind, number>> = {
  failed: 1, unreachable: 2, refused: 3, "not-found": 4, conflict: 5,
  // EX_USAGE, as the pylon CLI uses.
  invalid: 64,
};

/**
 * Troubleshooting advice the CLI attaches when printing a transport failure, carried as codes so the socket and HTTP
 * layers never embed person-facing prose.
 */
export type TroubleHint = "dns-unresolved" | "proxy-refused" | "proxy-unreachable" | "control-busy" | "post-write";

export class CliError extends Error {
  readonly kind: ErrorKind;
  readonly status: number | null;
  readonly code: RefusalCode | null;
  readonly retryable: boolean;
  /** The control plane refused or dropped the connection, as it does while it restarts, so a read may try again. */
  readonly restarting: boolean;
  readonly conflict: RequestIdConflict | null;
  readonly hints: readonly TroubleHint[];
  constructor(
    kind: ErrorKind,
    message: string,
    status: number | null = null,
    code: RefusalCode | null = null,
    retryable = false,
    restarting = false,
    conflict: RequestIdConflict | null = null,
    hints: readonly TroubleHint[] = [],
  ) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.restarting = restarting;
    this.conflict = conflict;
    this.hints = hints;
  }
}

/** A command given wrong words or flags, which its own help shows how to give. */
export class UsageError extends CliError {
  constructor(message: string) {
    super("invalid", message);
  }
}

/** A command that inferred --project from the checkout's origin remote found no matching project. */
export class NoMatchingProjectError extends UsageError {}

/** No retry fixes a control plane older than `minControlVersion`. */
export class OutdatedControl extends CliError {}

export const transient = (err: CliError): err is CliError & { kind: "unreachable" | "failed" } =>
  (err.kind === "unreachable" || err.kind === "failed") && !(err instanceof OutdatedControl);
