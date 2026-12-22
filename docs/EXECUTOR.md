# Plan executor

> **Status: OpenCode v2, roles mode only.** The `router_plan` tool and the `/plan` command are registered only when
> roles mode is selected at start, like `router_run`; running a plan and its executor instructions require the
> [assembly preconditions](#assembly-and-lifecycle).
> OpenCode v1 is unchanged: no executor tool, command or instructions are registered there, and the
> `routing.executor.*` keys are ignored with one notice per process (see
> [OpenCode v1 fallback](ROLES.md#opencode-v1-fallback) for how v2-only features behave there).
>
> **Windows, Linux and macOS only in this release.** Execution slots default to `<drive>:\.omr-slots\<planId>` on
> Windows and to `<real home>/.omr-slots/<planId>` on Linux and macOS (`routing.executor.slotsDir`); on platforms other
> than Windows, Linux and macOS the executor is inert on OpenCode v2:
> `router_plan` and `/plan` are not registered, `/router` does not list `/plan`, role agents get no slots rule and no
> executor-home lookup runs, and no executor discovery runs at start. The executor home (a host that runs the executor
> may share the repository), whether or not it exists yet, is still denied to role agents
> whenever the git common directory resolves: the router finds `<git common dir>/omr-executor` on disk, without running
> git. When roles mode at start with enforced leases and
> verification not `never` would assemble it, the router logs one notice per process:
> `plan executor requires Windows, Linux or macOS; router_plan and /plan are not registered`.
>
> Under WSL a repository on a Windows drive (its toplevel or its executor home below the automount root, `/mnt/<drive>`
> by default) is refused: run the plan executor from Windows for it. See [Linux notes](#linux-notes) and
> [macOS notes](#macos-notes).

The plan executor runs a written plan (a Markdown file of phases and tasks) with several subagents at once, without
letting a half-finished task touch your checkout. This page describes what it does, the `/plan` command, the
`router_plan` tool, the configuration and the trust rules. See also [OpenCode v2](OPENCODE_V2.md).

## Concepts

- **Ledger and DAG.** A plan is compiled into a ledger: tasks, the dependencies between them (a directed acyclic graph),
  and the phases they belong to. The ledger is stored on disk under the plan's id, so a plan survives a restart. The
  compile step reports the number of tasks, phases and edges, the total work, the critical path, the width (how many
  tasks can run at once) and the expected makespan. Tasks that need a human (manual tasks) are listed apart.
  A task the compiler cannot place on its own may need a "residue" step: the compiler returns a prompt that an
  architect-role (or heavy-tier) subagent answers with JSON, which is merged back into the ledger.
- **Parallel tasks in isolated slots.** Ready tasks launch in parallel (up to `routing.executor.maxParallel`) into
  isolated worktree slots. Each slot is a separate git worktree, so tasks never write into your checkout or into each
  other.
- **Verified in the slot.** A task is checked inside its slot before it counts as done. A failing task is retried, with
  at most `routing.executor.maxAttempts` attempts per task.
- **Serial integration queue.** Verified tasks are merged one at a time through a serial queue into an integration
  branch. After each integration the integration checks run (`routing.executor.integrationChecks`), so the integration
  branch stays **always green**: a change that breaks the checks is not kept.
- **Phase suites with culprit bisection.** When a phase ends, its suite runs (`routing.executor.phaseSuite`). If the
  suite fails, the executor bisects the integrated tasks to find the culprit instead of blaming the whole phase. By
  default (`auto`) the suite runs only the tests affected by what the phase changed: the files of
  `git diff --name-status <phase base>..<head>` (the union of its tasks' integrated ranges) go through the same
  affected-test selection as delegation verification (vitest `related`, the pytest test mapping). The full suite runs
  instead, and the status board says why (`suite: running npm test [full suite: package.json changed (test or build
  configuration)] …`), when the phase changed a dependency, runner or build configuration file (`package.json`, a
  lockfile, `tsconfig*.json`, `vitest.config.*`/`jest.config.*`, `pyproject.toml`, `setup.cfg`, `pytest.ini`,
  `tox.ini`, `conftest.py`, `requirements*.txt` and the like), changed more than 100 files, or has no recorded base.
  A test command the planner cannot scope (one that is not the `test` script or pytest, or that it cannot map) runs in
  full too; the board shows the scope chosen when the suite started, and the closing detail of the `phase-suite` step
  records `scope: "full"`, `scopeNote: "no test mapping"` (the board cannot show this fallback while the run is in
  progress: the planner decides only once the `ci` slot is checked out). The failing ids of a scoped run drive the reruns,
  the run at the phase base (only the failing files) and the bisect probes; a failure without ids reruns and probes the
  same affected tests, never the whole suite. `phaseSuite: "full"` always runs the whole suite at the gate. Because a
  scoped gate cannot see a regression outside the tests it selected, `land` runs the whole suite once in the `ci` slot
  before it fast-forwards, when at least one phase suite of the plan ran scoped (and `phaseSuite` is `auto`): a failure
  or an error (a timeout after that one run, as at a gate) stops the landing with a blocking inbox item, nothing moves,
  and `land` can be retried. With `land: manual` the queue runs nothing and the landing item tells you to run the full
  suite before you land. A
  phase whose own tasks integrated no change (QA-only phases, read-only tasks, commits that became empty on the head)
  skips the suite and goes to its QA gate; on resume, a phase parked at `suite-running` or `suite-failed` with no change
  leaves the gate the same way, without a run. A suite command killed at `routing.run.timeoutMs` is an infrastructure
  error after that one run (no reruns, no run at the phase base): the plan pauses with `integration-infrastructure`
  and the item names the limit. A transient refusal (a slot that could not be prepared, a spawn failure, a lost slot)
  is tried at most 3 times, after waits of 2 s and then 10 s.
- **QA rounds.** A phase gate runs automatic QA rounds up to `routing.executor.qaMaxRounds`; at the cap the human
  may accept or request another fix round. See [QA loop](#qa-loop).
- **Inbox.** When the executor needs a decision from you, it puts an item in the plan's inbox. `/plan inbox` lists the
  open items and `/plan answer <id> <text>` answers one; both use the running (or paused) plan of the session, and
  `--plan <planId>` names another plan.
- **Landing is fast-forward only.** A finished plan lands on your branch by fast-forward, never by a merge commit, and
  only when the checkout is clean (`routing.executor.land`: `ff-when-clean`, or `manual` to leave it to you).
- **One active plan per repository in a process.** Different repositories can run plans concurrently in the same process;
  each repository's executor runs one plan at a time, including paused plans. Linked worktrees share one executor claim.
  A plan is owned by the session that runs it; a
  plan owned by another session is refused, and `adopt` takes over a running or paused plan whose session is gone (a plan awaiting approval is never adopted: the user approves it in its own session, or it is compiled again).

## Safety model

**Slots isolate work; leases enforce ownership.** Each task gets a validated git worktree and its own `node_modules`
or `.venv`, never a dependency-directory junction into the owner's checkout. Slots reset to the integration head
between tasks; dependency-manifest drift triggers re-provisioning. Check preparation cleans other generated files
before verification/integration checks. Slot markers and the durable ledger live outside the worktrees.

Task commits and WIP snapshots respect Git's default ignore file and the repository's ignore rules. They also
exclude `node_modules/`, `/.venv/`, `/.yarn/cache/`, `/.yarn/unplugged/`, `/.yarn/install-state.gz`, `/.pnp.*`,
`*.egg-info/` and `.omr-lfs-*` leftovers. Changes to tracked files are always included. If a dependency directory
already contains tracked files, new files there are saved unless Git otherwise ignores them. For example, tracking
`fixtures/node_modules/example.js` allows additions in that directory while a separate `node_modules/` stays excluded.
These save rules leave slot resets and the dirty check in your checkout unchanged.

Declared write footprints guide scheduling, but are not permission grants. Enforced leases protect actual writes,
including undeclared overlaps: in one checkout a foreign holder blocks writes and child reads, searches omit leased
files, and `router_run` annotates contamination (or refuses under `routing.leases.run: "refuse"`). Plugin verification
waits for conflicting leases until release or its deadline. Plan-task holders also conflict on the same repo-relative
path across linked worktrees of the repository; ordinary children in different checkouts do not. Root sessions take
no leases and are not refused reads, searches or runs, but cannot write a file a child holds in that checkout.
Plan-task leases normally survive child completion through integration; parking and retry cleanup release resources.
See [File leases](ROLES.md#file-leases) for the exact refusals and limits.

The integration queue preserves these invariants, including during batching, culprit reverts and recovery:

| Invariant | Guarantee |
|---|---|
| **I1** | The integration branch advances only by `merge --ff-only`, to a commit whose integration checks passed in a slot, reverts included. |
| **I2** | Published integration history changes only by new commits, never by rewriting published commits. |
| **I3** | One integration at a time per repository, protected by in-process and cross-process locking. |
| **I4** | Every integration step is journaled before and after its git writes; recovery reconciles those steps idempotently. |
| **I5** | The owner's checkout is touched only by landing, fast-forward only, and only when clean. |

The scheduler prioritizes the longest estimated remaining path (bottom level), then plan order. Physical slots are
claimed in that launch-priority order: the base lookup is awaited inside the queued claim, so a faster lookup cannot
let a lower-priority task take the slot first. Preparation can overlap after claims; priority is not a promise that
children finish in order. Provider capacity, leases, gates and available slots can still limit parallelism.

These are router guarantees, not an OS sandbox or a proof that tests are complete. Tools outside the lease hooks
(`shell`, `execute`) are not lease-covered; trusted package/check scripts run code. Do not edit slots, executor state
or the running plan by hand. A dirty or diverged owner branch is not force-reset to make landing succeed.
The executor's git runs no repository hooks: classic hooks are off (an empty `core.hooksPath`), and a repository whose
configuration defines config-based hooks (`hook.<name>.command` or `hook.<name>.event`) gets `E_GIT` on every
executor git call.

**Git LFS objects are never downloaded (#208).** Every executor git call runs with `GIT_LFS_SKIP_SMUDGE=1`, so Git
LFS asks no endpoint and starts no transfer program, whatever the repository's configuration or a `.lfsconfig` the
same checkout writes names. After a call that writes a work tree (checkout, reset, cherry-pick, rebase, revert, merge,
`worktree add`, landing), the executor restores each LFS file whose object is already in the local LFS store: it
copies the object itself (size and sha256 checked), then git re-hashes the file through Git LFS's clean filter.
Nothing is restored when the configuration names a Git LFS extension (`lfs.extension.*`, in any letter case: clean
would run its program) or opts out with `--skip`; `lfs.fetchinclude` and `lfs.fetchexclude` select the files. An
include is read conservatively (case-sensitive, a pattern with a `/` anchored at the root), so it may restore fewer
files than Git LFS would smudge, never more; an exclude is read generously. A missing object
stays a pointer file, in a slot and in the owner's checkout: run `git lfs pull` there to fetch it. Pointers with
extensions and objects kept outside `.git/lfs/objects` (`lfs.storage`) stay pointers too. The restore never fails
the call: over 10,000 files or 4 GiB, or on an error, the files stay pointer files and a warning names the work tree
(`git lfs checkout` there restores them); a new slot whose git pointers do not verify is not restored, with the same
warning. Those warnings go to the OpenCode server's stderr, which the TUI does not show, so a landing that leaves LFS
files as pointer files in your checkout
also raises one info `L-` item (#227); the landing still succeeds. It gives their number and, for each reason (the
object is not in the local store, the restore's bound was reached, or the restore failed), the first 10 paths and
the command that fixes it there: `git lfs pull` or `git lfs checkout`. Slots raise no item. A temporary file
(`.omr-lfs-*`, also the pointer copy of a file that could not be put back, #252) the restore cannot remove is named
in its warning, and slots ignore that name, so a slot's commit never takes one. Hooks never run: the executor's `core.hooksPath` is an empty file, so git
finds no hook there and Git LFS cannot install its own (#215).

## Assembly and lifecycle

The tool and command are registered on **OpenCode v2 in roles mode only**, selected at start, like `router_run`.
Tiers mode registers neither surface; switching to roles requires a restart. The executor is assembled at plugin start only when:

- the project is a git repository;
- `routing.delegation: "roles"` was selected **at start** (switching from tiers later needs a restart);
- `routing.leases.mode: "enforce"` is set;
- a plan-task verifier is available and `enforcement.verify.require` is **not** `"never"`;
- the host supplies the lease registry and child runner, and no other executor owns this repository in the process.

Repository discovery for plan-executor assembly runs only when the executor preconditions hold and the location is
inside `routing.workRoots` (when configured); assembly does no executor discovery at an ineligible location.
Separately, with executor enforcement enabled, role registration still resolves the executor home read-only outside
the work roots to deny it when worktrees were listed or their listing failed; it grants no executor slots-root allowance there.

In roles mode, when assembly is unavailable, the registered `/plan` and `router_plan` show
`the plan executor is not available: <reason>` rather than launching work. The exact reasons are:

| Reason | What to check |
|---|---|
| `routing.delegation must be roles at start` | Select roles mode and restart OpenCode; tiers mode registers no plan tool or command to show this internal reason. |
| `routing.leases.mode must be enforce` | Enable enforced file leases. |
| `no plan-task verifier` | The host must supply the plan-task verification engine. |
| `enforcement.verify.require is never` | Choose a verification requirement other than `never`. |
| `the location is outside routing.workRoots` | Start inside a configured work root, or adjust the global `routing.workRoots`. |
| `not a git repository` | Start in a git repository. |
| `the lease registry is not available` | The host's lease adapter is missing. |
| `the child runner is not available` | The host's child runner is missing. |
| `another plan executor already owns this repository in this process` | One executor already holds this repository's claim in the process, including across linked worktrees. |
| `the repository is on a Windows drive (<path> is below the WSL automount root <root>); run the plan executor from Windows` | Under WSL the repository's toplevel or executor home is on a Windows drive (DrvFs); its executor runs from Windows. Work in a Linux-side clone to use it from WSL. |
| `the executor slots root is on a Windows drive (<path> is below the WSL automount root <root>); set routing.executor.slotsDir to a Linux path, or run the plan executor from Windows` | Under WSL the slots root (the configured `routing.executor.slotsDir`, or the default under your home directory), as written or through a link, is on a Windows drive. Set a Linux-side `slotsDir` in the global override. |
| `the repository may be on a Windows drive (the [automount] root of /etc/wsl.conf is not usable); run the plan executor from Windows` | Under WSL, `/etc/wsl.conf` names an `[automount] root` that is not a local absolute path, so no repository can be told apart from a Windows drive (fail closed). Fix the file and restart WSL. |
| `repository discovery failed: <error>` | Git common-directory/path discovery failed; the error follows the prefix. |
| `assembly failed: <error>` | Assembly failed; the error follows the prefix. |

Before initialization the reason is `not initialized`; after disposal it is `disposed`. There is **one executor per
repository in a process**, across plugin instances, and one running or paused plan per executor. Different repositories
can run plans at the same time in one process. The claim is kept on `globalThis`, keyed by the executor home (the canonical
git common directory plus `omr-executor`), so the main checkout and linked worktrees share it. The first plugin copy to
assemble for that home owns its executor until it disposes. A copy refused only by the claim (a hot reload
starts the new copy before the old one has disposed) waits: when the holder's disposal releases the claim, the waiting
copy for that home assembles its executor and starts it once (its recovery runs once), or, failing that, retries the first
time one of its plan tools is used. A release wakes only that home's waiters, never another repository's. If several
copies wait for the same home, one takes the claim and the others keep waiting; a copy disposed while
it waits never assembles. The handed-over executor is wired exactly like one assembled at start: the copy's adapter
adopts it through the same path, so it gets the plan state and manual-ready line, the executor instructions, the host
events of its plan children, the retry stop for those children and the launcher metrics. The adapter disposes it in the
same order as one assembled at start (runtime, then launcher, before the lease registry and the child runner go); completed
runtime/pool disposal releases the claim (the adapter's bounded wait below does not). An executor that finishes assembling
after its copy began to dispose is not adopted: it is disposed at once, and that also releases the claim.
A plan action that changes state (compile, approve, answer, pause, abort and the others) that reaches an executor its
adapter has not started yet waits for that start, at most 10 s (`START_WAIT_MS`), and is then refused with `the plan
executor is still starting; call again` (`E_PLAN_STATE`), or with `E_DISPOSED` when the executor is disposed meanwhile;
reads (`status`, `ready`, export) never wait.
An earlier configuration or repository-discovery reason is preserved when the child runner is also missing.

The executor home is **`<git common dir>\omr-executor`** (`EXECUTOR_HOME_DIRNAME = "omr-executor"`), shared by the
main checkout and linked worktrees. It holds ledgers, slot markers and locks; it is not a task work root. Repository
discovery creates nothing; state is created when a plan is opened. The slots root is separate: a configured
`routing.executor.slotsDir` is a **root**, and each plan uses **`<root>\<planId>`**, fixed in its draft at compile.
The default is **`<drive>:\.omr-slots\<planId>`** on the location's repository-toplevel drive, not the first listed
worktree's drive. On Linux and macOS it is **`<real home>/.omr-slots/<planId>`**: under the canonical path of the home
directory, made private (mode 0700), and refused when another user owns it. Existing slot and integration worktrees do
not block the slots-root allowance after a restart or `/router-reload`; a root inside or above a non-slot worktree is
still refused. On Windows a repository without a drive-letter path, and on Linux and macOS a repository that is or
contains the home directory, has no computed default and must configure `slotsDir`. Slot pools open lazily per plan and do not
reopen after collection.

The v2 adapter starts the runtime; **recovery runs once at start**, not during assembly. Existing plans reconcile
their durable state before the first scheduling tick (see [Recovery](#recovery)). Automatic slot garbage collection
runs once a completed or aborted plan is **finished and settled**: no live child or unsettled launch handle and no open
integration entry. Aborted plans need no phase tags; a completed plan's passed phase is settled when it is tagged, its
tag gave up, or the tag exists elsewhere. A status change alone is not enough; paused plans keep their slots. Manual
`router_plan action=gc` works on a finished plan once nothing is live, without waiting for phase tags.

Disposal clears tool/command access first, then disposes the runtime (unsubscribes host events, clears runtime timers
and verifier observations, cancels running plan-task verifications, aborts launcher-owned children, settles work already
running, disposes each integration queue before closing its ledger writer). It then closes all slot pools, clears settle
timers and releases this repository's claim in the process. The adapter disposes runtime then launcher before its background processor.
Its host-facing executor wait is bounded by **30 seconds** (`EXECUTOR_DISPOSE_MS`), allowing the runtime's 10-second
per-plan integration-queue disposal bound plus headroom for runtime and slot-pool teardown. If that wait expires, the adapter
logs one warning, still disposes the launcher to abort its controllers, then continues background/runner and remaining location
teardown. Launcher disposal is idempotent and has no internal waits, so it is safe to call again when runtime disposal eventually
ends. The original disposal continues observed, with late errors logged; the timeout does **not** release the repository claim.
The claim stays held until runtime/pool disposal actually completes; if it never completes, restart the host process to clear it
(a location reload alone cannot take over that repository).
A verification cut by disposal is re-verified at the next start, never treated as a pass.

Plan control belongs to the **root orchestrator**: a session at depth 0, with no parent. All state-changing and authority
actions — `compile`, `residue`, `approve`, `adopt`, `abort`, `purge`, `land`, `answer`, `pause`, `resume`, `add-tasks`,
`done` and `gc` — are root-only, with **no bound-plan-child exception**; a failed parent lookup refuses. The read-only
actions `status`, `ready`, `export` and `/plan inbox` (`status inbox=true`) allow a root session or an exactly bound
plan child reading **only its own plan**, named explicitly by `planId` (or the command's plan id/`--plan`). A child
bound to plan A cannot read plan B. The same rule guards `router_plan` and `/plan`; other actions remain root-only.
Approval still requires the human's decision under `approve: "ask"`; root access is not approval.

While a plan runs, the v2 adapter registers the executor instructions as a **per-turn state provider at order 61**,
immediately after the plan provider at order 60. They are not inserted into the cached system prompt, and no executor
provider is registered on v1. The instructions tell the orchestrator to report manual tasks, never edit slots or the
plan file, and never claim completion while the plan is running.

## `/plan` command

An existing user-defined `/plan` command is preserved: on v2 in roles mode the router logs one conflict warning and leaves
`router_plan` available instead. On v1 that user command runs without an executor `/plan` notice.
The v2 adapter checks the host's command registry before registering the executor command; registry rebuilds do not
repeat the warning or replace the user's command.
`/router` advertises `/plan` only when it was registered at start, is not user-defined, and the executor discovery
preconditions hold (roles delegation, enforced leases, verification enabled and a location inside `routing.workRoots`).

`/plan` turns what you type into an instruction for the orchestrator, which then calls `router_plan` with exact
arguments. Input that does not parse prints the `/plan` help instead. Quote a path that holds spaces
(`"C:\My Plans\x.md"`); backslashes are literal. A quote needs its closing quote: `/plan run C:\Users\O'Brien\p.md`
prints the help (`unterminated quote`), so wrap such a path in the other quote (`"C:\Users\O'Brien\p.md"`). Only the
answer text of `/plan answer` is taken as typed, apostrophes included.

| Command | What it does | `router_plan` call |
|---|---|---|
| `/plan run <path> [--phases <ids>] [--done-before <id>]` | Compiles the plan file and shows its summary; it does not start the plan. `<path>` is absolute, or relative to the project directory. When the compiler asks for a residue step, the orchestrator dispatches the residue prompt to an architect and passes its JSON back (`action=residue`). The plan then waits for your approval (`/plan approve`), unless `approve` is `auto`. `--phases` limits the run to the listed phase ids, comma separated without spaces (`--phases 1.1,1.2`); `--done-before` treats every phase before the given id as done. | `action=compile` |
| `/plan approve <planId>` | Approves a compiled plan and starts it. With `approve: "ask"` (the default) a plan starts only this way or when you approve that plan after seeing its summary; your request to compile or run it is not approval, and the model never approves on its own. | `action=approve` |
| `/plan status [planId]` | Shows the plan board: status, tasks, inbox and metrics. Without an id: the running or paused plan of this session, else the plan the runtime finds for this session. | `action=status` |
| `/plan inbox [--plan <planId>]` | Shows only the open inbox items, and how to answer them. Without `--plan`: the running or paused plan of this session; when the session has none, the plan the runtime finds for this session (which may be a finished one, so its answer hint names `--plan`). `--plan=<planId>` and `--plan="<planId>"` work too. | `action=status inbox=true` |
| `/plan answer [--plan <planId>] <id> <text>` | Answers inbox item `<id>`. Without `--plan` the plan is the running or paused plan of this session; when the session runs none, the answer is refused and asks for `--plan`. | `action=answer` |
| `/plan pause <planId>` | No new task starts; running ones finish. | `action=pause` |
| `/plan resume <planId>` | Resumes a paused plan. | `action=resume` |
| `/plan abort <planId>` | Stops the plan. Work already integrated stays. When another OpenCode process holds the plan's lock, the abort is requested from that process, which aborts within about 10 s (see `abort` under the `router_plan` tool). | `action=abort` |
| `/plan land <planId>` | Requests landing of the integration branch. | `action=land` |
| `/plan adopt <planId>` | Takes over a running or paused plan whose owning session is gone. | `action=adopt` |

## `router_plan` tool

`router_plan` is the orchestrator's tool. Every call has an `action`; each action accepts only its own arguments
(anything else is refused) and answers in text, never with an error thrown. A plan owned by another session is refused.

| Action | Arguments | What it does |
|---|---|---|
| `compile` | `path`; optional `phases`, `doneBefore`, `tasks` | Compiles the plan file, or with `tasks` a structured task list instead of the file's text (see [Structured compile](#structured-compile)); a relative `path` is resolved against the project directory. A missing file (`plan file not found: <path>`), a file outside a git repository, and a plan without task ids and with more than 20 list items are refused with `E_INVALID_INPUT` (see [Plan file grammar](#plan-file-grammar)). Returns the summary, or the residue prompt to dispatch. With `routing.executor.approve = "auto"` a finished draft is approved at once; with `"ask"` the answer tells the model to stop: the plan is not approved, a request to compile or run it is not approval, and `approve` is called only when the user approves that plan after seeing the summary, or types `/plan approve <planId>`. |
| `residue` | `planId`, `text` | Merges the architect's JSON reply to the residue prompt; then the same approval rule as `compile` applies. |
| `approve` | `planId` | Approves a draft and starts running it. With `approve: "ask"` it is called only when the user approves this plan after seeing its summary, or types `/plan approve <planId>`; a request to compile or run the plan is not approval. |
| `status` | optional `planId`, `inbox` | Shows the board. `inbox=true` shows only the inbox section. Without `planId`: the running or paused plan of the calling session, else the plan the runtime finds for that session. |
| `ready` | `planId` | Lists the tasks that can launch now and the manual ones. |
| `add-tasks` | `planId`, `text` | Adds tasks to a plan (reopening finished ones when needed). |
| `answer` | `inboxId`, `text`; optional `planId` | Answers an inbox item. Without `planId` the plan is the running or paused plan of the calling session, never an older finished one; when the session runs none, the call is refused and asks for `planId`. |
| `done` | `planId`, `task` | Reports a manual (or preflight) task as done. |
| `pause` | `planId` | Pauses the plan: no new task starts, running ones finish. |
| `resume` | `planId` | Resumes a paused plan. |
| `abort` | `planId` | Aborts the plan; integrated work stays. When a live process other than this one holds the plan's writer lock (another session's OpenCode process), the owning session's abort writes an `abort.request` file in the plan directory instead, without the lock, and answers `abort requested` with the holder's pid, host and session; a second call answers `already requested at <time>`. The holder aborts on its next heartbeat (~10 s) and removes the file; it runs one abort per plan, so a beat that arrives while an abort is running starts none. The request names the plan's binding (`orchestrator.boundAt`): a request made against another binding (the plan was adopted since, or removed and made again under the same id) is void, and a new owner's `abort` replaces the previous owner's request (it answers `abort requested`, not `already requested`). If the plan has no lock holder at the moment of the request (the holder released it meanwhile), nothing is written and the `abort` aborts the plan itself. If the holder is dead, the process that takes the plan over next (an `abort` repeated after 60 s, the owner's `adopt`, or the recovery at start) honours the request before it launches anything. The repeated `abort` answers `aborted` (not `E_PLAN_STATE`), once, and only when that call's own open aborted the plan; the owner's `adopt` aborts the plan instead of adopting it and says so. An adoption by another session voids the request. If the holder runs an older router that does not read abort requests, nothing happens until that process is stopped. A session that does not own the plan is refused (`E_NOT_OWNER`) and nothing is written. `E_LOCK_HELD` remains only for a holder that cannot be asked now (see [Troubleshooting](#troubleshooting)). |
| `land` | `planId` | Requests landing (fast-forward only). |
| `adopt` | `planId` | Takes over a running or paused plan whose session is gone; never a plan awaiting approval. |
| `gc` | none | Removes the slots of finished plans; reports the ones it did not remove. |
| `export` | `planId` | Returns the plan's ledger as text. |
| `purge` | `planId` | Removes a completed or aborted plan: slots, `omr/<planId>/` refs and ledger. Refused (`E_PLAN_STATE`), with refs and ledger kept, while the gc leaves a slot of the plan behind; the error names each slot and the way out (see [Interrupted attempts](#interrupted-attempts)). |

## Plan file grammar

`compile` reads a Markdown plan. These are the forms it recognises; everything else is prose that stays in the task
text.

| Element | How to write it | Notes |
|---|---|---|
| Task | A list item whose first token is a dotted id: `- **1.1** Add the parser` or `- 1.1 Add the parser`. | Ids look like `1.1`, `1.2.3`, `P2.1` or `T1.2`; the part before the last dot names the phase (a `T` or `P` prefix is ignored). Bare `T1`, `[id:T1]`, `{#T2}` and `A5` are not ids. |
| Phase | A heading `## Phase 1` (levels 2 to 4), `## P1.1`, or an id-shaped heading such as `## 1.1 Parser` whose section holds tasks `1.1.<n>`. | In a phase with block labels (`**Tasks**`, `**Pre-flight**`, …) an item without an id is a task only inside `**Tasks**`; without labels every top-level item of the phase is. |
| Wave | A heading `## Wave 1` (levels 2 and 3). | Groups the phases under it. |
| Order | A `Depends on: 1.1` line in the task (or `**Depends on:** 1.1` anywhere on a line), or `after 1.1` in the task text. | The colon is required: prose "depends on 1.1" states no order. A phase takes `Depends on: 1` in its own text. |
| Files | `Writes:` and `Reads:` lines in the task. | See [Task routing and write footprints](#task-routing-and-write-footprints). |

```markdown
## Phase 1

- **1.1** Add the parser
  Writes: `src/parser.ts`
- **1.2** Use the parser
  Writes: `src/cli.ts`
  Depends on: 1.1
```

A plan without any task id compiles only while it has at most 20 list items (`HASH_ONLY_MAX`): each item becomes a
task with a hash id (`S<8 hex>-<n>`), and the residue step asks for the order between them. Above 20 the file is a
prose document, not a plan, and `compile` refuses it with `E_INVALID_INPUT` and the grammar above. The
`router_plan` tool description carries the same summary.

### Structured compile

`router_plan action=compile` also takes `tasks`, a task list used instead of the grammar above: the file's text is not
parsed, and there is no residue step, because every dependency is explicit: the draft never waits in
`awaiting-residue`, and the approval rule of `compile` applies at once. `/plan run` does not take a task list.

```json
{ "action": "compile", "path": "docs/plans/widget.md", "tasks": [
  { "id": "1.1", "title": "Add the widget", "files": ["src/widget.ts"], "phase": "1", "acceptance": "check: testsPass" },
  { "id": "1.2", "title": "Use the widget", "files": ["src/cli.ts"], "phase": "1", "dependsOn": ["1.1"] }
] }
```

- `path` is still required, and the file must exist. It anchors the repository (the git toplevel of its directory)
  and the plan id: the plan id is the one of the markdown compile plus `-s-` and 8 hex of a digest of the tasks.
  `phases` and `doneBefore` work as for a plan file.
- Each task has `id` and `title`. It may also have `dependsOn` (ids of the tasks that finish first; each becomes an
  edge), `files` (the repo-relative paths it writes), `phase` (default `main`) and `acceptance` (an `[acceptance]`
  block, or its inner lines). Phases run in order of first appearance, one wave each.
- A path in `files` is normalized first, by its text alone (the file system is not read): `\` becomes `/`, repeated
  `/` become one, and `.` segments and a trailing `/` are dropped, so `src/a.ts`, `./src/a.ts`, `.\src\a.ts`,
  `src//a.ts` and `src/./a.ts` are the same path. All spellings give the same digest, so the same plan id, and a
  path listed more than once, in any spelling, counts once. The path checks below apply to the normalized path.
  Without its trailing `/` a directory is still a directory: a tracked one expands to the files below it, as on a
  markdown `Writes:` line. An untracked one (`src/new/`, created by the task) is a write of that path, which
  overlaps every path below it; on a `Writes:` line it would make the write set unknown.
- A task without `files` has an unknown write set. It runs serialized against every editing task, and the summary
  warns about it (`structured-no-files`). `files: []` means that the task writes nothing. On a task of a writing
  kind (`task`, `tests`, `fix`) the summary warns about it (`structured-files-empty`): a file the task edits anyway
  surfaces only as an integration conflict. The two are distinct in the digest: omitting `files` and `files: []`
  give different plan ids.
- Without a residue step nothing guesses an order, so the summary warns instead (`structured-unordered-mention`):
  the title of a pending editing task names an editing task listed before it in the same phase, or a file that task
  creates (a path in its `files` that is not in the repository yet), and no edge orders the two. Add a `dependsOn`
  on that task if this one must wait. Tasks of the phases before `doneBefore` are done and are not checked.
- Validation is strict, and every problem is counted in one `E_COMPILE`
  (`structured plan rejected (<n> problems): …`), which lists the first 50 and then `… and <k> more problems`;
  a value quoted in a problem or a warning is cut to 80 characters and ends in `…`. An empty or oversized list is
  refused on its own, before the tasks are read. A task holds only these six fields: the compiler refuses any other key (`unknown field`), but a
  call through the tool never gets that far, because the host's schema drops an unknown key silently. A misspelled
  field is then lost without a warning (`depends_on` instead of `dependsOn` leaves the task without its edges), so
  check the spelling of every field. Sizes are capped (lengths in UTF-16 code units): at most 500 tasks, a
  500-character title, an 8000-character `acceptance`, 200 `files` and 200 `dependsOn` entries per task, and 400
  characters per path (as written, before normalization). An id is a task id (up to 64 letters, digits, `.`, `_`
  or `-`, not only digits), and ids are unique (case-insensitively where the repository ignores case). The QA-loop ids are reserved, in any case: an id that ends in `.QA` or `.QA<n>` (a
  phase's QA task), `.FIX<n>-<k>` (a QA fix) or `.FIX` (the fix template) is refused (`reserved for the QA loop`).
  A title is one non-empty line. An `acceptance` must not be blank. Every `dependsOn` entry must be a task id and
  name another task of the list, and the dependencies must not form a cycle (the error names the cycle). A path in `files` is relative to
  the repository: no drive letter, no leading `/`, no `..` segment, not the root, and no whitespace, quotes,
  backticks or ``<>|=,;$``. A phase id must not be a task id. Phase ids that differ only in case are refused. A
  duplicate `dependsOn` entry, or an acceptance block that does not parse, is only a warning. Every structured
  warning (these two, `structured-files-empty`, `structured-no-files` and `structured-unordered-mention`) shares
  one cap of 50 warnings, then one `structured-warnings-capped` that counts the exact rest
  (`… and <k> more warnings`).
- Before the compiler, the arguments pass two lighter checks. The host checks them against the tool's schema: `id`,
  `title`, `phase` and `acceptance` are strings, `dependsOn` and `files` arrays of strings, and a wrong type is
  refused. The tool then refuses `tasks` that is not an array of objects (`tasks must be an array of task objects`).
  Every other rule above (ids, sizes, paths, references, cycles, phases) is the compiler's.

## Task routing and write footprints

Tasks without a `[route ...]` line are annotated automatically. Before role selection, an ordinary task's
nonempty write footprint (from `Writes:` or inferred from phase ownership) takes precedence over an inferred
read-only class. The compiler uses an edit-capable class and includes `edit` in its needs, preserving its tier,
pin, risk and existing needs. A `Reads:` label cannot turn a declared writer into an explorer. Explorer and other
read-only role permissions are not widened.

An explicitly authored read-only route on a writer is not silently replaced: compilation refuses it with
`route-write-conflict`, the task id and source line. Choose an edit-capable class and `needs=edit`, or correct the
write declaration. Manual, preflight and QA tasks, and tasks with `Writes: none`, are excluded from this automatic
writer reconciliation.

## Verification of plan tasks

Plan tasks use the same dispatch verification engine as `router_verify`: the definition of done (DoD), scope and check
placements, change observation, deterministic checks, independent grader, timeouts and caveats. A task's
`[acceptance]` block supplies its DoD; a task without an `[acceptance]` block gets the inferred DoD from its text and
title, not an unchecked pass.

Orchestrator-shell filtering splits each `criteria:` line on semicolons and drops **only the clause** marked
`(orchestrator shell)`, not the other clauses on that line. The marked clause stays with the orchestrator and is not
sent to the child or grader. Compilation warns on a mixed line:
`orchestrator-shell-mixed L<n>: only the marked clause is skipped`. If filtering leaves an acceptance block with no
criteria and no checks, verification falls back to the inferred DoD from the task's text and title, never an unchecked
pass.

The **base is the slot reset commit** captured before launch; the **candidate is the slot HEAD** after the router
commits the child's changes. Before the gate, HEAD must be on the task branch and the base must be an ancestor of the
candidate. Checks see a fresh snapshot after `cleanForChecks`. The changed-file set is the union of observed files and
the committed diff from base to candidate (including renames), not just the files the child reports.

**Declared writers must produce a diff.** With a nonempty `footprint.writes`, no changes to commit means
`commit-failed` with detail `no changes`, whether `VERIFY` is `required`, `deferred` or `none`. The failure counts
toward `routing.executor.maxAttempts` and the circuit breaker; the normal retry path retries while attempts remain,
then parks exhausted work. A `DONE` claim or an already-implemented/idempotent explanation is not an exception.
This is the [owner's 2026-10-14 amendment to M39](qa/critical-path-execution/phase-3.1.md#owner-amendment-to-m39-2026-10-14).
With an empty write footprint, no-change success remains allowed: resources are released and phase gates are
reconciled, including dependent phases, so eligible QA can launch without another orchestrator turn.

**Plan-task verification is never deferred**, even with `VERIFY:deferred`: the required gate runs synchronously in
the slot before integration, with no pending handle or deferred footer. A mixed acceptance block is graded in two
passes: deterministic checks first, then, only after a check pass, the grader judges the criteria. Both must pass; a
check failure dispatches no grader.

The independent grader judges the **child's final text**, trimmed, scrubbed and capped at 32000 characters; if it is
empty or unavailable, it judges the router's fixed commit description instead. The producer is identified by its
**role agent**, not the task's routed fast/medium/heavy tier. A role name is unknown on the grader's tier ladder, so
it selects the top tier (`heavy` on the shipped ladder), never a cheaper grader based on the task's routed tier. The
grader is a child of the plan's orchestrator and runs in the verification scope. R11 lineage is skipped: each attempt
starts from a fresh slot reset rather than reusing an earlier attempt's verdict.

The gate deadlines are:

| Pass | Deadline in milliseconds |
|---|---|
| Checks | `max(gateBudgetMs, 600000)` (`PLAN_TASK_CHECKS_MIN_MS`: 600000, ten minutes) |
| Grader | `max(gateBudgetMs, graderTimeoutMs(tier, override) + 60000)` (`PLAN_TASK_GRADER_SLACK_MS`: 60000, one minute of slack) |

Here `gateBudgetMs` is the resolved verification gate budget and `override` is
`enforcement.verify.graderTimeoutMs`. A timeout aborts the gate and interrupts its graders. A transient unverifiable
result (a retryable verdict, or `grader dispatch failed:`) gets at most **two internal re-runs**
(`PLAN_TASK_TRANSIENT_RERUNS`: 2), with **30 s then 60 s** backoff (`PLAN_TASK_RERUN_BACKOFF_MS`: `[30000, 60000]`).
This allowance is shared across both passes of a mixed block; a real fail is not internally re-run. Once returned to
the runtime, an **unverifiable result costs an attempt and is a breaker sample**, just like a failed verification.
Non-strict acceptance of an unverifiable dispatch does not turn a plan task into a pass.

Restart fallbacks **fail closed**. Without the pre-launch observation, the fallback accepts only a readable reset
commit with no child commits (the router's own commit, identified by its attempt trailer, may sit directly on that
base). Extra commits or a planned verification perimeter make the result unverifiable: missing observations of other
repositories are not guessed. An unreadable orchestrator, branch, diff or fresh snapshot likewise cannot pass.

During a task's gate, its own lease holders — the child and `plan:<planId>:<taskId>` — are exempt from the `testsPass`
lease wait **for that slot tree only**. Other holders, and all holders of any other tree, are still waited for; this
self-exemption is released when the pass ends.

## Configuration

The keys live under `routing.executor` in `tiers.json` or an override file. Their types, defaults and ranges are in the
[Configuration reference](CONFIG_REFERENCE.md); this page names each one. A value outside its range, of the wrong type
or not in the listed values logs one warning, and the default applies.

| Key | Default | Meaning |
|---|---|---|
| `routing.executor.maxParallel` | `4` | Tasks that run at once. |
| `routing.executor.slotsDir` | `null` | Root for slot worktrees; each plan uses `<root>\<planId>`. `null` is computed as `<repo drive>:\.omr-slots\<planId>` on Windows and `<real home>/.omr-slots/<planId>` on Linux and macOS. Global override only. |
| `routing.executor.approve` | `"ask"` | `ask`: a compiled plan starts only after you approve it, by `/plan approve <planId>` or by approving that plan after seeing its summary; the model never approves on its own. `auto` starts the plan on its own; only the bundled `tiers.json` or the global override can choose it, a project-local override can only set `ask` (see [Trust](#trust)). |
| `routing.executor.crossPhase` | `"gate"` | `gate`: a phase starts after the previous phase's gate passed; `inferred`: later tasks may start once their own dependencies are met. |
| `routing.executor.land` | `"ff-when-clean"` | Fast-forward when the checkout is clean, or `manual`. |
| `routing.executor.batchMax` | `4` | Most tasks dispatched in one batch. |
| `routing.executor.maxAttempts` | `3` | Counted attempts per task before exhausted work is parked. |
| `routing.executor.qaMaxRounds` | `3` | Automatic QA-round cap of a phase gate; further fixes need an inbox answer. |
| `routing.executor.integrationChecks` | `"auto"` | Extra checks run after each integration. The auto-detected checks always run (the `typecheck` and `test` scripts of `package.json`, and pytest when the project configures it); a list of commands is added to them, it never replaces them. `"auto"` adds nothing. Global override only. |
| `routing.executor.phaseSuite` | `"auto"` | Suite run at a phase gate. `auto`: the repository's tests affected by the phase's changed files (the full suite on a configuration change, more than 100 changed files or no phase base), and the full suite once before `land`; `full`: always the whole suite; `off` skips it; a list of `{ script, args }` runs those commands as given. Global override only. |
| `routing.executor.provision` | `"auto"` | How a slot worktree is provisioned. Global override only. |
| `routing.executor.python` | `"auto"` | The Python interpreter the executor's helpers use. Global override only. |
| `routing.executor.sharedContextChars` | `12000` | Characters of shared plan context given to each task. |
| `routing.executor.capacityCooldownMs` | `120000` | Cooldown of a model after a capacity error. |
| `routing.executor.capacityPauseMs` | `900000` | How long the executor pauses when every model is out of capacity. |
| `routing.executor.wakeDebounceMs` | `5000` | Debounce of the executor's wake-ups. |
| `routing.executor.circuitBreaker.failureRatio` | `0.4` | Failure ratio above which the circuit breaker opens, once `minAttempts` attempts were made (strictly `F > ratio·N`). |
| `routing.executor.circuitBreaker.minAttempts` | `5` | Attempts needed before the failure ratio counts. |
| `routing.executor.circuitBreaker.consecutiveFailures` | `3` | Consecutive failures that open the circuit breaker on their own. |

The resolved plan slots directory is checked when the plan is compiled and approved: on Windows an absolute drive path
on the repository's drive, on Linux and macOS an absolute path other than `/` without `//`, `*`, a `.` or `..` segment
or a control character; everywhere, neither inside nor an ancestor of the repository. A configured `slotsDir` is a root:
the executor appends `<planId>`, so plans never share the same plan directory. Leave `slotsDir` at `null` to use
`<repo drive>:\.omr-slots\<planId>` (Windows) or `<real home>/.omr-slots/<planId>` (Linux and macOS).

## Trust

Five keys decide where the executor writes and which commands, argument lists and interpreter it runs in your checkout:
`routing.executor.slotsDir`, `routing.executor.integrationChecks`, `routing.executor.phaseSuite`,
`routing.executor.provision` and `routing.executor.python`. They are honoured from the bundled `tiers.json` and the
**global** override only. In a project-local override they are dropped with a one-line notice
(`ignoring routing.executor.slotsDir from <path>: only the global override may set it`), because a repository you open
must not be able to make the plugin run its commands. The other `routing.executor.*` keys tune limits and modes and may
be set in either file, but a project-local override may only tighten them (amendment A-4.1-2): `approve` only to `ask`,
`land` only to `manual`, `crossPhase` only to `gate`, and the numeric budgets and circuit-breaker values only lower; a
looser value from a project file does not apply. The rule is spelled out in
[Trust: which file may set what](CONFIG_REFERENCE.md#trust-which-file-may-set-what).

## Unattended operation

The executor keeps independent work moving when one task needs help. `ESCALATE:` or an ambiguous child result parks
that task with a blocking question; exhausted retries or repeatedly unparsable QA output park it with a blocking
failure. Parking releases its slot and file leases, unless the slot's work could not be saved: then the parked task
keeps the slot, unreset and unreleased, and one blocking item names it until a save succeeds. Pending dependents become blocked (directly `dep-parked`,
transitively `dep-blocked`); unrelated tasks may still run. Answering the task's park item makes it ready again and
passes the answer into its next attempt's context. Dependents become ready only once their dependency edges are
satisfied, not merely because someone answered a question.

### Interrupted attempts

A `NEED MORE: budget` end resumes the same child session and attempt up to **2 times** (`BUDGET_RESUMES`), keeping its slot, leases and
branch. After those resumes it parks as `budget-cap`, rather than starting the work over in another session.
An interrupted, parked or lost attempt's uncommitted work is kept on `omr/<plan>/wip/<task>` and restored into the
next attempt on top of the integration head. If restoration conflicts, the task parks and the WIP ref is kept.
WIP refs are kept until the plan is purged; aborting a plan keeps them too.

Unsaved-slot holds survive restarts: gc and purge retry their saves and refuse with `E_PLAN_STATE` if saving still
fails. Purge waits up to 30 seconds for pending abort cleanup before refusing. A missing slot directory has nothing
left to save; an existing directory without `.git` is moved to `<executorHome>\quarantine\<plan>\<slot>-<ts>` and
gets one blocking item, never treated as clean. Pool gc also preserves uncommitted work unless explicitly marked saved.

Purge also refuses with `E_PLAN_STATE`, keeping the `omr/<planId>/` refs and the ledger, while the gc leaves a slot of
the plan behind (#187); the error names each slot and how to clear it, and the next purge collects the rest:
- A slot whose files are in use (`EBUSY`, a folder still present after removal): close the program that holds them,
  then purge again. Once the gc's unsaved-work check passed and it began deleting a slot, its marker says so
  (`removing`), and a later gc finishes what is left without that check.
- A folder git does not list as a worktree locked by the executor, or an unmarked entry (a folder or a file without a
  slot marker): the executor never deletes it. Check it for work you want to keep; if `git worktree list` shows it,
  run `git worktree unlock <path>` (when it is locked) and `git worktree remove --force <path>` (deleting only the
  folder leaves git's worktree entry, which the next gc refuses to drop); otherwise delete it. Then purge again.

A cap written in the plan does not reach the child: executor launches neutralise the task's own directive tokens,
including any explicit `CAP:`, and directive tokens in shared context are neutralised at compile time, so the shared
text stored in the ledger stays byte-identical at launch. Editing tasks receive the executor's own `CAP:12` instead,
placed first: it is the line right after `PLAN CONTEXT`, before the shared context and the task text. The router
honours the first cap token in a prompt, so the executor's line wins even over a plan token that neutralisation does
not catch, such as `CAP` and `:5` split across two lines. Tasks that do not edit get no cap line.

The plan base is the base branch tip at compile, resolved in the repository toplevel, not the plan directory's HEAD.
A detached toplevel HEAD is refused: check out the base branch before compiling. Approval re-reads that branch tip
and refuses a moved base with `E_STALE_BASE` (`base branch <b> moved <old>→<new> since compile; changed: <paths>;
commit the plan file before compile, then recompile`), before creating the integration branch or worktree. The message
names up to 10 paths of `git diff --name-only <old> <new>` (`(+<n> more)` for the rest; no list when that diff fails).
The usual cause is a plan file committed after compile: commit it first, then compile. The base is never moved for
you. Integration and CI worktrees start at the ledger's integration head; `ff-when-clean` landing is unchanged.

Use `/plan inbox` to see open items and `/plan answer <id> <text>` to answer them (or add `--plan <planId>`). Inbox ids
have a prefix and a plan-wide increasing number, for example `Q-1`:

| Kind | Prefix | Meaning |
|---|---|---|
| Question | `Q-` | A decision or clarification is needed. |
| Failure | `F-` | A task or executor operation needs intervention. |
| Usage limit | `U-` | Capacity/usage-limit intervention. |
| Landing | `L-` | Landing needs attention, or (info) landing left LFS pointer files in your checkout. |
| Flaky | `K-` | A flaky check, excluded from breaker samples. |
| QA cap | `R-` | QA hit its cap, or a finding was explicitly deferred. |
| Breaker | `B-` | A phase's circuit breaker opened. |

Raised inbox text is bounded to **4000 characters plus an ellipsis** when truncated. An identical open item (same
kind, task and bounded text) is not raised twice. The orchestrator answers only with the human's answer or with text
the plan already states; it must not invent approval or a decision.

Only `succeeded` and `failed` attempts consume `maxAttempts` (default **3**, integer range **1–6**). Capacity, lost
and interrupted outcomes do not. A fail or unverifiable verification verdict is a failure sample, as is a systemic
post-child commit failure (including missing git identity or no changes when writes were declared). Flaky attempts
are excluded from the breaker. Samples are rebuilt from the ledger, per phase, using only attempts ended after its
newest breaker item; answering that item does not reopen the old sample window.

The breaker has two independent rules (X11), where `N` is the sample count, `F` the number of failures and `C` the
trailing consecutive failures:

- Ratio: once `N ≥ minAttempts`, open only when **`F > ratio·N`**, not at equality (a floating-point epsilon protects
  the equality boundary).
- Consecutive: open when **`C ≥ n`**, where `n = consecutiveFailures`, regardless of `minAttempts`.

Defaults are `failureRatio = 0.4` (range **0.1–1**), `minAttempts = 5` and `consecutiveFailures = 3` (both integer
ranges **1–50**). Opening pauses that phase and creates one critical `B-` item; other independent phases are not
paused by that item. Answering it unpauses the phase only when no other open critical item belongs to that phase.

### Other automatic safety pauses

The circuit breaker is **not the only automatic stop**. G10 is recorded as **the circuit breaker plus these bounded
safety pauses, each with one inbox item**, rather than a claim that only breaker samples can stop work.
Whole-plan pauses stop new launches; they are distinct from parking one task or pausing one phase. Inspect the inbox
and exported ledger, fix the underlying cause, then explicitly `/plan resume <planId>`; answering a failure item alone
is not a whole-plan resume.

| Whole-plan reason (ledger) | Inbox item / what the owner sees |
|---|---|
| `launch-lost-streak:<taskId>` | One blocking `F-` item: `3 consecutive launches were lost before their child started (last: <taskId>, <reason>); the plan is paused, resume it once the cause is fixed`. Losses are counted per launch capture, not once for every parallel child lost under it. |
| `lost-streak:<taskId>` | One blocking `F-` item: `task <taskId> lost 3 consecutive attempts (<detail>); the plan is paused`. The consecutive details are `unrequested-interrupt` or `runner-error`, not counted verification failures. |
| `integration-resume-failed` | One critical `F-` item: `the integration queue of plan <planId> could not resume (<error>); the plan is paused, resume it once the cause is fixed`. An explicit resume retries the queue's resume. |
| `reconcile-failed` | One blocking `F-` item: `the restart recovery of plan <planId> could not classify its tasks (<error>); the plan is paused and no recovery step ran: resume it once the cause is fixed (the resume recovers it again)`. Nothing of the plan runs here until an explicit resume recovers it. |
| `activation-failed` | One critical `F-` item: `the activation of plan <planId> failed (<error>); the plan is paused and nothing runs, resume it once the cause is fixed (the resume activates it again)`. Nothing ticks the plan, because its recovery may be half done; an explicit resume runs the activation again. If the ledger refuses the pause too, the plan is detached and `status` shows `Not attached in this process` with both causes. |
| `reattach-failed` | No inbox item (the plan has no attachment to raise one): an adopt failed after the old attachment closed, and attaching the plan again for its previous orchestrator failed too. `status` shows `Not attached in this process: it could not be attached again after a failed adopt (<error>)`, and whether the plan was paused. A ledger a live holder owns is left to that holder, not paused. |
| `integration-bug` | One critical `F-` item: `Integration queue bug: a journal batch was rejected (<error>). The plan is paused and this queue has stopped: restart the executor (the new queue's resume() reconciles), then unpause.` An illegal ledger transition stops the queue; resume alone does not replace it. |
| `integration-infrastructure` | One critical `F-` item gives the operation/error, then `The plan is paused; unpause to retry.` Work stays queued, or the stalled integration entry stays open; the integration branch is not advanced unchecked. |
| `integration-lock-lost` | One critical `F-` item: `The repository lock for <repoKey> was lost (taken over or removed) while integration entry <entryId> was running; no further git write was made. The plan is paused; unpause to roll the entry back and retry.` The entry id is `(none)` when no entry was running. |
| `integration-branch-moved` | One critical `F-` item reports one of: `The integration branch ref refs/heads/<branch> does not exist (journaled head <head>). The plan is paused.`; `The integration branch <branch> is at <tip>, not at the journaled head <head>. The plan is paused.`; `The compare-and-swap of <branch> from <head> to <candidate> failed (<error>). The plan is paused.`; or, during resume, `The integration branch <branch> is at <tip>, not at the journaled head <head>, and no journaled fast-forward explains it. Integration is halted; nothing was changed.` A missing ref before fast-forward uses this reason too. |
| `ff-refused` | One critical `F-` item: `git merge --ff-only <candidate> was refused in the integration worktree (head <head>). The plan is paused; resume() rolls the entry back.` |
| `integration-branch-missing` | One critical `F-` item during resume: `The integration branch ref refs/heads/<branch> does not exist in <toplevel> (journaled head <head>). The plan's compile/start step (5.1) must create the integration branch and its integration worktree slot before integration can run. Integration is halted; nothing was changed.` |

Phase-suite and revert failures pause **only the affected phase**, with one critical `F-` item each. The QA cap also
pauses only its phase, with a critical `R-` item instead. Independent work may continue:

| Phase reason (ledger) | Inbox item / what the owner sees |
|---|---|
| `suite-unresolvable` | `The phase suite of <phaseId> cannot be resolved: <reason>. Phase <phaseId> is paused.` The configured suite cannot be run as resolved. |
| `suite-unattributed` | `Phase <phaseId> suite at <commit> failed (<ids>) and the failure is not attributable to a task of the phase: <why>. Phase <phaseId> is paused.` Missing base/parse/isolation evidence is not a guessed culprit. |
| `revert-conflict` | `Reverting <taskId> (<from>..<to>) for the phase <phaseId> suite failure conflicts at <at> in: <paths>. Phase <phaseId> is paused.` The item includes inspection commands labelled `never run by the executor`. |
| `revert-insufficient` | `Reverting <taskId> did not make the integration checks pass (<ids>). The branch is unchanged; phase <phaseId> is paused.` A failed revert check is not integrated. |
| `qa-cap` | Critical `R-` item: `phase <phaseId> QA round <round> of <max> still has blocking findings:` followed by finding lines (`<severity> <id>: <problem> [<files>]`). The phase gate is `awaiting-qa`. |

Unlike a breaker answer, answering these `F-` items does **not** clear the phase's pause flag, and `/plan resume`
resumes the whole plan, not individual phases. There is no general phase-unpause action. Preserve the export and
diagnose the failure; arrange owner-led recovery or a corrected recompiled plan, retaining integrated and WIP work.
Never clear the ledger flag by hand or run the conflict's inspection commands in the live integration worktree.

For `qa-cap`, the owner answers the `R-` item with `accept` (defer the remaining findings and pass the gate) or `fix`
(create another fix/re-review round). Either clears this phase's pause only when no other open critical item belongs
to the phase; round **999** offers only `accept`. See [QA loop](#qa-loop).

## QA loop

A phase QA task returns a JSON report. The parser uses the **last fenced `json` block** of the final answer, or the
whole answer if none exists. The top-level object has only `findings`; each finding has exactly `id`, `severity`,
`files`, `problem` and `fix` (no additional fields):

```json
{"findings":[{"id":"QA-1","severity":"major","files":["src/example.ts"],"problem":"Describe the defect","fix":"Describe the correction"}]}
```

An empty `findings` array is clean. Ids are 1–64 characters, start with a letter or digit, and otherwise contain only
letters, digits, `.`, `_` or `-`. `problem` is non-empty, `fix` may be empty, and `files` is an array of non-empty
strings (the array may be empty). Severities are `blocking`, `critical`, `major`, `minor` and `nit`.

`qaMaxRounds` defaults to **3** (integer range **1–8**). With another round available, rounds 1–2 fix every finding;
from round 3 only `blocking`, `critical` and `major` are fixed. Minor/nit findings then become closed informational
`R-` items with answer `deferred`. At the configured cap, minor/nit findings alone pass and are deferred; any blocking
severity instead pauses the phase with a critical `R-` item. `/plan answer <id> accept` accepts and records the
remaining findings as deferred, passing the gate; `fix` creates another fix/re-review round. Human-authorised `fix`
can extend beyond the configured cap, but round **999** offers only `accept`.

Findings with overlapping normalised repository-relative file paths are grouped into one fix task with the union of
those paths as its Writes. Absolute paths, empty paths and `..` segments are not usable file targets. Findings without
a usable file form a separate file-less group, which runs after the file-backed fixes and must request any lease it
needs. A round has at most **999** fix groups (overflow merges into the last file-backed group). Fix ids are
`<phaseId>.FIX<round>-<index>`; the next review is `<phaseId>.QA<round+1>` and depends on all fixes. A phase's
`<phaseId>.FIX` template supplies the fix route, verification and acceptance when present; otherwise fixes use
`implementer`, pinned `medium`, with required verification. Re-reviews retain the original review instructions and
previous findings without recursively duplicating prior review text.

The first unparsable QA result fails the attempt and counts toward retries; the second parks the task with a blocking
`F-` item. It never silently passes the gate.

## Recovery

At start the recovery service scans running and paused plans for this repository, then the runtime reconciles their
durable ledgers before scheduling. A plan from another repository is passive and read-only: this process does not
recover, resume or tick it, acquire its writer lock, change its writer epoch or rotate its journal. Status remains
available; mutate or adopt it from a session in its own repository. A live writer lock is not taken over.
When several plans could run, a running plan is chosen before a
paused one, then by plan id; the others stay passive rather than launching a second plan.

Recovery uses evidence, not a guess that an old child stopped. A recorded child must carry the matching launch header
(plan, task, attempt and nonce), and a slot marker must name that plan and task. A child is finished only when its
context ends with an explicit terminal `idle` entry **with an outcome**; `idle` alone is not completion. A live child
is adopted and rebound to its role, grant and slot work root. A missing or mismatching child is lost; orphans still
running for this plan are interrupted. A dispatched attempt with no child is requeued immediately.

A `running` child whose launching process is provably dead on the same host, and whose stored history shows no tool
call in flight, is requeued at once; a child stopped inside a tool, whose processes (for example a `router_run` test) can
outlive the host, gets the **60 s** liveness probation like any other unknown child.
Unknown liveness enters a **60 s** probation window, polled every **10 s**. A host event or changed context proves
life; an explicit terminal entry is processed as a result. A silent child past the deadline is interrupted before its
slot is reset and its attempt requeued as lost. If interruption fails **5 tries**, one blocking failure item is raised
and the task keeps waiting; the executor does not reset a slot a child might still be writing.

Completed or verifying tasks are reverified; verified tasks are re-enqueued; an integrating task resumes the serial
integration queue. The router's attempt trailer prevents recovery from making a duplicate commit. Gates, capacity
state, leases, blocked dependencies and missed breaker failures are rebuilt from durable state before the first tick.
Recovered verification/completion pipelines run outside that barrier and wait for any current router-tool context of the
owning root, requesting the launch gate's wake (awaiting the first router call, or no context) even with no ready producer.
The verification fallback after a restart remains [fail closed](#verification-of-plan-tasks), so a lost observation
can cost a counted attempt rather than grant an unchecked pass.

A server killed by a signal skips the hook that ends its verification process trees, so each plan-task verification
records its process trees at spawn, with their start, deadline and exit
(`<executor home>/verify-trees/<planId>/<taskId>#<n>.json`). Before recovered work runs, one sweep per activation
(bounded to 60 s, aborted when the plan closes) kills the trees whose server is dead, and only these processes. On
Windows: a recorded root still running whose creation time lies in its spawn window (and before the process now
holding the dead server's PID was created, and before the sweep's process snapshot), whose parent is the dead server
and whose command line names its command or the slot; and a child of a recorded root that exited, created before that
root's run ended (its exit, else its deadline plus the kill grace, and at most 5 s after the dead server's last journal
heartbeat: a journal with roots in flight has its modification time refreshed every 2 s) and naming the slot on its
command line; each with its tree. A tree is never found by following parent PIDs at kill time (`taskkill /T` does,
and a reused parent PID would lead it to an unrelated process): it is the snapshot's descendants, each created after
its parent, plus what they started since the snapshot (up to three rounds, each once those processes exited). Every
process is pinned by a handle, its start re-checked against the snapshot's record of it, and ended through that
handle, deepest first. Creation times are WMI's, with the UTC offset each one carries, so the hour a DST change repeats
does not shift them. The orphan sweep of a live run (what a timed-out or aborted verification left running after its
command exited) ends trees the same way, and one tree that fails does not stop the others (#246). The slot is matched
by the pool's path of the slot, whatever spelling (a junction, another case) the journal recorded. A server PID that still answers is judged by the creation time of the process holding it,
against the journal's roots: created before the earliest root it is the live server, and its trees are left alone;
created after every root it is a later owner of the PID, so the server is dead; created in between (a wall-clock
step) it cannot be told apart, so nothing is killed and the work parks. On POSIX: a recorded process group
whose leader has the start recorded at spawn (its `/proc` start ticks on Linux, its `ps` start on macOS, in whole
seconds); a leader whose start cannot be read parks the work. Any other process found where a recorded tree would be
(a later owner of a root's PID, a process not naming the slot, a child created after this server started while the dead
server's run could still start processes, or one naming the slot created after both while the root's PID is free or
held by a newer process, since a root may outlive its server; in a tree, a child not created after its parent, unless
it predates the root's recorded start and does not name the slot; a process whose start disagrees with the snapshot)
is reported, never killed. A kill that cannot be confirmed parks the
slot's recovered work as `verify-tree-alive` (counted as `recovered-work-parked`) with one blocking `F-` item naming
the PIDs; a journal that cannot be read, or that fails
validation (its slot is not the plan's, its name is not its attempt), parks its task and is kept. This parks work, it
does not pause the plan; `/plan resume` sweeps again (and nothing else) and closes the items of slots it finds clear.

`/plan adopt <planId>` explicitly transfers a running or paused plan when its owning session is gone. It never adopts
a plan awaiting approval. Recovery and adoption do not turn a compile/run request into approval.

## Windows notes

CI exercises the Windows executor in `test + coverage (node 22, windows-latest)`: typecheck and the full
default suite with coverage, without Windows e2e, on master pushes, manual runs and every pull request that
changes code: any file under `src/`, `test/` or `scripts/` except the opt-in smoke files
(`test/smoke/**/*.smoke.test.ts`), a top-level code file, or the gate's own definition (the full list is in
[CONTRIBUTING.md](../CONTRIBUTING.md#setup)). With that input, all coverage gates block, so
such a pull request blocks before the merge, a test-only one included. Pull requests without code changes (docs and
other non-code files) are Linux-only; there the `src/executor/` prefix and `src/verify/exec.ts` are warn-only in the
coverage gate.

- **Same drive, short root.** Keep slots on the repository's drive, outside every non-slot worktree; the default
  `<repo drive>:\.omr-slots\<planId>` is intentionally short. Configure a different root only in the global override.
  Moving slots to another drive is refused, not a way around checkout isolation.
- **pnpm store.** Each slot has its own `node_modules`; pnpm's content-addressed store may be shared. For efficient
  hard links keep that store on the slots' drive. Check `pnpm store path` in the intended environment and configure
  pnpm there if needed; the executor does not relocate its store. Auto provisioning uses a frozen lockfile and
  `--prefer-offline`, not a promise of offline installation: warm the store or provide registry access beforehand.
- **Python and uv.** Use a real Python installation (`py -3` by default on Windows, or global `routing.executor.python`),
  not the Microsoft Store stub. Installs target each slot's `.venv`. For uv on Windows, if `uv cache dir` reports a
  different drive and the step environment has no `UV_CACHE_DIR`, provisioning sets `UV_CACHE_DIR` to
  `<slots drive>:\.omr-cache\uv`; an existing value is preserved. Make that drive writable and leave room for caches.
- **Long paths and open handles.** Executor git commands set `core.longpaths=true`, but task-path expansion checks
  the slot's own `core.longpaths`: a rewritten path over 260 characters is refused when it is off. Prefer short
  repository/slot paths and enable long-path support in the tools you use; git's flag does not fix every package tool.
  For `EBUSY`/access-denied cleanup failures, close terminals, watchers and processes holding slot files (and check
  antivirus interference). Never delete a slot that a live or probationary child may still write.

## Linux notes

The executor runs on Linux on OpenCode v2 (#192), and on macOS ([macOS notes](#macos-notes)). The Linux test jobs run
the assembled-executor suites with the real pool, launcher and runtime, and a Linux executor end-to-end run
(`test/integration/e2e/executor-linux.e2e-check.test.ts`).

- **Slots root under the home directory.** The default root is `<real home>/.omr-slots` (the canonical home path, so a
  linked `$HOME` works), made private (mode 0700) and refused when another user owns it. A repository that is or
  contains the home directory has no default: set `routing.executor.slotsDir` in the global override. The package
  manager locks live in `$HOME/.cache/omr-executor/locks` (mode 0700), not under `XDG_CACHE_HOME`.
- **Per-slot installs.** As on Windows, each slot runs its own install: `node_modules` and `.venv` are never linked or
  copied from your checkout. pnpm and yarn launchers that link into a global install (`bin/yarn` to
  `lib/node_modules/yarn/bin/yarn.js`) and corepack under `<prefix>/lib/node_modules/corepack` are followed, and a
  JavaScript entry is run with node.
- **Python.** `python3` is tried first. On Debian and Ubuntu creating a slot's `.venv` needs the `python3-venv`
  package.
- **Letter case.** A mount that ignores letter case (exFAT/vfat, CIFS, ext4 with casefold) gets the executor home
  denied in every ASCII letter case too, as on macOS ([macOS notes](#macos-notes)) (#246). The rules that reach the
  home are kept, except where the volume's own folding can spell the home with characters that deny does not match: a
  rule below which a segment of the home holds `ss`, `st`, `ff`, `fi` or `fl` (ext4 casefold applies full case folding,
  so `ß` or a ligature such as `ﬁ` stands for two letters), `;` or `` ` `` (NFD singletons) is not granted, with one
  `roles:executor-home-case` warning, as is one reaching a home that is not ASCII or lying inside the home. The router
  asks each entry of the home's path below the highest rule that reaches it, a few lookups per registration. A segment
  that is not ASCII counts only when its volume folds, so a home on a case-sensitive ext4 volume gets nothing new.
- **WSL.** A repository on a Windows drive (its toplevel or its executor home below the WSL automount root, `/mnt/<drive>`
  or the `[automount] root` of `/etc/wsl.conf`) is refused at start: `the repository is on a Windows drive (<path> is
  below the WSL automount root <root>); run the plan executor from Windows`. The Windows host may run its own executor on
  that repository and executor home, and its locks cannot tell the two hosts apart (WSL shares the Windows host name);
  DrvFs also ignores letter case and keeps no POSIX modes. Run the executor from Windows for such a repository, or work
  in a Linux-side clone. A slots root on a Windows drive (a configured `routing.executor.slotsDir`, or the default, as
  written or through a link) is refused the same way: `the executor slots root is on a Windows drive (…)`. An
  `/etc/wsl.conf` whose `[automount] root` is not a local absolute path refuses every repository (fail closed). Role
  agents still get the executor home denied, as on Windows.

## macOS notes

The executor runs on macOS on OpenCode v2 (#192). macOS support is not exercised in CI: no CI job runs on macOS, so
the darwin paths are covered only by seam tests that run on Windows and Linux. The darwin-only tests (the
assembled-executor suites, the executor end-to-end run `test/integration/e2e/executor-linux.e2e-check.test.ts`, and
the real `ps` and process-group checks) run only when `npm test` runs on a Mac. Reports from real Macs are welcome:
please open an issue with the macOS version, the filesystem (APFS, case-sensitive or not) and the output.

- **Slots root and `/private`.** As on Linux, the default root is `<real home>/.omr-slots` (the canonical home path),
  made private (mode 0700) and refused when another user owns it, and the package manager locks live in
  `$HOME/.cache/omr-executor/locks` (mode 0700). `/tmp` and `/var` are links to `/private/tmp` and `/private/var`: a
  configured `routing.executor.slotsDir` must be its own real path, so write `/private/tmp/…` (or use a path under your
  home), never `/tmp/…`.
- **Letter case.** APFS and HFS+ ignore letter case by default, but the host matches `external_directory` rules
  case-sensitively, so a spelling such as `…/.GIT/omr-executor` would miss the executor home's deny. When an entry of
  the home's path below the highest rule that reaches it can be spelled in another case, the home is also denied in
  every letter case: a second deny with each ASCII letter written as `?`. Every allow is kept: the worktrees,
  `routing.workRoots`, `routing.repoParents` and approved repositories. The router asks each entry (or its nearest
  existing parent) again with its letter case swapped; a name the directory does not list as its own folds, and a lookup
  that cannot tell counts as folding. Only when the home's path is not ASCII (another Unicode spelling is not covered),
  a segment of it below a rule holds `;` or `` ` `` (#246: an NFD singleton spells each with another character), or a
  rule lies inside the home, are the rules that reach it not granted, and one warning (`roles:executor-home-case`)
  names them. Known limit: a full case fold (`ß` for `ss`, a ligature for `fi`) is not handled on macOS, where
  withholding for it would withhold most rules. On a case-sensitive volume nothing is added.
- **Verification process trees.** macOS has no `/proc`: each verification root's start is filled in asynchronously
  after spawn from `/bin/ps` (`lstart`, in the C locale and UTC, whole seconds). `ps` runs once the spawn hook
  returned, never inside it (#246): the root is journaled without a start first, and the start is written only while
  the root has not exited and when `ps` shows it leading its recorded process group. A root whose start was never
  written parks like one whose start `ps` could not read. After a restart the sweep (which runs `ps` asynchronously)
  kills a dead server's process group only when its leader shows that start. A leader that started earlier than that
  is no later owner of the group id: the work parks. When `ps` cannot run or prints no start, for a group's leader or for the
  process holding a live server pid, the slot's recovered work parks as `verify-tree-alive` (fail closed); a server pid
  `ps` knows no process of is a dead server.
- **Per-slot installs and Homebrew.** Each slot runs its own install, as on Linux. Homebrew's prefixes (`/opt/homebrew`
  on Apple silicon, `/usr/local` on Intel) are read like any other: a `bin/node` that links into the Cellar, corepack
  under `<prefix>/lib/node_modules/corepack` or beside node's real path, and launchers that link to a `.js` or `.cjs`
  entry. A launcher that is a shell script is not run as a node script: enable corepack or set
  `routing.executor.provision`.
- **Python.** `python3` is tried first, as found on `PATH`. `/usr/bin/python3` is a stub until the Xcode Command Line
  Tools are installed (`xcode-select --install`), and a failed venv step says so. Put a Homebrew or python.org Python
  first on `PATH`, or set `routing.executor.python`.

## Troubleshooting

Start with `/plan status <planId>` and `/plan inbox --plan <planId>`, then `router_plan action=export planId=<planId>`
for durable evidence. Do not repair the journal or markers by hand.

| Symptom | Next step |
|---|---|
| Executor unavailable | Use the exact reason in [Assembly and lifecycle](#assembly-and-lifecycle); roles mode must be selected at start. |
| `awaiting-approval` or `awaiting-residue` | Review and approve that plan, or have the orchestrator merge the architect's residue JSON. Neither status is a running plan. |
| Ready work does not launch | Inspect paused phases, dependencies, lease holders, provider capacity and inbox items. `router_plan action=ready planId=<planId>` is a readiness view, not proof that a physical slot is available. |
| Stale launch-context notice | Make a root `router_plan action=status` call in the owning session to supply a fresh tool context. Repeated status polling or sleeps are not scheduling. |
| `E_LOCK_HELD`: another process holds the plan's writer lock | Another OpenCode process runs the plan; `status` and `export` still read it. The owner's `abort` is not refused for this: it writes `abort.request` and the holder aborts on its next heartbeat (~10 s); see `abort` under the `router_plan` tool. An abort still gets `E_LOCK_HELD` only when the holder cannot be asked now (a takeover or removal of the plan is in progress, or the holder stopped beating and this call cannot take it over): call `abort` again shortly. Once the holder is dead, the repeated `abort` takes the plan over, honours the pending request and answers `aborted`. A holder that runs an older router never reads the request: nothing happens until that process is stopped. For any other action, retry later or, once that process is gone, `adopt` a running or paused plan; a plan awaiting approval is never adopted. Do not delete the lock file. |
| `E_PROVISION` | Read the manager/slot and error tail. Commit the correct root manifest and lockfile, install the manager outside the work root on absolute PATH entries, or set a trusted global provision/interpreter override. Do not share another checkout's dependencies. |
| Lease refusal / contaminated run | Wait for the named holder or answer the parked task's inbox item once the conflict is resolved; repeating the same tool call does not release a lease. |
| Failed or unverifiable task | Inspect the verification/commit failure and attempt count; fix the cause before exhausting retries or answering a breaker. Missing git identity and a declared writer with no diff are failures, not successful no-ops. |
| Plan paused: `launch-lost-streak:<taskId>`; blocking `F-` says launches were lost before their child started | Fix the launch/context/host cause named by the item, then `/plan resume <planId>` to retry with the streak reset. Do not repeatedly poll or relaunch against the same fault. |
| Plan paused: `lost-streak:<taskId>`; blocking `F-` names consecutive lost attempts | Inspect the child's `unrequested-interrupt` / `runner-error` evidence; fix the runner or interruption cause before explicitly resuming. These uncounted losses are not a verification pass. |
| Plan paused: `integration-resume-failed`; critical `F-` says the queue could not resume | Preserve the export and error; fix the resume failure, then `/plan resume <planId>` to retry queue reconciliation. Do not edit the journal to bypass it. |
| Plan paused: `reconcile-failed`; blocking `F-` says the restart recovery could not classify its tasks | Fix the named cause (for example an unreadable slots folder or slot marker), then `/plan resume <planId>`: the resume runs the recovery again, and pauses the plan again if it still fails. |
| Plan paused: `activation-failed`; critical `F-` names the error that stopped the activation | Fix the named cause (for example an unwritable ledger or a refused queue), then `/plan resume <planId>`: the resume runs the activation again. If `status` says `Not attached in this process`, the ledger refused the pause as well: fix the disk, then any plan action or `/plan resume <planId>` attaches the plan again. |
| Plan paused: `reattach-failed`; `status` says `Not attached in this process: it could not be attached again after a failed adopt` | Fix the named error, then `/plan adopt <planId>` or `/plan resume <planId>` from the owning session attaches the plan again. |
| Plan paused: `integration-bug`; critical `F-` says a journal batch was rejected and the queue stopped | Preserve the rejected-batch error/export, fix the defect, **restart the executor**, then explicitly resume. The new queue reconciles; an inbox answer or resume alone cannot revive the stopped queue. |
| Plan paused: `integration-infrastructure`; critical `F-` ends with `unpause to retry` | Fix the named repository-lock, git-access or check-execution problem, then `/plan resume <planId>`. Queued/open work is retained; never force integration past unrun checks. |
| Plan paused: `integration-lock-lost`; critical `F-` says the repository lock was `lost (taken over or removed)` and no further git write was made | Preserve the export and identify the competing writer or lock removal. Wait for legitimate ownership to be released; do not delete another holder's lock. Once the cause is fixed, `/plan resume <planId>` reacquires the lock and rolls the entry back for retry. |
| Plan paused: `integration-branch-moved`; critical `F-` says the ref `does not exist`, is `not at the journaled head`, the `compare-and-swap` failed, or `no journaled fast-forward explains it` | Preserve the export, actual ref tip, journaled head and error; investigate external ref changes/deletion or the compare-and-swap failure. Arrange owner-led recovery or a corrected recompiled plan before explicitly resuming. Do not force-reset the integration branch or edit the ledger to bypass the mismatch. |
| Plan paused: `ff-refused`; critical `F-` says `git merge --ff-only <candidate> was refused in the integration worktree (head <head>)` | Preserve the export and diagnose the git refusal against the recorded candidate/head. Fix the cause, then `/plan resume <planId>` rolls the entry back. Do not force a merge or rewrite published integration history. |
| Plan paused: `integration-branch-missing`; critical `F-` says the ref does not exist and the `compile/start step (5.1) must create the integration branch and its integration worktree slot` | Preserve the export and journaled head; diagnose missing startup resources. Arrange owner-led recovery or a corrected recompiled plan that creates the branch and integration slot before retrying. Repeated resume cannot create them; do not fabricate refs or journal entries by hand. |
| Phase paused: `suite-unresolvable` or `suite-unattributed`; critical `F-` explains unresolved checks or unattributable failures | Preserve suite/base evidence; correct the configuration or attribution problem. Arrange owner-led recovery/recompilation if needed: answering `F-` or resuming the whole plan does not unpause this phase. |
| Phase paused: `revert-conflict`; critical `F-` lists paths and inspection commands | Inspect the exported range/conflict in a separate scratch worktree, never the live integration tree. Resolve the underlying conflict through owner-led recovery or a corrected plan; do not assume an inbox answer unpauses the phase. |
| Phase paused: `revert-insufficient`; critical `F-` says checks still fail and the branch is unchanged | Diagnose the remaining failing ids/tests before owner-led recovery or recompilation. Do not force the failed revert into integration or manually clear the phase flag. |
| Phase paused: `qa-cap`; gate `awaiting-qa`, critical `R-` says `phase <phaseId> QA round <round> of <max> still has blocking findings:` | Review the listed findings, then `/plan answer --plan <planId> <id> accept` to defer them and pass, or `fix` for another fix/re-review round (only `accept` at round 999). This clears the phase pause only if no other open critical item belongs to the phase; `/plan resume` is not the cap decision. |
| Quiet `running` child after restart | D16 uses launcher liveness plus stored tool history: a provably dead same-host launcher with no tool in flight requeues immediately. An open tool call keeps the 60 s probation because its process tree may survive; do not reset its slot yourself. |
| Recovery or re-verification cannot progress | Supply a fresh context with a root `router_plan action=status` call in the owning session; recovered verification waits without spending grader retries. If the owning session is gone, the owner runs `router_plan action=adopt` from their session so the plan gets a live root. If it still cannot progress, preserve the export and host error evidence; never force a task to passed. |
| Recovered work parked as `verify-tree-alive`; blocking `F-` says a dead server's verification in a slot `may still be running` and names PIDs | Check those PIDs; end the ones that run the slot's checks (or let them exit), then `/plan resume <planId>`: the resume sweeps again and admits the work once nothing is left. PIDs the item lists as started after the dead server's run could still start processes may be your own (an editor or a shell on the slot): check them before ending them, and so for the PIDs it lists apart as started after this server started (they may be the dead server's run or your own). When it says the process holding the server's PID `may be the live server` (its creation time lies between the journal's roots, a wall-clock step), check that PID: while it is a running opencode server, its processes are its own; once it has exited, resume. Under Constrained Language Mode the Windows sweep cannot run, so end them yourself first. Do not delete the journal file to skip the sweep; only a refused journal (next row) is removed by hand. |
| Recovered work parked as `verify-tree-alive`; blocking `F-` says a verification process journal `could not be swept` because it `was refused` | The journal failed validation (its slot is not the plan's slot, its file name is not its attempt, or its server started after its own roots), so the sweep killed nothing and never will act on it. Check it: open the file the item names under `<executor home>/verify-trees/<planId>/` and end any process it lists that still runs the slot's checks. Then remove that file and `/plan resume <planId>`. A journal recorded on another platform is reported, not parked; leave it to a sweep on that platform. |
| Landing or GC refused | Clean/resolve the owner's checkout without discarding work; landing is fast-forward only. GC requires a finished, non-live plan; paused plans deliberately retain slots. |

## Metrics and observations

`/plan status` shows launch/wake counts and accumulated `idle-with-ready` milliseconds for the attached runtime; it is
not a historical performance report. Export the ledger for durable `metric` events: `launch`, `wake`, `capacity`,
`context-age`, `counter` and `idle-with-ready`. Capacity reductions/pauses explain throttling; a context-age notice
explains why a fresh root tool call is needed. Dispatch durations (`timings.jsonl`) and orchestrator cache tokens
(`turns.jsonl`) live in the outcome store; `npm run routing:stats` in a clone summarizes them. Scope by run/session and
time, since the default store may also contain other sessions. No timing row is proof of a verification pass.

**Opt-in v2 observations** add diagnostic JSONL, not a routing setting. Before starting OpenCode v2, set
`MODEL_ROUTER_V2_OBSERVATIONS` to an **existing, writable directory**. The adapter writes `<pid>-<file-id>.jsonl` per
setup; it does not create the directory, and absent/unopenable paths leave observations off. v1 never activates it.
Collect every file after graceful adapter disposal; keep streams separate. A usable stream has contiguous `seq`
from 1, a final `kind: "end"` seal and `dropped=failed=0`. A crash without a seal, gaps, overflow or writer faults are
**unknown evidence, not a pass**. Streams are capped at 50,000 events / 16 MiB; large metric-only ledger snapshots can
exhaust that cap. Native arguments use stream-local HMAC fingerprints, not raw prompt/path/credential values.
Scheduler, completion-effect and service rows allow offline correlation; effect rows record invocations, not proof
that the invoked operation succeeded.

### Reading G8

The throughput smoke reconstructs and records these values; they are **not fields on the status board**:

- `bound = 1.3 × max(CP_eff, W_auth/p, ΣI_service)`, with authored work `W_auth`, configured parallelism `p` and
  `CP_eff` from the **pre-run dependency graph**, including phase gates and attributable intrinsic verification,
  integration and phase-suite service. Raw CP/ΣI remain diagnostics. Queueing, resource waits, launch/preparation,
  cold initialization, idle and driver holds never enlarge a denominator term. Shared-batch service is assigned in
  full to each member (an antichain) but counted once in serial integration's service union.
- **`g8Ratio = makespan/bound`**, and **`g8BoundMet = makespan <= bound`**: the bound is met iff **`g8Ratio <= 1.0`**.
  A ratio above 1 means the measured bound was missed, not that another 1.3 multiplier is allowed. Under owner amendment
  **A-6.1-2**, this bound is measured and disclosed, **not a Phase 6.1 acceptance gate**. `service-unattributed` grading
  is recognized evidence at zero intrinsic credit, so the computed bound is conservative; missing/malformed service
  evidence still fails closed.
- **Idle ceiling: 10,000 ms per predicate-A episode**, still asserted independently of the makespan metric. Predicate A
  means a running plan, an idle orchestrator and at least one durably ready automatic task with satisfied
  dependencies/phase admission and observed provider capacity, with no successful launch inside the episode. It does
  not require an already prepared physical slot; slot waits do not shorten the episode. Ledger idle
  fragments and the status total alone cannot prove completeness: use independent scheduler/slot observations and
  correlate `idle-close` creation with the ledger. Missing facts remain unknown, not assumed eligible or idle-free.

The [Phase 6.1 report](qa/critical-path-execution/phase-6.1.md) records evidence and limitations. Under **A-6.1-3**, the
remaining `unmeasured` subcases need a real-use soak, not new synthetic smoke cases: at least **5 working days** with
observations enabled on real plans, analysed offline by `scripts/soak-analyze.mjs` (`npm run soak:analyze`,
**Node >= 22.13** required). Each observable criterion
(G1, G2, G6, G8, G9) needs at least **3 observed occurrences and zero violations**. Unobserved criteria (expected G3,
G11) are disclosed gaps in the Phase 6.2 PR alongside G13 and G8's bound; G5 stays with 2.3 and G12's full matrix with
6.2. G13 was waived by owner decision on 2026-11-20 rather than re-run; this soak, still pending (#140), is the
evidence accepted in its place. The owner may change the soak criteria; absence of evidence is never a pass.

## Measured on its own implementation

These **G13 time windows** come from the [dogfood record](qa/critical-path-execution/dogfood.md), including its
post-freeze DF-2 summary. They distinguish using the router for delegation from running a plan through the executor.
Commit-window wall-clock and scripted fixture makespan are not interchangeable.

- **Before DF-1 — `cpx/df0` = `b716ee9`, 2026-10-10 18:55 → 2026-10-12.** Phases 0.P–2.4 used orchestrated
  dispatches, not the plan executor. The record gives first/last phase commits (local UTC−3), including an owner
  shutdown from 2026-10-11 ≈11:30 to 2026-10-12 ≈08:00. There were **0 background dispatches**; all ran in the
  foreground, so the forced-foreground share is not meaningful. The shared outcome store reported **452 routed
  dispatches / 114 orchestrator resumes**, an **upper bound**, not this plan's isolated count. Cache/duration telemetry
  was unavailable and idle-with-ready was not reconstructible. No deviations recorded; this is the pre-feature
  baseline, not executor completion evidence.
- **After DF-1 — `cpx/df1` = `226d967`, loaded 2026-10-12 12:03:38 UTC−3.** Router self-checks ran
  **12:04–12:25**, with follow-ups to **12:40**; pdf1-1 fixes were orchestrated, not an executor plan. Background,
  held-result sequencing and cleanup passed; leases were partial and router cache telemetry was not measurable.
  The shared store counted **11 dispatches, 7 belonging to these probes**. Host-DB cache evidence only: first
  **39 steps**, p50 **0.964**, weighted **0.853**, not the missing router turn metric. Deviations included denied
  graders, false PASS tags, stale resumed results, missing turn rows, false restart settlements, a cross-plugin cache
  breakpoint fault and isolation probes. **DF-1 remained open**, with foreground resumes and foreground-or-checked
  producers as binding workarounds; their aggregate forced-foreground share was **not measured**.
- **After DF-1.1 — `cpx/df1.1` = `9fa7607`, loaded 2026-10-12 16:06:54 UTC−3.** Lease re-probes passed,
  including the delivered contamination annotation; telemetry appeared, but cache p50 was **7.1%** (p10 **4.9%**,
  **13 turns**) and failed the probe's **0.5** threshold. Duplicate/restarting rows over-counted turns; the live
  cross-plugin cache fix was still absent and background graders were still denied. The foreground workaround stayed;
  forced-foreground share was **not measured**, and no executor makespan was recorded. **STOP at 2026-10-12 19:17Z**:
  the owner's background service ran this plan's sessions on the base build (DF-1.1-3), affecting Phase 3.1 children
  and the other implementation. This window cannot establish continuous DF-build use or clean isolation. The owner
  chose separate data/state directories; the fresh isolated DF-1.1 self-check passed at **18:22 UTC−3**, run `c39fd4cd`.
- **After DF-1.2 — `cpx/df1.2` = `92f09d1`, hot-loaded 2026-10-12 23:02:16Z.** pdf1-2 shipped background
  caller-agent propagation and turn-recorder fixes. In the same 2.0.26 run `c39fd4cd`, the config reloaded without an
  owner restart, once per location; in-flight 3.2.6b `ses_ecddf6e4affeIYzoSyo9Cyj5Nk` vanished from the list and
  was resumed (**DF-1.2-1**). The handover still owed the live grader re-probe. Hub writers remained serialized
  across worktrees pending DF-1.1-4's fix. This was orchestrator-managed work, not an executor plan; aggregate
  dispatch counts, forced-foreground share, cache, duration and idle metrics are **not measured**. Next switch:
  **2026-10-13 04:59Z**.
- **After DF-1.3 — `cpx/df1.3` = `1893d42`, hot-loaded 2026-10-13 04:59Z.** Run `c39fd4cd` loaded the
  router twice, once per location, without a restart. pdf1-3 fixed DF-1.1-4's cross-worktree lease collisions:
  ordinary holders are per checkout; plan-task holders remain repository-wide. Work through Phase 5.1 remained
  orchestrator-managed until the DF-2 switch, self-checked at **≈19:50Z**. Aggregate dispatch counts, forced-foreground
  share, cache, duration and idle metrics are **not measured**; no cache-probe pass is inferred.
- **Under DF-2 — `cpx/df2` = `f3af7c7`, executor attempt, then owner fallback.** On **2026-10-13 ≈19:50Z**,
  run `79d6febf` passed the 2.0.26 build self-check; a pre-restart handle survived but returned `unverifiable`, not
  a verified pass. Whole-plan compile: **180 tasks / 20 phases / 368 edges / 69 manual**, zero cycles; the draft
  was aborted/purged. The one-edge dry-run delta (**DF-2-1**) was explained/accepted; the shared git executor home
  (**DF-2-2**) was disclosed to the owner; child smoke checks needed the orchestrator (**DF-2-3**). On
  **2026-10-13** (UTC−3), Phase 6.1 approval at
  **16:57:46.8596402** described **9 tasks / 17 edges / work 41m / CP 34m / width 2**; first launches were at
  **17:04:00.1603405**. Work-loss resets and budget thrashing (**DF-2-4**) forced a pause at **17:26:29.9108549**;
  missing launch cap/budget **DF-2-5**, stale base **DF-2-6** and orchestrator-shell
  criteria **DF-2-7** also required pdf2-1. Restart recovery was observed
  **paused, 3/9**, not completed. At **21:29:48.2039134** the owner chose normal-phase execution in `cpx/p61`;
  the executor plan was aborted/purged and salvaged work was applied outside its integration chain. No completed
  repository-plan makespan or maximum successful retained-context age is recorded; forced-foreground share is
  **not measured**. pdf2-1's fixes later merged into `cpx/main` as `992816b`, not a `df2.1` dogfood switch or re-run;
  its related N-2 slot-safety finding was carried to 6.2. The dogfood record lists each fault's disposition and caveats.
  The later **scripted executor fixtures**, not the repository plan, passed runs **24–26** on code `2b2cb58`:
  suite wall-clock **~1839 / ~1738 / ~1854 s**, respectively, each **32 passed / 9 documented `unmeasured` skips**.
  Run 26 was 6.1.4's clean detached checkout at `9b8593f`. Across those runs, **g8Ratio 1.35–1.54** missed the
  **≤1.0** target (measured/disclosed under A-6.1-2); max idle reached **9.4 s** against the unchanged **10 s** ceiling.
  Per-fixture values are in [ADR 0007](adr/0007-critical-path-execution.md#measured-results--2026-10-16).

**Rollback record:** the handover records DF-1.1 → DF-1 (drain holds, change the config entry, relaunch), DF-1.2 →
DF-1.1 (`opencode.json.df1.1.bak`, hot), DF-1.3 → DF-1.2 (`opencode.json.df1.2.bak`, hot), and DF-2 → DF-1.3
(`opencode.json.df1.3.bak`, restart). These are rollback paths, not recorded executed config rollbacks. Isolation
recovery stayed on DF-1.1; the later DF-2 abort/purge changed execution method, not proof of a plugin rollback.

**§0.13 incidents (not clean-isolation passes):** **DF-1-1** included the orchestrator reading
`D:\git\opencode-model-router\.opencode` modification times **once**, after the host booted that off-limits location;
the router also ran a read-only startup worktree listing there (skipped outside `routing.workRoots` by pdf1-1; that
skip was reverted by G-12 in Phase 6.2 because it dropped existing worktrees, so the read-only listing runs again, now
with guarded git). **DF-1.1-3** was the owner's
OpenCode 2.0.27 background service, run `6d23db21`, draining/rebinding this plan's sessions using the base router
`file:///D:/git/opencode-model-router/server.ts`, alternating with DF-1.1 run `59ec52b7`. This affected the other
implementation; it was not an intentional rollback. The [dogfood incident record](qa/critical-path-execution/dogfood.md#013-incidents)
preserves the evidence and isolation recovery without erasing either incident.

**G13: WAIVED (owner decision, 2026-11-20).** G13 was not met: Phase 6.1 did not run through compile → launch →
verify → integrate → phase suite → QA loop → fast-forward into `cpx/main` end to end; the owner selected the fallback
after DF-2 faults. The §0.13 incidents also defeat the untouched-checkout and continuous-build-use claims;
forced-foreground share is not measured. These deviations and missing aggregates are not silently treated as passes.
Later fixes and green scripted fixtures do not retroactively complete that dogfood run. The owner waived G13 rather
than re-running it: the A-6.1-3 real-use soak is the accepted evidence. That soak remains pending (#140), narrowed by
A-6.1-6 to observable subcases; structurally unobservable G6/G9 subcases and G3/G11 are declared gaps, not passes.
G13 and G8's missed bound were disclosed in Phase 6.2.

## Owner checklist for the next real plan

- [ ] Start in the intended git repository on OpenCode v2 with roles selected at start, enforced leases and an available
  verifier; review global command/provision overrides. Keep `approve: "ask"` unless unattended approval is intentional.
- [ ] Commit root manifests/lockfiles, check tools and cache access, choose a short same-drive slots root, and establish
  clean baseline checks. Do not depend on untracked inputs or another checkout's `node_modules`/`.venv`.
- [ ] Give tasks stable ids, explicit dependencies, accurate `Writes:` and acceptance blocks; distinguish manual,
  preflight and QA work. Use edit-capable routes for writers and keep independent writes disjoint where possible.
- [ ] Enable observations in an existing directory before startup, record the host/build/config and plan scope, and
  preserve all streams for the real-use soak. Arrange graceful collection; truncated evidence cannot establish a pass.
- [ ] Run `/plan run <path>`; review counts, residue, dependencies, manual tasks and estimates before approving that
  specific plan. Let the executor own the plan file, task slots and ledger while it runs.
- [ ] Watch status/inbox at decision points, supply actual human answers, report manual work via `action=done`, and
  refresh context on a stale-context wake. Do not poll/sleep, invent approval or bypass a failed verification.
- [ ] After completion, export the ledger and collect observations/metrics, inspect the integration result and request
  landing only into a clean checkout. Resolve dirty/diverged branches without force-resetting them; collect slots only
  once children and integration work have settled.
- [ ] Record outcomes, idle episodes, G8 bound/ratio and evidence gaps separately from pass claims. For the soak, retain
  the working-day window and occurrence/violation counts; carry unobserved criteria to owner review. G13 is waived
  (owner decision, 2026-11-20); the soak is the evidence accepted in its place.
