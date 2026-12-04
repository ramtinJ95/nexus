import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

import { components, edges, groups } from "../../../content/components.ts";
import { multiplayer } from "../../../content/multiplayer.ts";
import { journeys, sections } from "../../../content/tour.ts";
import { REPOSITORY } from "./address.ts";
import { buildTour, type Source } from "./build.ts";

// The tour of a checkout: what content/ says, checked against the checkout's files, and against
// the files of the multiplayer commit that content/multiplayer.ts names.

function git(root: string, args: string[]) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

// The text of a file of the checkout, "" for a folder, and null for a path that does not exist
// or that leaves the checkout.
export function readFileOfRepository(root: string, path: string) {
  const file = resolve(root, path);
  const leavesTheCheckout = relative(root, file).split(sep)[0] === "..";
  if (leavesTheCheckout || !existsSync(file)) return null;
  return statSync(file).isDirectory() ? "" : readFileSync(file, "utf8");
}

// The files of one commit, read from the checkout's git objects. Null when the checkout does
// not have the commit, as a clone of one branch does not.
export function sourceOfCommit(root: string, commit: string): Source | null {
  if (!/^[0-9a-f]{40}$/.test(commit) || git(root, ["cat-file", "-e", `${commit}^{commit}`]) === null)
    return null;
  const read = new Map<string, string | null>();
  return {
    ref: commit,
    read(path) {
      if (!read.has(path)) {
        // "<mode> <type> <object>\t<path>" for the one entry the path names.
        const entry = /^\d+ (\w+) ([0-9a-f]+)\t/.exec(git(root, ["ls-tree", commit, "--", path.replace(/\/$/, "")]) ?? "");
        const text = !entry ? null : entry[1] === "tree" ? "" : entry[1] === "blob" ? git(root, ["cat-file", "blob", entry[2]!]) : null;
        read.set(path, text);
      }
      return read.get(path)!;
    }
  };
}

export type TourOptions = {
  // What links to main's code name: a commit, or a branch. Without it, the commit the checkout
  // is at.
  ref?: string;
  // Refuse a checkout that lacks the multiplayer commit, where a build without it would only
  // note that it could not check that branch's code. The build that is published sets it.
  requireMultiplayer?: boolean;
};

export function tourOfRepository(root: string, options: TourOptions = {}) {
  if (!existsSync(resolve(root, "docs/tour/content/tour.ts")))
    throw new Error(`${root} is not the repository: it has no docs/tour/content/tour.ts`);
  const multiplayerSource = sourceOfCommit(root, multiplayer.commit);
  if (!multiplayerSource && options.requireMultiplayer)
    throw new Error(
      `The checkout does not have commit ${multiplayer.commit} of the multiplayer branch, which the tour's Multiplayer tab is checked against. Fetch it with: git fetch origin multiplayer`
    );
  const tour = buildTour({
    groups,
    components,
    edges,
    sections,
    journeys,
    multiplayer,
    repository: REPOSITORY,
    main: {
      ref: options.ref ?? git(root, ["rev-parse", "HEAD"])?.trim() ?? "main",
      read: (path) => readFileOfRepository(root, path)
    },
    multiplayerSource
  });
  // How far the branch has moved since the commit the tour describes, where the checkout knows.
  const ahead = multiplayerSource
    ? Number(git(root, ["rev-list", "--count", `${multiplayer.commit}..origin/multiplayer`])?.trim() ?? 0)
    : 0;
  if (ahead > 0)
    tour.notes.push(
      `The multiplayer branch is ${ahead} ${ahead === 1 ? "commit" : "commits"} past the commit that content/multiplayer.ts describes`
    );
  return tour;
}
