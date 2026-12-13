import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { connect, createServer as createNetServer, type AddressInfo } from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { isBundleId, type LiveHash, type NodeName, type PortableArtifactId, type PylonId, type TailnetNodeId } from "../foundation/ids.ts";
import type { HashedManifest } from "./images.ts";
import { encodeSubmitReply, parseJobEnvelope, parseSubmitReply } from "./jobs.ts";
import { brokenCauses, maxPreviewDescriptionLength, maxPreviewTitleLength, parseProbeEvent, probeContract, type BrokenCause } from "./observations.ts";
import {
  closeSessionOutcomes, interruptWorkerOutcomes, needsHarnesses, parseCommandBody, parsePylonCommand, parsePylonCommandValue, sendWorkerOutcomes, type CloseSessionOutcome, type InterruptWorkerOutcome,
  type PylonCommand, type SendWorkerOutcome,
} from "./commands.ts";
import { notAnswering, parseStreamRequest } from "./streams.ts";
import { probeErrorCodes, ProbeHttpError, verifyPeer, type ProbeError } from "./http.ts";
import { artifactHeaders, artifactResponse, fetchArtifact, parseArtifactManifest } from "./artifacts.ts";
import { connectProbe } from "./client.ts";
import { withBuiltIns } from "./harnesses.ts";
import { harnessDefinitionsSchema } from "./agent-kinds.ts";
import { deadPort, runningPylon, stoppedPylon, testCapacity, testImage, testObservation } from "../test-support/kit.ts";
import { allSpecifiers } from "../test-support/specifiers.ts";

const node = "test-node";
const pylonId = "pylon-th-1";
const image = "img-abc123";
const template = "tpl-def456";
const hex = "ab".repeat(32);
const unknown = { zzUnknown: { from: "a newer peer" } };
const boot = (source: unknown, repo: unknown) => ({
  pylonId, image, source, repo, resources: { cpus: 2, memoryGiB: 4, diskGiB: 20 }, network: { allowedHosts: [], secrets: [] }, dotfiles: { repo: "https://example.com/d.git", ref: "main" },
});
const clone = { kind: "clone", url: "https://github.com/acme/app.git", checkout: { branch: "main", commit: "c0ffee" } };
const live = { previews: [], overlay: [] };
const spawn = { kind: "spawn", pylonId, boot: boot({ kind: "fresh", preSetup: null }, clone), live, liveHash: "hash-1" };
const initialSession = { harness: "claude-code", title: "worker", resume: "6f1c2a9e-3b7d-4e05-8c21-9d4b7a1e5f30", prompt: "fix it", model: "claude-opus-5-5" };
const jobs = [
  spawn,
  { ...spawn, initialSession },
  { ...spawn, initialSession: { harness: "claude-code", title: "worker", resume: "s-1", prompt: "go" } },
  { kind: "spawn", pylonId, boot: { ...boot({ kind: "fresh", preSetup: "apt-get install -y jq" }, { kind: "empty", branch: "main" }), ...unknown }, live: { ...live, ...unknown }, liveHash: "h", relaunch: false },
  { kind: "spawn", pylonId, boot: boot({ kind: "template", template, ...unknown }, { ...clone, ...unknown }), live, liveHash: "h" },
  { kind: "spawn", pylonId, boot: boot({ kind: "resume", checkpoint: "ckpt-1" }, { kind: "empty", branch: "main" }), live, liveHash: "h" },
  { kind: "pause", pylonId, checkpoint: "ckpt-abc" },
  { kind: "delete", pylonId, ...unknown },
  { kind: "build-image", image, recipe: { pins: { node: "24" } } },
  { kind: "build-template", template, inputs: {} },
  { kind: "fetch-artifact", artifact: image, from: "rj-firebat", sha256: hex },
  { kind: "fetch-artifact", artifact: template, from: "rj-firebat", sha256: hex },
  { kind: "fetch-artifact", artifact: "ckpt-abc", from: "rj-firebat", sha256: hex },
  { kind: "drop-artifact", artifact: image },
  { kind: "drop-artifact", artifact: template },
  { kind: "spawn", pylonId, boot: { ...boot({ kind: "fresh", preSetup: null }, clone), network: { allowedHosts: [], secrets: [], defaultBranch: "trunk" } }, live, liveHash: "h" },
];
const envelope = (job: unknown) => ({ jobId: "job-1", node, issuedAt: "2027-01-01T00:00:00Z", notAfter: "2027-01-01T00:00:30Z", job });

test("a probe takes an envelope of every job kind as it was sent, with the fields it does not know", () => {
  for (const job of jobs) assert.deepEqual(parseJobEnvelope(JSON.stringify(envelope(job))), envelope(job));
  assert.deepEqual(parseJobEnvelope(JSON.stringify({ ...envelope(jobs[5]), ...unknown })), { ...envelope(jobs[5]), ...unknown });
});

test("a probe refuses an envelope that fails any check of its fields", () => {
  const without = (value: object, key: string) => Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
  const bad: unknown[] = [
    null, [], "x",
    { ...envelope(spawn), issuedAt: "yesterday" }, { ...envelope(spawn), notAfter: 1 }, { ...envelope(spawn), jobId: "" }, without(envelope(spawn), "node"), { ...envelope(spawn), job: [] },
    ...["auto", "Rj-firebat", "rj.firebat", "-rj", ""].map((name) => ({ ...envelope(spawn), node: name })),
    ...[
      { ...spawn, pylonId: "" }, { ...spawn, boot: { ...spawn.boot, pylonId: "pylon-other" } }, { ...spawn, boot: { ...spawn.boot, image: "img-ABC" } },
      { ...spawn, boot: { ...spawn.boot, image: `img-${"a".repeat(41)}` } }, { ...spawn, boot: { ...spawn.boot, source: { kind: "snapshot" } } },
      { ...spawn, boot: { ...spawn.boot, source: { kind: "template", template: image } } }, { ...spawn, boot: { ...spawn.boot, source: { kind: "fresh" } } },
      { ...spawn, boot: { ...spawn.boot, source: { kind: "fresh", preSetup: "" } } }, { ...spawn, boot: { ...spawn.boot, repo: { url: clone.url, checkout: clone.checkout } } },
      { ...spawn, boot: { ...spawn.boot, repo: { kind: "fork" } } }, { ...spawn, boot: { ...spawn.boot, repo: { kind: "clone", url: clone.url, checkout: { branch: "main" } } } },
      { ...spawn, boot: { ...spawn.boot, repo: { kind: "empty", branch: "" } } }, { ...spawn, live: { previews: [] } }, { ...spawn, live: { previews: {}, overlay: [] } },
      { ...spawn, boot: { ...spawn.boot, network: { allowedHosts: [], secrets: [], defaultBranch: "" } } },
      without(spawn, "liveHash"), { ...spawn, relaunch: true }, { ...spawn, relaunch: null },
      { ...spawn, initialSession: { ...initialSession, harness: "pi" } },
      { ...spawn, initialSession: { ...initialSession, title: "" } },
      { ...spawn, initialSession: { ...initialSession, resume: "bad session!" } },
      { ...spawn, initialSession: { ...initialSession, prompt: "" } },
      { ...spawn, initialSession: { ...initialSession, model: "" } },
      { kind: "pause", pylonId, checkpoint: "abc" }, { kind: "pause", checkpoint: "ckpt-1" }, { kind: "delete", pylonId: 1 },
      { kind: "build-image", image: template, recipe: {} }, { kind: "build-image", image, recipe: [] }, { kind: "build-template", template: image, inputs: {} }, { kind: "build-template", template },
      { kind: "fetch-artifact", artifact: pylonId, from: "n", sha256: hex }, { kind: "fetch-artifact", artifact: image, sha256: hex }, { kind: "fetch-artifact", artifact: image, from: "n", sha256: hex.toUpperCase() },
      ...["auto", "Rj-firebat", "rj.firebat", "-rj"].map((from) => ({ kind: "fetch-artifact", artifact: image, from, sha256: hex })),
      { kind: "drop-artifact", artifact: "ckpt-abc" }, { kind: "migrate", pylonId }, { pylonId },
    ].map(envelope),
  ];
  for (const value of bad) assert.throws(() => parseJobEnvelope(JSON.stringify(value)), Error, JSON.stringify(value));
  assert.throws(() => parseJobEnvelope("{"), Error);
});

