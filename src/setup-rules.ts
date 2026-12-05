/**
 * Leave-out rules and Claude plugin cache markers shared by the image's agent-setup capture, `nexus setup sync`, and
 * the control plane's bundle checks. Zero dependencies.
 */

export const leaveOutKinds = {
  "claude-plugin": "claude plugin",
  "pi-package": "pi package",
  skill: "skill",
  "pi-extension": "pi extension",
  "shepherdr-profile": "shepherdr profile",
} as const;
export type LeaveOutKind = keyof typeof leaveOutKinds;

export interface LeaveOut { kind: LeaveOutKind; name: string; why: string }

/** Nexus's own clients, which recurse inside a pylon and stay out of every capture. */
export const leaveOuts: readonly LeaveOut[] = [
  { kind: "claude-plugin", name: "nexus@claude-mods", why: "recursive inside a pylon" },
  { kind: "pi-package", name: "npm:@ramtinj95/pi-nexus", why: "recursive inside a pylon" },
];

/** Claude Code's own markers in a plugin's cache directory, never in a marketplace. */
export const pluginMarkers: ReadonlySet<string> = new Set([".in_use", ".orphaned_at"]);
