import { gib } from "../../util/gib.ts";
import type { NodeCapacity } from "../../protocol/observations.ts";
import type { NodeHealth } from "../../protocol/client.ts";
import { diskText, lowDisk } from "../../disk-space.ts";
import { request } from "../client.ts";
import { type Command, str } from "../command.ts";
import { when, table } from "../format.ts";
import { nodeRoutes, type NodePylons } from "../../contract/reports.ts";

/** A probe from before pylons were counted reports no CPUs or committed disk, and always 0 GiB of memory committed. */
function capacityText(c: Partial<NodeCapacity>, overcommitted: boolean): string {
  const counted = c.committedDiskGiB !== undefined;
  const n = (v: number | undefined, known = true) => v === undefined || !known ? "unknown" : gib(v);
  return `${n(c.committedCpus)}/${n(c.cpus)} CPUs, ${n(c.committedMemoryGiB, counted)}/${n(c.memoryGiB)} GiB memory committed${overcommitted ? ", overcommitted" : ""}, ${n(c.committedDiskGiB)} GiB disk committed, ${n(c.diskFreeGiB)} GiB disk free${(c.disks ?? []).filter(lowDisk).map((d) => `, disk low at ${d.paths.join(", ")}`).join("")}`;
}

/** Such as `pylon-x booting since 17h ago (2026-11-13 20:04), its delete asked 16h ago (2026-11-14 02:31), holding 2 CPUs and 4 GiB`. */
const stuckText = (s: NodePylons["stuck"][number]) => [
  `${s.pylonId} ${s.doing} since ${when(Date.parse(s.since))}`,
  ...s.deleteAskedAt === null || s.doing === "deleting" ? [] : [`its delete asked ${when(Date.parse(s.deleteAskedAt))}`],
  ...s.memoryGiB > 0 ? [`holding ${s.cpus} CPUs and ${gib(s.memoryGiB)} GiB`] : [],
].join(", ");

/**
 * Such as `1 stuck (pylon-y deleting since 17h ago (02:31), holding 2 CPUs and 4 GiB), 5 up holding 20 CPUs and 40 GiB,
 * 1 paused needing 8 GiB to wake, 3 archived, 1 crashed needing 8 GiB to retry, 1 orphaned (pylon-x)`. Empty for a node
 * with no pylons, or never observed. A server older than stuck pylons sends none.
 */
function pylonsText(p: NodePylons | null): string {
  if (p === null) return "";
  const stuck = p.stuck ?? [];
  return [
    ...stuck.length === 0 ? [] : [`${stuck.length} stuck (${stuck.map(stuckText).join("; ")})`],
    ...p.up.pylons === 0 ? [] : [`${p.up.pylons} up holding ${p.up.cpus} CPUs and ${gib(p.up.memoryGiB)} GiB`],
    ...p.paused.pylons === 0 ? [] : [`${p.paused.pylons} paused needing ${gib(p.paused.memoryGiB)} GiB to wake`],
    ...p.archived.pylons === 0 ? [] : [`${p.archived.pylons} archived`],
    ...p.crashed.pylons === 0 ? [] : [`${p.crashed.pylons} crashed needing ${gib(p.crashed.memoryGiB)} GiB to retry`],
    ...p.orphaned.length === 0 ? [] : [`${p.orphaned.length} orphaned (${p.orphaned.join(", ")})`],
  ].join(", ");
}

