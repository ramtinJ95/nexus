<script lang="ts">
  import { page } from "$app/state";
  import { homePage } from "#lib/pages.ts";
</script>

<main>
  <h1>The tour can't show this</h1>
  <p class="muted">{page.error?.message}</p>
  <a class="button" href={homePage()}>All journeys</a>
</main>

<style>
  main {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 14px;
    padding: 40px 28px;
  }
</style>
