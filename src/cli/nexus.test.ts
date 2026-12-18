/**
 * The CLI's entry: its help, its exit codes, where it finds the control plane, and its transport, against the control
 * plane's real API with a fake harness behind it. src/test-support/cli-kit.ts says when a test runs the CLI in its own
 * process and when as a child.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer, type Socket } from "node:net";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Readable, Writable } from "node:stream";
import type { Thread } from "../contract/threads.ts";
import { titleOf } from "../contract/thread-title.ts";
import type { TailnetNodeId } from "../foundation/ids.ts";
import { testCertificate } from "../test-support/test-certificate.ts";
import { deadPort, listening, tempDir } from "../test-support/kit.ts";
import { CliError } from "./errors.ts";
import { call, follow } from "./http.ts";
import { apiIdleMs } from "../contract/route.ts";
import type { Api } from "./client.ts";
import { globalOptions } from "./command.ts";
import { formatError } from "./format.ts";
import { whenRunning } from "./wait.ts";
import { main } from "./main.ts";
import { allCommands, commandModules, commandNames, sections } from "./commands/index.ts";
import { version } from "../version.ts";
import { harnessIds } from "../protocol/harnesses.ts";
import { cli, node, phone, apiName, project, withHealth, socksProxy, setup, versioned, bare } from "../test-support/cli-kit.ts";

const commands = await allCommands();

/**
 * A control plane whose pylon runs from the second read of its checkout, which `files` waits for without riding
 * through a lost connection. `close` says what it does to a kept connection: hang up on it while idle, or on its
 * next request without an answer. Answers the requests each connection carried.
 */
async function closingApi(t: TestContext, close: "idle" | "request") {
  const carried: string[][] = [];
  let reads = 0;
  const of = new WeakMap<Socket, string[]>();
  const idle = new WeakMap<Socket, NodeJS.Timeout>();
  const answer = withHealth((req, res) => {
    // Without Node's keep-alive hint, which would tell the client when the server closes a connection.
    const reply = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json", connection: "keep-alive" }).end(JSON.stringify(body));
    if (!req.url!.includes("/files")) return reply(200, { thread: { status: "active" }, pylon: {}, said: {} });
    if (++reads === 1) return reply(409, { error: "pylon pylon-x is not running yet", code: "not-running", retryable: true });
    reply(200, { path: "", entries: [], truncated: false });
  });
  const server = createHttpServer((req, res) => {
    const requests = of.get(req.socket)!;
    if (close === "request" && requests.length > 0) return void req.socket.destroy();
    requests.push(req.url!.split("?")[0]!);
    clearTimeout(idle.get(req.socket));
    if (close === "idle") res.on("finish", () => idle.set(req.socket, setTimeout(() => req.socket.destroy(), 200)));
    answer(req, res);
  });
  server.on("connection", (socket) => {
    const requests: string[] = [];
    of.set(socket, requests);
    carried.push(requests);
  });
  return { port: await listening(t, server), carried };
}

test("the CLI runs a thread's life through the SOCKS proxy, and --json prints the API's replies", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.json(["projects"]), [project]);
  assert.deepEqual((await s.json(["nodes"])).map((n: { name: string }) => n.name), [node]);

  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "\n  Fix the build  \nand run the tests"]);
  assert.equal(thread.title, "Fix the build", "a thread started with a message is titled by its first line");
  // The first message is human activity, so only the time of the last one moved since the start replied.
  const stable = ({ lastHumanActivityAt: _, ...rest }: Thread) => rest;
  assert.deepEqual(stable(s.registry.threads.thread(thread.id)!), stable(thread));
  assert.deepEqual(s.fake.calls.at(-1), ["send", thread.id, "\n  Fix the build  \nand run the tests", `brief:${thread.id}`, "followUp"]);
  assert.deepEqual((await s.json(["threads"])).map(stable), [{ ...stable(thread), attention: null, desired: "running", pylon: { node, actualState: "unknown", failed: null }, pullRequestNumbers: [] }],
    "a row carries what the planner wants of the pylon and what its node last reported");
  assert.deepEqual(await s.json(["threads", "--project", "other"]), []);

  assert.deepEqual(await s.json(["send", thread.id, "now", "the", "lint"]), { submission: 7 });
  const [, , text, requestId, mode] = s.fake.calls.at(-1)!;
  assert.deepEqual([text, mode], ["now the lint", "followUp"]);
  assert.match(requestId as string, /^msg:[0-9a-f-]{36}$/);
  await s.json(["send", thread.id, "stop that", "--steer", "--request-id", "msg:fixed"]);
  assert.deepEqual(s.fake.calls.at(-1), ["send", thread.id, "stop that", "msg:fixed", "steer"]);

  const shown = await s.json(["show", thread.id]);
  assert.equal(shown.thread.id, thread.id);
  assert.equal(shown.desired, "running", "a thread with fresh human activity wants its pylon running");
  assert.deepEqual(shown.pylon, { grantsOutdated: false, id: thread.pylonId, node, actualState: "unknown", failed: null, observedAt: null, retryRefused: null, resources: project.resources });
  assert.match((await s.nexus(["show", thread.id])).stdout, new RegExp(`^attach: nexus attach ${thread.id}$`, "m"), "the line that attaches a terminal, ready to copy");
  assert.deepEqual((await s.json(["conversation", thread.id])).entries.map((e: { id: number }) => e.id), [1, 2, 3]);
  const human = await s.nexus(["conversation", thread.id]);
  assert.equal(human.stdout, "> \n>   Fix the build  \n> and run the tests\n\n> now the lint\n\n> stop that\n");

  assert.equal((await s.json(["archive", thread.id])).status, "archived");
  assert.deepEqual((await s.json(["threads"])).map((r: Thread) => r.status), ["archived"], "threads lists archived threads");
  assert.deepEqual(await s.json(["threads", "--open"]), [], "--open leaves them out");
  assert.equal((await s.nexus(["send", thread.id, "x"])).code, 5, "an archived thread takes no messages");
  assert.doesNotMatch((await s.nexus(["show", thread.id])).stdout, /^attach:/m, "nor an attach, since its pylon stays paused");
  assert.equal((await s.json(["unarchive", thread.id])).status, "active");
  assert.equal(await s.json(["abort", thread.id]), null, "a route that answers 204 prints null");
  assert.equal(await s.json(["retry", thread.id]), null);
  assert.equal(await s.json(["wake", thread.id]), null);
  assert.deepEqual(s.fake.calls.slice(-2).map((c) => c[0]), ["abort", "retry"]);

  assert.equal((await s.json(["delete", thread.id])).status, "deleted");
  assert.deepEqual(await s.json(["threads"]), [], "deleted threads are hidden");
  assert.equal((await s.json(["threads", "--all"]))[0].status, "deleted");
  assert.ok(s.proxy.connects.length > 0 && s.proxy.connects.every((c) => c === `${apiName}:${s.api.port}`), "the proxy resolved the API's name");
});

