import type { ComponentKind, Edition, StepKind } from "./tour/types.ts";

// What a kind of component is called, and the name of its colours in app.css.
export const componentKinds: Record<ComponentKind, { label: string; tint: string }> = {
  client: { label: "Client", tint: "client" },
  service: { label: "Service", tint: "service" },
  loop: { label: "Loop", tint: "loop" },
  store: { label: "Data store", tint: "store" },
  agent: { label: "Agent", tint: "agent" },
  vm: { label: "Machine", tint: "vm" },
  external: { label: "Outside Nexus", tint: "external" }
};

export const stepKinds: Record<StepKind, { label: string; tint: string }> = {
  question: { label: "Question", tint: "client" },
  call: { label: "Call", tint: "service" },
  background: { label: "Background", tint: "loop" },
  storage: { label: "Storage", tint: "store" },
  insight: { label: "Insight", tint: "vm" },
  recap: { label: "Recap", tint: "external" }
};

export const editions: Record<Edition, string> = { main: "Main", multiplayer: "Multiplayer" };

export function tintStyle(tint: string) {
  return `color: var(--${tint}); background: var(--${tint}-wash);`;
}
