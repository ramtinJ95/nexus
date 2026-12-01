import { isDeepStrictEqual } from "node:util";
import { HttpError } from "../http-error.ts";
import type { People } from "../people.ts";
import { Refusal } from "../refusal.ts";
import type { SetupStore } from "../setups.ts";
import { isBundleId, type Person } from "../../ids.ts";
import {
  maxBundleBodyChars, maxBundleFiles, maxBundleBytes, maxSetupBytes, maxSetupFiles, setupRoutes as routes,
  type BundleFile, type BundleLeftOut, type BundleRef, type SetupBundle, type SetupKeyLeftOut, type SetupStored, type SetupSync, type SetupUpload,
} from "../../contract/setup.ts";
import { bundleFaults, bundleIdOf, bundleSummary } from "../../setup-bundle.ts";
import { uploadFaults } from "../../setup-scrub.ts";
import { ok, on, type ApiKit, type RouteEntry } from "./kit.ts";
import type { Caller, Policy } from "./access.ts";

/**
 * A person syncs and reads only their own setup, so no route that writes names a person, and no node, pylon or the
 * control plane passes the person role. An admin reads any person's paths and sizes, never a file's content. No refusal
 * repeats a file's content.
 */
const own = (action: string) => ({ role: "person", action }) satisfies Policy;
const readPerson = "read a person's setup";

const soloInstall = () => new Refusal("conflict", "a solo install keeps no setup of one person's. Its one person's own config goes into the common dotfiles layer, which control.json's dotfiles names", "solo-install");

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

const keyed = (value: unknown, keys: string): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).sort().join() === keys;

/** `{"id", "plugins", "skills", "codexSkills"?, "leftOut"}`, or null. Its plugins and skills are checked against the bundle it names. */
function bundleRefOf(value: unknown): BundleRef | null | undefined {
  if (value === null) return null;
  if ((!keyed(value, "id,leftOut,plugins,skills") && !keyed(value, "codexSkills,id,leftOut,plugins,skills")) || !isBundleId(value.id) || !Array.isArray(value.plugins) || !Array.isArray(value.skills)) return undefined;
  if (value.codexSkills !== undefined && (!Array.isArray(value.codexSkills) || !value.codexSkills.every((skill) => isText(skill, 256)))) return undefined;
  const leftOk = (l: unknown): l is BundleLeftOut => (keyed(l, "what,why") || keyed(l, "path,what,why")) && isText(l.what, 512) && isText(l.why, 512) && (l.path === undefined || isText(l.path, 1024));
  if (!Array.isArray(value.leftOut) || value.leftOut.length > maxBundleFiles || !value.leftOut.every(leftOk)) return undefined;
  return value as unknown as BundleRef;
}

/**
 * A body that is `{"files": [{path, content}], "leftOut": [{path, key, why}], "bundle": {...} | null}` and nothing else.
 * A schema's refusal would quote a value, which may be a file's content.
 */
function syncOf(body: unknown): SetupSync {
  const { files, leftOut, bundle } = keyed(body, "bundle,files,leftOut") ? body : {};
  const fileOk = (f: unknown): f is SetupUpload => keyed(f, "content,path") && isText(f.path, 256) && isText(f.content, maxSetupBytes);
  const leftOk = (l: unknown): l is SetupKeyLeftOut => keyed(l, "key,path,why") && isText(l.path, 256) && isText(l.key, 256) && isText(l.why, 512);
  const ref = bundleRefOf(bundle);
  if (!Array.isArray(files) || !files.every(fileOk) || !Array.isArray(leftOut) || leftOut.length > 64 || !leftOut.every(leftOk) || ref === undefined) {
    throw new HttpError(400, 'the body must be {"files": [{"path": string, "content": string}, ...], "leftOut": [{"path": string, "key": string, "why": string}, ...], "bundle": {"id": string, "plugins": [...], "skills": [...], "codexSkills"?: [...], "leftOut": [{"what": string, "why": string, "path"?: string}, ...]} or null} and nothing else');
  }
  return { files, leftOut, bundle: ref };
}