test("the command manifest names each module's commands as it exports them, once each, and help lists every one", async () => {
  for (const [module, { names, load }] of Object.entries(commandModules)) assert.deepEqual(Object.keys(await load()).sort(), [...names].sort(), module);
  const listed = Object.values(commandModules).flatMap((m) => m.names);
  assert.equal(new Set(listed).size, listed.length, "no two modules share a name");
  assert.deepEqual([...commandNames].sort(), listed.sort(), "nexus --help lists every command");
  assert.deepEqual(Object.keys(commands), commandNames);
  assert.ok(commands["session open"]!.help[0]!.includes(`--harness ${harnessIds.join("|")}]`), "session open's help names each harness the API takes");
});

test("nexus --version and a command load no other command's module, and none loads zod, ws or the contract's parsers", async () => {
  const loads = async (args: readonly string[]) => {
    const script = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
      const { main } = await import(${JSON.stringify(join(import.meta.dirname, "main.ts"))});
      await main(${JSON.stringify(args)}, { ...process, stdout: { write() { return true; } }, stderr: { write() { return true; } }, env: { HOME: ${JSON.stringify(tmpdir())}, NEXUS_URL: "http://127.0.0.1:1", NEXUS_SOCKS: "none" } });
      console.log(JSON.stringify(loaded));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script]);
    return (JSON.parse(stdout) as string[]).map((url) => url.startsWith("file:") ? relative(import.meta.dirname, fileURLToPath(url)) : url);
  };
  const heavy = (loaded: readonly string[]) => loaded.filter((file) => /node_modules\/(zod|ws)\/|threads-parse|projects-parse|^commands\/(?!index)/.test(file));
  const versionLoads = await loads(["--version"]);
  assert.deepEqual(heavy(versionLoads), [], "--version");
  const send = await loads(["send", "--help"]);
  assert.deepEqual(send.filter((file) => file.startsWith("commands/")).sort(), ["commands/index.ts", "commands/threads.ts", "commands/watch.ts"], "send loads its own module and what it imports");
  assert.ok((await loads(["start", "--help"])).some((file) => file === "commands/start.ts"));
  assert.deepEqual(send.filter((file) => /node_modules\/(zod|ws)\//.test(file)), [], "send loads neither zod nor ws");
  const projects = await loads(["projects", "--help"]);
  for (const [label, list] of [["--version", versionLoads], ["send --help", send], ["projects --help", projects]] as const) {
    assert.deepEqual(list.filter((file) => file === "node:readline" || file === "node:stream/consumers" || file === "prompt.ts"), [], `${label} loads neither prompt.ts nor readline/stream-consumers`);
  }
  assert.ok((await loads(["--help"])).filter((file) => file.startsWith("commands/")).length > 10, "--help loads every module");
});

test("each command's help names every flag it takes", () => {
  for (const [name, command] of Object.entries(commands)) {
    const unnamed = Object.keys(command.options ?? {}).filter((flag) => !command.help.join("\n").includes(`--${flag}`));
    assert.deepEqual(unnamed, [], name);
  }
});

test("every command whose help takes a <thread> resolves its first argument as one, and one that takes <thread...> each", () => {
  const unresolved = Object.entries(commands).filter(([, command]) => {
    const help = command.help.join("\n");
    return help.includes("<thread>") !== (command.thread === true) || help.includes("<thread...>") !== (command.thread === "each");
  }).map(([name]) => name);
  assert.deepEqual(unresolved, []);
});

test("nexus --help and nexus alone name the config file in the HOME the CLI runs with", async (t) => {
  const s = await setup(t);
  const config = `then NEXUS_URL, NEXUS_SOCKS and NEXUS_TIMEOUT, then ${join(s.home, ".config", "nexus", "cli.json")}, which`;
  assert.ok((await s.nexus(["--help"])).stdout.includes(config));
  const bare = await s.nexus([]);
  assert.equal(bare.code, 64);
  assert.ok(bare.stderr.includes(config), "a run without a command prints the same usage");
});

