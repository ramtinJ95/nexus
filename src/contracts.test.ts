/**
 * The repo paths that something outside the import graph names: systemd units, installers, the merge policy, the
 * deployer and the docs. A file move breaks none of them at typecheck, so each is checked here. The reserved cases
 * each tracked file can hold for, and the files that reach into the pylon-vm fork, are pinned in
 * contracts.snapshot.json. NEXUS_UPDATE_CONTRACTS=1 rewrites it, and the diff shows what a change moved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { headHolds } from "./control/policy.ts";
import { testReview } from "./test-support/registry-kit.ts";
import { allSpecifiers, runtimeSpecifiers } from "./test-support/specifiers.ts";

const root = resolve(import.meta.dirname, "..");
const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).trim().split("\n");
const trackedSet = new Set(tracked);
const read = (path: string) => readFileSync(join(root, path), "utf8");
const isTracked = (path: string) => trackedSet.has(path) || tracked.some((file) => file.startsWith(path.endsWith("/") ? path : `${path}/`));
/** A path this test names itself, which has to follow the file when it moves. */
const listed = (path: string) => {
  assert.ok(trackedSet.has(path), `${path} moved or is gone. contracts.test.ts names it, so change the test's own list to its new path`);
  return path;
};
const missing = (paths: Iterable<string>) => [...new Set(paths)].filter((path) => !isTracked(path));

const snapshotFile = join(import.meta.dirname, "contracts.snapshot.json");
const snapshot = JSON.parse(readFileSync(snapshotFile, "utf8")) as Record<string, string[]>;
const updating = process.env["NEXUS_UPDATE_CONTRACTS"] === "1";
/**
 * Fails with the lines each of `actual`'s keys adds to or drops from the snapshot, or writes them when updating.
 * `dropped` says what a dropped line means when regenerating the snapshot is the wrong fix for it, so drops in every
 * key are reported before any addition.
 */
const pinned = (actual: Record<string, string[]>, dropped?: (line: string) => string) => {
  const was = Object.fromEntries(Object.keys(actual).map((key) => [key, snapshot[key] ?? []]));
  Object.assign(snapshot, actual);
  if (updating) return writeFileSync(snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);
  const gone = Object.entries(actual).flatMap(([key, lines]) => was[key]!.filter((line) => !lines.includes(line)));
  if (dropped !== undefined && gone.length > 0) assert.fail(gone.map(dropped).join("\n"));
  const changed = Object.entries(actual).flatMap(([key, lines]) => [
    ...lines.filter((line) => !was[key]!.includes(line)).map((line) => `+ ${key}: ${line}`),
    ...was[key]!.filter((line) => !lines.includes(line)).map((line) => `- ${key}: ${line}`),
  ]);
  assert.deepEqual(changed, [], "the snapshot moved. If that is meant, rerun with NEXUS_UPDATE_CONTRACTS=1 and review its diff");
};

const droppedHold = (line: string) => {
  const [path, code] = line.split(": ");
  return `a reserved hold was dropped for ${path} (${code}): update reservedPaths in src/control/policy.ts to its new path, or say in the PR why the hold should go`;
};

/** The repo files `entry` loads at run time, and the packages it names outside the repo. */
function closure(entry: string) {
  listed(entry);
  const files = new Set<string>();
  const packages = new Set<string>();
  const walk = (file: string, from: string | null) => {
    if (files.has(file)) return;
    assert.ok(from === null || trackedSet.has(file), `${from} imports ${file}, which is not tracked`);
    files.add(file);
    for (const specifier of runtimeSpecifiers(read(file))) {
      if (specifier.startsWith(".")) walk(relative(root, resolve(root, dirname(file), specifier)), file);
      else packages.add(`${file} imports ${specifier}`);
    }
  };
  walk(entry, null);
  return { files: [...files].sort(), packages: [...packages] };
}

/** Where a script or unit names a path under `roots`: bare, under a shell variable such as $repo, or under an installed release. */
const repoPath = (roots: string) => new RegExp(String.raw`(?:(?<![\w.$/-])|(?:\$\{?\w+\}?|\/opt\/nexus)(?:\/[\w.-]+)*?\/)((?:${roots})\/[\w./-]*\w)`, "g");
const shippedRoots = "src|deploy|images";

