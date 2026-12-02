import { resolve } from "$app/paths";

// The addresses of the tour's pages. The build writes each page as `<page>/index.html`, and
// `resolve` leaves the "/" at the end off. GitHub Pages redirects to the address with it, but a
// link that has it saves the redirect, and works on a server that does not.

export function homePage() {
  return resolve("/");
}

export function stepPage(journey: string, step: string) {
  return `${resolve("/[journey]/[step]", { journey, step })}/`;
}

export function componentPage(component: string) {
  return `${resolve("/components/[component]", { component })}/`;
}

export function componentsPage() {
  return `${resolve("/components")}/`;
}

export function multiplayerPage() {
  return `${resolve("/multiplayer")}/`;
}
