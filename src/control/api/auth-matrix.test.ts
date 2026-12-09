/**
 * Who may call what: every route registered in src/contract/, featureRoutes(), server.ts and ws-upgrades.ts,
 * plus wrong methods, unknown paths, query variants, cross-site/host checks and WebSocket upgrades, recorded as
 * compact decisions (allow / deny:401 / deny:403 / deny:415 / 404 / 405) in auth-matrix.txt.
 *
 * The inventory test inspects the live featureRoutes() table and the actual registration arrays in server.ts and
 * ws-upgrades.ts (failing closed on any unrecognized entry) plus all src/contract/*.ts route exports, so adding a
 * route anywhere without exercising its authorization fails. auth-matrix.txt is an independent human-reviewed record
 * of who may call what; NEXUS_AUTH_MATRIX_UPDATE=1 rewrites it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { transformSync } from "esbuild";
import { tokenDigest } from "../../protocol/deploy.ts";
import type { ApiRoute } from "../../contract/route.ts";
import { pathPattern } from "../../util/route-path.ts";
import { pageUrls } from "../dashboard/contract.ts";
import { featureRoutes } from "./routes.ts";
import { pathOf } from "./http-server.ts";
import type { ApiKit, RouteEntry } from "./kit.ts";
import type { NodeName, TailnetNodeId } from "../../foundation/ids.ts";
import { attachTo, callerOfAnswer, laptop, phone, seedApi, sharedProject, testApi, twoPeople } from "../../test-support/api-kit.ts";
import { tailnet } from "../../test-support/people.ts";

const update = process.env.NEXUS_AUTH_MATRIX_UPDATE === "1";
const matrixFile = new URL("./auth-matrix.txt", import.meta.url);
const contractDir = new URL("../../contract", import.meta.url);
const serverFile = new URL("./server.ts", import.meta.url);
const wsUpgradesFile = new URL("./ws-upgrades.ts", import.meta.url);

const firebat = "nFIREBAT" as TailnetNodeId;
const bench = "nBENCH" as TailnetNodeId;
const callers: readonly { who: string; col: string; id: TailnetNodeId | null; token?: string }[] = [
  { who: "deployer", col: "depl", id: laptop },
  { who: "person", col: "pers", id: phone },
  { who: "control-node", col: "ctrl", id: firebat, token: "firebat-token" },
  { who: "control-node-without-key", col: "c-no", id: firebat },
  { who: "reporter", col: "rep", id: bench, token: "bench-token" },
  { who: "reporter-wrong-key", col: "r-bad", id: bench, token: "firebat-token" },
  { who: "node-without-key", col: "n-no", id: bench },
  { who: "stranger", col: "strg", id: "nSTRANGER" as TailnetNodeId },
  { who: "unnamed", col: "unnm", id: null },
];

const t0 = "th-000000000000";
const paramValues: Readonly<Record<string, string>> = {
  thread: t0,
  project: "nosuch",
  node: "nosuch",
  item: "it-nosuch",
  question: "q-nosuch",
  port: "3000",
  session: "s1",
  kind: "claude",
  host: "mcp.example.com",
  name: "MCP_TOKEN",
  person: "alice%40example.com",
};

const fillPath = (template: string): string =>
  template.replace(/\{([^}]+)\}/g, (_, name: string) => paramValues[name] ?? "x");

type Decision = "allow" | "deny:401" | "deny:403" | "deny:415" | "404" | "405";

/** Derives the auth/routing decision from status class and refusal `code` alone — never from error prose. */
function classify(status: number, code: string | null): Decision {
  assert.ok(status < 500, `unexpected server error ${status}`);
  if (status === 401) return "deny:401";
  if (status === 403) return "deny:403";
  if (status === 415) return "deny:415";
  if (status === 405) return "405";
  if (status === 404 && code === "no-route") return "404";
  return "allow";
}

interface Probe {
  label: string;
  kind: "http" | "ws";
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  local?: boolean;
  /** Template path (e.g. /v1/threads/{thread}/messages) when derived from a registered route or shared variant. */
  template?: string;
}

interface ContractDiscovery {
  api: ApiRoute[];
  routeTables: Map<string, Record<string, ApiRoute>>;
  regexExports: Map<string, RegExp>;
}