test("a bad request's message names each wrong field from the top of the payload, and what is wrong with it", () => {
  const { jobId: _, ...noJobId } = envelope({ kind: "migrate", pylonId });
  assert.throws(() => parseJobEnvelope(JSON.stringify(noJobId)), {
    message: "envelope.jobId: Invalid input: expected string, received undefined; envelope.job.kind: Invalid discriminator value. Expected 'spawn' | 'pause' | 'delete' | 'build-image' | 'build-template' | 'fetch-artifact' | 'drop-artifact'",
  });
  assert.throws(() => parseJobEnvelope(JSON.stringify(envelope({ ...spawn, boot: { ...spawn.boot, image: "img-ABC" } }))), { message: "envelope.job.boot.image: expected an image ID" });
  assert.throws(() => parsePylonCommand(JSON.stringify({ kind: "exec", argv: ["ls", 1], cwd: "home", timeoutMs: 60_001 })), {
    message: "command.argv[1]: Invalid input: expected string, received number; command.cwd: expected an absolute path; command.timeoutMs: Too big: expected number to be <=60000",
  });
  assert.throws(() => parsePylonCommand(JSON.stringify({ kind: "send-worker", session: "s-1", text: "a\tb" })), { message: /^command\.text: .*Replace tabs with spaces/ });
  assert.throws(() => parsePylonCommand("[]"), { message: "command: Invalid input: expected object, received array" });
  assert.throws(() => parsePylonCommand("not json"), { message: /^command: Unexpected token/ });
  const stream = (request: unknown) => new URL(`/v1/pylons/${pylonId}/stream?request=${encodeURIComponent(JSON.stringify(request))}`, "http://probe");
  assert.throws(() => parseStreamRequest("nexus-stream", stream({ argv: [] })), { message: "request.argv: Too small: expected array to have >=1 items" });
});

test("a job error code or a harness is one Nexus names, not any key an object holds", () => {
  const status = { jobId: "job-1", subject: image, kind: "build-image", state: "failed", finishedAt: "2027-01-01T00:00:00Z", message: "m", logTail: "" };
  for (const code of ["toString", "constructor", "__proto__"]) {
    assert.throws(() => parseProbeEvent(JSON.stringify({ type: "job", status: { ...status, code } })), { message: /^event\.status\.code: Invalid option/ });
  }
  assert.throws(() => parsePylonCommand(JSON.stringify({ kind: "open-session", harness: "toString", title: "x" })), { message: /^command\.harness: / });
});

test("a probe names the harness field a session open or close fails on, and why", () => {
  const messages = [
    { kind: "open-session", harness: "nosuchagent", title: "x" },
    { kind: "open-session", harness: "constructor", title: "x" },
    { kind: "open-session", harness: "pi", title: "x", model: "m" },
    { kind: "open-session", harness: "pi", title: "x", prompt: "p" },
    { kind: "open-session", harness: "shell", title: "x", model: "m" },
    { kind: "open-session", harness: "shell", title: "x", resume: "s" },
    { kind: "close-session", terminal: "t1", session: { harness: "No Such Agent", harnessSessionId: null, title: null } },
  ].map((command) => {
    try {
      parsePylonCommand(JSON.stringify(command));
    } catch (err) {
      return (err as Error).message;
    }
    return assert.fail(`${JSON.stringify(command)} was taken`);
  });
  assert.deepEqual(messages, [
    'command.harness: no harness is named "nosuchagent". The harnesses are claude-code, pi, codex, antigravity, shell',
    'command.harness: no harness is named "constructor". The harnesses are claude-code, pi, codex, antigravity, shell',
    "command.model: only a Claude Code session takes it",
    "command.prompt: only a Claude Code session takes it",
    "command.model: only a Claude Code session takes it",
    "command.resume: a shell session has nothing to resume",
    "command.session.harness: expected a harness ID: lowercase letters, digits and hyphens, starting with a letter",
  ]);
});

