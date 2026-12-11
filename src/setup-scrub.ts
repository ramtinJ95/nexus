/**
 * What `nexus setup sync` does to a person's config files before any byte leaves their machine, and what the control
 * plane checks again at upload. A value is a secret when it has the shape of a known token, or when its key names a
 * secret (a word such as token, secret or password, or a pair such as API key) and the value is one unbroken run of
 * token characters. A secret under a key that is the name of one of the person's own secrets becomes `${NAME}`, which
 * each boot of their pylons fills with that boot's placeholder. Any other secret refuses the whole upload, naming the
 * file and the key, never the value.
 */
import { maxPromptPrefixChars, setupLeftOut, type SetupKeyLeftOut, type SetupUpload } from "./contract/setup.ts";
import { maxSetupFileBytes } from "./protocol/harnesses.ts";
import { isSetupPath } from "./setup-files.ts";
import { ownerOnlyNames, secretNamePattern } from "./protocol/secret-grants.ts";

/** Prefixes of tokens that are a credential wherever they appear: Anthropic, OpenAI, GitHub, Slack, GitLab, AWS, Google, npm and a JWT. */
const tokenShape = /(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|[Bb]earer [A-Za-z0-9._~+/=-]{16,})/;
const secretWords = new Set(["token", "secret", "password", "passwd", "pwd", "credential", "credentials", "apikey", "bearer", "authorization", "cookie"]);
const secretPairs = new Set(["api key", "access key", "private key", "secret key", "auth key", "client secret", "auth token"]);
/** A value that only names one, such as `${MCP_TOKEN}`, `$MCP_TOKEN` or an empty string, holds no secret. */
const reference = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|)$/;
/**
 * A TOML `key = string`, the key bare, quoted or dotted, at a line's start or in an inline table, the string basic,
 * literal or multi-line, or a bare number, which may be a password. One in a comment is matched too, so a value commented out is not uploaded as it is.
 */
const tomlKey = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[A-Za-z0-9_-]+)`;
const tomlPair = new RegExp(String.raw`(^[ \t]*|[{,#][ \t]*)(${tomlKey}(?:[ \t]*\.[ \t]*${tomlKey})*)([ \t]*=[ \t]*)("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[+-]?[0-9][0-9A-Za-z_.:+-]*)`, "gm");

function keySaysSecret(key: string): boolean {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== "");
  return words.some((w, i) => secretWords.has(w) || secretPairs.has(`${w} ${words[i + 1]}`));
}

/** A run of words in angle brackets on one line, such as `<routine folder slug>`, which a document writes in place of a value. */
const bracketed = /<[^<>\n]*\s[^<>\n]*>/g;
/**
 * Whether `value`, which `line` holds, starts one of the line's bracketed runs of words. The prose pattern stops at a
 * space, so it reads `<routine folder slug>` as `<routine`, and only the line shows the run is closed.
 */
const placeholder = (value: string, line: string) => value.startsWith("<") && [...line.matchAll(bracketed)].some(([run]) => run.startsWith(value));

/**
 * Whether `value`, found under `key` on `line`, is a secret: one with a token's shape, any value under the name of one
 * of the person's own secrets `secrets`, and any value under a key that names a secret but a path, a URL or a
 * placeholder. A JSON or TOML value is its own line.
 */
export function isSecret(key: string, value: string, secrets: ReadonlySet<string> = new Set(), line = value): boolean {
  if (reference.test(value)) return false;
  if (tokenShape.test(value)) return true;
  if (placeholder(value, line)) return false;
  if (secrets.has(key)) return true;
  return keySaysSecret(key) && !/^(?:~\/|\.\.?\/|https?:\/\/)/.test(value);
}

/** The text of a TOML key or string as written, with a basic string's escapes undone, so `"MCP_TOKEN"` reads as MCP_TOKEN. */
function tomlText(written: string): string {
  const quote = written.startsWith('"""') || written.startsWith("'''") ? 3 : written.startsWith('"') || written.startsWith("'") ? 1 : 0;
  const inner = quote === 0 ? written : written.slice(quote, -quote);
  if (!written.startsWith('"')) return inner;
  const json = inner.replace(/\\U([0-9a-fA-F]{8})/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16))).replace(/\\\r?\n\s*/g, "").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
  try {
    return JSON.parse(`"${json}"`) as string;
  } catch {
    return inner;
  }
}

