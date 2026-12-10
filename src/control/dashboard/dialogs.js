// The start and new-project dialogs, which start a thread and add a project, and the page's keyboard shortcuts.
import { startHint } from "./start-hint.ts";
import { request } from "./request.js";
import { threadRoutes } from "../../contract/threads.ts";
import { projectRoutes } from "../../contract/projects.ts";
import { onSwap, refreshAfter, showError } from "./page.js";
import { setOpen } from "./nav.js";
import { matchesShortcut, shortcutsById } from "./keybindings.js";
import { startForm } from "./start-form.js";
import { pageUrls } from "./contract.ts";

export const dialog = document.getElementById("start-dialog");
export const projectDialog = document.getElementById("project-dialog");

function updateStartHint() {
  const form = document.getElementById("start");
  const project = form?.querySelector("input[name=project]:checked");
  if (form === null || project === null || project === undefined) return;
  const node = form.elements.node.value || project.dataset.node;
  const branch = form.elements.branch.value || project.dataset.branch;
  form.querySelector("#start-node option[value='']").textContent = `${project.dataset.node} (project default)`;
  form.elements.branch.placeholder = project.dataset.branch;
  form.elements.cpus.placeholder = project.dataset.cpus;
  form.elements.memoryGiB.placeholder = project.dataset.memoryGib;
  form.elements.diskGiB.placeholder = project.dataset.diskGib;
  const hint = document.getElementById("start-hint");
  const parts = startHint({ node, image: hint.dataset.image || null, branch, scratch: project.dataset.scratch !== undefined });
  hint.replaceChildren(...parts.map(({ text, look }) => look === undefined ? text : Object.assign(document.createElement(look), { textContent: text })));
}

/**
 * Shows the fields of the worker picked and disables the others', so the form sends none of them. Another agent's
 * worker takes the prompt and the model as Claude's does, and a blank agent is the builder seat's. A worker's title is optional, as it defaults to the prompt's
 * first line.
 */
function syncWorker(form) {
  const worker = form.elements.worker.value;
  const named = worker === "agent", claude = named || worker === "claude";
  const agent = form.querySelector("#start-agent-fields");
  if (agent !== null) agent.hidden = agent.disabled = !named;
  form.querySelector("#start-claude-fields").hidden = !claude;
  for (const hint of form.querySelectorAll("[data-worker-hint]")) hint.hidden = hint.dataset.workerHint !== worker;
  const model = form.elements.model;
  model.dataset.claudePlaceholder ??= model.placeholder;
  model.placeholder = named ? "The agent's default" : model.dataset.claudePlaceholder;
  form.elements.claude.placeholder = named ? "What should the agent do?" : "What should Claude do?";
  // A shared install offers Claude Code alone, so its form has no Nexus agent fields.
  const harness = form.querySelector("#start-harness-fields");
  if (harness !== null) harness.hidden = claude;
  form.elements.claude.disabled = !claude;
  model.disabled = !claude;
  if (form.elements.planning !== undefined) form.elements.planning.disabled = claude;
  form.elements.title.required = !claude;
  form.elements.title.placeholder = claude ? "The prompt's first line" : "What should this thread do?";
  form.querySelector("#start-title-label").textContent = claude ? "Title (optional)" : "Title";
}
document.addEventListener("change", (event) => {
  if (event.target instanceof HTMLInputElement && event.target.name === "worker" && event.target.form?.matches("#start")) syncWorker(event.target.form);
});

const { projectRadios, selectProject, formDrafts, restoreDrafts, restoreStart } = startForm({ starting: () => starting, syncWorker, updateStartHint, showError });
onSwap((regions) => {
  const drafts = formDrafts(regions);
  return () => {
    restoreDrafts(drafts);
    restoreStart(drafts);
  };
});

export async function openStart(project, title) {
  if (dialog === null) return;
  setOpen(null);
  // The project is picked before the dialog shows, so it never opens on another. The dialog's projects refresh with
  // the page, so a project added since the last poll may be on its way.
  if (project) {
    if (!projectRadios().some((r) => r.value === project)) await refreshAfter();
    selectProject(project);
  }
  if (!dialog.open) dialog.showModal();
  const input = document.getElementById("start-title");
  if (title && input !== null) input.value = title;
  updateStartHint();
}
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest("[data-start]") : null;
  if (link === null || dialog === null) return;
  event.preventDefault();
  void openStart(link.dataset.start, link.dataset.title);
});
dialog?.addEventListener("close", () => {
  if (pageUrls.newThread.pattern.test(location.pathname)) history.replaceState(null, "", pageUrls.home.href());
});
document.addEventListener("input", (event) => {
  if (event.target instanceof Element && event.target.closest("#start") !== null) updateStartHint();
});

