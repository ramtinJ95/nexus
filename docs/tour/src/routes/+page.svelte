<script lang="ts">
  import JourneyCards from "#lib/JourneyCards.svelte";
  import { componentsPage, multiplayerPage, stepPage } from "#lib/pages.ts";
  import { spread } from "#lib/stage/lines.ts";
  import Stage from "#lib/stage/Stage.svelte";

  let { data } = $props();

  const map = $derived(data.maps.main);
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
  const sections = $derived(data.sections.filter((section) => section.edition === "main"));
  const first = $derived(sections[0]?.journeys[0]);
</script>

<svelte:head>
  <title>How Nexus works</title>
  <meta
    name="description"
    content="A guided tour of Nexus: what its parts are, who calls whom, and what one request does on its way through them."
  />
</svelte:head>

<main>
  <section class="hero">
    <div class="words">
      <h1>How Nexus works</h1>
      <p class="lead">
        Nexus runs coding agents in microVMs on your own Linux machines. This tour shows what its
        parts are, who calls whom, and what one request does on its way through them.
      </p>
      <p class="muted">
        Each journey follows one thing, such as starting a thread, one step at a time on a map. Every
        step links to the code it describes, and the tour does not build when that code is gone.
      </p>
      <div class="actions">
        {#if first}
          <a class="button primary" href={stepPage(first.id, first.firstStep)}>
            Start with the parts <span aria-hidden="true">→</span>
          </a>
        {/if}
        <a class="button" href={componentsPage()}>Browse the components</a>
      </div>
    </div>
    <div class="map">
      <Stage
        {map}
        shown={everything}
        active={[]}
        framed={everything}
        {lines}
        view="home"
        still
      />
    </div>
  </section>

  {#each sections as section (section.id)}
    <section class="section">
      <h2>{section.title}</h2>
      <JourneyCards journeys={section.journeys} />
    </section>
  {/each}

  <section class="section">
    <a class="multiplayer" href={multiplayerPage()}>
      <span class="pill" style="color: var(--good); background: var(--good-wash);">Shared install</span>
      <h2>Multiplayer</h2>
      <p class="muted">
        By default Nexus runs for one person. Listing <code>people</code> turns it into a shared
        install for a team. See what changes, side by side, and follow three journeys on its map.
      </p>
      <span class="go">Single-person and shared installs compared <span aria-hidden="true">→</span></span>
    </a>
  </section>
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

  .hero {
    display: flex;
    flex-direction: column;
    gap: 28px;
    width: 100%;
    max-width: 1240px;
    margin: 0 auto;
  }

  .words {
    display: flex;
    flex-direction: column;
    gap: 14px;
    max-width: 780px;
  }

  h1 {
    font-size: clamp(34px, 5vw, 48px);
    letter-spacing: -0.025em;
  }

  .lead {
    font-size: 18px;
    line-height: 1.5;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 8px;
  }

  .map {
    height: clamp(320px, 58vh, 600px);
    border: 1px solid var(--line);
    border-radius: 18px;
    overflow: hidden;
  }

  .section {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    max-width: 1240px;
    margin: 0 auto;
  }

  .section > h2 {
    font-size: 15px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--ink-2);
  }

  .multiplayer {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    padding: 22px 24px;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--surface);
    box-shadow: var(--shadow);
    color: var(--ink);
    text-decoration: none;
  }

  .multiplayer h2 {
    font-size: 22px;
  }

  .multiplayer p {
    max-width: 70ch;
  }

  .multiplayer:hover h2,
  .go {
    color: var(--accent-ink);
  }

  .go {
    font-size: 13.5px;
    font-weight: 600;
  }
</style>
