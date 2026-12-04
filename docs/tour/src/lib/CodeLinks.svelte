<script lang="ts">
  import type { ResolvedCode } from "./tour/build.ts";

  let { references }: { references: ResolvedCode[] } = $props();
</script>

<ul>
  {#each references as reference (`${reference.path} ${reference.symbol}`)}
    <li>
      <a href={reference.href}>
        {#if reference.symbol}<code class="symbol">{reference.symbol}</code>{/if}
        <span class="path">{reference.path}{#if reference.line}:{reference.line}{/if}</span>
      </a>
    </li>
  {/each}
</ul>

<style>
  ul {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  a {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 8px;
    padding: 5px 9px;
    margin: 0 -9px;
    border-radius: 8px;
    color: var(--ink);
    text-decoration: none;
  }

  a:hover {
    background: color-mix(in srgb, var(--ink) 6%, transparent);
  }

  .symbol {
    padding: 0;
    background: none;
    color: var(--accent-ink);
    font-size: 13.5px;
    font-weight: 600;
  }

  .path {
    color: var(--ink-2);
    font-family: var(--mono);
    font-size: 12.5px;
    overflow-wrap: anywhere;
  }
</style>
