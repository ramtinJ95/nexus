<script lang="ts">
  import KindIcon from "#lib/KindIcon.svelte";
  import { componentKinds, editions, tintStyle } from "#lib/kinds.ts";
  import { markdown } from "#lib/markdown.ts";
  import { componentPage, componentsPage, stepPage } from "#lib/pages.ts";
  import { spread } from "#lib/stage/lines.ts";
  import Stage from "#lib/stage/Stage.svelte";
  import type { ComponentCall } from "#lib/tour/build.ts";
  import type { Edition } from "#lib/tour/types.ts";

  let { data } = $props();

  const component = $derived(data.component);

  // From one component to the next the page's column stays, so it starts over at the top.
  let column = $state<HTMLElement>();
  $effect(() => {
    void component.id;
    if (column) column.scrollTop = 0;
  });
  const kind = $derived(componentKinds[component.kind]);
  // The map the page shows: the only one that has the component, or main.
  const edition = $derived<Edition>(component.only ?? "main");
  const map = $derived(data.maps[edition]);
  const calls = $derived(component.calls[edition]);
  // What the other map draws for it and this one does not.
  const other = $derived<Edition>(edition === "main" ? "multiplayer" : "main");
  const elsewhere = $derived.by(() => {
    if (component.only) return { to: [], from: [] };
    const missing = (theirs: ComponentCall[], ours: ComponentCall[]) =>
      theirs.filter((call) => !ours.some((own) => own.other === call.other));
    return {
      to: missing(component.calls[other].to, calls.to),
      from: missing(component.calls[other].from, calls.from)
    };
  });

  const neighbours = $derived([
    component.id,
    ...new Set([...calls.to, ...calls.from].map((call) => call.other))
  ]);
  const lines = $derived(
    spread([
      ...calls.to.map((call) => ({ from: component.id, to: call.other, label: call.label })),
      ...calls.from.map((call) => ({ from: call.other, to: component.id, label: call.label }))
    ]).map((line) => ({ ...line, back: false, state: "now" as const, order: 0 }))
  );
</script>

<svelte:head>
  <title>{component.name} · How Nexus works</title>
  <meta name="description" content="{component.name}: {component.caption}" />
</svelte:head>

{#snippet callList(title: string, list: ComponentCall[], away: boolean)}
  {#if list.length > 0}
    <section>
      <h2>{title}</h2>
      <ul class="calls">
        {#each list as call (call.other)}
          <li>
            <p class="pair">
              <span class="arrow" aria-hidden="true">{away ? "→" : "←"}</span>
              <a href={componentPage(call.other)}>{data.components[call.other]?.name}</a>
              <span class="what">{call.label}</span>
            </p>
            <p class="how muted">
              {call.transport} ·
              <a href={call.code.href}>
                <code>{call.code.symbol}</code> in {call.code.path}
              </a>
            </p>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
{/snippet}

<div class="panes">
  <main bind:this={column}>
    <header>
      <p class="where"><a href={componentsPage()}>Components</a></p>
      <div class="title">
        <span class="icon" style={tintStyle(kind.tint)}><KindIcon kind={component.kind} size={20} /></span>
        <h1>{component.name}</h1>
      </div>
      <p class="tags">
        <span class="pill" style={tintStyle(kind.tint)}>{kind.label}</span>
        {#if component.only}
          <span class="pill" style="color: var(--warn); background: var(--warn-wash);">
            Only on {editions[component.only].toLowerCase()}
          </span>
        {/if}
        <span class="muted">{component.caption}</span>
      </p>
    </header>

    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
    <div class="prose">{@html markdown(component.summary)}</div>

    {#if component.inMultiplayer}
      <aside>
        <strong>On the multiplayer branch.</strong>
        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
        <span class="prose">{@html markdown(component.inMultiplayer)}</span>
      </aside>
    {/if}

    {@render callList("It calls", calls.to, true)}
    {@render callList("It is called by", calls.from, false)}
    {@render callList(`Only on ${editions[other].toLowerCase()}, it calls`, elsewhere.to, true)}
    {@render callList(`Only on ${editions[other].toLowerCase()}, it is called by`, elsewhere.from, false)}

    <section>
      <h2>Where its code lives</h2>
      <ul class="paths">
        {#each component.paths as path (path.path)}
          <li><a href={path.href}>{path.path}</a></li>
        {/each}
      </ul>
    </section>

    {#if component.appearsIn.length > 0}
      <section>
        <h2>Steps about it</h2>
        <ul class="steps">
          {#each component.appearsIn as appearance (`${appearance.journey}/${appearance.step}`)}
            <li>
              <a href={stepPage(appearance.journey, appearance.step)}>
                <span class="muted">{appearance.journeyTitle} ·</span>
                {appearance.title}
              </a>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  </main>

  <div class="stage">
    <Stage
      {map}
      shown={neighbours}
      active={[component.id]}
      framed={neighbours}
      {lines}
      view={component.id}
      still
    />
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
    gap: 20px;
    padding: 26px clamp(18px, 4vw, 32px) 40px;
    background: var(--surface);
  }

  .stage {
    order: 1;
    height: 46svh;
    min-height: 280px;
    border-bottom: 1px solid var(--line);
  }

  @media (min-width: 1024px) {
    .panes {
      grid-template-columns: 32rem minmax(0, 1fr);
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

  .where {
    font-size: 13.5px;
  }

  .where a {
    color: var(--ink-2);
    text-decoration: none;
  }

  .where a:hover {
    color: var(--ink);
    text-decoration: underline;
  }

  .title {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .icon {
    display: grid;
    flex: none;
    width: 40px;
    height: 40px;
    place-items: center;
    border-radius: 12px;
  }

  h1 {
    font-size: 28px;
    letter-spacing: -0.02em;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    font-size: 13.5px;
  }

  .prose {
    font-size: 15.5px;
  }

  aside {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 13px 16px;
    border-radius: 12px;
    background: var(--good-wash);
  }

  aside strong {
    color: var(--good);
  }

  aside .prose {
    font-size: 15px;
  }

  section {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-top: 18px;
    border-top: 1px solid var(--line);
  }

  h2 {
    font-size: 12.5px;
    font-weight: 650;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--ink-2);
  }

  .calls {
    display: flex;
    flex-direction: column;
    gap: 11px;
  }

  .pair {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
  }

  .pair a {
    color: var(--ink);
    font-weight: 620;
    text-decoration: none;
  }

  .pair a:hover {
    text-decoration: underline;
  }

  .arrow {
    color: var(--accent);
    font-weight: 600;
  }

  .what {
    color: var(--ink-2);
    font-size: 14px;
  }

  .how {
    padding-left: 22px;
    font-size: 12.5px;
  }

  .how a {
    color: inherit;
    text-decoration: none;
    overflow-wrap: anywhere;
  }

  .how a:hover {
    color: var(--accent-ink);
    text-decoration: underline;
  }

  .how code {
    padding: 0;
    background: none;
    color: var(--accent-ink);
    font-weight: 600;
  }

  .paths {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .paths a {
    font-family: var(--mono);
    font-size: 13px;
    text-decoration: none;
    overflow-wrap: anywhere;
  }

  .paths a:hover {
    text-decoration: underline;
  }

  .steps {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .steps a {
    display: block;
    padding: 4px 9px;
    margin: 0 -9px;
    border-radius: 8px;
    color: var(--ink);
    font-size: 14px;
    text-decoration: none;
  }

  .steps a:hover {
    background: color-mix(in srgb, var(--ink) 6%, transparent);
  }
</style>
