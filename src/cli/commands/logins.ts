import { chatgptRedirect, isLoginKind, loginKinds, loginNames, loginRoutes, tokenKinds, type LoginKind, type Logins, type TokenKind } from "../../contract/logins.ts";
import { CliError, UsageError } from "../transport.ts";
import { pollUntil, readLine, readPipedSecret, request, table, type Command } from "../kit.ts";

const tokenFrom: Readonly<Record<TokenKind, string>> = {
  claude: "claude setup-token prints one",
  github: "a fine-grained token with contents and pull requests, read and write (or GitHub App browser sign-in when configured)",
};

function kindOf(arg: string): LoginKind {
  if (isLoginKind(arg)) return arg;
  throw new UsageError(`no login ${arg}: the logins are ${loginKinds.join(", ")}`);
}

const stateOf = (l: Logins, kind: LoginKind) => {
  const broken = l.broken[kind];
  return broken !== undefined ? `broken since ${broken.at}, as ${broken.why}. Run nexus login ${kind}` : l.set[kind] ? "set" : "not set";
};
const loginsText = (l: Logins) => `Logins of ${l.person}:\n${table(["Login", "State"], loginKinds.map((kind) => [kind, stateOf(l, kind)]))}`;

export const loginsCommands: Readonly<Record<string, Command>> = {
  login: {
    help: [
      `  nexus login ${tokenKinds.join("|")} < TOKEN`,
      `    store your own token, read from stdin, for your pylons; ${tokenKinds.map((kind) => `${kind}: ${tokenFrom[kind]}`).join("; ")}`,
      "  nexus login github",
      "    on an install with a GitHub App, sign in via browser device flow instead of piping a token",
      "  nexus login chatgpt",
      "    sign in to ChatGPT for your Codex sessions: approve the URL it prints in a browser, then paste the address the browser lands on",
    ],
    args: [1, 1],
    async run(api, [arg], _, __, { io }) {
      const kind = kindOf(arg!);
      if (kind === "chatgpt") {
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
      const token = await readPipedSecret(io.stdin, `nexus login ${kind}`, "token");
      const logins = await request(api, loginRoutes.set, { kind, body: { token } });
      return { json: logins, text: `Stored your ${loginNames[kind]} token.\n${loginsText(logins)}` };
    },
  },
  logout: {
    help: [`  nexus logout ${loginKinds.join("|")}`, "    remove your own token of that kind"],
    args: [1, 1],
    async run(api, [arg]) {
      const kind = kindOf(arg!);
      const logins = await request(api, loginRoutes.remove, { kind });
      return { json: logins, text: `Removed your ${loginNames[kind]} token, if one was set.\n${loginsText(logins)}` };
    },
  },
  logins: {
    help: ["  nexus logins", "    which of your own tokens the control plane holds, never their values"],
    args: [0, 0],
    async run(api) {
      const logins = await request(api, loginRoutes.list, {});
      return { json: logins, text: loginsText(logins) };
    },
  },
};
