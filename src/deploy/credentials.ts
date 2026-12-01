/**
 * Gives the agents their credentials for `node src/deploy/setup.ts install`, after the role installers ran. It asks only
 * for what this machine lacks, and leaves every credential it finds as it is. In a terminal it asks the person, and
 * otherwise it reads the answers from NEXUS_* variables, so it never waits on input. It returns what the installer must
 * do next, and says everything else on stderr.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, appendFile, open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { appendSecret, parseSecretsFile, replaceSecret } from "../node-base/secrets-env.ts";
import { chatgptTokenGrant } from "../protocol/secret-grants.ts";
import { configFiles, prefix, roleLinks, servicePath, stateDirs, unitNames, users } from "../node-base/node-layout.ts";
import { controlFields, probeFields } from "../node-base/node-config.ts";

const exec = promisify(execFile);

export interface Store {
  /** The machines that keep one: the control plane's machine, or every machine, each with its own. */
  machines: "control" | "every";
  file: string;
  owner: string;
  mode: number;
}

/** Each person's own credentials, beside the harness's: a directory with one file for each person, which the control plane writes. */
export const personStore = (harnessCredentials: string) => join(dirname(harnessCredentials), "people");
/** Each person's own config files, which `nexus setup sync` uploads, beside their credentials. They hold no credential, so `stores` does not list them. */
export const personSetups = (harnessCredentials: string) => join(dirname(harnessCredentials), "setups");

const harnessFile = join(stateDirs.control, "harness-credentials.json");

/**
 * Where each kind of credential lives. `person` holds each person's Claude and GitHub tokens, which the control plane
 * writes when the person signs in, so the installer never asks for them. Every other kind serves the whole install.
 * A file here is the default a new install gets. Where an existing config names its own, `locations` reads that.
 */
export const stores = {
  harness: { machines: "control", file: harnessFile, owner: `${users.control}:${users.control}`, mode: 0o600 },
  person: { machines: "control", file: personStore(harnessFile), owner: `${users.control}:${users.control}`, mode: 0o600 },
  claude: { machines: "every", file: configFiles.secrets, owner: `root:${users.probe}`, mode: 0o640 },
  githubWatch: { machines: "control", file: configFiles.githubToken, owner: `root:${users.control}`, mode: 0o640 },
  gitKey: { machines: "every", file: configFiles.gitKey, owner: `${users.probe}:${users.probe}`, mode: 0o400 },
} as const satisfies Record<string, Store>;

export const claudeNames = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
/**
 * The probe's heldSecrets, which it derives from the agent kinds. Those need zod, and this runs before npm ci, so the
 * names are copied here and credentials.test.ts checks the copy.
 */
export const heldNames: readonly string[] = [chatgptTokenGrant.name];
const login = join(prefix, roleLinks.control, "src/control/login.ts");

/** GitHub's published SSH host key fingerprints, https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints */
const githubFingerprints: ReadonlySet<string> = new Set([
  "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s",
  "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM",
  "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
]);

/** Whether a harness credentials file holds a login. Throws when it is not JSON. */
export function harnessSignedIn(text: string): boolean {
  return Object.keys((JSON.parse(text) as { credentials?: object }).credentials ?? {}).length > 0;
}

/** ssh-keyscan's output, refused unless it has keys and every key is one GitHub publishes. */
export function githubHostKeys(scan: string): string {
  const lines = scan.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"));
  if (lines.length === 0) throw new Error("ssh-keyscan found no keys for github.com");
  for (const line of lines) {
    const [, type, key] = line.trim().split(/\s+/);
    const fingerprint = `SHA256:${createHash("sha256").update(Buffer.from(key ?? "", "base64")).digest("base64").replace(/=+$/, "")}`;
    if (!githubFingerprints.has(fingerprint)) throw new Error(`github.com offered the ${type} key ${fingerprint}, which is not one GitHub publishes`);
  }
  return lines.map((line) => `${line.trim()}\n`).join("");
}