test("every repo path a unit, an installer, an image build, a .nexus script or an npm script names is tracked", () => {
  const scripts = Object.values((JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts);
  const sources = [...tracked.filter((file) => /^(deploy|images|\.nexus)\//.test(file)).map((file) => ({ file, text: read(file) })), ...scripts.map((text) => ({ file: "package.json", text }))];
  // Elsewhere .nexus/ and .claude/ name a project's or a pylon home's files. The repo's own .nexus scripts run in its checkout.
  const named = sources.flatMap(({ file, text }) => [...text.matchAll(repoPath(file.startsWith(".nexus/") ? String.raw`${shippedRoots}|\.nexus|\.claude` : shippedRoots))].map((match) => ({ file, path: match[1]! })));
  assert.ok(named.length > 100, `${named.length} paths`);
  assert.deepEqual([...new Set(named.filter(({ path }) => !isTracked(path)).map(({ file, path }) => `${file} names ${path}`))], []);
});

test("every path code names inside an installed release is tracked", () => {
  const named = tracked.filter((file) => /^(src|images)\/.*\.[jt]s$/.test(file))
    .flatMap((file) => [...read(file).matchAll(/\/opt\/nexus\/[\w-]+\/((?:src|deploy|images)\/[\w./-]*\w)/g)].map((match) => match[1]!));
  assert.ok(named.length > 0, `${named.length} paths`);
  assert.deepEqual(missing(named), []);
});

test("every path the merge policy names is a tracked file or folder", () => {
  const named = [...read(listed("src/control/policy.ts")).matchAll(/"([\w.-]*\/[\w./-]*|[\w-]+\.json)"/g)].map((match) => match[1]!).filter((path) => !path.startsWith("./") && !path.startsWith("../"));
  assert.ok(named.length > 30, `${named.length} paths`);
  assert.deepEqual(missing(named), []);
});

test("every relative link in the repo's markdown names a tracked file or folder", () => {
  // The notices quote third-party packages, whose links name files in those packages.
  const docs = tracked.filter((file) => file.endsWith(".md") && file !== "THIRD_PARTY_NOTICES.md");
  const links = docs.flatMap((doc) => [...read(doc).matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)|^\s*\[[^\]]+\]:\s*(\S+)/gm)]
    .map((match) => (match[1] ?? match[2]!).split("#")[0]!).filter((target) => target !== "" && !/^[a-z][a-z+.-]*:/i.test(target))
    .map((target) => ({ doc, path: relative(root, resolve(root, dirname(doc), decodeURI(target))) })));
  assert.ok(links.length > 100, `${links.length} links`);
  assert.deepEqual(links.filter(({ path }) => !isTracked(path)).map(({ doc, path }) => `${doc} -> ${path}`), []);
});

/** The pages that say how the repo is now. The changelog and the explorations are dated records, and the tour is its own package. */
const currentDocs = tracked.filter((file) => file === "README.md" || file === "deploy/README.md" || /^docs\/(?!changelog\.md$|explorations\/|tour\/).*\.md$/.test(file));