/** A body that is a SetupBundle and nothing else, each file with an `executable` that is only ever true. */
function bundleOf(body: unknown): SetupBundle {
  const pluginOk = (p: unknown) => keyed(p, "id,version") && isText(p.id, 256) && isText(p.version, 256);
  const fileOk = (f: unknown): f is BundleFile => (keyed(f, "content,path") || (keyed(f, "content,executable,path") && f.executable === true)) && isText(f.path, 1024) && isText(f.content, maxBundleBytes);
  if ((!keyed(body, "files,plugins,skills") && !keyed(body, "codexSkills,files,plugins,skills")) || !Array.isArray(body.plugins) || !body.plugins.every(pluginOk) || !Array.isArray(body.skills) || !body.skills.every((skill) => isText(skill, 256))
    || (body.codexSkills !== undefined && (!Array.isArray(body.codexSkills) || !body.codexSkills.every((skill) => isText(skill, 256))))
    || !Array.isArray(body.files) || !body.files.every(fileOk)) {
    throw new HttpError(400, 'the body must be {"plugins": [{"id": string, "version": string}, ...], "skills": [string, ...], "codexSkills"?: [string, ...], "files": [{"path": string, "content": string, "executable"?: true}, ...]} and nothing else');
  }
  return body as unknown as SetupBundle;
}

function checked(sync: SetupSync): SetupSync {
  if (sync.files.length > maxSetupFiles) throw new HttpError(400, `the setup was not stored: a pylon is given at most ${maxSetupFiles} files, and it has ${sync.files.length}`);
  const paths = sync.files.map((f) => f.path);
  const twice = paths.filter((path, i) => paths.indexOf(path) !== i);
  const faults = [...twice.map((path) => `${path} is given twice`), ...uploadFaults(sync.files)];
  if (faults.length > 0) throw new HttpError(400, `the setup was not stored: ${faults.join("; ")}`);
  return sync;
}

export function setupRoutes(kit: Pick<ApiKit, "personAs">, people: People, store: SetupStore, now: () => number): readonly RouteEntry[] {
  const view = async (person: Person): Promise<SetupStored> => ({ person, ...await store.stored(person) });
  function personFor(r: Caller, action: string): Person {
    if (!people.shared) throw soloInstall();
    const person = kit.personAs(r);
    if (person === null) throw new Refusal("forbidden", `only a person in control.json's people may ${action}`);
    return person;
  }

  return [
    on(routes.show, own("read their own setup"), async (_, r) => ok(await view(personFor(r, "read their own setup")))),
    on(routes.sync, own("sync their own setup"), async (_, r) => {
      const person = personFor(r, "sync their own setup");
      const sync = checked(syncOf(await r.body()));
      const ref = sync.bundle;
      const held = ref === null ? null : await store.bundle(person, ref.id);
      if (ref !== null && held === null) throw new Refusal("conflict", `${person} holds no bundle ${ref.id}, so the setup was not stored. Run nexus setup sync again`);
      if (ref !== null && !isDeepStrictEqual({ plugins: ref.plugins, skills: ref.skills, ...(ref.codexSkills === undefined ? {} : { codexSkills: ref.codexSkills }) }, bundleSummary(held!.bundle, ref.leftOut))) {
        throw new HttpError(400, `the setup was not stored: its plugins and skills are not those of bundle ${ref.id}`);
      }
      await store.sync(person, { ...sync, bundle: ref === null ? null : { ...ref, bytes: held!.bytes, sha256: held!.sha256 } }, now());
      return ok(await view(person));
    }),
    on(routes.bundle, own("upload their own bundle of plugins and skills"), async (_, r) => {
      const person = personFor(r, "upload their own bundle of plugins and skills");
      const bundle = bundleOf(await r.body(undefined, maxBundleBodyChars));
      const faults = bundleFaults(bundle);
      if (faults.length > 0) throw new HttpError(400, `the bundle was not stored: ${faults.join("; ")}`);
      const id = bundleIdOf(bundle);
      return ok({ id, ...await store.putBundle(person, bundle, id) });
    }),
    on(routes.person, { role: "admin", action: readPerson, solo: { role: "person", action: readPerson } }, async ({ person }) => {
      if (!people.shared) throw soloInstall();
      if (!people.roles.has(person as Person)) throw new HttpError(404, `no person ${person} in control.json's people`);
      return ok(await view(person as Person));
    }),
  ];
}
