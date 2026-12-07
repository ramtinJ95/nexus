# adv-1 report: "Handoff for any harness"

Six findings, each from a run. `S=/tmp/interrogate-handoff/adv-1-scratch`. Scripts are in `$S/bin`. Pi runs use Pi 1.8.0 in scratch homes against a copy of the mock. Before a rerun: `cd $S/pi && python3 -I mock_llm.py 18561 &`. The image `adv1-stack-image` is left for reruns, and `docker rmi adv1-stack-image` removes it.

## 1. The link is made at the checkout's top folder, which is not always the folder the agent recorded
Breaks: "An agent that resumes in its recorded folder finds it", "One symbolic link in the pylon satisfies all three", L4, A1, P2.
The link goes to `from.path`, which the branch sets to `git rev-parse --show-toplevel` of the folder `nexus handoff` runs in. Pi records the folder it was started in. A session started in the main checkout that hands off from a git worktree gets a link at the worktree only.
```
$ node $S/bin/frompath.mjs $S/pi/lap/wt            # branch's checkoutOf; the session was started in pi/lap/repo
from.path = pi/lap/wt | branch = feature
$ $S/bin/pylon-sim.sh $S/pi/lap/wt "what word did I ask you to remember"
link: pi/lap/wt -> pi/pylon/checkout | Stored session working directory does not exist: pi/lap/repo | pi exit=1
$ $S/bin/pylon-sim.sh $S/pi/lap/repo/.wt/x 'RUN: pwd; ls -A | head -3; git status --short 2>&1 | head -2'   # a worktree inside the checkout, as Claude Code's .claude/worktrees/<name>
TOOL_DONE pi/lap/repo / .wt / fatal: not a git repository           pi exit=0
```
Required: `The word was PLUM`, and commands that run in the checkout. The control, with the handoff run from `pi/lap/repo`, prints `The word was PLUM`. The second case fails without an error: Pi resumes in an empty folder made of the link's parents. Antigravity was not run here. `agy.md` section 2 measured the same dependence ("A moved away": `no such directory`).