test("every repo path a current doc writes in code names a tracked file or folder", () => {
  // A doc's .nexus/ names a project's files, so it is not a root here. A glob or a placeholder names no one path.
  const named = currentDocs.flatMap((doc) => [...read(doc).matchAll(/`[^`\n]+`/g)]
    .flatMap(([span]) => span.match(/(?<![\w.$/~-])(?:src|deploy|images|scripts|dev)\/[^\s`"',;:#)]*[\w/]/g) ?? [])
    .filter((path) => !/[*<{]|\.\.\./.test(path)).map((path) => ({ doc, path })));
  assert.ok(named.length > 100, `${named.length} paths`);
  assert.deepEqual([...new Set(named.filter(({ path }) => !isTracked(path)).map(({ doc, path }) => `${doc} names ${path}`))], []);
});

test("every symbol a current doc places in a source file is declared there, so a type that moves takes its pointers along", () => {
  const symbol = "`\\w+`";
  // "`A`, `B` and `C` are in `src/file.ts`", with the file bare or as a link's text, and "[`A`](../src/file.ts)". A name
  // has to be one whole code span beside "in" or "from" and a source file, which ordinary prose is not.
  const placed = new RegExp(String.raw`((?:${symbol}(?:, and | and |, ))*${symbol}),? (?:(?:is|are) )?(?:defined )?(?:in|from) \[?${"`"}((?:src|deploy|images|scripts|dev)\/[\w./-]+\.[cm]?[jt]s)${"`"}`, "g");
  const references = currentDocs.flatMap((doc) => [
    ...[...read(doc).matchAll(placed)].flatMap(([, names, file]) => [...names!.matchAll(/`(\w+)`/g)].map(([, name]) => ({ doc, name: name!, file: file! }))),
    ...[...read(doc).matchAll(/\[`(\w+)`\]\(([^)\s#]+\.[cm]?[jt]s)\)/g)].map(([, name, target]) => ({ doc, name: name!, file: relative(root, resolve(root, dirname(doc), target!)) })),
  ]);
  assert.ok(references.length > 20, `${references.length} references`);
  // Declared at any depth, or a member of an interface, a class or an object there. `type Name,` is a line of an import.
  const undeclared = references.filter(({ name, file }) => !trackedSet.has(file)
    || !new RegExp(String.raw`^\s*(?:export )?(?:default )?(?:async )?(?:function\*?|class|interface|type|const|let|enum) ${name}\b(?!\s*[,}])|^\s+(?:async )?${name}\??[(:<]`, "m").test(read(file)));
  assert.deepEqual(undeclared.map(({ doc, name, file }) => `${doc}: ${file} declares no ${name}`), []);
});

test("no current doc cites a line of a source file, since the number is wrong after the next edit above it", () => {
  const cited = currentDocs.flatMap((doc) => [...read(doc).matchAll(/\S*\.(?:[cm]?[jt]s|sh|json):\d+|(?:\S+ )?(?<![\w-])lines? \d+/gi)].map(([text]) => `${doc}: ${text}`));
  assert.deepEqual(cited, []);
});

test("every section of a doc that the code names is a heading there, so a message never sends an operator to a section that is gone", () => {
  // The two ways the code names a section: file.md's "The heading", and file.md#the-anchor.
  const named = tracked.filter((file) => /^src\/.*\.[jt]s$/.test(file) && !/\.test\.[jt]s$/.test(file))
    .flatMap((file) => [...read(file).matchAll(/([\w./-]+\.md)(?:'s (?:"([^"\n]+)")?|#([\w-]+))/g)].map(([text, doc, heading, anchor]) => ({ file, text, doc: doc!, heading, anchor })));
  assert.ok(named.length > 1, `${named.length} sections`);
  const wrong = named.filter(({ doc, heading, anchor }) => {
    if (!trackedSet.has(doc)) return true;
    const headings = [...read(doc).matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => match[1]!.trim());
    // GitHub's anchor for a heading, as src/docs.test.ts has it.
    return !(anchor === undefined ? headings : headings.map((h) => h.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s/g, "-"))).includes(anchor ?? heading ?? "");
  });
  assert.deepEqual(wrong.map(({ file, text }) => `${file} names ${text}, which is no heading. After 's, a section is its heading in double quotes`), []);
});

test("the modules other processes load as they are import nothing, so they need no node_modules or neighbours", () => {
  for (const file of ["src/control/schema.ts", "src/guest-contract.ts", "images/pylon/nexus-contract.ts", "images/pylon/agent-setup/manifest.ts"]) {
    assert.deepEqual(allSpecifiers(read(listed(file))), [], file);
  }
});

test("the deployer reads the migrations of another release's src/control/schema.ts, which loads alone", async () => {
  assert.match(read(listed("src/deploy/worker.ts")), /"src\/control\/schema\.ts"/);
  listed("src/control/schema.ts");
  const dir = mkdtempSync(join(tmpdir(), "nexus-schema-"));
  try {
    mkdirSync(join(dir, "src/control"), { recursive: true });
    cpSync(join(root, "src/control/schema.ts"), join(dir, "src/control/schema.ts"));
    const alone = (await import(join(dir, "src/control/schema.ts"))) as { migrations: readonly string[] };
    const { migrations } = await import("./control/schema.ts");
    assert.equal(alone.migrations.length, migrations.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("what runs without node_modules imports only Node's builtins", () => {
  // The bootstrap deployer runs worker.ts, and deploy/install.sh and release.sh run setup.ts and control-plane.ts
  // from a checkout or release before npm ci.
  for (const entry of ["src/deploy/worker.ts", "src/deploy/setup.ts", "src/deploy/control-plane.ts"]) {
    const { packages } = closure(entry);
    assert.deepEqual(packages.filter((line) => !isBuiltin(line.split(" imports ")[1]!)), [], entry);
  }
});

test("install-deployer.sh copies every file the bootstrap worker loads", () => {
  const script = read(listed("deploy/install-deployer.sh"));
  const [, list, skip] = /^for source in (.+); do\n {2}\[\[ "\$source" = (\S+) \]\] \|\| install /m.exec(script) ?? assert.fail("the copy loop comes from the script");
  const copied = execFileSync("bash", ["-c", `for source in ${list}; do [[ "$source" = ${skip} ]] || echo "$source"; done`], { cwd: root, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(closure("src/deploy/worker.ts").files.filter((file) => !copied.includes(file)), []);
});

test("health.ts reads the release-commit file release.sh writes at the release's root", () => {
  assert.match(read(listed("deploy/release.sh")), /> "\$staging\/release-commit"/);
  const dir = mkdtempSync(join(tmpdir(), "nexus-release-commit-"));
  try {
    const { files } = closure("src/deploy/health.ts");
    for (const file of files) {
      mkdirSync(join(dir, dirname(file)), { recursive: true });
      cpSync(join(root, file), join(dir, file));
    }
    writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
    const commit = "c".repeat(40);
    writeFileSync(join(dir, "release-commit"), `${commit}\n`);
    const script = `const { runningCommit } = await import(${JSON.stringify(join(dir, "src/deploy/health.ts"))}); process.stdout.write(String(runningCommit));`;
    assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, encoding: "utf8" }), commit);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("health.ts runs as no commit, and says why only when release-commit is there but cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-release-commit-"));
  try {
    for (const file of closure("src/deploy/health.ts").files) {
      mkdirSync(join(dir, dirname(file)), { recursive: true });
      cpSync(join(root, file), join(dir, file));
    }
    writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
    const script = `const { runningCommit } = await import(${JSON.stringify(join(dir, "src/deploy/health.ts"))}); process.stdout.write(String(runningCommit));`;
    const run = () => spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, encoding: "utf8" });
    const missing = run();
    assert.deepEqual([missing.stdout, missing.stderr], ["null", ""], "a checkout without release-commit says nothing");
    mkdirSync(join(dir, "release-commit"));
    const unreadable = run();
    assert.equal(unreadable.stdout, "null");
    assert.match(unreadable.stderr, /^the running release's commit could not be read, so \/v1\/health reports none: Error: EISDIR/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the reserved cases each tracked file holds a landing for, on every change or only on one that names their guard, are the snapshot's", () => {
  const review = testReview();
  const holds = (path: string, patch: string) => new Set(headHolds({ review, deploys: true, files: [{ path, previous: null, patch }] }).map((hold) => hold.code));
  // GitHub's empty patch may change anything, so it meets every rule. A patch that names no guarded word meets only
  // the rules that hold every change to the file.
  const neutral = "@@ -1 +1 @@\n-x\n+y";
  const every: string[] = [];
  const named: string[] = [];
  for (const path of tracked) {
    const always = holds(path, neutral);
    for (const code of [...holds(path, "")].sort()) (always.has(code) ? every : named).push(`${path}: ${code}`);
  }
  pinned({ holdsOnEveryChange: every, holdsWhenThePatchNamesTheGuard: named }, droppedHold);
});

test("the files outside src/pylon-vm that import the fork are the snapshot's", () => {
  const importers = tracked.filter((file) => /^(src|images)\/.*\.[jt]s$/.test(file) && !file.startsWith("src/pylon-vm/") && !/\.test\.[jt]s$/.test(file))
    .filter((file) => allSpecifiers(read(file)).some((specifier) => specifier.startsWith(".") && relative(root, resolve(root, dirname(file), specifier)).startsWith("src/pylon-vm/")));
  pinned({ pylonVmImporters: importers });
});