test("a spawn's boot carries control.json's harness definitions, and its pylon's probe opens a session of one and names it among the harnesses", () => {
  const nodeRepl = { label: "Node REPL", menu: { text: "New Node REPL", place: 9 }, activity: "herdr", signIn: null, session: { command: "node", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" } } as const;
  const carried = { ...spawn, boot: { ...spawn.boot, harnesses: { "node-repl": nodeRepl } } };
  const job = parseJobEnvelope(JSON.stringify({ jobId: "j-1", node, issuedAt: "2027-01-01T00:00:00Z", notAfter: "2027-01-01T00:00:30Z", job: carried })).job;
  assert.deepEqual(job.kind === "spawn" && job.boot.harnesses, { "node-repl": nodeRepl });
  assert.throws(() => parseJobEnvelope(JSON.stringify({ jobId: "j-1", node, issuedAt: "2027-01-01T00:00:00Z", notAfter: "2027-01-01T00:00:30Z", job: { ...spawn, boot: { ...spawn.boot, harnesses: { shell: nodeRepl } } } })), /shell is a built-in harness/);

  const longest = harnessDefinitionsSchema.parse({ long: { label: "l".repeat(36), session: { command: "node" }, install: { kind: "none" } } });
  assert.deepEqual(harnessDefinitionsSchema.parse(JSON.parse(JSON.stringify(longest))), longest, "a definition parses again as it parsed, as a spawn job and a backend's copy read it");
  assert.throws(() => harnessDefinitionsSchema.parse({ long: { label: "l".repeat(37), session: { command: "node" }, install: { kind: "none" } } }), /at most 36 characters/);

  const open = JSON.stringify({ kind: "open-session", harness: "node-repl", title: "repl" });
  const known = withBuiltIns({ "node-repl": nodeRepl });
  assert.deepEqual(parsePylonCommand(open, known), { kind: "open-session", harness: "node-repl", title: "repl" });
  assert.throws(() => parsePylonCommand(open), { message: 'command.harness: no harness is named "node-repl". The harnesses are claude-code, pi, codex, antigravity, shell' });
  assert.throws(() => parsePylonCommand(JSON.stringify({ kind: "open-session", harness: "node-repl", title: "repl", model: "m" }), known), { message: "command.model: only a Claude Code session takes it" });
  assert.throws(() => parsePylonCommand(JSON.stringify({ kind: "open-session", harness: "nope", title: "x" }), known), { message: 'command.harness: no harness is named "nope". The harnesses are claude-code, pi, codex, antigravity, shell, node-repl' });
});

test("control.json's definition takes a conversation only with a worker and a session variable, and only paths under its folder that name the session", () => {
  const conversation = { store: { path: ".acme", env: "ACME_HOME" }, files: [{ path: "sessions/*/{id}.jsonl", snapshot: "lines" }, { path: "db/{id}.db", snapshot: "sqlite" }] } as const;
  const acme = { label: "Acme", session: { command: "acme", sessionEnv: "ACME_SESSION_ID" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["acme", "acp"] }, conversation };
  const parsed = harnessDefinitionsSchema.parse({ acme })["acme"]!;
  assert.deepEqual([parsed.session?.sessionEnv, parsed.conversation], ["ACME_SESSION_ID", conversation]);
  assert.deepEqual(harnessDefinitionsSchema.parse(JSON.parse(JSON.stringify({ acme: parsed }))), { acme: parsed }, "a definition with a conversation parses again as it parsed");

  const refusals = (definition: object) => {
    const result = harnessDefinitionsSchema.safeParse({ acme: definition });
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };
  const files = (path: string) => ({ ...acme, conversation: { ...conversation, files: [{ path, snapshot: "lines" }] } });
  const store = (path: string) => ({ ...acme, conversation: { ...conversation, store: { path } } });
  const { worker: _, ...noWorker } = acme;
  assert.deepEqual(refusals(noWorker), ["acme.conversation: a conversation is carried for a thread's worker to continue, so a definition with one names a worker too"]);
  assert.deepEqual(refusals({ ...acme, session: { command: "acme" } }), ["acme.session.sessionEnv: a definition with a conversation names session.sessionEnv, the variable that holds the session's ID in the commands its agent runs, so a handoff knows which conversation to carry"]);
  assert.deepEqual(refusals(files("/home/user/.acme/{id}.jsonl")), ["acme.conversation.files.0.path: expected a path under the store, not an absolute one"]);
  assert.deepEqual(refusals(files("sessions/../../{id}.jsonl")), ["acme.conversation.files.0.path: expected a path that stays under the store, with no .. segment"]);
  assert.deepEqual(refusals(files("sessions/*/latest.jsonl")), ["acme.conversation.files.0.path: expected {id} in the path, which the session's ID fills, so a handoff finds that session's file and no other"]);
  assert.deepEqual(refusals(store("/etc")), ["acme.conversation.store.path: expected a path under the home, not an absolute one"]);
  assert.deepEqual(refusals(store("../root/.acme")), ["acme.conversation.store.path: expected a path that stays under the home, with no .. segment"]);
  assert.equal(refusals({ ...acme, conversation: { ...conversation, files: [] } }).length, 1, "a conversation names at least one file");
});

test("control.json's definition takes a mark only in a variable no other agent names, other than its own session's", () => {
  const acme = { label: "Acme", session: { command: "acme", sessionEnv: "ACME_SESSION_ID", markEnv: "ACME_AGENT" }, install: { kind: "none" } };
  const mark = (markEnv: string, others: object = {}) => {
    const result = harnessDefinitionsSchema.safeParse({ acme: { ...acme, session: { ...acme.session, markEnv } }, ...others });
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };
  const parsed = harnessDefinitionsSchema.parse({ acme })["acme"]!;
  assert.equal(parsed.session?.markEnv, "ACME_AGENT");
  assert.deepEqual(harnessDefinitionsSchema.parse(JSON.parse(JSON.stringify({ acme: parsed }))), { acme: parsed }, "a definition with a mark parses again as it parsed");
  assert.deepEqual(mark("ACME_AGENT"), []);

  assert.deepEqual(mark("ACME_SESSION_ID"), ["acme.session.markEnv: expected a variable other than session.sessionEnv. The mark says this agent runs a command that does not name its session, so it is a variable the agent sets in every command it runs, as pi's PI_CODING_AGENT"]);
  assert.deepEqual(mark("AI_AGENT"), ["acme.session.markEnv: AI_AGENT cannot mark one agent: Claude Code and pi each set it to their own name, and Codex passes on the value of the agent that started it. Name a variable only this agent sets, as pi's PI_CODING_AGENT"]);
  assert.deepEqual(mark("PI_CODING_AGENT"), ["acme.session.markEnv: PI_CODING_AGENT is pi's session.markEnv too, so a command that sees it cannot tell acme from pi. Name a variable only this agent sets"]);
  assert.deepEqual(mark("CLAUDE_CODE_SESSION_ID"), ["acme.session.markEnv: CLAUDE_CODE_SESSION_ID is claude-code's session.sessionEnv too, so a command that sees it cannot tell acme from claude-code. Name a variable only this agent sets"]);
  assert.deepEqual(mark("BETA_AGENT", { beta: { label: "Beta", session: { command: "beta", markEnv: "BETA_AGENT" }, install: { kind: "none" } } }), [
    "acme.session.markEnv: BETA_AGENT is beta's session.markEnv too, so a command that sees it cannot tell acme from beta. Name a variable only this agent sets",
    "beta.session.markEnv: BETA_AGENT is acme's session.markEnv too, so a command that sees it cannot tell beta from acme. Name a variable only this agent sets",
  ]);
});

const commands: PylonCommand[] = [
  { kind: "exec", argv: ["git", "status"], cwd: "/home/user", timeoutMs: 60_000 },
  { kind: "exec", argv: ["true"], cwd: "/", timeoutMs: 1 },
  { kind: "open-session", harness: "claude-code", title: "review", resume: "s-1", prompt: "p".repeat(131_072), model: "m".repeat(200) },
  { kind: "open-session", harness: "pi", title: "plan", resume: "/home/user/.pi/s.jsonl" },
  { kind: "open-session", harness: "shell", title: "sh" },
  { kind: "close-session", terminal: "t1" },
  { kind: "close-session", terminal: "t1", session: { harness: "claude-code", harnessSessionId: "s-1", title: "review" } },
  { kind: "close-session", terminal: "t1", session: { harness: "shell", harnessSessionId: null, title: null } },
  { kind: "drop-failed-session", id: "failed-0123456789ab" },
  { kind: "send-worker", session: "s".repeat(200), text: "t".repeat(16_383) + "\n", model: "opus", requestId: "r-1" },
  { kind: "send-worker", session: "0b1c-2d3e", text: "hi" },
  { kind: "send-worker-outcome", requestId: "r-1" },
  { kind: "service", op: "logs", name: "web", lines: 1 },
  { kind: "service", op: "ensure" },
  { kind: "link-port", port: 65_535 },
  { kind: "unlink-port", port: 1 },
  { kind: "interrupt-worker", session: "0b1c-2d3e" },
];

test("a probe takes a command of every kind as it was sent, with the fields it does not know", () => {
  for (const command of commands) assert.deepEqual(parsePylonCommand(JSON.stringify(command)), command);
  for (const command of commands) assert.deepEqual(parsePylonCommand(JSON.stringify({ ...command, ...unknown })), { ...command, ...unknown });
  const named = { kind: "close-session", terminal: "t1", session: { harness: "pi", harnessSessionId: null, title: "plan", ...unknown } };
  assert.deepEqual(parsePylonCommand(JSON.stringify(named)), named);
});

test("a worker command may name its worker's harness, and one from either side of the field means what it meant", () => {
  const worker = commands.filter((c) => ["send-worker", "send-worker-outcome", "interrupt-worker"].includes(c.kind));
  assert.equal(worker.length, 4);
  for (const command of worker) {
    assert.deepEqual(parsePylonCommand(JSON.stringify(command)), command, "an older control plane names no harness, which a probe drives as Claude Code");
    const named = { ...command, harness: "claude-code" };
    assert.deepEqual(parsePylonCommand(JSON.stringify(named)), named);
    assert.deepEqual(parsePylonCommand(JSON.stringify({ ...named, ...unknown })), { ...named, ...unknown }, "a field a probe does not know is taken, as an older probe takes `harness`");
    assert.throws(() => parsePylonCommand(JSON.stringify({ ...command, harness: "shell" })), { message: "command.harness: a shell session cannot be a worker. A worker runs claude-code, pi, codex, antigravity" });
    assert.deepEqual(parsePylonCommand(JSON.stringify({ ...command, harness: "pi" })), { ...command, harness: "pi" });
    assert.throws(() => parsePylonCommand(JSON.stringify({ ...command, harness: "nosuchagent" })), {
      message: 'command.harness: no harness is named "nosuchagent". The harnesses are claude-code, pi, codex, antigravity, shell',
    });
    assert.throws(() => parsePylonCommand(JSON.stringify({ ...command, harness: "No Such Agent" })), { message: /^command\.harness: expected a harness ID/ });
  }
});

test("a probe refuses a command that fails any check of its fields", () => {
  const exec = { kind: "exec", argv: ["ls"], cwd: "/", timeoutMs: 1000 };
  const send = { kind: "send-worker", session: "s-1", text: "hi" };
  const bad: unknown[] = [
    null, [], { kind: "reboot" }, {},
    { ...exec, argv: [] }, { ...exec, argv: "ls" }, { ...exec, argv: ["ls", 1] }, { ...exec, cwd: "home" }, { ...exec, cwd: "" }, { ...exec, timeoutMs: 0 }, { ...exec, timeoutMs: 60_001 }, { ...exec, timeoutMs: 1.5 }, { ...exec, timeoutMs: "100" },
    { kind: "open-session", harness: "nosuchagent", title: "x" }, { kind: "open-session", harness: "shell" }, { kind: "open-session", harness: "shell", title: "" }, { kind: "open-session", harness: "shell", title: "x", resume: "s" },
    { kind: "open-session", harness: "pi", title: "x", model: "m" }, { kind: "open-session", harness: "pi", title: "x", prompt: "p" }, { kind: "open-session", harness: "claude-code", title: "x", model: "m".repeat(201) },
    { kind: "open-session", harness: "claude-code", title: "x", prompt: "p".repeat(131_073) }, { kind: "open-session", harness: "claude-code", title: "x", prompt: "" }, { kind: "open-session", harness: "pi", title: "x", resume: 1 },
    { kind: "close-session" }, { kind: "close-session", terminal: "t1", session: null }, { kind: "close-session", terminal: "t1", session: { harness: "No Such Agent", harnessSessionId: null, title: null } },
    { kind: "close-session", terminal: "t1", session: { harness: "pi", title: null } }, { kind: "close-session", terminal: "t1", session: { harness: "pi", harnessSessionId: null } },
    { kind: "drop-failed-session" }, { kind: "drop-failed-session", id: "" },
    { ...send, session: "a/b" }, { ...send, session: "s".repeat(201) }, { ...send, session: 1 }, { ...send, text: "" }, { ...send, text: "t".repeat(500_001) }, { ...send, text: "a\tb" }, { ...send, text: "a\u001b[31mb" },
    { ...send, model: "m".repeat(201) }, { ...send, model: "" }, { ...send, requestId: "" }, { kind: "send-worker-outcome" },
    { kind: "interrupt-worker" }, { kind: "interrupt-worker", session: "a/b" }, { kind: "interrupt-worker", session: "s".repeat(201) },
    { kind: "service", op: "start" }, { kind: "service", op: "logs", name: "" }, { kind: "service", op: "logs", lines: 0 }, { kind: "service", op: "logs", lines: 1.5 },
    { kind: "link-port", port: 0 }, { kind: "link-port", port: 65_536 }, { kind: "link-port", port: "80" }, { kind: "link-port", port: 22 }, { kind: "unlink-port", port: 22 },
  ];
  for (const value of bad) assert.throws(() => parsePylonCommand(JSON.stringify(value)), Error, JSON.stringify(value));
  assert.throws(() => parsePylonCommand("not json"), Error);
});

test("a stream request names its pylon and argv, and nothing else it holds", () => {
  const url = (request: unknown, path = `/v1/pylons/${pylonId}/stream`) => new URL(`${path}?request=${encodeURIComponent(JSON.stringify(request))}`, "http://probe");
  assert.deepEqual(parseStreamRequest("nexus-stream", url({ argv: ["pi-env", "serve"] })), { pylonId, argv: ["pi-env", "serve"] });
  assert.deepEqual(parseStreamRequest("Nexus-Stream", url({ argv: ["sh"], pty: null, ...unknown })), { pylonId, argv: ["sh"] });
  assert.deepEqual(parseStreamRequest("nexus-stream", url({ argv: ["sh"] }, "/v1/pylons/pylon%2Dth%2D1/stream")), { pylonId, argv: ["sh"] });
  assert.equal(parseStreamRequest("websocket", url({ argv: ["sh"] })), null);
  assert.equal(parseStreamRequest(undefined, url({ argv: ["sh"] })), null);
  assert.equal(parseStreamRequest("nexus-stream", url({ argv: [] }, `/v1/pylons/${pylonId}/streams`)), null);
  for (const request of [null, [], {}, { argv: [] }, { argv: "sh" }, { argv: ["sh", 1] }, { argv: ["sh"], pty: { rows: 24 } }, { argv: ["sh"], pty: false }]) {
    assert.throws(() => parseStreamRequest("nexus-stream", url(request)), Error, JSON.stringify(request));
  }
  assert.throws(() => parseStreamRequest("nexus-stream", new URL(`/v1/pylons/${pylonId}/stream`, "http://probe")));
  assert.throws(() => parseStreamRequest("nexus-stream", new URL(`/v1/pylons/${pylonId}/stream?request=%7B`, "http://probe")), Error);
});

const running = { jobId: "job-1", subject: pylonId, kind: "spawn", state: "running", startedAt: "2027-01-01T00:00:00Z" };
const failed = { jobId: "job-1", subject: image, kind: "build-image", state: "failed", finishedAt: "2027-01-01T00:00:00Z", code: "setup-failed", message: "exit 1", logTail: "" };

test("a submit reply is read by its status, without the fields the control plane does not know", () => {
  assert.deepEqual(parseSubmitReply(200, JSON.stringify({ accepted: { ...running, ...unknown }, ...unknown })), { accepted: { ...running, ...unknown } });
  assert.deepEqual(parseSubmitReply(409, JSON.stringify({ rejected: "busy", inFlight: "job-0", ...unknown })), { rejected: "busy", inFlight: "job-0" });
  assert.deepEqual(parseSubmitReply(410, JSON.stringify({ rejected: "expired", ...unknown })), { rejected: "expired" });
  assert.deepEqual(parseSubmitReply(400, JSON.stringify({ rejected: "invalid", message: "m", ...unknown })), { rejected: "invalid", message: "m" });
  const bad: [number, unknown][] = [
    [200, { accepted: { ...running, state: "paused" } }], [200, { rejected: "busy", inFlight: "j" }], [409, { rejected: "busy" }], [409, { rejected: "busy", inFlight: "" }],
    [409, { rejected: "expired" }], [400, { rejected: "invalid" }], [400, { rejected: "busy", inFlight: "j" }], [500, { rejected: "expired" }], [200, []], [200, null],
  ];
  for (const [status, reply] of bad) assert.throws(() => parseSubmitReply(status, JSON.stringify(reply)), Error, `${status} ${JSON.stringify(reply)}`);
});

test("a draining probe's refusal is its 503, and no other status or refusal reads as one", () => {
  assert.deepEqual(encodeSubmitReply({ rejected: "draining" }), { status: 503, body: JSON.stringify({ rejected: "draining" }) });
  assert.deepEqual(parseSubmitReply(503, JSON.stringify({ rejected: "draining", ...unknown })), { rejected: "draining" });
  for (const [status, reply] of [[503, { rejected: "busy", inFlight: "j" }], [503, { rejected: "expired" }], [409, { rejected: "draining" }], [410, { rejected: "draining" }]] as const) {
    assert.throws(() => parseSubmitReply(status, JSON.stringify(reply)), Error, `${status} ${JSON.stringify(reply)}`);
  }
});

const observation = {
  ...testObservation(node as NodeName, { observedAt: "2027-01-01T00:00:00Z", capacity: testCapacity({ cpus: 8, committedCpus: 2, memoryGiB: 32, committedMemoryGiB: 4, committedDiskGiB: 20 }) }),
  events: [{ sequence: 1, pylon: pylonId, event: { kind: "session.turn-ended" }, time: 2 }], artifacts: [image], jobs: [running, failed],
  pylons: [{ pylonId, phase: "booting", ...unknown }, stoppedPylon("pylon-t2" as PylonId, { sessions: null })], previewRoutes: [{ httpsPort: 8443, pylonId, service: "web" }], ...unknown,
};

test("a probe event keeps the fields the control plane does not know inside its payload, and only there for a snapshot or a pylon", () => {
  assert.deepEqual(parseProbeEvent(JSON.stringify({ type: "snapshot", contract: probeContract, observation, ...unknown })), { type: "snapshot", observation });
  assert.deepEqual(parseProbeEvent(JSON.stringify({ type: "pylon", pylon: { pylonId, phase: "deleting", ...unknown }, ...unknown })), { type: "pylon", pylon: { pylonId, phase: "deleting", ...unknown } });
  for (const event of [
    { type: "job", status: { ...failed, ...unknown }, ...unknown },
    { type: "preview-hit", pylonId, service: "web", at: "2027-01-01T00:00:00Z", login: null, ...unknown },
    { type: "session-event", report: observation.events[0], ...unknown },
  ]) assert.deepEqual(parseProbeEvent(JSON.stringify(event)), event);
});

test("a running pylon parses with the previews it sent", () => {
  const pylon = runningPylon(pylonId as PylonId, { liveHash: "hash-1" as LiveHash, bootedFrom: { image, checkpoint: null }, previews: [{ service: "web", httpsPort: 10000 }] });
  assert.deepEqual(parseProbeEvent(JSON.stringify({ type: "pylon", pylon })), { type: "pylon", pylon });
});

test("the control plane refuses a probe event that fails any check of its fields", () => {
  const snapshot = (o: object) => ({ type: "snapshot", contract: probeContract, observation: { ...observation, ...o } });
  const bad: unknown[] = [
    null, [], { type: "heartbeat" }, {}, { type: "snapshot" },
    snapshot({ artifacts: null }), snapshot({ jobs: {} }), snapshot({ pylons: undefined }), snapshot({ previewRoutes: {} }), snapshot({ previewRoutes: null }), snapshot({ events: null }),
    snapshot({ events: Array.from({ length: 101 }, () => observation.events[0]) }), snapshot({ events: [{ ...observation.events[0], ...unknown }] }),
    snapshot({ jobs: [{ ...running, state: "paused" }] }), snapshot({ jobs: [{ ...failed, code: "gremlins" }] }), snapshot({ jobs: [{ ...running, kind: "" }] }),
    snapshot({ pylons: [{ pylonId, phase: "sleeping" }] }), snapshot({ pylons: [{ phase: "booting" }] }),
    { type: "pylon", pylon: null }, { type: "pylon", pylon: { pylonId: "", phase: "booting" } },
    { type: "job", status: { ...running, jobId: 1 } }, { type: "job", status: { ...failed, code: undefined } },
    { type: "preview-hit", pylonId: "" }, { type: "session-event", report: { sequence: 0, pylon: pylonId, event: { kind: "session.turn-ended" }, time: 2 } },
  ];
  for (const value of bad) assert.throws(() => parseProbeEvent(JSON.stringify(value)), Error, JSON.stringify(value));
  const hundred = parseProbeEvent(JSON.stringify(snapshot({ events: Array.from({ length: 100 }, () => observation.events[0]) })));
  assert.ok(hundred.type === "snapshot" && hundred.observation.events.length === 100);
  assert.ok(parseProbeEvent(JSON.stringify(snapshot({ jobs: [{ ...running, code: "gremlins" }] }))).type === "snapshot", "only a failed job's code is checked");
});

const imageManifest = { id: image, gondolinBuildId: "b1", builtOn: "rj-firebat", builtAt: "2027-01-01T00:00:00Z", sha256: hex, pins: testImage().pins };
const templateManifest = { id: template, key: { project: "p", image, setupHash: "h" }, commit: "c0ffee", builtAt: "2027-01-01T00:00:00Z", sha256: hex };

test("an artifact manifest is read as it was written, with the fields it does not know", () => {
  const herdr = { herdr: "0.9.5" }, core = { herdrCore: "0.1.20", herdrCoreSha256: hex };
  const pinsOverTime = [herdr, { ...herdr, herdrSha256: hex }, { ...herdr, herdrSha256: hex, ...core }, core];
  for (const manifest of [imageManifest, ...pinsOverTime.map((pins) => ({ ...imageManifest, pins: { ...imageManifest.pins, ...pins } })), templateManifest, { ...imageManifest, ...unknown }, { ...templateManifest, key: { ...templateManifest.key, ...unknown } }]) {
    assert.deepEqual(parseArtifactManifest(manifest), manifest);
  }
  const bad: unknown[] = [
    null, [], { ...imageManifest, id: "ckpt-1" }, { ...imageManifest, sha256: hex.toUpperCase() }, { ...imageManifest, builtAt: "" }, { ...imageManifest, gondolinBuildId: undefined },
    { ...imageManifest, builtOn: 1 }, { ...imageManifest, pins: [] }, { ...imageManifest, pins: {} }, { ...imageManifest, pins: { ...imageManifest.pins, node: "24" } },
    { ...imageManifest, pins: { ...imageManifest.pins, ...unknown } }, { ...templateManifest, key: null }, { ...templateManifest, key: { ...templateManifest.key, image: template } },
    { ...templateManifest, key: { ...templateManifest.key, setupHash: "" } }, { ...templateManifest, commit: undefined },
  ];
  for (const value of bad) assert.throws(() => parseArtifactManifest(value), Error, JSON.stringify(value));
});

/** The control plane's client, against a probe that answers every request with `body` and `status`. */
async function stubProbe(t: import("node:test").TestContext) {
  let body = "";
  let status = 200;
  const server = createServer((req, res) => { req.resume().on("end", () => res.writeHead(status, { "content-type": "application/json" }).end(body)); }).listen(0, "127.0.0.1");
  await new Promise((ready) => server.once("listening", ready));
  t.after(() => server.close());
  const client = connectProbe(node as NodeName, "127.0.0.1", "nPROBE" as TailnetNodeId, { port: (server.address() as { port: number }).port, whois: async () => "nPROBE" as TailnetNodeId });
  return { client, answer(value: unknown, answerStatus = 200) { body = JSON.stringify(value); status = answerStatus; } };
}

test("a command result is read as the probe sent it, and a close without an outcome or a result for another command is refused", async (t) => {
  const { client, answer } = await stubProbe(t);
  const at = pylonId as PylonId;
  const send = { outcome: "queued", terminal: "t1", resumed: false };
  const results: [PylonCommand, unknown][] = [
    [commands[0]!, { kind: "exec", exitCode: null, output: "", truncated: true, ...unknown }],
    [commands[4]!, { kind: "open-session", terminal: "t2", ...unknown }],
    [commands[4]!, { kind: "open-session", terminal: "t2", stalled: "Claude launch stalled: no UserPromptSubmit within 30 seconds" }],
    [commands[5]!, { kind: "close-session", outcome: "moved" }],
    [commands[8]!, { kind: "drop-failed-session", dropped: false }],
    [commands[9]!, { kind: "send-worker", ...send, ...unknown }],
    [commands[11]!, { kind: "send-worker-outcome", send: { ...send, ...unknown } }],
    [commands[11]!, { kind: "send-worker-outcome", send: "failed" }],
    [commands[11]!, { kind: "send-worker-outcome", send: "unknown" }],
    [commands[12]!, { kind: "service", services: [], logs: "up" }],
    [commands[14]!, { kind: "link-port", service: "port-65535" }],
    [commands[15]!, { kind: "unlink-port", refused: null }],
    [commands[15]!, { kind: "unlink-port", refused: "web owns it" }],
    ...(["interrupted", "idle", "blocked", "unknown", "not-running"] as const).map((outcome): [PylonCommand, unknown] => [commands[16]!, { kind: "interrupt-worker", outcome, ...unknown }]),
  ];
  for (const [command, result] of results) {
    answer(result);
    assert.deepEqual(await client.command(at, command), result);
  }
  const bad: [PylonCommand, unknown][] = [
    [commands[0]!, { kind: "open-session", terminal: "t1" }], [commands[0]!, null], [commands[4]!, { kind: "open-session" }], [commands[4]!, { kind: "open-session", terminal: "t2", stalled: "" }], [commands[5]!, { kind: "close-session", outcome: "gone" }], [commands[5]!, { kind: "close-session" }], [commands[5]!, { kind: "close-session", outcome: null }],
    [commands[8]!, { kind: "drop-failed-session" }], [commands[9]!, { kind: "send-worker", ...send, outcome: "lost" }], [commands[9]!, { kind: "send-worker", ...send, terminal: "" }],
    [commands[9]!, { kind: "send-worker", ...send, resumed: "no" }], [commands[11]!, { kind: "send-worker-outcome", send: "pending" }], [commands[11]!, { kind: "send-worker-outcome" }],
    [commands[14]!, { kind: "link-port", service: "" }], [commands[15]!, { kind: "unlink-port" }], [commands[15]!, { kind: "unlink-port", refused: "" }],
    [commands[16]!, { kind: "interrupt-worker" }], [commands[16]!, { kind: "interrupt-worker", outcome: "pressed" }],
  ];
  for (const [command, result] of bad) {
    answer(result);
    await assert.rejects(client.command(at, command), Error, JSON.stringify(result));
  }
});

test("a job status is read as the probe sent it, and one that fails a check is refused", async (t) => {
  const { client, answer } = await stubProbe(t);
  for (const status of [running, failed, { ...failed, state: "succeeded", ...unknown }]) {
    answer(status);
    assert.deepEqual(await client.job("job-1" as never), status);
  }
  for (const status of [null, { ...running, subject: "" }, { ...running, state: "paused" }, { ...failed, code: "gremlins" }]) {
    answer(status);
    await assert.rejects(client.job("job-1" as never), Error, JSON.stringify(status));
  }
});

test("a status a method gives no meaning rejects with its status, and with a ProbeError code only for 403 and a command's 409", async (t) => {
  const { client, answer } = await stubProbe(t);
  const at = pylonId as PylonId;
  const rejection = (promise: Promise<unknown>) => promise.then(() => assert.fail("resolved"), (err: unknown) => err);
  answer("no such route", 404);
  const missing = await rejection(client.putPeers([]));
  assert.ok(missing instanceof ProbeHttpError);
  assert.equal(missing.status, 404);
  assert.equal(missing.message, `${node}: PUT /v1/peers: HTTP 404: "no such route"`);
  assert.ok(!("code" in missing), "a plain HTTP error has no code, which callers would read as a ProbeError");
  answer("bad command", 400);
  const invalid = await rejection(client.command(at, commands[0]!));
  assert.ok(invalid instanceof ProbeHttpError && invalid.status === 400 && !("code" in invalid));
  answer("not you", 403);
  const forbidden = await rejection(client.putPeers([]));
  assert.ok(forbidden instanceof ProbeHttpError);
  assert.deepEqual([forbidden.status, forbidden.code, forbidden.message], [403, "forbidden", `${node} refused this caller`]);
  answer("the pylon is stopped", 409);
  const stopped = await rejection(client.command(at, commands[0]!));
  assert.ok(stopped instanceof ProbeHttpError);
  assert.deepEqual([stopped.status, stopped.code, stopped.message], [409, "not-running", `${node}: "the pylon is stopped"`]);
  const conflict = await rejection(client.putPeers([]));
  assert.ok(conflict instanceof ProbeHttpError && !("code" in conflict), "only a command or stream means not-running by 409");
  for (const [status, code] of [[409, "not-running"], [403, "forbidden"], [500, undefined]] as const) {
    answer("no stream", status);
    const refused = await rejection(client.stream(at, ["cat"]));
    assert.ok(refused instanceof ProbeHttpError && refused.status === status, `stream ${status}`);
    assert.equal(refused.code, code, `stream ${status}`);
    assert.equal("code" in refused, code !== undefined, `stream ${status}`);
  }
});

test("a probe whose last snapshot is below the contract is sent no command until it sends one at or above it", async (t) => {
  let contract = probeContract - 1;
  const commanded: string[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/v1/observe") return res.writeHead(200).end(`${JSON.stringify({ type: "snapshot", contract, observation: testObservation(node as NodeName) })}\n`);
    req.resume().on("end", () => {
      commanded.push(req.url!);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ kind: "open-session", terminal: "t1" }));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const client = connectProbe(node as NodeName, "127.0.0.1", "nPROBE" as TailnetNodeId, { port: (server.address() as AddressInfo).port, whois: async () => "nPROBE" as TailnetNodeId });
  t.after(() => client.close());
  assert.deepEqual(client.contractState(), { status: "unobserved" });
  const observe = async () => { for await (const event of client.observe(AbortSignal.timeout(5_000))) return event.type; };
  const open: PylonCommand = { kind: "open-session", harness: "shell", title: "sh" };
  await assert.rejects(observe(), { message: new RegExp(`runs a probe of contract ${contract}, older than`) });
  assert.equal(client.contractState().status, "older");
  await assert.rejects(client.command(pylonId as PylonId, open), (err: Error & Partial<ProbeError>) => {
    assert.equal(err.code, "not-running", "refused as for a pylon not running, having sent nothing");
    assert.match(err.message, /older than the \d+ this control plane reads\. Upgrade it with nexus deploy$/);
    return true;
  });
  assert.deepEqual(commanded, [], "the older probe got no command");
  contract = probeContract;
  assert.equal(await observe(), "snapshot");
  assert.deepEqual(client.contractState(), { status: "compatible" });
  assert.deepEqual(await client.command(pylonId as PylonId, open), { kind: "open-session", terminal: "t1" });
  assert.deepEqual(commanded, [`/v1/pylons/${pylonId}/commands`], "the upgraded probe gets it");
});

test("a stream the probe took but did not answer in time blames the probe, and the probe's 504 for a slow guest reads as unreachable with its words", async (t) => {
  let answer: ((socket: import("node:stream").Duplex) => void) | null = null;
  const server = createServer().listen(0, "127.0.0.1");
  server.on("upgrade", (_req, socket) => answer?.(socket));
  await new Promise((ready) => server.once("listening", ready));
  t.after(() => server.close());
  const client = connectProbe(node as NodeName, "127.0.0.1", "nPROBE" as TailnetNodeId, { port: (server.address() as { port: number }).port, whois: async () => "nPROBE" as TailnetNodeId, streamTimeoutMs: 50 });
  const failsWith = (message: string) => (err: Error & Partial<ProbeError>) => {
    assert.equal(err.code, "unreachable");
    assert.equal(err.message, message);
    return true;
  };
  await assert.rejects(client.stream(pylonId as PylonId, ["herdr"]), failsWith(`${node}: its probe took a stream request for pylon ${pylonId} and did not answer within 0.05 s, so the probe itself may be stuck`));
  const body = notAnswering(pylonId as PylonId, 8000);
  answer = (socket) => socket.end(`HTTP/1.1 504 Gateway Timeout\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
  await assert.rejects(client.stream(pylonId as PylonId, ["herdr"]), failsWith(`${node}: pylon ${pylonId} is not answering: it did not start a process within 8 s. It may be out of memory or busy. Pausing and waking it, as archiving and unarchiving its thread does, gives it a fresh VM`));
});

test("each union's list holds exactly its type's members, and the parser that reads it takes those and no other", async (t) => {
  const members = {
    send: { sent: true, queued: true, blocked: true, starting: true, moved: true } satisfies Record<SendWorkerOutcome, true>,
    interrupt: { interrupted: true, idle: true, blocked: true, unknown: true, "not-running": true } satisfies Record<InterruptWorkerOutcome, true>,
    close: { closed: true, "not-open": true, moved: true } satisfies Record<CloseSessionOutcome, true>,
    broken: { setup: true, "saved-setup": true, services: true, controller: true } satisfies Record<BrokenCause, true>,
    probeError: { unreachable: true, "not-running": true, forbidden: true } satisfies Record<ProbeError["code"], true>,
  };
  const lists = { send: sendWorkerOutcomes, interrupt: interruptWorkerOutcomes, close: closeSessionOutcomes, broken: brokenCauses, probeError: probeErrorCodes };
  for (const [union, list] of Object.entries(lists)) assert.deepEqual([...list].sort(), Object.keys(members[union as keyof typeof members]).sort(), union);

  const { client, answer } = await stubProbe(t);
  const at = pylonId as PylonId;
  const send = { terminal: "t1", resumed: false };
  for (const outcome of sendWorkerOutcomes) {
    answer({ kind: "send-worker", outcome, ...send });
    assert.equal((await client.command(at, commands[9]!) as { outcome: string }).outcome, outcome);
  }
  for (const outcome of interruptWorkerOutcomes) {
    answer({ kind: "interrupt-worker", outcome });
    assert.deepEqual(await client.command(at, commands[16]!), { kind: "interrupt-worker", outcome });
  }
  for (const outcome of closeSessionOutcomes) {
    answer({ kind: "close-session", outcome });
    assert.deepEqual(await client.command(at, commands[5]!), { kind: "close-session", outcome });
  }
  for (const [command, result] of [[commands[9]!, { kind: "send-worker", outcome: "typed", ...send }], [commands[16]!, { kind: "interrupt-worker", outcome: "pressed" }], [commands[5]!, { kind: "close-session", outcome: "gone" }]] as const) {
    answer(result);
    await assert.rejects(client.command(at, command), Error, JSON.stringify(result));
  }
  const causes = (cause: string) => (parseProbeEvent(JSON.stringify({ type: "pylon", pylon: { pylonId, phase: "broken", detail: "", cause, logTail: "" } })) as { pylon: { cause: string } }).pylon.cause;
  for (const cause of [...brokenCauses, "unknown"]) assert.equal(causes(cause), cause);
  assert.equal(causes("cosmic-ray"), "unknown", "a cause this control plane does not know");
});

test("ids.ts imports only Node builtins, so every module can take its IDs from it without a cycle", () => {
  const source = readFileSync(new URL("../foundation/ids.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\b(?![^;]*\bfrom\s*"node:[a-z/]+";)|\bimport\s*\(/m);
  assert.doesNotMatch(source, /^\s*export\b[^;]*\bfrom\s*["']/m);
});

test("the probe never loads the control plane's probe client", () => {
  const client = new URL("./client.ts", import.meta.url).href;
  const loaders = (dir: string) => readdirSync(new URL(dir, import.meta.url), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !/\.(test|check)\.ts$/.test(f)).map((f) => new URL(`${dir}${f}`, import.meta.url));
  const files = [...loaders("./"), ...loaders("../probe/")].filter((f) => f.href !== client);
  assert.ok(files.length > 15, "it reads the contract's files and the probe's");
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const specifiers = [
      ...[...source.matchAll(/^\s*(?:import|export)\b(?!\s+type\b)[^;]*?\bfrom\s*["']([^"']+)["']/gm)].map((m) => m[1]!),
      ...[...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]!),
    ];
    for (const specifier of specifiers) assert.notEqual(new URL(specifier, file).href, client, `${file.pathname} loads client.ts`);
  }
});

test("nothing a node runs imports src/control, types included, so only the control plane knows its records and decides", () => {
  const root = resolve(import.meta.dirname, "../..");
  const code = (file: string) => /\.(ts|mjs|js)$/.test(file) && !/\.(test|check)\.ts$/.test(file);
  const nodeSide = ["src/probe", "src/backends", "src/pylon-vm", "src/node-base", "src/deploy", "src/image", "images"]
    .flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).filter(code).map((file) => join(root, dir, file)));
  assert.ok(nodeSide.length > 80, "it reads the probe, the backends, the pylon-vm controller, the deployer and the image");
  // Followed through every file they import, so a shared module at the top of src/ cannot carry the import for them.
  const seen = new Set<string>();
  const control: string[] = [];
  const walk = (file: string, from: string) => {
    if (relative(root, file).startsWith("src/control/")) control.push(`${relative(root, from)} imports ${relative(root, file)}`);
    else if (!seen.has(file) && code(file)) {
      seen.add(file);
      for (const specifier of allSpecifiers(readFileSync(file, "utf8"))) if (specifier.startsWith(".")) walk(resolve(dirname(file), specifier), file);
    }
  };
  for (const file of nodeSide) walk(file, file);
  assert.deepEqual(control, []);
});

test("a transport's peer check names who answered as a ProbeError, and passes on whois's own error", async (t) => {
  const server = createNetServer((socket) => socket.end()).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const check = (whois: () => Promise<TailnetNodeId | null>, socket = connect(port, "127.0.0.1")) =>
    verifyPeer(socket, whois, (id) => id === "nPeer", "the connection closed before whois", (id, at) => `${at} is ${id ?? "unknown"}`).finally(() => socket.destroy());

  await check(async () => "nPeer" as TailnetNodeId);
  await assert.rejects(check(async () => "nOther" as TailnetNodeId), { code: "forbidden", message: `127.0.0.1:${port} is nOther` });
  await assert.rejects(check(async () => null), { code: "forbidden", message: `127.0.0.1:${port} is unknown` });
  await assert.rejects(check(async () => { throw new Error("tailscaled is down"); }), (err: Error) => err.message === "tailscaled is down" && !("code" in err));
  const dead = await deadPort(t);
  await assert.rejects(check(async () => "nPeer" as TailnetNodeId, connect(dead, "127.0.0.1").on("error", () => undefined)), { code: "unreachable", message: "the connection closed before whois" });
});

test("a call whose kept connection the probe closed before answering goes again on a new one, unless it is a POST that went out", async (t) => {
  // A probe that answers the first request on each connection and drops the connection at its second, as one that
  // closed it idle just as the client reused it.
  const connections: number[] = [];
  const server = createServer((req, res) => {
    const socket = req.socket as typeof req.socket & { served?: number };
    socket.served = (socket.served ?? 0) + 1;
    if (socket.served > 1) return void socket.destroy();
    connections.push(socket.remotePort!);
    if (req.url === "/v1/deployer/wake") return void res.writeHead(204).end();
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  let asked = 0;
  const expected = "nPROBE" as TailnetNodeId;
  const client = connectProbe("node" as NodeName, "127.0.0.1", expected, { port: (server.address() as AddressInfo).port, whois: async () => { asked++; return expected; } });
  assert.equal(await client.job("x" as never), "unknown");
  assert.equal(await client.job("x" as never), "unknown", "the GET went again on a new connection");
  assert.equal(connections.length, 2);
  await assert.rejects(client.wakeDeployer(), (err: unknown) => (err as ProbeError).code === "unreachable", "a POST that went out may have run, so it is not sent again");
  await client.wakeDeployer();
  assert.equal(connections.length, 3);
  assert.equal(asked, 3, "whois once for each new connection");
});

/**
 * A peer probe's GET /v1/artifacts/{id}, answered through artifactResponse from `archive()`, or, as a probe from before
 * zstd, with the archive as it is whatever the request asks. `seen` keeps each request's Accept-Encoding and each
 * response's Content-Encoding and the bytes the wire carried.
 */
async function artifactPeer(t: import("node:test").TestContext, archive: () => Readable, legacy = false) {
  const seen: { accept: string | undefined; encoding: string | undefined; wire: number }[] = [];
  const server = createServer((req, res) => {
    const id = decodeURIComponent(new URL(req.url!, "http://peer").pathname.split("/").at(-1)!) as PortableArtifactId;
    const manifest = (isBundleId(id) ? { id, sha256: hex, bytes: 1, builtAt: "2027-01-01T00:00:00Z" } : { ...templateManifest, id }) as unknown as HashedManifest;
    const { headers, body } = legacy ? { headers: artifactHeaders(manifest), body: archive() } : artifactResponse(req.headers, manifest, archive());
    const entry = { accept: req.headers["accept-encoding"], encoding: headers["content-encoding"], wire: 0 };
    seen.push(entry);
    res.writeHead(200, headers);
    body.on("data", (chunk: Buffer) => { entry.wire += chunk.length; });
    pipeline(body, res).catch(() => undefined);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const peerId = "nPEER" as TailnetNodeId;
  const fetchFrom = async (artifact: PortableArtifactId) => {
    const copy = await fetchArtifact({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }, artifact, hex, { whois: async () => peerId, peers: [peerId] }, AbortSignal.timeout(10_000));
    assert.ok("stream" in copy);
    return copy;
  };
  return { seen, fetchFrom };
}

const hashedTemplate = { ...templateManifest, id: template } as unknown as HashedManifest;
const compressible = () => Buffer.from("a sparse disk is mostly zeros and text\n".repeat(64 * 1024));

test("a copy of an image or template goes zstd-compressed between probes that know zstd, and reads back as the archive's own bytes", async (t) => {
  const archive = compressible();
  const { seen, fetchFrom } = await artifactPeer(t, () => Readable.from([archive]));
  const copy = await fetchFrom(template as PortableArtifactId);
  assert.deepEqual(Buffer.concat(await copy.stream.toArray()), archive);
  assert.equal(copy.manifest.sha256, hex);
  assert.deepEqual(seen.map(({ accept, encoding }) => [accept, encoding]), [["zstd", "zstd"]]);
  assert.ok(seen[0]!.wire < archive.length / 20, `the wire carried ${seen[0]!.wire} bytes of a ${archive.length}-byte archive`);
});

test("a bundle, gzip already, goes as it is, and is not asked for compressed", async (t) => {
  const archive = compressible();
  const { seen, fetchFrom } = await artifactPeer(t, () => Readable.from([archive]));
  const copy = await fetchFrom("bnd-0123456789ab" as PortableArtifactId);
  assert.deepEqual(Buffer.concat(await copy.stream.toArray()), archive);
  assert.deepEqual(seen.map(({ accept, encoding, wire }) => [accept, encoding, wire]), [[undefined, undefined, archive.length]]);
});

test("a probe from before zstd answers with the archive as it is, which a new probe reads as before, and a request without zstd gets it so", async (t) => {
  const archive = compressible();
  const old = await artifactPeer(t, () => Readable.from([archive]), true);
  assert.deepEqual(Buffer.concat(await (await old.fetchFrom(template as PortableArtifactId)).stream.toArray()), archive);
  assert.deepEqual(old.seen.map(({ accept, encoding }) => [accept, encoding]), [["zstd", undefined]]);
  for (const accept of [undefined, "gzip, br", "zstd;q=0"]) {
    const { headers, body } = artifactResponse(accept === undefined ? {} : { "accept-encoding": accept }, hashedTemplate, Readable.from([archive]));
    assert.equal(headers["content-encoding"], undefined, String(accept));
    assert.deepEqual(Buffer.concat(await body.toArray()), archive);
  }
});

test("an archive that fails mid-copy breaks the zstd copy off with an error on both sides, and so does a corrupt zstd body", async (t) => {
  // Bytes zstd cannot shrink, so the headers and a first part reach the fetching probe before the archive fails.
  const failing = () => {
    let sent = false;
    return new Readable({
      read() {
        if (sent) return;
        sent = true;
        this.push(randomBytes(1 << 20));
        setTimeout(() => this.destroy(new Error("tar exited 2")), 50);
      },
    });
  };
  const { headers, body } = artifactResponse({ "accept-encoding": "zstd" }, hashedTemplate, failing());
  assert.equal(headers["content-encoding"], "zstd");
  await assert.rejects(body.toArray(), /tar exited 2/, "the sending probe's body fails with the archive's error");
  const archive = new Readable({ read() {} });
  artifactResponse({ "accept-encoding": "zstd" }, hashedTemplate, archive).body.destroy();
  await new Promise((closed) => archive.once("close", closed));
  assert.equal(archive.destroyed, true, "a body destroyed first, as when the peer goes, destroys the archive, which stops tar");
  const { fetchFrom } = await artifactPeer(t, failing);
  const copy = await fetchFrom(template as PortableArtifactId);
  await assert.rejects(copy.stream.toArray(), "the fetching probe's copy breaks off rather than ending as if complete");

  const server = createServer((_req, res) => {
    res.writeHead(200, { ...artifactHeaders(hashedTemplate), "content-encoding": "zstd" });
    res.end(Buffer.from("not zstd at all"));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const corrupt = await fetchArtifact({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }, template as PortableArtifactId, hex, { whois: async () => "nPEER" as TailnetNodeId, peers: ["nPEER" as TailnetNodeId] }, AbortSignal.timeout(10_000));
  assert.ok("stream" in corrupt);
  await assert.rejects(corrupt.stream.toArray());
});

test("ProbeClient.submit honors AbortSignal during unreachable polling and close() shuts down pooled sockets", async (t) => {
  const closedPort = await deadPort(t);
  const controller = new AbortController();
  const reason = new Error("caller aborted");
  let retryWaits = 0;
  const client = connectProbe(node as NodeName, "127.0.0.1", "nPROBE" as TailnetNodeId, {
    port: closedPort,
    whois: async () => "nPROBE" as TailnetNodeId,
    retryDelay(_ms, signal) {
      retryWaits++;
      assert.equal(signal, controller.signal, "retry wait receives the caller's AbortSignal");
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        controller.abort(reason);
      });
    },
  });
  t.after(() => client.close());
  const env = {
    jobId: "job-abort" as never,
    node: node as NodeName,
    issuedAt: new Date().toISOString(),
    notAfter: new Date(Date.now() + 60_000).toISOString(),
    job: { kind: "delete" as const, pylonId: pylonId as PylonId },
  };
  await assert.rejects(client.submit(env, controller.signal), (err) => err === reason || (err instanceof Error && err.name === "AbortError"));
  assert.equal(retryWaits, 1, "abort stopped the retry loop on the first retry wait");
  client.close();
});

test("parseCommandBody parses JSON once for needsHarnesses, rejects doubly-encoded strings, and ACP workers skip Claude-only text checks while matching the bridge session ID contract", () => {
  const openRaw = parseCommandBody(JSON.stringify({ kind: "open-session", harness: "shell", title: "sh" }));
  assert.equal(needsHarnesses(openRaw), true);
  assert.deepEqual(parsePylonCommandValue(openRaw), { kind: "open-session", harness: "shell", title: "sh" });
  assert.equal(needsHarnesses(parseCommandBody(JSON.stringify({ kind: "send-worker", harness: "pi", session: "s-1", text: "hi" }))), false);
  assert.equal(needsHarnesses(parseCommandBody(JSON.stringify({ kind: "send-worker", harness: "custom-acp", session: "s-1", text: "hi" }))), true);
  assert.throws(() => parseCommandBody("not json"), /^Error: command: /);

  // Doubly-encoded JSON string must never be reparsed by parsePylonCommandValue (or parsePylonCommand).
  const doubleEncodedBody = JSON.stringify(JSON.stringify({ kind: "open-session", harness: "shell", title: "sh" }));
  const doubleRaw = parseCommandBody(doubleEncodedBody);
  assert.equal(typeof doubleRaw, "string");
  assert.equal(needsHarnesses(doubleRaw), false);
  assert.throws(() => parsePylonCommandValue(doubleRaw), /^Error: command: /);
  assert.throws(() => parsePylonCommand(doubleEncodedBody), /^Error: command: /);

  // ACP workers accept tabs and carriage returns (not constrained by claudeTextProblem) with valid bridge session/load IDs.
  const acpSend = { kind: "send-worker", harness: "pi", session: "sess-1", text: "col1\tcol2\r\nline2", load: "agent-session-42" };
  assert.deepEqual(parsePylonCommand(JSON.stringify(acpSend)), acpSend);
  const acpInterrupt = { kind: "interrupt-worker", harness: "codex", session: "sess-1" };
  assert.deepEqual(parsePylonCommand(JSON.stringify(acpInterrupt)), acpInterrupt);

  // ACP workers enforce the bridge's [A-Za-z0-9-]{1,200} session and load ID grammar and reject unpaired UTF-16 surrogates.
  assert.throws(() => parsePylonCommand(JSON.stringify({ ...acpSend, session: "sess_1.2" })), /^Error: command\.session:/);
  assert.throws(() => parsePylonCommand(JSON.stringify({ ...acpSend, load: "agent_session:42" })), /^Error: command\.load:/);
  assert.throws(() => parsePylonCommand(JSON.stringify({ ...acpSend, session: "../escape" })), /^Error: command\.session:/);
  assert.throws(() => parsePylonCommand(JSON.stringify({ ...acpInterrupt, session: "sess_1.2" })), /^Error: command\.session:/);
  assert.throws(() => parsePylonCommand(JSON.stringify({ ...acpSend, text: "bad\uD800" })), /^Error: command\.text:/);

  // Claude Code (explicit or omitted harness) enforces both the session ID grammar and claudeTextProblem.
  assert.throws(() => parsePylonCommand(JSON.stringify({ kind: "send-worker", harness: "claude-code", session: "sess_1.2", text: "hi" })), /^Error: command\.session:/);
  assert.throws(() => parsePylonCommand(JSON.stringify({ kind: "send-worker", harness: "claude-code", session: "s-1", text: "a\tb" })), /Replace tabs with spaces/);
  assert.throws(() => parsePylonCommand(JSON.stringify({ kind: "interrupt-worker", harness: "claude-code", session: "sess_1.2" })), /^Error: command\.session:/);
});

test("parseProbeEvent cuts overly long service preview titles and descriptions instead of refusing the observation, and accepts older probes without them", () => {
  const longTitle = "T".repeat(maxPreviewTitleLength + 40);
  const longDesc = "D".repeat(maxPreviewDescriptionLength + 60);
  const snapshot = parseProbeEvent(JSON.stringify({
    type: "snapshot",
    contract: probeContract,
    observation: testObservation(node as NodeName, {
      pylons: [runningPylon(pylonId as PylonId, {
        services: [
          { name: "web", state: "ready", port: 3000, declared: true, wantsPreview: true, title: longTitle, description: longDesc },
          { name: "legacy", state: "ready", port: 3001, declared: true, wantsPreview: true },
        ],
      })],
    }),
  }));
  assert.equal(snapshot.type, "snapshot");
  const running = snapshot.observation.pylons[0]!;
  assert.equal(running.phase, "running");
  assert.equal(running.services![0]!.title, "T".repeat(maxPreviewTitleLength));
  assert.equal(running.services![0]!.description, "D".repeat(maxPreviewDescriptionLength));
  assert.equal("title" in running.services![1]!, false);
  assert.equal("description" in running.services![1]!, false);

  const pylonEv = parseProbeEvent(JSON.stringify({
    type: "pylon",
    pylon: runningPylon(pylonId as PylonId, {
      services: [
        { name: "web", state: "ready", port: 3000, declared: true, wantsPreview: true, title: longTitle, description: "" },
        { name: "esc", state: "ready", port: 3002, declared: true, wantsPreview: true, title: "\x1b]52;c;YQ==\x07Web\r\n", description: "Line 1\n\x9b31mLine 2\x7f" },
        { name: "ctrl", state: "ready", port: 3003, declared: true, wantsPreview: true, title: "\x1b\r\n\x9b", description: "\x00\x07" },
      ],
    }),
  }));
  assert.equal(pylonEv.type, "pylon");
  assert.equal(pylonEv.pylon.phase, "running");
  assert.equal(pylonEv.pylon.services![0]!.title, "T".repeat(maxPreviewTitleLength));
  assert.equal("description" in pylonEv.pylon.services![0]!, false);
  assert.equal(pylonEv.pylon.services![1]!.title, "]52;c;YQ==Web");
  assert.equal(pylonEv.pylon.services![1]!.description, "Line 131mLine 2");
  assert.equal("title" in pylonEv.pylon.services![2]!, false, "control-only title becomes absent");
  assert.equal("description" in pylonEv.pylon.services![2]!, false, "control-only description becomes absent");
});
