<script lang="ts">
  import KindIcon from "#lib/KindIcon.svelte";
  import { componentKinds, editions, tintStyle } from "#lib/kinds.ts";
  import { inline, markdown } from "#lib/markdown.ts";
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
  // The other map's calls that this one does not draw go in the same lists, marked.
  const other = $derived<Edition>(edition === "main" ? "multiplayer" : "main");
  type Row = ComponentCall & { elsewhere: boolean };
  const rows = $derived.by(() => {
    const all = (ours: ComponentCall[], theirs: ComponentCall[]): Row[] => [
      ...ours.map((call) => ({ ...call, elsewhere: false })),
      ...(component.only ? [] : theirs)
        .filter((call) => !ours.some((own) => own.other === call.other))
        .map((call) => ({ ...call, elsewhere: true }))
    ];
    return {
      to: all(calls.to, component.calls[other].to),
      from: all(calls.from, component.calls[other].from)
    };
  });
  // The steps about it, under the journey they are in.
  const journeys = $derived.by(() => {
    const grouped = new Map<string, { title: string; steps: typeof component.appearsIn }>();
    for (const appearance of component.appearsIn) {
      if (!grouped.has(appearance.journey))
        grouped.set(appearance.journey, { title: appearance.journeyTitle, steps: [] });
      grouped.get(appearance.journey)!.steps.push(appearance);
    }
    return [...grouped.entries()].map(([id, journey]) => ({ id, ...journey }));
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

{#snippet callList(title: string, list: Row[], away: boolean)}
  {#if list.length > 0}
    <section>
      <h2>{title}</h2>
      <ul class="calls">
        {#each list as call (`${call.other} ${call.elsewhere}`)}
          <li>
            <p class="pair">
              <span class="arrow" aria-hidden="true">{away ? "→" : "←"}</span>
              <a class="name" href={componentPage(call.other)}>{data.components[call.other]?.name}</a>
              {#if call.elsewhere}
                <span class="pill only">{editions[other]} only</span>
              {/if}
              <a class="symbol" href={call.code.href} title="{call.code.path}{call.code.line ? `:${call.code.line}` : ''}">
                <code>{call.code.symbol ?? call.code.path}</code>
              </a>
            </p>
            <p class="what">{call.label} <span class="via">· {call.transport}</span></p>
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
      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
      <div class="prose lead">{@html markdown(component.summary)}</div>
    </header>

    {#if component.inMultiplayer}
      <aside>
        <strong>On the multiplayer branch</strong>
        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
        <p>{@html inline(component.inMultiplayer)}</p>
      </aside>
    {/if}

    {@render callList("It calls", rows.to, true)}
    {@render callList("It is called by", rows.from, false)}

    {#if journeys.length > 0}
      <section>
        <h2>Steps about it</h2>
        <div class="journeys">
          {#each journeys as journey (journey.id)}
            <div>
              <h3>{journey.title}</h3>
              <ol class="steps">
                {#each journey.steps as appearance (appearance.step)}
                  <li>
                    <a href={stepPage(appearance.journey, appearance.step)}>
                      <span class="number">{appearance.number}</span>
                      {appearance.title}
                    </a>
                  </li>
                {/each}
              </ol>
            </div>
          {/each}
        </div>
      </section>
    {/if}

    <section class="code">
      <h2>Where its code lives</h2>
      <ul class="paths">
        {#each component.paths as path (path.path)}
          <li><a href={path.href}>{path.path}</a></li>
        {/each}
      </ul>
    </section>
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
    gap: 22px;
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
    font-size: 13px;
  }

  .where a {
    color: var(--accent-ink);
    font-weight: 600;
    text-decoration: none;
  }

  .where a:hover {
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
    font-size: 27px;
    letter-spacing: -0.02em;
  }

  .tags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    font-size: 13px;
  }

  .lead {
    margin-top: 6px;
    font-size: 16.5px;
    line-height: 1.5;
    text-wrap: pretty;
  }

  aside {
    padding: 11px 15px 12px;
    border-left: 3px solid var(--good);
    border-radius: 4px 10px 10px 4px;
    background: var(--good-wash);
    font-size: 14.5px;
  }

  aside strong {
    display: block;
    margin-bottom: 2px;
    color: var(--good);
    font-size: 11.5px;
    font-weight: 700;
    letter-spacing: 0.07em;
    text-transform: uppercase;
  }

  section {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  h2 {
    font-size: 11.5px;
    font-weight: 650;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--ink-3);
  }

  /* One row for each call: who, and the name in the code that makes it. Then what it is for. */
  .calls {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--raised);
  }

  .calls li {
    padding: 9px 13px 10px;
  }

  .calls li + li {
    border-top: 1px solid var(--line);
  }

  .pair {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .arrow {
    flex: none;
    color: var(--accent);
    font-weight: 600;
  }

  .name {
    color: var(--ink);
    font-size: 14.5px;
    font-weight: 650;
    text-decoration: none;
  }

  .name:hover {
    text-decoration: underline;
  }

  .only {
    padding: 0 7px;
    background: var(--good-wash);
    color: var(--good);
    font-size: 11px;
  }

  .symbol {
    min-width: 0;
    margin-left: auto;
    overflow: hidden;
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .symbol code {
    padding: 0;
    background: none;
    color: var(--accent-ink);
    font-size: 12.5px;
  }

  .symbol:hover {
    text-decoration: underline;
  }

  .what {
    padding-left: 22px;
    color: var(--ink-2);
    font-size: 14px;
  }

  .via {
    color: var(--ink-3);
    font-size: 12.5px;
  }

  .journeys {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  h3 {
    margin-bottom: 4px;
    font-size: 14px;
    font-weight: 650;
    letter-spacing: 0;
  }

  .steps {
    display: flex;
    flex-direction: column;
  }

  .steps a {
    display: flex;
    align-items: baseline;
    gap: 9px;
    padding: 3px 9px;
    margin: 0 -9px;
    border-radius: 8px;
    color: var(--ink-2);
    font-size: 14px;
    text-decoration: none;
  }

  .steps a:hover {
    background: color-mix(in srgb, var(--ink) 6%, transparent);
    color: var(--ink);
  }

  .number {
    flex: none;
    width: 1.3em;
    color: var(--ink-3);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    text-align: right;
  }

  .code {
    padding-top: 18px;
    border-top: 1px solid var(--line);
  }

  .paths {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .paths a {
    font-family: var(--mono);
    font-size: 12.5px;
    text-decoration: none;
    overflow-wrap: anywhere;
  }

  .paths a:hover {
    text-decoration: underline;
  }
</style>
