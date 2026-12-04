<script lang="ts">
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import CodeLinks from "#lib/CodeLinks.svelte";
  import { editions } from "#lib/kinds.ts";
  import { inline } from "#lib/markdown.ts";
  import { componentPage, homePage, multiplayerPage, stepPage } from "#lib/pages.ts";
  import { stageLines } from "#lib/stage/lines.ts";
  import Stage from "#lib/stage/Stage.svelte";

  let { data } = $props();

  let paused = $state(false);
  let replays = $state(0);
  let wholeMap = $state(false);
  // The call whose row the reader points at, which the map then brings out.
  let pointed = $state<number | null>(null);

  const journey = $derived(data.journey);
  const step = $derived(journey.steps[data.stepIndex]!);
  const previous = $derived(data.stepIndex > 0 ? journey.steps[data.stepIndex - 1] : undefined);
  const next = $derived(journey.steps[data.stepIndex + 1]);
  // The journey after this one, among those of the same version of Nexus.
  const journeyAfter = $derived.by(() => {
    const journeys = data.sections
      .filter((section) => section.edition === journey.edition)
      .flatMap((section) => section.journeys);
    return journeys[journeys.findIndex(({ id }) => id === journey.id) + 1];
  });
  const overview = $derived(journey.edition === "multiplayer" ? multiplayerPage() : homePage());

  const map = $derived(data.maps[journey.edition]);
  const lines = $derived(stageLines(journey.steps, step.index));
  const entering = $derived(step.visible.filter((id) => !previous?.visible.includes(id)));
  const recap = $derived(step.recap);
  const framed = $derived(wholeMap || recap ? step.visible : step.active);
  const callouts = {
    "key-idea": { label: "Key idea", tint: "vm" },
    "good-to-know": { label: "Good to know", tint: "service" },
    "watch-out": { label: "Watch out", tint: "store" }
  };

  function addressOf(stepId: string) {
    return stepPage(journey.id, stepId);
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable]")) return;
    const to = { ArrowLeft: previous, ArrowRight: next }[event.key];
    if (to) goto(addressOf(to.id), { reset: false });
    else if (event.key === "r" || event.key === "R") replays += 1;
    // On a button or a link, Space presses it.
    else if (event.key === " " && !target?.closest("button, a")) {
      event.preventDefault();
      paused = !paused;
    }
  }

  // A step is a page of its own, but the column of words stays: without this the next step
  // would open as far down as the reader had scrolled the one before. On a wide screen the
  // column scrolls, and on a narrow one the window does, with the map at its top.
  let words = $state<HTMLElement>();
  $effect(() => {
    void page.url.pathname;
    pointed = null;
    if (words) words.scrollTop = 0;
    window.scrollTo(0, 0);
  });

  // Where the steps do not all fit under the map, the row scrolls to the one the reader is on.
  let timeline = $state<HTMLElement>();
  $effect(() => {
    void step.id;
    timeline
      ?.querySelector('[aria-current="step"]')
      ?.scrollIntoView({ block: "nearest", inline: "center" });
  });
</script>

<svelte:window {onkeydown} />

<svelte:head>
  <title>{step.title} · {journey.title} · How Nexus works</title>
  <meta name="description" content={journey.summary} />
</svelte:head>