const token = (value: string) => /^[\x21-\x7e]+$/.test(value) ? undefined : "a token is one line of printable characters with no spaces";
const githubToken = (value: string) => /^[A-Za-z0-9_]+$/.test(value) ? undefined : "a GitHub token is letters, digits and underscores";
/** What is wrong with a person's token of each kind. Neither repeats the value. */
export const tokenChecks = { claude: token, github: githubToken } as const;

/** What GitHub's `GET /user` says of a token. `expires` is the github-authentication-token-expiration header as GitHub wrote it, null without one. */
export type GithubAnswer =
  | { kind: "accepted"; login: string; expires: string | null }
  | { kind: "refused" }
  | { kind: "unchecked"; reason: string };

export async function askGithub(token: string, request: Host["fetch"]): Promise<GithubAnswer> {
  try {
    const response = await request("https://api.github.com/user", {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "nexus-installer" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401) return { kind: "refused" };
    if (!response.ok) return { kind: "unchecked", reason: `GitHub answered ${response.status}` };
    const { login } = await response.json() as { login?: unknown };
    return { kind: "accepted", login: typeof login === "string" ? login : "an account GitHub did not name", expires: response.headers.get("github-authentication-token-expiration") };
  } catch (err) {
    return { kind: "unchecked", reason: `GitHub could not be reached: ${(err as Error).message}` };
  }
}

/** The GitHub token's check at the prompt: its shape, then GitHub's answer, which refuses only a 401. */
function githubTokenLive(host: Host, say: (line: string) => void) {
  return async (value: string) => {
    const wrong = githubToken(value);
    if (wrong !== undefined) return wrong;
    const answer = await askGithub(value, host.fetch);
    if (answer.kind === "refused") return "GitHub refused it with 401, so it is mistyped, expired or revoked";
    if (answer.kind === "accepted") say(`GitHub knows the token as ${answer.login}, ${answer.expires === null ? "with no expiry" : `until ${answer.expires}`}.`);
    else say(`Took the GitHub token unchecked, because ${answer.reason}. A thread that uses it fails if GitHub refuses it.`);
    return undefined;
  };
}

export interface Question {
  /** The variable that answers it without a terminal. */
  key: string;
  say: string;
}
export interface Choice {
  id: string;
  label: string;
  /** Only a person at a terminal can take it, such as a browser login. */
  terminal?: boolean;
}

export interface Answers {
  /** The value, or undefined to skip it. `check` says what is wrong with a value, if anything. */
  secret(question: Question & { check: (value: string) => string | undefined | Promise<string | undefined> }): Promise<string | undefined>;
  /** A choice's ID. The first choice is the default, and `unattended` the answer without a terminal. */
  choose(question: Question & { choices: readonly Choice[]; unattended: string }): Promise<string>;
}

/** Answers from the environment: `NAME`, or the file `NAME_FILE` names. A bad value fails rather than being skipped. */
export function scripted(env: NodeJS.ProcessEnv): Answers {
  const value = async (key: string) => {
    if (env[key]) return env[key];
    const file = env[`${key}_FILE`];
    return file ? (await readFile(file, "utf8")).trim() : undefined;
  };
  return {
    async secret({ key, check }) {
      const answer = await value(key);
      const wrong = answer === undefined ? undefined : await check(answer);
      if (wrong !== undefined) throw new Error(`${key}: ${wrong}`);
      return answer;
    },
    async choose({ key, choices, unattended }) {
      const answer = await value(key) ?? unattended;
      const open = choices.filter((c) => !c.terminal);
      if (!open.some((c) => c.id === answer)) throw new Error(`${key} is ${answer}, and without a terminal must be one of ${open.map((c) => c.id).join(", ")}`);
      return answer;
    },
  };
}

function readLine(prompt: string, hidden: boolean): Promise<string> {
  const { stdin, stderr } = process;
  stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((done) => {
    let line = "";
    const finish = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write("\n");
      done(line);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n" || char === "\u0004") return finish();
        if (char === "\u0003") {
          stdin.setRawMode(false);
          stderr.write("\n");
          process.exit(130);
        }
        if (char === "\u007f" || char === "\b") {
          if (line !== "" && !hidden) stderr.write("\b \b");
          line = line.slice(0, -1);
        } else if (char >= " ") {
          line += char;
          if (!hidden) stderr.write(char);
        }
      }
    };
    stdin.on("data", onData);
  });
}

