/** It imports only route.ts at run time, so a browser can bundle it. */
import { route } from "./route.ts";

export const personRoles = ["admin", "engineer"] as const;
export type PersonRole = (typeof personRoles)[number];

export const maxGrantHosts = 16;

export interface OwnSecret { name: string; hosts: readonly string[] }
/** What a person added for their own pylons, as every route answers it: names and hosts, never a value. */
export interface Own { person: string; hosts: readonly string[]; secrets: readonly OwnSecret[] }
interface PersonAdded extends Own { role: PersonRole }
interface PeopleAdded { people: readonly PersonAdded[] }

export const ownRoutes = {
  list: route<Own>()("GET", "/v1/own"),
  addHost: route<Own>()("PUT", "/v1/own/hosts/{host}"),
  removeHost: route<Own>()("DELETE", "/v1/own/hosts/{host}"),
  setSecret: route<Own, { value: string; hosts: string[] }>()("PUT", "/v1/own/secrets/{name}"),
  removeSecret: route<Own>()("DELETE", "/v1/own/secrets/{name}"),
  people: route<PeopleAdded>()("GET", "/v1/people"),
} as const;
