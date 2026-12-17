/**
 * The harness's model login: a file-backed pi-ai CredentialStore and the installation's device ID, in one
 * JSON file such as /var/lib/nexus/harness-credentials.json. It is the harness's own login, never an
 * interactive pi's auth.json, because two processes refreshing one rotating refresh token lock each other out.
 *
 * Only the control-plane process opens the file, so the lock is in memory. pi-ai refreshes tokens inside
 * `modify`, which therefore runs one at a time per provider. Writes go to a fresh mode-0600 file that is
 * synced, renamed over the old one, and the directory synced, so a crash leaves either the old file or the new one.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { AuthInteraction, Credential, CredentialStore } from "@earendil-works/pi-ai";
import { createModels, ModelsError, type Models, type ModelsErrorCode, type MutableModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import type { ModelRef } from "@earendil-works/pi-durable";
import { writeAtomic } from "../../foundation/atomic-write.ts";
import { codexSignedOut } from "../../protocol/secret-grants.ts";
import type { BrokenLogin } from "../../contract/logins.ts";
import { keyedSerialQueue, serialQueue } from "../../util/single-flight.ts";

const fileSchema = z.strictObject({
  /** Sent to OpenAI as the agent host ID at login, so it must never change. */
  deviceId: z.uuid(),
  credentials: z.record(z.string(), z.looseObject({ type: z.enum(["api_key", "oauth"]) })),
});
type CredentialFile = { deviceId: string; credentials: Readonly<Record<string, Credential>> };

export interface HarnessCredentials {
  store: CredentialStore;
  /** For pi-ai's `LoginOptions.getDeviceId`. */
  deviceId: string;
}

/**
 * Sign in with ChatGPT reaches only the models ChatGPT offers through Codex, and OpenAI refuses any other at the
 * first request. pi-ai's openai provider lists the API's whole catalog for either login, so its legacy Codex
 * provider's catalog, which is the ChatGPT subscription's, names them. Asking OpenAI instead takes a request.
 */
const chatGptModelIds: ReadonlySet<string> = new Set(Object.values(OPENAI_CODEX_MODELS).map((model) => model.id));

/**
 * The models the harness may use: OpenAI, through Sign in with ChatGPT or an API key, from these credentials. It also
 * holds the install's Codex login, under pi-ai's `openai-codex` provider, so the same store keeps and refreshes it.
 */
export function harnessModels(credentials: HarnessCredentials): MutableModels {
  const models = createModels({ credentials: credentials.store });
  models.setProvider({
    ...openaiProvider(),
    filterModels: (all, credential) => credential?.type === "oauth" ? all.filter((model) => chatGptModelIds.has(model.id)) : all,
  });
  models.setProvider(openaiCodexProvider());
  return models;
}

/**
 * Null when the harness's login reaches `model`. With no login at all, why the Nexus agent is off, which every refusal
 * of its work ends with. A login that does not reach `model` throws, naming the models it does reach, since control.json
 * is wrong. It reads only the stored login, so it costs no request.
 */
export async function nexusAgentOff(models: Models, model: ModelRef): Promise<string | null> {
  if (models.getProvider(model.provider) === undefined) {
    throw new Error(`harness.model names provider ${model.provider}, but the harness has only ${models.getProviders().map((p) => p.id).join(", ")}`);
  }
  const available = (await models.getAvailable(model.provider)).map((m) => m.id);
  if (available.includes(model.modelId)) return null;
  if (available.length === 0) return `The control plane has no ${model.provider} login, so the Nexus agent is off and pylons get no ChatGPT token. Stop the control plane, sign it in with node src/control/login.ts as nexus-control, and start it again`;
  throw new Error(`harness.model ${model.modelId} is not offered to the harness's ${model.provider} login. It offers ${available.toSorted().join(", ")}`);
}

/**
 * The harness's login as `nexus doctor` checks it. `offered` is null when the harness has no such provider. `refresh`
 * resolves the login as a turn would, which refreshes an expired OAuth token, and holds pi-ai's error code when that
 * failed, never its message, which can carry the token endpoint's reply. No model is called.
 */
