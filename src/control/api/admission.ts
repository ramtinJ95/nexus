/**
 * Request and upgrade admission: whois caller lookup with per-socket caching, Host-header DNS rebinding check,
 * cross-site browser checks (Sec-Fetch-Site / Origin), and per-route policy admission and enforcement.
 */
import type { IncomingMessage } from "node:http";
import { TLSSocket } from "node:tls";
import type { TailnetNodeId } from "../../foundation/ids.ts";
import type { TailnetCaller, TailnetIdentity, WhoisCaller, WhoisNode } from "../../node-base/tailscaled.ts";
import { perSocket } from "../../util/per-socket.ts";
import type { Log } from "../log-once.ts";
import { Refusal } from "../refusal.ts";
import { admit, type Access, type Policy, type Role } from "./access.ts";

/**
 * The hostname a Host header names, or undefined when the header is missing, does not parse, or parses to a host other
 * than the one it spells. A URL normalizes userinfo, a path, tabs and percent escapes away, so anything it changes but
 * case is refused.
 */
function hostnameOf(host: string | undefined): string | undefined {
  if (host === undefined) return undefined;
  try {
    const url = new URL(`http://${host}`);
    return url.host === host.toLowerCase() ? url.hostname : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where a request a browser sent comes from, when that is not one of the API's own pages: another site, another
 * origin of this one, or the Origin it names. whois names the machine, so a page of another app, or a preview, which
 * is the API's hostname on another port, could otherwise wake a pylon or hold a stream from the person's browser with
 * a GET it cannot read. A browser sends Sec-Fetch-Site only to HTTPS and loopback addresses, and Origin over plain HTTP
 * too on a non-GET, a CORS request such as an EventSource, and a WebSocket. The CLI and the client extensions send
 * neither.
 */
export function foreignSite(req: IncomingMessage): string | null {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site") return "another site";
  if (site === "same-site") return "another origin of this site";
  const origin = req.headers.origin;
  return origin === undefined || origin === `${req.socket instanceof TLSSocket ? "https" : "http"}://${req.headers.host}` ? null : origin;
}

/** A link from any page still opens the dashboard's pages, though nothing it loads in a frame or by script does. */
export function opensPage(req: IncomingMessage, path: string): boolean {
  return req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document" && !path.startsWith("/v1/");
}

export interface AdmittedCaller {
  caller: TailnetNodeId;
  identity: TailnetIdentity;
  roles: ReadonlySet<Role>;
  host: string | null;
}

export interface AdmissionOptions {
  whois: WhoisCaller;
  joinWhois?: WhoisNode | undefined;
  hostnames: Pick<ReadonlySet<string>, "has">;
  callerTtlMs: number;
  clock?: () => number;
  access: Pick<Access, "roleOf" | "refusedAs" | "enforce">;
  log: Log;
}

export function apiAdmission(options: AdmissionOptions) {
  const { whois, joinWhois, hostnames, callerTtlMs, clock = Date.now, access: { roleOf, refusedAs, enforce }, log } = options;

  const callerOf = <T>(req: IncomingMessage, who: (address: string, port: number) => Promise<T | null>) => {
    const { remoteAddress, remotePort } = req.socket;
    return remoteAddress === undefined || remotePort === undefined ? Promise.resolve(null) : who(remoteAddress, remotePort);
  };

  /**
   * whois of each connection's peer, which the requests a kept-alive connection carries share for `callerTtlMs`, so
   * a dashboard's polls ask tailscaled once rather than each time. Only who the machine is is kept: the roles it holds
   * are worked out again for each request, so a change to the allowlist, people or keys counts at once. A join's
   * whois is asked each time.
   */
  const knownCaller = perSocket<TailnetCaller | null>(callerTtlMs, clock);
  const callerOfSocket = (req: IncomingMessage) => knownCaller(req.socket, () => callerOf(req, whois));

  /**
   * whois names the machine, not the program, so a web page open on an allowed laptop is that laptop too. It can
   * neither send a JSON content type cross-origin without a preflight, which this API never answers, nor reach the
   * API under its own name.
   */
  function checkHost(req: IncomingMessage) {
    const hostname = hostnameOf(req.headers.host);
    if (hostname === undefined || !hostnames.has(hostname)) {
      throw new Refusal("forbidden", `the API does not answer to host ${req.headers.host}`);
    }
  }

  const owners = new Map<TailnetNodeId, string>();
  function met(id: TailnetNodeId, { user, tags }: TailnetIdentity) {
    const owner = user === null ? `no user, tags ${tags.length === 0 ? "none" : tags.join(",")}` : `user ${user}`;
    if (owners.get(id) === owner) return;
    owners.set(id, owner);
    log(`api: caller ${id} is ${owner}`);
  }

  /**
   * The caller and its roles, once it may reach `policy`'s route, or with none any route, asked under one of the API's
   * names. Every request and upgrade passes here.
   */
  async function admitted(req: IncomingMessage, policy: Policy | undefined): Promise<AdmittedCaller> {
    const named: (TailnetCaller & { host: string | null }) | null = policy?.role === "joiner"
      ? await callerOf(req, joinWhois!)
      : await callerOfSocket(req).then((c) => c === null ? null : { ...c, host: null });
    const roles: ReadonlySet<Role> = named === null ? new Set() : policy?.role === "joiner" ? new Set(["joiner"]) : roleOf(named.id, named, req.headers.authorization);
    admit(roles, policy, named === null ? () => null : refusedAs(named.id));
    checkHost(req);
    const { id, host, ...identity } = named!;
    met(id, identity);
    return { caller: id, identity, roles, host };
  }

  return { admitted, enforce };
}
export type Admission = ReturnType<typeof apiAdmission>;
