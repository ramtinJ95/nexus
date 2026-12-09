/**
 * Text, time, table and error formatting for CLI output.
 */
import type { CliError, TroubleHint } from "./errors.ts";

const two = (n: number) => String(n).padStart(2, "0");
/** The local date and clock time, such as `2026-11-07 09:12`. */
export const localTime = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** A time as how long ago, or how soon, then its local time: `3h ago (2026-11-10 14:05)`, `in 20m (2026-11-10 17:30)`. */
export function when(at: number, now = Date.now()): string {
  const s = Math.floor(Math.abs(now - at) / 1000);
  const span = s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
  return `${at > now && s > 0 ? `in ${span}` : `${span} ago`} (${localTime(at)})`;
}

/** A row's colour, shown only on a terminal without NO_COLOR. */
export type Tone = "failed" | "attention";
const tones: Record<Tone, string> = { failed: "\x1b[31m", attention: "\x1b[33m" };

/** Whether the text may be coloured: stdout is a terminal and NO_COLOR is unset or empty, as no-color.org says. */
export const colourOf = (io: { readonly stdout: { readonly isTTY?: boolean }; readonly env: Readonly<Record<string, string | undefined>> }) =>
  io.stdout.isTTY === true && (io.env.NO_COLOR ?? "") === "";

/** Columns padded to their widest cell under a header. A row with a tone is coloured whole, after its padding. */
export function table(head: readonly string[], rows: readonly (readonly string[])[], toneOf: (i: number) => Tone | null = () => null): string {
  const all = [head, ...rows];
  const widths = head.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  return all.map((r, n) => {
    const line = r.map((cell, i) => i === r.length - 1 ? cell : cell.padEnd(widths[i]!)).join("  ");
    const tone = n === 0 ? null : toneOf(n - 1);
    return tone === null ? line : `${tones[tone]}${line}\x1b[0m`;
  }).join("\n");
}

export const clip = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max)}...`;
export const listText = (items: readonly string[], by = ", ") => items.length === 0 ? "none" : items.join(by);

/**
 * A line for the person at a wait. Only a terminal gets it, since the client extensions read stdout and may take
 * output on stderr for a failure.
 */
export type Note = (line: string) => void;
export const noteTo = (stderr: { readonly isTTY?: boolean; write(chunk: string): unknown }): Note => (line) => {
  if (stderr.isTTY === true) stderr.write(`${line}\n`);
};

const troubleHints: Readonly<Record<TroubleHint, string>> = {
  "dns-unresolved": ". If this device reaches the tailnet only through a SOCKS5 proxy, such as a userspace tailscaled, give it with --socks HOST:PORT or NEXUS_SOCKS. Otherwise `tailscale status` shows whether this device is on the tailnet",
  "proxy-refused": ". Start the proxy, such as a userspace tailscaled, or give the one this device uses with --socks HOST:PORT or NEXUS_SOCKS, or none to connect directly",
  "proxy-unreachable": ". The node may be offline or its control plane down. `tailscale status`, asked of the tailscaled behind the proxy, shows whether the node is online",
  "control-busy": ". It took the connection, so it is busy or stuck rather than unreachable. --timeout SECONDS or NEXUS_TIMEOUT waits longer",
  "post-write": ". Check with nexus show <thread>, or nexus threads for a start, before you try again",
};

/** A `CliError`'s message with any troubleshooting advice for the person attached. */
export const formatError = (err: CliError): string =>
  err.hints.length === 0 ? err.message : `${err.message}${err.hints.map((hint) => troubleHints[hint]).join("")}`;