/** Null readings are what the node's host does not expose, so they print as unknown, never as zero. */
function healthText(h: NodeHealth): string {
  const { load, memory, temperatures, pylons } = h;
  return [
    `node: ${h.node}, read ${when(Date.parse(h.readAt))}`,
    `load: ${load === null ? "unknown" : `${load.one.toFixed(2)} ${load.five.toFixed(2)} ${load.fifteen.toFixed(2)} (1, 5, 15 min)`} on ${h.cpus} CPUs`,
    `memory: ${memory === null ? "unknown" : `${gib(memory.availableGiB)} of ${gib(memory.totalGiB)} GiB available`}`,
    `swap: ${memory === null ? "unknown" : memory.swapTotalGiB === 0 ? "none" : `${gib(memory.swapTotalGiB - memory.swapFreeGiB)} of ${gib(memory.swapTotalGiB)} GiB used`}`,
    ...h.disks?.map((d) => `disk: ${diskText(d)}`) ?? [`disk: ${gib(h.disk.freeGiB)} of ${gib(h.disk.totalGiB)} GiB free at ${h.disk.path}`],
    `temperatures: ${temperatures === null ? "unknown" : temperatures.map((t) => `${t.sensor} ${t.celsius.toFixed(1)} °C`).join(", ")}`,
    ...pylons === null ? ["pylons: unknown"] : pylons.length === 0 ? ["pylons: none running"]
      : pylons.map((p) => `pylon: ${p.pylonId}, ${p.processes} ${p.processes === 1 ? "process" : "processes"}, ${gib(p.cpuPercent)}% CPU, ${gib(p.residentGiB)} GiB resident`),
  ].join("\n");
}

const node: Command = {
  help: ["  nexus node [show] <name>                     a node's load, memory, disk, temperatures and pylon processes, read now; deployers only"],
  args: [1, 1],
  async run(api, [name]) {
    const [health, nodes] = await Promise.all([request(api, nodeRoutes.health, { node: name! }), request(api, nodeRoutes.list, {})]);
    const stuck = nodes.find((n) => n.name === name)?.pylons?.stuck ?? [];
    return { json: health, text: [healthText(health), ...stuck.map((s) => `stuck: ${stuckText(s)}`)].join("\n") };
  },
};

export const nodesCommands: Readonly<Record<string, Command>> = {
  node,
  // A node may be named show, and `nexus node show` has always read its health.
  "node show": { ...node, args: [0, 1], run: (api, [name = "show"], ...rest) => node.run(api, [name], ...rest) },
  nodes: {
    help: ["  nexus nodes [--project <id>]                reservations; with a project, its default pylon's auto-placement check (deployers only)"],
    args: [0, 0],
    options: { project: { type: "string" } },
    async run(api, _args, values) {
      const project = str(values, "project");
      const [nodes, placement] = await Promise.all([request(api, nodeRoutes.list, {}), project === undefined ? null : request(api, nodeRoutes.placement, { project })]);
      return {
        json: placement === null ? nodes : { nodes, placement },
        text: nodes.length === 0 ? "No nodes." : table(["Node", "State", "Observed", "Capacity"], nodes.map((n) => [
          n.name, n.state, n.observedAt === null ? "never" : when(Date.parse(n.observedAt)),
          n.capacity === null ? "" : capacityText(n.capacity, n.overcommitted),
        ])).split("\n").flatMap((line, i) => {
          const held = i === 0 ? "" : pylonsText(nodes[i - 1]!.pylons);
          const admission = i === 0 ? undefined : placement?.nodes.find((a) => a.node === nodes[i - 1]!.name);
          const memory = admission?.memory;
          return [line, ...held === "" ? [] : [`  pylons: ${held}`], ...admission === undefined ? [] : [
            `  auto placement: ${admission.admitted ? "can take" : "cannot take"} ${project}'s ${placement!.resources.memoryGiB} GiB pylon${admission.reason === null ? "" : `: ${admission.reason}`}`,
            ...memory == null ? [] : [memory.availableGiB === null
              ? "  memory: no fresh host sample; placement uses reservations only"
              : `  memory: ${gib(memory.availableGiB)} GiB host free, ${gib(memory.untouchedGiB!)} GiB reserved but untouched, ${gib(memory.pendingGiB)} GiB pending, ${gib(memory.reclaimableGiB)} GiB reclaimable holds, ${memory.headroomGiB} GiB spare; sampled ${when(memory.sampledAt!)}`],
          ]];
        }).concat(placement === null ? ["Reservations are not free capacity. Use --project <id> to check placement."] : [
          `Auto-placement snapshot; not a reservation. Project default: ${placement.defaultNode}.`,
          ...placement.nearest === null ? [] : [`Nearest node: ${placement.nearest.node} needs ${Math.max(0.1, gib(placement.nearest.missingGiB))} GiB more memory.`],
        ]).join("\n"),
      };
    },
  },
};