export interface LoginState {
  provider: string;
  modelId: string;
  credential: "oauth" | "api_key" | null;
  offered: readonly string[] | null;
  refresh: { ok: true } | { ok: false; code: ModelsErrorCode | "unknown" };
}

export async function loginState(models: Models, model: ModelRef): Promise<LoginState> {
  const { provider, modelId } = model;
  if (models.getProvider(provider) === undefined) return { provider, modelId, credential: null, offered: null, refresh: { ok: true } };
  const credential = (await models.checkAuth(provider))?.type ?? null;
  const offered = (await models.getAvailable(provider)).map((m) => m.id);
  const refresh = credential === null ? { ok: true as const } : await models.getAuth(provider).then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, code: err instanceof ModelsError ? err.code : "unknown" as const }));
  return { provider, modelId, credential, offered, refresh };
}

/**
 * The access token of the harness's Sign in with ChatGPT, which every probe is handed for the chatgpt login, or
 * undefined for an API key, which never leaves the control plane. It is refreshed with ten minutes left, so every probe
 * has the new token several handoffs before the old one expires.
 */
export async function chatgptToken(models: Models, credentials: HarnessCredentials): Promise<string | undefined> {
  if ((await credentials.store.read("openai"))?.type !== "oauth") return undefined;
  return (await models.getAuth("openai", { minOAuthValidityMs: 10 * 60_000 }))?.auth.apiKey;
}

/** pi-ai's provider of the install's Codex login, whose token chatgpt.com's Codex routes take and api.openai.com's do not. */
export const codexProvider = "openai-codex";

/** The install's Codex login on a one-person install, which the control plane holds beside its ChatGPT login. */
export interface CodexLogin {
  /**
   * What every probe is handed under the Codex login's grant, so a pylon that needs it always starts: the access token,
   * refreshed with ten minutes left as the ChatGPT login's is, or `codexSignedOut` with no login or one whose token
   * expired without a refresh. A refresh that fails while the token still holds hands the token and tries again.
   */
  token(): Promise<string>;
  signedIn(): Promise<boolean>;
  /** Why a stored login no longer reaches pylons, and since when, until a refresh or a sign-in succeeds. */
  broken(): BrokenLogin | undefined;
  /** Stores the credential a sign-in's exchange gives, in place of any before it. The exchange runs in the provider's turn, so a logout during it lands after it. */
  store(exchange: () => Promise<Credential>): Promise<void>;
  remove(): Promise<void>;
}

/** What failed in a refresh, in words that never quote OpenAI's answer, which pi-ai's message holds. */
const refreshFault = (err: unknown) => {
  const status = /\((\d{3})\)/.exec((err as Error).message)?.[1];
  return status === undefined ? "its refresh failed" : `OpenAI answered its refresh with ${status}`;
};

export function codexLogin(models: Models, credentials: HarnessCredentials, log: (line: string) => void = console.error, now: () => number = Date.now): CodexLogin {
  let broken: BrokenLogin | undefined;
  return {
    async token() {
      const stored = await credentials.store.read(codexProvider);
      if (stored?.type !== "oauth") {
        broken = undefined;
        return codexSignedOut;
      }
      try {
        const access = (await models.getAuth(codexProvider, { minOAuthValidityMs: 10 * 60_000 }))?.auth.apiKey;
        if (access === undefined) throw new Error("the Codex login gave no access token");
        broken = undefined;
        return access;
      } catch (err) {
        // Read again in the provider's turn, after any sign-in or logout that queued behind the refresh: a modify that
        // changes nothing answers the credential as it then is.
        const current = await credentials.store.modify(codexProvider, async () => undefined);
        if (current?.type !== "oauth") {
          broken = undefined;
          return codexSignedOut;
        }
        if (current.expires > now()) return current.access;
        if (broken === undefined) {
          broken = { at: new Date(now()).toISOString(), why: `its token expired and ${refreshFault(err)}` };
          log(`the install's Codex login is broken: ${broken.why}. Pylons get ${codexSignedOut} until nexus login chatgpt-codex signs it in again`);
        }
        return codexSignedOut;
      }
    },
    signedIn: async () => (await credentials.store.read(codexProvider))?.type === "oauth",
    broken: () => broken,
    store: async (exchange) => {
      await credentials.store.modify(codexProvider, () => exchange());
      broken = undefined;
    },
    async remove() {
      await credentials.store.delete(codexProvider);
      broken = undefined;
    },
  };
}

