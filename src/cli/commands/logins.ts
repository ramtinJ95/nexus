import {
  antigravityRedirect, chatgptRedirect, codexRedirect, isPersonLoginKind, personLoginKinds, loginNames, loginRoutes, tokenKinds,
  type GithubSignIn, type GithubSignInPoll, type Logins, type TokenKind,
} from "../../contract/logins.ts";
import { loginTable, type LoginEntryId } from "../../util/logins.ts";
import { CliError, UsageError } from "../errors.ts";
import { request, type Api } from "../client.ts";
import type { Command, Io, Result } from "../command.ts";
import { table } from "../format.ts";
import { pollUntil } from "../wait.ts";

const tokenFrom: Readonly<Record<TokenKind, string>> = {
  claude: "claude setup-token prints one",
  github: "a fine-grained token with contents and pull requests, read and write (or GitHub App browser sign-in when configured)",
};

/**
 * A login kind, or a harness that signs in with a key, which only the control plane knows, as its definitions may be
 * its own. So any other name is asked of it, before a key is read.
 */
async function loginOf(api: Api, arg: string): Promise<string> {
  if (isPersonLoginKind(arg)) return arg;
  const { set } = await request(api, loginRoutes.list, {});
  if (Object.hasOwn(set, arg)) return arg;
  throw new UsageError(`no login ${arg}: the logins are ${Object.keys(set).join(", ")}`);
}
/** What a login holds: a kind's token, or a harness's key. */
const heldBy = (login: string) => isPersonLoginKind(login) ? `${loginNames[login]} token` : Object.hasOwn(loginTable, login) ? `${loginTable[login as LoginEntryId].label} login` : `${login} key`;

const stateOf = (l: Logins, kind: string) => {
  const broken = l.broken[kind];
  return broken !== undefined ? `broken since ${broken.at}, as ${broken.why}. Run nexus login ${kind}` : l.set[kind] ? "set" : "not set";
};
const loginsText = (l: Logins) => `Logins of ${l.person}:\n${table(["Login", "State"], Object.keys(l.set).map((kind) => [kind, stateOf(l, kind)]))}`;

type LoginFlowKind = "token" | "browser-paste" | "device-poll";

interface TokenSpec { readonly kind: "token" }
interface BrowserPasteSpec {
  readonly kind: "browser-paste";
  readonly start: (api: Api) => Promise<{ url: string; endsAt: string }>;
  readonly prompt: (url: string, endsAt: string) => string;
  readonly missing: (endsAt: string) => string;
  readonly finish: (api: Api, value: string) => Promise<Result>;
}
interface DevicePollSpec {
  readonly kind: "device-poll";
  readonly start: (api: Api) => Promise<GithubSignIn>;
  readonly poll: (api: Api) => Promise<GithubSignInPoll>;
  readonly fallback: (err: CliError) => boolean;
  readonly prompt: (started: GithubSignIn) => string;
  readonly expired: (expiresAt: string) => string;
  readonly stopped: string;
  readonly done: (logins: Logins) => Result;
}
type ProviderSpec = TokenSpec | BrowserPasteSpec | DevicePollSpec;

