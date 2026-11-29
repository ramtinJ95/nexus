import { ownRoutes } from "../../contract/own.ts";
import { maxSetupBytes, setupFiles, setupRoutes, type SetupStored } from "../../contract/setup.ts";
import { scrubSetup } from "../../setup-scrub.ts";
import { readSetup } from "../setup-capture.ts";
import { UsageError } from "../transport.ts";
import { request, table, type Command } from "../kit.ts";

const listHelp = setupFiles.map((file) => `      ~/${file.path}${"folder" in file ? "/**/*.md" : ""}: ${file.what}`);

function storedText(stored: SetupStored): string {
  if (stored.files.length === 0) return `${stored.person} has no setup stored. Run nexus setup sync on their own machine`;
  const files = table(["Path", "Bytes", "Changed"], stored.files.map((f) => [`~/${f.path}`, String(f.bytes), new Date(f.changedAt).toISOString()]));
  const leftOut = stored.leftOut.length === 0 ? [] : ["Left out:", ...stored.leftOut.map((l) => `  ~/${l.path} ${l.key}: ${l.why}`)];
  return [`The setup of ${stored.person}, which each of their pylons gets from its start:`, files.trimEnd(), ...leftOut].join("\n");
}

export const setupCommands: Readonly<Record<string, Command>> = {
  "setup sync": {
    help: [
      "  nexus setup sync",
      "    upload your own config files, which each pylon of yours gets from its start, in place of what you stored before.",
      "    It reads these files of your home and nothing else, so it never reads a credentials file:",
      ...listHelp,
      "    A secret value in them is replaced by ${NAME}, NAME being one of your own secrets (nexus secret set); any other refuses the upload",
    ],
    args: [0, 0],
    async run(api, _, __, ___, { io }) {
      const home = io.env.HOME;
      if (home === undefined || home === "") throw new UsageError("nexus setup sync reads your home folder, and HOME is not set");
      // Asked first, so a solo install refuses before any file is read.
      await request(api, setupRoutes.show, {});
      const own = await request(api, ownRoutes.list, {});
      const read = await readSetup(home);
      const scrubbed = read.kind === "read" ? scrubSetup(read.files, new Set(own.secrets.map((s) => s.name))) : read;
      if (scrubbed.kind === "refused") {
        return { json: { problems: scrubbed.problems }, text: `Nothing was uploaded:\n${scrubbed.problems.map((p) => `  ${p}\n`).join("")}`.trimEnd(), exit: "invalid" };
      }
      const body = { files: scrubbed.files, leftOut: scrubbed.leftOut };
      const size = Buffer.byteLength(JSON.stringify(body), "utf8");
      if (size > maxSetupBytes) {
        const largest = [...scrubbed.files].sort((a, b) => b.content.length - a.content.length).slice(0, 3).map((f) => `~/${f.path}`);
        return { json: { problems: [`the sync is ${size} bytes`] }, text: `Nothing was uploaded: the sync is ${size} bytes, over the ${maxSetupBytes} one sync carries. The largest files are ${largest.join(", ")}`, exit: "invalid" };
      }
      const stored = await request(api, setupRoutes.sync, { body });
      const replaced = scrubbed.replaced.length === 0 ? [] : ["Replaced by the name of your secret:", ...scrubbed.replaced.map((r) => `  ~/${r.path} ${r.key}: \${${r.secret}}`)];
      return { json: { ...stored, replaced: scrubbed.replaced }, text: ["Synced. A running pylon keeps the setup it started with.", storedText(stored), ...replaced].join("\n") };
    },
  },
  "setup show": {
    help: ["  nexus setup show [<person>]", "    the files of your setup that are stored, by path, size and time, never their content; an admin may name any person"],
    args: [0, 1],
    async run(api, [person]) {
      const stored = person === undefined ? await request(api, setupRoutes.show, {}) : await request(api, setupRoutes.person, { person });
      return { json: stored, text: storedText(stored) };
    },
  },
};
