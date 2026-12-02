import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      compilerOptions: { runes: true },
      // Every page is written at build time, so GitHub Pages can host the tour, and a page the
      // content does not allow fails the build.
      adapter: adapter(),
      // Pages serves the tour under /nexus/. Relative addresses work under any folder.
      paths: { relative: true }
    })
  ]
});
