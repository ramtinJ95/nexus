/**
 * Shared person-directory paths, login-name pattern, and role enum used by both the control plane and the
 * pre-npm-ci deploy scripts. Imports only Node builtins.
 */
import { dirname, join } from "node:path";
import type { PersonRole } from "../contract/own.ts";

export type { PersonRole };
export const personRoles = ["admin", "engineer"] as const satisfies readonly PersonRole[];
export const personLoginPattern = /^[^@\s]+@[^@\s]+$/;

export const personFolders = { people: "people", setups: "setups" } as const;
/** Each person's own credentials, beside the harness's: a directory with one file for each person, which the control plane writes. */
export const personStore = (harnessCredentials: string) => join(dirname(harnessCredentials), personFolders.people);
/** Each person's own config files, which `nexus setup sync` uploads, beside their credentials. */
export const personSetups = (harnessCredentials: string) => join(dirname(harnessCredentials), personFolders.setups);
export const personFileName = (person: string) => `${encodeURIComponent(person)}.json`;