test("--help or -h after a command prints its lines of nexus --help and exits 0 without a request", async (t) => {
  const s = await setup(t);
  const all = new Set((await s.nexus(["--help"])).stdout.split("\n"));
  const names = Object.keys(commands);
  for (const name of names) {
    for (const flag of ["--help", "-h"]) {
      const res = await s.nexus([...name.split(" "), flag]);
      assert.equal(res.code, 0, `${name} ${flag}: ${res.stderr}`);
      assert.equal(res.stderr, "");
      const lines = res.stdout.trimEnd().split("\n");
      assert.ok(lines[0]!.startsWith("  nexus ") && lines[0]!.includes(name.split(" ").at(-1)!), `${name} ${flag} prints its own entry first: ${lines[0]}`);
      assert.ok(lines.every((line) => all.has(line)), `${name} ${flag} prints only lines of nexus --help`);
    }
  }
  assert.equal((await s.nexus(["project", "edit", "--help"])).stdout,
    "  nexus project edit <id> [--node N|auto] [--branch B] [--cpus n] [--memory GiB] [--disk GiB]\n"
    + "    [--allow-host HOST]... [--login claude|chatgpt]... [--secret NAME:HOST[,HOST]...]...\n"
    + "    [--clear-hosts] [--clear-logins] [--clear-secrets] [--git-name NAME --git-email EMAIL | --clear-git-identity]\n"
    + "    [--template-input PATH]... [--clear-template-inputs]   repository files, such as package-lock.json, that key the project's templates with .nexus/setup\n"
    + "    [--auto-review off|review|land|yolo]   review each builder's PR on its own, land it too, and with yolo waive the holds you may; land and yolo need a deployer\n"
    + "    [--review-rounds N|default]   the most rounds a PR's reviews spend before one that starts on its own needs your word; default, the most any review gets\n"
    + "    [--pipeline off|approve|start]    turn pipeline items into threads, once the person approves each or on their own\n"
    + "    [--second-reviewer off|on|always|reserved,lines=N]   an independent second reviewer for the PRs the rule names, on Claude Opus 5.5 unless a seat names another model\n"
    + "    [--reviewer-agent nexus|AGENT[:MODEL]|other-family|default]   who reviews the project's PRs: any harness whose worker can run, such as claude-code; default takes the install's seat\n"
    + "    [--second-reviewer-agent claude-code[:MODEL]|none|default]   who the second reviewer is; none seats no second reviewer\n"
    + "    [--rules-file PATH|- | --clear-rules]   the standing rules from a file, or - for stdin, or none\n");
  assert.equal((await s.nexus(["retry", "-h"])).stdout, "  nexus abort|retry|retry-pylon|wake <thread>\n");
  assert.equal((await s.nexus(["session", "open", "--help"])).stdout, "  nexus session open <thread> [--harness claude-code|pi|codex|antigravity|shell] [--title T]\n");
  const show = await s.nexus(["show", "--help"]);
  assert.deepEqual([show.code, show.stdout], [0, "  nexus show <thread>                          a thread with its pylon, sessions, previews and outputs\n    thread show <thread> is the same\n"], "help needs no thread");
  assert.deepEqual(s.proxy.connects, [], "no help run sent a request");

  const thread: Thread = await s.json(["start", "--project", "acme", "--title", "Help"]);
  assert.ok(s.proxy.connects.length > 0, "a command does send its request through the proxy");
  assert.equal((await s.nexus(["send", thread.id, "--", "--help"])).code, 0);
  assert.deepEqual(s.fake.calls.at(-1)?.slice(0, 3), ["send", thread.id, "--help"], "after -- it is text to send");
});

test("nexus -h prints nexus --help, which lists the commands under section headers", async (t) => {
  const s = await setup(t);
  const help = await s.nexus(["--help"]);
  assert.deepEqual(await s.nexus(["-h"]), help);
  assert.deepEqual(await s.nexus(["help"]), help);
  const lines = help.stdout.split("\n");
  for (const { title, names } of sections) {
    const at = lines.indexOf(title);
    assert.ok(at > 0 && lines[at - 1] === "", `${title} is a header`);
    assert.ok(lines[at + 1]!.startsWith(`  nexus ${names[0]}`), `${title} starts with ${names[0]}`);
  }
  assert.ok(lines.includes("Help") && lines.includes("Global flags"));
});

test("a group such as image, alone or with --help, prints the entries of its commands", async (t) => {
  const s = await setup(t);
  for (const group of ["image", "project", "item", "session"]) {
    const asked = await s.nexus([group, "--help"]);
    assert.equal(asked.code, 0, `${group} --help: ${asked.stderr}`);
    const entries = asked.stdout.split("\n").filter((line) => line.startsWith("  nexus "));
    assert.ok(entries.length >= 2 && entries.every((line) => line.startsWith(`  nexus ${group} `)), `${group} --help prints its commands' entries: ${asked.stdout}`);
    assert.deepEqual(await s.nexus([group, "-h"]), asked);
    assert.deepEqual(await s.nexus(["help", group]), asked);
    assert.deepEqual(await s.nexus([group]), { code: 64, stdout: "", stderr: asked.stdout }, `${group} alone prints them on stderr as a failure`);
    assert.equal((await s.nexus([group, "--", "--help"])).code, 64, "after -- --help is no flag");
  }
  const json = await s.nexus(["image", "--json"]);
  assert.deepEqual([json.code, JSON.parse(json.stderr)], [64, { error: "image takes a command: build, rollout, rollback, list, current", kind: "invalid", status: null, code: null }]);
  assert.deepEqual(s.proxy.connects, [], "no help run sent a request");
});