/** Sign-in flow specification for every entry of `loginTable` in `src/util/logins.ts`. */
const providers: Readonly<Record<LoginEntryId, ProviderSpec>> = {
  claude: { kind: "token" },
  github: {
    kind: "device-poll",
    start: (api) => request(api, loginRoutes.startGithub, {}),
    poll: (api) => request(api, loginRoutes.pollGithub, {}),
    fallback: (err) => err.code === "no-github-app" || err.status === 404,
    prompt: (started) => `Open this URL in a browser and enter the code:\n\n  ${started.verificationUri}\n  Code: ${started.userCode}\n\nWaiting for GitHub approval (before ${started.expiresAt})...\n`,
    expired: (expiresAt) => `GitHub sign-in expired at ${expiresAt}. Run nexus login github to start again`,
    stopped: "Stopped waiting for GitHub sign-in.",
    done: (logins) => ({ json: logins, text: `Signed in to GitHub. Your pylons run on this login, and the control plane keeps it fresh.\n${loginsText(logins)}` }),
  },
  chatgpt: {
    kind: "browser-paste",
    start: (api) => request(api, loginRoutes.startChatgpt, {}),
    prompt: (url, endsAt) => `Open this URL in a browser and approve:\n\n  ${url}\n\nThe browser then lands on an address that starts with ${chatgptRedirect}, which fails to load. Copy that whole address and paste it here before ${endsAt}:\n`,
    missing: (endsAt) => `nexus login chatgpt read no address. The sign-in stays pending until ${endsAt}, and nexus login chatgpt starts it again`,
    finish: async (api, url) => {
      const logins = await request(api, loginRoutes.finishChatgpt, { body: { url } });
      return { json: logins, text: `Signed in to ChatGPT. Your Codex sessions run on this login, and the control plane keeps it fresh.\n${loginsText(logins)}` };
    },
  },
  "chatgpt-codex": {
    kind: "browser-paste",
    start: (api) => request(api, loginRoutes.startCodex, {}),
    prompt: (url, endsAt) => `Open this URL in a browser and approve:\n\n  ${url}\n\nThe browser then lands on an address that starts with ${codexRedirect}, which fails to load. Copy that whole address and paste it here before ${endsAt}:\n`,
    missing: (endsAt) => `nexus login chatgpt-codex read no address. The sign-in stays pending until ${endsAt}, and nexus login chatgpt-codex starts it again`,
    finish: async (api, url) => {
      const logins = await request(api, loginRoutes.finishCodex, { body: { url } });
      return { json: logins, text: `Signed in to ChatGPT for Codex. pi's openai-codex provider and the Codex tools in pylons run on this login from their next boot, and the control plane keeps it fresh.\n${loginsText(logins)}` };
    },
  },
  antigravity: {
    kind: "browser-paste",
    start: (api) => request(api, loginRoutes.startAntigravity, {}),
    prompt: (url, endsAt) => `Open this link in a browser and sign in with Google:\n\n  ${url}\n\nThe browser then lands on ${antigravityRedirect}, which shows a code. Paste it here before ${endsAt}:\n`,
    missing: (endsAt) => `nexus login antigravity read no code. The sign-in stays pending until ${endsAt}, and nexus login antigravity starts it again`,
    finish: async (api, code) => {
      const login = await request(api, loginRoutes.finishAntigravity, { body: { code } });
      return { json: login, text: "Signed in to Google for Antigravity. The control plane keeps the login, refreshes it, and hands its token to every probe." };
    },
  },
};