/**
 * A `key: value` or `key = value` in prose, whose value is one run of at least 8 characters, so `{ token: string }` is
 * not one. A key starts where a run of key characters does, so a long run is read once rather than from each of its characters.
 */
const prosePair = /(["'`]?)(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)\1[ \t]*[:=][ \t]*["'`]?([^\s"'`,;}]{8,})/g;

/**
 * Codex's fields whose value names an environment variable rather than holding a credential: bearer_token_env_var and
 * env_key themselves, and each header of an env_http_headers table. Only there is such a name not a secret.
 */
const codexEnvFields = new Set(["bearer_token_env_var", "env_key"]);
/** A header of an http_headers table that holds only a scheme and one reference, such as `Bearer ${MCP_TOKEN}`. */
const headerReference = /^(?:Bearer|Basic|Token) \$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/** A `[table]` or `[[array]]` header, its key bare, quoted or dotted, with an optional comment after it. */
const tomlHeader = new RegExp(String.raw`^[ \t]*\[\[?[ \t]*(${tomlKey}(?:[ \t]*\.[ \t]*${tomlKey})*)[ \t]*\]\]?[ \t]*(?:#.*)?$`);

const tomlKeys = new RegExp(tomlKey, "g");

function tomlLeafKey(keys: string): string {
  let last = "";
  tomlKeys.lastIndex = 0;
  for (let match = tomlKeys.exec(keys); match !== null; match = tomlKeys.exec(keys)) last = match[0];
  return tomlText(last);
}

const tomlKeyChar = /[A-Za-z0-9_-]/;
const isBlank = (c: string | undefined) => c === " " || c === "\t";

/**
 * Where each pair of a TOML file is, read in one pass forward, since `content.replace` finds pairs in order: the
 * position of a pair's key must not be before the one asked for last. `line` counts from 1. `parent` is the table the
 * pair is in, by its last key: the inline table it opens on its line, or else the table of the last header above it.
 * It is undefined when that is not certain, a line above that starts with `[` and is no header the pattern reads, or a
 * `{` on its line that opens no inline table it reads, so no exemption carries over from a table before. A brace in a
 * string is text, and a multi-line string's lines are read as its own. A `{` in a comment, a line that starts inside a
 * string, and a pair read as inside a string are uncertain. A line's CR before its LF is not part of its text.
 */
function tomlCursor(content: string): (at: number) => { line: number; parent: string | undefined } {
  let line = 1;
  let lineStart = 0;
  /** The table of the last line above that starts with `[`, undefined when there is none or it is no header the pattern reads. */
  let header: string | undefined;
  /** How far the cursor has read. */
  let read = 0;
  /** Whether the line so far holds a `{`, or starts inside a string. */
  let opened = false;
  /** The key of the first `key = {` on the line since its last `}`, which is the inline table a pair after it is in. */
  let inline: string | undefined;
  /** Whether the line so far holds a `#` outside a string. */
  let commented = false;
  /** The delimiter of the string the cursor is in: `"`, `'`, `"""` or `'''`. */
  let string: string | undefined;
  /** Whether the line starts inside a multi-line string. */
  let continued = false;

  /** The key of the `key = {` whose `{` is at `brace`, if the text before it on its line is one. */
  function opener(brace: number): string | undefined {
    let i = brace;
    while (i > lineStart && isBlank(content[i - 1])) i--;
    if (i === lineStart || content[i - 1] !== "=") return undefined;
    i--;
    while (i > lineStart && isBlank(content[i - 1])) i--;
    const end = i;
    while (i > lineStart && tomlKeyChar.test(content[i - 1]!)) i--;
    return i < end ? content.slice(i, end) : undefined;
  }

  /** Ends the line whose LF is at `read`. A one-line string ends with it. */
  function endLine() {
    const text = content.slice(lineStart, content[read - 1] === "\r" ? read - 1 : read);
    if (!continued && /^[ \t]*\[/.test(text)) {
      const keys = tomlHeader.exec(text)?.[1];
      header = keys === undefined ? undefined : tomlLeafKey(keys);
    }
    if (string?.length === 1) string = undefined;
    continued = string !== undefined;
    line++;
    lineStart = read + 1;
    opened = continued;
    commented = false;
    inline = undefined;
  }

  return (at) => {
    for (; read < at; read++) {
      const c = content[read]!;
      if (c === "\n") endLine();
      else if (string !== undefined) {
        if (c === "\\" && string[0] === '"' && content[read + 1] !== "\n") read++;
        else if (content.startsWith(string, read)) {
          // TOML lets up to two quotes before a multi-line string's closing delimiter belong to its content.
          let end = read + string.length;
          while (string.length === 3 && end < read + 5 && content[end] === string[0]) end++;
          read = end - 1;
          string = undefined;
        }
      } else if (commented) {
        if (c === "{") {
          opened = true;
          inline = undefined;
        }
      } else if (c === "#") commented = true;
      else if (c === '"' || c === "'") {
        string = content.startsWith(c.repeat(3), read) ? c.repeat(3) : c;
        read += string.length - 1;
      } else if (c === "}") inline = undefined;
      else if (c === "{") {
        opened = true;
        inline ??= opener(read);
      }
    }
    return { line, parent: string === undefined ? inline ?? (opened ? undefined : header) : undefined };
  };
}

interface SetupReplaced { path: string; key: string; secret: string }
type Scrubbed =
  | { kind: "scrubbed"; files: readonly SetupUpload[]; leftOut: readonly SetupKeyLeftOut[]; replaced: readonly SetupReplaced[] }
  | { kind: "refused"; problems: readonly string[] };

function unmapped(path: string, at: string, key: string): string {
  const where = `~/${path}: ${at} holds what looks like a secret`;
  if (ownerOnlyNames.includes(key)) return `${where}, and your pylons get ${key} from your own nexus login. Remove it from the file`;
  if (!secretNamePattern.test(key)) return `${where}, and a pylon gets a secret only as an environment variable. Put it in one, add it with nexus secret set NAME <host>..., and use \${NAME} in the file`;
  return `${where}, and you have no secret ${key}. Add it with nexus secret set ${key} <host>... and sync again, or remove it from the file`;
}

/**
 * Every string and number under `value`, handed to `visit` with where it is and its own key, and the value with each
 * replaced by what `visit` returns. A number may be a password or a PIN, and its replacement is a string.
 */
function walkJson(value: unknown, visit: (at: string, key: string, value: string) => string, at = "", key = ""): unknown {
  if (typeof value === "string") return visit(at, key, value);
  if (typeof value === "number") {
    const kept = visit(at, key, String(value));
    return kept === String(value) ? value : kept;
  }
  if (Array.isArray(value)) return value.map((item, i) => walkJson(item, visit, `${at}[${i}]`, key));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walkJson(v, visit, at === "" ? k : `${at}.${k}`, k)]));
  return value;
}

/**
 * Text that sets values rather than computes them, such as `.env`, YAML, shell and `.cfg`, or has no extension, whose
 * every value under a secret's key is refused however short, as `PASSWORD=hunter2` is. Code is left to the token test,
 * since its `token = crypto.randomUUID()` names no secret.
 */
const configRead = /(?:\.(?:env|ya?ml|sh|bash|zsh|cfg|ini|conf|properties|txt)|(?:^|\/)\.env(?:\.[^/]*)?|(?:^|\/)[^/.]+)$/;
/** A `key: value` or `key = value` in such a file, whose value is a run of any length, a `${NAME}` whole. */
const configPair = /(["'`]?)(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)\1[ \t]*[:=][ \t]*["'`]?([^\s"'`,;]+)/g;

function isTomlExemption(parent: string | undefined, key: string, value: string): boolean {
  const envName = secretNamePattern.test(value) && (codexEnvFields.has(key) || parent === "env_http_headers");
  return envName || (parent === "http_headers" && headerReference.test(value));
}

function scanLines(path: string, displayPath: string, content: string, secrets: ReadonlySet<string>, unread: boolean, refusedValues: ReadonlySet<string> | undefined, problems: string[]): void {
  const pairs = configRead.test(path) ? configPair : path.endsWith(".md") || unread ? prosePair : null;
  content.split("\n").forEach((line, i) => {
    for (const [, , key, value] of pairs === null ? [] : line.matchAll(pairs)) {
      if (isSecret(key!, value!, secrets, line)) problems.push(`${displayPath}: line ${i + 1} holds what looks like a secret under ${key}. Remove it from the file`);
    }
    if (tokenShape.test(line) && ![...refusedValues ?? []].some((value) => line.includes(value))) {
      problems.push(`${displayPath}: line ${i + 1} holds what looks like a token. Remove it from the file`);
    }
  });
}

function parseJsonObject(content: string): { ok: true; value: Record<string, unknown> } | { ok: false; reason: "not JSON" | "not a JSON object" } {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, reason: "not a JSON object" };
  return { ok: true, value: value as Record<string, unknown> };
}

function walkToml(content: string, visit: (at: string, key: string, value: string) => string): string {
  const cursor = tomlCursor(content);
  return content.replace(tomlPair, (whole, before: string, keys: string, eq: string, literal: string, at: number) => {
    const key = tomlLeafKey(keys);
    const value = tomlText(literal);
    const { line, parent } = cursor(at + before.length);
    if (isTomlExemption(parent, key, value)) return whole;
    const kept = visit(`line ${line}, ${key}`, key, value);
    return kept === value ? whole : `${before}${keys}${eq}"${kept}"`;
  });
}

/**
 * Pure. Leaves the keys setupLeftOut names out of ~/.claude/settings.json, and replaces or refuses every secret in every
 * file, each value of a `.json` file, which must be a JSON object, by its key. `secrets` is the names of the person's
 * own secrets. Lists every problem rather than the first.
 */
export function scrubSetup(files: readonly SetupUpload[], secrets: ReadonlySet<string>): Scrubbed {
  const problems: string[] = [];
  const leftOut: SetupKeyLeftOut[] = [];
  const replaced: SetupReplaced[] = [];
  /** Each file's values already refused by their key, held in memory only, so the token-shape pass does not refuse them a second time. */
  const refused = new Map<string, Set<string>>();
  const replace = (path: string, at: string, key: string, value: string): string => {
    if (!isSecret(key, value, secrets)) return value;
    if (secrets.has(key)) {
      replaced.push({ path, key: at, secret: key });
      return `\${${key}}`;
    }
    problems.push(unmapped(path, at, key));
    refused.set(path, (refused.get(path) ?? new Set()).add(value));
    return value;
  };

  const scrubbed = files.map(({ path, content }): SetupUpload => {
    if (path.endsWith(".json")) {
      const parsed = parseJsonObject(content);
      if (!parsed.ok) {
        problems.push(`~/${path} is ${parsed.reason}`);
        return { path, content };
      }
      const kept = Object.fromEntries(Object.entries(parsed.value).filter(([key]) => {
        const why = path === ".claude/settings.json" && Object.hasOwn(setupLeftOut, key) ? setupLeftOut[key] : undefined;
        if (why !== undefined) leftOut.push({ path, key, why });
        return why === undefined;
      }));
      return { path, content: `${JSON.stringify(walkJson(kept, (at, key, value) => replace(path, at, key, value)), null, 2)}\n` };
    }
    if (path.endsWith(".toml")) {
      return { path, content: walkToml(content, (at, key, value) => replace(path, at, key, value)) };
    }
    return { path, content };
  });

  for (const { path, content } of scrubbed) {
    scanLines(path, `~/${path}`, content, secrets, false, refused.get(path), problems);
  }
  return problems.length > 0 ? { kind: "refused", problems: [...new Set(problems)] } : { kind: "scrubbed", files: scrubbed, leftOut, replaced };
}

/**
 * Pure. What refuses a bundle's files: the secret checks scrubSetup runs, with the JSON walk on every `.json` file.
 * A bundle carries no `${NAME}`, so a secret under the name of one of the person's own secrets is refused too.
 * Paths in problems are emitted as given by the caller.
 */
export function bundleSecrets(files: readonly SetupUpload[], secrets: ReadonlySet<string>): readonly string[] {
  const problems: string[] = [];
  for (const { path, content } of files) {
    const refused = new Set<string>();
    let unread = false;
    const check = (at: string, key: string, value: string): string => {
      if (!isSecret(key, value, secrets)) return value;
      problems.push(`${path}: ${at} holds what looks like a secret, and a plugin's or a skill's files carry none, not even one of yours. Remove it from the file`);
      refused.add(value);
      return value;
    };
    if (path.endsWith(".json")) {
      try {
        walkJson(JSON.parse(content), check);
      } catch {
        unread = true;
      }
    } else if (path.endsWith(".toml")) {
      walkToml(content, check);
    }
    scanLines(path, path, content, secrets, unread, refused, problems);
  }
  return [...new Set(problems)];
}

/**
 * What the control plane refuses of an upload, which `nexus setup sync` would not have sent, naming each file: a path
 * off the list, a file over the overlay's limit, a settings.json that is not a JSON object or holds a key setupLeftOut
 * names, and a token's shape anywhere, in a JSON file's text or in any of its strings with their escapes undone.
 */
export function uploadFaults(files: readonly SetupUpload[]): string[] {
  const faults: string[] = [];
  for (const { path, content } of files) {
    if (!isSetupPath(path)) {
      faults.push(`${path} is not on the list nexus setup sync reads`);
      continue;
    }
    const size = Buffer.byteLength(content, "utf8");
    if (size > maxSetupFileBytes) faults.push(`~/${path} is ${size} bytes, over the ${maxSetupFileBytes}-byte limit of a file a pylon is given`);
    if (content.includes("\0")) faults.push(`~/${path} is not text`);
    if (path === ".claude/settings.json") {
      const parsed = parseJsonObject(content);
      if (!parsed.ok) faults.push(`~/${path} is not a JSON object`);
      else for (const key of Object.keys(parsed.value)) if (Object.hasOwn(setupLeftOut, key)) faults.push(`~/${path} holds ${key}, which a pylon never takes: ${setupLeftOut[key]}`);
    }
    if (content.split("\n").some((line) => tokenShape.test(line)) || (path.endsWith(".json") && jsonStrings(content).some((text) => tokenShape.test(text)))) faults.push(`~/${path} holds what looks like a token`);
  }
  return faults;
}

const jsonString = /"(?:[^"\\\n]|\\.)*(?:"|\\?$)/gm;

/**
 * Every string literal of a JSON file, key or value, with its escapes undone, read from the text rather than parsed,
 * so a value a later duplicate key hides from JSON.parse is read too. A literal left open ends at its line's end, so each
 * character is read once. A literal that does not decode is read as written.
 */
function jsonStrings(content: string): string[] {
  return [...content.matchAll(jsonString)].map(([written]) => {
    try {
      return JSON.parse(written) as string;
    } catch {
      return written;
    }
  });
}

/** What refuses a first-prompt prefix, or null when it is valid. */
export function promptPrefixFault(prefix: string): string | null {
  if (prefix.length === 0 || prefix.trim() !== prefix) return "promptPrefix must be non-empty with no leading or trailing whitespace";
  if (prefix.length > maxPromptPrefixChars) return `promptPrefix must be at most ${maxPromptPrefixChars} characters`;
  if (/[\x00-\x1f\x7f]/.test(prefix)) return "promptPrefix must be a single line with no control characters";
  if (tokenShape.test(prefix)) return "promptPrefix holds what looks like a token";
  return null;
}