test("nexus help <command> prints that command's help, and a mistyped command gets the nearest one", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.nexus(["help", "start"]), await s.nexus(["start", "--help"]));
  assert.deepEqual(await s.nexus(["help", "image", "build"]), await s.nexus(["image", "build", "--help"]));
  assert.deepEqual(await s.nexus(["strat"]), { code: 64, stdout: "", stderr: "nexus: unknown command strat. Did you mean start? Run nexus --help for usage\n" });
  assert.deepEqual(await s.nexus(["help", "strat"]), await s.nexus(["strat"]));
  assert.deepEqual(await s.nexus(["image", "bulid"]), { code: 64, stdout: "", stderr: "nexus: unknown command image bulid. Did you mean image build? Run nexus image --help for usage\n" });
  assert.equal((await s.nexus(["frobnicate"])).stderr, "nexus: unknown command frobnicate. Run nexus --help for usage\n", "nothing is near it");
});

test("global flags work before the command as after it", async (t) => {
  const s = await setup(t);
  const listed = async (args: readonly string[], overrides?: Record<string, string>) => {
    const res = await s.nexus(args, overrides);
    assert.equal(res.code, 0, `${args.join(" ")}: ${res.stderr}`);
    return JSON.parse(res.stdout);
  };
  assert.deepEqual(await listed(["--json", "projects"]), [project]);
  const dead = { NEXUS_URL: `http://127.0.0.1:${await deadPort(t)}`, NEXUS_SOCKS: "" };
  assert.deepEqual(await listed(["--socks", "none", "--url", s.localUrl, "--json", "projects"], dead), [project], "--socks and --url before projects");
  assert.deepEqual(await listed([`--url=${s.localUrl}`, "--socks=none", "--json", "projects"], dead), [project], "and as --flag=value");
  assert.deepEqual(await listed(["--timeout", "5", "--json", "projects"]), [project], "--timeout before projects");
  assert.equal((await s.nexus(["-h", "start"])).stdout, (await s.nexus(["start", "--help"])).stdout);
  const expectedFlags = [...Object.keys(globalOptions).map((flag) => `--${flag}`), "--version"];
  const expectedList = `${expectedFlags.slice(0, -1).join(", ")} and ${expectedFlags.at(-1)}`;
  assert.deepEqual(await s.nexus(["--bogus", "projects"]), { code: 64, stdout: "", stderr: `nexus: unknown flag --bogus, since before a command nexus takes only ${expectedList}. Run nexus --help for usage\n` });
  assert.ok(expectedFlags.includes("--timeout"));
  const thread: Thread = await s.json(["start", "--project", "acme", "--title", "Flags"]);
  const sent = s.fake.calls.length;
  assert.deepEqual(await s.nexus(["help", "send", thread.id, "--", "hello"]), await s.nexus(["send", "--help"]));
  assert.equal(s.fake.calls.length, sent, "help sends nothing");
  assert.equal((await s.nexus(["--json", "send", thread.id, "--", "--json"])).code, 0);
  assert.deepEqual(s.fake.calls.at(-1)?.slice(0, 3), ["send", thread.id, "--json"], "a leading flag stays before --");
  const afterDash = await s.nexus(["send", "th-0123456789ab", "--", "--json"]);
  assert.deepEqual([afterDash.code, afterDash.stdout, afterDash.stderr], [4, "", "nexus: no thread th-0123456789ab\n"], "--json after -- is text, not a flag");
  const groupAfterDash = await s.nexus(["image", "--", "--json"]);
  assert.equal(groupAfterDash.code, 64);
  assert.match(groupAfterDash.stderr, /^  nexus image build/, "--json after -- does not turn group help into JSON");
  const beforeDash = await s.nexus(["--json", "send", "th-0123456789ab", "--", "--json"]);
  assert.deepEqual([beforeDash.code, JSON.parse(beforeDash.stderr)], [4, { error: "no thread th-0123456789ab", kind: "not-found", status: 404, code: null }]);
});

test("a usage error points at its command's help, and an error that is not about usage points nowhere", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.nexus(["show"]), { code: 64, stdout: "", stderr: "nexus: show takes 1 argument, got 0. Run nexus show --help for usage\n" });
  assert.deepEqual(await s.nexus(["session", "open"]), { code: 64, stdout: "", stderr: "nexus: session open takes 1 argument, got 0. Run nexus session open --help for usage\n" });
  assert.deepEqual(await s.nexus(["diff", "th-x", "--turn", "--uncommitted"]), { code: 64, stdout: "", stderr: "nexus: --turn and --uncommitted cannot be used together. Run nexus diff --help for usage\n" });
  assert.equal((await s.nexus(["deploy", "abc"])).stderr, "nexus: deploy takes main, latest or a full lower-case commit hash. Run nexus deploy --help for usage\n");
  assert.deepEqual(await s.nexus(["projects"], { NEXUS_URL: "", NEXUS_SOCKS: "" }), { code: 64, stdout: "", stderr: "nexus: no control plane is set. Run nexus connect <host> with its tailnet name, or give --url or NEXUS_URL\n" });
  const json = await s.nexus(["show", "--json"]);
  assert.equal(JSON.parse(json.stderr).error, "show takes 1 argument, got 0", "--json's error has no pointer");
});

test("an unknown flag names the command that does not take it, and the nearest flag it does take", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.nexus(["threads", "--bogus"]), { code: 64, stdout: "", stderr: "nexus: threads takes no --bogus. Run nexus threads --help for usage\n" });
  assert.deepEqual(await s.nexus(["threads", "--projet", "acme"]), { code: 64, stdout: "", stderr: "nexus: threads takes no --projet. Did you mean --project? Run nexus threads --help for usage\n" });
  assert.equal((await s.nexus(["image", "list", "-x"])).stderr, "nexus: image list takes no -x. Run nexus image list --help for usage\n");
  assert.equal(JSON.parse((await s.nexus(["threads", "--bogus", "--json"])).stderr).error, "threads takes no --bogus");
});