## 2. The local stack is not a pylon: its commands run as root, with no `sudo`, and the agent's home is `/root`
Breaks: L4 "the script makes the link with `sudo`" and its local-stack box, then every local-stack box that seeds once L4 is in (`handoff-check`, L5's custom-harness box). The home half breaks L5's box and the definition of done's "A custom harness" on its own.
The stack's default image is `node:24-bookworm-slim` plus seven packages, none of them `sudo` (`stack.ts:185-189`), and the Docker backend execs with no `--user`. I built those lines unchanged as `adv1-stack-image`, ran the link step the way `docker-backend.ts:308` runs a seed, and ran the fake agent as root and then as `user`.
```
$ $S/bin/stack-run.sh
uid 0; sudo: not installed
nexus-handoff: 9: sudo: not found
link step exit=127
placed: 18d452ee-....json                          # a session file under /home/user, the contract's home
uid 0 home /root: session/load -> error: Session not found: 18d452ee-...
uid 1001 home /home/user: session/load -> ok, replayed 2 updates
```
Required: the link made, and a file that "lands at the same path under the pylon's home" found by the agent. The branch writes to the contract's `/home/user` (its `handoff-check` reads `/home/user/.claude/projects`), and the fake agent the bridge spawns there looks under `/root`.

## 3. Rule 2 moves the outer agent's conversation until P2 and C2 land
Breaks: "The branch's rule ... goes. It is the reason a Pi session's handoff would have moved a Claude Code conversation", and the definition of done's "No wrong session".
L2 gives entries to Claude Code and Antigravity only. Inside Pi started under Claude Code, one known variable is set, so rule 2 picks Claude Code.
```
$ cd $S/pi/lap/repo && H=home-lap $S/pi/pi.sh -c -p "RUN: node $S/bin/rule2.mjs"      # run by Pi's bash tool
agent that runs this command: pi | session vars set: CLAUDE_CODE_SESSION_ID PI_SESSION_ID
after L3/A1 (L2: 'Claude Code and Antigravity get their entries'): MOVES harness=claude-code session=6b26b808...
after P2, before C2: refuses (2 set): name --harness and --session
```
Required: a refusal. It holds for good for any agent with no entry, and for Pi or Codex if S0 stops them. The "No wrong session" check sets two known variables, so it passes while this happens. The base has the same fault: the branch reads `CLAUDE_CODE_SESSION_ID` first.

## 4. The fake agent cannot recall, so the custom-harness check cannot pass, or cannot fail
Breaks: L5 "Change, fake agent: it keeps each session in a file under the home and loads one by ID", its Live box "ask the thread what the session held. It passes when the reply holds it", and the definition of done's "hands off a session and recalls it".
```
$ node $S/bin/fake-recall.mjs                      # src/test-support/fake-acp-agent.mjs at fb475e7e, two processes
session file under the home at fb475e7e: true
process 2 session/load: ok | replayed updates: 2
process 2 reply to the recall question: "What word did I ask you to remember?"
```
Required: a reply that holds `PLUM`. The change L5 lists is already in the tree. The agent echoes the prompt, so the reply holds the fact only when the question does.

## 5. A1's first Live box fails when the link works
Breaks: A1 "`pwd` in its next command prints the laptop's path", which P2 and C2 reuse.
```
$ $S/bin/pylon-sim.sh $S/pi/lap/repo 'RUN: pwd; pwd -P; echo PWD=$PWD'
link: pi/lap/repo -> pi/pylon/checkout | TOOL_DONE pi/pylon/checkout / pi/pylon/checkout / PWD=pi/pylon/checkout
```
Required by the box: `pi/lap/repo`. `agy.md` section 2 has the same row for Antigravity: the link in place, `pwd` printed `B`.

## 6. "One entry" has no pull request to run against
Breaks: the definition of done's "The pull request that adds Antigravity's handoff changes one definition entry".
```
$ grep -n "get their entries\|landed in L2\|One entry" docs/explorations/handoff-any-harness.md
146: **One entry.** The pull request that adds Antigravity's handoff changes one definition entry ... | 206: ... Claude Code and Antigravity get their entries. | 253: ... The definition entry landed in L2.
```
Required: one pull request whose diff is one entry. L2 adds two entries with a schema, a route and CLI code. A1 adds none. P2 adds one with `usage-counter.ts`.

## Tried and held
- Claude Code 2.1.337 resumes a transcript copied under a new ID into another folder's slug: reply `PLUM`, `session_id` and the hooks' `session_id` are the new ID, appended in place, imported bytes unchanged.
- The same for a copy taken during a tool call, ending on a `tool_use` with no result: reply `FIG`.
- Pi 1.5.0, the pylon's pin, resumes through the link: `The word was PLUM`. Pi records the physical folder when started through a symbolic link, as `git rev-parse --show-toplevel` does.
- The four file patterns against the real stores, by file names: 78, 62, 261 and 48 files, no ID with two files, none unmatched.
- `git merge-tree` of main and `feat/handoff`: 17 conflicted files, as the plan says. A link outside `/home/user` survives `docker commit`, which is the Docker backend's pause.
- `node:sqlite` has `backup` on Node 26.12. The handoff prompt's newlines pass `claudeTextProblem`. Antigravity's pin is 1.5.25, the laptop's.
- Not run: Antigravity and Codex. `agy.md` section 1 says `agy acp` removes other conversations' `-wal` files as it exits, which under the real home the rules forbid.

## Conversations created in a real store
`~/.claude/projects/-tmp-interrogate-handoff-adv-1-scratch-cc-<folder>/`: `lap/efae03b1-…`, `pylon/57c4b519-…`, `lap2/485f5556-…`, `pylon2/05976380-…` (a copy, never resumed), `lap3/5407746b-…`, `pylon3/da2fd73c-…`. None in `~/.pi`, `~/.codex` or `~/.gemini`.