// ⌘↵ submits as well as the button, so a second press while the first is in flight must not start a second thread.
let starting = false;
document.addEventListener("submit", async (event) => {
  if (!event.target.matches("#start")) return;
  event.preventDefault();
  if (starting) return;
  starting = true;
  const form = event.target;
  // Empty optional fields mean the project's defaults, which the API applies when the field is absent. The size
  // fields go in `resources`, as the API takes them. The worker picked shows in which fields are sent.
  const { cpus, memoryGiB, diskGiB, ...body } = Object.fromEntries([...new FormData(form)].filter(([key, value]) => value !== "" && key !== "worker"));
  const resources = Object.fromEntries(Object.entries({ cpus, memoryGiB, diskGiB }).flatMap(([key, value]) => value === undefined ? [] : [[key, Number(value)]]));
  if (Object.keys(resources).length > 0) body.resources = resources;
  if (body.planning !== undefined) body.planning = true;
  // The API takes another agent's first prompt as its message, and resolves `default` from the builder seat.
  if (form.elements.worker.value === "agent") {
    body.agent ??= "default";
    body.message = body.claude;
    delete body.claude;
  }
  form.querySelector("button[type=submit]").disabled = true;
  try {
    const thread = await request(threadRoutes.start, { body });
    location.assign(pageUrls.thread.href(thread.id));
  } catch (err) {
    starting = false;
    showError("start-error", err);
    // The footer stays in view while the body scrolls, so the error line above it may not be: scroll down to it.
    dialog.scrollTop = dialog.scrollHeight;
    const submit = document.querySelector("#start button[type=submit]");
    if (submit !== null) submit.disabled = false;
  }
});

export function openProject() {
  if (projectDialog === null) return;
  setOpen(null);
  // Offered from the start dialog when there is no project to start a thread on.
  if (dialog?.open) dialog.close();
  if (!projectDialog.open) projectDialog.showModal();
}
document.addEventListener("click", (event) => {
  const link = event.target instanceof Element ? event.target.closest("[data-new-project]") : null;
  if (link === null || projectDialog === null) return;
  event.preventDefault();
  openProject();
});
projectDialog?.addEventListener("close", () => {
  if (pageUrls.newProject.pattern.test(location.pathname)) history.replaceState(null, "", pageUrls.home.href());
});

/** A scratch project has no URL to ask for, and its branch is the empty repository's first. */
function syncRepoKind(form) {
  const scratch = form.elements.repoKind.value === "scratch";
  const url = form.elements.repoUrl;
  url.disabled = scratch;
  url.hidden = scratch;
  form.querySelector("label[for=project-repo]").hidden = scratch;
  form.querySelector("label[for=project-branch]").textContent = scratch ? "Initial branch" : "Branch";
}
document.addEventListener("change", (event) => {
  if (event.target instanceof HTMLInputElement && event.target.name === "repoKind" && event.target.form?.matches("#project")) syncRepoKind(event.target.form);
});

// The project `nexus project add` sends: the dialog's fields, and the GitHub grant when asked for. The API fills
// the rest with a project's defaults. Once added, the start dialog opens on it, as the dashboard's next step for a project is its first thread.
let adding = false;
document.addEventListener("submit", async (event) => {
  // Not event.target.id: a form's field named "id" shadows its id.
  if (!event.target.matches("#project")) return;
  event.preventDefault();
  if (adding) return;
  adding = true;
  const form = event.target;
  const field = (name) => form.elements[name].value.trim();
  const submit = form.querySelector("button[type=submit]");
  submit.disabled = true;
  try {
    const project = await request(projectRoutes.add, { body: {
      id: field("id"), repoUrl: form.elements.repoKind.value === "scratch" ? null : field("repoUrl"), defaultBranch: field("defaultBranch"), defaultNode: field("defaultNode"),
      ...form.elements.github.checked ? { secrets: [JSON.parse(form.dataset.githubGrant)] } : {},
    } });
    // This dialog closes once the start dialog is open on the project, so the page never shows neither. Its close
    // also moves the address off /projects/new, which would discard a refresh that read the page before it.
    await openStart(project.id);
    projectDialog.close();
    form.reset();
    syncRepoKind(form);
    showError("project-error", null);
  } catch (err) {
    showError("project-error", err);
    projectDialog.scrollTop = projectDialog.scrollHeight;
  } finally {
    adding = false;
    submit.disabled = false;
  }
});

document.addEventListener("keydown", (event) => {
  if (matchesShortcut("submit", event)) {
    const form = event.target instanceof Element ? event.target.closest(shortcutsById.submit.selector) : null;
    if (form === null) return;
    event.preventDefault();
    form.requestSubmit(form.querySelector("#send"));
  } else if (matchesShortcut("queue", event) && event.target instanceof Element && event.target.closest("#prompt") !== null) {
    event.preventDefault();
    const queue = document.getElementById("queue");
    if (queue !== null) queue.form.requestSubmit(queue);
  } else if (matchesShortcut("escape", event) && document.body.dataset.open !== undefined) {
    setOpen(null);
  } else if (matchesShortcut("start", event) && dialog !== null) {
    // Browsers keep ⌘N for a new window, so the shortcut is the bare key.
    event.preventDefault();
    openStart(null);
  }
});