test("each failure has its own exit code, and with --json its error is one JSON line on stderr", async (t) => {
  const s = await setup(t);
  const fails = async (args: readonly string[], code: number, error: Record<string, unknown>, overrides?: Record<string, string>) => {
    const res = await s.spawned([...args, "--json"], overrides);
    assert.equal(res.code, code, `${args.join(" ")}: ${res.stderr}`);
    assert.equal(res.stdout, "");
    const reported = JSON.parse(res.stderr);
    assert.deepEqual(Object.fromEntries(Object.keys(error).map((k) => [k, reported[k]])), error);
    return reported.error as string;
  };

  await fails(["show", "th-missing"], 4, { kind: "not-found", status: 404, error: "no thread th-missing" });
  await fails(["start", "--project", "nope", "--title", "x"], 4, { kind: "not-found", status: 404 });
  const { id } = await s.json(["start", "--project", "acme", "--title", "x"]);
  await fails(["unarchive", id], 5, { kind: "conflict", status: 409 });
  await fails(["retry-pylon", id], 5, { kind: "conflict", status: 409, error: `pylon pylon-${id} has not failed` });
  await fails(["start", "--title", "x"], 64, { kind: "invalid", status: null });
  await fails(["start", "--project", "acme", "--node", "nowhere", "--title", "x"], 64, { kind: "invalid", status: 400, error: "no node nowhere" });
  await fails(["show"], 64, { kind: "invalid", status: null });

  const down = await fails(["threads"], 2, { kind: "unreachable", status: null }, { NEXUS_SOCKS: `127.0.0.1:${await deadPort(t)}` });
  assert.match(down, /nothing is listening on the SOCKS proxy at \S+\. Start the proxy, such as a userspace tailscaled, or give the one this device uses with --socks HOST:PORT or NEXUS_SOCKS, or none to connect directly$/);
  const refusing = await socksProxy(t, 4);
  const offline = await fails(["threads"], 2, { kind: "unreachable", status: null }, { NEXUS_SOCKS: `127.0.0.1:${refusing.port}` });
  assert.match(offline, /could not reach nexus\.test:\d+: host unreachable\. The node may be offline/);
  const hangingUp = await socksProxy(t, "close");
  const closed = await fails(["threads"], 2, { kind: "unreachable", status: null }, { NEXUS_SOCKS: `127.0.0.1:${hangingUp.port}` });
  assert.match(closed, /closed the connection before answering the CONNECT/);

  const unresolved = await fails(["threads"], 2, { kind: "unreachable", status: null }, { NEXUS_URL: "http://a..b:7470", NEXUS_SOCKS: "none" });
  assert.equal(unresolved, "a..b does not resolve. If this device reaches the tailnet only through a SOCKS5 proxy, such as a userspace tailscaled, give it with --socks HOST:PORT or NEXUS_SOCKS. Otherwise `tailscale status` shows whether this device is on the tailnet");

  await s.json(["archive", id]);
  await fails(["preview", id, "3000"], 5, { kind: "conflict", status: 409, error: `thread ${id} is archived, so its pylon stays paused. \`nexus unarchive ${id}\` opens it again` });

  s.callAs(phone);
  const admit = "If it is your own device, run this on the control plane's machine, in its nexus checkout after git pull, to let it";
  await fails(["deploy", "main"], 3, { kind: "refused", status: 403, code: null, error: `caller may not deploy: only deployers may, never infrastructure nodes or pylons. ${admit} deploy: sudo deploy/install.sh --admit ${phone}` });

  s.callAs("nSTRANGER" as TailnetNodeId);
  await fails(["threads"], 3, { kind: "refused", status: 403, code: null });

  const human = await s.spawned(["threads"]);
  assert.deepEqual([human.code, human.stderr], [3, `nexus: caller is not a tailnet node this control plane allows. ${admit} use Nexus and deploy: sudo deploy/install.sh --admit nSTRANGER\n`], "without --json the error is plain text");
});

test("the URL and the proxy come from the flags, then the environment, then the config file", async (t) => {
  const s = await setup(t);
  const unset = { NEXUS_URL: "", NEXUS_SOCKS: "" };
  // A name that does not resolve fails at once, where a refused port is tried again for 15 s.
  const dead = "http://a..b:7470";
  const config = join(s.home, ".config", "nexus", "cli.json");
  const none = await s.nexus(["projects"], unset);
  assert.deepEqual([none.code, none.stderr], [64, "nexus: no control plane is set. Run nexus connect <host> with its tailnet name, or give --url or NEXUS_URL\n"], "no URL is built in");
  assert.deepEqual(await s.json(["projects"], { ...unset, NEXUS_URL: s.localUrl }), [project], "without a proxy the CLI connects directly");
  await mkdir(join(s.home, ".config", "nexus"), { recursive: true });

  await writeFile(config, JSON.stringify({ url: s.localUrl, socks: "none" }));
  assert.deepEqual(await s.json(["projects"], unset), [project], "the config file connects directly");
  assert.equal((await s.nexus(["projects"], { ...unset, NEXUS_URL: dead })).code, 2, "the environment overrides the file");
  assert.deepEqual(await s.json(["projects", "--url", s.localUrl], { ...unset, NEXUS_URL: dead }), [project], "a flag overrides the environment");
  assert.deepEqual(await s.json(["projects", "--socks", "none", "--url", s.localUrl]), [project], "--socks none overrides the environment's proxy");

  await writeFile(config, JSON.stringify({ url: s.localUrl, proxy: "x" }));
  const bad = await s.nexus(["projects"], unset);
  assert.equal(bad.code, 64);
  assert.match(bad.stderr, /cli\.json is not a CLI config/);
});

