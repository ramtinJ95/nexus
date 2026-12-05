/**
 * What `nexus setup sync` reads of a person's home, from the harness definitions. It is not in src/contract/setup.ts,
 * since a browser bundles src/contract, which loads no definitions.
 */
import { harnessIds, harnesses, type SetupFile } from "./protocol/harnesses.ts";

/**
 * The only list of what `nexus setup sync` reads, as paths under the engineer's home: each harness definition's
 * `setup.files`, in the order of the harnesses. A file is read only when it is on this list, or is a `.md` file under a
 * listed folder. Nothing else in a harness's config folder is opened, which keeps every credentials file there unread.
 */
export const setupFiles: readonly SetupFile[] = harnessIds.flatMap((id): readonly SetupFile[] => harnesses[id].setup.files);

/** Whether `path` is one `nexus setup sync` may upload: a listed file, or a .md file under a listed folder, with no `.` or `..` part. */
export function isSetupPath(path: string): boolean {
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || !/^[A-Za-z0-9._ -]+$/.test(part))) return false;
  return setupFiles.some((file) => "folder" in file ? path.startsWith(`${file.path}/`) && path.endsWith(".md") : path === file.path);
}
