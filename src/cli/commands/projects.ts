import { readFile } from "node:fs/promises";
import { secretHostPattern, secretNamePattern } from "../../protocol/secret-grants.ts";
import { harnessIdPattern, harnessLogins, workerNames } from "../../protocol/harnesses.ts";
import { defaultClaudeModel } from "../../protocol/models.ts";
import { CliError, UsageError } from "../errors.ts";
import { request } from "../client.ts";
import { type Command, type Io, int, str, strs, resourcesOf, resourceOptions } from "../command.ts";
import { formatError, listText, table } from "../format.ts";
import { defaultSecondReview, projectRoutes, type HarnessLogin, type Project, type ProjectAnswer, type SecondReview } from "../../contract/projects.ts";
import type { ReviewerSeat } from "../../protocol/roles.ts";

/**
 * A value pasted by mistake, as in NAME=value, fails the name or host check, so it never reaches the API, and the
 * error does not repeat it.
 */
function secretGrantOf(flag: string) {
  const colon = flag.indexOf(":");
  const name = flag.slice(0, colon);
  const hosts = flag.slice(colon + 1).split(",");
  if (colon === -1 || !secretNamePattern.test(name) || !hosts.every((host) => secretHostPattern.test(host))) {
    throw new UsageError("--secret takes NAME:HOST[,HOST...], an upper-case name and lower-case hostnames, such as GH_TOKEN:api.github.com,github.com. The value stays in each node's secret file");
  }
  return { name, hosts };
}

const autoReviews = { off: null, review: { mode: "review" }, land: { mode: "land" }, yolo: { mode: "yolo" } } as const;
function autoReviewOf(v: Parameters<typeof str>[0]) {
  const auto = str(v, "auto-review");
  if (auto === undefined) return undefined;
  if (!(auto in autoReviews)) throw new UsageError("--auto-review takes off, review, land or yolo");
  return autoReviews[auto as keyof typeof autoReviews];
}
const pipelines = { off: null, approve: { autoStart: false }, start: { autoStart: true } } as const;
const pipelineText = (p: Project) => p.pipeline == null ? "pipeline off" : p.pipeline.autoStart ? "pipeline starts items" : "pipeline waits for approval";
const autoReviewText = (project: Project) => {
  const setting = project.autoReview;
  const rounds = project.reviewRounds === undefined ? "" : `, at most ${project.reviewRounds} rounds a pull request`;
  if (setting == null) return `auto review off${rounds}`;
  const { mode } = setting;
  return `${mode === "yolo" ? `auto review and land, waiving holds, for ${setting.enabledBy}` : mode === "land" ? `auto review and land, for ${setting.enabledBy}` : `auto review, set by ${setting.enabledBy}`}${rounds}`;
};
/** `default` drops the limit. The API refuses a number outside 1 to maxRounds. */
function reviewRoundsOf(v: Parameters<typeof str>[0]) {
  const rounds = str(v, "review-rounds");
  return rounds === undefined ? {} : { reviewRounds: rounds === "default" ? null : int(rounds, "--review-rounds", 0) };
}

const defaultClaudeModelLabel = defaultClaudeModel.replace(
  /^([a-z]+)-([a-z]+)-(\d+)-(\d+)$/,
  (_, family: string, tier: string, major: string, minor: string) =>
    `${family[0]!.toUpperCase()}${family.slice(1)} ${tier[0]!.toUpperCase()}${tier.slice(1)} ${major}.${minor}`,
);
const loginChoices = harnessLogins.join("|");

