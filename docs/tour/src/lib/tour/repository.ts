import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

import { components, edges, groups } from "../../../content/components.ts";
import { multiplayer } from "../../../content/multiplayer.ts";
import { journeys, sections } from "../../../content/tour.ts";
import { REPOSITORY } from "./address.ts";
import { buildTour } from "./build.ts";

// The tour of a checkout: what content/ says, checked against the checkout's files.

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

export type TourOptions = {
  // What links to Nexus's code name: a commit, or a branch. Without it, the commit the checkout
  // is at.
  ref?: string;
};

export function tourOfRepository(root: string, options: TourOptions = {}) {
  if (!existsSync(resolve(root, "docs/tour/content/tour.ts")))
    throw new Error(`${root} is not the repository: it has no docs/tour/content/tour.ts`);
  return buildTour({
    groups,
    components,
    edges,
    sections,
    journeys,
    multiplayer,
    repository: REPOSITORY,
    source: {
      ref: options.ref ?? git(root, ["rev-parse", "HEAD"])?.trim() ?? "main",
      read: (path) => readFileOfRepository(root, path)
    }
  });
}
