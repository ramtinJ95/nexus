/**
 * GitHub's API for the verify stack's review loop, with `NEXUS_VERIFY_REVIEWS=1`: one open pull request, #1 of `repo`
 * from `branch` at `head`, which every branch of that repository links. It answers the reads a review makes and
 * nothing else. Any other call throws with its name, and a merge or an approval is refused, as Nexus never merges on a
 * shared install.
 */
import type { GitHub, PrSnapshot, TokenAnswer } from "../../../../src/control/github.ts";

export function githubStandIn(pr: { repo: string; branch: string; head: string; base: string }): GitHub & { token(): Promise<TokenAnswer> } {
  const number = 1;
  const files = [{ path: "README.md", previous: null, patch: "@@ -1 +1,2 @@\n # verify-nexus\n+A change to review." }];
  const ours = (call: string, repo: string, n?: number) => {
    if (repo !== pr.repo || (n !== undefined && n !== number)) throw new Error(`the verify stack's GitHub stand-in has no ${call} for ${repo}${n === undefined ? "" : `#${n}`}, only ${pr.repo}#${number}`);
  };
  const snapshot = (): PrSnapshot => ({
    pr: { repo: pr.repo, number, title: "A change to review", url: `https://github.com/${pr.repo}/pull/${number}`, state: "open", checks: "none", review: "none", conflict: false },
    detail: { head: pr.head, branch: pr.branch, base: pr.base, body: "A change to review.\n\nNot checked live: nothing here runs.", mergeCommit: null },
    failures: [], comments: [],
  });
  const known: GitHub & { token(): Promise<TokenAnswer> } = {
    async find(repo) { ours("find", repo); return [number]; },
    async poll(repo, n) { ours("poll", repo, n); return snapshot(); },
    async files(repo, n) { ours("files", repo, n); return structuredClone(files); },
    async change(repo) { ours("change", repo); return structuredClone(files); },
    async behind(repo) { ours("behind", repo); return false; },
    async has(repo) { ours("has", repo); return false; },
    async label() { throw new Error("the verify stack's GitHub stand-in does not answer label"); },
    async token() { return { kind: "accepted", expiresAt: null }; },
  };
  const refused = new Set(["merge", "update", "approve"]);
  return new Proxy(known, {
    get(target, name, receiver) {
      if (typeof name !== "string" || name in target || name === "then") return Reflect.get(target, name, receiver);
      if (refused.has(name)) return () => { throw new Error(`the verify stack's GitHub stand-in refuses ${name}: Nexus never merges or approves on a shared install`); };
      return () => { throw new Error(`the verify stack's GitHub stand-in does not answer ${name}`); };
    },
  });
}
