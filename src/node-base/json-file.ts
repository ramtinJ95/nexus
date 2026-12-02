/**
 * JSON files that a process keeps between runs. A leaf module, so the deploy worker loads no more than Node to use it.
 */
import { readFile } from "node:fs/promises";
import { writeAtomicFile } from "./private-file.ts";

/** The parsed file, or `missing` when there is no file. */
export async function readJson(path: string, missing?: unknown): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return missing;
    throw err;
  }
  return JSON.parse(text);
}

export async function saveJson(path: string, value: unknown, options?: { mode?: number; mkdir?: boolean }): Promise<void> {
  await writeAtomicFile(path, `${JSON.stringify(value, null, 2)}\n`, options);
}
