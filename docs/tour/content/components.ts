import type { Component, Edge, Group } from "../src/lib/tour/types.ts";

// The map: the parts of Nexus, the boxes they sit in, and who calls whom. Every edge names the
// code that makes the call or takes it, and the build refuses an edge whose code is gone.
//
// A component or an edge with `only` exists in one version of Nexus. Everything else is on both
// maps.

export const groups: Group[] = [
  { id: "devices", label: "Your devices" },
  { id: "control", label: "Control plane · one process on the main node" },
  { id: "node", label: "Node · every machine that runs pylons" },
  { id: "pylon", label: "Pylon · one microVM for each thread" }
];

export const components: Record<string, Component> = {
  cli: {
    name: "nexus CLI",
    kind: "client",
    group: "devices",
    at: [0, 1.45],
    caption: "On your Mac",
    summary:
      "The `nexus` command. It sends JSON requests to the control plane, follows its event streams, and opens terminals through it. It never talks to a probe or a pylon. The Claude Code mod and the pi extension run this CLI and read its JSON, so the CLI is the contract they share.",
    paths: ["src/cli/main.ts", "src/cli/transport.ts", "src/cli/commands"],
    inMultiplayer:
      "Gains `nexus login`, `logins` and `logout` for a person's own credentials, `nexus setup sync` for their config files, `nexus people`, and `threads --everyone`."
  },
  browser: {
    name: "Browser",
    kind: "client",
    group: "devices",
    at: [0, 0.6],
    caption: "Dashboard · previews",
    summary:
      "Any browser on the tailnet. It shows the dashboard, which the control plane serves, with live updates over server-sent events and a terminal tab over a WebSocket. It also opens previews of apps that run in a pylon, and those go to the pylon's node, not through the control plane.",
    paths: ["src/control/dashboard", "src/control/api/dashboard-routes.ts"],
    inMultiplayer: "The dashboard shows who owns each thread and opens on the caller's own threads."
  },
  api: {
    name: "Control API",
    kind: "service",
    group: "control",
    at: [1.6, 1.1],
    caption: "HTTP · streams · attach",
    summary:
      "The only door into Nexus. It listens on the tailnet, asks tailscaled who each caller is, and checks every route's policy before it does anything. It answers JSON, holds the event streams open, and carries terminals and exec to the probes.",
    paths: ["src/control/api/server.ts", "src/control/api/access.ts", "src/control/api/sse.ts"],
    inMultiplayer:
      "A caller is a person, found by the tailnet login that whois returns. Routes carry owner and admin policies, so only a thread's owner acts on it."
  },
  threads: {
    name: "Thread starter",
    kind: "service",
    group: "control",
    at: [3.5, 3.1],
    caption: "Checks · places · picks a template",
    summary:
      "Turns a start request into a thread and its pylon. It checks the project, picks the node, decides whether the pylon boots from a template, and writes both records in one transaction. It sends no job itself: the reconcile loop does that.",
    paths: ["src/control/threads.ts", "src/control/placement.ts", "src/control/templates.ts"],
    inMultiplayer:
      "Records the caller's login as the thread's owner, refuses a start whose agent is not Claude Code in the pylon, and accepts a start that does not fit: it waits in its node's line."
  },
  registry: {
    name: "Registry",
    kind: "store",
    group: "control",
    at: [2.15, 2.6],
    caption: "SQLite · threads, pylons, nodes",
    summary:
      "One SQLite file with the threads, pylons, nodes, events, reviews and releases. It holds the facts that decide what each pylon should be, such as its thread's status and when the agent and the person were last active, and what its probe last observed. The harness keeps its conversations in a second SQLite file of its own.",
    paths: ["src/control/registry.ts", "src/control/db.ts", "src/control/thread-store.ts"],
    inMultiplayer:
      "A separate list of migrations adds a thread's owner and a seen mark for each person."
  },
  harness: {
    name: "Harness",
    kind: "agent",
    group: "control",
    at: [1.7, 3.65],
    caption: "pi-durable · the agent loop",
    summary:
      "Runs the agent loop of a harness thread inside the control plane's process, and commits every step to its own storage. It holds the model login and calls the model. It runs no tool itself: each tool call goes to the thread's pylon. A Claude worker thread does not use it.",
    paths: [
      "src/control/harness/host.ts",
      "src/control/harness/pylon-env.ts",
      "src/control/harness/credentials.ts"
    ],
    inMultiplayer:
      "Runs no thread. It is kept only to judge why a pylon failed, so no engineer's work depends on one shared model login."
  },
  reconciler: {
    name: "Reconcile loop",
    kind: "loop",
    group: "control",
    at: [2.95, -0.5],
    caption: "Wanted against observed",
    summary:
      "Follows each probe's stream of observations, writes them to the registry, and compares them with what each pylon should be. Where they differ it sends the probe a spawn, pause or delete job. It passes over a node on every event and every 5 seconds.",
    paths: ["src/control/loop.ts", "src/control/tick.ts", "src/control/reconcile.ts"],
    inMultiplayer:
      "Holds a start or a wake while its owner is at their cap of running pylons, and gives freed room to the person who runs the fewest."
  },
  "review-loop": {
    name: "Review loop",
    kind: "loop",
    group: "control",
    at: [3.55, 4.3],
    caption: "Reviews · merges · deploys",
    summary:
      "Takes a pull request from opened to deployed. It starts a reviewer on another model, sends findings to the builder, runs the project's checks in pylons of their own, and merges when a person asked it to land. For Nexus's own repository it then sets the release that every node should run. It is off without a GitHub token.",
    paths: ["src/control/review.ts", "src/control/gate.ts", "src/control/landing.ts"],
    inMultiplayer:
      "Reviews with one Claude worker on the asker's own login, and never merges. Every request to land is refused, and an engineer merges on GitHub."
  },
  "pr-watch": {
    name: "PR watch",
    kind: "loop",
    group: "control",
    at: [2.6, 4.5],
    caption: "Polls GitHub every 2 minutes",
    summary:
      "Links a thread's pushed branch to its pull request and keeps reading it. Failed checks, conflicts and comments from the repository's owner, members and collaborators go to the thread's agent as one message. It reads GitHub with the control plane's token, so reading wakes no pylon. The message it sends does wake the pylon, as agent activity. It never merges.",
    paths: ["src/control/pr-watch.ts", "src/control/pr-watch-model.ts", "src/control/github.ts"]
  },
  people: {
    name: "People",
    kind: "service",
    group: "control",
    at: [1.55, -0.2],
    caption: "Logins · roles · caps",
    only: "multiplayer",
    summary:
      "The list of who may use a shared install, read once at startup from `control.json`. It maps a tailnet login to the role admin or engineer and to a cap on running pylons. With no people listed, the people rules are off, and a caller is a device as on main.",
    paths: ["src/control/people.ts", "src/node-base/people-layout.ts"]
  },
  logins: {
    name: "Login store",
    kind: "store",
    group: "control",
    at: [3.55, 1.6],
    caption: "Each person's credentials",
    only: "multiplayer",
    summary:
      "One file for each person, mode 0600, beside the control plane's own credentials. It holds their Claude, GitHub and ChatGPT logins and the hosts and secrets they added. No route returns a value. At a start it hands the owner's values to the pylon's probe, and it refreshes tokens that expire.",
    paths: ["src/control/logins.ts", "src/control/owner-logins.ts", "src/control/github-app.ts"]
  },
  setups: {
    name: "Setup store",
    kind: "store",
    group: "control",
    at: [3.45, 0.65],
    caption: "Synced config · bundles",
    only: "multiplayer",
    summary:
      "Holds what `nexus setup sync` uploads: an engineer's Claude and Codex config files, without credentials, and a bundle of their plugins and skills. It puts the bundle on the node before the pylon exists, and a pylon keeps the setup it started with.",
    paths: ["src/control/setups.ts", "src/control/api/setup-routes.ts", "src/setup-bundle.ts"]
  },
  probe: {
    name: "Probe",
    kind: "service",
    group: "node",
    at: [5.05, 1.2],
    caption: "Node agent · one per machine",
    summary:
      "The agent on each machine. It runs the jobs the control plane sends, reports what it observes about its pylons, and carries byte streams into them. It never dials the control plane, and it never creates a VM itself: it drives a backend.",
    paths: ["src/probe/main.ts", "src/probe/server.ts", "src/probe/run.ts", "src/probe/guest"],
    inMultiplayer:
      "Keeps each pylon's secret values in memory, apart from every other pylon's, and checks a bearer key on calls from the control plane as well as whois."
  },
  backend: {
    name: "VM backend",
    kind: "vm",
    group: "node",
    at: [5.5, 0.35],
    caption: "pylon-vm · Gondolin + QEMU",
    summary:
      "What the probe drives to make, pause and delete pylons. Each VM has a controller process of its own, so a pylon survives a restart of the probe. The backend also enforces which hosts a pylon may reach and swaps placeholders for secrets at the network edge. A Docker backend stands in for it in tests.",
    paths: ["src/backends/backend.ts", "src/backends/pylon-vm", "src/pylon-vm"],
    inMultiplayer:
      "Boots a pylon with no SSH key, with the GitHub guard in its boot spec, and with its owner's setup unpacked over the image."
  },
  previews: {
    name: "Previews",
    kind: "service",
    group: "node",
    at: [4.9, -0.45],
    caption: "tailscale serve · gateway",
    summary:
      "Publishes an app that runs in a pylon on the tailnet. `tailscale serve` ends TLS on one HTTPS port for each preview and hands the request to a gateway in the probe, which finds the pylon by that port and reaches the app through a relay inside it.",
    paths: ["src/probe/serve.ts", "src/probe/gateway.ts", "src/pylon-vm/relay.ts"],
    inMultiplayer: "A visit wakes the pylon only when the visitor is the thread's owner."
  },
  deployer: {
    name: "Deployer",
    kind: "loop",
    group: "node",
    at: [4.9, 3.2],
    caption: "Root worker · installs releases",
    summary:
      "A root worker on each machine, apart from the probe. It asks the control plane which release should run, checks that the commit is on the release branch, installs it, restarts the services, and reports their health. If the new release is not healthy it puts the old one back.",
    paths: ["src/deploy/worker.ts", "src/deploy/plan.ts", "src/deploy/install.ts"],
    inMultiplayer:
      "Follows a configured release branch, `multiplayer` on the shared install, in place of `main`."
  },
  "github-guard": {
    name: "GitHub guard",
    kind: "service",
    group: "node",
    at: [5.5, 2.45],
    caption: "Refuses merge and approve",
    only: "multiplayer",
    summary:
      "A list of what a pylon may ask of GitHub, applied on the node to every request the pylon sends there, before the owner's token is swapped in. A push to a branch, a pull request, a comment and a read pass. A merge, an approving review and a write to the default branch get a 403 that names the guard.",
    paths: ["src/pylon-vm/github-guard.ts", "src/pylon-vm/network.ts"]
  },
  "pi-env": {
    name: "pi-env daemon",
    kind: "agent",
    group: "pylon",
    at: [7.15, 1.05],
    caption: "Runs the harness's tools",
    only: "main",
    summary:
      "The program inside the pylon that executes the harness's tool calls: it runs commands and reads and writes files in the checkout. It is not started at boot. The harness's first tool call starts it over the probe's byte stream, and it kills its commands when that stream drops.",
    paths: ["src/control/harness/pylon-env.ts", "src/protocol/streams.ts"]
  },
  "herdr-core": {
    name: "Herdr Core",
    kind: "service",
    group: "pylon",
    at: [6.85, 2],
    caption: "Terminals · one per session",
    summary:
      "Hosts every session of a pylon as a terminal: a shell, pi, or Claude Code. The probe drives it, and `nexus attach` and the dashboard's terminal tab show its terminals. Nexus does not use tmux.",
    paths: ["src/probe/guest/core.ts", "src/probe/guest/sessions.ts", "src/guest-terminal.ts"]
  },
  "claude-code": {
    name: "Claude Code",
    kind: "agent",
    group: "pylon",
    at: [6.85, 2.75],
    caption: "Worker or hands-on session",
    summary:
      "Claude Code in one of the pylon's terminals, signed in with the node's Claude token. You can use it by hand, or it can be the thread's agent: a Claude worker, which runs its own loop in the pylon in place of the harness. Its hooks tell the probe what it is doing.",
    paths: [
      "src/control/claude-worker.ts",
      "src/control/claude-conversation.ts",
      "src/probe/guest/launchers.ts"
    ],
    inMultiplayer:
      "The agent of every engineer's thread, on the owner's own Claude login. Codex can be opened in the pylon as a session beside it."
  },
  workspace: {
    name: "Workspace",
    kind: "vm",
    group: "pylon",
    at: [6.85, 0.2],
    caption: "Checkout · services · dev servers",
    summary:
      "The repository at `/home/user/workspace/repo`, the services the project declares, and whatever the agent starts. It also has a small `nexus` command of its own, whose calls the node catches on their way out, so the pylon holds no token.",
    paths: ["images/pylon/nexus", "src/services-file.ts", "src/pylon-vm/services.ts"],
    inMultiplayer:
      "Its git remote is HTTPS only, and commits carry the owner's GitHub identity. There is no SSH key."
  },
  tailnet: {
    name: "tailscaled",
    kind: "external",
    at: [2.9, -1.75],
    caption: "Who is calling · HTTPS",
    summary:
      "Tailscale's daemon on each machine. Nexus asks it who is at the other end of a connection, which is the only identity a caller has: there are no passwords and no tokens for people. It also publishes previews with HTTPS certificates.",
    paths: ["src/node-base/tailscaled.ts", "src/tailscale.ts"],
    inMultiplayer:
      "Whois also gives the caller's tailnet login and their device's tags. A tagged device is never a person."
  },
  models: {
    name: "Model APIs",
    kind: "external",
    at: [2.4, 5.75],
    caption: "OpenAI · Anthropic",
    summary:
      "The model providers. The harness calls OpenAI with the install's one login. Anthropic is reached only by Claude Code inside a pylon, with the node's Claude token, which the pylon holds as a placeholder.",
    paths: ["src/control/harness/credentials.ts"],
    inMultiplayer: "Each engineer's own Claude and ChatGPT subscriptions."
  },
  github: {
    name: "GitHub",
    kind: "external",
    at: [5.1, 5.75],
    caption: "Pull requests · git remotes",
    summary:
      "Where the projects' repositories live. Pylons push to it, the control plane reads pull requests and merges them, and each deployer fetches the commit it installs.",
    paths: ["src/control/github.ts"],
    inMultiplayer: "Every engineer's pushes and pull requests carry their own token."
  }
};

