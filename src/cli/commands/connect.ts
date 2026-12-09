import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { systemRoutes, type Whoami } from "../../contract/system.ts";
import { saveJson } from "../../node-base/json-file.ts";
import { version } from "../../version.ts";
import { CliError, UsageError } from "../errors.ts";
import { call } from "../http.ts";
import { type Command, type Io, type Versions, str } from "../command.ts";
import { formatError, noteTo } from "../format.ts";
import { controlPorts, configFile, readConfig, socksOf, idleMsOf, controlUrl, skewNote, versionsOf, versionsText } from "../config.ts";

function candidatesOf(host: string): URL[] {
  if (host.includes("://")) return [controlUrl(host)];
  if (!/^[A-Za-z0-9.-]+$/.test(host)) throw new UsageError(`${host} is neither a tailnet name, such as rj-firebat or rj-firebat.example.ts.net, nor a URL`);
  return controlPorts.map((url) => controlUrl(url.replace("{host}", host)));
}

/** `versions` is null when the control plane refuses this device its health, and `off` is why its Nexus agent is off, if it is. */
function connectText(url: string, file: string, caller: Whoami, versions: Versions | null, off: string | null, env: Io["env"]): string {
  const head = `Connected to ${url}, saved in ${file}.`;
  const overridden = env.NEXUS_URL ? [`NEXUS_URL is set, so it overrides ${file} until you unset it.`] : [];
  const may = (yes: boolean, what: string) => `  ${yes ? "may" : "may not"} ${what}`;
  const admit = (why: string) => `To let it ${why}, run this on the control plane's machine, in its nexus checkout after git pull. It changes the config and keeps the release that runs: sudo deploy/install.sh --admit ${caller.node}`;
  return [
    head,
    versions === null ? `This CLI runs Nexus ${version}. The control plane does not tell this device its version until it admits it.` : versionsText(versions),
    `This device is tailnet node ${caller.node}. It`,
    may(caller.allowed, "read threads, projects and nodes"),
    may(caller.person, "start and message threads"),
    may(caller.deployer, "deploy, land reviews and build images"),
    ...!caller.allowed ? [admit("use Nexus and deploy")]
      : !caller.person ? ["It is the control plane's own node or one of its nodes, which never act as a person. Connect from your own device."]
      : !caller.deployer ? [admit("deploy")] : [],
    ...off === null ? [] : [off],
    ...overridden,
  ].join("\n");
}

export const connectCommands: Readonly<Record<string, Command>> = {
  connect: {
    help: ["  nexus connect <host>                         find the control plane on a tailnet name or URL, save it, and say what this device may do"],
    args: [1, 1],
    async run(_, [host], v, _follow, { io, anyVersion }) {
      const file = configFile(io.env);
      const config = await readConfig(file);
      const socks = socksOf(v, config, io.env);
      const idleMs = idleMsOf(v, config, io.env);
      const tried: string[] = [];
      for (const url of candidatesOf(host!)) {
        const endpoint = { url, socks, idleMs };
        let health: unknown;
        try {
          health = await call(endpoint, systemRoutes.health.method, systemRoutes.health.path);
        } catch (err) {
          if (!(err instanceof CliError)) throw err;
          // A control plane refuses health to a caller it does not allow, which whoami then names. The first command it
          // admits reads its version.
          if (err.status !== 403) {
            tried.push(`${url.origin}: ${formatError(err)}`);
            continue;
          }
        }
        const versions = health === undefined ? null : versionsOf(health);
        const reported = (health as { nexusAgentOff?: unknown } | undefined)?.nexusAgentOff;
        const off = typeof reported === "string" ? reported : null;
        let caller: Whoami;
        try {
          caller = await call(endpoint, systemRoutes.whoami.method, systemRoutes.whoami.path) as Whoami;
        } catch (err) {
          if (!(err instanceof CliError) || err.status !== 403) throw err;
          throw new CliError("refused", `the control plane at ${url.origin} answers, but ${err.message}. Connect with the name the control plane lists in listen.hostnames, such as its full MagicDNS name`, 403);
        }
        const saved = { ...config, url: url.origin, ...str(v, "socks") === undefined ? {} : { socks: str(v, "socks") } };
        await mkdir(dirname(file), { recursive: true });
        await saveJson(file, saved);
        const skew = versions === null ? undefined : skewNote(url, versions, anyVersion ?? []);
        if (skew !== undefined) noteTo(io.stderr)(skew);
        return { json: { url: url.origin, socks: saved.socks ?? null, config: file, caller, versions: versions ?? { cli: version, control: null }, nexusAgentOff: off }, text: connectText(url.origin, file, caller, versions, off, io.env) };
      }
      throw new CliError("unreachable", [`no Nexus control plane answers at ${host}${socks === null ? "" : ` through the SOCKS proxy at ${socks.host}:${socks.port}`}:`,
        ...tried.map((line) => `  ${line}`),
        socks === null ? "If this device reaches the tailnet only through a SOCKS5 proxy, such as a userspace tailscaled, give it with --socks HOST:PORT" : ""].join("\n").trimEnd());
    },
  },
};
