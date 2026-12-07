# adv-2 report: "Handoff for any harness"

Repros are in `/tmp/interrogate-handoff/adv-2-scratch/`. The worktree is unchanged.

## 1. An agent with no `conversation`, run from inside Claude Code, hands off the Claude Code conversation
Breaks: L3, "Otherwise the CLI looks at each definition's `env`. One variable set names the harness and the session", and "The branch's refusal by `CODEX_THREAD_ID` goes with it, since rule 2 covers it for every agent". Rule 2 only sees variables that a definition declares. From L3 until P2 and C2, Pi and Codex declare none. If S0 fails, they never do. A harness with no `conversation` never declares one either. Each of these inherits `CLAUDE_CODE_SESSION_ID` from an outer Claude Code. The plan's own "No wrong session" check sets two declared variables, so it passes while this fault is present.
Command: from Claude Code's Bash tool, Pi 1.8.0 against the scripted mock (scratch HOME). The tool runs `rule2.mjs`, which models rules 1 to 3 and the patterns over the definitions each stage declares:
`pi --offline --model mock/mock-1 -p "RUN: for s in L3 P2; do HOME=/home/ramtin node rule2.mjs \$s; done"`
Output:
```
stage L3: declared claude-code,antigravity; set claude-code
MOVES harness=claude-code session=6b26b808…
  file /home/ramtin/.claude/projects/-home-ramtin-personal-nexus/6b26b808-....jsonl 4105276 bytes
```
The same tool run also printed `PI_SESSION_ID=01a24d64-...` and `CLAUDE_CODE_SESSION_ID=6b26b808-...`.
Second form of the same fault: inside a Claude Code subagent or teammate (`CLAUDE_CODE_CHILD_SESSION=1`), `CLAUDE_CODE_SESSION_ID` names the parent's session. `grep -l 'adv-2-scratch/rule2.mjs'` finds this agent's own conversation only in `<parent id>/subagents/agent-aadv-2-*.jsonl`. It is not in `<parent id>.jsonl`, which is what `.claude/projects/*/{id}.jsonl` matches.
Required: the Pi session's own file moves, or the CLI refuses. Moving a different agent's 4 MB conversation is wrong. The rule has to tell "this agent" apart from "an ancestor agent", for example with a per-harness check of the process, or by refusing when the variable came from an outer agent. Until then, the branch's refusals have to stay.

## 2. "Every absolute path in the earlier conversation still resolves, for every agent, Claude Code included" is false, and part of the conversation is lost
Breaks: "The laptop's path resolves in the pylon", and the pattern `.claude/projects/*/{id}.jsonl`. When a tool's output is large, Claude Code keeps it out of the transcript. The model sees `Output too large (35.8KB). Full output saved to: /home/ramtin/.claude/projects/<slug>/<id>/tool-results/x.txt` and a 2 KB preview. That file is not carried, and it is not under the linked checkout path.
Command: `bash adv-2-scratch/paths.sh` (lists `persistedOutputPath` from every laptop transcript, then tests each in a container laid out as the plan's pylon: a checkout at `/home/user/workspace/repo` and a link at `/home/ramtin/personal/nexus`)
Output:
```
transcripts referencing a persisted output: 14 of 70
distinct persisted output paths: 21
of those under the laptop checkout /home/ramtin/personal/nexus: 0
on the laptop, exist now: 21
in the pylon layout: resolve=0 missing=21
```
`bash adv-2-scratch/abs-paths.sh <lead transcript>` gives the wider count. Of 75 distinct paths under `/home/ramtin`, 38 are outside the checkout, and 35 are git-ignored paths inside it (`.claude/worktrees`), which the seed does not carry.
Required: the full outputs that the earlier turns relied on can be read in the pylon. That means the files carry `<id>/tool-results/` (the `files` list allows a second entry), or the plan drops the claim and states that this loss exists.

## 3. A1's live check cannot pass: Antigravity's `pwd` prints the pylon's checkout, not the laptop's path
Breaks: A1, "It passes when the worker answers with the fact, `pwd` in its next command prints the laptop's path". Through the L4 link, agy runs commands in the resolved folder. agy.md had measured the same thing, `/tmp/handoff-proto/agy/B`.
Command (agy 1.5.25, real home, `gemini-4-neon-low`): `node drive.mjs plant .../agy/A`. Then `mv A A.laptop; ln -s .../agy/B A`. Then `EXTRA='Run the shell command `pwd; ls`...' node drive.mjs recall .../agy/B 49eb0477-...`
Output: `reply: "PLUM"`, then `reply: "/tmp/interrogate-handoff/adv-2-scratch/agy/B\nmarker-in-B"`
Required: a check that passes when the handoff works. For example, `pwd` prints the checkout and the marker file is there. As written, a correct A1 fails its own bar.

## 4. L3 stops finding Claude Code sessions under `CLAUDE_CONFIG_DIR`, which L1 finds
Breaks: L3, "Each file is located by its pattern", together with the "No literal" check. This conflicts with L3's Result, "`nexus handoff` works as in L1 for Claude Code", and with "The Claude Code function follows `CLAUDE_CONFIG_DIR` as the branch does". That function places the file on the control plane. The CLI's lookup becomes generic and rooted at the home.
Command: `node adv-2-scratch/configdir.mjs`. It calls the branch's `claudeSessionOf` from `git archive feat/handoff`, and then the plan's pattern under HOME.
Output:
```
L1 (branch): found .../cfg/claude-config/projects/-repo/0b0e6f0a-....jsonl by CLAUDE_CODE_SESSION_ID
L3 (plan's pattern under the home): no file found
```
Required: L3 finds the same session as L1. Alternatively, the plan adds `CLAUDE_CONFIG_DIR` to the out-of-scope line with `CODEX_HOME` and says L3 drops it.

## Conversations created in real stores
- Antigravity: `49eb0477…` in `~/.gemini/antigravity-cli/conversations/` (planted, then loaded once from a symlinked cwd).
- Pi: none in `~/.pi`. Its only session is in the scratch home `adv-2-scratch/pi/home`.

## Tried and held
- The `node:sqlite` `backup()` of a WAL database whose writer keeps the WAL open (3.9 MB of WAL, autocheckpoint off, `BEGIN IMMEDIATE` held) copied 100 of 100 rows with integrity ok. The copy is one file, and it loads alone (`sqlite-backup*.mjs`).
- `git merge-tree origin/main feat/handoff` shows 17 conflicted files, as claimed.
- `arcMigrations` exists at fb475e7e (`schema.ts:380`). The branch's migration is `ALTER TABLE claude_workers`, so L1's rename premise is true.
- The bridge calls `session/load` only with `agentSession` already in its state (`nexus-acp-bridge.mjs:243-250`). It drops updates while a load runs (`:135`). Both claims hold.
- `GET /v1/config` returns `{id,label,source}` per harness (`config-routes.ts:20-21`), as claimed.
- The link survives a pause and wake. Docker pauses by `docker commit`, and the VM runs with `tmpfs: {}` on a checkpointed root disk, so `/home/<laptop user>` and `/tmp` paths persist. This is from reading the code, not from a run.
- Through a symlink at the recorded path, agy loads the conversation and recalls the fact (see 3). L4's premise holds for Antigravity.
- Pi's `sessionDir` setting is not set on this laptop, so the Pi pattern matches the real store.