const secondReviewText = (p: Project) => {
  const rule = p.secondReview;
  if (rule == null) return "no second reviewer";
  const prs = rule.always ? "every pull request" : `a pull request with ${[...rule.reserved ? ["a reserved path hold"] : [], ...rule.lines === null ? [] : [`at least ${rule.lines} changed lines`]].join(" or ")}`;
  return `an independent second reviewer for ${prs}, on ${defaultClaudeModelLabel} unless a seat names another model`;
};
function secondReviewOf(flag: string): SecondReview | null {
  if (flag === "off") return null;
  if (flag === "on") return defaultSecondReview;
  if (flag === "always") return { always: true };
  const parts = flag.split(",");
  const lines = parts.filter((part) => part.startsWith("lines=")).map((part) => /^lines=([1-9]\d{0,8})$/.exec(part)?.[1]);
  const valid = parts.every((part) => part === "reserved" || part.startsWith("lines=")) && lines.length <= 1 && lines.every((n) => n !== undefined) && new Set(parts).size === parts.length;
  if (!valid) throw new UsageError("--second-reviewer takes off, on, always, or reserved, lines=N or both, such as reserved,lines=150");
  return { always: false, lines: lines.length ? Number(lines[0]) : null, reserved: parts.includes("reserved") };
}

const reviewerSeats = { nexus: { agent: "nexus" }, "other-family": { rule: "other-family" }, default: "default" } as const;
const secondSeats = { none: null, default: "default" } as const;
const seatPattern = new RegExp(`^(${harnessIdPattern.source.replace(/^\^|\$$/g, "")})(?::(.+))?$`);
/** The seat a flag names, or `default` to drop the project's, so the install's applies. The API checks a model's length. */
function seatOf(flag: string, value: string, named: Readonly<Record<string, ReviewerSeat | null | "default">>, agent: "AGENT" | "claude-code"): ReviewerSeat | null | "default" {
  if (Object.hasOwn(named, value)) return named[value]!;
  const worker = seatPattern.exec(value);
  if (worker === null || (agent === "claude-code" && worker[1] !== "claude-code")) throw new UsageError(`--${flag} takes ${[...Object.keys(named).filter((name) => name !== "default"), `${agent}[:MODEL]`].join(", ")} or default`);
  return { agent: worker[1]!, ...worker[2] === undefined ? {} : { model: worker[2] } };
}
const seatText = (seat: ReviewerSeat | null) => seat === null ? "none"
  : "rule" in seat ? "another model family than the builder's"
  : seat.agent === "nexus" ? "the Nexus agent"
  : `${workerNames(seat.agent).label}${seat.model === undefined ? "" : ` on ${seat.model}`}${seat.effort === undefined ? "" : ` at ${seat.effort} effort`}`;
/** The project's own seats, or none when the install's apply. */
const seatsOf = ({ roles }: Project) => [
  ...roles?.reviewer === undefined ? [] : [`reviewer ${seatText(roles.reviewer)}`],
  ...roles?.secondReviewer === undefined ? [] : [`second reviewer ${seatText(roles.secondReviewer)}`],
];
const seatsText = (p: Project) => seatsOf(p).length === 0 ? "the install's reviewer seats" : `seats: ${seatsOf(p).join(", ")}`;

/** The API trims it and refuses one that is empty or too long. */
async function rulesFileOf(path: string, stdin: Io["stdin"]): Promise<string> {
  try {
    return (path === "-" ? await (await import("node:stream/consumers")).buffer(stdin) : await readFile(path)).toString("utf8");
  } catch (err) {
    throw new CliError("invalid", `--rules-file could not read ${path === "-" ? "stdin" : path}: ${(err as Error).message}`);
  }
}

const rulesText = (p: Project) => p.standingRules?.text == null
  ? `No standing rules${p.standingRules == null ? "" : `, cleared at revision ${p.standingRules.revision}`}.`
  : `Standing rules, revision ${p.standingRules.revision}:\n\n${p.standingRules.text}`;
