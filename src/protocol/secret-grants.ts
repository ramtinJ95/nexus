/** The secrets a pylon can be granted, by name and the hosts each may reach. Nodes and the control plane both read them. */

/**
 * A secret is a name plus the hosts it may be sent to. The value lives in each node's secret file, or with `owner` it is
 * the pylon owner's own, which the control plane hands the probe for that one pylon and the node's file never stands in for.
 */
export interface SecretGrant { name: string; hosts: readonly string[]; owner?: true }
/** A grant's name, as an environment variable is named. */
export const secretNamePattern = /^[A-Z_][A-Z0-9_]*$/;
/** A host a grant sends its secret to: a lower-case hostname of two labels or more. */
export const secretHostPattern = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** The longest value a probe takes for a secret, in bytes. */
export const maxSecretBytes = 16_384;
/** RFC 6750's b64token, the alphabet bearer tokens are written in, and the only one a probe takes a secret value in. */
export const tokenAlphabet = /^[A-Za-z0-9\-._~+/]+=*$/;
/** The grant `gh`, and git through gh's credential helper, need to create GitHub repositories and push to them. */
export const githubTokenGrant: SecretGrant = { name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] };
/**
 * The access token of a Sign in with ChatGPT, which pi's `openai` provider and Codex's model provider send as their
 * key. Its value is not in any node's secret file. On a one-person install it is the harness's own login, which the
 * control plane holds, refreshes, and hands to every probe. On a shared install it is the pylon owner's, as `ownerGrants` says.
 */
export const chatgptTokenGrant: SecretGrant = { name: "NEXUS_CHATGPT_TOKEN", hosts: ["api.openai.com"] };
/**
 * What a pylon of a shared install is granted from its owner's logins, and what a project there can no longer grant.
 * ANTHROPIC_API_KEY is a Claude credential the node's secret file may hold, so a project cannot grant it either. Every
 * such pylon carries the chatgpt grant, so a sign-in after its start still reaches it.
 */
export const ownerGrants = {
  claude: { name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"], owner: true },
  github: { ...githubTokenGrant, owner: true },
  chatgpt: { ...chatgptTokenGrant, owner: true },
} as const satisfies Record<string, SecretGrant>;
export const ownerOnlyNames: readonly string[] = [...Object.values(ownerGrants).map((grant) => grant.name), "ANTHROPIC_API_KEY"];
