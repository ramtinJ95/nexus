# adv-3 report: "Handoff for any harness"

Five findings, each from a run. Scripts are in `/tmp/interrogate-handoff/adv-3-scratch/` (`S` below). The Pi runs need the scripted model first: `python3 -I S/mock_llm.py 18653`. The branch's code is `git archive feat/handoff` in `S/branch-src/`.

## 1. A handoff from a git worktree starts the agent in an empty folder, or not at all
- Breaks: "An agent that resumes in its recorded folder finds it" and "One symbolic link in the pylon satisfies all three". The link goes to `from.path`, which is the git top of the folder `nexus handoff` runs in. The conversation records the folder the agent started in. They differ whenever the agent works in a linked worktree. The person's repository has 21 worktrees, nested (`.claude/worktrees/agent-*`) and sibling (`nexus-experiments/wt-*`).
- Commands: `S/wt-setup.sh`, plant a Pi session in `laptop/nexus`, then in that session `RUN: S/inside.sh <worktree>` (the branch's `checkoutOf`), then `S/pylon-sim.sh <from.path> <branch>` (fresh home, same session file, laptop folders gone, the plan's one link, `pi --session`).
- Printed, nested worktree: `from.path=…/laptop/nexus/.claude/worktrees/feat`, `recorded cwd: …/laptop/nexus`, then Pi's `pwd; git status; ls -A` gave `…/laptop/nexus` / `fatal: not a git repository` / `.claude`, exit 0. Making the link's parents created the recorded folder as an empty one.
- Printed, sibling worktree: `Stored session working directory does not exist: …/laptop/nexus`, `pi exit=1`.
- Required: the agent resumes in the handed-off checkout (`## feat`, `?? change.txt`, which the same commands print at the link). I ran Pi only. `agy.md`'s own table shows Antigravity follows the same recorded-folder rule.

