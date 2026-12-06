import { request, str, table, type Command } from "../kit.ts";
import { configRoutes, type ConfigSeat, type ConfigView } from "../../contract/config.ts";

const seatSource = (s: ConfigSeat) => s.rule === null ? s.source : `${s.source}, ${s.rule} of the builder`;

export function configText(view: ConfigView): string {
  return [
    view.project === null ? "Roles" : `Roles, with project ${view.project}`,
    table(["  Role", "Agent", "Model", "Effort", "Source"], view.roles.map((s) =>
      [`  ${s.role}`, s.agent ?? "none", s.model ?? "", s.effort ?? (s.agent === null ? "" : s.role === "builder" ? "synced or high" : "high"), seatSource(s)])),
    "Pins",
    table(["  Pin", "Value", "Source"], view.pins.map((p) => [`  ${p.name}`, p.value, p.source])),
    "Harnesses",
    table(["  Harness", "Label", "Source"], view.harnesses.map((h) => [`  ${h.id}`, h.label, h.source])),
  ].join("\n");
}

export const configCommands: Readonly<Record<string, Command>> = {
  "config show": {
    help: ["  nexus config show [--project P]              the resolved roles, image pins and harnesses, and where each came from: the default, control.json or the project"],
    args: [0, 0],
    options: { project: { type: "string" } },
    async run(api, _args, values) {
      const project = str(values, "project");
      const view = await request(api, configRoutes.show, { query: { project } });
      return { json: view, text: configText(view) };
    },
  },
};
