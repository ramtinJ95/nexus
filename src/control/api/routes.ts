/**
 * Assembles every feature route module for the control-plane API, handing each the narrow slice of the kit and options
 * it reads.
 */
import type { DoctorReport } from "../../contract/reports.ts";
import type { NodeName } from "../../foundation/ids.ts";
import type { NodeHealth } from "../../protocol/client.ts";
import { harnesses, type HarnessDefinition } from "../../protocol/harnesses.ts";
import type { GitIdentity } from "../../protocol/spawn.ts";
import type { AntigravityLogins } from "../antigravity-login.ts";
import type { Features } from "../features.ts";
import type { ChatgptLogins, GithubLogins } from "../login-flows.ts";
import { githubIdentity, type LoginStore } from "../logins.ts";
import type { PylonOverlay } from "../overlay.ts";
import { solo, type People } from "../people.ts";
import type { SetupStore } from "../setups.ts";
import type { PortRange } from "../thread-store.ts";
import { configRoutes, type ConfigFacts } from "./config-routes.ts";
import { dashboardRoutes } from "./dashboard-routes.ts";
import { doctorRoutes } from "./doctor-routes.ts";
import { imageRoutes } from "./image-routes.ts";
import type { ApiKit, RouteEntry } from "./kit.ts";
import { loginRoutes } from "./login-routes.ts";
import { nodeRoutes } from "./node-routes.ts";
import { ownRoutes } from "./own-routes.ts";
import { pipelineRoutes } from "./pipeline-routes.ts";
import { projectRoutes } from "./project-routes.ts";
import { pylonRoutes } from "./pylon-routes.ts";
import { questionRoutes } from "./question-routes.ts";
import { releaseRoutes, type DeploymentOptions } from "./release-routes.ts";
import { reviewRoutes } from "./review-routes.ts";
import { setupRoutes } from "./setup-routes.ts";
import { streamRoutes } from "./stream-routes.ts";
import { threadRoutes } from "./thread-routes.ts";
import { usageRoutes } from "./usage-routes.ts";

export interface FeatureRoutesOptions {
  auth: {
    people?: People;
    deployment?: DeploymentOptions;
    logins: LoginStore;
    setups: SetupStore;
    chatgpt?: ChatgptLogins;
    antigravity?: AntigravityLogins;
    githubLogins?: GithubLogins;
    githubIdentity?: (token: string) => Promise<GitIdentity>;
  };
  services: {
    dotfiles?: PylonOverlay["dotfiles"];
    harnessDefinitions?: Readonly<Record<string, HarnessDefinition>>;
    nexusAgentOff?: string | undefined;
    previewPorts: PortRange;
    health(): DoctorReport | null;
  };
  features: Features & { config?: ConfigFacts };
}

/** Every route but those of the server's own state and the callers it knows. */
export function featureRoutes(kit: ApiKit, options: FeatureRoutesOptions, nodeHealth: (name: NodeName) => Promise<NodeHealth>): readonly RouteEntry[] {
  const { auth, services, features } = options;
  const known = services.harnessDefinitions ?? harnesses;
  const people = auth.people ?? solo;
  return [
    ...dashboardRoutes(kit, { features, health: services.health, setups: auth.setups, harnessDefinitions: services.harnessDefinitions }, nodeHealth),
    ...releaseRoutes(kit, { deployment: auth.deployment, features }),
    ...streamRoutes(kit),
    ...projectRoutes(kit, features, known),
    ...usageRoutes(kit, features),
    ...nodeRoutes(kit, nodeHealth, services.dotfiles),
    ...threadRoutes(kit, features, known),
    ...pipelineRoutes(kit, features, known),
    ...reviewRoutes(kit, features),
    ...questionRoutes(kit, features),
    ...pylonRoutes(kit, { previewPorts: services.previewPorts, logins: auth.logins, nexusAgentOff: services.nexusAgentOff }),
    ...imageRoutes(kit, features),
    ...doctorRoutes(kit, { features, health: services.health }),
    ...features.config === undefined ? [] : configRoutes(kit, features.config),
    ...loginRoutes(kit, auth.logins, auth.githubIdentity ?? githubIdentity, known, auth.chatgpt, auth.githubLogins, auth.antigravity),
    ...ownRoutes(kit, people, auth.logins),
    ...setupRoutes(kit, people, auth.setups),
  ];
}
