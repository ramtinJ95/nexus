import { declaredOn } from "./declares.ts";
import type {
  Callout,
  CodeReference,
  Component,
  ComponentKind,
  Edge,
  Edition,
  Fact,
  Group,
  Journey,
  Multiplayer,
  Section
} from "./types.ts";

// Puts the tour together from what people wrote (content/) and what the repository has, and
// refuses to when the two disagree. Every refusal names what to change, and all of them come
// at once.

// One version of the repository's files.
export type Source = {
  // The text of a file by its path from the root, "" for a folder, null when there is none.
  read: (path: string) => string | null;
  // The commit or branch that links to the code name.
  ref: string;
};

export type TourSources = {
  groups: Group[];
  components: Record<string, Component>;
  edges: Edge[];
  sections: Section[];
  journeys: Journey[];
  multiplayer: Multiplayer;
  // The address of the repository on GitHub, without a slash at the end.
  repository: string;
  main: Source;
  // Null when the checkout does not have the multiplayer commit. Then what the content says
  // about that branch's code is not checked, and the tour says so in a note.
  multiplayerSource: Source | null;
};

export type ResolvedCode = {
  path: string;
  symbol: string | null;
  // The line the file declares the symbol on. Null without a symbol, or when not checked.
  line: number | null;
  href: string;
};

// How a part of the multiplayer map compares with main's.
export type Standing = "same" | "added" | "changed";

export type MapNode = {
  id: string;
  name: string;
  kind: ComponentKind;
  caption: string;
  group: string | null;
  // Its place on the map's grid: column and row.
  x: number;
  y: number;
  standing: Standing;
};
export type MapEdge = {
  from: string;
  to: string;
  label: string;
  transport: string;
  code: ResolvedCode;
  standing: Standing;
};
export type TourMap = { edition: Edition; nodes: MapNode[]; groups: Group[]; edges: MapEdge[] };

export type ShownCall = {
  from: string;
  to: string;
  label: string;
  does: string;
  transport: string;
  back: boolean;
  code: ResolvedCode;
};

export type TourStep = {
  id: string;
  label: string;
  title: string;
  lead: string;
  points: string[];
  facts: Fact[];
  callout: Callout | null;
  recap: boolean;
  code: ResolvedCode[];
  index: number;
  calls: ShownCall[];
  // The components the step is about.
  active: string[];
  // The components on the map by this step: its own and those of the steps before it.
  visible: string[];
};

export type TourJourney = {
  id: string;
  title: string;
  summary: string;
  edition: Edition;
  section: string;
  steps: TourStep[];
};

export type ComponentCall = { other: string; label: string; transport: string; code: ResolvedCode };

export type TourComponent = {
  id: string;
  name: string;
  kind: ComponentKind;
  caption: string;
  summary: string;
  group: string | null;
  only: Edition | null;
  inMultiplayer: string | null;
  paths: { path: string; href: string }[];
  // The calls each map draws from and to it.
  calls: Record<Edition, { to: ComponentCall[]; from: ComponentCall[] }>;
  // The steps that are about it.
  appearsIn: {
    journey: string;
    journeyTitle: string;
    step: string;
    // The step's place in its journey, from 1.
    number: number;
    title: string;
    edition: Edition;
  }[];
};

export type TourSection = { id: string; title: string; edition: Edition; journeys: string[] };

export type Tour = {
  maps: Record<Edition, TourMap>;
  sections: TourSection[];
  journeys: Record<string, TourJourney>;
  components: Record<string, TourComponent>;
  multiplayer: Multiplayer & { href: string; checked: boolean };
  // What is not wrong but worth a look, such as a component no journey shows.
  notes: string[];
};

const ADDRESS = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// The addresses the tour's other pages live under.
const RESERVED_JOURNEY_IDS = ["components", "multiplayer"];
// What fits under a name on a card of the map.
export const CAPTION_LENGTH = 36;
const EDITIONS: Edition[] = ["main", "multiplayer"];
// What a step's words may run to, in characters of markdown. A step that needs more is two steps.
export const STEP_LIMITS = {
  title: 52,
  lead: 300,
  does: 150,
  points: 5,
  point: 220,
  facts: 4,
  factLabel: 26,
  factValue: 30,
  callout: 260
};

const pairOf = (call: { from: string; to: string }) => `${call.from} → ${call.to}`;