const notesText = (p: ProjectAnswer) => (p.ownerGrantNotes ?? []).map((note) => `\n${note}`).join("");
function projectText(p: ProjectAnswer): string {
  const { cpus, memoryGiB, diskGiB } = p.resources;
  return [
    `${p.id}: ${p.repoUrl ?? "scratch"}`,
    ...p.removed === undefined ? [] : [`Removed by ${p.removed.by} at ${new Date(p.removed.at).toISOString()}. History is kept; no new work can start.`],
    `node ${p.defaultNode}, branch ${p.defaultBranch}, ${cpus} CPUs, ${memoryGiB} GiB memory, ${diskGiB} GiB disk`,
    `hosts: ${listText(p.allowedHosts)}. logins: ${listText(p.logins)}. secrets: ${listText(p.secrets.map((grant) => grant.name))}`,
    ...p.ownerGrantNotes ?? [],
    ...p.gitIdentity == null ? [] : [`git identity: ${p.gitIdentity.name} <${p.gitIdentity.email}>`],
    ...p.templateInputs === undefined || p.templateInputs.length === 0 ? [] : [`template inputs: ${listText(p.templateInputs)}`],
    `${autoReviewText(p)}, ${pipelineText(p)}`,
    ...p.secondReview == null ? [] : [secondReviewText(p)],
    ...seatsOf(p).length === 0 ? [] : [seatsText(p)],
    "",
    rulesText(p),
  ].join("\n");
}

