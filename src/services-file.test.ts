import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import type { VM } from "@earendil-works/gondolin";
import { z } from "zod";
import { actionSchema } from "./pylon-vm/contracts.ts";
import { vmGuest } from "./pylon-vm/guest.ts";
import { GuestServices } from "./pylon-vm/services.ts";
import { parseServicesFile, serviceDecl, type ParsesTo } from "./services-file.ts";

const usageExample = `
services:
  api:
    command: pnpm --filter api dev --port $PORT
    cwd: apps/api
    health: /healthz
    preview: { title: API }
  web:
    command: pnpm --filter web dev --port $PORT --host 127.0.0.1
    cwd: apps/web
    health: /
    preview: true
    env:
      API_URL: \${services.api.publicURL}
`;

test("parseServicesFile accepts the usage example as written, adding no defaults", () => {
  assert.deepEqual(parseServicesFile(usageExample), {
    services: {
      api: { command: "pnpm --filter api dev --port $PORT", cwd: "apps/api", health: "/healthz", preview: { title: "API" } },
      web: { command: "pnpm --filter web dev --port $PORT --host 127.0.0.1", cwd: "apps/web", health: "/", preview: true, env: { API_URL: "${services.api.publicURL}" } },
    },
  });
});

test("parseServicesFile accepts preview links, a fixed port and the remaining fields", () => {
  const file = parseServicesFile(`
services:
  docs:
    command: mkdocs serve
    port: 8000
    health: process
    platforms: [linux]
    timeoutMs: 60000
    previews:
      - { url: /, title: Home }
      - folder: Guides
        links: [{ url: "https://example.com/a", title: A, description: first }]
  worker:
    command: node worker.js
    env: { DOCS: "see \${services.docs.publicURL}/guides" }
`);
  assert.equal(file.services.docs!.port, 8000);
  assert.equal(file.services.worker!.env!.DOCS, "see ${services.docs.publicURL}/guides");
});