<div class="panes">
  <main>
    <div class="words" bind:this={words}>
      {#key step.id}
        <article>
          <header>
            <p class="where">
              <a href={overview}>{journey.title}</a>
              <span aria-hidden="true">·</span>
              <span class="count">Step {step.index + 1} of {journey.steps.length}</span>
              {#if journey.edition === "multiplayer"}
                <span class="pill" style="color: var(--good); background: var(--good-wash);">
                  {editions.multiplayer}
                </span>
              {/if}
            </p>
            <h1>{step.title}</h1>
            <!-- eslint-disable-next-line svelte/no-at-html-tags -->
            <p class="lead">{@html inline(step.lead)}</p>
          </header>

          {#if step.calls.length > 0}
            <section>
              <h2>What happens</h2>
              <ol class="calls">
                {#each step.calls as call, index (index)}
                  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                  <li
                    class:pointed={pointed === index}
                    onpointerenter={() => (pointed = index)}
                    onpointerleave={() => (pointed = null)}
                  >
                    <span class="turn" aria-hidden="true">{index + 1}</span>
                    <div>
                      <p class="pair">
                        <a href={componentPage(call.from)}>{data.components[call.from]?.name}</a>
                        <span class="arrow" aria-hidden="true">{call.back ? "←" : "→"}</span>
                        <span class="visually-hidden">{call.back ? "hears back from" : "calls"}</span>
                        <a href={componentPage(call.to)}>{data.components[call.to]?.name}</a>
                        <span class="via">
                          {call.back ? `back over ${call.transport}` : call.transport}
                        </span>
                      </p>
                      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                      <p class="does">{@html inline(call.does)}</p>
                    </div>
                  </li>
                {/each}
              </ol>
            </section>
          {/if}

          {#if step.facts.length > 0}
            <dl class="facts">
              {#each step.facts as fact (fact.label)}
                <div>
                  <dt>{fact.label}</dt>
                  <dd>{fact.value}</dd>
                </div>
              {/each}
            </dl>
          {/if}

          {#if step.points.length > 0}
            <section>
              <h2>{recap ? "In short" : "The details"}</h2>
              <ul class="points">
                {#each step.points as point (point)}
                  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                  <li>{@html inline(point)}</li>
                {/each}
              </ul>
            </section>
          {/if}

          {#if step.callout}
            {@const callout = callouts[step.callout.kind]}
            <aside style="--tint: var(--{callout.tint}); --wash: var(--{callout.tint}-wash);">
              <strong>{callout.label}</strong>
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              <p>{@html inline(step.callout.text)}</p>
            </aside>
          {/if}

          {#if step.code.length > 0}
            <section class="code">
              <h2>In the code</h2>
              <CodeLinks references={step.code} />
            </section>
          {/if}
        </article>
      {/key}
    </div>

    <footer>
      <div class="buttons">
        <a
          class="button"
          href={previous ? addressOf(previous.id) : undefined}
          aria-disabled={previous ? undefined : "true"}
          data-sveltekit-reset="false"
        >
          Back
        </a>
        {#if next}
          <a class="button primary grow" href={addressOf(next.id)} data-sveltekit-reset="false">
            <span class="truncate">Next: {next.label}</span>
            <span aria-hidden="true">→</span>
          </a>
        {:else if journeyAfter}
          <a class="button primary grow" href={stepPage(journeyAfter.id, journeyAfter.firstStep)}>
            <span class="truncate">Next journey: {journeyAfter.title}</span>
            <span aria-hidden="true">→</span>
          </a>
        {:else}
          <a class="button grow" href={overview}>All journeys</a>
        {/if}
      </div>
      <p class="keys muted">
        <kbd>←</kbd> <kbd>→</kbd> step <kbd>R</kbd> replay <kbd>Space</kbd> pause
      </p>
    </footer>
  </main>

  <div class="side">
    <div class="stage">
      <Stage
        {map}
        shown={step.visible}
        {entering}
        active={recap ? step.visible : step.active}
        {framed}
        {lines}
        emphasis={pointed}
        view="{journey.id}/{step.id}/{wholeMap}"
        {paused}
        {replays}
      >
        {#snippet controls()}
          {#if !recap}
            <button type="button" class="control wide" onclick={() => (wholeMap = !wholeMap)}>
              {wholeMap ? "Follow the step" : "Everything so far"}
            </button>
          {/if}
          <button
            type="button"
            class="control"
            aria-label="Replay the step"
            onclick={() => (replays += 1)}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <path d="M2.5 7a4.5 4.5 0 1 0 1.4-3.3M2.5 2v2.2h2.2" />
            </svg>
          </button>
          <button
            type="button"
            class="control"
            aria-label={paused ? "Play" : "Pause"}
            onclick={() => (paused = !paused)}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              {#if paused}
                <path d="M4.5 2.8v8.4l6.5-4.2z" />
              {:else}
                <path d="M4.8 3v8M9.2 3v8" />
              {/if}
            </svg>
          </button>
        {/snippet}
      </Stage>
    </div>

    <nav aria-label="Steps" class="timeline" bind:this={timeline}>
      <ol>
        {#each journey.steps as each, index (each.id)}
          <li class:done={index <= step.index}>
            <a
              href={addressOf(each.id)}
              aria-current={index === step.index ? "step" : undefined}
              data-sveltekit-reset="false"
            >
              <span class="number">{index + 1}</span>
              <span class="label">{each.label}</span>
            </a>
          </li>
        {/each}
      </ol>
    </nav>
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
    background: var(--surface);
  }

  .side {
    display: flex;
    order: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    border-bottom: 1px solid var(--line);
  }

  .stage {
    height: 52svh;
    min-height: 300px;
  }

  @media (min-width: 1024px) {
    .panes {
      grid-template-columns: 30rem minmax(0, 1fr);
    }

    main {
      order: 1;
      border-right: 1px solid var(--line);
    }

    .side {
      order: 2;
      border-bottom: 0;
    }

    .stage {
      flex: 1;
      height: auto;
      min-height: 0;
    }

    .words {
      overflow-y: auto;
    }
  }

  .words {
    flex: 1;
    min-height: 0;
    padding: 26px clamp(18px, 4vw, 32px) 28px;
  }

  article {
    display: flex;
    flex-direction: column;
    gap: 22px;
    animation: appear 300ms ease both;
  }

  header {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .where {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    color: var(--ink-2);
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

  .count {
    font-variant-numeric: tabular-nums;
  }

  h1 {
    font-size: 25px;
    letter-spacing: -0.02em;
  }

  .lead {
    margin-top: 2px;
    font-size: 16.5px;
    line-height: 1.5;
    text-wrap: pretty;
  }

  .lead :global(strong) {
    font-weight: 650;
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

  /* The step's calls, in the order their dots travel. Each carries its line's number. */
  .calls {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--raised);
  }

  .calls li {
    display: flex;
    gap: 11px;
    padding: 11px 13px;
    transition: background 150ms ease;
  }

  .calls li + li {
    border-top: 1px solid var(--line);
  }

  .calls li:first-child {
    border-radius: 11px 11px 0 0;
  }

  .calls li:last-child {
    border-radius: 0 0 11px 11px;
  }

  .calls li.pointed {
    background: var(--accent-wash);
  }

  .turn {
    display: grid;
    flex: none;
    width: 21px;
    height: 21px;
    margin-top: 1px;
    place-items: center;
    border-radius: 50%;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 12px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .pair {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0 6px;
    font-size: 14.5px;
    font-weight: 650;
  }

  .pair a {
    color: var(--ink);
    text-decoration: none;
  }

  .pair a:hover {
    text-decoration: underline;
  }

  .arrow {
    color: var(--accent);
  }

  .via {
    color: var(--ink-3);
    font-size: 12px;
    font-weight: 500;
  }

  .does {
    margin-top: 2px;
    color: var(--ink-2);
    font-size: 14px;
    line-height: 1.5;
  }

  .facts {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin: 0;
  }

  /* Three share a row. Two and four go in pairs. */
  .facts:has(> :nth-child(3):last-child) {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .facts div {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 9px 12px 10px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--ink) 4.5%, transparent);
  }

  .facts dt {
    color: var(--ink-2);
    font-size: 12px;
    line-height: 1.35;
  }

  .facts dd {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.01em;
    line-height: 1.3;
  }

  .points {
    display: flex;
    flex-direction: column;
    gap: 9px;
    font-size: 14.5px;
    line-height: 1.55;
  }

  .points li {
    position: relative;
    padding-left: 17px;
    text-wrap: pretty;
  }

  .points li::before {
    position: absolute;
    top: 0.62em;
    left: 3px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--line-strong);
    content: "";
  }

  aside {
    padding: 11px 15px 12px;
    border-left: 3px solid var(--tint);
    border-radius: 4px 10px 10px 4px;
    background: var(--wash);
    font-size: 14.5px;
  }

  aside strong {
    display: block;
    margin-bottom: 2px;
    color: var(--tint);
    font-size: 11.5px;
    font-weight: 700;
    letter-spacing: 0.07em;
    text-transform: uppercase;
  }

  .code {
    padding-top: 18px;
    border-top: 1px solid var(--line);
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  footer {
    position: sticky;
    bottom: 0;
    padding: 12px clamp(18px, 4vw, 32px);
    border-top: 1px solid var(--line);
    background: var(--surface);
  }

  .buttons {
    display: flex;
    gap: 8px;
  }

  .grow {
    flex: 1;
    min-width: 0;
    justify-content: space-between;
  }

  .truncate {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .keys {
    display: none;
    margin-top: 9px;
    font-size: 12.5px;
  }

  .keys kbd {
    margin-left: 8px;
  }

  .keys kbd:first-child {
    margin-left: 0;
  }

  @media (min-width: 1024px) {
    .keys {
      display: block;
    }
  }

  .timeline {
    flex: none;
    padding: 12px 16px;
    border-top: 1px solid var(--line);
    background: var(--surface);
    overflow-x: auto;
  }

  .timeline ol {
    display: flex;
  }

  .timeline li {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 76px;
    justify-content: center;
  }

  /* The line to a step starts behind the step before it. */
  .timeline li + li::before {
    position: absolute;
    top: 13px;
    right: 50%;
    left: -50%;
    height: 1.5px;
    background: var(--line-strong);
    content: "";
  }

  .timeline li.done + li.done::before,
  .timeline li.done::before {
    background: var(--accent);
  }

  .timeline a {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 0 4px;
    color: var(--ink-2);
    font-size: 12px;
    line-height: 1.25;
    text-align: center;
    text-decoration: none;
  }

  .timeline .number {
    display: grid;
    width: 27px;
    height: 27px;
    place-items: center;
    border: 1.5px solid var(--line-strong);
    border-radius: 50%;
    background: var(--surface);
    font-size: 12.5px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    transition: transform 150ms ease;
  }

  .timeline a:hover .number {
    transform: scale(1.12);
  }

  .timeline li.done .number {
    border-color: var(--accent);
    color: var(--accent-ink);
  }

  .timeline a[aria-current="step"] {
    color: var(--ink);
    font-weight: 650;
  }

  .timeline a[aria-current="step"] .number {
    background: var(--accent);
    color: var(--on-accent);
  }
</style>
