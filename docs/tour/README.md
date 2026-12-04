# The tour

A guided tour of how Nexus works, published at <https://ramtinj95.github.io/nexus/>.

- **Journeys** follow one thing, such as starting a thread, one step at a time on a map.
- **Components** is the whole map, with a page for each part: what it calls, what calls it, and where its code lives.
- **Multiplayer** sets a shared install beside a single-person install, with its own map and journeys.

The tour is a static site with its own package and its own look. It shares no code with the dashboard, and the control plane does not serve it.

## Run it

Node 26, from this folder:

```sh
npm ci
npm run dev      # the tour, rebuilt as you edit
npm run check    # types and tests
npm run build    # the site, in build/
```

## Where the facts come from

People write `content/`. Everything else on a page is worked out from the repository when the tour is built.

| File | Holds |
| --- | --- |
| `content/components.ts` | The parts, their place on the map, and who calls whom. Every call names the code that makes it or takes it. |
| `content/journeys/*.ts` | One journey each: its steps, the calls each step shows, and the code each step is about. |
| `content/tour.ts` | The table of contents. |
| `content/multiplayer.ts` | The Multiplayer tab's text and comparison table. |

A code reference is a path, and optionally a name that the file must declare, such as a function's. The build finds the line and links to it.

## What the build refuses

The build stops, and lists everything at once, when the content and the repository disagree:

- a path that does not exist, or a name that its file does not declare. A file that only imports or calls the name does not count.
- a step that shows a call the map does not draw, or draws the other way round.
- a journey for a single-person install that names a part only a shared install has, and the reverse.
- a step with no component for the map to show, a caption too long for its card, or an id that cannot be an address.
- a step whose words run past their lengths (`STEP_LIMITS` in `src/lib/tour/build.ts`).

`npm test` at the repository's root builds the tour's data too (`src/tour.test.ts`), so a change that renames something the tour names fails its own check rather than the publish after it.

The build prints notes for what is not wrong but worth a look, such as a call that no step shows.

## Add a journey

1. Write `content/journeys/<name>.ts`. Each step needs `calls` or a `focus`, and each call must be an edge in `content/components.ts`.
2. Add it to `journeys` and to a section in `content/tour.ts`.
3. Run `npm run dev` and walk through it. `npm run check` runs the layout tests: no two cards touch, and no line runs through a card.

## Write a step

A step is in parts, so that a reader can stop after any of them. `content/journeys/starting-a-thread.ts` is the one to copy.

| Part | Holds |
| --- | --- |
| `title` | A few words. |
| `lead` | One or two sentences: what happens, and why it matters. A reader in a hurry reads only this. |
| `calls[].does` | One sentence for each call: what it does in this step. The page lists the calls in order, and each carries the number of its line on the map. |
| `points` | The rules, exceptions and consequences, one each. |
| `facts` | Two to four numbers worth looking up again, such as a timeout. |
| `callout` | The one thing to take away, or to watch out for. |

Say a thing once. A step that does not fit its lengths is two steps.

A new component needs a place on the map, `at: [column, row]`. Move it until those tests pass.

## Hosting

`.github/workflows/tour.yml` builds the tour for every commit on main and publishes it to GitHub Pages. It also builds, without publishing, a pull request that changes `docs/tour`. It sets `TOUR_REF` to the commit, so every link to Nexus's code is a permanent one. Pages serves the site under `/nexus/`, and the pages use relative addresses, so `build/` works under any folder.