export function terminal(): Answers {
  return {
    async secret({ say, check }) {
      for (;;) {
        const answer = (await readLine(`${say} `, true)).trim();
        if (answer === "") return undefined;
        const wrong = await check(answer);
        if (wrong === undefined) return answer;
        console.error(`That is not it: ${wrong}. Try again, or press Enter to skip.`);
      }
    },
    async choose({ say, choices }) {
      console.error(say);
      choices.forEach((c, i) => console.error(`  ${i + 1}. ${c.label}${i === 0 ? " (the default)" : ""}`));
      for (;;) {
        const answer = (await readLine(`Choose 1 to ${choices.length}: `, false)).trim();
        if (answer === "") return choices[0]!.id;
        const chosen = choices[Number(answer) - 1] ?? choices.find((c) => c.id === answer);
        if (chosen !== undefined) return chosen.id;
      }
    },
  };
}

/** The machine, as root. Tests give a temporary directory instead. */
export interface Host {
  read(path: string): Promise<string | undefined>;
  exists(path: string): Promise<boolean>;
  /** Replaces the file with `text` through a temporary file, with the store's mode and owner. */
  write(path: string, text: string, store: { mode: number; owner: string }): Promise<void>;
  /** Adds to the end of an existing file, keeping its mode and owner. */
  append(path: string, text: string): Promise<void>;
  /** Gives a file a command made the store's mode and owner. */
  own(path: string, store: { mode: number; owner: string }): Promise<void>;
  /** Runs a command and returns its stdout, or with `interactive` gives it the terminal, its stdout going to stderr. */
  run(program: string, args: readonly string[], options?: { interactive?: boolean }): Promise<string>;
  fetch(url: string, init: RequestInit): Promise<Response>;
}

/** Through the open file rather than its path, so an owner of the directory cannot swap in a symlink first. */
async function ownOpen(file: FileHandle, { mode, owner }: { mode: number; owner: string }): Promise<void> {
  const [user, group] = owner.split(":");
  const uid = Number((await exec("id", ["-u", user!])).stdout);
  const gid = Number((await exec("getent", ["group", group!])).stdout.split(":")[2]);
  await file.chown(uid, gid);
  await file.chmod(mode);
}

export const system: Host = {
  read: (path) => readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  }),
  exists: (path) => access(path).then(() => true, () => false),
  async write(path, text, { mode, owner }) {
    const temporary = `${path}.${process.pid}.tmp`;
    await rm(temporary, { force: true });
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try {
      await ownOpen(file, { mode, owner });
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  },
  append: (path, text) => appendFile(path, text),
  async own(path, store) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await ownOpen(file, store);
    } finally {
      await file.close();
    }
  },
  async run(program, args, options) {
    if (!options?.interactive) return (await exec(program, [...args], { maxBuffer: 1024 * 1024 })).stdout;
    const child = spawn(program, args, { stdio: ["inherit", 2, "inherit"] });
    const code = await new Promise<number | null>((done, failed) => child.on("error", failed).on("exit", done));
    if (code !== 0) throw new Error(`${program} exited with ${code}`);
    return "";
  },
  fetch: (url, init) => fetch(url, init),
};

export interface Locations { harness: string; secrets: string; gitKey: string; githubWatch: string | undefined; githubApp: boolean; node: string | undefined }

