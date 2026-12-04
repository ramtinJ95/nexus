<script lang="ts">
  import JourneyCards from "#lib/JourneyCards.svelte";
  import KindIcon from "#lib/KindIcon.svelte";
  import { componentKinds, tintStyle } from "#lib/kinds.ts";
  import { inline } from "#lib/markdown.ts";
  import { componentPage } from "#lib/pages.ts";
  import { spread } from "#lib/stage/lines.ts";
  import Stage from "#lib/stage/Stage.svelte";

  let { data } = $props();

  const multiplayer = $derived(data.multiplayer);
  const map = $derived(data.maps.multiplayer);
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
  // The parts the branch adds stand out on its map.
  const added = $derived(data.added.map((component) => component.id));
  const sections = $derived(data.sections.filter((section) => section.edition === "multiplayer"));
</script>

<svelte:head>
  <title>Multiplayer · How Nexus works</title>
  <meta
    name="description"
    content="How the multiplayer branch of Nexus, a shared install for a team, differs from main."
  />
</svelte:head>

{#snippet part(component: (typeof data.added)[number], text: string)}
  <li>
    <a class="part" href={componentPage(component.id)}>
      <span class="icon" style={tintStyle(componentKinds[component.kind].tint)}>
        <KindIcon kind={component.kind} />
      </span>
      <span>
        <strong>{component.name}</strong>
        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
        <span class="muted">{@html inline(text)}</span>
      </span>
    </a>
  </li>
{/snippet}

<main>
  <section class="intro">
    <div class="words">
      <p><span class="pill" style="color: var(--good); background: var(--good-wash);">Branch</span></p>
      <h1>Multiplayer: one install, a whole team</h1>
      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
      <p class="lead">{@html inline(multiplayer.summary)}</p>
    </div>
    <aside>
      <h2>Where it stands</h2>
      <ul class="status">
        {#each multiplayer.status as statement (statement)}
          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
          <li>{@html inline(statement)}</li>
        {/each}
      </ul>
      <p class="muted pinned">
        This page describes the branch at commit
        <a href={multiplayer.href}><code>{multiplayer.commit.slice(0, 8)}</code></a>
        of {multiplayer.commitDate}.
        {#if multiplayer.checked}
          Its code references were checked against that commit.
        {/if}
      </p>
    </aside>
  </section>

  <section>
    <h2>Three questions main never has to ask</h2>
    <ol class="questions">
      {#each multiplayer.questions as { question, answer }, index (question)}
        <li>
          <span class="turn" aria-hidden="true">{index + 1}</span>
          <h3>{question}</h3>
          <!-- eslint-disable-next-line svelte/no-at-html-tags -->
          <p>{@html inline(answer)}</p>
        </li>
      {/each}
    </ol>
    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
    <p class="switched muted">{@html inline(multiplayer.switchedOn)}</p>
  </section>

  <section>
    <h2>Main and multiplayer, side by side</h2>
    <div class="table">
      <table>
        <thead>
          <tr>
            <th scope="col"><span class="visually-hidden">What</span></th>
            <th scope="col">Main <span class="muted">· one person</span></th>
            <th scope="col">Multiplayer <span class="muted">· a team</span></th>
          </tr>
        </thead>
        <tbody>
          {#each multiplayer.differences as row (row.aspect)}
            <tr>
              <th scope="row">{row.aspect}</th>
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              <td data-label="Main">{@html inline(row.main)}</td>
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              <td data-label="Multiplayer">{@html inline(row.multiplayer)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <section>
    <h2>The map, with what the branch adds</h2>
    <div class="map">
      <Stage {map} shown={everything} active={added} framed={everything} {lines} view="multiplayer" still />
    </div>
    <div class="parts">
      <div>
        <h3><span class="dot" style="background: var(--good);"></span>New on the map</h3>
        <ul>
          {#each data.added as component (component.id)}
            {@render part(component, component.caption)}
          {/each}
        </ul>
      </div>
      <div>
        <h3><span class="dot" style="background: var(--warn);"></span>Changed</h3>
        <ul>
          {#each data.changed as component (component.id)}
            {@render part(component, component.inMultiplayer ?? "")}
          {/each}
        </ul>
      </div>
      {#if data.gone.length > 0}
        <div>
          <h3>Not on this map</h3>
          <ul>
            {#each data.gone as component (component.id)}
              {@render part(component, "Main only. " + component.caption)}
            {/each}
          </ul>
        </div>
      {/if}
    </div>
  </section>

  {#each sections as section (section.id)}
    <section>
      <h2>{section.title}</h2>
      <JourneyCards journeys={section.journeys} />
    </section>
  {/each}
</main>

<style>
  main {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 44px;
    min-height: 0;
    padding: 36px clamp(16px, 4vw, 48px) 64px;
    overflow-y: auto;
  }

  main > section {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    max-width: 1240px;
    margin: 0 auto;
  }

  .intro {
    display: grid !important;
    gap: 28px;
    align-items: start;
  }

  @media (min-width: 980px) {
    .intro {
      grid-template-columns: minmax(0, 7fr) minmax(0, 5fr);
    }
  }

  .words {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  h1 {
    font-size: clamp(30px, 4.4vw, 42px);
    letter-spacing: -0.025em;
  }

  .lead {
    max-width: 62ch;
    font-size: 17.5px;
    line-height: 1.5;
    text-wrap: pretty;
  }

  .status {
    display: flex;
    flex-direction: column;
    gap: 7px;
    font-size: 14.5px;
  }

  .status li {
    position: relative;
    padding-left: 17px;
  }

  .status li::before {
    position: absolute;
    top: 0.62em;
    left: 3px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--line-strong);
    content: "";
  }

  .questions {
    display: grid;
    gap: 12px;
  }

  @media (min-width: 860px) {
    .questions {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }

  .questions li {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 18px 20px 20px;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--surface);
    box-shadow: var(--shadow);
    font-size: 14.5px;
  }

  .questions h3 {
    color: var(--ink);
    font-size: 17px;
    letter-spacing: -0.012em;
    text-transform: none;
  }

  .questions p {
    color: var(--ink-2);
  }

  .turn {
    display: grid;
    width: 22px;
    height: 22px;
    margin-bottom: 4px;
    place-items: center;
    border-radius: 50%;
    background: var(--good);
    color: var(--surface);
    font-size: 12px;
    font-weight: 700;
  }

  .switched {
    max-width: 78ch;
    font-size: 14.5px;
  }

  aside {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 20px 22px;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--surface);
    box-shadow: var(--shadow);
  }

  .pinned {
    padding-top: 10px;
    border-top: 1px solid var(--line);
    font-size: 13px;
  }

  h2 {
    font-size: 15px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--ink-2);
  }

  h3 {
    font-size: 13px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--ink-2);
  }

  /* The dot a card of this kind carries on the map. */
  .dot {
    display: inline-block;
    width: 9px;
    height: 9px;
    margin-right: 8px;
    border-radius: 50%;
  }

  .table {
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--surface);
    box-shadow: var(--shadow);
    overflow: hidden;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14.5px;
  }

  th,
  td {
    padding: 12px 18px;
    border-bottom: 1px solid var(--line);
    text-align: left;
    vertical-align: top;
  }

  tbody tr:last-child > * {
    border-bottom: 0;
  }

  thead th {
    background: var(--raised);
    font-size: 13.5px;
  }

  thead .muted {
    font-weight: 400;
  }

  tbody th {
    width: 19%;
    font-weight: 650;
  }

  td {
    width: 40.5%;
  }

  td:last-child {
    background: color-mix(in srgb, var(--good-wash) 45%, transparent);
  }

  @media (max-width: 760px) {
    thead {
      display: none;
    }

    tr {
      display: block;
      padding: 12px 16px;
      border-bottom: 1px solid var(--line);
    }

    th,
    td {
      display: block;
      width: auto !important;
      padding: 3px 0;
      border: 0;
      background: none !important;
    }

    td::before {
      display: block;
      color: var(--ink-3);
      font-size: 11.5px;
      font-weight: 650;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      content: attr(data-label);
    }
  }

  .map {
    height: clamp(340px, 62vh, 620px);
    border: 1px solid var(--line);
    border-radius: 18px;
    overflow: hidden;
  }

  .parts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
    gap: 20px 28px;
    margin-top: 8px;
  }

  .parts > div {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .part {
    display: flex;
    gap: 11px;
    padding: 7px 9px;
    margin: 0 -9px;
    border-radius: 10px;
    color: var(--ink);
    font-size: 14px;
    line-height: 1.45;
    text-decoration: none;
  }

  .part:hover {
    background: color-mix(in srgb, var(--ink) 6%, transparent);
  }

  .part strong {
    display: block;
    font-weight: 650;
  }

  .icon {
    display: grid;
    flex: none;
    width: 30px;
    height: 30px;
    place-items: center;
    border-radius: 9px;
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
