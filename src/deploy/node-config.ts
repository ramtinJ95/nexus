/**
 * The fields of control.json and probe.json that the deployer and the installers read. They run before npm ci, so they
 * have neither zod nor the configs' schemas in src/control/main.ts and src/probe/config.ts, and read only these. A field
 * is undefined where the file, a step of its path or its value is missing or null, and the reader throws, naming both,
 * when it holds another kind of value.
 */

export interface Listen { host: string; port: number }

export interface ControlFields {
  db: string | undefined;
  callers: readonly string[] | undefined;
  harnessCredentials: string | undefined;
  harnessStorage: string | undefined;
  githubTokenFile: string | undefined;
  githubAppId: string | undefined;
}

export interface ProbeFields {
  node: string | undefined;
  secretsFile: string | undefined;
  gitKeyFile: string | undefined;
}

type Kind = "string" | "number" | "strings" | "stringOrNumber";

function walkPath(config: unknown, path: string): unknown {
  let value = config;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value === null ? undefined : value;
}

function field(config: unknown, file: string, path: string, kind: Kind): unknown {
  const value = walkPath(config, path);
  if (value === undefined) return undefined;
  if (kind === "stringOrNumber") {
    if (typeof value === "string" || typeof value === "number") return String(value);
    throw new Error(`${file}'s ${path} is not a string or number`);
  }
  if (kind === "strings" ? Array.isArray(value) && value.every((item) => typeof item === "string") : typeof value === kind) return value;
  throw new Error(`${file}'s ${path} is not ${kind === "strings" ? "a list of strings" : `a ${kind}`}`);
}

const text = (config: unknown, file: string, path: string) => field(config, file, path, "string") as string | undefined;
const stringOrNumber = (config: unknown, file: string, path: string) => field(config, file, path, "stringOrNumber") as string | undefined;

export function controlFields(config: unknown, file: string): ControlFields {
  return {
    db: text(config, file, "db"),
    callers: field(config, file, "callers", "strings") as string[] | undefined,
    harnessCredentials: text(config, file, "harness.credentials"),
    harnessStorage: text(config, file, "harness.storage"),
    githubTokenFile: text(config, file, "github.tokenFile"),
    githubAppId: stringOrNumber(config, file, "github.appId"),
  };
}

export function probeFields(config: unknown, file: string): ProbeFields {
  return {
    node: text(config, file, "node"),
    secretsFile: text(config, file, "secretsFile"),
    gitKeyFile: text(config, file, "backend.gitSsh.privateKeyFile"),
  };
}

/** Where control.json's or probe.json's service listens, which both require. */
export function listenAddress(config: unknown, file: string): Listen {
  const host = text(config, file, "listen.host");
  const port = field(config, file, "listen.port", "number") as number | undefined;
  if (host === undefined || port === undefined) throw new Error(`${file} has no listen.${host === undefined ? "host" : "port"}`);
  return { host, port };
}