/**
 * The Codex login, through pi-ai's `openai-codex` flow, stored in the credentials. It takes the flow's browser login,
 * as `nexus login chatgpt` does, whose redirect the person pastes back into the `manual_code` prompt from another
 * machine, rather than its device-code login, which OpenAI can have off for an account.
 */
export async function loginCodex(models: MutableModels, interaction: AuthInteraction): Promise<void> {
  await models.login(codexProvider, "oauth", {
    ...interaction,
    prompt: async (prompt) => {
      if (prompt.type !== "select") return await interaction.prompt(prompt);
      if (!prompt.options.some((option) => option.id === "browser")) throw new Error("pi-ai's Codex login offers no browser login");
      return "browser";
    },
  });
}

/**
 * Sign in with ChatGPT, stored in the credentials. The browser's callback goes to port 1455 of the machine that
 * runs this, so from another machine paste the redirect URL into the `manual_code` prompt instead.
 */
export async function loginChatGpt(models: MutableModels, credentials: HarnessCredentials, interaction: AuthInteraction): Promise<void> {
  await models.login("openai", "oauth", interaction, { getDeviceId: () => credentials.deviceId, agentName: "Nexus" });
}

/** Creates the file with a new device ID when it is absent. A file that does not parse fails the open. */
export async function openCredentials(path: string): Promise<HarnessCredentials> {
  let state: CredentialFile;
  try {
    state = fileSchema.parse(JSON.parse(await readFile(path, "utf8"))) as CredentialFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${path}: ${(err as Error).message}`);
    state = { deviceId: randomUUID(), credentials: {} };
    await write(path, state);
  }

  const writes = serialQueue();
  /** Applies `change` to the state current when its turn comes, so writes for different providers cannot drop each other. */
  function commit(change: (credentials: CredentialFile["credentials"]) => CredentialFile["credentials"]): Promise<void> {
    return writes.run(async () => {
      const updated = { ...state, credentials: change(state.credentials) };
      await write(path, updated);
      state = updated;
    });
  }

  const chains = keyedSerialQueue<string>();
  function serialized<T>(providerId: string, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    return chains.run(providerId, () => {
      signal?.throwIfAborted();
      return task();
    });
  }

  const store: CredentialStore = {
    async read(providerId, options) {
      options?.signal?.throwIfAborted();
      return state.credentials[providerId];
    },
    async list(options) {
      options?.signal?.throwIfAborted();
      return Object.entries(state.credentials).map(([providerId, credential]) => ({ providerId, type: credential.type }));
    },
    modify(providerId, fn, options) {
      return serialized(providerId, options?.signal, async () => {
        const current = state.credentials[providerId];
        const next = await fn(current);
        if (next === undefined) return current;
        await commit((credentials) => ({ ...credentials, [providerId]: next }));
        return next;
      });
    },
    delete(providerId, options) {
      return serialized(providerId, options?.signal, () => commit(({ [providerId]: _removed, ...rest }) => rest));
    },
  };
  return { store, deviceId: state.deviceId };
}

async function write(path: string, state: CredentialFile): Promise<void> {
  // Without syncing the directory, a power loss can undo the rename and bring back a refresh token the provider already rotated.
  await writeAtomic(path, `${JSON.stringify(state, null, 2)}\n`, { fsync: true, syncDir: true });
}
