import { antigravityRedirect, chatgptRedirect, isLoginKind, loginKinds, loginNames, loginRoutes, tokenKinds, type Logins, type TokenKind } from "../../contract/logins.ts";
import { CliError, UsageError } from "../errors.ts";
import { request, type Api } from "../client.ts";
import type { Command } from "../command.ts";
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
  if (isLoginKind(arg)) return arg;
  const { set } = await request(api, loginRoutes.list, {});
  if (Object.hasOwn(set, arg)) return arg;
  throw new UsageError(`no login ${arg}: the logins are ${Object.keys(set).join(", ")}`);
}
/** What a login holds: a kind's token, or a harness's key. */
const heldBy = (login: string) => isLoginKind(login) ? `${loginNames[login]} token` : `${login} key`;

const stateOf = (l: Logins, kind: string) => {
  const broken = l.broken[kind];
  return broken !== undefined ? `broken since ${broken.at}, as ${broken.why}. Run nexus login ${kind}` : l.set[kind] ? "set" : "not set";
};
const loginsText = (l: Logins) => `Logins of ${l.person}:\n${table(["Login", "State"], Object.keys(l.set).map((kind) => [kind, stateOf(l, kind)]))}`;

export const loginsCommands: Readonly<Record<string, Command>> = {
  login: {
    help: [
      `  nexus login ${tokenKinds.join("|")} < TOKEN`,
      `    store your own token, read from stdin, for your pylons; ${tokenKinds.map((kind) => `${kind}: ${tokenFrom[kind]}`).join("; ")}`,
      "  nexus login github",
      "    on an install with a GitHub App, sign in via browser device flow instead of piping a token",
      "  nexus login chatgpt",
      "    sign in to ChatGPT for your Codex sessions: approve the URL it prints in a browser, then paste the address the browser lands on",
      "  nexus login antigravity",
      "    on a one-person install, sign the install in to Google for Antigravity: open the link it prints, sign in, then paste the code the page shows",
      "  nexus login HARNESS < KEY",
      "    store your own key for a harness that signs in with one, read from stdin, for your pylons; nexus logins names each",
    ],
    args: [1, 1],
    async run(api, [arg], _, __, { io }) {
      if (arg === "antigravity") {
        const { readLine } = await import("../prompt.ts");
        const { url, endsAt } = await request(api, loginRoutes.startAntigravity, {});
        const code = await readLine({ input: io.stdin, output: io.stderr }, `Open this link in a browser and sign in with Google:\n\n  ${url}\n\nThe browser then lands on ${antigravityRedirect}, which shows a code. Paste it here before ${endsAt}:\n`);
        if (code === null || code.trim() === "") throw new UsageError(`nexus login antigravity read no code. The sign-in stays pending until ${endsAt}, and nexus login antigravity starts it again`);
        const login = await request(api, loginRoutes.finishAntigravity, { body: { code: code.trim() } });
        return { json: login, text: "Signed in to Google for Antigravity. The control plane keeps the login, refreshes it, and hands its token to every probe." };
      }
      const kind = await loginOf(api, arg!);
      if (kind === "chatgpt") {
        const { readLine } = await import("../prompt.ts");
        const { url, endsAt } = await request(api, loginRoutes.startChatgpt, {});
        const pasted = await readLine({ input: io.stdin, output: io.stderr }, `Open this URL in a browser and approve:\n\n  ${url}\n\nThe browser then lands on an address that starts with ${chatgptRedirect}, which fails to load. Copy that whole address and paste it here before ${endsAt}:\n`);
        if (pasted === null || pasted.trim() === "") throw new UsageError(`nexus login chatgpt read no address. The sign-in stays pending until ${endsAt}, and nexus login chatgpt starts it again`);
        const logins = await request(api, loginRoutes.finishChatgpt, { body: { url: pasted.trim() } });
        return { json: logins, text: `Signed in to ChatGPT. Your Codex sessions run on this login, and the control plane keeps it fresh.\n${loginsText(logins)}` };
      }
      if (kind === "github" && io.stdin.isTTY === true) {
        let started;
        try {
          started = await request(api, loginRoutes.startGithub, {});
        } catch (err) {
          if (err instanceof CliError && (err.code === "no-github-app" || err.status === 404)) {
            const { readPipedSecret } = await import("../prompt.ts");
            await readPipedSecret(io.stdin, `nexus login ${kind}`, "token");
          }
          throw err;
        }
        io.stderr.write(`Open this URL in a browser and enter the code:\n\n  ${started.verificationUri}\n  Code: ${started.userCode}\n\nWaiting for GitHub approval (before ${started.expiresAt})...\n`);
        const parsedDeadline = Date.parse(started.expiresAt);
        const deadlineMs = Number.isFinite(parsedDeadline) ? Math.max(0, parsedDeadline - Date.now()) : 15 * 60_000;
        let intervalMs = Math.max(0, started.intervalSeconds * 1000);
        const logins = await pollUntil({
          deadlineMs,
          everyMs: () => intervalMs,
          delayFirst: true,
          tolerateUnreachable: true,
          tolerateStatus: [503],
          timedOut: () => new CliError("failed", `GitHub sign-in expired at ${started.expiresAt}. Run nexus login github to start again`),
          shown: {
            to: io.stderr,
            state: () => undefined,
            stopped: () => "Stopped waiting for GitHub sign-in.",
          },
        }, async () => {
          const polled = await request(api, loginRoutes.pollGithub, {});
          if (polled.status === "complete") return polled.logins;
          intervalMs = Math.max(0, polled.intervalSeconds * 1000);
          return undefined;
        });
        return { json: logins, text: `Signed in to GitHub. Your pylons run on this login, and the control plane keeps it fresh.\n${loginsText(logins)}` };
      }
      const { readPipedSecret } = await import("../prompt.ts");
      const token = await readPipedSecret(io.stdin, `nexus login ${kind}`, isLoginKind(kind) ? "token" : "key");
      const logins = await request(api, loginRoutes.set, { kind, body: { token } });
      return { json: logins, text: `Stored your ${heldBy(kind)}.\n${loginsText(logins)}` };
    },
  },
  logout: {
    help: [`  nexus logout ${loginKinds.join("|")}|HARNESS`, "    remove your own token of that kind, or your key for that harness"],
    args: [1, 1],
    async run(api, [arg]) {
      const kind = await loginOf(api, arg!);
      const logins = await request(api, loginRoutes.remove, { kind });
      return { json: logins, text: `Removed your ${heldBy(kind)}, if one was set.\n${loginsText(logins)}` };
    },
  },
  logins: {
    help: ["  nexus logins", "    which of your own tokens and keys the control plane holds, never their values"],
    args: [0, 0],
    async run(api) {
      const logins = await request(api, loginRoutes.list, {});
      return { json: logins, text: loginsText(logins) };
    },
  },
};
