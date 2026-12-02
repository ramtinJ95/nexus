// What the files in content/ hold. Everything a person writes about Nexus is one of these.
// What the pages show beyond it (the lines of code a name is declared on, who calls a
// component, which steps are about it) is worked out from the repository by build.ts.

// The tour describes two versions of Nexus. `main` is the install for one person. `multiplayer`
// is the branch that turns it into a shared install, read at the commit content/multiplayer.ts
// names.
export type Edition = "main" | "multiplayer";

export type ComponentKind = "client" | "service" | "loop" | "store" | "agent" | "vm" | "external";

export type CodeReference = {
  // A path from the repository root.
  path: string;
  // A name the file must declare, such as a function's. A file that only uses it does not count.
  symbol?: string;
};

export type Group = { id: string; label: string };

export type Component = {
  name: string;
  kind: ComponentKind;
  // The box on the map it sits in. A component outside Nexus sits in none.
  group?: string;
  // Its place on the map's grid, as [column, row]. Fractions are fine.
  at: [number, number];
  // A few words under the name on the map, such as "Node agent · one per machine".
  caption: string;
  // Markdown: what it does, and what it leaves to others, in two or three sentences.
  summary: string;
  // Where its code lives, as paths from the repository root.
  paths: string[];
  // Set when only one version of Nexus has it. Without it, both do.
  only?: Edition;
  // Markdown: what the multiplayer branch changes about it.
  inMultiplayer?: string;
};

export type Edge = {
  from: string;
  to: string;
  // What the map writes on the line, in a few words.
  label: string;
  // How the call travels, such as "HTTP" or "in-process".
  transport: string;
  // Where the caller makes the call, or the callee takes it.
  code: CodeReference;
  // Set when only one version of Nexus makes the call.
  only?: Edition;
};

export type StepKind = "question" | "call" | "background" | "storage" | "insight" | "recap";

export type Callout = { kind: "key-idea" | "good-to-know" | "watch-out"; text: string };

// A call a step shows. It must be an edge of the map, from the caller to the one it calls.
export type StepCall = {
  from: string;
  to: string;
  // What the map writes on the line in this step, in place of the edge's label.
  label?: string;
  // The step is about what comes back on the connection: the dot travels from `to` to `from`.
  back?: boolean;
};

export type Step = {
  // Stable: it is the step's address, `/<journey>/<step>/`.
  id: string;
  // One or two words under the step's number in the timeline.
  label: string;
  kind: StepKind;
  title: string;
  // Markdown. Two short paragraphs.
  body: string;
  callout?: Callout;
  // A step needs calls or a focus, so that the map has a component to show. A recap may have
  // neither, and then shows those of the steps before it.
  calls?: StepCall[];
  // Components the step is about that none of its calls touch.
  focus?: string[];
  code?: CodeReference[];
};

export type Journey = {
  id: string;
  title: string;
  summary: string;
  // The version of Nexus it walks through. Without it, main.
  edition?: Edition;
  steps: Step[];
};

export type Section = { id: string; title: string; edition?: Edition; journeys: string[] };

// One row of the table that sets the two versions side by side.
export type Difference = { aspect: string; main: string; multiplayer: string };

export type Multiplayer = {
  // The commit of the multiplayer branch that the content describes. Its code references are
  // checked against this commit, and link to it.
  commit: string;
  // The day of that commit, as YYYY-MM-DD.
  commitDate: string;
  // Markdown.
  summary: string;
  status: string;
  differences: Difference[];
};
