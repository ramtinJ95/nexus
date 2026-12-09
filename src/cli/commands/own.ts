import { maxGrantHosts, ownRoutes, type Own, type OwnSecret } from "../../contract/own.ts";
import { request } from "../client.ts";
import type { Command } from "../command.ts";
import { listText, table } from "../format.ts";

const secretText = (secret: OwnSecret) => `${secret.name} → ${secret.hosts.join(", ")}`;
const ownText = (own: Own) => `Hosts and secrets of ${own.person}, for their own pylons from each one's start:\nhosts: ${listText(own.hosts, ", ")}\nsecrets: ${listText(own.secrets.map(secretText), "; ")}`;

export const ownCommands: Readonly<Record<string, Command>> = {
  own: {
    help: ["  nexus own", "    the hosts and secrets you added for your own pylons, by name and host, never a value"],
    args: [0, 0],
    async run(api) {
      const own = await request(api, ownRoutes.list, {});
      return { json: own, text: ownText(own) };
    },
  },
  "host add": {
    help: ["  nexus host add <host>", "    let your own pylons reach <host>, one hostname, from their next start"],
    args: [1, 1],
    async run(api, [host]) {
      const own = await request(api, ownRoutes.addHost, { host: host! });
      return { json: own, text: `Your pylons reach ${host} from their next start. A running pylon keeps the hosts it started with.\n${ownText(own)}` };
    },
  },
  "host remove": {
    help: ["  nexus host remove <host>", "    stop your new pylons reaching <host>; a running pylon keeps the hosts it started with"],
    args: [1, 1],
    async run(api, [host]) {
      const own = await request(api, ownRoutes.removeHost, { host: host! });
      return { json: own, text: `Removed ${host}, if you had added it. A running pylon keeps the hosts it started with.\n${ownText(own)}` };
    },
  },
  "secret set": {
    help: ["  nexus secret set <NAME> <host>... < VALUE", "    give your own pylons the secret NAME, read from stdin, which they send only to each <host>, from their next start"],
    args: [2, 1 + maxGrantHosts],
    async run(api, [name, ...hosts], _, __, { io }) {
      const { readPipedSecret } = await import("../prompt.ts");
      const value = await readPipedSecret(io.stdin, "nexus secret set", "value", `nexus secret set ${name} ${hosts.join(" ")}`);
      const own = await request(api, ownRoutes.setSecret, { name: name!, body: { value, hosts } });
      return { json: own, text: `Stored your secret ${name}. Your pylons get it from their next start, and a running one gets a changed value when its node's probe next restarts.\n${ownText(own)}` };
    },
  },
  "secret remove": {
    help: ["  nexus secret remove <NAME>", "    remove your secret NAME; a running pylon keeps its value until its node's probe restarts"],
    args: [1, 1],
    async run(api, [name]) {
      const own = await request(api, ownRoutes.removeSecret, { name: name! });
      return { json: own, text: `Removed your secret ${name}, if you had one. A running pylon keeps its value until its node's probe restarts.\n${ownText(own)}` };
    },
  },
  people: {
    help: ["  nexus people", "    each person's role and the hosts and secrets they added, by name and host, never a value; for an admin"],
    args: [0, 0],
    async run(api) {
      const { people } = await request(api, ownRoutes.people, {});
      return { json: { people }, text: table(["Person", "Role", "Hosts", "Secrets"], people.map((p) => [p.person, p.role, listText(p.hosts, ", "), listText(p.secrets.map(secretText), "; ")])) };
    },
  },
};