/** Discovers every ApiRoute table and *Route RegExp exported from src/contract/*.ts. */
async function discoverContractRoutes(): Promise<ContractDiscovery> {
  const files = readdirSync(contractDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort();
  const api: ApiRoute[] = [];
  const routeTables = new Map<string, Record<string, ApiRoute>>();
  const regexExports = new Map<string, RegExp>();
  for (const file of files) {
    const mod = await import(new URL(`./${file}`, `${contractDir.href}/`).href) as Record<string, unknown>;
    for (const [exp, val] of Object.entries(mod)) {
      if (val instanceof RegExp && /Route$/.test(exp)) {
        regexExports.set(exp, val);
      } else if (val !== null && typeof val === "object" && !Array.isArray(val) && /Routes$/.test(exp)) {
        const table: Record<string, ApiRoute> = {};
        for (const [k, entry] of Object.entries(val)) {
          if (entry !== null && typeof entry === "object" && "method" in entry && "path" in entry) {
            table[k] = entry as ApiRoute;
            api.push(entry as ApiRoute);
          }
        }
        if (Object.keys(table).length > 0) routeTables.set(exp, table);
      }
    }
  }
  api.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return { api, routeTables, regexExports };
}

/** Every dashboard page route derived directly from dashboard/contract.ts `pageUrls`. */
function dashboardProbes(): Probe[] {
  const entries = Object.entries(pageUrls) as [keyof typeof pageUrls, (typeof pageUrls)[keyof typeof pageUrls]][];
  const paths: string[] = entries.map(([name, spec]) => {
    switch (name) {
      case "thread": return pageUrls.thread.href(t0);
      case "threadStream": return pageUrls.threadStream.href(t0);
      case "node": return pageUrls.node.href("nosuch");
      case "asset": return pageUrls.asset.href("nosuch.js");
      default: return (spec.href as () => string)();
    }
  });
  return paths.sort().map((path) => ({ label: `GET ${path}`, kind: "http", method: "GET", path, template: path }));
}

/** Instantiates featureRoutes() with a dummy kit to inspect the live [method, regex] route table. */
function registeredFeatureRoutes(): readonly RouteEntry[] {
  const stubKit = new Proxy({}, { get: () => () => {} }) as ApiKit;
  return featureRoutes(
    stubKit,
    {
      auth: { logins: {} as never, setups: {} as never },
      services: { previewPorts: { first: 10200, last: 10299 }, health: () => null },
      features: {
        reviews: null, cleanup: null, doctor: null, images: null, usageBackfill: null, queue: null, pipeline: null, planning: null,
        config: { pins: { release: {} as never, overrides: {} }, harnessModel: "gpt-6-astra", harnesses: {} },
      },
    },
    async () => { throw new Error("unused"); },
  );
}

// ---------------------------------------------------------------------------
// Test-only fail-closed inspection of server.ts and ws-upgrades.ts
// ---------------------------------------------------------------------------

const regexPrefixKeywords = new Set(["return", "case", "throw", "in", "of", "typeof", "void", "delete", "await", "yield", "new", "else"]);

/** Finds the matching closing bracket (`]`/`}`/`)`) for `openAt`, skipping JS strings, templates, comments and regex literals. */
function findMatchingClose(code: string, openAt: number): number {
  const open = code[openAt]!;
  const close = open === "[" ? "]" : open === "{" ? "}" : ")";
  let depth = 0;
  let lastSig = "";
  let lastWord = "";
  for (let i = openAt; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i + 2);
      i = nl === -1 ? code.length : nl;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) throw new Error("unterminated block comment");
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i++;
      while (i < code.length && code[i] !== ch) i += code[i] === "\\" ? 2 : 1;
      lastSig = ch;
      lastWord = "";
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < code.length && code[i] !== "`") {
        if (code[i] === "\\") i += 2;
        else if (code[i] === "$" && code[i + 1] === "{") { i = findMatchingClose(code, i + 1) + 1; }
        else i++;
      }
      lastSig = "`";
      lastWord = "";
      continue;
    }
    if (ch === "/" && (lastSig === "" || "([{,;:?= !&|^+-*%~<>".includes(lastSig) || regexPrefixKeywords.has(lastWord))) {
      let inClass = false;
      i++;
      while (i < code.length) {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "/" && !inClass) break;
        i++;
      }
      while (i + 1 < code.length && /[a-z]/i.test(code[i + 1]!)) i++;
      lastSig = "/";
      lastWord = "";
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i;
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) {
        lastWord = /[A-Za-z0-9_$]/.test(lastSig) ? lastWord + ch : ch;
      } else {
        lastWord = "";
      }
      lastSig = ch;
    }
  }
  throw new Error(`unmatched ${open} at offset ${openAt}`);
}

