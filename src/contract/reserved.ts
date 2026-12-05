/** The cases the merge policy reserves for the person, which a question or a hold names, and what each is called. It imports nothing. */

export const reservedCases = ["secrets", "egress", "auth", "tailnet", "destructive-migration", "image-rebuild", "cli-breaking", "irreversible"] as const;
export type ReservedCase = typeof reservedCases[number];

/** The cases only the repository releases come from, Nexus's own, can touch: its tailnets, its pylon image and its CLI. */
const releaseOnly: readonly ReservedCase[] = ["tailnet", "image-rebuild", "cli-breaking"];
/** The cases a reviewer classifies a pull request under: every one in the repository releases come from, and the rest in any other. */
export const reservedFor = (ofReleaseRepo: boolean): readonly ReservedCase[] => ofReleaseRepo ? reservedCases : reservedCases.filter((c) => !releaseOnly.includes(c));

export const reservedNames: Readonly<Record<ReservedCase, string>> = {
  secrets: "changes to secrets", egress: "changes to the egress allowlist", auth: "changes to login or auth", tailnet: "changes to the tailnets",
  "destructive-migration": "database migrations that delete or rewrite existing data", "image-rebuild": "pylon image rebuilds",
  "cli-breaking": "breaking changes to the CLI's contract", irreversible: "anything irreversible",
};
