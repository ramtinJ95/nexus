/** What `nexus doctor` and the health alerts say: one verdict per check, grouped by node and the control plane. */
import { statuses, type Check, type DoctorReport, type HealthChange, type HealthView, type Status } from "../contract/reports.ts";

export const worst = (checks: readonly Pick<Check, "status">[]): Status =>
  statuses[Math.max(0, ...checks.map((c) => statuses.indexOf(c.status)))]!;

/** Which check a verdict is, across passes. */
export const checkKey = (c: Pick<Check, "node" | "name">): string => JSON.stringify([c.node, c.name]);

/** The health from the latest pass, or null before the first, and each check's latest change. */
export function healthView(latest: DoctorReport | null, states: readonly HealthChange[]): HealthView {
  const problems = states.filter((c) => c.status !== "ok");
  return { at: latest?.at ?? null, checks: latest?.checks ?? [], problems, unseen: problems.filter((c) => c.seenAt === null).length };
}
