import type { People } from "./people.ts";

export interface PullRequest {
  /** owner/repository. */
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "merged" | "closed";
  checks: "pending" | "passing" | "failed" | "none";
  /** GitHub's review decision: currently none, approved or changes_requested. */
  review: string;
  /** Null until GitHub knows. */
  conflict: boolean | null;
}
/** What the review loop needs of a PR beyond the watch's summary. `mergeCommit` is null until it is merged. */
export interface PrDetail { head: string; branch: string; base: string; body: string; mergeCommit: string | null }
export interface PrSnapshot {
  pr: PullRequest;
  detail: PrDetail;
  failures: { id: string; text: string }[];
  comments: { id: string; text: string }[];
  /**
   * GitHub failed to read the head commit's check runs or statuses this pass, so `pr.checks` is `failed` or `pending`,
   * never `passing` or `none`, and `failures` lacks what was not read.
   */
  checksUnread?: true;
}
/**
 * `previous` is the path a renamed file had, so a rename cannot carry a file past a check on its path. `modes` are the
 * file's modes at the merge base and at the head, null where it is absent, which only `change` reads, since a patch
 * does not show them.
 */
export interface ChangedFile { path: string; previous: string | null; patch: string; modes?: [string | null, string | null] }
/** What a merge GitHub refused says: `denied` when the token may not merge, `refused` when the PR cannot be. */
export type MergeResult = { kind: "merged"; commit: string } | { kind: "denied" | "refused"; message: string };
/** `denied` when GitHub refused for good, such as a token that may not write issues or pull requests. */
export type LabelResult = { kind: "labelled" } | { kind: "denied"; message: string };
export interface GitHub {
  /** The PRs from `branch`, open ones unless `state` is `all`. */
  find(repo: string, branch: string, state?: "open" | "all"): Promise<number[]>;
  poll(repo: string, number: number): Promise<PrSnapshot>;
  /** Each changed file with its patch, empty for a binary file or one too large for GitHub to diff. */
  files(repo: string, number: number): Promise<ChangedFile[]>;
  /**
   * The change at commit `head` against its merge base with branch `base`, each file with its patch as `files` gives
   * it and its modes, or null when GitHub cannot show all of it: it lists at most 300 changed files, a truncated tree
   * leaves modes out, and it has none for a commit it no longer has.
   */
  change(repo: string, base: string, head: string): Promise<ChangedFile[] | null>;
  /** Whether branch `base` has commits that commit `head` lacks, so a merge of `head` would land a combination no check ran. */
  behind(repo: string, base: string, head: string): Promise<boolean>;
  /** Adds the label `name` to the PR, creating it in the repository first if it has none. Adding it twice is harmless. */
  label(repo: string, number: number, name: string): Promise<LabelResult>;
  has(repo: string, commit: string, path: string): Promise<boolean>;
}
/** The writes a landing makes, which only a solo install's control plane holds. */
export interface GitHubLanding {
  /**
   * Merges the PR's base into its branch while its head is still `head`, as GitHub's "Update branch" does. False when
   * GitHub refuses, as for a conflict.
   */
  update(repo: string, number: number, head: string): Promise<boolean>;
  /** Squash-merges only while the PR's head is still `head`, so it never merges a commit nobody reviewed. */
  merge(repo: string, number: number, head: string): Promise<MergeResult>;
}

/**
 * What GitHub last said of the client's token: `refused` for a 401, which an expired or revoked token gets, and
 * otherwise when it expires, as GitHub's github-authentication-token-expiration header gives it, null without one.
 */
export type TokenAnswer = { kind: "refused"; source?: "app" } | { kind: "accepted"; expiresAt: string | null; source?: "app" };

/** How old the token's last answer may be before `token()` asks GitHub again. */
const tokenAnswerMaxAgeMs = 60 * 60_000;

export function githubRepo(url: string | null): string | null {
  return url?.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1] ?? null;
}

interface Pr {
  number: number; title: string; html_url: string; state: string; merged: boolean; body: string | null; merge_commit_sha: string | null;
  head: { sha: string; ref: string; repo: { full_name: string } | null }; base: { ref: string }; mergeable_state: string;
}
interface Comment { author_association: string; id: number; body: string | null; html_url: string; user: { login: string }; state?: string; submitted_at?: string | null }
interface Check { id: number; name: string; status: string; conclusion: string | null; details_url: string | null; html_url?: string; completed_at: string | null }
interface Status { id: number; context: string; state: string; target_url: string | null }
interface FileEntry { filename: string; previous_filename?: string; patch?: string }
const changedFile = (f: FileEntry): ChangedFile => ({ path: f.filename, previous: f.previous_filename ?? null, patch: f.patch ?? "" });