/** Splits the top-level comma-separated elements of a JS list (`[...]`, `(...)`, `{...}`), stripping line comments. */
function splitTopLevel(inner: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let lastSig = "";
  let lastWord = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "/" && inner[i + 1] === "/") {
      const nl = inner.indexOf("\n", i + 2);
      i = nl === -1 ? inner.length : nl;
      continue;
    }
    if (ch === "/" && inner[i + 1] === "*") {
      const end = inner.indexOf("*/", i + 2);
      i = end === -1 ? inner.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i++;
      while (i < inner.length && inner[i] !== ch) i += inner[i] === "\\" ? 2 : 1;
      lastSig = ch;
      lastWord = "";
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < inner.length && inner[i] !== "`") {
        if (inner[i] === "\\") i += 2;
        else if (inner[i] === "$" && inner[i + 1] === "{") i = findMatchingClose(inner, i + 1) + 1;
        else i++;
      }
      lastSig = "`";
      lastWord = "";
      continue;
    }
    if (ch === "/" && (lastSig === "" || "([{,;:?= !&|^+-*%~<>".includes(lastSig) || regexPrefixKeywords.has(lastWord))) {
      let inClass = false;
      i++;
      while (i < inner.length) {
        if (inner[i] === "\\") { i += 2; continue; }
        if (inner[i] === "[") inClass = true;
        else if (inner[i] === "]") inClass = false;
        else if (inner[i] === "/" && !inClass) break;
        i++;
      }
      while (i + 1 < inner.length && /[a-z]/i.test(inner[i + 1]!)) i++;
      lastSig = "/";
      lastWord = "";
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      i = findMatchingClose(inner, i);
      lastSig = inner[i]!;
      lastWord = "";
      continue;
    }
    if (ch === ",") {
      const piece = stripJsComments(inner.slice(start, i)).trim();
      if (piece !== "") parts.push(piece);
      start = i + 1;
      lastSig = ",";
      lastWord = "";
      continue;
    }
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) lastWord = /[A-Za-z0-9_$]/.test(lastSig) ? lastWord + ch : ch;
      else lastWord = "";
      lastSig = ch;
    }
  }
  const tail = stripJsComments(inner.slice(start)).trim();
  if (tail !== "") parts.push(tail);
  return parts;
}

function stripJsComments(code: string): string {
  let out = "";
  let lastSig = "";
  let lastWord = "";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i + 2);
      if (nl === -1) break;
      out += "\n";
      i = nl;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const s = i;
      i++;
      while (i < code.length && code[i] !== ch) i += code[i] === "\\" ? 2 : 1;
      out += code.slice(s, i + 1);
      lastSig = ch;
      lastWord = "";
      continue;
    }
    if (ch === "`") {
      const s = i;
      i++;
      while (i < code.length && code[i] !== "`") {
        if (code[i] === "\\") i += 2;
        else if (code[i] === "$" && code[i + 1] === "{") i = findMatchingClose(code, i + 1) + 1;
        else i++;
      }
      out += code.slice(s, i + 1);
      lastSig = "`";
      lastWord = "";
      continue;
    }
    if (ch === "/" && (lastSig === "" || "([{,;:?= !&|^+-*%~<>".includes(lastSig) || regexPrefixKeywords.has(lastWord))) {
      const s = i;
      let inClass = false;
      i++;
      while (i < code.length) {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "/" && !inClass) break;
        i++;
      }
      while (i + 1 < code.length && /[a-z]/i.test(code[i + 1]!)) i++;
      out += code.slice(s, i + 1);
      lastSig = "/";
      lastWord = "";
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(ch)) lastWord = /[A-Za-z0-9_$]/.test(lastSig) ? lastWord + ch : ch;
      else lastWord = "";
      lastSig = ch;
    }
  }
  return out;
}

/** Resolves a JS RegExp literal or an imported contract `*Route` identifier to a live RegExp, failing closed otherwise. */
function resolveRegexExpr(expr: string, regexExports: ReadonlyMap<string, RegExp>, where: string): RegExp {
  const trimmed = expr.trim();
  const lit = /^\/((?:\\.|\[(?:\\.|[^\]])*\]|[^\\/])+)\/([a-z]*)$/.exec(trimmed);
  if (lit !== null) return new RegExp(lit[1]!, lit[2]!);
  const imported = regexExports.get(trimmed);
  if (imported !== undefined) return imported;
  assert.fail(`unrecognized route pattern ${JSON.stringify(trimmed)} in ${where}; update auth-matrix.test.ts to cover it`);
}

