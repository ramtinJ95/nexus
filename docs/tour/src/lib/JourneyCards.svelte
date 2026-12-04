<script lang="ts">
  import { inline } from "./markdown.ts";
  import { stepPage } from "./pages.ts";

  type Props = {
    journeys: {
      id: string;
      title: string;
      summary: string;
      firstStep: string;
      steps: { id: string; title: string }[];
    }[];
  };

  let { journeys }: Props = $props();
</script>

<!-- A journey on its own takes the whole row, with its steps beside it. -->
<ul class="journeys" class:alone={journeys.length === 1}>
  {#each journeys as journey (journey.id)}
    <li class="journey">
      <a class="start" href={stepPage(journey.id, journey.firstStep)}>
        <h3>{journey.title}</h3>
        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
        <p class="muted">{@html inline(journey.summary)}</p>
        <span class="go">{journey.steps.length} steps <span aria-hidden="true">→</span></span>
      </a>
      <ol style="--rows: {Math.ceil(journey.steps.length / 2)};">
        {#each journey.steps as step, index (step.id)}
          <li>
            <a href={stepPage(journey.id, step.id)}>
              <span class="number">{index + 1}</span>
              {step.title}
            </a>
          </li>
        {/each}
      </ol>
    </li>
  {/each}
</ul>

<style>
  .journeys {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
    gap: 16px;
  }

  .journey {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--surface);
    box-shadow: var(--shadow);
    overflow: hidden;
  }

  .start {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 18px 20px 14px;
    color: var(--ink);
    text-decoration: none;
  }

  .start:hover h3 {
    color: var(--accent-ink);
  }

  h3 {
    font-size: 18px;
  }

  .go {
    color: var(--accent-ink);
    font-size: 13.5px;
    font-weight: 600;
  }

  ol {
    display: flex;
    flex-direction: column;
    padding: 8px 10px 12px;
    border-top: 1px solid var(--line);
    background: var(--raised);
    flex: 1;
  }

  ol a {
    display: flex;
    gap: 10px;
    padding: 4px 10px;
    border-radius: 8px;
    color: var(--ink-2);
    font-size: 13.5px;
    line-height: 1.4;
    text-decoration: none;
  }

  ol a:hover {
    background: color-mix(in srgb, var(--ink) 6%, transparent);
    color: var(--ink);
  }

  .alone {
    grid-template-columns: 1fr;
  }

  @media (min-width: 820px) {
    .alone .journey {
      flex-direction: row;
    }

    .alone .start {
      flex: 0 0 34%;
      justify-content: center;
      padding: 22px 24px;
    }

    .alone ol {
      display: grid;
      grid-template-rows: repeat(var(--rows), auto);
      grid-template-columns: 1fr 1fr;
      grid-auto-flow: column;
      align-content: center;
      column-gap: 12px;
      padding: 14px 16px;
      border-top: 0;
      border-left: 1px solid var(--line);
    }
  }

  .number {
    flex: none;
    width: 1.3em;
    color: var(--ink-3);
    font-variant-numeric: tabular-nums;
    text-align: right;
  }
</style>
