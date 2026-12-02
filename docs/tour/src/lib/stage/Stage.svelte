<script lang="ts">
  import type { Snippet } from "svelte";

  import KindIcon from "#lib/KindIcon.svelte";
  import { componentKinds } from "#lib/kinds.ts";
  import { componentPage } from "#lib/pages.ts";
  import type { TourMap } from "#lib/tour/build.ts";

  import {
    type Box,
    type Camera,
    cameraOn,
    cardOf,
    connector,
    groupBoxes,
    pathOf,
    zoomed
  } from "./layout.ts";
  import { type StageLine, turnOf } from "./lines.ts";

  type Props = {
    map: TourMap;
    // The components on the stage, those of them that are new, those the reader should look
    // at, and those the camera frames.
    shown: string[];
    entering?: string[];
    active: string[];
    framed: string[];
    lines: StageLine[];
    // Names what the camera follows, such as a step. The reader's own zoom and drag last
    // until it changes.
    view: string;
    paused?: boolean;
    // Changes when the reader asks to see the step's dots travel again.
    replays?: number;
    // A map to look things up on: no dots travel, and pointing at a card brings out its lines.
    still?: boolean;
    // The turn of the one line of the step to bring out, while the reader points at its row in
    // the page's list of calls.
    emphasis?: number | null;
    // The page's own buttons, before the zoom buttons.
    controls?: Snippet;
  };

  let {
    map,
    shown,
    entering = [],
    active,
    framed,
    lines,
    view,
    paused = false,
    replays = 0,
    still = false,
    emphasis = null,
    controls
  }: Props = $props();

  // The stage's size before the browser has measured it, for the page the build writes.
  const UNMEASURED = { width: 860, height: 560 };
  // The scale below which the map counts as seen from far away.
  const FAR = 0.72;

  let width = $state(0);
  let height = $state(0);
  let stage = $state<HTMLElement>();
  let drawing = $state<SVGSVGElement>();
  let pointed = $state<string | null>(null);
  let dragging = $state(false);
  // The reader's own camera, for the view it was made in.
  let own = $state<{ view: string; camera: Camera } | null>(null);

  const viewport = $derived(width > 0 && height > 0 ? { width, height } : UNMEASURED);
  const cards = $derived(new Map(map.nodes.map((node) => [node.id, cardOf(node)])));
  const nodes = $derived(map.nodes.filter((node) => shown.includes(node.id)));
  const groups = $derived(groupBoxes(map.nodes, map.groups, shown));

  const follows = $derived.by(() => {
    const ids = framed.length > 0 ? framed : shown;
    const boxes = ids.map((id) => cards.get(id)).filter((box): box is Box => box !== undefined);
    // A narrow stage keeps less room around what it frames.
    return cameraOn(boxes, viewport, viewport.width < 560 ? 28 : 56);
  });
  const camera = $derived(own && own.view === view ? own.camera : follows);
  // The camera glides from one step to the next, but not from the size the build assumed to
  // the stage's real one when the page loads.
  let settled = $state(false);
  $effect(() => {
    if (width === 0 || settled) return;
    const frame = requestAnimationFrame(() => (settled = true));
    return () => cancelAnimationFrame(frame);
  });
  const moved = $derived(own !== null && own.view === view);
  // From far away a card's words are too small to read, so it shows its name alone, larger.
  const far = $derived(camera.scale < FAR);

  const drawn = $derived(
    lines.flatMap((line) => {
      const from = cards.get(line.from);
      const to = cards.get(line.to);
      if (!from || !to) return [];
      const along = connector(from, to, line.shift);
      // A line is drawn the way its dot travels.
      const [start, end] = line.back ? [along.end, along.start] : [along.start, along.end];
      const lit = still ? pointed === line.from || pointed === line.to : line.state === "now";
      const dim = emphasis !== null && line.state === "now" && line.order !== emphasis;
      return [{ ...line, d: pathOf(start, end), middle: along.middle, lit, dim }];
    })
  );
  const travelling = $derived(drawn.filter((line) => line.state === "now").length);

  // The dots start over with each step, and when the reader asks.
  $effect(() => {
    void view;
    void replays;
    drawing?.setCurrentTime(0);
  });
  $effect(() => {
    if (paused) drawing?.pauseAnimations();
    else drawing?.unpauseAnimations();
  });

  function look(next: Camera) {
    own = { view, camera: next };
  }

  function zoom(factor: number) {
    look(zoomed(camera, factor, { x: viewport.width / 2, y: viewport.height / 2 }));
  }

  // Dragging moves the map, with a mouse or a finger. A finger that moves up or down scrolls the
  // page instead, and the browser then cancels the drag. A drag that started on a card must not
  // follow the card's link.
  let drag: { pointer: number; x: number; y: number; from: Camera; moved: boolean } | null = null;
  let suppressClick = false;

  function onpointerdown(event: PointerEvent) {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("button")) return;
    drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, from: camera, moved: false };
  }

  function onpointermove(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointer) return;
    // The button was let go outside the stage, before the drag had captured the pointer.
    if (event.pointerType === "mouse" && event.buttons === 0) {
      drag = null;
      dragging = false;
      return;
    }
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    if (!drag.moved) {
      drag.moved = true;
      dragging = true;
      stage?.setPointerCapture(event.pointerId);
    }
    look({ ...drag.from, x: drag.from.x + dx, y: drag.from.y + dy });
  }

  function onpointerup(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointer) return;
    // The click that ends a drag comes right after it. A cancelled drag has no click.
    if (drag.moved && event.type === "pointerup") {
      suppressClick = true;
      setTimeout(() => (suppressClick = false));
    }
    drag = null;
    dragging = false;
  }

  function onclickcapture(event: MouseEvent) {
    if (!suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }

  // Pinching, or the wheel with Ctrl or ⌘, zooms around the pointer. The plain wheel is left
  // to the page, which may need it to scroll.
  $effect(() => {
    const element = stage;
    if (!element) return;
    function onwheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const bounds = element!.getBoundingClientRect();
      const at = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      look(zoomed(camera, Math.exp(-event.deltaY * 0.01), at));
    }
    element.addEventListener("wheel", onwheel, { passive: false });
    return () => element.removeEventListener("wheel", onwheel);
  });

  const number = (value: number) => Math.round(value * 100) / 100;
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="stage"
  class:dragging
  class:still
  bind:this={stage}
  bind:clientWidth={width}
  bind:clientHeight={height}
  {onpointerdown}
  {onpointermove}
  {onpointerup}
  onpointercancel={onpointerup}
  {onclickcapture}
