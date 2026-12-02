<script lang="ts">
  import type { ComponentKind } from "./tour/types.ts";

  let { kind, size = 16 }: { kind: ComponentKind; size?: number } = $props();

  // One small drawing for each kind of component, on a 16 by 16 grid.
  const drawings: Record<ComponentKind, string> = {
    client: "M2 3h12v8H2z M6 14h4 M8 11v3",
    service: "M2.5 3h11v4h-11z M2.5 9h11v4h-11z M5 5h.01 M5 11h.01",
    loop: "M13 8a5 5 0 0 1-9 3 M3 8a5 5 0 0 1 9-3 M12 2v3H9 M4 14v-3h3",
    store:
      "M3 4.5c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2z M3 4.5v7c0 1.1 2.2 2 5 2s5-.9 5-2v-7 M3 8c0 1.1 2.2 2 5 2s5-.9 5-2",
    agent: "M8 2l1.4 4.1 4.1 1.4-4.1 1.4L8 13l-1.4-4.1-4.1-1.4 4.1-1.4z",
    vm: "M8 2l5.5 3v6L8 14l-5.5-3V5z M8 8l5.5-3 M8 8L2.5 5 M8 8v6",
    external: "M4.5 12.5a3 3 0 0 1-.4-5.97 4 4 0 0 1 7.8.97 2.5 2.5 0 0 1-.4 5z"
  };
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 16 16"
  fill="none"
  stroke="currentColor"
  stroke-width="1.4"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d={drawings[kind]} />
</svg>