const rejects: Record<string, [yaml: string, message: RegExp]> = {
  "duplicate keys": ["services:\n  a: { command: x }\n  a: { command: y }\n", /unique/i],
  "an alias bomb": [
    "a: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\nc: [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nservices: {}\n",
    /alias/i,
  ],
  "an unknown top-level key": ["version: 1\nservices: {}\n", /version/],
  "an unknown service field": ["services:\n  a: { command: x, review: false }\n", /review/],
  "a missing command": ["services:\n  a: { cwd: . }\n", /command/],
  "a bad service name": ["services:\n  Web: { command: x }\n", /Web/],
  "an absolute cwd": ["services:\n  a: { command: x, cwd: /etc }\n", /inside the repo/],
  "a cwd that leaves the repo": ["services:\n  a: { command: x, cwd: apps/../../x }\n", /inside the repo/],
  "a health path without a slash": ["services:\n  a: { command: x, health: healthz }\n", /health/],
  "a preview URL that is neither a path nor http(s)": ["services:\n  a: { command: x, preview: { url: 'ftp://h/' } }\n", /http/],
  "duplicate preview folders": ["services:\n  a:\n    command: x\n    previews: [{ folder: F, links: [{ url: /, title: t }] }, { folder: F, links: [{ url: /, title: t }] }]\n", /unique/],
  "PORT in env": ["services:\n  a: { command: x, env: { PORT: '1' } }\n", /PORT is managed/],
  "PUBLIC_URL in env": ["services:\n  a: { command: x, env: { PUBLIC_URL: u } }\n", /PUBLIC_URL is managed/],
  "a NEXUS_ name in env": ["services:\n  a: { command: x, env: { NEXUS_THREAD_ID: t } }\n", /NEXUS_THREAD_ID is managed/],
  "a fixed port that is Nexus's own": ["services:\n  a: { command: x, port: 750 }\n", /is Nexus's own: sshd's 22, or the preview relay's 700 to 799/],
  "duplicate fixed ports": ["services:\n  a: { command: x, port: 3000 }\n  b: { command: y, port: 3000 }\n", /port 3000 is also fixed by a/],
  "a reference to an unknown service": ["services:\n  a: { command: x, env: { U: '${services.b.publicURL}' } }\n", /names b, which is not a declared service with a preview/],
  "a reference to a service without a preview": ["services:\n  a: { command: x, env: { U: '${services.b.publicURL}' } }\n  b: { command: y }\n", /names b/],
  "a misspelled reference": ["services:\n  a: { command: x, env: { U: '${services.b.publicUrl}' } }\n  b: { command: y, preview: true }\n", /is not a whole \$\{services.<name>.publicURL\} reference/],
  "a reference cycle": [
    "services:\n  a: { command: x, preview: true, env: { U: '${services.b.publicURL}' } }\n  b: { command: y, preview: true, env: { U: '${services.a.publicURL}' } }\n",
    /cycle: a -> b -> a/,
  ],
  "an unterminated reference": ["services:\n  a: { command: x, preview: true }\n  b: { command: y, env: { U: '${services.a.publicURL' } }\n", /is not a whole/],
  "service keys that collapse to one string": ["services:\n  1: { command: a }\n  '1': { command: b }\n", /key 1 is not a string/],
  "an env key that is not a string": ["services:\n  a: { command: x, env: { true: y } }\n", /key true is not a string/],
  "a file over 1 MiB": [`services: {}\n#${"x".repeat(1_048_576)}\n`, /larger than 1048576 bytes/],
  "a self reference": ["services:\n  a: { command: x, preview: true, env: { U: '${services.a.publicURL}' } }\n", /cycle: a -> a/],
  "an empty file": ["", /services/],
};

for (const [name, [yaml, message]] of Object.entries(rejects)) {
  test(`parseServicesFile rejects ${name}`, () => {
    assert.throws(() => parseServicesFile(yaml), message);
  });
}

test("parseServicesFile accepts a reference chain that is not a cycle", () => {
  const file = parseServicesFile(
    "services:\n  a: { command: x, preview: true }\n  b: { command: y, preview: true, env: { A: '${services.a.publicURL}' } }\n  c: { command: z, env: { A: '${services.a.publicURL}', B: '${services.b.publicURL}' } }\n",
  );
  assert.deepEqual(Object.keys(file.services), ["a", "b", "c"]);
});

/**
 * A guest whose only file is `yaml`. Every command it is asked to run succeeds, every port answers, each free port
 * asked for is the next from 41000, and its preview relay applies each map as it is written.
 */
function guestWith(yaml: string): VM {
  let nextPort = 41000;
  let relayStatus = "";
  return {
    async enableIngress() {
      return { url: "http://127.0.0.1:9/" };
    },
    setIngressRoutes() {},
    async exec(argv: string[], options: { stdout: Writable }) {
      if (argv[0] === "stat") return { exitCode: 0, stdout: `${Buffer.byteLength(yaml)} 1 0\n`, stderr: "" };
      // execute (src/pylon-vm/guest.ts) runs python3 -S -c <watchdog> <command> <timeout>.
      const command = argv[4]!;
      const map = /relays\.json\.new' && mv /.test(command) ? /printf '%s' '([^']*)'/.exec(command) : null;
      if (map) {
        const { generation, relays } = JSON.parse(map[1]!);
        relayStatus = JSON.stringify({ generation, bound: relays, failed: {} });
      }
      if (command.startsWith("cat ") && command.includes("relay-status.json")) options.stdout.write(relayStatus);
      else if (command.includes("connect_ex")) options.stdout.write("True\n");
      else if (command.includes("getsockname")) options.stdout.write(`${nextPort++}\n`);
      return { exitCode: 0, stderr: JSON.stringify({ state: "exited", exitCode: 0 }) };
    },
    fs: {
      async readFile(path: string) {
        if (path.endsWith("/relay-status.json")) return Buffer.from(relayStatus);
        return Buffer.from(yaml);
      },
      async writeFile() {},
    },
  } as unknown as VM;
}
/** The pylon's own path for the file: the `ensure` its supervisor runs on every boot. */
async function backendAccepts(yaml: string): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "nexus-services-"));
  const services = new GuestServices(vmGuest(guestWith(yaml)), dir, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "user", { a: "https://a.example/" });
  try {
    await services.operate("ensure");
    return true;
  } catch {
    return false;
  } finally {
    await services.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const nexusAccepts = (yaml: string): boolean => {
  try {
    parseServicesFile(yaml);
    return true;
  } catch {
    return false;
  }
};

const svc = (fields: string): string => `services:\n  a: { command: x, ${fields} }\n`;
const agreement: [name: string, yaml: string][] = [
  ["the usage example", usageExample],
  ["preview links and every optional field", "services:\n  a:\n    command: x\n    cwd: apps/a\n    port: 3000\n    health: process\n    platforms: [linux, darwin]\n    timeoutMs: 100\n    preview: { url: 'https://example.com/', title: A, description: d }\n    previews: [{ url: /, title: Home }, { folder: F, links: [{ url: /x, title: X }] }]\n"],
  ["AMP_THREAD_ID in env", svc("env: { AMP_THREAD_ID: t }")],
  ["$AMP_USER_EMAIL in a preview url", svc("preview: { url: '/u/$AMP_USER_EMAIL' }")],
  ["$AMP_USER_EMAIL in a preview title", svc("preview: { title: '$AMP_USER_EMAIL' }")],
  ["$AMP_USER_EMAIL in a preview description", svc("preview: { description: 'for $AMP_USER_EMAIL' }")],
  ["$AMP_USER_EMAIL in a link url", svc("previews: [{ url: '/$AMP_USER_EMAIL', title: t }]")],
  ["$AMP_USER_EMAIL in a link title", svc("previews: [{ url: /, title: '$AMP_USER_EMAIL' }]")],
  ["$AMP_USER_EMAIL in a link description", svc("previews: [{ url: /, title: t, description: '$AMP_USER_EMAIL' }]")],
  ["PORT in env", svc("env: { PORT: '1' }")],
  ["PUBLIC_URL in env", svc("env: { PUBLIC_URL: u }")],
  ["a bad env name", svc("env: { 1A: u }")],
  ["duplicate fixed ports", "services:\n  a: { command: x, port: 3000 }\n  b: { command: y, port: 3000 }\n"],
  ["duplicate keys", "services:\n  a: { command: x }\n  a: { command: y }\n"],
  ["an alias bomb", "a: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\nc: [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nservices: {}\n"],
  ["a file over 1 MiB", `services: {}\n#${"x".repeat(1_048_576)}\n`],
  ["an empty file", ""],
  ["an unknown service field", svc("restart: always")],
  ["a bad service name", "services:\n  Web: { command: x }\n"],
  ["an empty command", svc("cwd: .").replace("command: x", "command: ''")],
  ["port 0", svc("port: 0")],
  ["a fractional port", svc("port: 80.5")],
  ["a health path without a slash", svc("health: healthz")],
  ["an ftp preview url", svc("preview: { url: 'ftp://h/' }")],
  ["a protocol-relative preview url", svc("preview: { url: '//h/' }")],
  ["an empty link title", svc("previews: [{ url: /, title: '' }]")],
  ["a folder without links", svc("previews: [{ folder: F, links: [] }]")],
  ["duplicate folders", svc("previews: [{ folder: F, links: [{ url: /, title: t }] }, { folder: F, links: [{ url: /, title: t }] }]")],
  ["no platforms", svc("platforms: []")],
  ["an unknown platform", svc("platforms: [windows]")],
  ["a timeout under 100 ms", svc("timeoutMs: 50")],
  ["a timeout over 2 minutes", svc("timeoutMs: 120001")],
  ["a NEXUS_ name in env", svc("env: { NEXUS_NODE: n }")],
  ["a NEXUS_ name Nexus does not set in env", svc("env: { NEXUS_FOO: n }")],
  ["an absolute cwd", svc("cwd: /etc")],
  ["a cwd that leaves the repo", svc("cwd: ../x")],
  ["an empty preview title", svc("preview: { title: '' }")],
  ["review: false", svc("review: false")],
  ["a top-level version", "version: 1\nservices: {}\n"],
  ["a top-level setup", "setup: [make]\nservices: {}\n"],
  ["a reference to a service without a preview", "services:\n  a: { command: x }\n  b: { command: y, env: { U: '${services.a.publicURL}' } }\n"],
  ["an unterminated reference", "services:\n  a: { command: x, preview: true }\n  b: { command: y, env: { U: '${services.a.publicURL' } }\n"],
  ["a reference cycle", "services:\n  a: { command: x, preview: true, env: { U: '${services.a.publicURL}' } }\n"],
  ["service keys that collapse to one string", "services:\n  1: { command: a }\n  '1': { command: b }\n"],
];

test("parseServicesFile and the pylon's supervisor accept exactly the same files", async () => {
  const disagreements: string[] = [];
  for (const [name, yaml] of agreement) if (nexusAccepts(yaml) !== await backendAccepts(yaml)) disagreements.push(name);
  assert.deepEqual(disagreements, []);
});

test("the in-pylon API's serviceDecl and the controller's service-start accept exactly the same services", () => {
  const decls: [name: string, decl: Record<string, unknown>][] = [
    ["a plain service", { command: "x", cwd: "apps/a", preview: { title: "A" } }],
    ["PORT in env", { command: "x", env: { PORT: "1" } }],
    ["a NEXUS_ name in env", { command: "x", env: { NEXUS_NODE: "n" } }],
    ["an absolute cwd", { command: "x", cwd: "/etc" }],
    ["a cwd that leaves the repo", { command: "x", cwd: "../x" }],
    ["an empty preview title", { command: "x", preview: { title: "" } }],
    ["review: false", { command: "x", review: false }],
  ];
  const disagreements = decls.flatMap(([name, decl]) =>
    serviceDecl.safeParse(decl).success === actionSchema.safeParse({ action: "service-start", name: "pylon-1", service: "a", ...decl }).success ? [] : [name]);
  assert.deepEqual(disagreements, []);
});

test("a schema and an interface that differ by one field fail the typecheck's ParsesTo check (type-only: checked by tsc, not node --test)", () => {
  const link = z.strictObject({ url: z.string(), title: z.string(), description: z.string().optional() });
  true satisfies ParsesTo<typeof link, { url: string; title: string; description?: string }>;
  // @ts-expect-error the interface lacks the schema's optional description
  true satisfies ParsesTo<typeof link, { url: string; title: string }>;
  // @ts-expect-error the interface requires what the schema leaves optional
  true satisfies ParsesTo<typeof link, { url: string; title: string; description: string }>;
});