export const edges: Edge[] = [
  // Clients
  {
    from: "cli",
    to: "api",
    label: "requests · streams",
    transport: "HTTP, server-sent events and WebSocket",
    code: { path: "src/cli/transport.ts", symbol: "call" }
  },
  {
    from: "browser",
    to: "api",
    label: "dashboard · streams",
    transport: "HTTP, server-sent events and WebSocket",
    code: { path: "src/control/api/dashboard-routes.ts", symbol: "dashboardRoutes" }
  },
  {
    from: "browser",
    to: "previews",
    label: "open a preview",
    transport: "HTTPS on the tailnet",
    code: { path: "src/probe/serve.ts", symbol: "startPreviews" }
  },

  // Inside the control plane
  {
    from: "api",
    to: "tailnet",
    label: "who is calling?",
    transport: "tailscaled's local socket",
    code: { path: "src/node-base/tailscaled.ts", symbol: "localApiWhois" }
  },
  {
    from: "api",
    to: "registry",
    label: "reads · writes",
    transport: "SQLite",
    code: { path: "src/control/registry.ts", symbol: "openRegistry" }
  },
  {
    from: "api",
    to: "threads",
    label: "start a thread",
    transport: "in-process",
    code: { path: "src/control/threads.ts", symbol: "threadStarter" }
  },
  {
    from: "api",
    to: "harness",
    label: "send · watch",
    transport: "in-process",
    code: { path: "src/control/harness/host.ts", symbol: "HarnessHost" },
    only: "main"
  },
  {
    from: "api",
    to: "reconciler",
    label: "wake the node's pass",
    transport: "in-process",
    code: { path: "src/control/api/access.ts", symbol: "threadWaker" }
  },
  {
    from: "api",
    to: "probe",
    label: "commands · terminals",
    transport: "HTTP, and a byte stream on an upgraded connection",
    code: { path: "src/control/api/pylon-access.ts", symbol: "pylonAccess" }
  },
  {
    from: "threads",
    to: "registry",
    label: "thread and pylon",
    transport: "SQLite, one transaction",
    code: { path: "src/control/thread-store.ts", symbol: "threadStore" }
  },
  {
    from: "threads",
    to: "harness",
    label: "new conversation",
    transport: "in-process",
    code: { path: "src/control/harness/host.ts", symbol: "openHarnessHost" },
    only: "main"
  },
  {
    from: "threads",
    to: "github",
    label: "read .nexus/setup",
    transport: "git over HTTPS",
    code: { path: "src/control/templates.ts", symbol: "chooseTemplate" }
  },
  {
    from: "harness",
    to: "models",
    label: "model requests",
    transport: "HTTPS",
    code: { path: "src/control/harness/credentials.ts", symbol: "harnessModels" }
  },
  {
    from: "harness",
    to: "registry",
    label: "turn running · reply",
    transport: "SQLite",
    code: { path: "src/control/harness/activity.ts", symbol: "trackActivity" },
    // A shared install's harness runs no thread, so it has no turn to record.
    only: "main"
  },
  {
    from: "harness",
    to: "probe",
    label: "tool calls",
    transport: "a byte stream on an upgraded HTTP connection",
    code: { path: "src/control/harness/pylon-env.ts", symbol: "pylonEnvs" },
    only: "main"
  },
  {
    from: "reconciler",
    to: "registry",
    label: "observations",
    transport: "SQLite",
    code: { path: "src/control/reconcile.ts", symbol: "ingest" }
  },
  {
    from: "reconciler",
    to: "probe",
    label: "jobs · observe stream",
    transport: "HTTP",
    code: { path: "src/control/tick.ts", symbol: "tick" }
  },
  {
    from: "pr-watch",
    to: "github",
    label: "poll pull requests",
    transport: "HTTPS",
    code: { path: "src/control/pr-watch.ts", symbol: "prWatcher" }
  },
  {
    from: "pr-watch",
    to: "registry",
    label: "link · cursors",
    transport: "SQLite",
    code: { path: "src/control/pr-watch.ts", symbol: "prWatcher" }
  },
  {
    from: "pr-watch",
    to: "review-loop",
    label: "pull request linked",
    transport: "in-process",
    code: { path: "src/control/review.ts", symbol: "reviewLoop" }
  },
  {
    from: "pr-watch",
    to: "harness",
    label: "news for the agent",
    transport: "in-process",
    code: { path: "src/control/inbox.ts", symbol: "agentInbox" },
    only: "main"
  },
  {
    from: "review-loop",
    to: "harness",
    label: "findings · verdicts",
    transport: "in-process",
    code: { path: "src/control/inbox.ts", symbol: "agentInbox" },
    only: "main"
  },
  {
    from: "review-loop",
    to: "threads",
    label: "reviewer and check threads",
    transport: "in-process",
    code: { path: "src/control/review.ts", symbol: "reviewerFor" }
  },
  {
    from: "review-loop",
    to: "registry",
    label: "review · wanted release",
    transport: "SQLite",
    code: { path: "src/control/landing.ts", symbol: "landing" },
    only: "main"
  },
  {
    // A shared install's review ends at approved. It sets no release.
    from: "review-loop",
    to: "registry",
    label: "review",
    transport: "SQLite",
    code: { path: "src/control/review.ts", symbol: "reviewLoop" },
    only: "multiplayer"
  },
  {
    from: "review-loop",
    to: "github",
    label: "read · merge",
    transport: "HTTPS",
    code: { path: "src/control/github.ts", symbol: "githubClient" },
    only: "main"
  },
  {
    // A shared install never merges.
    from: "review-loop",
    to: "github",
    label: "read",
    transport: "HTTPS",
    code: { path: "src/control/github.ts", symbol: "githubClient" },
    only: "multiplayer"
  },
  {
    from: "review-loop",
    to: "probe",
    label: "run the checks",
    transport: "a byte stream on an upgraded HTTP connection",
    code: { path: "src/control/gate.ts", symbol: "checkRuns" }
  },

  // On a node
  {
    from: "probe",
    to: "tailnet",
    label: "who is calling?",
    transport: "tailscaled's local socket",
    code: { path: "src/probe/server.ts", symbol: "startProbe" }
  },
  {
    from: "probe",
    to: "backend",
    label: "run the job",
    transport: "in-process",
    code: { path: "src/probe/run.ts", symbol: "runJob" }
  },
  {
    from: "probe",
    to: "previews",
    label: "publish · unpublish",
    transport: "in-process",
    code: { path: "src/probe/serve.ts", symbol: "planServe" }
  },
  {
    from: "probe",
    to: "deployer",
    label: "wake",
    transport: "a file that a systemd path unit watches",
    code: { path: "src/protocol/routes.ts", symbol: "probeRoutes" }
  },
  {
    from: "previews",
    to: "tailnet",
    label: "tailscale serve",
    transport: "subprocess",
    code: { path: "src/tailscale.ts", symbol: "selfDnsName" }
  },
  {
    from: "deployer",
    to: "api",
    label: "release · report · drain",
    transport: "HTTP with the node's token",
    code: { path: "src/deploy/worker.ts", symbol: "controlApi" }
  },
  {
    from: "deployer",
    to: "github",
    label: "fetch the commit",
    transport: "git",
    code: { path: "src/deploy/install.ts", symbol: "checkoutMerged" }
  },

  // Into the pylon
  {
    from: "backend",
    to: "workspace",
    label: "clone · setup · services",
    transport: "commands in the guest",
    code: { path: "src/backends/pylon-boot.ts", symbol: "diskSetup" }
  },
  {
    from: "backend",
    to: "herdr-core",
    label: "start the core",
    transport: "commands in the guest",
    code: { path: "src/backends/pylon-boot.ts", symbol: "bootHooks" }
  },
  {
    from: "probe",
    to: "pi-env",
    label: "the daemon's pipe",
    transport: "a byte stream, over ssh into the guest",
    code: { path: "src/protocol/streams.ts", symbol: "serveByteStream" },
    only: "main"
  },
  {
    from: "probe",
    to: "herdr-core",
    label: "sessions · terminals",
    transport: "commands in the guest",
    code: { path: "src/probe/guest/core.ts", symbol: "core" }
  },
  {
    from: "pi-env",
    to: "workspace",
    label: "runs the tools",
    transport: "processes and files",
    code: { path: "src/control/harness/pylon-env.ts", symbol: "pylonEnvs" },
    only: "main"
  },
  {
    from: "herdr-core",
    to: "claude-code",
    label: "runs in a terminal",
    transport: "process",
    code: { path: "src/probe/guest/launchers.ts", symbol: "claudeCode" }
  },
  {
    from: "previews",
    to: "workspace",
    label: "HTTP to the app",
    transport: "Gondolin's ingress, then a relay in the pylon",
    code: { path: "src/probe/gateway.ts", symbol: "startGateway" }
  },

  // Out of the pylon
  {
    from: "workspace",
    to: "probe",
    label: "the pylon's own nexus",
    transport: "HTTP to nexus.pylon, which the node catches",
    code: { path: "src/probe/pylon-api.ts", symbol: "createPylonApi" }
  },
  {
    from: "claude-code",
    to: "probe",
    label: "hook events",
    transport: "HTTP to nexus.pylon, which the node catches",
    code: { path: "src/pylon-vm/host-bridge.ts", symbol: "hostBridgeHook" }
  },
  {
    from: "claude-code",
    to: "models",
    label: "its own login",
    transport: "HTTPS through the allowlist",
    code: { path: "src/pylon-vm/network.ts", symbol: "networkOptions" }
  },
  {
    from: "workspace",
    to: "github",
    label: "git · gh",
    transport: "SSH that ends on the node, or HTTPS with a placeholder",
    code: { path: "src/pylon-vm/network.ts", symbol: "mutableNetworkOptions" },
    only: "main"
  },

  // Only on the multiplayer branch
  {
    from: "api",
    to: "people",
    label: "login to role",
    transport: "in-process",
    code: { path: "src/control/people.ts", symbol: "personOf" },
    only: "multiplayer"
  },
  {
    from: "api",
    to: "logins",
    label: "store a person's logins",
    transport: "a file for each person, mode 0600",
    code: { path: "src/control/logins.ts", symbol: "loginStore" },
    only: "multiplayer"
  },
  {
    from: "api",
    to: "setups",
    label: "setup sync",
    transport: "in-process",
    code: { path: "src/control/api/setup-routes.ts", symbol: "setupRoutes" },
    only: "multiplayer"
  },
  {
    from: "threads",
    to: "logins",
    label: "the owner's logins",
    transport: "in-process",
    code: { path: "src/control/owner-logins.ts", symbol: "ownerLogins" },
    only: "multiplayer"
  },
  {
    from: "reconciler",
    to: "people",
    label: "cap · the line",
    transport: "in-process",
    code: { path: "src/control/placement.ts", symbol: "wakeShort" },
    only: "multiplayer"
  },
  {
    from: "logins",
    to: "probe",
    label: "the owner's values",
    transport: "HTTP, one PUT for each secret and pylon",
    code: { path: "src/control/owner-logins.ts", symbol: "ownerLogins" },
    only: "multiplayer"
  },
  {
    from: "logins",
    to: "github",
    label: "refresh tokens",
    transport: "HTTPS",
    code: { path: "src/control/github-app.ts", symbol: "githubDeviceFlow" },
    only: "multiplayer"
  },
  {
    from: "setups",
    to: "probe",
    label: "the owner's bundle",
    transport: "HTTP PUT",
    code: { path: "src/control/setups.ts", symbol: "bundleDelivery" },
    only: "multiplayer"
  },
  {
    from: "workspace",
    to: "github-guard",
    label: "git · gh",
    transport: "HTTPS that the node intercepts",
    code: { path: "src/pylon-vm/github-guard.ts", symbol: "githubGuardHook" },
    only: "multiplayer"
  },
  {
    from: "github-guard",
    to: "github",
    label: "what the list allows",
    transport: "HTTPS with the owner's token swapped in",
    code: { path: "src/pylon-vm/github-guard.ts", symbol: "refusal" },
    only: "multiplayer"
  }
];