test("the timeout comes from the flag, then the environment, then the config file, and a silent control plane fails after it", { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  const held = new Set<Socket>();
  const silent = createServer((socket) => { socket.on("error", () => {}); held.add(socket); });
  const port = await listening(t, silent);
  const at = { NEXUS_URL: `http://127.0.0.1:${port}`, NEXUS_SOCKS: "" };
  const after = (seconds: number) => [2, `nexus: the control plane at 127.0.0.1:${port} sent nothing for ${seconds}s. It took the connection, so it is busy or stuck rather than unreachable. --timeout SECONDS or NEXUS_TIMEOUT waits longer\n`];
  const config = join(s.home, ".config", "nexus", "cli.json");
  try {
    await mkdir(join(s.home, ".config", "nexus"), { recursive: true });
    await writeFile(config, JSON.stringify({ timeout: 1 }));
    const fromFile = await s.nexus(["projects"], at);
    assert.deepEqual([fromFile.code, fromFile.stderr], after(1), "the config file's seconds");
    await writeFile(config, JSON.stringify({ timeout: 20 }));
    const fromEnv = await s.nexus(["projects"], { ...at, NEXUS_TIMEOUT: "1" });
    assert.deepEqual([fromEnv.code, fromEnv.stderr], after(1), "the environment overrides the file");
    const fromFlag = await s.nexus(["projects", "--timeout", "1"], { ...at, NEXUS_TIMEOUT: "20" });
    assert.deepEqual([fromFlag.code, fromFlag.stderr], after(1), "a flag overrides the environment");

    for (const given of ["0", "1.5", "soon", "3601"]) {
      // Before the command's name too, as an alias gives it, and joined to its flag.
      for (const args of [["projects", "--timeout", given], ["--timeout", given, "projects"], [`--timeout=${given}`, "projects"]]) {
        const bad = await s.nexus(args, at);
        assert.deepEqual([bad.code, bad.stderr], [64, `nexus: the timeout takes whole seconds from 1 to 3600, got ${given}\n`]);
      }
    }
    await writeFile(config, JSON.stringify({ timeout: "20" }));
    const text = await s.nexus(["projects"], at);
    assert.equal(text.code, 64);
    assert.match(text.stderr, /cli\.json is not a CLI config/);
  } finally {
    // A server's socket that nothing reads never sees the CLI hang up, and would hold the server's close.
    for (const socket of held) socket.destroy();
  }
});

test("a thread's default title is its brief's first line that is not blank, cut to 80 characters", () => {
  assert.equal(titleOf("\n  \n  Fix the login page  \nthen test it"), "Fix the login page");
  assert.equal(titleOf("a".repeat(80)), "a".repeat(80));
  assert.equal(titleOf("a".repeat(81)), `${"a".repeat(80)}...`);
});

test("a stream refused with a reply cut off mid-body fails as unreachable rather than hanging", { timeout: 60_000 }, async (t) => {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write('HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"err');
      setTimeout(() => socket.destroy(), 20);
    });
  });
  const port = await listening(t, server);
  await assert.rejects(follow({ url: new URL(`http://127.0.0.1:${port}`), socks: null, idleMs: apiIdleMs }, "/v1/threads/th-x/events", () => {}, new AbortController().signal),
    (err) => err instanceof CliError && err.kind === "unreachable");
});

test("an API that stays silent behind a working proxy is named as the culprit, not the proxy, in its TLS handshake too", { timeout: 60_000 }, async (t) => {
  const held = new Set<Socket>();
  const silent = createServer((socket) => {
    socket.on("error", () => {});
    held.add(socket);
  });
  const port = await listening(t, silent);
  const proxy = await socksProxy(t);
  try {
    const socks = { host: "127.0.0.1", port: proxy.port };
    await assert.rejects(call({ url: new URL(`http://${apiName}:${port}`), socks, idleMs: 200 }, "DELETE", "/v1/threads/th-x/previews/8003"),
      (err) => err instanceof CliError && err.kind === "unreachable" && formatError(err) === `the control plane at ${apiName}:${port} sent nothing for 0.2s after DELETE /v1/threads/th-x/previews/8003 went out, so the request may have gone through. Check with nexus show <thread>, or nexus threads for a start, before you try again. It took the connection, so it is busy or stuck rather than unreachable. --timeout SECONDS or NEXUS_TIMEOUT waits longer`);
    // A control plane whose event loop is blocked takes the connection and never answers the TLS hello.
    await assert.rejects(call({ url: new URL(`https://${apiName}:${port}`), socks, idleMs: 200 }, "GET", "/v1/health"),
      (err) => err instanceof CliError && err.kind === "unreachable" && formatError(err) === `the control plane at ${apiName}:${port} sent nothing for 0.2s. It took the connection, so it is busy or stuck rather than unreachable. --timeout SECONDS or NEXUS_TIMEOUT waits longer`);
  } finally {
    // The proxy keeps its leg to the silent server open after the CLI gives up, which would hold the server's close.
    for (const socket of held) socket.destroy();
  }
});

