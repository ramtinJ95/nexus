import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { loginKinds, loginRoutes, tokenKinds, type LoginKind, type Logins } from "../../contract/logins.ts";
import { CliError, UsageError } from "../transport.ts";
import { request, table, type Command, type Terminal } from "../kit.ts";

const looks: Readonly<Record<LoginKind, { name: string; from: string }>> = {
  claude: { name: "Claude", from: "claude setup-token prints one" },
  github: { name: "GitHub", from: "a fine-grained token with contents and pull requests, read and write (or GitHub App browser sign-in when configured)" },
  chatgpt: { name: "ChatGPT", from: "no token: it prints a URL to approve in a browser, then reads the address the browser lands on" },
};

function kindOf(arg: string): LoginKind {
  if ((loginKinds as readonly string[]).includes(arg)) return arg as LoginKind;
  throw new UsageError(`no login ${arg}: the logins are ${loginKinds.join(", ")}`);
}

const stateOf = (l: Logins, kind: LoginKind) => {
  const broken = l.broken[kind];
  return broken !== undefined ? `broken since ${broken.at}, as ${broken.why}. Run nexus login ${kind}` : l.set[kind] ? "set" : "not set";
};
const loginsText = (l: Logins) => `Logins of ${l.person}:\n${table(["Login", "State"], loginKinds.map((kind) => [kind, stateOf(l, kind)]))}`;

/** The first line typed or piped after `prompt`, or null once stdin closes. */
async function lineAfter(terminal: Terminal, prompt: string): Promise<string | null> {
  terminal.output.write(prompt);
  const lines = createInterface({ input: terminal.input, terminal: false });
  const line = await new Promise<string | null>((resolve) => {
    lines.once("line", resolve);
    lines.once("close", () => resolve(null));
  });
  lines.close();
  return line;
}

export const loginsCommands: Readonly<Record<string, Command>> = {
  login: {
    help: [
      `  nexus login ${tokenKinds.join("|")} < TOKEN`,
      `    store your own token, read from stdin, for your pylons; ${tokenKinds.map((kind) => `${kind}: ${looks[kind].from}`).join("; ")}`,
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
        const pasted = await lineAfter({ input: io.stdin, output: io.stderr }, `Open this URL in a browser and approve:\n\n  ${url}\n\nThe browser then lands on an address that starts with http://127.0.0.1:1455/auth/callback, which fails to load. Copy that whole address and paste it here before ${endsAt}:\n`);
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
            throw new UsageError(`nexus login ${kind} reads the token from stdin, so a terminal never shows it. Pipe it in, such as: pbpaste | nexus login ${kind}`);
          }
          throw err;
        }
        io.stderr.write(`Open this URL in a browser and enter the code:\n\n  ${started.verificationUri}\n  Code: ${started.userCode}\n\nWaiting for GitHub approval (before ${started.expiresAt})...\n`);
        const deadlineMs = Date.parse(started.expiresAt);
        let intervalMs = Math.max(0, started.intervalSeconds * 1000);
        for (;;) {
          if (intervalMs > 0) await delay(intervalMs);
          let polled;
          try {
            polled = await request(api, loginRoutes.pollGithub, {});
          } catch (err) {
            const transient = err instanceof CliError && (err.kind === "unreachable" || (err.status !== null && err.status >= 500));
            if (transient && (!Number.isFinite(deadlineMs) || Date.now() < deadlineMs)) continue;
            throw err;
          }
          if (polled.status === "complete") {
            return { json: polled.logins, text: `Signed in to GitHub. Your pylons run on this login, and the control plane keeps it fresh.\n${loginsText(polled.logins)}` };
          }
          intervalMs = Math.max(0, polled.intervalSeconds * 1000);
        }
      }
      if (io.stdin.isTTY === true) throw new UsageError(`nexus login ${kind} reads the token from stdin, so a terminal never shows it. Pipe it in, such as: pbpaste | nexus login ${kind}`);
      const token = (await buffer(io.stdin)).toString("utf8").trim();
      if (token === "") throw new UsageError(`nexus login ${kind} read no token from stdin`);
      const logins = await request(api, loginRoutes.set, { kind, body: { token } });
      return { json: logins, text: `Stored your ${looks[kind].name} token.\n${loginsText(logins)}` };
    },
  },
  logout: {
    help: [`  nexus logout ${loginKinds.join("|")}`, "    remove your own token of that kind"],
    args: [1, 1],
    async run(api, [arg]) {
      const kind = kindOf(arg!);
      const logins = await request(api, loginRoutes.remove, { kind });
      return { json: logins, text: `Removed your ${looks[kind].name} token, if one was set.\n${loginsText(logins)}` };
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
