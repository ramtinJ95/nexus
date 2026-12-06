import { isDeepStrictEqual } from "node:util";
import { HttpError } from "../http-error.ts";
import { operator, type People } from "../people.ts";
import { bundleNotHeld, type SetupStore } from "../setups.ts";
import { isBundleId, type Person } from "../../ids.ts";
import {
  maxBundleBodyChars, maxBundleFiles, maxBundleBytes, maxPromptPrefixChars, maxPromptPrefixes, maxSetupBytes, maxSetupFiles, setupRoutes as routes,
  type BundleFile, type PromptPrefixes, type BundleLeftOut, type BundleRef, type BundleSkills, type SetupBundle, type SetupKeyLeftOut, type SetupStored, type SetupSync, type SetupUpload,
} from "../../contract/setup.ts";
import { bundleFaults, bundleIdOf, bundleSummary } from "../../setup-bundle.ts";
import { promptPrefixFault, uploadFaults } from "../../setup-scrub.ts";
import { harnessIdPattern } from "../../protocol/harnesses.ts";
import { isStrictObject, ok, on, type ApiKit, type RouteEntry } from "./kit.ts";
import { adminPolicy, ownPolicy, type Caller } from "./access.ts";

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

/** Each harness's skills, whose harnesses bundleFaults checks, or a sync's against the bundle it names. */
const isSkills = (value: unknown): value is BundleSkills =>
  typeof value === "object" && value !== null && !Array.isArray(value)
  && Object.entries(value).every(([harness, list]) => isText(harness, 64) && Array.isArray(list) && list.every((skill) => isText(skill, 256)));

/**
 * A CLI before 0.100.0 lists Claude Code's skills as an array and Codex's as `codexSkills`, and reads them so. Its upload,
 * and its read, which sends no `skills=by-harness`, is refused with what to do, not with a shape it cannot parse.
 */
const oldCli = () => new HttpError(400, "this CLI is older than this control plane's Nexus 0.100.0, whose bundle lists each harness's skills under skills. Run git pull in the nexus checkout, then deploy/mac/install");
function refuseOldCli(value: unknown): void {
  if (typeof value === "object" && value !== null && (Array.isArray((value as { skills?: unknown }).skills) || Object.hasOwn(value, "codexSkills"))) throw oldCli();
}
function refuseOldRead(query: { skills?: string }): void {
  if (query.skills !== "by-harness") throw oldCli();
}

function bundleRefOf(value: unknown): BundleRef | null | undefined {
  if (value === null) return null;
  refuseOldCli(value);
  if (!isStrictObject(value, ["id", "plugins", "skills", "leftOut"]) || !isBundleId(value.id) || !Array.isArray(value.plugins) || !isSkills(value.skills)) return undefined;
  const leftOk = (l: unknown): l is BundleLeftOut =>
    isStrictObject(l, ["what", "why"], ["path"]) && isText(l.what, 512) && isText(l.why, 512) && (l.path === undefined || isText(l.path, 1024));
  if (!Array.isArray(value.leftOut) || value.leftOut.length > maxBundleFiles || !value.leftOut.every(leftOk)) return undefined;
  return value as unknown as BundleRef;
}

/**
 * A body that is `{"files": [{path, content}], "leftOut": [{path, key, why}], "bundle": {...} | null, "promptPrefix"?: {"<harness>": string} | null}` and nothing else.
 * A schema's refusal would quote a value, which may be a file's content.
 */
function syncOf(body: unknown): SetupSync {
  const { files, leftOut, bundle, promptPrefix } = isStrictObject(body, ["files", "leftOut", "bundle"], ["promptPrefix"]) ? body : {};
  const fileOk = (f: unknown): f is SetupUpload => isStrictObject(f, ["path", "content"]) && isText(f.path, 256) && isText(f.content, maxSetupBytes);
  const leftOk = (l: unknown): l is SetupKeyLeftOut => isStrictObject(l, ["path", "key", "why"]) && isText(l.path, 256) && isText(l.key, 256) && isText(l.why, 512);
  const ref = bundleRefOf(bundle);
  const prefixOk = promptPrefix === undefined || promptPrefix === null || (typeof promptPrefix === "object" && !Array.isArray(promptPrefix)
    && Object.keys(promptPrefix).length <= maxPromptPrefixes && Object.entries(promptPrefix).every(([harness, prefix]) => harnessIdPattern.test(harness) && isText(prefix, maxPromptPrefixChars)));
  if (!Array.isArray(files) || !files.every(fileOk) || !Array.isArray(leftOut) || leftOut.length > 64 || !leftOut.every(leftOk) || ref === undefined || !prefixOk) {
    throw new HttpError(400, 'the body must be {"files": [{"path": string, "content": string}, ...], "leftOut": [{"path": string, "key": string, "why": string}, ...], "bundle": {"id": string, "plugins": [...], "skills": {"<harness>": [string, ...], ...}, "leftOut": [{"what": string, "why": string, "path"?: string}, ...]} or null, "promptPrefix"?: {"<harness>": string, ...} or null} and nothing else');
  }
  return { files, leftOut, bundle: ref, ...promptPrefix === undefined ? {} : { promptPrefix: promptPrefix as PromptPrefixes | null } };
}