test("a command refuses a control plane that reports no version, or one older than the CLI reads, and sends nothing past health", async (t) => {
  // 0.9.99 is older though it sorts after 0.74.0 as text.
  for (const [health, runs] of [[{ commit: "a".repeat(40), https: {} }, /older than \d+\.\d+\.\d+/], [{ commit: null, version: "0.9.99" }, /0\.9\.99/]] as const) {
    // A watch and a follow retry through a failing control plane, but not through one too old.
    for (const args of [["projects"], ["events", "--follow"], ["watch", "th-0123456789ab"]]) {
      const old = await versioned(t, health);
      const res = await bare(t, args, { NEXUS_URL: old.url });
      assert.equal(res.code, 1, `${args[0]}: ${res.stderr}`);
      assert.match(res.stderr, new RegExp(`^nexus: the control plane at ${old.url.replaceAll(".", "\\.")} runs Nexus ${runs.source}, and this CLI needs \\d+\\.\\d+\\.\\d+ or later\\. Upgrade it, as deploy/README\\.md describes\n$`), args[0]!);
      assert.deepEqual(old.paths, ["/v1/health"], args[0]!);
    }
  }
  const current = await versioned(t, { commit: null, version });
  assert.deepEqual(await bare(t, ["projects"], { NEXUS_URL: current.url }).then((r) => [r.code, r.stdout]), [0, "No projects.\n"]);
  assert.deepEqual(current.paths, ["/v1/health", "/v1/projects"]);
});

test("threads --open asks the control plane for the open threads", async (t) => {
  const rows = ["active", "idle"].map((status, i) => ({ id: `th-00000000000${i}`, status, project: "acme", title: "t", pylon: { actualState: "paused" }, createdAt: 0 }));
  const current = await versioned(t, { commit: null, version }, rows);
  const res = await bare(t, ["threads", "--open", "--json"], { NEXUS_URL: current.url });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout).map((r: Thread) => r.status), ["active", "idle"]);
  assert.ok(current.paths.includes("/v1/threads?deleted=false&status=open"), current.paths.join(" "));
});

test("a follow whose first health read fails reads it again, and follows once the control plane answers", { timeout: 60_000 }, async (t) => {
  const paths: string[] = [];
  const followed = Promise.withResolvers<void>();
  let failures = 1;
  const server = createHttpServer((req, res) => {
    paths.push(req.url!.split("?")[0]!);
    if (req.url === "/v1/health" && failures-- > 0) return void res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "starting" }));
    withHealth((_req, stream) => {
      stream.writeHead(200, { "content-type": "text/event-stream" }).write(": connected\n\n");
      followed.resolve();
    })(req, res);
  });
  const port = await listening(t, server);
  t.after(() => server.closeAllConnections());
  const child = spawn(process.execPath, [cli, "events", "--follow", "--url", `http://127.0.0.1:${port}`, "--socks", "none"]);
  t.after(() => { child.kill(); });
  await followed.promise;
  // Before the server's close, which would otherwise wait out the follow's idle timeout.
  child.kill();
  assert.deepEqual(paths, ["/v1/health", "/v1/health", "/v1/events"]);
});

test("a config file that cannot be read fails as invalid, in JSON under --json", async (t) => {
  const s = await setup(t);
  // A directory where the file should be.
  await mkdir(join(s.home, ".config", "nexus", "cli.json"), { recursive: true });
  const res = await s.nexus(["projects", "--json"]);
  assert.equal(res.code, 64);
  const { error, ...rest } = JSON.parse(res.stderr);
  assert.deepEqual(rest, { kind: "invalid", status: null, code: null });
  assert.match(error, /^cannot read .*cli\.json: EISDIR/);
});
test("a thread ID is one path segment", async (t) => {
  const s = await setup(t);
  const res = await s.nexus(["show", `../projects?${randomUUID()}`, "--json"]);
  assert.equal(res.code, 4, res.stderr);
});

test("a GET whose kept connection the server closed, idle or as the GET went out, goes out again on a new one without an error", { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  const [health, files, thread] = ["/v1/health", "/v1/threads/th-0123456789ab/files", "/v1/threads/th-0123456789ab"];
  const expected = { idle: [[health, files, thread], [files]], request: [[health], [files], [thread], [files]] };
  for (const close of ["idle", "request"] as const) {
    const api = await closingApi(t, close);
    const res = await s.nexus(["files", "th-0123456789ab"], { NEXUS_URL: `http://127.0.0.1:${api.port}`, NEXUS_SOCKS: "none" });
    assert.deepEqual([res.code, res.stdout, res.stderr], [0, "the checkout is empty.\n", ""], close);
    assert.deepEqual(api.carried.filter((requests) => requests.length > 0), expected[close], `${close}: the connections and what each carried`);
  }
});

test("the CLI exits as soon as its command is done, though the server keeps the connection open", { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  const dir = await tempDir("nexus-keep-", t);
  const certificate = await testCertificate(dir, apiName);
  const server = createHttpsServer(certificate, withHealth((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end("[]");
  }));
  server.keepAliveTimeout = 60_000;
  const open = new Set<Socket>();
  server.on("secureConnection", (socket) => { open.add(socket); socket.on("close", () => open.delete(socket)); });
  const port = await listening(t, server);
  t.after(() => { for (const socket of open) socket.destroy(); });
  const atExit = join(dir, "at-exit.mjs");
  await writeFile(atExit, [
    'import { subscribe } from "node:diagnostics_channel";',
    'import { writeSync } from "node:fs";',
    "const sockets = [];",
    'subscribe("net.client.socket", ({ socket }) => sockets.push(socket));',
    'process.on("exit", () => writeSync(2, `connections open at exit: ${sockets.filter((socket) => !socket.destroyed).length}\\n`));',
  ].join("\n"));
  const res = await s.spawned(["projects"], { NEXUS_URL: `https://${apiName}:${port}`, NODE_EXTRA_CA_CERTS: join(dir, "cert.pem"), NODE_OPTIONS: `--import=${atExit}` });
  assert.deepEqual([res.code, res.stdout], [0, "No projects.\n"], res.stderr);
  // A socket that held the process would keep it until the pool lets go of the idle connection and closes it.
  assert.match(res.stderr, /connections open at exit: [1-9]/, "the CLI exited with its kept connection still open");
});

