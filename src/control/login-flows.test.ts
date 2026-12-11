import { test } from "node:test";
import assert from "node:assert/strict";
import type { Person } from "../foundation/ids.ts";
import { chatgptLogins, type ChatgptSignInFlow } from "./login-flows.ts";
import { Refusal } from "./refusal.ts";

const alice = "alice@example.com" as Person;
const bob = "bob@example.com" as Person;

test("a ChatGPT sign-in whose URL to approve is no URL is refused and ends, so another person can start", async (t) => {
  const aborted: boolean[] = [];
  const flow: ChatgptSignInFlow = async (_deviceId, interaction) => {
    const run = aborted.push(false) - 1;
    interaction.signal?.addEventListener("abort", () => { aborted[run] = true; }, { once: true });
    interaction.notify({ type: "auth_url", url: run === 0 ? "not a url" : `https://auth.openai.com/authorize?state=s${run}` });
    await interaction.prompt({ type: "manual_code", message: "paste" });
    throw new Error("no paste comes");
  };
  const chatgpt = chatgptLogins({ logins: { chatgptDevice: async () => "device", signedIn: async () => {} }, flow, changed() {} });
  t.after(() => chatgpt.close());
  await assert.rejects(chatgpt.start(alice), (err) => err instanceof Refusal && err.kind === "unavailable");
  assert.equal(aborted[0], true, "the flow that gave no URL ended");
  assert.match((await chatgpt.start(bob)).url, /state=s1/);
});