/** Parses a RouteEntry tuple expression `["METHOD", pattern, ...]` into `[method, RegExp]`. */
function parseRouteTuple(expr: string, regexExports: ReadonlyMap<string, RegExp>, where: string): readonly [string, RegExp] {
  const trimmed = expr.trim();
  assert.ok(trimmed.startsWith("[") && trimmed.endsWith("]"), `expected RouteEntry tuple in ${where}, got: ${trimmed}`);
  const items = splitTopLevel(trimmed.slice(1, -1));
  assert.ok(items.length >= 2, `incomplete RouteEntry tuple in ${where}: ${trimmed}`);
  const methodMatch = /^["'](GET|POST|PUT|PATCH|DELETE)["']$/.exec(items[0]!);
  assert.ok(methodMatch !== null, `unrecognized HTTP method ${JSON.stringify(items[0])} in ${where}`);
  return [methodMatch[1]!, resolveRegexExpr(items[1]!, regexExports, where)];
}

/**
 * Inspects the actual `const routes = [...]` registration table in `src/control/api/server.ts` (after stripping TS
 * types via esbuild) and expands `...featureRoutes(...)` via the live `featureRoutes()` call. Fails closed on any
 * unrecognized element so no directly registered HTTP route can slip past without an auth-matrix probe.
 */
function inspectServerRoutes(discovery: ContractDiscovery): readonly (readonly [string, RegExp])[] {
  const js = transformSync(readFileSync(serverFile, "utf8"), { loader: "ts" }).code;
  const routesDecl = /\bconst routes\s*=\s*\[/.exec(js);
  assert.ok(routesDecl !== null, "could not locate `const routes = [...]` in src/control/api/server.ts");
  const open = routesDecl.index + routesDecl[0].length - 1;
  const close = findMatchingClose(js, open);
  const elements = splitTopLevel(js.slice(open + 1, close));
  assert.ok(elements.length > 0, "server.ts routes table is empty");

  const resolved: (readonly [string, RegExp])[] = [];
  let sawFeatureRoutes = false;

  for (const el of elements) {
    if (/^\.\.\.featureRoutes\s*\(/.test(el)) {
      sawFeatureRoutes = true;
      for (const [method, regex] of registeredFeatureRoutes()) resolved.push([method, regex]);
      continue;
    }
    const onCall = /^on\s*\(/.exec(el);
    if (onCall !== null) {
      const argOpen = onCall[0].length - 1;
      const argClose = findMatchingClose(el, argOpen);
      const firstArg = splitTopLevel(el.slice(argOpen + 1, argClose))[0] ?? "";
      const prop = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(firstArg);
      assert.ok(prop !== null, `unrecognized on(...) route target ${JSON.stringify(firstArg)} in server.ts`);
      const route = discovery.routeTables.get(prop[1]!)?.[prop[2]!];
      assert.ok(route !== undefined, `unknown contract route ${firstArg} in server.ts`);
      resolved.push([route.method, pathPattern(route.path)]);
      continue;
    }
    if (el.startsWith("[")) {
      resolved.push(parseRouteTuple(el, discovery.regexExports, "server.ts routes"));
      continue;
    }
    // Conditional single-helper spread such as `...joins === void 0 ? [] : [joinRoute(joins)]`.
    const condHelper = /^\.\.\.[\s\S]+\?\s*\[\s*\]\s*:\s*\[\s*([A-Za-z_$][\w$]*)\s*\(/.exec(el);
    if (condHelper !== null) {
      const fnName = condHelper[1]!;
      const fnDecl = new RegExp(`\\bfunction ${fnName}\\s*\\(`).exec(js);
      assert.ok(fnDecl !== null, `could not locate helper ${fnName}() referenced in server.ts routes`);
      const bodyOpen = js.indexOf("{", fnDecl.index);
      const bodyClose = findMatchingClose(js, bodyOpen);
      const body = js.slice(bodyOpen + 1, bodyClose);
      const ret = /\breturn\s*\[/.exec(body);
      assert.ok(ret !== null, `helper ${fnName}() in server.ts does not return a literal RouteEntry tuple`);
      const tupleOpen = ret.index + ret[0].length - 1;
      const tupleClose = findMatchingClose(body, tupleOpen);
      resolved.push(parseRouteTuple(body.slice(tupleOpen, tupleClose + 1), discovery.regexExports, `server.ts ${fnName}()`));
      continue;
    }
    assert.fail(`unrecognized registration in server.ts routes (fail closed): ${el}`);
  }
  assert.ok(sawFeatureRoutes, "server.ts routes must include ...featureRoutes(...)");
  return resolved;
}

/**
 * Inspects the actual `const specs = [...]` registration table in `src/control/api/ws-upgrades.ts` (and confirms
 * `shouldUpgrade` dispatches exclusively through `specs`). Fails closed on any unrecognized spec or pattern so an
 * inline WebSocket upgrade route without a contract export cannot bypass the auth matrix.
 */
function inspectWsUpgrades(discovery: ContractDiscovery): readonly { name: string; route: RegExp }[] {
  const js = transformSync(readFileSync(wsUpgradesFile, "utf8"), { loader: "ts" }).code;
  assert.match(js, /shouldUpgrade\s*=\s*\(req\)\s*=>[\s\S]*?specs\.some\(\(s\)\s*=>\s*s\.route\.test\(/, "ws-upgrades.ts shouldUpgrade must dispatch through specs");
  const specsDecl = /\bconst specs\s*=\s*\[/.exec(js);
  assert.ok(specsDecl !== null, "could not locate `const specs = [...]` in src/control/api/ws-upgrades.ts");
  const open = specsDecl.index + specsDecl[0].length - 1;
  const close = findMatchingClose(js, open);
  const elements = splitTopLevel(js.slice(open + 1, close));
  assert.ok(elements.length > 0, "ws-upgrades.ts specs table is empty");

  const extractRouteFromObject = (objText: string, label: string): { name: string; route: RegExp } => {
    assert.ok(objText.startsWith("{") && objText.endsWith("}"), `expected UpgradeSpec object for ${label}, got: ${objText}`);
    const props = splitTopLevel(objText.slice(1, -1));
    let name: string | undefined;
    let routeExpr: string | undefined;
    for (const p of props) {
      const m = /^(name|route)\s*:\s*([\s\S]+)$/.exec(p);
      if (m === null) continue;
      if (m[1] === "name") name = m[2]!.trim().replace(/^["']|["']$/g, "");
      else routeExpr = m[2]!.trim();
    }
    assert.ok(routeExpr !== undefined, `UpgradeSpec ${label} in ws-upgrades.ts has no literal route property`);
    return { name: name ?? label, route: resolveRegexExpr(routeExpr, discovery.regexExports, `ws-upgrades.ts ${label}`) };
  };

  return elements.map((el) => {
    if (el.startsWith("{")) return extractRouteFromObject(el, "inline spec");
    if (/^[A-Za-z_$][\w$]*$/.test(el)) {
      const specDecl = new RegExp(`\\bconst ${el}\\s*=\\s*\\{`).exec(js);
      assert.ok(specDecl !== null, `could not locate UpgradeSpec ${el} in src/control/api/ws-upgrades.ts`);
      const objOpen = specDecl.index + specDecl[0].length - 1;
      const objClose = findMatchingClose(js, objOpen);
      return extractRouteFromObject(js.slice(objOpen, objClose + 1), el);
    }
    return assert.fail(`unrecognized upgrade spec in ws-upgrades.ts specs (fail closed): ${el}`);
  });
}

const upgradeProbeFor = (name: string): Probe => {
  switch (name) {
    case "attachRoute": return { label: "WS /v1/threads/{thread}/attach", kind: "ws", method: "WS", path: `/v1/threads/${t0}/attach?cols=100&rows=30`, template: "/v1/threads/{thread}/attach" };
    case "execRoute": return { label: "WS /v1/threads/{thread}/exec", kind: "ws", method: "WS", path: `/v1/threads/${t0}/exec?line=echo+hi`, template: "/v1/threads/{thread}/exec" };
    case "seedRoute": return { label: "WS /v1/threads/{thread}/seed", kind: "ws", method: "WS", path: `/v1/threads/${t0}/seed?transcript=1`, template: "/v1/threads/{thread}/seed" };
    default: throw new Error(`unmapped contract upgrade route ${name}; add a probe case in auth-matrix.test.ts`);
  }
};

/** Builds the complete solo probe list from the route registries plus edge/security/wrong-method/cross-site variants. */
async function buildProbes(): Promise<{ probes: Probe[]; discovery: ContractDiscovery }> {
  const discovery = await discoverContractRoutes();

  // 1. Every route declared in src/contract/*.ts.
  const apiProbes: Probe[] = discovery.api.map((r) => ({
    label: `${r.method} ${r.path}`,
    kind: "http",
    method: r.method,
    path: fillPath(r.path),
    ...r.method === "GET" ? {} : { body: { bogus: 1 } },
    template: r.path,
  }));

  // 2. Non-contract HTTP routes registered directly in server.ts (verified against live server.ts inspection below).
  const serverProbes: Probe[] = [
    { label: "POST /v1/join", kind: "http", method: "POST", path: "/v1/join", body: { bogus: 1 }, template: "/v1/join" },
    { label: "GET /v1/threads/{thread}/attach", kind: "http", method: "GET", path: `/v1/threads/${t0}/attach?cols=100&rows=30`, template: "/v1/threads/{thread}/attach" },
  ];

  // 3. Dashboard page routes from dashboard/contract.ts.
  const pages = dashboardProbes();

  // 4. WebSocket upgrades from src/contract/*.ts (*Route RegExps, verified against live ws-upgrades.ts inspection below).
  const wsProbes = [...discovery.regexExports.keys()].sort().map((name) => upgradeProbeFor(name));

  // 5. Query variants, wrong methods, unknown/malformed paths, local bypass, DNS rebinding, CSRF and cross-site cases.
  const variantProbes: Probe[] = [
    // Query variants (?x=1)
    { label: "GET /v1/health?x=1", kind: "http", method: "GET", path: "/v1/health?x=1" },
    { label: "GET /v1/whoami?x=1", kind: "http", method: "GET", path: "/v1/whoami?x=1" },
    { label: "POST /v1/join?x=1", kind: "http", method: "POST", path: "/v1/join?x=1", body: { bogus: 1 } },
    { label: "GET /v1/deployer/release?x=1", kind: "http", method: "GET", path: "/v1/deployer/release?x=1" },
    { label: "GET /v1/nosuch?x=1", kind: "http", method: "GET", path: "/v1/nosuch?x=1" },
    // Wrong HTTP methods (405 for admitted callers, 403 for unadmitted)
    { label: "POST /v1/health [wrong-method]", kind: "http", method: "POST", path: "/v1/health", body: {} },
    { label: "POST /v1/whoami [wrong-method]", kind: "http", method: "POST", path: "/v1/whoami", body: {} },
    { label: "GET /v1/join [wrong-method]", kind: "http", method: "GET", path: "/v1/join" },
    { label: "POST /v1/deployer/release [wrong-method]", kind: "http", method: "POST", path: "/v1/deployer/release", body: {} },
    { label: "GET /v1/deployer/report [wrong-method]", kind: "http", method: "GET", path: "/v1/deployer/report" },
    { label: "DELETE /v1/release [wrong-method]", kind: "http", method: "DELETE", path: "/v1/release", body: {} },
    { label: "PUT /v1/threads/{thread} [wrong-method]", kind: "http", method: "PUT", path: `/v1/threads/${t0}`, body: {}, template: "/v1/threads/{thread}" },
    { label: "GET /v1/threads/{thread}/archive [wrong-method]", kind: "http", method: "GET", path: `/v1/threads/${t0}/archive` },
    { label: "POST /v1/placement/{project} [wrong-method]", kind: "http", method: "POST", path: "/v1/placement/nosuch", body: {} },
    { label: "POST /v1/logins/{kind} [wrong-method]", kind: "http", method: "POST", path: "/v1/logins/claude", body: {} },
    { label: "GET /v1/logins/chatgpt/sign-in [wrong-method]", kind: "http", method: "GET", path: "/v1/logins/chatgpt/sign-in" },
    { label: "GET /v1/logins/antigravity/sign-in [wrong-method]", kind: "http", method: "GET", path: "/v1/logins/antigravity/sign-in" },
    { label: "GET /v1/logins/github/sign-in [wrong-method]", kind: "http", method: "GET", path: "/v1/logins/github/sign-in" },
    { label: "POST /v1/own [wrong-method]", kind: "http", method: "POST", path: "/v1/own", body: {}, template: "/v1/own" },
    // Unknown and malformed paths
    { label: "GET /v1/nosuch", kind: "http", method: "GET", path: "/v1/nosuch" },
    { label: "POST /v1/nosuch", kind: "http", method: "POST", path: "/v1/nosuch", body: {} },
    { label: "GET /v1/deployer/nosuch", kind: "http", method: "GET", path: "/v1/deployer/nosuch" },
    { label: "POST /v1/deployer/nosuch", kind: "http", method: "POST", path: "/v1/deployer/nosuch", body: {} },
    { label: "GET /v1/%zz [bad-path]", kind: "http", method: "GET", path: "/v1/%zz" },
    // Localhost /v1/health bypass and path-spoofing checks
    { label: "GET /v1/health [local]", kind: "http", method: "GET", path: "/v1/health", local: true },
    { label: "GET /v1/health?x=1 [local]", kind: "http", method: "GET", path: "/v1/health?x=1", local: true },
    { label: "GET /v1/health [local, host=evil]", kind: "http", method: "GET", path: "/v1/health", headers: { host: "evil.example" }, local: true },
    { label: "GET /v1/%68ealth [local, host=evil]", kind: "http", method: "GET", path: "/v1/%68ealth", headers: { host: "evil.example" }, local: true },
    { label: "GET /v1/health#x [local, host=evil]", kind: "http", method: "GET", path: "/v1/health#x", headers: { host: "evil.example" }, local: true },
    // DNS rebinding (foreign Host header)
    { label: "GET /v1/projects [host=evil]", kind: "http", method: "GET", path: "/v1/projects", headers: { host: "evil.example" } },
    { label: "GET /v1/whoami [host=evil]", kind: "http", method: "GET", path: "/v1/whoami", headers: { host: "evil.example" } },
    // Cross-site browser guards (Sec-Fetch-Site / Origin) and CSRF non-JSON guard
    { label: "GET /v1/threads [cross-site]", kind: "http", method: "GET", path: "/v1/threads", headers: { "sec-fetch-site": "cross-site" } },
    { label: "GET /v1/projects [same-site]", kind: "http", method: "GET", path: "/v1/projects", headers: { "sec-fetch-site": "same-site" } },
    { label: "POST /v1/threads [origin=evil]", kind: "http", method: "POST", path: "/v1/threads", body: { bogus: 1 }, headers: { origin: "http://evil.example" } },
    { label: "GET / [cross-site, navigate]", kind: "http", method: "GET", path: "/", headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } },
    { label: "GET / [cross-site, iframe]", kind: "http", method: "GET", path: "/", headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" } },
    { label: "WS /v1/threads/{thread}/attach [origin=evil]", kind: "ws", method: "WS", path: `/v1/threads/${t0}/attach?cols=100&rows=30`, headers: { origin: "http://evil.example" } },
    { label: "POST /v1/threads [no-json]", kind: "http", method: "POST", path: "/v1/threads" },
  ];

  return { probes: [...apiProbes, ...serverProbes, ...pages, ...wsProbes, ...variantProbes], discovery };
}

/** Sends one HTTP request from 127.0.0.2 (another machine) or 127.0.0.1 (local) and returns its status + refusal code. */
function sendHttp(port: number, method: string, path: string, body: unknown, headers: Record<string, string>, local: boolean): Promise<{ status: number; code: string | null; json: unknown }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port, method, path, agent: false, ...local ? {} : { localAddress: "127.0.0.2" },
      headers: { host: `127.0.0.1:${port}`, ...payload === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }, ...headers },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      const isJson = res.headers["content-type"] === "application/json";
      res.on("end", () => {
        const parsed = isJson && text !== "" ? JSON.parse(text) as { code?: string | null } : null;
        resolve({ status: res.statusCode!, code: typeof parsed?.code === "string" ? parsed.code : null, json: parsed });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

async function runProbe(port: number, probe: Probe, authHeaders: Record<string, string>): Promise<Decision> {
  const headers = { ...authHeaders, ...probe.headers };
  if (probe.kind === "ws") {
    const res = await attachTo(port, probe.path, headers);
    assert.ok("status" in res, `${probe.label} should not open a socket without a running pylon`);
    const code = typeof res.body?.code === "string" ? res.body.code : null;
    return classify(res.status, code);
  }
  const { status, code } = await sendHttp(port, probe.method, probe.path, probe.body, headers, probe.local === true);
  return classify(status, code);
}

function formatTable(header: string, cols: readonly string[], rows: readonly { label: string; cells: readonly Decision[] }[]): string[] {
  const labelWidth = Math.max(header.length, ...rows.map((r) => r.label.length));
  const colWidth = 8;
  const line = (label: string, values: readonly string[]) =>
    `${label.padEnd(labelWidth)} | ${values.map((v) => v.padEnd(colWidth)).join(" | ")}`.trimEnd();
  return [
    line(header, cols),
    `${"-".repeat(labelWidth)}-+-${cols.map(() => "-".repeat(colWidth)).join("-+-")}`,
    ...rows.map((r) => line(r.label, r.cells)),
  ];
}

test("every route in featureRoutes, src/contract/, server.ts and ws-upgrades.ts is exercised by the auth matrix", async () => {
  const { probes, discovery } = await buildProbes();
  const httpProbes = probes.filter((p) => p.kind === "http");
  const wsProbes = probes.filter((p) => p.kind === "ws");

  // 1. 100% of HTTP routes registered in server.ts (including expanded featureRoutes()) must be exercised.
  const allServerRoutes = inspectServerRoutes(discovery);
  const unexercisedHttp = allServerRoutes.filter(([method, regex]) =>
    !httpProbes.some((p) => p.method === method && pathOf(p.path) !== null && regex.test(pathOf(p.path)!)));
  assert.deepEqual(
    unexercisedHttp.map(([method, regex]) => `${method} ${regex}`),
    [],
    "every registered HTTP route in server.ts and featureRoutes() must be exercised by the auth matrix",
  );

  // 2. Every contract ApiRoute is backed by an actual registered route in server.ts / featureRoutes().
  const orphanContract = discovery.api.filter((r) => {
    const filled = pathOf(fillPath(r.path))!;
    return !allServerRoutes.some(([m, regex]) => m === r.method && regex.test(filled));
  });
  assert.deepEqual(orphanContract, [], "every src/contract/ ApiRoute must match a registered server route");

  // 3. 100% of WebSocket upgrade specs registered in ws-upgrades.ts must be exercised.
  const actualUpgrades = inspectWsUpgrades(discovery);
  const unexercisedWs = actualUpgrades.filter(({ route }) =>
    !wsProbes.some((p) => pathOf(p.path) !== null && route.test(pathOf(p.path)!)));
  assert.deepEqual(
    unexercisedWs.map(({ name, route }) => `${name} ${route}`),
    [],
    "every WebSocket upgrade registered in ws-upgrades.ts must be exercised by the auth matrix",
  );
});

test("each caller gets the allow, deny or 404 decision auth-matrix.txt records for every route", async (t) => {
  const { probes } = await buildProbes();
  const s = await testApi(t, {
    deployment: { self: firebat, deployers: new Set([laptop, firebat]), keys: { [firebat]: tokenDigest("firebat-token"), [bench]: tokenDigest("bench-token") } },
  });
  s.registry.nodes.upsertNode({ name: "rj-bench" as NodeName, tailnetHost: "rj-bench.tail.ts.net", tailnetNodeId: bench });

  const soloRows: { label: string; cells: Decision[] }[] = probes.map((p) => ({ label: p.label, cells: [] }));
  for (const { id, token } of callers) {
    s.callAs(id);
    const authorization: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` };
    for (let i = 0; i < probes.length; i++) {
      soloRows[i]!.cells.push(await runProbe(s.port, probes[i]!, authorization));
    }
  }

  const sharedRows = await sharedMatrix(t, probes);
  const text = [
    "# Auth decision matrix (derived from src/contract/, featureRoutes(), server.ts and ws-upgrades.ts).",
    "# Decisions: allow | deny:401 | deny:403 | deny:415 | 404 | 405.",
    "# Solo columns: depl=deployer, pers=person, ctrl=control-node, c-no=control-node-without-key, rep=reporter, r-bad=reporter-wrong-key, n-no=node-without-key, strg=stranger, unnm=unnamed.",
    ...formatTable("SOLO ROUTE", callers.map((c) => c.col), soloRows),
    "",
    "# Shared install: engineer acting on admin's thread & admin acting on engineer's thread (plus project/own/people routes).",
    ...formatTable("SHARED ROUTE", ["engineer", "admin"], sharedRows),
    "",
  ].join("\n");

  if (update) return void await writeFile(matrixFile, text);
  const expected = await readFile(matrixFile, "utf8");
  if (text !== expected) {
    const actualLines = text.split("\n");
    const expectedLines = expected.split("\n");
    const diffs = [];
    for (let i = 0; i < Math.max(actualLines.length, expectedLines.length); i++) {
      if (actualLines[i] !== expectedLines[i]) diffs.push(`line ${i + 1}:\n  expected: ${expectedLines[i] ?? "<missing>"}\n  actual:   ${actualLines[i] ?? "<missing>"}`);
    }
    assert.fail(`auth-matrix.txt decisions changed (${diffs.length} line(s)):\n${diffs.slice(0, 15).join("\n")}`);
  }
});

test("GET /v1/whoami reports exact role flags for every caller kind", async (t) => {
  const s = await testApi(t, {
    deployment: { self: firebat, deployers: new Set([laptop, firebat]), keys: { [firebat]: tokenDigest("firebat-token"), [bench]: tokenDigest("bench-token") } },
  });
  s.registry.nodes.upsertNode({ name: "rj-bench" as NodeName, tailnetHost: "rj-bench.tail.ts.net", tailnetNodeId: bench });
  const expected: Record<string, unknown> = {
    deployer: { node: laptop, allowed: true, person: true, deployer: true, login: null },
    person: { node: phone, allowed: true, person: true, deployer: false, login: null },
    "control-node": { node: firebat, allowed: true, person: false, deployer: false, login: null },
    "control-node-without-key": { node: firebat, allowed: true, person: false, deployer: false, login: null },
    reporter: { node: bench, allowed: false, person: false, deployer: false, login: null },
    "reporter-wrong-key": { node: bench, allowed: false, person: false, deployer: false, login: null },
    "node-without-key": { node: bench, allowed: false, person: false, deployer: false, login: null },
    stranger: { node: "nSTRANGER", allowed: false, person: false, deployer: false, login: null },
  };
  for (const { who, id, token } of callers) {
    s.callAs(id);
    const auth: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` };
    const reply = await sendHttp(s.port, "GET", "/v1/whoami", undefined, auth, false);
    if (id === null) {
      assert.equal(reply.status, 403, "unnamed caller is refused on /v1/whoami");
    } else {
      assert.equal(reply.status, 200, `${who} reaches /v1/whoami`);
      assert.deepEqual(reply.json, expected[who], `${who} whoami flags`);
    }
  }
});

/**
 * On a shared install, exercises every discovered mutating/owner thread route, WS upgrade, project mutation, and
 * own/people route as an engineer against the admin's thread and as the admin against the engineer's thread.
 */
async function sharedMatrix(t: Parameters<typeof testApi>[0], soloProbes: readonly Probe[]): Promise<{ label: string; cells: Decision[] }[]> {
  let caller = callerOfAnswer(tailnet.alice);
  const s = await testApi(t, { people: twoPeople, allowed: new Set(), whois: async () => caller });
  await seedApi(s, sharedProject);
  const owned = { alice: (await s.call("POST", "/v1/threads", { project: "acme", claude: "alice's" })).body.id as string, bob: "" };
  caller = callerOfAnswer(tailnet.bob);
  owned.bob = (await s.call("POST", "/v1/threads", { project: "acme", claude: "bob's" })).body.id as string;

  const isSharedTarget = (p: Probe) =>
    p.template !== undefined && (
      (p.kind === "ws")
      || (p.template === "/v1/threads/{thread}/attach")
      || (p.method !== "GET" && (p.template.startsWith("/v1/threads/{thread}") || p.template.startsWith("/v1/projects")))
      || p.template.startsWith("/v1/own")
      || p.template.startsWith("/v1/people")
    );
  const selected = soloProbes.filter(isSharedTarget);
  // Put archive and delete last so mutating thread lifecycle does not disturb earlier probes on the same thread.
  const tail = (p: Probe) => p.method === "DELETE" && p.template === "/v1/threads/{thread}" ? 2 : p.template === "/v1/threads/{thread}/archive" ? 1 : 0;
  const ordered = [...selected].sort((a, b) => tail(a) - tail(b));

  const rows: { label: string; cells: Decision[] }[] = ordered.map((p) => ({
    label: p.label.replaceAll("{thread}", "{other}"),
    cells: [],
  }));
  for (const [who, other] of [["engineer", "alice"], ["admin", "bob"]] as const) {
    caller = callerOfAnswer(who === "engineer" ? tailnet.bob : tailnet.alice);
    const id = owned[other];
    for (let i = 0; i < ordered.length; i++) {
      const p = ordered[i]!;
      const probe: Probe = { ...p, path: p.path.replace(t0, id), local: true };
      rows[i]!.cells.push(await runProbe(s.port, probe, {}));
    }
  }
  return rows;
}
