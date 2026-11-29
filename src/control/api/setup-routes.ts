import { HttpError } from "../http-error.ts";
import type { People } from "../people.ts";
import { Refusal } from "../refusal.ts";
import type { SetupStore } from "../setups.ts";
import type { Person } from "../../ids.ts";
import { maxSetupBytes, maxSetupFiles, setupRoutes as routes, type SetupKeyLeftOut, type SetupStored, type SetupSync, type SetupUpload } from "../../contract/setup.ts";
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

/** A body that is `{"files": [{path, content}], "leftOut": [{path, key, why}]}` and nothing else. A schema's refusal would quote a value, which may be a file's content. */
function syncOf(body: unknown): SetupSync {
  const { files, leftOut } = typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).sort().join() === "files,leftOut" ? body as { files?: unknown; leftOut?: unknown } : {};
  const fileOk = (f: unknown): f is SetupUpload => typeof f === "object" && f !== null && Object.keys(f).sort().join() === "content,path" && isText((f as SetupUpload).path, 256) && isText((f as SetupUpload).content, maxSetupBytes);
  const leftOk = (l: unknown): l is SetupKeyLeftOut => typeof l === "object" && l !== null && Object.keys(l).sort().join() === "key,path,why" && isText((l as SetupKeyLeftOut).path, 256) && isText((l as SetupKeyLeftOut).key, 256) && isText((l as SetupKeyLeftOut).why, 512);
  if (!Array.isArray(files) || !files.every(fileOk) || !Array.isArray(leftOut) || leftOut.length > 64 || !leftOut.every(leftOk)) {
    throw new HttpError(400, 'the body must be {"files": [{"path": string, "content": string}, ...], "leftOut": [{"path": string, "key": string, "why": string}, ...]} and nothing else');
  }
  return { files, leftOut };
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
      await store.sync(person, checked(syncOf(await r.body())), now());
      return ok(await view(person));
    }),
    on(routes.person, { role: "admin", action: readPerson, solo: { role: "person", action: readPerson } }, async ({ person }) => {
      if (!people.shared) throw soloInstall();
      if (!people.roles.has(person as Person)) throw new HttpError(404, `no person ${person} in control.json's people`);
      return ok(await view(person as Person));
    }),
  ];
}