/** Where this machine's credentials are: what control.json and probe.json name, or else the stores' files. */
export async function locations(host: Pick<Host, "read">): Promise<Locations> {
  const control = controlFields(JSON.parse(await host.read(configFiles.control) ?? "{}"), configFiles.control);
  const probe = probeFields(JSON.parse(await host.read(configFiles.probe) ?? "{}"), configFiles.probe);
  return {
    harness: control.harnessCredentials ?? stores.harness.file,
    secrets: probe.secretsFile ?? stores.claude.file,
    gitKey: probe.gitKeyFile ?? stores.gitKey.file,
    githubWatch: control.githubTokenFile,
    githubApp: control.githubAppId !== undefined,
    node: probe.node,
  };
}

/**
 * What the installer does after: rewrite the configs for a new git key, or with github.tokenFile under the deployer's
 * lock, restart the probe, or install the control plane again.
 */
export type FollowUp = "config" | "watch" | "probe" | "control";

/** Fills `next` as it goes, so a run that fails partway still says what its writes need. */
export async function provision(role: "control" | "node", host: Host, answers: Answers, say: (line: string) => void, next = new Set<FollowUp>()): Promise<Set<FollowUp>> {
  const here = (store: Store) => store.machines === "every" || role === "control";
  const at = await locations(host);

  if (here(stores.harness)) {
    const file = at.harness;
    if (harnessSignedIn(await host.read(file) ?? "{}")) say(`Left the harness's login in ${file} alone.`);
    else {
      let how: string;
      for (;;) {
        how = await answers.choose({
          key: "NEXUS_HARNESS_LOGIN",
          say: "The harness runs every Nexus agent, and the control plane starts once it is signed in. How should it reach OpenAI?",
          choices: [{ id: "chatgpt", label: "Sign in with ChatGPT", terminal: true }, { id: "api-key", label: "An OpenAI API key" }, { id: "skip", label: "Skip for now" }],
          unattended: "api-key",
        });
        if (how !== "chatgpt") break;
        say("The browser's last step goes to port 1455 on this machine, so when that page fails to load, paste the address it ended on.");
        const [user] = stores.harness.owner.split(":");
        try {
          await host.run("runuser", ["-u", user!, "--", "env", `PATH=${servicePath}`, "node", login, configFiles.control], { interactive: true });
          next.add("control");
          break;
        } catch (err) {
          say(`The ChatGPT login failed: ${(err as Error).message}.`);
        }
      }
      if (how === "api-key") {
        const key = await answers.secret({ key: "NEXUS_OPENAI_API_KEY", say: "Paste the OpenAI API key, or press Enter to skip:", check: token });
        if (key !== undefined) {
          const { deviceId } = JSON.parse(await host.read(file) ?? "{}") as { deviceId?: string };
          const credentials = { deviceId: deviceId ?? randomUUID(), credentials: { openai: { type: "api_key", key } } };
          await host.write(file, `${JSON.stringify(credentials, null, 2)}\n`, stores.harness);
          say(`Wrote the API key to ${file}. A harness on an API key hands pylons no ChatGPT login, so pi in a pylon needs its own.`);
          next.add("control");
        }
      }
    }
  }

  const addSecret = async (name: string, value: string) => {
    const file = at.secrets;
    const text = await host.read(file);
    const line = appendSecret(file, text ?? "", name, value, heldNames);
    if (text === undefined) await host.write(file, line, stores.claude);
    else await host.append(file, line);
    say(`Added ${name} to ${file}.`);
    next.add("probe");
  };

  const secrets = parseSecretsFile(at.secrets, await host.read(at.secrets) ?? "", heldNames);
  const claudeName = claudeNames.find((name) => secrets.names().includes(name));
  if (claudeName !== undefined) say(`Left ${claudeName} in ${at.secrets} alone.`);
  else {
    const value = await answers.secret({
      key: "NEXUS_CLAUDE_TOKEN",
      say: "Claude workers and reviewers need a Claude token, which `claude setup-token` prints wherever Claude Code runs with a browser, or an Anthropic API key. Paste it, or press Enter to skip:",
      check: token,
    });
    if (value !== undefined) await addSecret(value.startsWith("sk-ant-api") ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN", value);
  }

  const existing = secrets.value("GH_TOKEN");
  let github = existing;
  if (existing !== undefined) say(`Left GH_TOKEN in ${at.secrets} alone.`);
  else {
    github = await answers.secret({
      key: "NEXUS_GH_TOKEN",
      say: "Pylons use a GitHub token for gh and git over HTTPS: a fine-grained token for all repositories with Administration and Contents read and write. Paste it, or press Enter to skip:",
      check: githubTokenLive(host, say),
    });
    if (github !== undefined) await addSecret("GH_TOKEN", github);
  }

  if (here(stores.githubWatch)) {
    const { file } = stores.githubWatch;
    if (at.githubApp) say(`Left GitHub App configuration in ${configFiles.control} alone.`);
    else if (at.githubWatch !== undefined) say(`Left github.tokenFile ${at.githubWatch} in ${configFiles.control} alone.`);
    else if (github !== undefined && githubToken(github) === undefined) {
      const kept = await host.exists(file);
      const watch = await answers.choose({
        key: "NEXUS_GITHUB_WATCH",
        say: kept
          ? `${file} exists, and ${configFiles.control} names no github.tokenFile. Name it, for the pull request watch and the review loop?`
          : "Give the control plane the same GitHub token, for the pull request watch and the review loop? They also read pull requests, checks and commit statuses, and a landing merges, so the token needs those permissions too.",
        choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
        // Without a terminal, a run turns the watch on only for a token it was given, never on an install that had one.
        unattended: existing === undefined ? "yes" : "no",
      });
      if (watch === "yes") {
        if (kept) say(`Left ${file} alone.`);
        else await host.write(file, `${github}\n`, stores.githubWatch);
        say(`The installer names ${file} as github.tokenFile in ${configFiles.control} next.`);
        next.add("watch");
        next.add("control");
      }
    }
  }

  const key = at.gitKey;
  if (await host.exists(key)) say(`Left the git SSH key ${key} alone.`);
  else if (await answers.choose({
    key: "NEXUS_GIT_KEY",
    say: "Pylons clone and push over SSH with a key that stays on this machine. Make one?",
    choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
    unattended: "yes",
  }) === "yes") {
    let known: string | undefined;
    try {
      known = githubHostKeys(await host.run("ssh-keyscan", ["-t", "rsa,ecdsa,ed25519", "github.com"]));
    } catch (err) {
      say(`Made no git SSH key, because github.com's host keys could not be checked: ${(err as Error).message.trim()}. Rerun the installer to try again.`);
    }
    if (known !== undefined) {
      if (await host.exists(configFiles.gitKnownHosts)) say(`Left ${configFiles.gitKnownHosts} alone.`);
      else await host.write(configFiles.gitKnownHosts, known, { mode: 0o644, owner: "root:root" });
      await host.run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `nexus@${at.node ?? "node"}`, "-f", key]);
      await host.own(key, stores.gitKey);
      say(`Made the git SSH key ${key}. Add its public key to the GitHub account the pylons push as, at https://github.com/settings/ssh/new:`);
      say((await host.read(`${key}.pub`) ?? "").trim());
      next.add("config");
    }
  }
  return next;
}

