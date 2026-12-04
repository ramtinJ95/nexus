<script lang="ts">
  import KindIcon from "#lib/KindIcon.svelte";
  import { componentKinds, editions } from "#lib/kinds.ts";
  import { componentPage } from "#lib/pages.ts";
  import { spread } from "#lib/stage/lines.ts";
  import Stage from "#lib/stage/Stage.svelte";
  import type { Edition } from "#lib/tour/types.ts";

  let { data } = $props();

  let edition = $state<Edition>("main");

  const map = $derived(data.maps[edition]);
  const everything = $derived(map.nodes.map((node) => node.id));
  const lines = $derived(
    spread(
      map.edges.map((edge) => ({
        from: edge.from,
        to: edge.to,
        label: edge.label,
        back: false,
        state: "before" as const,
        order: 0
      }))
    )
  );
  // The components of the map in its groups, and those outside Nexus last.
  const listed = $derived(
    [...map.groups, { id: null, label: "Outside Nexus" }]
      .map((group) => ({
        label: group.label,
        nodes: map.nodes.filter((node) => node.group === group.id)
      }))
      .filter((group) => group.nodes.length > 0)
  );
</script>

<svelte:head>
  <title>Components · How Nexus works</title>
  <meta name="description" content="Every part of Nexus on one map, and who calls whom." />
</svelte:head>

<div class="panes">
  <main>
    <header>
      <h1>Components</h1>
      <p class="muted">
        Every part of Nexus on one map. Point at a card to see what it calls and what calls it, and
        open it for where its code lives.
      </p>
      <div class="switch" role="group" aria-label="Which version of Nexus">
        {#each ["main", "multiplayer"] as const as each (each)}
          <button type="button" aria-pressed={edition === each} onclick={() => (edition = each)}>
            {editions[each]}
          </button>
        {/each}
      </div>
    </header>

    {#each listed as group (group.label)}
      <section>
        <h2>{group.label}</h2>
        <ul>
          {#each group.nodes as node (node.id)}
            <li>
              <a
                href={componentPage(node.id)}
                style="--tint: var(--{componentKinds[node.kind].tint}); --wash: var(--{componentKinds[
                  node.kind
                ].tint}-wash);"
              >
                <span class="icon"><KindIcon kind={node.kind} /></span>
                <span class="words">
                  <span class="name">
                    {node.name}
                    {#if node.standing !== "same"}
                      <span class="standing {node.standing}">
                        {node.standing === "added" ? "new" : "changed"}
                      </span>
                    {/if}
                  </span>
                  <span class="caption">{node.caption}</span>
                </span>
              </a>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
  </main>

  <div class="stage">
    <Stage {map} shown={everything} active={[]} framed={everything} {lines} view={edition} still />
  </div>
</div>

<style>
  .panes {
    display: grid;
    flex: 1;
    min-height: 0;
  }

  main {
    display: flex;
    order: 2;
    min-height: 0;
    flex-direction: column;
    gap: 22px;
    padding: 26px clamp(18px, 4vw, 30px) 40px;
    background: var(--surface);
  }

  .stage {
    order: 1;
    height: 56svh;
    min-height: 320px;
    border-bottom: 1px solid var(--line);
  }

  @media (min-width: 1024px) {
    .panes {
      grid-template-columns: 24rem minmax(0, 1fr);
    }

    main {
      order: 1;
      border-right: 1px solid var(--line);
      overflow-y: auto;
    }

    .stage {
      order: 2;
      height: auto;
      border-bottom: 0;
    }
  }

  header {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  h1 {
    font-size: 27px;
    letter-spacing: -0.02em;
  }

  .switch {
    display: inline-flex;
    align-self: flex-start;
    padding: 3px;
    border: 1px solid var(--line);
    border-radius: 11px;
    background: var(--raised);
  }

  .switch button {
    padding: 4px 14px;
    border: 0;
    border-radius: 8px;
    background: none;
    color: var(--ink-2);
    font-size: 13.5px;
    font-weight: 600;
    cursor: pointer;
  }

  .switch button[aria-pressed="true"] {
    background: var(--surface);
    box-shadow: var(--shadow);
    color: var(--ink);
  }

  section {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  h2 {
    font-size: 12px;
    font-weight: 650;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--ink-2);
  }

  li a {
    display: flex;
    align-items: center;
    gap: 11px;
    padding: 7px 9px;
    margin: 0 -9px;
    border-radius: 10px;
    color: var(--ink);
    text-decoration: none;
  }

  li a:hover {
    background: color-mix(in srgb, var(--ink) 6%, transparent);
  }

  .icon {
    display: grid;
    flex: none;
    width: 30px;
    height: 30px;
    place-items: center;
    border-radius: 9px;
    background: var(--wash);
    color: var(--tint);
  }

  .words {
    display: flex;
    min-width: 0;
    flex-direction: column;
    line-height: 1.3;
  }

  .name {
    font-weight: 620;
  }

  .caption {
    color: var(--ink-2);
    font-size: 12.5px;
  }

  .standing {
    margin-left: 6px;
    padding: 0 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    vertical-align: 1px;
  }

  .standing.added {
    background: var(--good-wash);
    color: var(--good);
  }

  .standing.changed {
    background: var(--warn-wash);
    color: var(--warn);
  }
</style>
