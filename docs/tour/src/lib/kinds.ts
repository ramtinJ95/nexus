import type { ComponentKind, Edition } from "./tour/types.ts";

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

export const editions: Record<Edition, string> = { main: "Solo", multiplayer: "Multiplayer" };

export function tintStyle(tint: string) {
  return `color: var(--${tint}); background: var(--${tint}-wash);`;
}

export function tintVars(tint: string) {
  return `--tint: var(--${tint}); --wash: var(--${tint}-wash);`;
}