## 2. An agent with no `conversation` entry, started from another agent, moves the outer agent's conversation
- Breaks: "The branch's refusal by `CODEX_THREAD_ID` goes with it, since rule 2 covers it for every agent", and the definition of done's "No wrong session". L2 gives entries to Claude Code and Antigravity only. Pi and Codex get theirs in P2 and C2, which wait on S0 and stop if S0 fails. Until then, and for any agent without an entry, the only variable rule 2 knows is the outer agent's.
- Command: in a Pi session started from a Claude Code Bash tool, `RUN: node S/rule2.mjs` (rule 2 over each definition set, and the branch's `claudeSessionOf`).
- Printed: `caller is pi session 01a24d66…` / `plan rule 2, definitions at L3..P1: moves harness=claude-code session=6b26b808…` / `plan rule 2, definitions after P2,C2: refused: 2 variables set` / `branch (L1) claudeSessionOf: moves Claude Code session 6b26b808… found by CLAUDE_CODE_SESSION_ID`. `6b26b808` is the Claude Code session that launched Pi.
- Required: a refusal, or Pi's own session. The definition of done's check passes while this happens, since it tests two known variables. The branch has the same fault, so L1 lands it and L3 does not remove it.

## 3. The link step cannot run on the local stack, and its unit test cannot run here
- Breaks: L4 "the script makes the link with `sudo`", L4's local-stack box, and with it L5's box, which is the definition of done's custom-harness line. The premise "The pylon's user has passwordless `sudo`" is read from `images/pylon/Dockerfile`. The stack builds another image (`.claude/skills/verify-nexus/scripts/stack.ts:184-188`) with no `sudo`, and L4's file list has no `stack.ts`.
- Command: build those four Dockerfile lines, then `docker run --rm adv3-stack-image sh -c 'id -un; echo $HOME; sudo ln -s /home/user/workspace/repo /home/ramtin/personal/nexus; echo exit=$?'`.
- Printed: `root` / `HOME=/root` / `sh: 1: sudo: not found` / `exit=127`. Under the script's `set -eu` the seed fails after the checkout is applied.
- Also `sudo -n true` on this machine printed `sudo: a password is required`, exit 1, so L4's unit box ("the script against a scratch repository. The link is made") cannot run here with `sudo`.
- Required: the link made, and `nexus exec <thread> -- git -C <laptop path> status` printing the laptop's status.

## 4. The plan's file rule does not find a Claude Code session under `CLAUDE_CONFIG_DIR`, which is where `handoff-check` puts it
- Breaks: three lines that cannot all hold. L3's box "`handoff-check` passes for Claude Code", the definition of done's "No literal" (`rg '"claude-code"'` over the CLI's handoff files prints nothing), and Out of scope's "The Claude Code function follows `CLAUDE_CONFIG_DIR` as the branch does". The only Claude Code function the plan keeps is the control plane's placement, which cannot see the laptop's variable.
- Command: `node S/ccdir/locate.mjs` (handoff-check's layout: `CLAUDE_CONFIG_DIR="$claude"`, line 69 of the script).
- Printed: `plan (L3) rule, .claude/projects/*/{id}.jsonl under the home: 0 file(s)` / `branch (L1) claudeSessionOf: found by CLAUDE_CODE_SESSION_ID, 56 bytes, under $CLAUDE_CONFIG_DIR`.
- Required: 1 file. So L3 either fails its own box and regresses L1 for anyone who sets the variable, or adds per-harness code to the CLI.

## 5. A1's and P2's `pwd` check fails on a handoff that worked
- Breaks: A1 "It passes when … `pwd` in its next command prints the laptop's path", which P2 reuses ("as A1's first box, with Pi").
- Command: `S/pylon-sim-main.sh S/wt/laptop/nexus main` (the link at the recorded folder, the working case).
- Printed: Pi's `pwd; pwd -P` gave `…/wt/pylon/repo` twice, then `## main...origin/main`.
- Required by the check: `…/wt/laptop/nexus`. `agy.md` records the same for Antigravity (`A replaced by a symlink to B` printed `/tmp/handoff-proto/agy/B`); that row is the plan's run, not mine.

## Tried and held
- Claude Code 2.1.337 resumed a transcript copied under another folder's slug, renamed to a new ID and cut after a `tool_use` with no result: it answered `PLUM-7731`, `pwd` was the launch folder, and it wrote its own "Tool call interrupted" result. This is L1's mechanism, on a laptop.
- `agy acp` `session/load` of a copy of the laptop's 50 MB conversation: 1.3 s, 1650 replayed updates, none after the answer (the bridge allows 45 s). 12 MB: 0.7 s. Run in a scratch home with a made-up token.
- `node:sqlite` `backup()` of a database another process holds with rows only in its write-ahead log: 40 of 40 rows. The `.db` alone: `no such table`.
- The four file patterns against the real stores, names only: Pi 62 of 62, Codex 261 at depth 4, Claude Code no ID in two folders (0 of 70).
- `git merge-tree` reports 17 conflicted files, and the branch's base is `6bd80656`.
- The link survives a pause and wake by reading only: Docker pauses with `docker commit`, the VM checkpoints its disk with `tmpfs: {}`.
- The branch's `checkoutOf` and `snapshot` work from a nested worktree, a sibling worktree and the main checkout.
- Not run: any ACP adapter for Pi or Codex, a real pylon, and Antigravity with a real login.

## Conversations created in a real store
- `~/.claude/projects/-tmp-interrogate-handoff-adv-3-scratch-cc-A/4438c748….jsonl` (one prompt, Haiku).
- `~/.claude/projects/-tmp-interrogate-handoff-adv-3-scratch-cc-B/671d43d6….jsonl` (a cut copy of the first, placed by hand, then resumed with one prompt, Haiku).
- None in `~/.pi`, `~/.codex` or `~/.gemini`. Pi and `agy` ran under scratch homes. The Docker image I built and its base are removed.