test("a reused connection takes each request's own idle timeout, and a silence on it is not sent again", { timeout: 60_000 }, async (t) => {
  const seen: string[] = [];
  const sockets = new Set<Socket>();
  const server = createHttpServer((req, res) => {
    seen.push(req.url!);
    sockets.add(req.socket);
    if (req.url === "/slow") return;
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const port = await listening(t, server);
  t.after(() => { for (const socket of sockets) socket.destroy(); });
  const endpoint = { url: new URL(`http://127.0.0.1:${port}`), socks: null, idleMs: 50 };
  await call(endpoint, "GET", "/fast", undefined, 100);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await call(endpoint, "GET", "/fast", undefined, 60_000), {}, "the first request's 100 ms did not stay on the socket");
  await assert.rejects(call(endpoint, "GET", "/slow", undefined, 200),
    (err) => err instanceof CliError && err.kind === "unreachable" && formatError(err) === `the control plane at 127.0.0.1:${port} sent nothing for 0.2s. It took the connection, so it is busy or stuck rather than unreachable. --timeout SECONDS or NEXUS_TIMEOUT waits longer`);
  assert.deepEqual(seen, ["/fast", "/fast", "/slow"]);
  assert.equal(sockets.size, 1, "the three requests shared one connection");
});

test("whenRunning says why the planner holds the pylon while it waits, and gives up at once on a hold that has lasted", async () => {
  const refusal = new CliError("conflict", "pylon-x is stopped, not running", 409, "not-running", true);
  const said = { held: "The planner holds its pylon's boot, as rj-firebat has 62 of 64 GiB of memory committed, and the pylon needs 4 GiB" };
  const shown = (lasting: boolean): Api => async () => ({ thread: { status: "active" }, pylon: { held: { why: "", since: 0, lasting } }, said });
  let tries = 0;
  await assert.rejects(whenRunning(shown(true), process, "th-0123456789ab", () => { tries++; throw refusal; }, "nothing was sent"),
    (err) => err instanceof CliError && err.kind === "failed" && err.message === `the pylon of th-0123456789ab does not run, so nothing was sent. ${said.held}`);
  assert.equal(tries, 1, "a hold that has lasted is not waited on");

  // A hold that began a moment ago may end with the next handover or pause, so the wait goes on and says what it waits for.
  const noted: string[] = [];
  const io = { ...process, stderr: { write: (text: string) => { noted.push(text); return true; }, isTTY: true } } as unknown as typeof process;
  tries = 0;
  assert.equal(await whenRunning(shown(false), io, "th-0123456789ab", () => tries++ === 0 ? Promise.reject(refusal) : Promise.resolve("sent"), "nothing was sent"), "sent");
  assert.deepEqual(noted, [`Waiting up to 120 s for the pylon of th-0123456789ab to run: pylon-x is stopped, not running. ${said.held}\n`]);
});

test("whenRunning tries a retryable refusal again and fails at once on any other", async () => {
  const api: Api = async () => ({ thread: { status: "active" }, pylon: {}, said: {} });
  for (const refusal of [
    new CliError("conflict", "pylon-x is stopped, not running", 409, "not-running", true),
    new CliError("conflict", "control plane is draining for deployment", 409, "draining", true),
  ]) {
    let tries = 0;
    const waking = () => {
      if (tries++ === 0) throw refusal;
      return Promise.resolve("sent");
    };
    assert.equal(await whenRunning(api, process, "th-0123456789ab", waking, "nothing was sent"), "sent", refusal.code!);
    assert.equal(tries, 2, refusal.code!);
  }
  for (const refusal of [
    new CliError("conflict", "the Claude worker waits at a prompt", 409, "blocked"),
    new CliError("conflict", "pylon-x is stopped, not running", 409, "not-running"),
  ]) {
    let refusals = 0;
    await assert.rejects(whenRunning(api, process, "th-0123456789ab", () => { refusals++; throw refusal; }, "nothing was sent"), refusal);
    assert.equal(refusals, 1, `${refusal.code}: a refusal that is not retryable is not tried again, whatever its code`);
  }
});

test("a mutation rides a control-plane restart during its health preflight before sending the mutation", async (t) => {
  const asked: string[] = [];
  let drops = 1;
  const server = createHttpServer(withHealth((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "th-0123456789ab", status: "archived" }));
  }));
  server.on("connection", (socket) => {
    if (drops-- > 0) socket.resetAndDestroy();
  });
  const port = await listening(t, server);
  const home = await tempDir("nexus-restart-preflight-", t);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const waits: number[] = [];
  const out = (chunks: string[]) => new Writable({
    decodeStrings: false,
    write(chunk: Buffer | string, _encoding, done) { chunks.push(chunk.toString()); done(); },
  });
  const code = await main(["archive", "th-0123456789ab", "--url", `http://127.0.0.1:${port}`, "--socks", "none"], {
    stdin: Readable.from([]),
    stdout: out(stdout),
    stderr: Object.assign(out(stderr), { isTTY: true }),
    env: { PATH: process.env.PATH!, HOME: home },
    sleep: async (ms) => { waits.push(ms); },
  });
  assert.equal(code, 0, stderr.join(""));
  assert.deepEqual(waits, [1_000]);
  assert.deepEqual(asked, ["POST /v1/threads/th-0123456789ab/archive"]);
  assert.equal(stderr.length, 1);
  assert.match(stderr[0]!, /Trying again for up to 15 s, as the control plane restarts on each deploy/);
  assert.equal(stdout.join(""), "Archived th-0123456789ab.\n");
});