export const githubApiHeaders = (token: string, extra?: Record<string, string>): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  ...extra,
});

// A token that cannot write gets 403, or 404 for a repository it may only read through a fine-grained grant.
export const githubDeniedStatus = (status: number) => status === 401 || status === 403 || status === 404;

/**
 * Each resource has its own ETag: a PR's ETag says nothing about its checks or comments. The cache keeps the resources
 * read most recently, and drops a PR's commit resources once its head moves, since nothing reads them again.
 */
export function githubClient(
  token: string | (() => Promise<string>),
  request: typeof fetch = fetch,
  clock: () => number = Date.now,
  tokenStatus?: () => Promise<TokenAnswer>,
): GitHub & GitHubLanding & { token(): Promise<TokenAnswer> } {
  let answer: { at: number; value: TokenAnswer } | null = null;
  const cache = new Map<string, { etag: string | null; value: unknown; next: string | null }>();
  /** Each open PR's head at its last read, by repository and number. */
  const heads = new Map<string, string>();
  let retryAt = 0;
  function limited(response: Response) {
    const retryAfter = response.headers.get("retry-after");
    const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
    if ((response.status === 403 || response.status === 429) && (exhausted || retryAfter !== null)) {
      const now = clock();
      const after = retryAfter === null ? NaN : /^\d+(?:\.\d+)?$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
      const reset = exhausted ? Number(response.headers.get("x-ratelimit-reset")) * 1000 : NaN;
      const deadlines = [after, reset].filter((at) => Number.isFinite(at) && at >= now);
      retryAt = deadlines.length ? Math.max(...deadlines) : now + 120_000;
      return true;
    }
    return false;
  }
  /** No request goes out while a rate limit lasts, and none follows a redirect away from GitHub. */
  async function call(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
    if (clock() < retryAt) throw Object.assign(new Error("GitHub is waiting for its rate limit"), { code: "rate-limited" });
    const bearer = typeof token === "string" ? token : await token();
    const response = await request(`https://api.github.com${path}`, { ...init, headers: githubApiHeaders(bearer, init.headers), signal: AbortSignal.timeout(30_000), redirect: "error" });
    if (tokenStatus === undefined) noteToken(response);
    return response;
  }
  // A 304 or an error other than 401 may leave the header out, so only a 2xx without it says the token has no expiry.
  function noteToken(response: Response) {
    const expiration = response.headers.get("github-authentication-token-expiration");
    const expiresAt = expiration === null ? NaN : Date.parse(expiration);
    const value: TokenAnswer | null = response.status === 401 ? { kind: "refused" }
      : !Number.isNaN(expiresAt) ? { kind: "accepted", expiresAt: new Date(expiresAt).toISOString() }
      : response.ok ? { kind: "accepted", expiresAt: null } : null;
    if (value !== null) answer = { at: clock(), value };
  }
  /** Makes `path` the most recently used entry, evicting the least recently used one when the cache is full. */
  function remember(path: string, entry: { etag: string | null; value: unknown; next: string | null }) {
    cache.delete(path);
    if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
    cache.set(path, entry);
  }
  async function get<T>(path: string): Promise<{ value: T; next: string | null }> {
    const old = cache.get(path);
    const response = await call(path, { headers: old?.etag ? { "If-None-Match": old.etag } : {} });
    if (response.status === 304 && old) {
      remember(path, old);
      return { value: old.value as T, next: old.next };
    }
    if (!response.ok) {
      limited(response);
      throw new Error(`GitHub PR watch: HTTP ${response.status}`);
    }
    const value = await response.json() as T;
    const nextUrl = response.headers.get("link")?.match(/<([^>]+)>; rel="next"/)?.[1];
    const next = nextUrl?.startsWith("https://api.github.com/") ? nextUrl.slice("https://api.github.com".length) : null;
    remember(path, { etag: response.headers.get("etag"), value, next });
    return { value, next };
  }
  /** A write's answer. A rate limit throws, so the caller's step is retried, never reported as a refusal. */
  async function write(method: "PUT" | "POST", path: string, body: unknown, what: string) {
    const response = await call(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const reply = await response.json().catch(() => ({})) as { sha?: string; message?: string };
    if (!response.ok && limited(response)) throw new Error(`GitHub ${what}: HTTP ${response.status}`);
    return { response, reply, message: `GitHub answered ${response.status}${typeof reply.message === "string" ? `: ${reply.message.slice(0, 500)}` : ""}` };
  }
  const denies = (response: Response) => githubDeniedStatus(response.status);
  async function list<T>(path: string, key?: string): Promise<T[]> {
    const all: T[] = [];
    let next: string | null = `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    while (next !== null) {
      const page: { value: T[] | Record<string, T[]>; next: string | null } = await get(next);
      all.push(...(key ? (page.value as Record<string, T[]>)[key]! : page.value as T[]));
      next = page.next;
    }
    return all;
  }
  return {
    /** The token's last answer, asking GitHub's rate limit, which costs none of it, when no call had one in the last hour. */
    async token() {
      if (tokenStatus !== undefined) return tokenStatus();
      if (answer === null || clock() - answer.at >= tokenAnswerMaxAgeMs) {
        try {
          const response = await call("/rate_limit");
          await response.body?.cancel();
          if (!response.ok) limited(response);
          if (answer === null) throw Object.assign(new Error(`GitHub rate limit: HTTP ${response.status}`), { code: `HTTP-${response.status}` });
        } catch (err) {
          if (answer === null) throw err;
        }
      }
      return answer.value;
    },
    async find(repo, branch, state = "open") {
      const prs = await list<Pr>(`/repos/${repo}/pulls?state=${state}&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`);
      return prs.filter((p) => p.head.repo?.full_name.toLowerCase() === repo.toLowerCase()).map((p) => p.number);
    },
    async poll(repo, number) {
      const base = `/repos/${repo}`;
      const { value: p } = await get<Pr>(`${base}/pulls/${number}`);
      const detail: PrDetail = { head: p.head.sha, branch: p.head.ref, base: p.base.ref, body: p.body ?? "", mergeCommit: p.merged ? p.merge_commit_sha : null };
      const pr: PullRequest = { repo, number, title: p.title, url: p.html_url, state: p.merged ? "merged" : p.state === "closed" ? "closed" : "open", checks: "none", review: "none", conflict: p.mergeable_state === "unknown" ? null : p.mergeable_state === "dirty" };
      // Nothing reads an old head's commit resources again, nor a closed or merged PR's.
      const before = heads.get(`${repo}#${number}`);
      if (before !== undefined && (before !== p.head.sha || pr.state !== "open")) for (const key of cache.keys()) if (key.startsWith(`${base}/commits/${before}/`)) cache.delete(key);
      if (pr.state === "open") heads.set(`${repo}#${number}`, p.head.sha); else heads.delete(`${repo}#${number}`);
      if (pr.state !== "open") return { pr, detail, failures: [], comments: [] };
      const [checkRuns, statusList, reviews, inline, issue] = await Promise.all([
        list<Check>(`${base}/commits/${p.head.sha}/check-runs?filter=latest`, "check_runs").catch(() => null),
        list<Status>(`${base}/commits/${p.head.sha}/statuses`).catch(() => null),
        list<Comment>(`${base}/pulls/${number}/reviews`),
        list<Comment>(`${base}/pulls/${number}/comments`),
        list<Comment>(`${base}/issues/${number}/comments`),
      ]);
      const unread = checkRuns === null || statusList === null;
      const checks = checkRuns ?? [], statuses = statusList ?? [];
      const latest = [...new Map(statuses.toReversed().map((s) => [s.context, s])).values()];
      const failed = checks.filter((c) => c.status === "completed" && ["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"].includes(c.conclusion ?? ""));
      const badStatuses = latest.filter((s) => s.state === "failure" || s.state === "error");
      pr.checks = failed.length + badStatuses.length ? "failed" : checks.some((c) => c.status !== "completed" || !["success", "neutral", "skipped"].includes(c.conclusion ?? "")) || latest.some((s) => s.state === "pending") ? "pending" : checks.length + latest.length ? "passing" : "none";
      if (unread && pr.checks !== "failed") pr.checks = "pending";
      const verdicts = [...new Map(reviews.filter((r) => r.state !== "COMMENTED" && r.state !== "PENDING").map((r) => [r.user.login, r.state])).values()];
      pr.review = verdicts.includes("CHANGES_REQUESTED") ? "changes_requested" : verdicts.includes("APPROVED") ? "approved" : "none";
      const comments = ([ ["review", reviews.filter((r) => r.submitted_at)], ["review-comment", inline], ["issue-comment", issue] ] as const).flatMap(([kind, items]) => items.filter((c) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(c.author_association)).map((c) => ({ id: `${kind}:${c.id}`, text: `${kind} by ${c.user.login}${c.state ? ` (${c.state})` : ""}: ${c.html_url}\n${(c.body ?? "").slice(0, 4000)}` })));
      return { pr, detail, comments, failures: [
        ...failed.map((c) => ({ id: `check:${c.id}:${c.completed_at}:${c.conclusion}`, text: `Check failed: ${c.name} — ${c.details_url ?? c.html_url ?? pr.url}` })),
        ...badStatuses.map((s) => ({ id: `status:${s.id}`, text: `Check failed: ${s.context} — ${s.target_url ?? pr.url}` })),
      ], ...(unread ? { checksUnread: true as const } : {}) };
    },
    async files(repo, number) {
      return (await list<FileEntry>(`/repos/${repo}/pulls/${number}/files`)).map(changedFile);
    },
    async change(repo, base, head) {
      const response = await call(`/repos/${repo}/compare/${encodeURIComponent(base)}...${head}`);
      if (response.status === 404 || response.status === 422) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok) {
        limited(response);
        throw new Error(`GitHub compare: HTTP ${response.status}`);
      }
      const { files = [], merge_base_commit: mergeBase } = await response.json() as { files?: FileEntry[]; merge_base_commit: { sha: string } };
      if (files.length >= 300) return null;
      const trees = await Promise.all([mergeBase.sha, head].map((commit) => get<{ tree: { path: string; mode: string }[]; truncated: boolean }>(`/repos/${repo}/git/trees/${commit}?recursive=1`)));
      if (trees.some(({ value }) => value.truncated)) return null;
      const [before, after] = trees.map(({ value }) => new Map(value.tree.map((entry) => [entry.path, entry.mode])));
      return files.map((f) => ({ ...changedFile(f), modes: [before!.get(f.previous_filename ?? f.filename) ?? null, after!.get(f.filename) ?? null] }));
    },
    async behind(repo, base, head) {
      const { value } = await get<{ behind_by: number }>(`/repos/${repo}/compare/${encodeURIComponent(base)}...${head}`);
      return value.behind_by > 0;
    },
    async update(repo, number, head) {
      const { response } = await write("PUT", `/repos/${repo}/pulls/${number}/update-branch`, { expected_head_sha: head }, "update");
      if (response.ok) return true;
      if (denies(response) || response.status === 422) return false;
      throw new Error(`GitHub update: HTTP ${response.status}`);
    },
    async merge(repo, number, head) {
      const { response, reply, message } = await write("PUT", `/repos/${repo}/pulls/${number}/merge`, { sha: head, merge_method: "squash" }, "merge");
      if (response.ok && typeof reply.sha === "string") return { kind: "merged", commit: reply.sha };
      if (denies(response)) return { kind: "denied", message };
      if (response.status === 405 || response.status === 409 || response.status === 422) return { kind: "refused", message };
      throw new Error(`GitHub merge: HTTP ${response.status}`);
    },
    async label(repo, number, name) {
      // 422 says the repository has the label already. A token that may not create labels may still add an existing one.
      const created = await write("POST", `/repos/${repo}/labels`, { name, color: "d93f0b", description: "The Nexus review ran out of rounds" }, "label");
      if (created.response.status !== 201 && created.response.status !== 422 && !denies(created.response)) throw new Error(`GitHub label: HTTP ${created.response.status}`);
      const added = await write("POST", `/repos/${repo}/issues/${number}/labels`, { labels: [name] }, "label");
      if (added.response.status === 200) return { kind: "labelled" };
      if (denies(added.response) || added.response.status === 410 || added.response.status === 422) return { kind: "denied", message: added.message };
      throw new Error(`GitHub label: HTTP ${added.response.status}`);
    },
    async has(repo, commit, path) {
      const response = await call(`/repos/${repo}/contents/${path}?ref=${commit}`);
      await response.body?.cancel();
      if (response.status === 404) return false;
      if (response.ok) return true;
      limited(response);
      throw new Error(`GitHub contents: HTTP ${response.status}`);
    },
  };
}

/**
 * The control plane's client, and apart from it the writes a landing makes. A shared install keeps no landing, so
 * nothing the control plane hands its passes or routes can merge or update a branch.
 */
export function controlGitHub(
  token: string | (() => Promise<string>),
  people: People,
  tokenStatus?: () => Promise<TokenAnswer>,
): { github: GitHub & { token(): Promise<TokenAnswer> }; landing: GitHubLanding | null } {
  const { update, merge, ...github } = githubClient(token, fetch, Date.now, tokenStatus);
  return { github, landing: people.shared ? null : { update, merge } };
}