>
  <div
    class="world"
    class:settled
    class:far
    class:pointing={pointed !== null}
    style="transform: translate({number(camera.x)}px, {number(camera.y)}px) scale({number(
      camera.scale
    )}); --zoom: {number(camera.scale)};"
  >
    {#each groups as group (group.id)}
      <!-- "Node · every machine that runs pylons": the name, then what it is. -->
      {@const [name, ...rest] = group.label.split(" · ")}
      <div
        class="group"
        style="left: {group.box.x}px; top: {group.box.y}px; width: {group.box.width}px; height: {group
          .box.height}px;"
      >
        <span>{name}{#if rest.length > 0}<small>&nbsp;· {rest.join(" · ")}</small>{/if}</span>
      </div>
    {/each}

    <svg class="lines" bind:this={drawing} width="1" height="1" aria-hidden="true">
      <defs>
        <marker id="arrow-lit" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M1 1.5 9 5 1 8.5z" fill="var(--accent)" />
        </marker>
        <marker id="arrow-quiet" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M1 1.5 9 5 1 8.5z" fill="var(--line-strong)" />
        </marker>
      </defs>
      {#each drawn as line (`${line.from} ${line.to} ${line.back} ${line.state}`)}
        <path
          class="line"
          class:lit={line.lit}
          class:back={line.back}
          class:dim={line.dim}
          d={line.d}
          marker-end="url(#{line.lit ? 'arrow-lit' : 'arrow-quiet'})"
        />
      {/each}
      {#if !still}
        {#each drawn.filter((line) => line.state === "now") as line (`${view} ${line.order}`)}
          {@const turn = turnOf(line.order, travelling)}
          <circle class="dot" r="5.5" opacity="0">
            <animateMotion
              dur="{turn.loop}s"
              repeatCount="indefinite"
              calcMode="linear"
              keyPoints="0;0;1;1"
              keyTimes="0;{number(turn.start * 1000) / 1000};{number(turn.end * 1000) / 1000};1"
              path={line.d}
            />
            <animate
              attributeName="opacity"
              dur="{turn.loop}s"
              repeatCount="indefinite"
              values="0;0;1;1;0;0"
              keyTimes="0;{number(turn.start * 1000) / 1000};{number((turn.start + 0.01) * 1000) /
                1000};{number(turn.end * 1000) / 1000};{number((turn.end + 0.01) * 1000) / 1000};1"
            />
          </circle>
        {/each}
      {/if}
    </svg>

    {#each drawn.filter((line) => line.lit) as line (`${line.from} ${line.to} ${line.back}`)}
      <span class="label" class:dim={line.dim} style="left: {line.middle.x}px; top: {line.middle.y}px;">
        <!-- The number the page's list of calls gives the line. -->
        {#if !still}<b>{line.order + 1}</b>{/if}
        {line.label}
      </span>
    {/each}

    {#each nodes as node (node.id)}
      {@const card = cards.get(node.id)!}
      <a
        class="card"
        class:active={active.includes(node.id) || pointed === node.id}
        class:entering={entering.includes(node.id)}
        href={componentPage(node.id)}
        draggable="false"
        style="left: {card.x}px; top: {card.y}px; width: {card.width}px; height: {card.height}px; --tint: var(--{componentKinds[
          node.kind
        ].tint}); --wash: var(--{componentKinds[node.kind].tint}-wash);"
        onpointerenter={() => (pointed = still ? node.id : null)}
        onpointerleave={() => (pointed = null)}
        onfocus={() => (pointed = still ? node.id : null)}
        onblur={() => (pointed = null)}
      >
        <span class="icon"><KindIcon kind={node.kind} /></span>
        <span class="words">
          <span class="name">{node.name}</span>
          <span class="caption">{node.caption}</span>
        </span>
        {#if node.standing !== "same"}
          <span class="standing {node.standing}">{node.standing === "added" ? "new" : "changed"}</span>
        {/if}
      </a>
    {/each}
  </div>

  <div class="controls">
    {@render controls?.()}
    {#if moved}
      <button type="button" class="control wide" onclick={() => (own = null)}>Recentre</button>
    {/if}
    <button type="button" class="control" aria-label="Zoom out" onclick={() => zoom(1 / 1.25)}>
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 7h9" /></svg>
    </button>
    <button type="button" class="control" aria-label="Zoom in" onclick={() => zoom(1.25)}>
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 7h9M7 2.5v9" /></svg>
    </button>
  </div>
</div>

<style>
  .stage {
    position: relative;
    width: 100%;
    height: 100%;
    /* Not hidden: focus on a card outside the view would scroll the stage under the camera. */
    overflow: clip;
    background-color: var(--stage);
    background-image: radial-gradient(var(--stage-dot) 1px, transparent 1px);
    background-size: 22px 22px;
    cursor: grab;
    touch-action: pan-y;
    user-select: none;
  }

  .stage.dragging {
    cursor: grabbing;
  }

  .world {
    position: absolute;
    left: 0;
    top: 0;
    transform-origin: 0 0;
    will-change: transform;
  }

  .world.settled {
    transition: transform 650ms cubic-bezier(0.22, 0.8, 0.24, 1);
  }

  .dragging .world {
    transition: none;
  }

  .group {
    position: absolute;
    border: 1.5px dashed var(--line-strong);
    border-radius: 18px;
    background: color-mix(in srgb, var(--surface) 45%, transparent);
    transition:
      left 500ms ease,
      top 500ms ease,
      width 500ms ease,
      height 500ms ease;
    animation: appear 400ms ease both;
  }

  .group span {
    position: absolute;
    left: 16px;
    top: 9px;
    right: 12px;
    overflow: hidden;
    color: var(--ink-3);
    font-size: 11.5px;
    font-weight: 650;
    letter-spacing: 0.04em;
    text-overflow: ellipsis;
    text-transform: uppercase;
    white-space: nowrap;
  }

  .group small {
    font-size: inherit;
    font-weight: 500;
  }

  .lines {
    position: absolute;
    left: 0;
    top: 0;
    overflow: visible;
    pointer-events: none;
  }

  .line {
    fill: none;
    stroke: var(--line-strong);
    stroke-width: 1.5;
    transition: stroke 300ms ease;
    animation: appear-line 500ms ease both;
  }

  .line.lit {
    stroke: var(--accent);
    stroke-width: 2;
  }

  .line.back {
    stroke-dasharray: 5 5;
  }

  .line.dim {
    opacity: 0.3;
  }

  .dot {
    fill: var(--accent);
    stroke: var(--surface);
    stroke-width: 2;
  }

  .label {
    position: absolute;
    z-index: 2;
    max-width: 190px;
    padding: 1px 8px;
    transform: translate(-50%, -50%);
    border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--line));
    border-radius: 999px;
    background: var(--surface);
    color: var(--accent-ink);
    /* A line's label stays readable when the map is zoomed out. */
    font-size: calc(11.5px / min(var(--zoom), 1));
    font-weight: 600;
    line-height: 1.5;
    text-align: center;
    white-space: nowrap;
    pointer-events: none;
    transition: opacity 200ms ease;
    animation: appear-label 400ms 150ms ease both;
  }

  .label.dim {
    opacity: 0.35;
  }

  .label b {
    display: inline-grid;
    min-width: 1.45em;
    height: 1.45em;
    margin: 0 0.3em 0 -0.45em;
    place-items: center;
    border-radius: 999px;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 0.92em;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    vertical-align: 0.05em;
  }

  .card {
    position: absolute;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 12px;
    border: 1.5px solid var(--line);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow);
    color: var(--ink);
    text-decoration: none;
    opacity: 0.62;
    transition:
      opacity 300ms ease,
      border-color 300ms ease,
      box-shadow 300ms ease;
  }

  .card:hover,
  .card.active {
    opacity: 1;
  }

  .card.active {
    border-color: var(--tint);
    box-shadow:
      0 0 0 3px color-mix(in srgb, var(--tint) 18%, transparent),
      var(--shadow);
  }

  /* A map to look things up on shows every card in full, until the reader points at one. */
  .still .card {
    opacity: 1;
  }

  .still .pointing .card:not(.active) {
    opacity: 0.5;
  }

  .card.entering {
    animation: enter 450ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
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
    line-height: 1.25;
  }

  .name {
    overflow: hidden;
    font-size: 14px;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .caption {
    overflow: hidden;
    color: var(--ink-2);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .standing {
    position: absolute;
    top: -9px;
    right: 10px;
    padding: 0 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.03em;
    line-height: 1.6;
    text-transform: uppercase;
  }

  .standing.added {
    background: var(--good);
    color: var(--surface);
  }

  .standing.changed {
    background: var(--warn);
    color: var(--surface);
  }

  /* Seen from far away: the name alone, at a size that stays readable on the screen. */
  .far .card {
    gap: 0;
    padding: 0 calc(6px / var(--zoom));
    border-left: calc(3px / var(--zoom)) solid var(--tint);
  }

  .far .icon,
  .far .caption {
    display: none;
  }

  .far .name {
    display: -webkit-box;
    font-size: min(calc(12.5px / var(--zoom)), 26px);
    line-height: 1.1;
    white-space: normal;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }

  .far .group span {
    top: 5px;
    font-size: min(calc(9.5px / var(--zoom)), 19px);
    letter-spacing: 0.02em;
  }

  .far .line {
    stroke-width: calc(1.1px / var(--zoom));
  }

  .far .line.lit {
    stroke-width: calc(1.8px / var(--zoom));
  }

  .far .group small {
    display: none;
  }

  .far .label {
    max-width: none;
    padding: 0 calc(7px / var(--zoom));
    font-size: calc(11px / var(--zoom));
  }

  /* The word would cover the name, so from far away it is a dot in the corner. */
  .far .standing {
    top: calc(-4px / var(--zoom));
    right: calc(-4px / var(--zoom));
    width: calc(9px / var(--zoom));
    height: calc(9px / var(--zoom));
    padding: 0;
    border: calc(1.5px / var(--zoom)) solid var(--surface);
    overflow: hidden;
    font-size: 0;
  }

  .controls {
    position: absolute;
    right: 12px;
    bottom: 12px;
    z-index: 3;
    display: flex;
    gap: 6px;
  }

  .controls :global(.control) {
    display: grid;
    min-width: 34px;
    height: 34px;
    place-items: center;
    padding: 0 9px;
    border: 1px solid var(--line-strong);
    border-radius: 10px;
    background: var(--surface);
    box-shadow: var(--shadow);
    color: var(--ink);
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
  }

  .controls :global(.control:hover) {
    border-color: var(--ink-3);
  }

  .controls :global(.control svg) {
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  @keyframes enter {
    from {
      opacity: 0;
      transform: scale(0.86);
    }
  }

  @keyframes appear-line {
    from {
      opacity: 0;
    }
  }

  @keyframes appear-label {
    from {
      opacity: 0;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .dot {
      display: none;
    }
  }
</style>
