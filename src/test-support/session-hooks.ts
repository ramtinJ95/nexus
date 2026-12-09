/** Shared test doubles for VmBackend and ProbeDeps session hooks. */
import type { PauseSessions, VmBackend } from "../backends/backend.ts";
import type { InitialLaunches } from "../probe/run.ts";

/** Records no sessions on pause and reads none from a stopped container's sessions file. */
export const noPauseSessions: PauseSessions = {
  record: async () => null,
  fromStoppedFile: () => [],
};

/** Reports no pending session relaunch on wake. */
export const noSessionWake: VmBackend["sessionWake"] = () => ({
  log: async () => {},
  mark: {
    pending: async () => false,
    clear: async () => {},
    lastRecorded: async () => null,
  },
});

/** Tracks no initial session launches. */
export const noInitialLaunches: InitialLaunches = {
  start: () => {},
  claim: () => undefined,
};