function bundleOf(body: unknown): SetupBundle {
  const pluginOk = (p: unknown) => isStrictObject(p, ["id", "version"]) && isText(p.id, 256) && isText(p.version, 256);
  const fileOk = (f: unknown): f is BundleFile =>
    isStrictObject(f, ["path", "content"], ["executable"]) && (f.executable === undefined || f.executable === true) && isText(f.path, 1024) && isText(f.content, maxBundleBytes);
  refuseOldCli(body);
  if (!isStrictObject(body, ["plugins", "skills", "files"]) || !Array.isArray(body.plugins) || !body.plugins.every(pluginOk) || !isSkills(body.skills)
    || !Array.isArray(body.files) || !body.files.every(fileOk)) {
    throw new HttpError(400, 'the body must be {"plugins": [{"id": string, "version": string}, ...], "skills": {"<harness>": [string, ...], ...}, "files": [{"path": string, "content": string, "executable"?: true}, ...]} and nothing else');
  }
  return body as unknown as SetupBundle;
}

function checked(sync: SetupSync): SetupSync {
  if (sync.files.length > maxSetupFiles) throw new HttpError(400, `the setup was not stored: a pylon is given at most ${maxSetupFiles} files, and it has ${sync.files.length}`);
  const paths = sync.files.map((f) => f.path);
  const twice = paths.filter((path, i) => paths.indexOf(path) !== i);
  const prefixFaults = Object.entries(sync.promptPrefix ?? {}).flatMap(([harness, prefix]) => { const fault = promptPrefixFault(prefix); return fault === null ? [] : [`${harness}: ${fault}`]; });
  const faults = [
    ...twice.map((path) => `${path} is given twice`),
    ...uploadFaults(sync.files),
    ...prefixFaults,
  ];
  if (faults.length > 0) throw new HttpError(400, `the setup was not stored: ${faults.join("; ")}`);
  return sync;
}

export function setupRoutes(kit: Pick<ApiKit, "requirePerson" | "registry">, people: People, store: SetupStore): readonly RouteEntry[] {
  const view = async (person: Person): Promise<SetupStored> => ({ person, ...await store.stored(person) });
  const personFor = (r: Caller, action: string): Person => kit.requirePerson(r, action);

  return [
    on(routes.show, ownPolicy("read their own setup"), async (_, r) => {
      refuseOldRead(r.query);
      return ok(await view(personFor(r, "read their own setup")));
    }),
    on(routes.sync, ownPolicy("sync their own setup"), async (_, r) => {
      const person = personFor(r, "sync their own setup");
      const sync = checked(syncOf(await r.body()));
      const ref = sync.bundle;
      const held = ref === null ? null : await store.bundle(person, ref.id);
      if (ref !== null && held === null) throw bundleNotHeld(person, ref.id);
      if (ref !== null && !isDeepStrictEqual({ plugins: ref.plugins, skills: ref.skills }, bundleSummary(held!.bundle, ref.leftOut))) {
        throw new HttpError(400, `the setup was not stored: its plugins and skills are not those of bundle ${ref.id}`);
      }
      await store.sync(person, { ...sync, bundle: ref === null ? null : { ...ref, bytes: held!.bytes, sha256: held!.sha256 } }, kit.registry.now());
      return ok(await view(person));
    }),
    on(routes.bundle, ownPolicy("upload their own bundle of plugins and skills"), async (_, r) => {
      const person = personFor(r, "upload their own bundle of plugins and skills");
      const bundle = bundleOf(await r.body(undefined, maxBundleBodyChars));
      const faults = bundleFaults(bundle);
      if (faults.length > 0) throw new HttpError(400, `the bundle was not stored: ${faults.join("; ")}`);
      const id = bundleIdOf(bundle);
      return ok({ id, ...await store.putBundle(person, bundle, id) });
    }),
    on(routes.person, adminPolicy("read a person's setup"), async ({ person }, r) => {
      refuseOldRead(r.query);
      if (!people.shared) {
        if (person === operator) return ok(await view(operator));
        throw new HttpError(404, `no person ${person}; this install is solo, whose one person is ${operator}`);
      }
      if (!people.roles.has(person as Person)) throw new HttpError(404, `no person ${person} in control.json's people`);
      return ok(await view(person as Person));
    }),
  ];
}