export function buildTour(sources: TourSources): Tour {
  const problems: string[] = [];
  const notes: string[] = [];
  const { components, edges, multiplayer } = sources;

  const isOn = (part: { only?: Edition }, edition: Edition) => !part.only || part.only === edition;
  const sourceOf = (edition: Edition) =>
    edition === "main" ? sources.main : sources.multiplayerSource;
  // The files a part is checked against: the branch that alone has it, and main otherwise.
  const editionOf = (part: { only?: Edition }): Edition => part.only ?? "main";

  if (!/^[0-9a-f]{40}$/.test(multiplayer.commit))
    problems.push("content/multiplayer.ts must name its commit by all 40 characters");
  if (!sources.multiplayerSource)
    notes.push(
      `The checkout does not have commit ${multiplayer.commit.slice(0, 12)} of the multiplayer branch, so what the tour says about that branch's code was not checked. Fetch it with: git fetch origin multiplayer`
    );

  function hrefOf(edition: Edition, path: string, text: string | null, line: number | null) {
    const ref = edition === "main" ? sources.main.ref : multiplayer.commit;
    const kind = text === "" ? "tree" : "blob";
    return `${sources.repository}/${kind}/${ref}/${path}${line ? `#L${line}` : ""}`;
  }

  // Looks a reference up in the files of an edition, and reports what is wrong with it.
  function resolve(reference: CodeReference, edition: Edition, where: string): ResolvedCode {
    const symbol = reference.symbol ?? null;
    const source = sourceOf(edition);
    if (!source) return { path: reference.path, symbol, line: null, href: hrefOf(edition, reference.path, null, null) };
    const on = edition === "main" ? "" : " on the multiplayer branch";
    const text = source.read(reference.path);
    let line: number | null = null;
    if (text === null) problems.push(`${where} names ${reference.path}, which does not exist${on}`);
    else if (symbol) {
      const declared = declaredOn(reference.path, text, symbol);
      if (declared === null)
        problems.push(
          `${where} names ${symbol} in ${reference.path}, a kind of file the build cannot look a name up in. Name the file alone`
        );
      else if (declared === 0)
        problems.push(`${where} names ${symbol} in ${reference.path}, which does not declare it${on}`);
      else line = declared;
    }
    return { path: reference.path, symbol, line, href: hrefOf(edition, reference.path, text, line) };
  }

  const groupIds = new Set<string>();
  for (const group of sources.groups) {
    if (groupIds.has(group.id)) problems.push(`The group "${group.id}" is there twice`);
    groupIds.add(group.id);
  }

  const componentPaths = new Map<string, { path: string; href: string }[]>();
  for (const [id, component] of Object.entries(components)) {
    const where = `Component "${id}"`;
    if (!ADDRESS.test(id)) problems.push(`${where} cannot have that id: it is its address`);
    if (component.group && !groupIds.has(component.group))
      problems.push(`${where} is in the group "${component.group}", which does not exist`);
    if (component.caption.length > CAPTION_LENGTH)
      problems.push(
        `${where} has a caption of ${component.caption.length} characters, and its card fits ${CAPTION_LENGTH}`
      );
    if (component.only === "main" && component.inMultiplayer)
      problems.push(`${where} is only on main, and says what multiplayer changes about it`);
    componentPaths.set(
      id,
      component.paths.map((path) => ({
        path,
        href: resolve({ path }, editionOf(component), where).href
      }))
    );
  }

  // The edges of each map, with their code looked up once.
  const resolvedEdges = new Map<Edge, ResolvedCode>();
  const seenEdges = new Map<string, Edge[]>();
  for (const edge of edges) {
    const where = `The edge ${pairOf(edge)}`;
    const from = components[edge.from];
    const to = components[edge.to];
    if (!from || !to) {
      problems.push(`${where} names a component that content/components.ts does not have`);
      continue;
    }
    if (edge.from === edge.to) problems.push(`${where} goes from a component to itself`);
    for (const edition of EDITIONS)
      if (isOn(edge, edition) && (!isOn(from, edition) || !isOn(to, edition)))
        problems.push(
          `${where} is on the ${edition} map, which lacks one of its two components. Give the edge \`only\``
        );
    const twins = seenEdges.get(pairOf(edge)) ?? [];
    if (twins.some((twin) => EDITIONS.some((edition) => isOn(twin, edition) && isOn(edge, edition))))
      problems.push(`${where} is there twice on one map`);
    seenEdges.set(pairOf(edge), [...twins, edge]);
    resolvedEdges.set(edge, resolve(edge.code, editionOf(edge), where));
  }
  const edgeOf = (from: string, to: string, edition: Edition) =>
    edges.find((edge) => edge.from === from && edge.to === to && isOn(edge, edition));

  const sectionOfJourney = new Map<string, Section>();
  for (const section of sources.sections)
    for (const journey of section.journeys) {
      if (sectionOfJourney.has(journey)) problems.push(`Journey "${journey}" is in two sections`);
      sectionOfJourney.set(journey, section);
      if (!sources.journeys.some(({ id }) => id === journey))
        problems.push(`Section "${section.id}" lists the journey "${journey}", which does not exist`);
    }

  const journeys: Record<string, TourJourney> = {};
  const appearances = new Map<string, TourComponent["appearsIn"]>();
  const shownEdges = new Set<Edge>();
  const seenJourneyIds = new Set<string>();
  for (const journey of sources.journeys) {
    const where = `Journey "${journey.id}"`;
    const edition = journey.edition ?? "main";
    if (!ADDRESS.test(journey.id) || RESERVED_JOURNEY_IDS.includes(journey.id))
      problems.push(`${where} cannot have that id: it is the journey's address`);
    if (seenJourneyIds.has(journey.id)) problems.push(`${where} is there twice`);
    seenJourneyIds.add(journey.id);
    const section = sectionOfJourney.get(journey.id);
    if (!section) problems.push(`${where} is in no section of content/tour.ts`);
    else if ((section.edition ?? "main") !== edition)
      problems.push(`${where} is about ${edition}, and its section "${section.id}" is not`);
    if (journey.steps.length === 0) problems.push(`${where} has no steps`);

    function isKnown(id: string, stepWhere: string) {
      const component = components[id];
      if (component && isOn(component, edition)) return true;
      problems.push(
        component
          ? `${stepWhere} names the component "${id}", which the ${edition} map does not have`
          : `${stepWhere} names the component "${id}", which content/components.ts does not have`
      );
      return false;
    }

    const seenStepIds = new Set<string>();
    const visible: string[] = [];
    let namedAComponent = false;
    const steps: TourStep[] = journey.steps.map((step, index) => {
      const stepWhere = `${where}, step "${step.id}"`;
      if (!ADDRESS.test(step.id))
        problems.push(`${stepWhere} cannot have that id: it is the step's address`);
      if (seenStepIds.has(step.id)) problems.push(`${stepWhere} is there twice`);
      seenStepIds.add(step.id);

      const holds = (what: string, text: string, limit: number) => {
        if (text.trim() === "") problems.push(`${stepWhere} has an empty ${what}`);
        else if (text.length > limit)
          problems.push(`${stepWhere} has a ${what} of ${text.length} characters, and the limit is ${limit}`);
      };
      holds("title", step.title, STEP_LIMITS.title);
      holds("lead", step.lead, STEP_LIMITS.lead);
      const points = step.points ?? [];
      const facts = step.facts ?? [];
      if (points.length > STEP_LIMITS.points)
        problems.push(`${stepWhere} has ${points.length} points, and the limit is ${STEP_LIMITS.points}`);
      if (facts.length > STEP_LIMITS.facts)
        problems.push(`${stepWhere} has ${facts.length} facts, and the limit is ${STEP_LIMITS.facts}`);
      if (facts.length === 1)
        problems.push(`${stepWhere} has one fact. A number on its own belongs in a point`);
      for (const point of points) holds("point", point, STEP_LIMITS.point);
      for (const fact of facts) {
        holds("fact's label", fact.label, STEP_LIMITS.factLabel);
        holds("fact's value", fact.value, STEP_LIMITS.factValue);
      }
      if (step.callout) holds("callout", step.callout.text, STEP_LIMITS.callout);

      const calls: ShownCall[] = [];
      for (const call of step.calls ?? []) {
        const callWhere = `${stepWhere}, the call ${pairOf(call)}`;
        holds(`sentence for the call ${pairOf(call)}`, call.does, STEP_LIMITS.does);
        if (!isKnown(call.from, callWhere) || !isKnown(call.to, callWhere)) continue;
        const edge = edgeOf(call.from, call.to, edition);
        if (!edge) {
          problems.push(
            edgeOf(call.to, call.from, edition)
              ? `${callWhere} is not an edge of the map, which draws it the other way round. Turn it, and give it \`back\` if the step is about what comes back`
              : `${callWhere} is not an edge of the ${edition} map in content/components.ts`
          );
          continue;
        }
        shownEdges.add(edge);
        calls.push({
          from: call.from,
          to: call.to,
          label: call.label ?? edge.label,
          does: call.does,
          transport: edge.transport,
          back: call.back === true,
          code: resolvedEdges.get(edge)!
        });
      }
      const active = [...new Set(calls.flatMap((call) => [call.from, call.to]))];
      for (const id of step.focus ?? [])
        if (isKnown(id, `${stepWhere}, its focus`) && !active.includes(id)) active.push(id);
      // The map frames a step's own components, and for a recap those of every step up to it.
      // With none to frame it has no place to look at.
      const namesAComponent = (step.calls?.length ?? 0) + (step.focus?.length ?? 0) > 0;
      namedAComponent ||= namesAComponent;
      if (step.recap ? !namedAComponent : !namesAComponent)
        problems.push(
          step.recap
            ? `${stepWhere} is a recap, and no step up to it has calls or a focus for the map to show`
            : `${stepWhere} has no calls and no focus, so the map has no component to show for it`
        );
      for (const id of active) {
        if (!visible.includes(id)) visible.push(id);
        if (!appearances.has(id)) appearances.set(id, []);
        appearances.get(id)!.push({
          journey: journey.id,
          journeyTitle: journey.title,
          step: step.id,
          number: index + 1,
          title: step.title,
          edition
        });
      }
      return {
        id: step.id,
        label: step.label,
        title: step.title,
        lead: step.lead,
        points,
        facts,
        callout: step.callout ?? null,
        recap: step.recap === true,
        code: (step.code ?? []).map((reference) => resolve(reference, edition, stepWhere)),
        index,
        calls,
        active,
        visible: [...visible]
      };
    });

    journeys[journey.id] = {
      id: journey.id,
      title: journey.title,
      summary: journey.summary,
      edition,
      section: section?.id ?? "",
      steps
    };
  }

  // On the multiplayer map, a part is added when main lacks it, and changed when the content
  // says what the branch changes about it.
  const standingOf = (part: { only?: Edition; inMultiplayer?: string }, edition: Edition): Standing =>
    edition === "main" ? "same" : part.only === "multiplayer" ? "added" : part.inMultiplayer ? "changed" : "same";
  const mapOf = (edition: Edition): TourMap => ({
    edition,
    groups: sources.groups,
    nodes: Object.entries(components)
      .filter(([, component]) => isOn(component, edition))
      .map(([id, component]) => ({
        id,
        name: component.name,
        kind: component.kind,
        caption: component.caption,
        group: component.group ?? null,
        x: component.at[0],
        y: component.at[1],
        standing: standingOf(component, edition)
      })),
    edges: edges
      .filter((edge) => resolvedEdges.has(edge) && isOn(edge, edition))
      .map((edge) => ({
        from: edge.from,
        to: edge.to,
        label: edge.label,
        transport: edge.transport,
        code: resolvedEdges.get(edge)!,
        standing: standingOf(edge, edition)
      }))
  });

  const tourComponents: Record<string, TourComponent> = {};
  for (const [id, component] of Object.entries(components)) {
    const callsOn = (edition: Edition) => {
      const drawn = edges.filter((edge) => resolvedEdges.has(edge) && isOn(edge, edition));
      const call = (edge: Edge, other: string): ComponentCall => ({
        other,
        label: edge.label,
        transport: edge.transport,
        code: resolvedEdges.get(edge)!
      });
      return {
        to: drawn.filter((edge) => edge.from === id).map((edge) => call(edge, edge.to)),
        from: drawn.filter((edge) => edge.to === id).map((edge) => call(edge, edge.from))
      };
    };
    tourComponents[id] = {
      id,
      name: component.name,
      kind: component.kind,
      caption: component.caption,
      summary: component.summary,
      group: component.group ?? null,
      only: component.only ?? null,
      inMultiplayer: component.inMultiplayer ?? null,
      paths: componentPaths.get(id) ?? [],
      calls: { main: callsOn("main"), multiplayer: callsOn("multiplayer") },
      appearsIn: appearances.get(id) ?? []
    };
    if (!appearances.has(id)) notes.push(`No step of a journey is about the component "${id}"`);
  }
  const notShown = edges.filter((edge) => resolvedEdges.has(edge) && !shownEdges.has(edge));
  if (notShown.length > 0)
    notes.push(
      `The map draws ${notShown.length} ${notShown.length === 1 ? "call" : "calls"} that no step shows: ${notShown.map(pairOf).join(", ")}`
    );

  if (problems.length > 0)
    throw new Error(
      `The tour does not match the repository:\n${problems.map((problem) => `- ${problem}`).join("\n")}`
    );
  return {
    maps: { main: mapOf("main"), multiplayer: mapOf("multiplayer") },
    sections: sources.sections.map((section) => ({
      id: section.id,
      title: section.title,
      edition: section.edition ?? "main",
      journeys: section.journeys
    })),
    journeys,
    components: tourComponents,
    multiplayer: {
      ...multiplayer,
      href: `${sources.repository}/tree/${multiplayer.commit}`,
      checked: sources.multiplayerSource !== null
    },
    notes: [...new Set(notes)]
  };
}