const flows: { [K in LoginFlowKind]: (api: Api, kind: string, spec: Extract<ProviderSpec, { kind: K }>, io: Io) => Promise<Result> } = {
  async token(api, kind, _spec, io) {
    const { readPipedSecret } = await import("../prompt.ts");
    const token = await readPipedSecret(io.stdin, `nexus login ${kind}`, isPersonLoginKind(kind) ? "token" : "key");
    const logins = await request(api, loginRoutes.set, { kind, body: { token } });
    return { json: logins, text: `Stored your ${heldBy(kind)}.\n${loginsText(logins)}` };
  },
  async "browser-paste"(api, _kind, spec, io) {
    const { readLine } = await import("../prompt.ts");
    const { url, endsAt } = await spec.start(api);
    const pasted = await readLine({ input: io.stdin, output: io.stderr }, spec.prompt(url, endsAt));
    if (pasted === null || pasted.trim() === "") throw new UsageError(spec.missing(endsAt));
    return await spec.finish(api, pasted.trim());
  },
  async "device-poll"(api, kind, spec, io) {
    if (io.stdin.isTTY !== true) return await flows.token(api, kind, { kind: "token" }, io);
    let started: GithubSignIn;
    try {
      started = await spec.start(api);
    } catch (err) {
      if (err instanceof CliError && spec.fallback(err)) {
        return await flows.token(api, kind, { kind: "token" }, io);
      }
      throw err;
    }
    io.stderr.write(spec.prompt(started));
    const parsedDeadline = Date.parse(started.expiresAt);
    const deadlineMs = Number.isFinite(parsedDeadline) ? Math.max(0, parsedDeadline - Date.now()) : 15 * 60_000;
    let intervalMs = Math.max(0, started.intervalSeconds * 1000);
    const logins = await pollUntil({
      deadlineMs,
      everyMs: () => intervalMs,
      delayFirst: true,
      tolerateUnreachable: true,
      tolerateStatus: [503],
      timedOut: () => new CliError("failed", spec.expired(started.expiresAt)),
      shown: {
        to: io.stderr,
        state: () => undefined,
        stopped: () => spec.stopped,
      },
    }, async () => {
      const polled = await spec.poll(api);
      if (polled.status === "complete") return polled.logins;
      intervalMs = Math.max(0, polled.intervalSeconds * 1000);
      return undefined;
    });
    return spec.done(logins);
  },
};

function runFlow(api: Api, kind: string, spec: ProviderSpec, io: Io): Promise<Result> {
  return (flows[spec.kind] as (api: Api, kind: string, spec: ProviderSpec, io: Io) => Promise<Result>)(api, kind, spec, io);
}

export const loginsCommands: Readonly<Record<string, Command>> = {
  login: {
    help: [
      `  nexus login ${tokenKinds.join("|")} < TOKEN`,
      `    store your own token, read from stdin, for your pylons; ${tokenKinds.map((kind) => `${kind}: ${tokenFrom[kind]}`).join("; ")}`,
      "  nexus login github",
      "    on an install with a GitHub App, sign in via browser device flow instead of piping a token",
      "  nexus login chatgpt",
      "    sign in to ChatGPT for your Codex sessions: approve the URL it prints in a browser, then paste the address the browser lands on",
      "  nexus login chatgpt-codex",
      "    on a one-person install, sign the install in to ChatGPT through Codex's client, for pi's openai-codex provider and the Codex tools in pylons: approve the URL it prints, then paste the address the browser lands on",
      "  nexus login antigravity",
      "    on a one-person install, sign the install in to Google for Antigravity: open the link it prints, sign in, then paste the code the page shows",
      "  nexus login HARNESS < KEY",
      "    store your own key for a harness that signs in with one, read from stdin, for your pylons; nexus logins names each",
    ],
    args: [1, 1],
    async run(api, [arg], _, __, { io }) {
      const known = Object.hasOwn(loginTable, arg!) ? arg as LoginEntryId : null;
      const kind = known !== null && !loginTable[known].person ? known : await loginOf(api, arg!);
      const spec: ProviderSpec = known !== null ? providers[known] : { kind: "token" };
      return await runFlow(api, kind, spec, io);
    },
  },
  logout: {
    help: [`  nexus logout ${personLoginKinds.join("|")}|chatgpt-codex|HARNESS`, "    remove your own token of that kind, the install's Codex login, or your key for that harness"],
    args: [1, 1],
    async run(api, [arg]) {
      const kind = await loginOf(api, arg!);
      const logins = await request(api, loginRoutes.remove, { kind });
      return { json: logins, text: `Removed your ${heldBy(kind)}, if one was set.\n${loginsText(logins)}` };
    },
  },
  logins: {
    help: ["  nexus logins", "    which of your own tokens and keys the control plane holds, and on a one-person install whether its Codex login is signed in, never their values"],
    args: [0, 0],
    async run(api) {
      const logins = await request(api, loginRoutes.list, {});
      return { json: logins, text: loginsText(logins) };
    },
  },
};
