/** The secrets a pylon can be granted, by name and the hosts each may reach. Nodes and the control plane both read them. */
import { loginTable, signInFlows, tokenKinds, type LoginEntryId, type PersonLoginKind, type SignInFlow, type TokenKind } from "../util/logins.ts";
export { signInFlows, type SignInFlow };

/**
 * A secret is a name plus the hosts it may be sent to. The value lives in each node's secret file, or with `owner` it is
 * the pylon owner's own, which the control plane hands the probe for that one pylon and the node's file never stands in for.
 */
export interface SecretGrant { name: string; hosts: readonly string[]; owner?: true }
/** The host a Claude token or Anthropic API key is sent to. */
export const anthropicApiHost = "api.anthropic.com";
/** A grant's name, as an environment variable is named. */
export const secretNamePattern = /^[A-Z_][A-Z0-9_]*$/;
/** A host a grant sends its secret to: a lower-case hostname of two labels or more. */
export const secretHostPattern = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** The longest value a probe takes for a secret, in bytes. */
export const maxSecretBytes = 16_384;
/** RFC 6750's b64token, the alphabet bearer tokens are written in, and the only one a probe takes a secret value in. */
export const tokenAlphabet = /^[A-Za-z0-9\-._~+/]+=*$/;

/** What is wrong with a secret value, or null. Never echoes the value. */
export function secretValueFault(value: string): string | null {
  if (value === "") return "secret value must not be empty";
  if (Buffer.byteLength(value, "utf8") > maxSecretBytes) return `secret value exceeds ${maxSecretBytes} bytes`;
  if (!tokenAlphabet.test(value)) return "secret value must hold only letters, digits and -._~+/=";
  return null;
}

/** What is wrong with a person's token of each kind. Neither repeats the value. */
export const tokenChecks: { readonly [K in TokenKind]: NonNullable<(typeof loginTable)[K]["tokenCheck"]> } = Object.fromEntries(
  tokenKinds.map((kind) => [kind, loginTable[kind].tokenCheck]),
) as { readonly [K in TokenKind]: NonNullable<(typeof loginTable)[K]["tokenCheck"]> };

/** The grant `gh`, and git through gh's credential helper, need to create GitHub repositories and push to them. */
export const githubTokenGrant: SecretGrant = { name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] };
/**
 * The access token of a Sign in with ChatGPT, which pi's `openai` provider and Codex's model provider send as their
 * key to api.openai.com. Its value is not in any node's secret file. On a one-person install it is the harness's own
 * login, which the control plane holds, refreshes, and hands to every probe. On a shared install it is the pylon
 * owner's, as `ownerGrants` says. OpenAI takes this login's token at api.openai.com only, and chatgpt.com refuses it.
 */
export const chatgptTokenGrant: SecretGrant = { name: "NEXUS_CHATGPT_TOKEN", hosts: ["api.openai.com"] };
/** Where a ChatGPT access token, a JWT, keeps its account, as pi and the Codex tools read it. */
export const chatgptAuthClaim = "https://api.openai.com/auth";
/**
 * The access token of the install's Codex login, a Sign in with ChatGPT through the Codex client, which pi's
 * `openai-codex` provider and the Codex tools send to chatgpt.com, where the pylon's guard (src/pylon-vm/chatgpt-login.ts)
 * lets it reach only the Codex routes. Only a one-person install has it: the control plane holds the login, refreshes
 * it, and hands its token to every probe, or `codexSignedOut` while no one has signed it in.
 */
export const chatgptCodexTokenGrant: SecretGrant = { name: "NEXUS_CHATGPT_CODEX_TOKEN", hosts: ["chatgpt.com"] };
/** The login, in `nexus login <name>`, that signs the install in to Codex. */
export const codexLoginName = "chatgpt-codex" satisfies LoginEntryId;
/** What the control plane hands under the Codex login's grant while the install has none, so a pylon that needs it still starts. */
export const codexSignedOut = "nexus-chatgpt-codex-not-signed-in";
/**
 * The access token of the install's Sign in with Google for Antigravity, which `agy` sends to these hosts. Its value is
 * in no node's secret file. The control plane holds the login, refreshes it, and hands the token to every probe.
 */
export const antigravityTokenGrant: SecretGrant = {
  name: "NEXUS_ANTIGRAVITY_TOKEN",
  hosts: ["daily-cloudcode-pa.googleapis.com", "aicode.googleapis.com", "www.googleapis.com", "play.googleapis.com"],
};
export const claudeGrantNames = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
export const claudeGrants: readonly SecretGrant[] = claudeGrantNames.map((name) => ({ name, hosts: [anthropicApiHost] }));
/**
 * What a pylon of a shared install is granted from its owner's logins, and what a project there can no longer grant.
 * ANTHROPIC_API_KEY is a Claude credential the node's secret file may hold, so a project cannot grant it either. Every
 * such pylon carries the chatgpt grant, so a sign-in after its start still reaches it.
 */
export const ownerGrants = {
  claude: { ...claudeGrants[0]!, owner: true },
  github: { ...githubTokenGrant, owner: true },
  chatgpt: { ...chatgptTokenGrant, owner: true },
} as const satisfies Record<PersonLoginKind, SecretGrant>;
export const ownerOnlyNames: readonly string[] = [...Object.values(ownerGrants).map((grant) => grant.name), claudeGrants[1]!.name];
