import { request } from "../client.ts";
import { str, type Command } from "../command.ts";
import { table } from "../format.ts";
import { configRoutes, type ConfigHarness, type ConfigSeat, type ConfigView } from "../../contract/config.ts";

const seatSource = (s: ConfigSeat) => s.rule === null ? s.source : `${s.source}, ${s.rule} of the builder`;
/**
 * Where a handoff finds a harness's conversation: its store under the home, the variable that moves the store, and its
 * files. Empty when none can move, as for every harness of a control plane from before the field, which omits it.
 */
const conversationText = ({ conversation: c }: ConfigHarness) =>
  c === null || c === undefined ? "" : `~/${c.store.path}${c.store.env === undefined ? "" : ` ($${c.store.env})`}: ${c.files.map((f) => f.path).join(", ")}`;

function configText(view: ConfigView): string {
  return [
    view.project === null ? "Roles" : `Roles, with project ${view.project}`,
    table(["  Role", "Agent", "Model", "Effort", "Source"], view.roles.map((s) =>
      [`  ${s.role}`, s.agent ?? "none", s.model ?? "", s.effort ?? (s.agent === null ? "" : s.role === "builder" ? "synced or high" : "high"), seatSource(s)])),
    "Pins",
    table(["  Pin", "Value", "Source"], view.pins.map((p) => [`  ${p.name}`, p.value, p.source])),
    "Harnesses",
    table(["  Harness", "Label", "Source", "Conversation"], view.harnesses.map((h) => [`  ${h.id}`, h.label, h.source, conversationText(h)])),
    ...view.reviewRounds === undefined ? [] : [`Review rounds before one that starts on its own needs your word: ${view.reviewRounds.value}, from the ${view.reviewRounds.source}`],
  ].join("\n");
}

export const configCommands: Readonly<Record<string, Command>> = {
  "config show": {
    help: ["  nexus config show [--project P]              the resolved roles, image pins and harnesses, and where each came from: the default, control.json or the project, and where a handoff finds each harness's conversation"],
    args: [0, 0],
    options: { project: { type: "string" } },
    async run(api, _args, values) {
      const project = str(values, "project");
      const view = await request(api, configRoutes.show, { query: { project } });
      return { json: view, text: configText(view) };
    },
  },
};
