# Nexus data model

This reference lists the Nexus records, their fields, and their states. Field names follow [the contracts](contracts/rationale.md) and are not final. For the reasons behind each record, see [the Nexus design](design.md).

## Records

The control plane writes every record. Probes send facts in observations, and the control plane turns them into records. No probe writes to the registry. Each record is kept in a table of the registry, whose columns `src/control/schema.ts` creates, and most are read as a type whose TSDoc says what each field means. src/docs.test.ts checks that the tables and types below exist.

| Record | Table | Type | Comes from |
|---|---|---|---|
| Node | `nodes` | [`NodeRecord`](../src/control/node-store.ts) | You add a node. Capacity and `state` come from its probe's observations |
| Project | `projects` | [`Project`](../src/contract/projects.ts) | You |
| Image | `images` | [`RecordedImage`](../src/contract/release.ts) | `nexus image build`: the manifest the build node's probe wrote, and the control plane release whose recipe it built. `release` is null for an image recorded by hand |
| Template | `templates` | [`TemplateRecord`](../src/control/templates.ts) | Thread starts, which record a build, and the results of its `build-template` job |
| Thread | `threads` | [`Thread`](../src/contract/threads.ts) | You, and the harness. [Retention](#retention) deletes an archived thread idle for 7 days and purges a deleted one 7 days later |
| Queued thread | `queued_threads` | [`QueuedThread`](../src/contract/threads.ts) | `nexus start --after`, until the thread starts. [Queued thread records](#queued-thread-records) describes it |
| Claude transcript | `worker_transcripts` and `worker_entries` |  | Reads of the Claude worker's transcript in the pylon |
| Pylon | `pylons` | [`StoredPylon`](../src/control/pylon-store.ts) | Thread start |
| Session | `sessions` | [`Session`](../src/contract/threads.ts) | Observations. Terminals opened by hand, such as in herdr-app, are adopted. A paused pylon's sessions keep their records |
| Preview | `previews` | [`Preview`](../src/contract/pylon.ts) | The control plane allocates the port, never one its node's probe still routes. Observations list it once its node has published it and warmed its URL |
| Output | `outputs` | [`Output`](../src/contract/threads.ts) | Observations, including outputs the agent declares with `nexus output add` |
| NexusEvent | `events` | [`NexusEvent`](../src/contract/streams.ts) | Accepted pylon lifecycle reports and control-plane changes |
| Question | `questions` | [`Question`](../src/contract/reviews.ts) | A failure judgment that leaves its failure to the person, one item a planning thread proposed, a Claude worker's AskUserQuestion call while its dialog waits, or the holds at a review's head that the person may waive, and the person's answer. [Question records](#question-records) describes it |
| Cleanup delete | `cleanup_deletes` |  | The cleanup, one row per template, image or release a node's probe or deployer deleted. [Cleanup deletes](#cleanup-deletes) describes it |
| Judgment | `judgments` | [`Judgment`](../src/control/judgment-store.ts) | The judgment pass, for a builder's failed pylon. [Judgment records](#judgment-records) describes it |
| Aborted conversation | `aborted_conversations` |  | The harness, once it aborts a deleted thread's conversation at a delete or at open. Open aborts only the deleted threads' conversations without one, which a delete that crashed partway left running. A purge removes it with its thread |
| Usage record | `usage_records` |  | Reads of the harness and of the agents' transcripts in each pylon. [Token usage records](#token-usage-records) describes it |

Four settings sit beside the records. `current` is the image every new pylon uses, and only `nexus image rollout` or `rollback` changes it, once every online node holds the image. `previous-image` is the image current before the last change, which `rollback` makes current again. `image-operation` is the running image build or rollout, or the last one, with each node's step and the probe job it last sent. `image-fetches` holds the current image's copies the control plane sends outside a rollout, one per online node that lacks it, with the job it last sent and the failures in a row.

## Field values

- A pylon `id` is `pylon-<thread id>`, at most 40 characters.
- A thread's agent is a harness conversation, a Claude worker, or none, as a check thread has. The registry stores no kind: a harness thread has a `conversationId`, a Claude worker thread has a row in `workers`, and a start gives a thread one or the other, never both. `registry.threads.agent` derives the kind from those two facts and is the only code that reads them for it. The API, the dashboard, the inbox and the review loop take what each kind does from it, through `src/control/thread-agent.ts`. The wire still carries each kind's own shapes: `conversationId`, `ThreadDetail.worker`, a `ConversationView` or a `WorkerConversation`, and `/events` or `/worker/events`.
- `Node.name` is the node's tailnet machine name: lowercase letters, digits and hyphens, starting with a letter or digit, at most 63 characters, and never `auto`. `control.json` and each node's `probe.json` take a name by the same rule.
- `Node.tailnetNodeId` is Tailscale's stable node ID. Probes compare callers against it.
- `Node.state` is `online` or `offline`. A node that is asleep or powered off is `offline`. That is not an error.
- A node's capacity is its CPUs and memory, its free disk, and what its pylons hold of them: `committedCpus`, `committedMemoryGiB` and `committedDiskGiB`. A pylon holds its CPUs and memory while its VM is up, from launch until it stops, and its disk size until it is deleted. A paused pylon therefore counts toward committed disk only. Its memory is free until it wakes, which is how pausing idle pylons frees a node. Docker's backend reserves nothing, so its pylons count for nothing. Committed CPUs and memory count every VM whose controller is alive, check and reviewer threads and orphaned VMs among them.
- `Project.defaultNode` names a node, or is `auto`, so each thread that names no node boots where its pylon fits best. New projects default to `auto`.
- `NodeSummary.overcommitted` is true when a node's committed memory exceeds its memory. `NodeSummary.pylons` sorts the pylons in its latest observation into `up`, `paused`, `archived` and `crashed`, each with a count and the CPUs and memory their boots asked for, and `orphaned`, the IDs of VMs the registry has not placed on the node. It is null for a node never observed.
- `Thread.placement` says which node the thread's pylon boots on and why: the project's default node, the node the start named, or the node `auto` chose, with the room each node would have had left after the pylon or why it could not run it. A thread started before placements were recorded has none.
- `Thread.setup` says whether the thread's pylon boots from a template, which one and the commit it checks out over it, or boots fresh and runs `.nexus/setup`, and why. A thread started before setups were recorded has none.
- `Project.repoUrl` is an SSH or HTTPS git URL, or null for a scratch project. A scratch project's pylons start from `git init` on the branch, fetch nothing, and keep nothing once the thread is deleted, so their agents publish what is worth keeping. A scratch project never has a template.
- A thread's size is its project's `resources`, with any field `POST /v1/threads` gives in its own `resources` taking that field's place. It is fixed in the pylon's `boot.resources` when the thread starts, so every wake, unarchive and retry boots the same size, and a later edit of the project's resources changes only new threads. `ThreadDetail.pylon.resources` reports it.
- A pylon's repository is fixed when its thread starts: a clone of `repoUrl` at the branch, or at `start --commit`, or an empty repository on the branch. Its boot records which, so a pylon keeps the repository it started with.
- `Project.secrets` holds names and the hosts each value may be sent to. The values live only in each node's secret file. A `GH_TOKEN` granted to `api.github.com` and `github.com`, which the dashboard's GitHub access sets, lets the project's agents create GitHub repositories with `gh` and push to them over HTTPS.
- `Project.logins` is a list of `claude` and `chatgpt`. Each adds the hosts its login needs to the allowlist.
- The allowlist also holds the host of an HTTPS `repoUrl`, so setup can clone the repo, and every host a secret is granted to. A pylon's allowlist adds the host of an HTTPS dotfiles repo, which every boot pulls. SSH remotes need no entry, because SSH reaches only the pylon's own remotes: its repo's and its dotfiles'. A repository created inside a pylon is never one of them, so it is pushed over HTTPS.
- `Template.key` is the project, the image, and a hash of `.nexus/setup`, `preSetup`, the allowlist and the project's disk size, which is the template's disk. The control plane reads `.nexus/setup` at the thread's commit from the project's remote, with a shallow fetch that skips file contents. A template is reused for at most 72 hours, and only on the node it was built on and while that node reports holding it, because the registry records no template's sha256 to verify a copy against.
- `Template.state` is `building`, `ready`, or `failed`. A building template keeps its job's inputs and the envelope it last sent, so a control plane that restarts mid-build asks the probe about it instead of building again. A build that fails with a retryable code is forgotten, so the next start of its key builds again. One that fails setup stays `failed`, and the key's threads on that node boot fresh with its log until the key changes.
- `Template.commit` is the commit setup ran on. A thread booted from the template checks out its own.
- `Session.harness` is `claude-code`, `pi`, `codex`, `antigravity`, or `shell`.
- `Session.harnessSessionId` is the Claude Code session ID or the pi session file. Waking uses it to relaunch the session into its prompt. The pylon also keeps the list on its own disk, in `~/.nexus/sessions.json`. Claude's SessionStart hook labels its Herdr Core terminal with the session's ID as `claude.session_id`, and labels it again after a `/clear` or `/resume`, but it does not run while Claude waits at its login or trust screen. So Nexus starts every Claude Code session with `--session-id <uuid>`, and the record before a pause reads the ID from the terminal's command line while the terminal has no label. A session logged in with `/login` after it opened therefore resumes its conversation on wake. Nexus starts a fresh pi session with `--session ~/.pi/agent/sessions/nexus-<uuid>.jsonl`, so its command line names its session file from the start, until pi-shepherdr labels the terminal `pi.session_file`.
- `Session.title` is the session's terminal's `nexus.title` label, which `nexus session open --title` sets, or for a terminal opened by hand its name or its harness's label. It is null for a session last observed by a probe from before titles were reported.
- `Session.status` is `working`, `idle`, `blocked`, or `unknown`, from Herdr Core's status of the terminal when last read running. The probe reads Core's `done` and `error` as `idle`, and a terminal whose program has reported nothing, as every shell, as `unknown`. A row stored from an older probe can still say `done`. A session never read running is `unknown`.
- `Session.state` is `running`, `paused`, or `failed`. A paused pylon's sessions are `paused`: its node reports what its pause recorded, under the IDs they ran under, from a copy the backend keeps beside the checkpoint, because the checkpoint cannot be read while paused. A pause that recorded nothing, such as with no Herdr Core running, keeps the sessions the pylon had and marks them `paused`. Once the pylon runs again they are no longer `paused`, whether or not its node has read them yet: each runs in the terminal it had, with status `unknown`, and one in no terminal, which its last wake failed to bring back, is `failed` until a read says otherwise. The first list read after the wake replaces them with the terminals they came back in and the status Core reports. A session the wake did not bring back is `failed`, with the reason in `Session.message`, which is null otherwise. The next wake tries it again.
- `Session.id` names a session, and is what closes it. It is the session's `terminal`, the address of its Herdr Core terminal, such as `t7`. A failed session left in no terminal has a null `terminal` and keeps the address it was recorded at as its `id`, which Core never gives another terminal. Closing that one drops it from the pylon's `~/.nexus/sessions.json`. A paused session cannot be closed until its pylon runs.
- A preview's URL is `https://<node tailnet name>:<httpsPort>/`. The API reports it as the preview's `url`, so clients never build it.
- A preview's service is a declared or ad hoc service, or `port-<port>` for a port linked with `nexus preview`, from inside the pylon or from the Mac. A linked port stays linked across pauses until `nexus unpreview` unlinks it, from inside the pylon or from the Mac, and its preview lasts as long. A declared or ad hoc service's preview lasts for the thread's life. A preview's `title` and `description` come from the service's declaration or `nexus preview --title`, are kept on its row across pauses, and show in `nexus show`, `nexus ports`, and the dashboard's thread page.
- A thread's listening ports are not a record. Each running pylon's observation carries them, and the API joins each with the service that owns its port and that service's preview.
- The checkout holds `refs/nexus/turn`, a parentless snapshot commit for the latest autonomous reply, and `.git/nexus-turn`, its attempted turn identity: `input:<first submission ID>` for a harness reply, or `claude:<session>:<at>` for a Claude Code turn. These are pylon disk data, not registry records, and survive pause/wake. A snapshot includes uncommitted and non-ignored untracked files without changing HEAD or the real index. The harness attempts it before the first request and reads validate its identity against the active run's first input or the last attempted reply. A Claude Code session's `UserPromptSubmit` hook attempts it before Claude acts on each prompt, and a Claude worker thread's reads validate it against the thread's newest recorded turn start. Every read also requires `.git/nexus-turn` to name the snapshot's turn, so a later attempt that failed leaves no snapshot to read, whatever turn the caller expected. The latest-only conversation document `nexus.turn-snapshot` holds `{ turn: string | null }` and records the attempt before capture, even on failure. Unlike a generation task and its memos, that document and the first input identity survive tool-round handoffs. Missing or failed snapshots are unavailable, never a fallback to the preceding turn. `Changes.base` and `Diff.base` have `{ kind: "start" | "head" | "turn", commit: string | null }`; a turn always names the snapshot commit, even in an empty repository.
- `Output.kind` is `branch`, `diff`, `preview`, `file`, or `pull-request`. A declared diff output holds the changes since HEAD as the Changes view reads them, in a binary diff that `git apply` takes, with renames as renames and an ignored file the agent force-added included. Its base is HEAD's commit, or the empty tree before the repository's first commit.

## Checkout Git observations and outputs

A running pylon's `git` observation is `GitFacts`: `head` is HEAD's object ID (the empty-tree object ID before the first commit), `branch` is its local name or null for detached HEAD, `dirty` includes staged, unstaged and non-ignored untracked changes, and `branches` lists each local branch's `name`, `head` and nullable `pushedAs`. An unborn branch has no ref yet and is absent from `branches`; its name remains in `branch`. Internal Nexus snapshot refs are not local branches and are excluded.

`pushedAs` counts only remote-tracking refs whose reflog records a push from this checkout (`update by push`), so a branch the checkout cloned, fetched or checked out is null until the checkout pushes it. Among those, it uses a non-symbolic remote-tracking upstream first. Without one it uses a same-named ref, preferring `origin/<name>` or else a unique match on another configured remote. Without any of those, it is `origin/<name>` when that ref, though only fetched, points at the local tip and the branch's own newest reflog entry, the one that set its tip, is a commit this checkout made (any entry starting `commit`, including `commit (amend)`, `commit (merge)` and `commit (cherry-pick)`). It also counts when that entry is `branch: Created from HEAD` or from a local branch, and that source's reflog records a commit of the tip among its newest 4096 commit entries. So a push made from another clone, or one cut short and then fetched, still counts for the branch this checkout committed. A branch created from or reset to a remote-tracking ref, or fast-forwarded by a pull, merge or rebase, never borrows a commit HEAD made elsewhere. At most 32 such branches are checked per read. Otherwise it is null for no match or ambiguous non-origin matches. This discovers pushes without an upstream, including `push.default=current`, force-pushes and agent PR workflows. It does not require local and remote-tracking tips to match, because a published branch can have unpushed local commits; shared commit IDs alone do not associate differently named branches, and a fetched ref counts only under the branch's own name. Tracking refs are local evidence, possibly stale, not a fresh remote query. A push cut short after the remote accepts it, such as one piped into `head`, can leave no tracking ref or reflog entry, so its branch stays null until a fetch shows origin at a tip this checkout committed, or the checkout pushes it again.

The probe reads only running pylons, at most once a minute per boot across snapshots; results, including failures, are cached. Reads use one guest exec, no network or index refresh, with a 2.5-second helper deadline, 3-second exec timeout, 1000-ref and reply-size limits. Failure or exceeding a limit yields null, never partial Git facts; other observations continue. The probe runs each pylon's fact reads in parallel and independently bounds their controller waits to three seconds (five for services), retaining timed-out reads until they settle to prevent duplicate outstanding RPCs. Late results are discarded. Git subprocess groups, including filter children, are killed on cleanup. Lazy fetching and Git transports are disabled for observations, so missing partial-clone objects can produce null, never a network fetch. Full branch refs avoid branch/tag ambiguity, and ref fields are NUL-delimited rather than split on Unicode line breaks. `branch` outputs use each non-null `pushedAs` as their `ref`; a dirty checkout produces a `diff` output keyed by `head`, including the empty tree for dirty scratch checkouts. Outputs accumulate even when a branch later disappears. These branch outputs feed PR discovery, which still asks GitHub for open PRs on the project's repository and uses only `origin/` outputs.

## Attention and seen

The registry stores each thread's nullable `seenAt` and `lastReplyAt` as Unix milliseconds, added by migration. A turn ending records `lastReplyAt`; streaming and parked tasks do not. A turn ending is no reply while the thread's Claude worker's own session still has a turn, or waits on a dialog, so another session in the pylon that finishes, such as a pi session beside the builder, never makes the thread's attention `reply` while the builder works. Any other session's turn end is a reply, so a new session Claude starts in the worker's terminal after `/clear`, or one a person runs by hand after a failed launch, still replies. Old rows start with null timestamps. If recovery finds a previously running turn ended, its reply is dated at recovery.

The registry derives `attention` in order: failed pylon or Claude worker, unless the thread is archived, `decision` (the thread's review ended for the person, as [review records](#review-records) say, or one of its questions is open, as [question records](#question-records) say, or the builder stopped short of a pull request after two nudges, as [nudge records](#nudge-records) say), `died` (the Claude worker's latest turn died and Nexus does not resume it, as its `workers.resume` says), parked tasks, `limited` (the Claude worker's session stopped on its usage limit, as [Claude worker conversations](#claude-worker-conversations) say), `boot-held` (the planner has held the pylon's boot or wake for a minute, for a held secret its node's probe has not been handed or for memory its node does not have; the hold is kept in the control plane's memory, not in the registry, and the first pass after a restart finds it again), unread reply (`lastReplyAt > seenAt`, with null seen treated as unread), running harness or session turn, waiting session, then null. Parked tasks are tracked for every conversation at harness recovery, independently of client watches, and the harness reports each change to the registry's parked flag. Deleting a thread clears its flag, because the delete aborts its run, and opening the registry clears it for threads deleted before that. The registry recomputes attention whenever one of its inputs changes, stores it, and appends `attention.changed` when it differs, and opening the registry recomputes every thread's. Both the thread list and detail report the stored value and both timestamps, so they match the thread's latest `attention.changed` event.

Each recorded reply timestamp is strictly greater than the preceding reply and seen marker, nudged forward by a millisecond if needed, so reply identities and unread ordering survive same-millisecond events and clock corrections.

Mark seen changes only `seenAt`. An optional `lastReplyAt` in the request caps the mark at the reply the client rendered; null marks nothing. Ordinary seen marks never move backward, so a stale page cannot undo another client's seen mark. Mark unread sets it one millisecond before the latest reply, or null without a reply. Neither is human activity, changes the pylon, nor wakes it, including on archived threads.

## Pylon states

A pylon's desired and actual states are computed on every reconcile tick and never stored.

The desired phase is `running`, `reading`, `paused`, or `deleted`. It follows the thread:

| Thread state | Desired phase |
|---|---|
| `active` or `idle` | `running` while a harness or reported session turn runs, or the agent was active in the last 5 minutes, or a human in the last 20, or a review or a resume of a turn that died awaits the agent (`Thread.awaitedUntil`). Otherwise `paused` |
| `archived` | `deleted` once the thread has been archived for its disk's hold, `diskHoldMs` of its `startedBy` (24 hours for a person, 1 hour for `nexus-review`, `nexus-check` and `nexus-verify`, and 24 hours for any other starter), its usage is settled (`Thread.usageSettledAt`) and the newest verified backup began after that (`Thread.backedUpAt`), as `diskKept` in `src/control/reconcile.ts` says. Before then `reading` while the usage backfill or the archive's settle reads its pylon (`Thread.readingUsage`), and `paused` otherwise, at once. [Retention](#retention) deletes the thread after 7 days with no activity, so its pylon goes then, whatever its usage |
| `deleted` | `deleted`, until [retention](#retention) purges the thread, once its pylon is gone |

A message, an attached terminal, a dashboard visit or a preview hit counts as human activity, so each one wakes a paused pylon. A prompt submitted in any Claude Code session in a running pylon counts too, at the time its UserPromptSubmit hook stamped it, or now if the pylon's clock stamped it later, unless Nexus typed that text into the thread's Claude worker or launched the worker with it. The hook's `session.turn-started` carries `promptSha256`, the SHA-256 of the prompt without the `<pasted_content>` tags Claude Code wraps a pasted one in, and the control plane compares it with the hashes in `worker_senders` and the hash of `workers.prompt`, per thread, not per session. A prompt no one typed gets no hash, so it counts for nobody: one that opens with an envelope Claude Code or Herdr Core wraps it in, as `<task-notification>` for a background task that finished, `<cross-session-message>` for another session's message and `<hc>` for Herdr Core's note or another terminal's `hc send` (`typedPrompt` in images/pylon/nexus-contract.ts). The person's dashboard message is typed by Nexus, so it counts when it is sent, not again at its turn. An image from before the hash sends none, so its prompts count for nobody. `nexus exec` is not human activity.

`thread_archives` holds when each archived thread was archived (`Thread.archivedAt`). Archiving an archived thread again keeps the first time and its settle, and any other status removes the row, so the next archive counts from zero and is read again. The row also holds the archive's settle: `usage_settled_at`, when a read of the pylon's disk after its pause reached the end of every transcript (`Thread.usageSettledAt`), and `settle_failures`, `settle_failure` and `settle_failed_at`, how many settles failed in a row since, the last one's first line and when (`Thread.settleFailure`). A settle that reads the disk clears the failures, and a settled archive stays settled. The table's check holds the three failure columns together and allows no failure on a settled archive. `usage_unread` is why the archive's usage cannot be read (`Thread.usageUnread`), as of a failed pylon, whose disk then goes at the end of its hold without it, and the check allows it only on an archive neither settled nor failing. The `backed-up-at` setting holds when the newest verified backup began (`Thread.backedUpAt`, on archived threads only), which the control plane reads from the backup unit's status file every minute and never moves back. The migration that added the settle left every archive before it unsettled, so no disk goes until a settle reads it, and an archive whose node no longer has its pylon is settled at once, since it has no disk to lose. A deleted disk deletes only the pylon: the thread stays `archived`. Only this delete, the end of the archive's settle, sends a `delete` for a thread that is not deleted, and it records the pylon in `disk_cleanups` (`pylon`, `thread`, `requested_at`) in the save before that `delete` goes out, while the node still reports the pylon. Once the node reports it absent, one transaction resets the thread's Claude transcript read to the start while keeping the stored entries, so the fresh session's transcript appends after them, clears the pylon's failure and failed attempts, so an unarchive boots it fresh, and removes the row. This rests on the node's report of the disk, not on the job's result, which the probe forgets after 10 minutes or a restart. An unarchive before the delete ran keeps the row until the node reports the pylon running from a boot after the row's `requested_at` (`bootedAt`, the node's clock, against the control plane's), with no delete in flight, which proves the old disk booted. Then the row goes and nothing else changes. A listing alone keeps the row, even a `running` one, since it may predate a delete the probe has since forgotten. A pylon that kept running from before the request, as when its delete was refused, keeps the row until its next absence finishes it or a thread delete removes it. A thread delete removes the row with everything else it clears. A failed pylon whose disk the archive's settle did not delete, such as one its node already had no disk for, keeps its failure. The migration that made the table stamped every thread already archived with the migration's own time, so no disk went until 24 hours after that deploy.

`reading` runs the pylon without its sessions, so no agent starts. The planner sends its `spawn` with `relaunch: false`, which boots the disk and leaves the sessions for the next spawn to bring back: the pylon VM backend keeps `relaunch` set beside the checkpoint, with the session list the last pause recorded, and the Docker backend keeps its relaunch mark. A pause before that spawn records no sessions, since the core would list none of them, and keeps the list it had, on the disk and beside the checkpoint. The probe reports no `liveHash` for a pylon such a spawn booted, so once a person unarchives the thread, the planner sends a normal spawn, which brings the sessions back. A running pylon is done for `reading` whatever its `liveHash`. A failed wake for `reading` is never tried again and never fails the pylon: the backfill skips the thread, and the pylon pauses. Every step the planner plans while the desired phase is `reading`, the spawn or a fetch of its image from another node, or a step it gives up on, such as for an image no online node holds or a broken VM, is `uncounted`, and its job is saved so marked. The failure of an uncounted step leaves the pylon's attempts as they were. The loop hands it to the usage hold, which skips the thread for the planner's code, such as `artifact-missing` or `backend`, and its reason, unless the thread was unarchived meanwhile. A job that fails after the backfill let go of the pylon, as after a stop, goes to no hold, so it neither fails the pylon nor holds back its pause, and is not one of its next wake's tries. Placement counts a pylon woken for `reading` as about to boot, as it does one wanted `running`.

The actual state comes from the probe's last observation and the job in flight:

| State | Meaning |
|---|---|
| `spawning` | A `spawn` job is creating the pylon, or booting it from its checkpoint |
| `running` | The VM is up and services are started. A wake may still be relaunching its sessions |
| `pausing` | A `pause` job is recording sessions, stopping services, and writing the checkpoint |
| `paused` | Only the checkpoint exists |
| `deleting` | A `delete` job is removing the disk and logs |
| `absent` | The node does not have the pylon. It is not created yet, it was deleted, or it was lost. The thread's status tells which. The dashboard shows it as "not on its node" |
| `failed` | The planner gave up after a job failure it cannot retry, or after 5 attempts. The reason names the last job's code, its message and the end of its log, or, for a pylon its node reports broken, the node's detail and the last lines of its controller log, at most 60 lines and 8 KiB, which the node redacts before they leave it. The registry keeps the reason, so it stays after the node goes offline. A human retries with `POST /v1/threads/<id>/pylon/retry` or the dashboard's Retry button, which clears the reason and the attempts even after a failure the planner may not retry. A pylon whose setup failed before its first checkpoint holds no work, so its node removes it, and a retry boots it fresh and runs setup again. A broken pylon is paused onto its newest disk after a retry, which discards the broken VM, and then resumed. A pause never saves a disk whose setup failed: a VM with no checkpoint is removed, so it boots fresh and runs setup again. When the node reports that the disk already holds a failed setup, or has a checkpoint a pause would save it onto, every boot of that disk would repeat it, so the pylon is neither paused nor retried, and the thread must start again. So is a broken pylon whose node gives a cause this control plane does not know, or none. A deleted thread's pylon shows its delete instead |
| `unknown` | The node is offline. The dashboard shows the last observation, marked stale |

## Reconciling desired and actual state

On every observation and every 5 seconds, the control plane's planner compares each pylon's desired phase with what its probe reports. It sends the probe only the next job that closes the difference, from the desired phase read again after any wait on the probe, so a change during the wait, such as an unarchive, is what the plan acts on. Every job gives the same end state when it runs twice, or after an earlier run stopped partway. A deleted thread's pylon is gone once its node has neither the VM nor a preview routed to it, so a pylon whose VM was removed by hand still gets a `delete` that unpublishes its previews. Once it is gone, with no job, preview port, retry or Claude launch left to settle, the planner skips it, until its node lists or routes it again. It skips an archived thread's pylon the same way once its node neither has nor routes it, as after its disk's delete a day after the archive, while no job, preview port, disk delete, retry, Claude launch, wake for reading or failure to record is left to settle, and ticks it again once one is or the thread is unarchived. A checkpoint is removed only by `delete` of a pylon the registry knows, so a wiped registry never deletes a pylon's disk, and retention purges a deleted thread only once its pylon is gone.

## Retention

The control plane removes closed threads in two steps, on a pass every 10 minutes (`src/control/retention.ts`, `src/control/retention-pass.ts`). Each delete and purge is logged with why.

1. An archived thread with no activity for 7 days is deleted, as `nexus delete` deletes it: its status becomes `deleted`, its streams and attached terminals end, its agent is deleted, and the planner deletes its pylon. Its 7 days count from the latest of its archive (`Thread.archivedAt`), its human and agent activity, its last reply, and the `retention-since` setting. The delete goes whether or not its token usage was read off its disk, so `diskKept` keeps no disk past it. The person decided so on 2026-11-09, as they did for a failed pylon's disk on 2026-11-02.
2. A deleted thread is purged from the registry 7 days after its delete, which `threads.deleted_at` records, once a verified backup began after it (`backed-up-at`). So a backup still holds every purged thread, as backups are kept 7 days. The purge removes the thread's row and every row tied to it, in one transaction. A purge that fails is logged once, and the pass goes on with the other threads and tries it again on the next.

Until then an archived thread keeps every record, and only its pylon's disk goes, as the [pylon states](#pylon-states) say. A deleted thread keeps its row, its pylon's row, its outputs, questions, review, PR watch, nudge, judgments and token usage records. Its delete clears its archive row, its session order, its Claude transcript, the messages typed into its Claude worker and its disk cleanup, and its pylon's sessions and previews go once the planner has deleted the pylon.

A thread stays past its 7 days while something still reads it. Each pass logs why once, for each thread it keeps.

- A queued thread whose status is `queued` names it in its `after`.
- A pipeline item not queued yet comes after the item it became, so the item's queued thread will wait for it.
- One of its pull requests is open, as its PR watch last read it. The watch keeps reading the state of an open pull request of an archived or deleted thread, sending nothing, so a merge after the archive frees the thread.
- One of its questions is open.
- A review that has not ended names it, as its builder, a reviewer, its check thread or a verify pylon.
- The usage backfill or an archive's settle holds its pylon.

A deleted thread also stays in the registry while any of these holds.

- A stored review names it as a reviewer, check thread or verify pylon. Its builder's purge takes the review, which frees them.
- Its pylon is not gone: its node's last observation lists or routes it, or a job, preview port, retry or Claude launch of it is left to settle, as the planner reads it. Only a pylon the registry knows is ever deleted, so purging its row first would leave its disk on the node for good. A node no longer in the registry has nothing of it, and one never observed keeps it.
- Its harness conversation's abort is not recorded in `aborted_conversations`, which a start reads to abort a conversation a delete left running.

The migration that added retention stamped every thread already deleted with its own time, and wrote that time to `retention-since`, so retention deletes and purges nothing until 7 days after that deploy. The person has that week to unarchive what they want to keep. After it, each pass deletes at most 20 threads and purges at most 50, oldest first, so a registry full of old threads empties gradually.

Each store's holding (`Holding` in `src/control/db.ts`) says what a purge does with each table whose rows name a thread or its pylon. `purge` is the condition of the rows it deletes, over the thread's ID, its pylon's and its harness conversation's, and `keptOnPurge` says why the table keeps them. A table whose rows a delete clears (`deletedWithThread`) is purged by its `thread` column too. The purge checks foreign keys at its commit and deletes the thread's row last, so a row left behind that names the thread fails the whole purge. `src/control/table-ownership.test.ts` fails for any table with a column whose name holds `thread`, `pylon`, `builder` or `reviewer`, or a foreign key to `threads` or `pylons`, whose holding says neither.

A purge never removes these.

- `events`. The log keeps its newest 10,000 events on its own, and deleting a thread's from among them could move the oldest past a client's cursor, which would then read as expired.
- `start_requests`. A start repeated under a purged thread's request ID still finds the thread, and answers 409 that it was purged rather than starting it again, and a pipeline item still finds the thread it became, whose phase then reads `archived`, as its thread was deleted and purged. No record says whether that thread's pull request merged, so `item add` refuses, with 409, an item after such an item, and an item already after one is held.
- `queued_threads`, which holds a queued start as it was asked for.
- `usage_days`, whose daily sums keep a purged thread's calls, though its `usage_records` go. `reviewed_prs` and `review_rounds` keep what each pull request's reviews read and spent.
- `usage_backfill`, the backfill's one run, which names a thread only while it holds its pylon.
- The conversations in the harness's `harness.sqlite`. pi-durable has no way to delete one, so a purged harness thread's conversation stays there, aborted.

A purged thread answers 404 to `GET /v1/threads/<thread>` and every other route, as a thread that never existed does.

## PR watch records

`pr_watches` stores one JSON record per thread in the control-plane registry. `links` holds each GitHub PR snapshot (`repo`, `number`, `title`, `url`, `state`, `checks`, `review`, `conflict`, and from each read of an open PR its `head` and `summary`, the description's first paragraph; a link the watch has not read yet has an empty `url`, so its first read baselines the comments the PR already has), the event IDs already consumed, and whether a reported failure still awaits recovery. `commentWakes` counts consecutive comment-only messages across that thread's PRs. Only feedback with GitHub `author_association` `OWNER`, `MEMBER` or `COLLABORATOR` enters the event cursor or this count; PR authors have no exemption. `pending` holds a durable request ID and message until the harness admits it, or until it is typed into a Claude worker's session; `error` holds a credential-free retry notice. These records survive archive and process restart. Rediscovery changes a reopened link from `closed` to `open` without resetting its event cursor, pending recovery or the thread's comment-wake count. ETags and response bodies are an in-memory, per-resource cache and need not survive restart.

The save that first stores a PR read from GitHub appends a `pull-request.linked` event in the same transaction, so a follower hears of each PR once, and a crash cannot keep one without the other. A placeholder the watch has not read yet, with an empty `url`, fires nothing, and neither does a later change of state, a reopen or new feedback.

A linked PR contributes an `Output` with `kind: "pull-request"` and `ref` equal to its GitHub URL. `ThreadDetail.pullRequests` supplies its structured metadata. GitHub, not a probe or checkout, owns that metadata. The optional control-plane GitHub token is an exception to the node-only tool-secret rule: it is read from a separate protected file and used only for GitHub reads and a landing's merge, never sent to a pylon.

## Review records

`reviews` stores a builder thread's latest review, one JSON record per builder, with its reviewer thread in a unique column. The PR watch skips every thread started by `nexus-review`, so a reviewer stays skipped after a later review replaces the record that named it. `Review` in `src/control/review-model.ts` is the shape, which the review routes answer, and `GET /v1/threads/<thread>` serves its public facts as `ThreadDetail.reviewView`, never the record. A record is upgraded as it is read: a finding stored with `severity` reads `serious` as `P1` and `minor` as `P3`, and a `maxRounds` above 5 reads as 5.

- `id` is `rv-` and eight hex digits. It starts every token the agents echo and every request ID the loop sends under. `expect` is the token the awaited answer must echo, random per request, and `sent` counts the review's messages, numbering their request IDs `<id>:<n>`.
- `reviewerStarted` is false from the review's start until the loop starts the thread `reviewer` names. A record stored before it reads true.
- `builder`, `reviewer`, `pr` (`repo`, `number`, `url`, `title`, `branch`) and `models` (`builder`, `reviewer`) say who reviews what. `reviewerKind` is `harness` or `worker`, and only a harness reviewer's approval can land. `maxRounds` is 1 to 5, the rounds this review may spend: 5 by default less `earlierRounds`, the rounds the PR's earlier reviews spent, which `review_rounds` keeps by review, with none for a review whose reviewer never started, or what `--rounds` grants. A record stored with a higher cap reads as 5, and one stored before `earlierRounds` reads 0.
- `second` is absent unless the project's `secondReview` rule named the pull request when the review started. It is absent too until a round's head first meets the rule. Then it is the second reviewer, `{ kind: "worker", rule, thread, model, expect, asked, since, nudges, failing?, outbox }`, with its own side of the conversation as the review's own fields keep the first reviewer's, `{ kind: "starting", rule, model, since, tried, why }` while its thread has not started, or `{ kind: "none", rule, why }` when no second reviewer could run or its thread did not start within 30 minutes, which holds the landing. Each round it reviews has `secondVerdict`, its verdict in the shape of `verdict`, null until it answers. `brief` is the builder's first message, cut at 8,000 characters, which each reviewer's first request carries, or null.
- `land` is null to stop at approval, or `{ requestedBy }`, the deployer who asked for the landing, with `fromProject: true` when the project's `autoReview` asked for it, so each landing reads that setting again. `auto` is true for a review the loop started on its own. A record stored before it reads as false. `merged` is the merge commit once the PR merged, after which the review never lands again.
- `rounds` holds one entry per review of a head: `head`, the reviewer's parsed `verdict` (`verdict`, `findings` with `id`, `priority` (`P0` to `P3`), `where`, `summary`, `detail`, `reserved` cases, and `notCheckedLive`), the `check` at that head (`passed`, the output's tail), run while the reviewer reads it, the `live` check at that head once its checks passed, `absent` when the head has no `.nexus/verify` or `ran` (`thread`, the verify pylon's, `passed`, the output's tail), and unset until it gave a verdict, the builder's `answers` (`id`, `action` fixed or rejected, `reason`), and `conflict` (`base`) once the landing found that head conflicting with its base, which makes it a `CONFLICT` finding for the builder to rebase. `quotedFrom` is the digest of the description the reviewer last quoted from when a landing asked it again. `unstated` is `asked` while the builder is asked, as a `STATEMENT` finding, to add to the description what could not be checked live, at a head with no `.nexus/verify` whose reviewer quoted no such passage, and `answered` once it answered or the review ended.
- `phase` is one of `reviewing` (`check`, the round's check beside the reviewer, with `startedAt`, `thread`, the check thread of the run in progress or null, `unrunnable`, the output of a check its pylon could not run, `refused`, why no node could take it, and `room`, true when a node refused it for room alone, so it starts once one has room, where any other refusal leaves it for once the reviewer approves; absent once the round has its result), `fixing`, `quoting` (`asked`, the digest of the description the request for the reviewer's quote of what could not be checked live carries, once it is saved to send, or null), `checking` (`startedAt`, and `thread`, the check thread of the run in progress or null), `verifying` (`startedAt`, `thread`, the verify pylon's thread of the live check in progress or null, `refused`, why no node could take its verify pylon yet, and `room`, true when that was for room alone, which the review waits out with no deadline), `approved`, `merging` (`authorized`, the head the review is about to merge, saved before the merge call, or null, `previous`, the release a failed deploy of that merge rolls back to, saved with it, the desired release when the landing took its turn or null when there was none, and absent for a pull request that does not deploy, and `waiting`, why a landing that deploys has not authorized its merge yet, while another landing that deploys is under way, a deploy drains the control plane, or not every service reports the desired release healthy), `deploying` (`commit`, `previous`, `requested`, `deadline`), `rolling-back` (`commit`, `previous`, `why`, `requested`, `deadline`), `landed` (`commit`, and `inTurn`, when it landed while its builder was in a turn, until a later pass archives the builder or leaves it to the person), or `needs-person` (`cause`, which part of the loop held it: `rounds` ran out, a `gate` failed again or the builder answered it without a push, the check or live check gave `no-verdict`, an `agent` gave no answer the loop could read, the merge `policy` held it or GitHub would not merge, the PR closed or merged `outside` the review, a `thread` is not active, or the `deploy` or its rollback failed, and `unrecorded` for a hold saved before causes without a label; `reasons`; and `label`, the state of the `needs human review` label for a review whose rounds ran out: `adding`, `added`, or `failed` with `why`). `approved`, `landed` and `needs-person` have ended.
- `lineLeft` is kept on a shared install's review until it ends. It is null while the reviewer's pylon waits in its node's line, for memory or for its owner's cap, and otherwise the moment the pylon left it, from which the reviewer's 3 hours count across a restart of the control plane. A review first seen outside the line, such as one stored before the mark, gets the moment the control plane that saw it started, so it counts from that restart once. An ended review has none.
- `outbox` is the next message (`to`, `id`, `text`, and `attempted`, when its first send began, saved before that send), saved before it is sent. `since` is when the agent the loop waits on was last sent one, and `nudges` how many reminders in a row it has had.

A check thread is a bare thread, with no conversation and no Claude worker, whose `startedBy` is `nexus-check`. It lives only while its run does, and the review loop deletes any it does not hold. A verify pylon's thread is a bare thread whose `startedBy` is `nexus-verify` and whose pylon's `boot.resources` has `nestedVirtualization: true`. The review loop archives it after its run, and any that no review holds and no person has been to since it started.

A node's latest observation has `nestedVirtualization: true` from a probe whose backend can give a pylon KVM of its own. Placement puts a pylon whose boot asks for nested virtualization only on such a node.

`needs-person` makes the builder's attention `decision`. A new `nexus review` replaces an ended record, and `nexus land` moves an approved one, or one the policy held after its check passed, back to `checking`.

## Question records

`questions` stores each question a thread asked the person, one JSON record per question, keyed by the ID its asker chose, with its thread in a column. `Question` in `src/control/questions.ts` is the shape, a union on `kind`, and `ThreadDetail.questions` serves a thread's, ordered by `askedAt`, and then by the order they were asked. Asking again with an ID that exists keeps the stored record. `answer` is null until the person answers, then `{ option, by, at }`, which is never replaced, so a second answer reads the first. A failure judgment's question has `failure`, the `thread.failed` event it asks about. Archiving the thread sets `withdrawn`, `{ by: "archive", at }`, on each such question still unanswered, and on each unanswered proposal of a planning thread, in the archive's transaction, and keeps the record. A withdrawn question takes no answer. A judgment's question asked before this takes its `failure` from its ID when the registry migrates, and an open one of a thread archived already is withdrawn as of the archive. A question stored before `kind` takes it from the field of its kind when the registry migrates: `cleanup` for a node's, `ask`, `holds` or `proposal` for one with that field, and `judgment` for any other. The table's `node` column held a node's cleanup question in place of a thread. The migration that made the cleanup delete on its own turned each delete such a question recorded into a row of [`cleanup_deletes`](#cleanup-deletes) and removed every node question, open ones too, so no card or Needs you count of one survives the upgrade. The column stays, null on every row, since a migration of the arc's list indexes it. `reserved` is null on every kind but `holds`, and stays on each record because an older CLI's `show` reads it. An open question, one neither answered nor withdrawn, makes its thread's attention `decision`, recomputed in the transaction that asks, answers or withdraws it. `answerer` is `person` or `deployer`, and [the answer route](cli.md#questions) checks it against the caller.

A review's question about its holds is `holds-<review>-<digest>`, the digest made from the head, the base and the holds, whose `holds` holds the review, that head and base, and the holds it names. The review loop asks it, and in the same transaction deletes each other unanswered one of the builder's whose ID starts `holds-`, so one question is open per builder and an answer to a replaced one finds none.

A Claude worker's AskUserQuestion call is the question `ask-<call ID>`, whose `ask` holds the call's session, ID and questions, and whose answer adds `choices`, one per asked question. The registry asks and withdraws these itself, from what the pylon's hook reports waiting, as [the design](design.md#questions-for-the-person) describes. An unanswered one that no longer waits is deleted. `waiting_asks` stores each thread's latest report, keyed by the thread, as a JSON array of `WaitingAsk` from `src/control/questions.ts`: an `ask` and the `at` when its hook started waiting. Each report replaces the one before. An answer that finds no hook waiting drops its ask from the stored report, and archiving or deleting the thread deletes the row. The transcript cannot open an ask, since Claude may write the call to it only once the dialog is answered, but its result entry for the call closes one.

## Start request IDs

`start_requests` stores each request ID a `POST /v1/threads` came with, keyed by the ID. `thread` is the thread it started, or the ID a queued start's record keeps, and `body` is the SHA-256 of the rest of the start's body as the API parsed it. The row is written in the transaction that inserts the thread's row or the queued record, so a start that failed stores none, and a repeat of the ID finds the thread exactly when one exists. A repeat with another `body` is refused.

## Nudge records

`nudges` stores what the nudge pass in `src/control/nudge.ts` knows of a builder that stopped short of a pull request, one JSON record per thread. `{ "state": "nudged", "turn", "count" }` says the latest nudge answered the turn that ended at `turn` (the thread's `lastReplyAt` then), and `count` nudges went out in a row. `{ "state": "sending", "turn", "count" }` is that nudge saved before it is sent, so a pass after a crash sends it again under its own request ID before it judges a later turn, and a crash never costs the count. `{ "state": "person", "turn" }` says the turn after the second nudge stalled too, which makes the thread's attention `decision`. `{ "state": "opened", "turn" }` says GitHub found a pull request on the thread's branches after that turn, which the PR watch had not linked, as it does not one that merged or closed before it saw it open, so the pass does not search again until another turn ends. `{ "state": "left-alone" }` says the person sent the thread a message after its first reply, and is kept for good, since the transcript that showed the message may later drop it. The pass deletes any other record once the thread has a pull request or a review, or is archived or deleted. [Nudging a builder that stopped short](design.md#nudging-a-builder-that-stopped-short) has the rule.

## Judgment records

`judgments` stores one JSON record per judged failure, keyed by `failure`, the ID of the `thread.failed` event that the pylon's failure appended, with its thread in a column. `Judgment` in `src/control/judgment-store.ts` is the shape, and `JudgmentView` in `src/control/judgment.ts` is the API's view, which `ThreadDetail.judgments` serves oldest failure first.

- `node` is where the pylon failed, `failed` the failure's reason as the registry held it, and `startedAt` when the judgment started.
- `request` is the brief and the token its answer echoes, saved before the brief is sent, or null when the control plane decided without a judgment because the thread's retries were spent.
- `conversation` is the judgment's harness conversation, null until it is created. `reply` is the judgment's reply, its last 8,000 characters, once read.
- `phase` is `{ "kind": "judging", "deadline" }`, with `deadline` null until the brief is sent and then when the answer is due, `{ "kind": "acting", "verdict" }`, saved before the control plane acts, `{ "kind": "asked", "verdict" }`, while question `judgment:<failure>` waits for the person, or `{ "kind": "done", "verdict", "outcome" }`.
- A `verdict` is `{ answer, why, by }`: the answer `retry`, `retry-elsewhere` or `person`, why, and `by` `judgment` or `control plane`, for the control plane's own rule.
- An `outcome` is `{ "kind": "retried", node, on }`, `{ "kind": "moved", from, to, on }`, with `on` `verdict` or `answer`, the person's, or `{ "kind": "left", why }`. A retry or a move on the verdict counts against the thread's two retries.

A save replaces the stored record only when it is still the record the pass read, in the transaction that runs the action it records. `judgment_since` holds one row, the newest event's ID when the migration that adds `judgments` ran, and no failure at or below it is judged.

## Queued thread records

`queued_threads` stores one JSON record per thread queued with `nexus start --after`, keyed by the ID the thread gets when it starts. `QueuedRecord` in `src/control/queue-store.ts` is the shape, and `QueuedThread` in `src/contract/threads.ts` is the API's view of one that has not started. A record's `refused`, `{ at }`, says a start was refused for a branch the remote does not have, which makes it `blocked`. The next attempt clears it or sets it again.

- `id`, `title`, `project`, `startedBy` (who queued it, the thread's `startedBy` once it starts) and `createdAt` (when it was queued).
- `after` holds the predecessor thread IDs, without repeats, each a thread or another queued record when it was queued.
- `request` is the `StartRequest` the start runs, frozen when it was queued: `node` is the start's, or absent for the project's default when it starts, and `resources` is the start's size filled field by field from the project's then.
- `message` is a Nexus agent thread's first message, and null for a Claude worker, whose prompt is `request.claude`.
- `status` is `queued`, `archived` (cancelled; unarchive makes it `queued` again), `deleted`, or `started`. Only the transaction that inserts the thread's row sets `started`, together with `startedAt`, the thread's `createdAt`, and `firstMessage`, which is `pending` until the message is sent and `sent` after it, or null with no message. That transaction refuses a record that is not `queued`, so a thread starts at most once.
- `startNow` is who asked `start-queued` and when, or null. `lastError` is why the latest start attempt failed, cleared by the start.

What blocks a queued thread is not stored. Each pass and each view derives every predecessor's `Wait` from its thread, its `reviews` record and its `pr_watches` links.

## Pipeline item records

`pipeline_items` stores one JSON record per pipeline item, keyed by its ID, `it-` and 12 hex digits, in the order they were added. `ItemRecord` in `src/control/pipeline-store.ts` is the shape, and `PipelineItem` in `src/control/pipeline.ts` is the API's view.

- `id`, `project`, `title`, `addedBy` (who added it, its thread's `startedBy`) and `addedAt`.
- `request` is the `StartRequest` its queued thread starts with, as checked when it was added, and `message` a Nexus agent thread's first message, null for a Claude worker, whose brief is `request.claude`.
- `after` holds the IDs of items of the same project, each added before this one.
- `approved` is who approved it and when, or null. `cancelled` is who cancelled it before it had a thread, or null. `lastError` is why the pass could not queue it last time, cleared once it is queued.

An item's thread is not stored. It is the thread the start request ID `pipeline:<item>` made in `start_requests`, which the transaction that writes the queued record stores. Its phase is not stored either: each view derives it from that thread's `queued_threads` record, row, `reviews` record, `pr_watches` links and `thread_attention`.

## Token usage records

`usage_records` holds one row per model call an agent made, keyed by `id`, the call's own ID in the agent's record. A row is an `AgentCall` from `src/control/agent-usage.ts` with the `thread` it was read from, and that thread's `project` and `role`.

| Source | `id` | `agent` | Read from |
|---|---|---|---|
| A Claude Code session in a pylon, such as a Claude worker, its subagents and a Claude reviewer | `claude:<message.id>` | `claude` | Each `assistant` record's `message.usage` in every `*.jsonl` under `~/.claude/projects` |
| A pi session in a pylon, such as a harness reviewer | `pi:<responseId>`, or `pi:<entry id>@<entry timestamp>` for an entry without one, which a fork copies unchanged | `pi` | Each assistant `message` entry and each `usage` entry under `~/.pi/agent/sessions`, a Pi worker's session among them |
| An ACP worker, such as an Antigravity, Pi or Codex worker | `acp:<session>@<at>` | `acp` | Each `usage` entry its bridge appends to `~/.nexus/workers/<session>.jsonl`, one per prompt, under the model the bridge set, or `default`. A worker whose agent's session is a pi session file is counted from that file, so its entries are not. Codex's own `~/.codex/sessions` are not read, so a Codex worker's call counts once |
| The Nexus agent | `harness:<conversation>/<entry>` | `pi` | Each assistant message in the conversation's pi-durable entries |

- `input`, `output`, `cacheWrite` and `cacheRead` are token counts. For Claude Code they are `input_tokens`, `output_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens`. A call's total is their sum.
- `model` is the model the record names. `at` is the call's time in Unix milliseconds.
- `thread` is the thread the call was read under, and `project` its project. `role` is `reviewer`, `check` or `verify` for a thread the review loop started, `builder` for one a person started from a tailnet node, and `other` for any other starter. Calls of verify pylons recorded before `verify` existed stay under `other`.
- A call already recorded keeps its `thread`, `project`, `role` and `at`, and each count keeps the larger of the stored value and the new one. A read under another thread changes nothing, so a session copied into another pylon stays with the thread that first recorded it. Claude Code writes one record per content block, and each record carries the call's whole usage, so a call read again, read by two reads, or copied into another file by a resume or a fork counts once.
- A call with no tokens, and Claude Code's own `<synthetic>` messages, give no record. A pylon's read is refused whole when a call's ID does not start with its own agent's prefix, `claude:` or `pi:`, or a count is over 10⁹, so a pylon cannot write a harness call or a sum SQLite cannot hold.

`usage_days` holds the sums of the calls per UTC day, project, role, agent and model, with how many calls each sum holds, and changes in the same transaction as the calls. `GET /v1/usage` reads it, so a report costs the same however many calls there are. A report for one thread reads that thread's calls instead.

`usage_cursors` holds how far each source was read: per pylon, the byte offset past the last whole line of each transcript with `before`, the SHA-256 of the up to 4 KiB before it, and for the harness, the last entry read of each conversation. A file shorter than its offset, or whose bytes before it no longer match `before`, was replaced and is read again from the start. `usage_since` holds when the migration ran, which is when counting started. Deleting or archiving a thread keeps its records.

Counting reads a pylon only while its node's last observation reports it running, so a read never wakes a pylon. Only the usage backfill, below, wakes one to read it. `src/control/agent-usage.py` runs in the guest over one raw pipe, prints at most about 1 MiB of calls a read, and a pylon with more is read again, at most 16 times in a row. A read follows each `session.turn-ended` and `session.ended` event, a harness read follows each `thread.turn-ended`, a deleted thread's too, and every thread but a deleted one is read when the control plane starts and every 10 minutes. The harness keeps a deleted thread's conversation, so its reads cover the Nexus agent's calls of every thread since the first. A pylon's transcripts go with the pylon, so a thread deleted before this was deployed, or a call made after the last read of a pylon that was then deleted, is not counted. An archived thread's pylon is paused, so its calls from before counting started, or after its last read, are counted once the backfill reads it.

pi-durable records two kinds of spend only in its running total, the `pi.usage` document, and not per call: the summaries a compaction writes, and model calls a tool makes. Neither is counted.

`GET /v1/usage` answers a `UsageReport`: the start of the period's first UTC day (`since`), `countingSince`, the `total`, rows `by` model, project, kind, role and UTC day, and the `backfill`.

### Usage backfill

The backfill reads every Claude Code transcript and pi session on archived threads' pylons from the start, one pylon at a time. `usage_backfill` holds its run, one row at most, and `usage_backfill_threads` a row for each thread a run listed. `UsageBackfill`, `BackfillThread` and `BackfillPlanRow` in `src/contract/usage.ts` are the shapes, and `src/control/usage-backfill.ts` is the job.

| `usage_backfill` | Meaning |
|---|---|
| `state` | `running`, `stopped` or `done` |
| `started_at`, `finished_at` | When the run started, and when it stopped or finished. `finished_at` is null while it runs |
| `thread`, `phase`, `since` | The pylon the run holds, all null when it holds none. `phase` is `reading`, woken to be read, or `pausing`, read or given up on and waiting for its pause, since `since` |
| `waiting` | Why the run waits before it wakes the next pylon, or null |

| `usage_backfill_threads` | Meaning |
|---|---|
| `thread` | The thread |
| `state` | `pending`, `done` or `skipped` |
| `reason` | Why a skipped thread was not read. Null otherwise |
| `calls`, `tokens` | What reading it recovered: the calls no read had counted, and the tokens they added. Each read adds to them in the transaction that records its calls, so a read cut short, by a failure, a stop or a restart, keeps what it recorded, and a later read adds the rest |
| `at` | When it was done or skipped. Null while pending |

A start, `POST /v1/usage/backfill` from a deployer, lists every archived thread with a pylon that has no `done` row, gives each a `pending` row, makes a `skipped` one `pending` again, and sets the run `running`. A start while one runs changes nothing, and a `done` thread is never read again. A stop, `DELETE /v1/usage/backfill`, sets a running run `stopped` and lets go of its pylon, whose desired phase is `paused` again. A thread whose read the stop cut short stays `pending`.

Every 2 seconds, and at once after a start or a stop, a step reads the run and does what is left of it, so a control plane that restarts or deploys mid-run goes on with the pylon it held:

1. A run that is not `running` takes no thread, though the step still settles archives, as [Settling an archive](#settling-an-archive) describes.
2. With no pylon held, it takes the oldest thread still `pending`. A thread no longer archived, deleted, whose disk was deleted once its usage was read and backed up, with no pylon record, whose pylon failed, whose node holds no disk for its pylon, or whose stopped pylon's image no online node holds is skipped with that reason, and the step takes the next. The run then waits, with `waiting` set, while the pylon's node is offline, the node runs a job or a registry pylon there has one submitted, its pylon is neither stopped nor running, or the node's memory left with the pylon up would be less than the largest project's `resources.memoryGiB`, so a start always fits. Placement's own arithmetic counts the room. Otherwise it clears the pylon's attempts, since a failure from before the thread was archived would hold the wake back, and holds it `reading`, which makes its desired phase `reading`. With none left `pending`, the run is `done`.
3. A pylon held `reading` whose wake failed is skipped by the loop, which hands the failure to the hold (`failUsageRead`) in the tick that sees it. The step itself skips one whose thread was unarchived or deleted, or that has not run 10 minutes after the hold. Once its node reports it running, the step reads it from the start of every file, as many reads as it takes, through `recordUsage` and the cursors as counting does, and counting starts no read of that pylon until it is done. The thread is then `done`, or `skipped` with the read's error, keeping what its reads recovered, and the pylon is held `pausing`.
4. A pylon held `pausing` is let go once its node reports it stopped or absent, its thread is no longer archived, or 10 minutes have passed. Only then is the next pylon woken, so one is up at a time across every node.

`GET /v1/usage/backfill` answers `{ backfill: UsageBackfill, plan: BackfillPlanRow[] }`, the run and the threads a start would read, with the node of each and why a run skipped it before.

### Settling an archive

The same steps settle each archive, with or without a run, so its disk can go without losing a usage number. A read of a pylon that has not paused since its archive proves nothing: the pylon's sessions run until the pause, and the registry drops an archived thread's session events, so a turn could come after the read unseen. A settle therefore reads only a pylon it woke for reading after the pause, which brings no session back. That wake still runs the project's `.nexus/resume` and its services, which can start an agent, so before its read the settle seals the transcripts (`src/control/agent-seal.py`, as root): it binds `~/.claude/projects` and `~/.pi/agent/sessions` read-only over themselves, then stops every process of `user` until none runs and kills them. A process started after the mounts cannot write a transcript, and one from before them, which may hold one open, is gone, so the read after the seal is the last. The mounts are not on the disk, so the pause drops them. Just before the seal, the settle checks that the thread is still archived, after any read of the pylon already under way, and records the boot it seals (`pylons.sealed_boot`, the node's `bootedAt`). The planner pauses a boot so recorded whenever its thread wants it running, before any spawn brings work back, so neither an unarchive nor a restart that lost the settle's hold runs work on a sealed boot, and the spawn after boots the disk again. Until the node reports another boot, every path that brings work counts the sealed boot as not running (`listsRunning` and `runningProbe` in `src/control/locator.ts`): a message's delivery, the harness's tools, a Claude launch, a check, a command or session the API runs, and an attach, which waits as for a paused pylon. Only the reads of its usage reach it. A seal that fails, as in a Docker pylon, which may not mount, fails the settle, so its disk is kept. Its hold on the pylon (`registry.usage.settleHold`) is kept in memory, as `reading` or `pausing` since a time, since a restart that loses it only lets the pylon pause, and the settle is tried again.

1. A hold goes first: a settle's, then the run's. One pylon is up at a time across both, so neither picks a pylon while the other holds one, nor while an archived pylon nothing holds is up for reading (booting, stopping, or running with no `liveHash`), as one a restart's lost hold woke. Such a pylon holds them back for at most `pauseMs` from when it was first seen up, and is logged past that.
2. With nothing held, the step takes the oldest archive not settled (`registry.threads.keptArchives`), passing over one whose settle failed less than an hour ago. An archive whose online node does not list its pylon, with no job submitted, has no disk to lose and is settled as it is. A failed pylon, or a stopped one whose image no online node holds, cannot be read: the step records why (`thread_archives.usage_unread`, `Thread.usageUnread`), and its disk goes at the end of its hold with no settle and no backup, as the person decided on 2026-11-02. The record stays once the disk is gone, and is cleared if the pylon can be read again first. A pylon that still runs has not paused since its archive, so it waits, as does one the run would wait for in step 2 above. Each archive that waits records why (`Thread.settleWaiting`, held in memory), such as its offline node or the room its node lacks, which `diskKept` adds to the reason its disk is kept. Otherwise the step clears the pylon's attempts, holds it `reading`, which makes its desired phase `reading`, and wakes its node. Only once no archive was held this way does the run take its next thread.
3. A held pylon is read and let go as the run's is, in steps 3 and 4 above. A read to the end records the archive settled, and anything else records a failed settle with its reason. A read of the run's never settles an archive.

## Cleanup deletes

`cleanup_deletes` stores a row per item [the cleanup](design.md#cleanup) deleted: the `node`, `at`, when the control plane recorded the delete, `kind`, `template`, `image` or `release`, `item`, the image or template ID or the release's name, and `bytes`, the space the probe or the deployer said the delete freed. A skipped delete and an item already gone are logged, not stored. The Cluster page sums each node's rows of the last 24 hours, read through an index on `at`. Nothing prunes the table, which gains a row per delete. The migration that made it copied each delete an answered cleanup question had recorded, at the time of the answer.

## Releases and deployment drain

The `settings` key `release` stores one desired release: the full commit, `requestedBy` stable tailnet node ID and `requestedAt` epoch milliseconds. A later request replaces it. The node validates main ancestry before building. No request history or pylon image is stored in this record.

`release_reports` stores a JSON `ReleaseReport` keyed by `(node, role)`. It records the currently linked `commit`, attempted `target`, state, nullable failure reason and control receipt time `observedAt`. Roles are control and probe. The API synthesizes pending rows for missing reports and marks reports older than 90 seconds stale. A role that rolled back still reports the previous running commit and failed target, so desired and observed cannot be confused. `src/protocol/deploy.ts` is the deployer's wire contract: the report, the release view, and the drain request and reply.

The settings key `deploy-drain` holds `{commit, expiresAt, locked?}` or null. The control node alone acquires/renews/releases it with root-authenticated requests. It survives control process restart. Preparation leases expire without a live worker; the final idle fence sets `locked: true` before a link switch, holding admission through recovery until explicit release. One turn gate fences the API's turn-starting routes, the harness methods the control plane wraps and the queue's starts; idle additionally requires no entering submissions, committed live runs or queued inputs. The drain reply names busy harness thread IDs and whether submissions are entering. Workers keep waiting across bounded polls with the lease intact; the old drain timeout is not a release failure.

On each node, root owns `/opt/nexus/<role>-deploy.json`: `{commit, previous, target, state, reason, requestedAt}`, where requestedAt is the desired release's request it installed, which the worker records once, as the report's request, in a journal from before the field, previous/target are symlink targets and state is installing, healthy, rolled-back or failed. Installing is recorded before activation. A restart recovers it before contacting control. `<role>-deploy.unit` saves the previous unit and `<role>-deploy-report.json` retains terminal failures for later reporting, with the request it reported for as `requestedAt`, and while a failure before the link switch waits to be tried again, the tries that failed as `failed` and the node's time of the next try as `retryAt`. None of these reach the control plane. A failed or rolled-back attempt at the desired request, the same commit and `requestedAt`, in the report or the journal, stops automatic retries of it, and a new request for the commit tries it again. The journal and the report are each written as indented JSON with mode 0600, to a temporary file that is then renamed over it. The worker rewrites the report only when one of its fields other than `observedAt` changes, and sends it to control on every poll. Those files are separate from service-user-writable state and are not registry records.

## Project edits and boot identity

`Project.secondReview` is optional `{ always: true }` or `{ always: false, lines: number | null, reserved: boolean }`, absent when off: which pull requests a review gives an independent second reviewer on Claude Opus 5.5. `Project.autoReview` is optional `{ mode: "review" | "land" | "yolo", enabledBy: string }`, absent when off, and a record saved before modes with `land: boolean` reads as `land` or `review`. `enabledBy` is the caller who turned it on, which only a project edit sets, and a landing it asks for merges and deploys for that caller, as a `yolo` waiver waives for them ([Yolo landing](merge-policy.md#yolo-landing)).

`Project.pipeline` is optional `{ autoStart: boolean }`, absent or null when off. Turning it off stores null, so the migration that turned it on for project `nexus` skips it when a registry rewound past that migration applies it again.

`Project.standingRules` is optional `{ text: string | null, revision: number }`, absent until a person first sets them. `text` is null once cleared, and `revision` counts each change, a clear among them, and never goes back. A thread's row keeps the rules it started with in its `standing_rules` column, JSON of `{ revision, text, carriedBy }`, or NULL when it gets none. `carriedBy` is the request ID of the first message the harness took with them, `prompt` for a Claude worker, or null until one is taken, so a resend of that message after the rules change carries the same text. `Thread.standingRulesRevision` is that revision once a message carried them, and the text stays out of thread rows, which lists read in bulk.

`Project.gitIdentity` is optional `{ name: string, email: string }` (null also means inherit). The optional control.json `gitIdentity` has the same shape without null. Project values override the control default. Only name and email are carried: no credentials. Before a fresh or checkpoint boot, reconciliation resolves the identity into `BootInputs.gitIdentity`. The boot hook applies it globally for `user` after common dotfiles. The saved value renders PYLON.md while the pylon runs. With neither configured, no git config is changed; an earlier identity on disk remains.

`PATCH /v1/projects/<id>` replaces supplied editable settings without changing the ID or repo URL. No schema migration is required: projects and boot inputs are JSON records and older records lack the optional field. Network settings, resources and repository initialization remain frozen in the existing thread's boot record. A checkpoint wake uses that saved network, even following archive/unarchive. New grants require a new thread. The derived `ThreadDetail.pylon.grantsOutdated` compares the saved network policy and secret grants with the project's current effective policy (including the pylon's dotfiles host); it does not compare node secret values. No edit changes a running VM's network or secrets.

## Nexus events and Claude workers

`NexusEvent` is defined in `src/control/events.ts`. It has `id` (a decimal string), `time`
(control-plane receipt time in Unix milliseconds), nullable `thread` and `project`,
`kind`, and a small JSON `payload`. IDs increase globally, not per thread. The
registry's `events` table retains the most recent 10,000 records across restarts.
A cursor means **strictly after this ID**. Reconnecting within retention replays
all matching events; an expired nonzero cursor is refused rather than silently
skipping a gap. No cursor, or `0`, reads the retained history, not all-time history.
Thread, project and kind filters run against indexed SQL columns before payload
JSON is decoded. Each stream batch carries a scanned watermark: an id-only SSE
keep-alive advances it past skipped events only after every matching record in
the batch has been sent. Quiet filtered followers therefore advance through
retention rollover without inventing a gap. Backed-up followers cannot advance
past matching records they have not consumed.

| Kind | Meaning and payload |
|---|---|
| `session.turn-started` | Claude submitted a prompt; optional `session` and `message` |
| `session.heartbeat` | A throttled PostToolUse hook, or a Stop hook while background tasks run, confirms activity; optional `session` and `message` |
| `session.turn-ended` | Claude's Stop hook ran with no background task running, or after one with only background shells running once they exit or 2 hours pass; optional `session` and `message` |
| `session.waiting` | Claude showed a permission or input prompt, its AskUserQuestion hook began waiting for an answer, or a background command still ran after 2 hours; optional `session` and `message` |
| `session.ended` | Claude's SessionEnd hook ran; optional `session` and `message` |
| `thread.turn-ended` | The control-plane harness completed a turn |
| `thread.failed` | Pylon or worker launch failed; `message`, and `cause`, which is `pylon` or `worker`. An older event has no `cause`, unless it is the failure its pylon still held when the registry opened |
| `thread.parked` | The harness has parked tasks |
| `attention.changed` | The new nullable `attention` |
| `pull-request.feedback` | New batched GitHub feedback; `requestId` |
| `pull-request.linked` | The PR watch linked a pull request to the thread, written once per pull request when the watch first saves it read from GitHub; `repo`, `number`, `url`, `title` and `state` |
| `pull-request.error` | The thread's PR watch failed a read or a delivery, written when its `error` goes from none to set and not again while it stays set; `error`, the retry notice |
| `pull-request.error-cleared` | The thread's PR watch read GitHub again after a failure, written when its `error` goes back to none |
| `release.changed` | Desired release (`desired`) or changed component report |
| `health.changed` | A change of a `nexus doctor` check's status that two passes in a row confirmed, with no thread; the `HealthChange`, as [the CLI's doctor](cli.md#doctor) describes |
| `review.changed` | A review started or changed phase or round; `review`, `reviewer`, `phase` and `round` |
| `review.approval-carried` | The reviewer's approval carried to a head with the same change, such as a clean rebase; `review`, `repo`, `pr`, `from` and `to`, the two heads |
| `review.waiver-carried` | The person's waiver carried to a head with the same change, which it lets land; `review`, `repo`, `pr`, `from`, `to` and `by` |
| `usage-limit.continued` | The control plane typed its continue into a Claude worker whose usage limit reset; `session`, `stoppedAt`, `resetsAt` and `requestId` |
| `thread.resumed` | The control plane typed its resume into a Claude worker whose turn died; `turn` (the death's `turnDied.at`), `count` in a row, `reason` and `requestId` |

Only the five `session.*` kinds may come from a pylon. The strict boundary schema
rejects extra fields, including a thread or project supplied by the guest. Session
IDs are at most 200 characters and messages at most 2,048. The bridge supplies the
pylon identity; control maps it to its registered thread and verifies its node.
There is no arbitrary API forwarding. Never include credentials or full tool
output in a message.

A report crosses two hops, and each has its own buffer. From hook to probe, the
hook writes the event to `~/.nexus/outbox` in the pylon, one JSON file per event
named by its stamp, its process and a count of the events that process wrote, and starts a sender. The file name without `.json` is the
event's `id`, which the event carries to control. Every boot of the pylon, a wake
included, also starts a sender, because a pause stops one. The sender holds a lock
that dies with it, so one runs at a time. It lists the outbox before each delivery
and posts the oldest event until the probe answers, but first waits until the
event is two seconds old. A hook gets two seconds, so by then every hook stamped
earlier has written its event, and a turn end never goes out after a later
waiting event that control would then prefer. It deletes the event on a 200 or a
4xx, which no retry would change, and retries anything else after 0.5 seconds,
doubling to at most 10. It exits when the outbox is empty. The outbox holds at
most 1,000 events. A full one drops its oldest, so the newest state, such as the
latest turn end, is what survives. An event older than a day is dropped unsent,
and so is a temporary file a killed hook left for more than a minute. The hook writes only in a pylon a thread
owns, one with the overlay's `~/.nexus/pylon.json`, and the image build starts no agent, so no image or template
disk carries events that every pylon booted from it would send. Neither
wait holds up Claude, whose hook only writes the file.

From probe to control, the production probe journals the newest 20 session
reports of each pylon, and the newest 100 of the node, the most a snapshot
carries, in `events.sqlite` under its state root. A session's newest heartbeat
replaces its older ones, so a turn that runs through a long gap in the link does
not push its session's other reports out. A pylon that reports in a loop
then evicts only its own older reports; another pylon's go only once the node's
100 newest are all newer. It answers the hook only after
the journal commits. Every snapshot carries that journal, so it replays the
reports a link or probe restart cut off; `event_receipts` deduplicates its
sequence per node, and control reads the receipt once per snapshot and skips the
reports at or below it without parsing them again. This is a bounded
buffer for a control plane that is not following the probe, not an unbounded
delivery guarantee: more than 20 reports from one pylon, or 100 on the node,
while control is away loses the oldest. A sender whose answer was lost posts the event again, and the probe
journals it under a new sequence. Control keeps the IDs of the reports it applied
at its session's latest stamp, and ignores a report that repeats one. A resend
at an older stamp already fails the stamp check. A report without an ID, such as
one from today's image or `nexus event`, is never taken for a resend, so two
different reports at the same stamp both apply. The registry cursor guarantee
begins once control has accepted an event.

`session_activity` holds at most 16 rows per thread, evicting the least recently
updated row (insertion order breaks ties). Turn end, an interrupt read from the Claude worker's transcript
(`turn_ended_at` below) and SessionEnd remove the row;
reply identity stays in `lastReplyAt`. Working rows expire after 30 minutes
without a session report, using control receipt time, never a guest timestamp.
Waiting rows do not expire or refresh activity: an unanswered question stays
waiting until a later session event, archive or deletion. They still count toward
the 16-row cap.
Pruning runs on registry open, at the start of each reconcile pass and before each
session report, and publishes attention changes. Event retention, which keeps the
newest 10,000 events, is a separate maintenance pass every 15 seconds. Pre-migration working rows have no receipt time and
expire on upgrade rather than receiving an invented fresh lease.

A start gives a session a 30-minute working lease. A `session.heartbeat` renews
an existing working lease, or resumes an existing waiting session with a fresh
lease when stamped later than its waiting event. A `session.waiting` report for a session whose turn runs keeps that turn's
lease, 30 minutes from the report, as a dialog Claude Code answers itself leaves the
turn working with no report; one for a session with no running turn, as after a
turn's end, gives none. It cannot create a session or
revive an ended turn. It revives an expired turn's row only while the session's
`session_order` still has that turn open, its latest report a turn start or a
heartbeat, as after a gap in the node's link longer than the lease. The revived row
starts at the heartbeat's receipt.
PostToolUse hooks share a per-session five-minute throttle; no network call runs
in the hook process. Each real tool completion can renew the lease, so a turn can
run for hours without human activity. A killed, silent or fake one-shot turn start
expires. A single operation that produces no hook reports for 30 minutes has no
proof of continuing activity and also expires; no timer guesses that it is busy.
Core's status of a Claude terminal cannot renew the lease. Other harness sessions retain
their existing observation-based activity rules.

A Stop hook whose `background_tasks` lists a `subagent` or `shell` with status
`running` reports `session.heartbeat` through the same throttle, so the turn is
not ended and records no reply. A subagent's tool hooks report under the main
session's ID and renew the same lease. The turn Claude starts when the last task
finishes ends it. There is no subagent record: a subagent that never finishes
lets the lease expire like any other silent turn. When only shells run, a detached
hold, owned by the session's newest Stop, sends `session.heartbeat` every five minutes while a process
group the commands lead, or a process writing to a shell's output file, lives. It
sends `session.turn-ended` 30 seconds after they stop. After 2 hours it sends
`session.turn-ended` and then `session.waiting`, both with the
message "A background command was still running after 2 hours". The hold writes its reports to the outbox as a hook does, and events one process writes at the same stamp go out in the order it wrote them. Each carries the Stop's time, so they
renew the lease by receipt time, and any later report for the session, such as the
turn a command's finish starts, makes the rest stale. A waiting session's latest
message is kept with it as `Thread.sessionWaitingMessage`, and the dashboard shows
it as the thread's state.

`Thread.sessionTurnRunning` and `sessionWaiting` are optional current facts;
`sessionActiveUntil`, present while a turn runs or a dialog that opened during one
keeps its lease, lets the pure planner enforce expiry even on an older read.
`Thread.working` is true while the harness turn or a live session turn runs, so a
Claude worker's turn counts as a harness turn does wherever a thread reads as working.
`Thread.workingSince` is the earliest known start, in Unix milliseconds, of the
running harness turn and the live working sessions, and is absent when none runs
or none has a known start. The harness turn's start, `agent_turn_started_at`, is
when its tracker saw the turn begin, or the retry that resumed a parked run. A working row's `started_at` is the receipt
time of its `session.turn-started`, or of the heartbeat that resumed it from
waiting; later heartbeats keep it. Turns running before the migration have no
start, and none is invented.
After expiry, an ended turn or a wait that follows one, normal agent and human idle rules apply; a dialog
that opened during a turn keeps the turn's lease first, until a stop of its pylon or a usage limit ends that turn.
Expiry itself records no new activity. Session turn ends use the existing strictly
increasing `lastReplyAt` identity. Attention keeps its precedence: failed pylon or
worker launch, decision, died, parked, limited, boot-held, unread reply, working, waiting, then null. Seen still changes
only `seenAt`. These rules also apply to Claude sessions opened by hand when they
use the image's hooks. A Claude started inside another Claude session, or under a
HOME other than the pylon user's, reports nothing.

The hook captures `at`, the pylon's Unix-millisecond time, before throttling or
writing the event to the outbox, which delivers it unchanged. `nexus event --at MS` also preserves a timestamp;
manual event commands default to their own current time. The probe validates it
but never uses it for identity. Control ignores reports older than the last
applied report for that session. For equal timestamps, waiting or terminal state
wins over start/heartbeat. Old images without `at` fall back to probe receipt time.
Source time orders reports only; it cannot extend a receipt-time working lease.

Ordering survives activity-row deletion and control restart: `session_order`
keeps at most 32 per-session cursors per thread, including terminal cursors.
Evicting an old cursor advances a per-thread `session_order_floor`; reports for
sessions whose cursor is gone must be newer than that floor. This conservatively
rejects very delayed reports rather than allowing an old start to resurrect a
turn, without unbounded tombstones. Thread deletion removes both cursor tables;
archived/deleted threads ignore session reports.

`workers` holds a thread's first prompt, trimmed and with the owner's
configured first-prompt prefix added if set (unless the thread is a reviewer or
the prompt already starts with it), which Claude receives exactly, newlines and quotes included, and its launch state: `seeding` for a handoff that waits for its seed, `pending`,
`starting`, `started`, `stalled`, or `failed`, plus an optional failure message. Its `harness` is the ID of the harness the
worker runs, as `src/protocol/harnesses.ts` names it, and every worker from before the column runs `claude-code`. How the
probe reaches the worker comes from that harness's definition and is not stored. It is created atomically with the thread. A
Claude-worker thread has no control-plane harness conversation. Its pending
launch runs after its pylon is observed running. `starting` is written before the
non-idempotent open command: after an interrupted launch, Nexus reports failure
rather than risking a second submission. Inspect with `attach` before opening
another session. `started` means the initial prompt reached a launch-specific UserPromptSubmit
hook, or a live Claude process is observed working, not task success. Without
either proof within 30 seconds after Claude starts, the launch is `stalled`; the terminal remains open. `ThreadDetail.worker` exposes
`harness`, `state`, nullable `model` and optional `message`, including the terminal's screen (its last 8,192
characters). The same diagnostic appears in `thread.failed`; stalled and failed
workers both have `failed` attention. The worker's launch session ID is persisted
before the open command. A turn-started report from that session changes a
starting, stalled or failed worker to started and clears its current message, restoring normal
working/reply/seen attention. Another session cannot clear it. The diagnostic
remains in event history; no automatic submission is retried.

`workers.handoff` is null for every worker but one a handoff started, which
[`nexus handoff`](cli.md#handing-work-off) does. It holds the start's `Handoff` as JSON, with
`session`, the Claude Code session ID the control plane picked for it at the start, and
`seeded`, null until the seed is applied. Such a worker begins in the state `seeding`,
before `pending`: its pylon boots and nothing launches in it, and the thread takes no
message. The seed route's script writes the conversation's transcript in the pylon under
`session`, and in one transaction the registry then stores where the first file the seed
wrote ends as `seeded`, replaces the thread's stored worker entries with one notice that says where the
conversation continues from, sets `worker_transcripts` to that session, at that offset for
Claude Code's transcript and at the start for an ACP worker's log, and moves the worker to
`pending`. Its launch resumes `session` and tells the probe the history
is imported, so a pylon without the transcript fails the launch instead of starting a new
conversation. Both readers of the transcript start at `seeded`: the conversation's, from
`worker_transcripts`, and the usage counter's, which reads the file from there whenever
`usage_cursors` holds no later position for it, a whole read included. So the turns and
model calls another machine made are neither this thread's entries nor its usage. A
transcript replaced in the pylon, which no longer hashes to `seeded`, is read from its
start, as any transcript is. A Pi worker's usage counter reads Pi's session file the seed
wrote from `seeded` the same way.

`workers.turn_session` and `turn_at` hold the newest `session.turn-started`
the thread recorded, from any of its sessions, with the stamp the pylon's hook sent
as `at`. A report older than the stored stamp leaves them. Together they name the
latest turn's checkout snapshot, `claude:<session>:<at>`, which reads of the
thread's latest turn expect. Both are null until a turn starts. `died_at` holds the
pylon's stamp of a `session.ended` of the `turn_session` whose previous report in
`session_order` was a turn start or a heartbeat, so its turn had not ended. While it is
no older than `turn_at`, the turn died, which `Thread.turnDied` says, as it does for a
turn whose newest entry that is not bookkeeping is an error notice without
`usageLimit` and no older than the turn's start. A turn or `Interrupted` entry no older
than the turn's start says the turn ended, so the session ending after it is no death.
`turn_ended_at` holds the pylon's stamp of the latest `session.turn-ended` of the
`turn_session`, and `turn_beat_at` that of its latest heartbeat, or the turn's start
without one. Claude Code runs no Stop hook for an interrupted turn, so a read of the
`turn_session`'s transcript that finds an `Interrupted` entry no older than `turn_at`, while
the turn has not ended or died, ends it as that hook's report would. It writes the
entry's stamp to `turn_ended_at`, removes the session's `session_activity` rows, makes
the session's `session_order` a turn end no older than the entry, so a late heartbeat
of the turn revives nothing, and records a reply. A turn its pylon stopped under died too: when `turn_ended_at` is older than
`turn_at` and nothing above ended it, and the pylon's node observes it stopped, or
running on a boot more than a minute after `turn_at`, `Thread.turnDied` has the later
of `turn_at` and `turn_beat_at` as its time and the reason `its pylon stopped during the turn, which ended its Claude
session`. An observation of the pylon stopped also writes that time to `died_at` and drops the thread's turn rows from
`session_activity`, so a boot within that minute keeps the death and the turn from before it does not run. The migration that added the two columns sets `turn_beat_at` from the
session's latest report and leaves `turn_ended_at` null only for a turn whose session's
latest report is a turn start or a heartbeat. A Claude launch the probe answers records
its turn start in `turn_session` and `turn_at` when the worker has no turn yet, a minute
before the launch was sent, so the turn's own hooks replace it and a pause before they
reach Nexus still cuts a turn Nexus knows of. `resume`
holds the JSON record of Nexus resuming the worker (`src/control/resume.ts`): `{ "state":
"waiting", "turn", "count", "from", "due" }` for a resume that goes at `due`, `sending`
with `since` for one saved before it was first sent,
`resumed` with `at` for one that went, `answered` with `at` for a death the person wrote
to the thread after, which gets no resume, and `{ "state": "person", "turn", "count",
"why" }` for a death Nexus does not resume, which makes the attention `died`, or leaves
it `decision` beside a review that waits on the person, while
`turnDied.at` is still `turn`. A `person` record has `review: true` when the death is the
person's only because the builder's review waits on them, and is judged again once the
review moves on. A record that an older release stored as `{ "state":
"left-alone" }` reads as no record. `turn` is the `turnDied.at` of the death it answers
and `count` the resumes in a row. A `waiting`, `sending`, `resumed` or `answered` record
carries `from`, when Nexus began to wait on that death, and holds a pylon that was up
then, as `Thread.awaitedUntil`, until 10 minutes past `due`, `since` or `at`. `since` and
`at` start again while the thread's node is offline, and `from` stays. A record an older
release saved has no `from`, and is held from its `turn`. [Resuming a turn that died](design.md#resuming-a-turn-that-died) has the rule.

Claude worker `model` is the requested model ID, persisted atomically with new
threads (default `claude-opus-5-5`). A nullable-column migration leaves old workers
unknown rather than claiming they ran Opus. Pending legacy launches use the new
default. Session checkpoint records optionally carry an explicit argv `model`
for relaunch; old records remain readable. The model is a request, not observed
provider routing. A local launch receipt or a running Claude with working status
can confirm startup despite a readiness failure. No failed event is emitted
for an RPC error when the launch session already reported submission. Otherwise
the current stored failure message and `thread.failed.payload.message` agree.

## Claude worker conversations

A Claude worker thread's conversation is its session's transcript, which Claude Code
writes in the pylon as JSON lines at `~/.claude/projects/<cwd>/<session>.jsonl`. Each
character of the cwd that is not a letter or a digit becomes `-` in the folder's name,
and `claude --resume` appends to the same file. `src/control/claude-transcript.ts` parses each
record at the boundary into a `WorkerEntry`, and the model only grows, so a later
record never changes an earlier entry:

| Kind | Fields | From |
|---|---|---|
| `prompt` | `text`, `from`: `person`, `command` or `other`, optional `images` | A prompt the person typed, a prompt Claude took from its queue mid-turn (`queued_command`), a slash command, or a prompt from a plugin |
| `reply` | `text` | An assistant text block |
| `tool` | `id`, `name`, `input` | An assistant `tool_use` block, or a `!` shell command (`shell`) |
| `result` | `toolUseId`, `output`, `isError`, optional `images` | A `tool_result`, or a `!` command's output. A background launch's metadata reads "Started in the background" |
| `task` | `toolUseId`, `status`, `summary`, `result` | A `<task-notification>`: a background subagent or shell finished. `result` is a subagent's answer |
| `queue` | `op`, `text` | A `queue-operation`: a message typed during a turn joined or left Claude's queue |
| `notice` | `tone`, `text`, optional `usageLimit` | An interruption, a compaction, a model error, a local command's output, or Claude Code's own `system/informational` message. `usageLimit` (`resetsAt`, Unix ms or null) marks the error an assistant record with `apiError: "usage_limit_reached"` gives, with `apiErrorParams.rate_limit_info.resetsAt` |
| `turn` | `durationMs` | `system/turn_duration` |
| `pull-request` | `number`, `url`, `repository` | A `pr-link`: Claude opened a pull request. Claude Code writes it again each time it saves the session's metadata, so clients show the first entry for each `url`. The guest writes the record, so the control plane keeps it only when its URL is `https://github.com/<the project's repository>/pull/<its number>`, ignoring case. `repository` is the project's GitHub repository and `url` that URL. An entry stored before the check, of another repository, reads as a `record` entry of type `pr-link` in its place |
| `record` | `type`, `summary` | Any record shape the parser does not know, a malformed line, or a record over 4 MiB, which is skipped |

Every entry has `at`, the record's time in Unix milliseconds. Records Claude Code keeps
for itself, such as API request copies, context attachments, file-history
snapshots and the session metadata it writes again on each save (its title, tag, mode,
agent, worktree and the like), give no entry. They are named in tables in the parser, so a new record type
shows as a `record` rather than disappearing. Claude Code records a message it took as a paste wrapped in
`<pasted_content id="…">` tags, and a prompt or `queue` text that is one such block, between newlines, reads as the text
inside it, so a long message Nexus typed still matches its `worker_senders` hash. Tags anywhere else in a prompt are
its own text. Prompts are cut at 32 KiB, replies at
64 KiB, tool inputs at 4 KiB per string and outputs at 8 KiB. A prompt's or result's `images` (`offset`, `bytes`, `sha256`, `index`) name each image block by the transcript line that holds it and its place among that line's image blocks: each top-level `image` item, then each `image` part of a `tool_result`'s list content, in order, up to 32 a line. The image route reads that line again and checks its hash, so it never serves another line's bytes. A Read of an image holds its base64 twice, so its record is about 2.7 times the image, which is why a read takes up to 4 MiB.

The registry keeps what was read. `worker_transcripts` holds per thread the session it
read, the cursor (`byte_offset` past the last complete line, `skipping` while a
record over 4 MiB is passed over, and `before_hash`, the SHA-256 of the up to 4 KiB
just before the offset), how many entries were `dropped`, and `read_at`, when the
last read that reached the transcript's end started.
`worker_entries` holds the newest 3,000 entries in order. A read appends only its new
entries and is applied only where the stored cursor stands, so a read applied twice
changes nothing. A new session ID, a file smaller than the cursor, or bytes before the
cursor that no longer match `before_hash` replace the stored entries. Archiving keeps them, and deleting the thread removes them.
`WorkerConversation.working` is `Thread.sessionTurnRunning`.

A Claude worker's session stopped on its usage limit while the newest of the newest 16
stored entries that is not bookkeeping is a `notice` with `usageLimit`. Turn
durations, queue operations, pull requests, `record` entries and info notices are
bookkeeping. `Thread.usageLimit` and `WorkerConversation.usageLimit` are that stop
(`stoppedAt`, the record's time, and `resetsAt`), derived on each read of the thread
rather than stored, and only while no session turn runs and no turn started after the
stop. The latest turn start is `workers.turn_at`, the hook's time by the pylon's
clock, as the record's time is, so a turn's end that arrives before the read of its
prompt does not bring the stop back. Nothing else marks the stop,
so it holds whichever of the turn's end and the transcript's read comes first, and the
next prompt, turn start or Claude Code's own `auto-continuation` prompt ends it. Claude
Code reports the turn's end through its StopFailure hook, not Stop. With an image that
has no StopFailure hook, a read that ends on the stop ends the worker session's working
lease, as `session.turn-ended` would, when the session's last turn start or heartbeat is
no later than the stop, both by the pylon's clock. Such an end records no reply.

The control plane reads a transcript only while the node's last observation reports
the pylon running. The read is one raw pipe through the probe, taking at most 4 MiB
and 20 seconds, and a refresh takes at most 16 reads. It never wakes the pylon and is
not activity. A failed read keeps what is stored. Each retained `session.*` event for a
Claude worker thread triggers a read. While a turn runs and a dashboard watches the
thread, it is read every 2 seconds. The review loop reads a Claude builder or reviewer it
waits on at each pass, for up to 5 seconds, before it looks for the answer.

`worker_messages` records each send to a Claude worker by request ID: `sending` before
the probe is asked, then `sent` with a `ClaudeSent` (`session`, `outcome` of `sent` or
`queued`, `resumed`). A repeat of a `sent` ID answers the stored result. A send that
typed nothing, because the pylon was not running, Claude waited at a dialog or was not
ready yet, or its terminal stopped running the session (`moved`), removes its row, so the same ID can be sent again. A row left `sending`
means the probe's answer never came, so a repeat asks the probe with
`send-worker-outcome` and stores what it answers, as for the first answer. If the probe
says the send failed partway, or no longer knows it, the row stays `sending` and the
repeat is refused with a 422. A thread keeps every request ID until the thread is
deleted. The control plane's continue after a usage limit uses `usage-limit:<session>:<stoppedAt>`, so each stop gets at most one, and its resume of a turn that died `resume:<thread>:<turnDied.at>`, so each death gets at most one.

`worker_senders` records, per thread and request ID of `worker_messages`, who typed the message (`sender`: `person`
for a send through the API, or the Nexus sender `pr-watch`, `review`, `usage-limit`, `nudge` or `resume`) and a SHA-256 of its
text as typed (`text_sha256`). It is written with the `sending` row and removed with it. Nexus types its messages
into the session as the person would, so the transcript records them as the person's prompts. A prompt is Nexus's
only when the thread has a row of a Nexus sender with that text's hash, which the nudger and the dashboard read
through `promptSenders` in `src/control/inbox.ts`. A `worker_messages` row with no `worker_senders` row was recorded
before the table, and its sender is unknown. Only on a thread with one does a prompt that matches no row read as
Nexus's by its sender's prefix, such as `[Nexus review`.

