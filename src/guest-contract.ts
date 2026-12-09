/**
 * How the probe and the control plane drive the pylon guest: the `services` actions and log limit, the exec output
 * cap, the user every command runs as, the call timeout, and how a command reaches Herdr Core. It imports nothing, so
 * every side reads this one copy. The guest's layout and the in-pylon API, which the image defines, are in
 * images/pylon/nexus-contract.ts.
 */

export const servicesActions = ["ensure", "list", "restart", "stop"] as const;
/** The fork returns at most this many lines of a service's log. */
export const maxServiceLogLines = 500;

/** The fork keeps at most this much of a guest exec's output, and reports `truncated` past it. */
export const execOutputMaxBytes = 64 * 1024;

/**
 * Where a pylon VM's boot writes an export of each granted secret's placeholder, which login shells read. A guest
 * stream's shell is no login shell, so a command it runs that needs a secret reads this file itself.
 */
export const secretsProfile = "/etc/profile.d/nexus-secrets.sh";

/** What a boot hook exits with to fail the boot, after a last line that says why. Any other exit is logged and the boot goes on. */
export const hookFailsBoot = 78;

/**
 * Boot policy timeouts shared by the pylon VM controller and the Docker backend.
 * Setup, hook and resume waits match across backends; only the grace past each backend's guest watchdog differs
 * (the VM waits 30 s for its guest command worker to write its outcome; Docker waits 10 s past `timeout`).
 */
export const bootPolicyLimits = {
  setupMs: 20 * 60_000,
  hookMs: 120_000,
  resumeWaitMs: 10_000,
  vmCommandEndGraceMs: 30_000,
  dockerExecGraceMs: 10_000,
} as const;

/** How long one ordinary guest exec may take. */
export const callTimeoutMs = 10_000;

/** The argv that runs `script` in a login shell as user (used by Docker and shell-quoted fallbacks). */
export const asUser = (script: string): readonly string[] => ["runuser", "-l", "user", "-c", script];

/** A structured guest command run with optional user privilege drop and working directory. */
export interface GuestCommand {
  user?: string | undefined;
  script: string;
  cwd?: string | undefined;
}

/** Either a legacy root shell string or a structured guest command. */
export type GuestStep = string | GuestCommand;

/**
 * Runs `body` on "$f", the Claude Code session $0's transcript under whichever project in $1 holds it, whatever slug
 * Claude gave the cwd. Exits `none` when no project does.
 */
export const onClaudeTranscript = (body: string, none: number) => `for f in "$1"/*/"$0".jsonl; do [ -e "$f" ] || continue; ${body}; exit 0; done; exit ${none}`;
/** Runs `body` on "$f", the log of the ACP worker session $0 in the folder $1, which its bridge writes. Exits `none` when it has none. */
export const onWorkerLog = (body: string, none: number) => `f="$1/$0.jsonl"; [ -e "$f" ] || exit ${none}; ${body}; exit 0`;

/**
 * Sets $s to the socket of the user's Herdr Core, which the core keeps in its state folder's core.lock, and exits 0
 * while a process listens on a socket `match` accepts, from the kernel's table of Unix sockets. `connect` follows the
 * same HC_SESSION, so it reaches that core and no other of the user's.
 */
const listensAt = (match: string) => `{ s=$(cat "\${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core/\${HC_SESSION:-default}/core.lock" 2>/dev/null); awk -v s="$s" '$4=="00010000"&&${match}{f=1}END{exit !f}' /proc/net/unix; }`;
/**
 * Exits 0 while the user's Herdr Core runs. It checks that the core listens, because every Core command, a read
 * included, starts a core when none does (spikes/herdr-core/README.md, core-autostart).
 */
export const coreRunning = listensAt("$NF==s");
/**
 * Exits 0 while the holder of the core's programs listens. A core that crashed leaves its holder and every program
 * in it running, and the next core takes them back, live at their addresses (spikes/herdr-core/README.md, core-crash).
 */
export const coreHeld = listensAt('index($NF,substr(s,1,length(s)-5)".holder.")==1');
export const coreStartMs = 5_000;
/**
 * setsid detaches the core from the exec, and the redirects let the exec return without waiting on its output. In an
 * image built before rootfs-init-extra.sh made tini PID 1, PID 1 is Gondolin's sandboxd, which never reaps the orphans
 * it adopts, so an agent whose terminal ends first would stay a zombie. tini -s is the subreaper for everything under
 * the core there. It is unconditional because the base image guarantees /usr/bin/tini.
 */
export const startCore = "setsid -f tini -s -- herdr-core serve </dev/null >/dev/null 2>&1";
/**
 * Starts the core unless one runs, and waits until it does. Its status says whether a core runs. Every boot runs it,
 * so the core gets the login environment rather than that of whatever reaches it first, such as a Claude whose
 * session variables would pass to every terminal.
 */
export const ensureCore = `{ up() ${coreRunning}; up || { ${startCore}; i=${coreStartMs / 20}; while [ $((i-=1)) -gt 0 ] && ! up; do sleep 0.02; done; up; }; }`;

/** A Core terminal's address on its own machine, such as t7. */
export const terminalPattern = /^t[0-9a-z]{1,12}$/;
/** What a person runs in a shell in the pylon to attach: Core's picker of the pylon's terminals. */
export const coreAttach = "hc";
/**
 * The whole command line of a terminal viewing the core, which the probe counts as a human's presence: Core's picker
 * or an attach to one terminal, whether named herdr-core or hc. The core itself, a held terminal, and `connect` and
 * `events`, as an app or the probe runs them, are not people.
 */
export const coreViewer = "([^ ]*/)?(herdr-core|hc)( attach( .*)?)?";

/** Herdr Core terminal label naming the harness Nexus opened in a terminal. */
export const harnessLabel = "nexus.harness";

/**
 * Prints the terminal of this machine to attach to, from a `terminal.list` reply, which lists live ones: `$1` when
 * listed, else the first a Nexus session runs in, else the first. It prints nothing when none is listed, and fails
 * when the reply cannot be read.
 */
const attachTarget = `jq -rn --arg t "$1" 'input|[.result.terminals[]|select(.address|test("/")|not)]|(map(select(.address==$t))+map(select(.parent==null and .labels."${harnessLabel}"))+.)[0].address//empty'`;
/**
 * The shell command a human's terminal runs in the pylon to attach to its core, which it starts first as a boot does
 * when none runs, and fails without. Its first argument, when not empty, is the terminal it attaches to, such as a
 * Claude worker's. When that one is not live, as after a wake moved its session, or none is named, it attaches to a
 * session Nexus opened, or else any live terminal. Core's picker opens only when no terminal is live. Its Enter starts
 * a new shell, since its first entry is "new", so the picker starts in the home folder, where that shell opens.
 */
export const attachScript = `${ensureCore} || { echo 'nexus attach: Herdr Core did not start' >&2; exit 1; }; `
  + `t=$(echo '{"id":1,"method":"terminal.list"}' | herdr-core connect | grep '^{' | ${attachTarget}) `
  + `|| echo 'nexus attach: no terminal list, so the picker opens' >&2; `
  + `[ -n "$t" ] && exec herdr-core attach "$t"; cd && exec herdr-core`;
