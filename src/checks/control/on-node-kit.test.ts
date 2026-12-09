import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { defaultProbeJson, defaultRepoUrl, openNodeCheck, parseThreadOnNodeArgs } from "./on-node-kit.ts";

test("parseThreadOnNodeArgs keeps defaultProbeJson for flag-only invocations", () => {
  const byImage = parseThreadOnNodeArgs(["--image", "img-0123456789ab"], "deadbeef1234");
  assert.deepEqual(byImage, {
    probeJson: defaultProbeJson,
    image: "img-0123456789ab",
    holdMs: 0,
    repoUrl: defaultRepoUrl,
    missingRepoUrl: "https://github.com/octocat/nexus-missing-deadbeef1234.git",
    dotfilesRepo: undefined,
  });

  const byRepoAndHold = parseThreadOnNodeArgs([
    "--hold-seconds", "15",
    "--repo", "https://example.com/repo.git",
    "--missing-repo", "https://example.com/missing.git",
    "--dotfiles-repo", "https://example.com/dotfiles.git",
  ]);
  assert.equal(byRepoAndHold.probeJson, defaultProbeJson);
  assert.equal(byRepoAndHold.image, undefined);
  assert.equal(byRepoAndHold.holdMs, 15_000);
  assert.equal(byRepoAndHold.repoUrl, "https://example.com/repo.git");
  assert.equal(byRepoAndHold.missingRepoUrl, "https://example.com/missing.git");
  assert.equal(byRepoAndHold.dotfilesRepo, "https://example.com/dotfiles.git");
});

test("parseThreadOnNodeArgs accepts legacy positionals and explicit --probe override", () => {
  const positional = parseThreadOnNodeArgs(["/tmp/probe.json", "img-aaaaaaaaaaaa", "30"], "abcdef123456");
  assert.equal(positional.probeJson, "/tmp/probe.json");
  assert.equal(positional.image, "img-aaaaaaaaaaaa");
  assert.equal(positional.holdMs, 30_000);

  const overridden = parseThreadOnNodeArgs(["/tmp/positional.json", "--probe", "/tmp/flag.json"]);
  assert.equal(overridden.probeJson, "/tmp/flag.json");
});

test("openNodeCheck does not read process.argv[2] as probeJson when options.probeJson is undefined", async () => {
  const originalArgv = process.argv;
  process.argv = [originalArgv[0]!, originalArgv[1]!, "--image", "img-0123456789ab"];
  try {
    await assert.rejects(
      () => openNodeCheck({ probeJson: undefined, image: "img-0123456789ab", opens: "a preview", resolvesToProbe: false }),
      (err: Error) => {
        assert.ok(!err.message.includes("'--image'"), `must not treat --image flag as probe path: ${err.message}`);
        if (!existsSync(defaultProbeJson)) assert.ok(err.message.includes(defaultProbeJson), `expected default probe path in error: ${err.message}`);
        return true;
      },
    );
  } finally {
    process.argv = originalArgv;
  }
});