export const projectsCommands: Readonly<Record<string, Command>> = {
  projects: {
    help: ["  nexus projects [--all]                      projects available for work; --all includes removed projects"],
    args: [0, 0],
    options: { all: { type: "boolean" } },
    async run(api, _, v) {
      const projects = await request(api, projectRoutes.list, { query: v.all ? { removed: true } : {} });
      return { json: projects, text: projects.length === 0 ? "No projects." : table(["Project", "Node", "Branch", "Review", "Pipeline", "Repository"], projects.map((p) => [p.id + (p.removed === undefined ? "" : " (removed)"), p.defaultNode, p.defaultBranch, autoReviewText(p), pipelineText(p), p.repoUrl ?? "scratch"])) };
    },
  },
  "project show": {
    help: [
      "  nexus project show <id>                      a project's settings, and the standing rules each builder thread gets with its first message",
    ],
    args: [1, 1], project: true,
    async run(api, [id]) {
      // From the list, so the command needs no route newer than `projects`.
      const p = (await request(api, projectRoutes.list, { query: { removed: true } })).find((project) => project.id === id);
      if (p === undefined) throw new CliError("not-found", `no project ${id}`);
      return { json: p, text: projectText(p) };
    },
  },
  "project remove": {
    help: ["  nexus project remove <id>                  remove an inactive project from the list, keeping its history and repository"],
    args: [1, 1], project: true,
    async run(api, [id]) {
      const p = await request(api, projectRoutes.remove, { project: id! });
      return { json: p, text: `Removed project ${p.id}. Thread history and usage are kept; its GitHub repository is unchanged.` };
    },
  },
  "project edit": {
    help: [
      "  nexus project edit <id> [--node N|auto] [--branch B] [--cpus n] [--memory GiB] [--disk GiB]",
      `    [--allow-host HOST]... [--login ${loginChoices}]... [--secret NAME:HOST[,HOST]...]...`,
      "    [--clear-hosts] [--clear-logins] [--clear-secrets] [--git-name NAME --git-email EMAIL | --clear-git-identity]",
      "    [--template-input PATH]... [--clear-template-inputs]   repository files, such as package-lock.json, that key the project's templates with .nexus/setup",
      "    [--auto-review off|review|land|yolo]   review each builder's PR on its own, land it too, and with yolo waive the holds you may; land and yolo need a deployer",
      "    [--review-rounds N|default]   the most rounds a PR's reviews spend before one that starts on its own needs your word; default, the most any review gets",
      "    [--pipeline off|approve|start]    turn pipeline items into threads, once the person approves each or on their own",
      `    [--second-reviewer off|on|always|reserved,lines=N]   an independent second reviewer for the PRs the rule names, on ${defaultClaudeModelLabel} unless a seat names another model`,
      "    [--reviewer-agent nexus|AGENT[:MODEL]|other-family|default]   who reviews the project's PRs: any harness whose worker can run, such as claude-code; default takes the install's seat",
      "    [--second-reviewer-agent claude-code[:MODEL]|none|default]   who the second reviewer is; none seats no second reviewer",
      "    [--rules-file PATH|- | --clear-rules]   the standing rules from a file, or - for stdin, or none",
    ],
    args: [1, 1], project: true,
    options: {
      node: { type: "string" }, branch: { type: "string" }, ...resourceOptions,
      "allow-host": { type: "string", multiple: true }, login: { type: "string", multiple: true }, secret: { type: "string", multiple: true },
      "clear-hosts": { type: "boolean" }, "clear-logins": { type: "boolean" }, "clear-secrets": { type: "boolean" },
      "template-input": { type: "string", multiple: true }, "clear-template-inputs": { type: "boolean" },
      "git-name": { type: "string" }, "git-email": { type: "string" }, "clear-git-identity": { type: "boolean" },
      "auto-review": { type: "string" }, "review-rounds": { type: "string" }, pipeline: { type: "string" }, "rules-file": { type: "string" }, "clear-rules": { type: "boolean" },
      "second-reviewer": { type: "string" }, "reviewer-agent": { type: "string" }, "second-reviewer-agent": { type: "string" },
    },
    async run(api, [id], v, _follow, { io }) {
      const patch: Record<string, unknown> = {};
      for (const [flag, field] of [["node", "defaultNode"], ["branch", "defaultBranch"]] as const) {
        if (v[flag] !== undefined) patch[field] = str(v, flag);
      }
      const resources = resourcesOf(v);
      if (resources !== undefined) patch.resources = resources;
      for (const [flag, clear, field] of [["allow-host", "clear-hosts", "allowedHosts"], ["login", "clear-logins", "logins"], ["secret", "clear-secrets", "secrets"], ["template-input", "clear-template-inputs", "templateInputs"]] as const) {
        if (v[clear] && v[flag] !== undefined) throw new UsageError(`--${clear} conflicts with --${flag}`);
        if (v[clear] || v[flag] !== undefined) patch[field] = flag === "secret" ? strs(v, flag).map(secretGrantOf) : strs(v, flag);
      }
      const name = str(v, "git-name"), email = str(v, "git-email");
      if ((name === undefined) !== (email === undefined) || (v["clear-git-identity"] && name !== undefined)) throw new UsageError("use --git-name with --git-email, or --clear-git-identity");
      if (v["clear-git-identity"]) patch.gitIdentity = null;
      else if (name !== undefined) patch.gitIdentity = { name, email };
      const auto = autoReviewOf(v);
      if (auto !== undefined) patch.autoReview = auto;
      Object.assign(patch, reviewRoundsOf(v));
      const items = str(v, "pipeline");
      if (items !== undefined) {
        if (!(items in pipelines)) throw new UsageError("--pipeline takes off, approve or start");
        patch.pipeline = pipelines[items as keyof typeof pipelines];
      }
      const second = str(v, "second-reviewer");
      if (second !== undefined) patch.secondReview = secondReviewOf(second);
      const [reviewerAgent, secondAgent] = [str(v, "reviewer-agent"), str(v, "second-reviewer-agent")];
      const seats = {
        ...reviewerAgent === undefined ? {} : { reviewer: seatOf("reviewer-agent", reviewerAgent, reviewerSeats, "AGENT") },
        ...secondAgent === undefined ? {} : { secondReviewer: seatOf("second-reviewer-agent", secondAgent, secondSeats, "claude-code") },
      };
      const rulesFile = str(v, "rules-file");
      if (v["clear-rules"] && rulesFile !== undefined) throw new UsageError("--clear-rules conflicts with --rules-file");
      if (v["clear-rules"]) patch.standingRules = null;
      else if (rulesFile !== undefined) patch.standingRules = await rulesFileOf(rulesFile, io.stdin);
      if (Object.keys(seats).length) {
        // The API replaces a project's roles whole, so the flags change only the seats they name.
        const current = (await request(api, projectRoutes.list, { query: { removed: true } })).find((project) => project.id === id);
        if (current === undefined) throw new CliError("not-found", `no project ${id}`);
        patch.roles = Object.fromEntries(Object.entries({ ...current.roles, ...seats }).filter(([, seat]) => seat !== "default"));
      }
      const p = await request(api, projectRoutes.edit, { project: id!, body: patch });
      const rules = patch.standingRules === undefined ? "" : p.standingRules?.text == null ? " It has no standing rules." : ` Builder threads started from now get its standing rules, revision ${p.standingRules.revision}.`;
      return { json: p, text: `Updated project ${p.id}, ${autoReviewText(p)}, ${pipelineText(p)}${second === undefined ? "" : `, ${secondReviewText(p)}`}${patch.roles === undefined ? "" : `, ${seatsText(p)}`}. Existing threads keep their boot settings and grants; start a new thread to apply them.${rules}${notesText(p)}` };
    },
  },
  "project add": {
    help: [
      "  nexus project add <id> (<repo-url> | --scratch) [--node N|auto] [--branch B] [--cpus n] [--memory GiB] [--disk GiB]",
      `                    [--allow-host HOST]... [--login ${loginChoices}]... [--secret NAME:HOST[,HOST]...]... [--rules-file PATH|-]`,
      "                    [--auto-review off|review|land|yolo] [--review-rounds N|default]",
    ],
    args: [1, 2],
    options: {
      node: { type: "string" }, branch: { type: "string" }, ...resourceOptions,
      "allow-host": { type: "string", multiple: true }, login: { type: "string", multiple: true }, secret: { type: "string", multiple: true },
      scratch: { type: "boolean" }, "rules-file": { type: "string" }, "auto-review": { type: "string" }, "review-rounds": { type: "string" },
    },
    async run(api, [id, url], v, _follow, { io }) {
      // A forgotten URL must not quietly make a scratch project.
      if ((url === undefined) === (v.scratch !== true)) throw new UsageError("project add takes a <repo-url> or --scratch, and not both");
      const repoUrl = url ?? null;
      const resources = resourcesOf(v);
      const secrets = strs(v, "secret").map(secretGrantOf);
      const rulesFile = str(v, "rules-file");
      const auto = autoReviewOf(v);
      // A new project has no limit to drop, so default sends none.
      const rounds = reviewRoundsOf(v).reviewRounds;
      const [branch, node] = [str(v, "branch"), str(v, "node")];
      const added = await request(api, projectRoutes.add, { body: {
        id: id!, repoUrl, ...branch === undefined ? {} : { defaultBranch: branch }, ...node === undefined ? {} : { defaultNode: node }, ...resources === undefined ? {} : { resources },
        // The API refuses a login it does not know.
        allowedHosts: strs(v, "allow-host"), secrets, logins: strs(v, "login") as HarnessLogin[],
        ...rulesFile === undefined ? {} : { standingRules: await rulesFileOf(rulesFile, io.stdin) }, ...rounds == null ? {} : { reviewRounds: rounds },
      } });
      // Only an edit records who turned auto review on, so a new project's add cannot name someone else.
      let p = added;
      if (auto != null) {
        try {
          p = await request(api, projectRoutes.edit, { project: added.id, body: { autoReview: auto } });
        } catch (err) {
          if (!(err instanceof CliError)) throw err;
          throw new CliError(err.kind, `Added project ${added.id}, but its auto review was not set: ${formatError(err)}. Set it with nexus project edit ${added.id} --auto-review`, err.status, err.code, err.retryable);
        }
      }
      const rules = p.standingRules == null ? "" : ", with standing rules";
      const review = auto == null && p.reviewRounds === undefined ? "" : `, ${autoReviewText(p)}`;
      const line = p.repoUrl === null ? `Added scratch project ${p.id} on ${p.defaultNode}${rules}${review}` : `Added project ${p.id} (${p.repoUrl}) on ${p.defaultNode}${rules}${review}`;
      return { json: p, text: `${line}${notesText(p)}` };
    },
  },
};
