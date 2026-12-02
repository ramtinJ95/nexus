<script lang="ts">
  import "../app.css";

  import { page } from "$app/state";
  import { componentsPage, homePage, multiplayerPage } from "#lib/pages.ts";
  import { REPOSITORY } from "#lib/tour/address.ts";

  let { children } = $props();

  // The tab a page belongs to. A journey about the multiplayer branch belongs to Multiplayer.
  const tab = $derived.by(() => {
    const route = page.route.id ?? "";
    if (route.startsWith("/components")) return "components";
    if (route.startsWith("/multiplayer")) return "multiplayer";
    const journey = page.data.journey as { edition?: string } | undefined;
    return journey?.edition === "multiplayer" ? "multiplayer" : "journeys";
  });
</script>

<div class="shell">
  <header>
    <a class="brand" href={homePage()}>
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <path d="M11 1.5 19 8l-8 12.5L3 8z" />
        <path d="M3 8h16M11 1.5 8 8l3 12.5L14 8z" />
      </svg>
      <span>How Nexus works</span>
    </a>
    <nav aria-label="Tour">
      <a href={homePage()} aria-current={tab === "journeys" ? "page" : undefined}>Journeys</a>
      <a href={componentsPage()} aria-current={tab === "components" ? "page" : undefined}>
        Components
      </a>
      <a href={multiplayerPage()} aria-current={tab === "multiplayer" ? "page" : undefined}>
        Multiplayer
      </a>
    </nav>
    <a class="source" href={REPOSITORY}>GitHub</a>
  </header>
  {@render children()}
</div>

<style>
  .shell {
    display: flex;
    min-height: 100svh;
    flex-direction: column;
  }

  @media (min-width: 1024px) {
    .shell {
      height: 100svh;
    }
  }

  header {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px 20px;
    min-height: 52px;
    padding: 0 20px;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    color: var(--ink);
    font-weight: 700;
    letter-spacing: -0.01em;
    text-decoration: none;
    white-space: nowrap;
  }

  .brand svg {
    fill: var(--accent-wash);
    stroke: var(--accent);
    stroke-width: 1.3;
    stroke-linejoin: round;
  }

  nav {
    display: flex;
    gap: 2px;
    align-self: stretch;
  }

  nav a {
    display: flex;
    align-items: center;
    padding: 0 12px;
    border-bottom: 2px solid transparent;
    color: var(--ink-2);
    font-weight: 550;
    text-decoration: none;
  }

  nav a:hover {
    color: var(--ink);
  }

  nav a[aria-current="page"] {
    border-bottom-color: var(--accent);
    color: var(--ink);
  }

  .source {
    margin-left: auto;
    color: var(--ink-2);
    font-size: 14px;
    text-decoration: none;
  }

  .source:hover {
    color: var(--ink);
  }

  @media (max-width: 620px) {
    header {
      flex-wrap: wrap;
      padding: 8px 14px 0;
    }

    nav {
      order: 3;
      width: 100%;
      min-height: 40px;
      margin: 0 -12px;
    }
  }
</style>