export const rotatable = ["claude", "github"] as const;
export type Rotatable = (typeof rotatable)[number];

const claudeNameOf = (value: string) => value.startsWith("sk-ant-api") ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * Replaces this machine's stored `kind` of credential with one the person gives, through `host.write`, restarts what
 * reads it, and says what still holds the old value. A machine that stores none is refused, as the install asks for it.
 */
export async function rotate(kind: Rotatable, role: "control" | "node", host: Host, answers: Answers, say: (line: string) => void): Promise<void> {
  const at = await locations(host);
  const read = new Map<string, string | undefined>();
  const reading = async (path: string) => {
    const text = await host.read(path);
    read.set(path, text);
    return text;
  };
  /** Before the first write, so a file another run replaced while the person was asked is not overwritten from what this one read. */
  const unchanged = async () => {
    for (const [path, text] of read) {
      if (await host.read(path) !== text) throw new Error(`${path} changed while the token was asked for, so nothing was replaced. Rerun --rotate ${kind}`);
    }
  };
  const text = await reading(at.secrets) ?? "";
  const secrets = parseSecretsFile(at.secrets, text, heldNames);
  const restarts = new Set<string>();
  const replace = async (name: string, value: string) => {
    await host.write(at.secrets, replaceSecret(at.secrets, text, name, value, heldNames), stores.claude);
    say(`Replaced ${name} in ${at.secrets}.`);
    restarts.add(unitNames.probe);
  };
  const others = (name: string) => [
    `Each running pylon on this node that was granted ${name} keeps the old value until it boots again, as on a wake after a pause or nexus archive then nexus unarchive, because a pylon takes its secrets only at boot.`,
    `Every other node keeps its own ${name} in its own secrets.env. nexus nodes lists them. Run sudo deploy/install.sh --rotate ${kind} on each.`,
  ];
  const still: string[] = [];
  try {
    if (kind === "claude") {
      const held = claudeNames.filter((name) => secrets.names().includes(name));
      if (held.length === 0) throw new Error(`${at.secrets} holds no Claude token to replace. deploy/install.sh asks for one`);
      const value = await answers.secret({
        key: "NEXUS_CLAUDE_TOKEN",
        say: `Paste the new ${held.join(" or ")}, or press Enter to change nothing:`,
        check: (value) => token(value) ?? (held.includes(claudeNameOf(value)) ? undefined : `it would be ${claudeNameOf(value)}, and ${at.secrets} holds ${held.join(" and ")}, so give one of that kind`),
      });
      if (value === undefined) return say("Changed nothing.");
      const name = claudeNameOf(value);
      await unchanged();
      await replace(name, value);
      still.push(...others(name), "The old token works until it expires or is revoked.");
      return;
    }
    const old = secrets.value("GH_TOKEN");
    const watchFile = role === "control" ? at.githubWatch : undefined;
    const watch = watchFile === undefined ? undefined : (await reading(watchFile))?.trim();
    if (old === undefined && watch === undefined) throw new Error(`neither ${at.secrets} nor a github.tokenFile holds a GitHub token to replace. deploy/install.sh asks for one`);
    const value = await answers.secret({ key: "NEXUS_GH_TOKEN", say: "Paste the new GitHub token, or press Enter to change nothing:", check: githubTokenLive(host, say) });
    if (value === undefined) return say("Changed nothing.");
    await unchanged();
    if (old !== undefined) {
      await replace("GH_TOKEN", value);
      still.push(...others("GH_TOKEN"));
    }
    if (watch !== undefined && (old === undefined || watch === old)) {
      await host.write(watchFile!, `${value}\n`, stores.githubWatch);
      say(`Replaced the token in github.tokenFile ${watchFile}.`);
      restarts.add(unitNames.control);
    } else if (watch !== undefined) {
      still.push(`github.tokenFile ${watchFile} holds a token other than GH_TOKEN, so it was left alone. Replace it as deploy/README.md describes, then restart the control plane.`);
    }
    if (role === "node") still.push(`The control plane's github.tokenFile, if it holds the same token, is on the control plane's machine. Run sudo deploy/install.sh --rotate github there.`);
    still.push("GitHub accepts the old token until you revoke it, at https://github.com/settings/tokens, once every copy is replaced.");
  } finally {
    const failed: string[] = [];
    for (const unit of restarts) {
      await host.run("systemctl", ["try-restart", unit]).then(() => say(`Restarted ${unit} if it ran.`), (err: unknown) => {
        failed.push(`${unit} did not restart: ${(err as Error).message}. Run sudo systemctl restart ${unit}`);
      });
    }
    if (still.length > 0) say("Still holding the old value:");
    for (const line of [...failed, ...still]) say(`- ${line}`);
    if (failed.length > 0) throw new Error(failed.join(". "));
  }
}
