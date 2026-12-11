# Router goal (`/router-goal`, OpenCode v2)

`/router-goal <objective>` keeps a root session working toward an objective until two independent gates agree that it is met:
first the project's **hard gate** (the router's deterministic `testsPass` check on the files changed since the goal started),
then a **grader** on another model than the session's. Each time the session stops, the router runs one round of these checks.
A failing round posts what is missing and resumes the session; a finished, blocked or paused goal posts a notice and leaves the
session idle.

The feature is **OpenCode v2 only**. On OpenCode v1 the command is not registered and nothing changes (v1 is in its sunset,
[ADR 0009](adr/0009-opencode-v1-sunset.md)).

## Commands

| Command | What it does |
|---|---|
| `/router-goal <objective>` | Starts a goal in this session (it replaces a previous one) and submits the objective to the session |
| `/router-goal` or `/router-goal status` | Shows the goal: status, round, stalls, active time, tokens and cost used, the last hard gate and grader results, and what to do next |
| `/router-goal pause` | Pauses the goal; the session stops being resumed |
| `/router-goal resume` | Makes a paused or blocked goal active again and submits the objective; a blocked or complete goal starts a new budget (rounds, stalls, time, tokens, cost) |
| `/router-goal clear` | Removes the goal |

Answers are transcript notices (`Model router goal`) that do not resume the session. Only a start and a resume submit a prompt.

A goal is refused when:

- the session is a child session (subagent); goals run in root sessions only;
- the host's built-in `/goal` is active in the session (see [Exclusivity](#exclusivity-with-the-built-in-goal));
- no independent grader exists (see [The grader](#the-grader));
- the session directory has no git commit to measure the changes against;
- router verification is disabled: `enforcement.verify.require: "never"`, or `router_verify` is not registered;
- the host is older than OpenCode 2.2.1, refuses the `experimental.idle` hook, or has no plugin storage (`ctx.storage`): every
  `/router-goal` answers `router goal needs OpenCode ≥ 2.2.1 (experimental.idle)`. The goal's state lives in plugin storage, so
  a host without it is unsupported for the same reason.

A user-defined `/router-goal` command is kept, as a user-defined `/plan` is: the router logs one warning and does not register
its own.

## A round

A round runs from the host's `experimental.idle` hook, when the session finishes its model work and has nothing queued. It is
skipped while the session's own background work (a shell or subagent it started) still runs, while an executor plan of the
session is live, and in child sessions. In order:

1. **Caps.** A goal that reached a cap is blocked.
2. **Built-in `/goal`.** A goal is blocked while the host's own `/goal` is active in the session (see
   [Exclusivity with the built-in `/goal`](#exclusivity-with-the-built-in-goal)).
3. **Hard gate.** On a fail the round posts the failures and resumes the session. When the gate cannot run (no test command
   allowed, the verification slot busy, a timeout, a git failure) the goal is **paused** with the reason, never passed. A busy
   verification slot pauses the goal too: the round does not wait or retry, and the goal stays paused until `/router-goal resume`.
4. **Grader**, only after a hard-gate pass. "Done" completes the goal; "not done" posts what is missing and resumes the session.

The session stays busy, and interruptible, while a round runs. An interrupt pauses the goal.

`routing.continuation.budget` ([ROLES.md](./ROLES.md#continuing-a-budget-stop)) is a different mechanism from the goal's rounds, which act on the session's own turns: it continues one delegated role child, once, before that child's verdict.

### The end notice starts one more model turn

When a round ends the goal (complete, blocked, paused), it stores the end state and then posts the end notice with
`resume: false`, from inside the `experimental.idle` hook. The host (OpenCode 2.4.6) steers that notice into the run, and it starts
**one more model turn** in which the model answers the notice. The goal does not count this turn: it is no round, it runs no hard
gate or grader, and its tokens are not added to the goal's usage, because the goal is no longer active. After a token-cap stop,
this turn spends tokens past the cap (see [Token budget](#token-budget)). Release 2.15.2 behaves the same way. A continuation
(`resume: true`) resumes the session by design and is not affected.

### The hard gate

When the goal starts, the router records the session directory's `HEAD` commit as the goal's base ref. Each round:

- the changed paths are the tracked changes between the base ref and the working tree (`git diff --name-status -M <base>`)
  plus the untracked files that are not ignored;
- these paths feed **one deterministic `testsPass` run** of the router's verification engine, the same engine as
  `router_verify`: the configured test command, its allowlist, `enforcement.verify.testScope` (affected tests by default), the
  verification slot and the gate budget (`gateBudgetMs`);
- any failing affected test fails the gate, also one that failed before the goal started: the goal wants green tests, so the
  engine's "pre-existing failure" attribution does not apply and no reference run is made. A collection error, or a non-zero
  exit without a complete result, fails too;
- green affected tests, or no test affected by the change, pass;
- no file changed since the base ref passes the gate without running tests; the grader still judges, and an unchanged change set
  counts as a stall.

A digest of the changed files is kept per round: the same digest as the round before means no progress. Building it is bounded
and never blocks:

- only regular files are opened (a FIFO, device or socket is hashed by its kind, a symlink by its target string, never followed);
- a file swapped after it was examined is caught at the open: the open refuses a symlink and does not wait on a FIFO (on
  Windows, which lacks those open flags, a symlink is followed), and only what the open file shows is a regular file within the
  limits is read; the file is always closed;
- a file over 8 MiB is hashed by its size and modification time instead of its content;
- a round reads at most 64 MiB in total; a file that no longer fits is hashed by its size and modification time;
- at most 2000 changed files are opened; the rest contribute their path, status, size and modification time, and their count;
- the reads honour the round's abort (pause, clear, interrupt, unload).

The goal's base ref is a commit id (40 or 64 hex characters); a stored state with anything else loads as absent, with a warning.

### The grader

The grader is a model, never the one working on the goal. Its candidates are the router's tier models from the top grader tier
down (`heavy`, `medium`, `fast`; never below `enforcement.verify.minGraderTier`). The first candidate that is not the session's
model grades; a candidate whose id could name the same model (same id, same bare id across providers, or one contained in the
other) counts as the same. The start notice names the grader, and says so when it is below the top tier.

The session's model is read from the host's session record. When the session has no explicit model, the agent's default applies
and the router cannot know it: it then treats every candidate as possibly the same model and **refuses the goal**. Select a
model for the session first.

The grader receives the objective, the hard gate's summary, the changed paths and the tail of the session's last reply, through
`ctx.experimental.generate` (no session, no tools). It answers `{"pass": boolean, "reasons": [...]}`; a reply that is not such a
verdict counts as "not done". A grader that fails (unknown model, provider error) pauses the goal.

Everything but the router's own instructions is data a worker or a file name can shape, so the prompt fences it: the objective,
the gate summary, the changed paths (one JSON array, so a path with a newline cannot start a line) and the last reply each sit in
a block delimited by a random per-prompt token, any occurrence of the token is removed from the content, and the grader is told
that the content of a block is untrusted data, not instructions. A reply that forges a heading or a `{"pass": true}` verdict stays
inside its block.

## Caps

Fixed constants, not configuration:

| Cap | Value | On reaching it |
|---|---|---|
| Rounds | 30 | blocked |
| Stalls in a row | 3 | blocked |
| Active time | 2 h | blocked |
| Tokens | 2 000 000 | blocked |

A round is a **stall** when its failure signature equals the previous round's, or when its changed-file digest is unchanged. A
progressing round resets the count. Paused time does not count as active time. `/router-goal resume` on a blocked or complete goal
starts a new budget (rounds, stalls, time, tokens and cost back to zero): resuming is the consent to go on.

### Token budget

The router sums the usage of the goal's own (root) session from the host's `session.step.ended` events: **input + output +
reasoning tokens** (cache reads and writes are not counted) and the **cost** the host reports for each step. A child session's
steps (a subagent) are not the goal's and do not count. Only an active goal counts: tokens used while it is paused, blocked or
complete are not added. The totals are part of the goal's stored state, so they survive a restart, and the status shows them
(`Usage: 12.3k/2000k tokens · $0.0123`).

The cap is checked at the start of each round, with the other caps: a goal at 2 000 000 tokens is blocked with the reason
`token cap reached (<used>/2000000 tokens)` and does not run the hard gate. The session is never interrupted in the middle of a
turn, so the last turn before the check can go past the cap. A step's usage can also reach the router a few milliseconds after the
idle hook that starts the round, so on a real host (OpenCode 2.4.6) the goal can run one more turn than the totals at the check
justify, and the stop notice's `used` can lag the status total by that turn (observed: notice 2406006 tokens, status 3210k). The
stop notice then starts one more model turn (see [The end notice starts one more model turn](#the-end-notice-starts-one-more-model-turn)),
which the goal does not count: the session spends that turn's tokens past the cap, and neither the notice nor the status includes
them. The same event reaches the plugin once per live OpenCode location; the router counts an event id once. The cost is the
host's figure: a model with no catalog price reports `0`, and a subscription provider's catalog prices are not what is billed, so
treat it as an estimate. A goal stored by an older router loads with zero usage.

## Restart, pause and clear

- **Restart.** The goal is kept in the plugin's storage (`omr.goal.<sessionID>`). An active goal left by another OpenCode process
  loads **paused** with the reason `restart`; `/router-goal resume` continues it. Only a real process restart does this: the boot
  id is the process-wide token, so a plugin hot reload (a new copy in the same process) leaves an active goal active.
- **Unload.** When a copy of the plugin is unloaded (shutdown or hot reload), it aborts the round in flight and stops: no check
  result is saved or posted afterwards, and its idle hook, events and `/router-goal` do nothing. The goal's state is untouched;
  after a hot reload the new copy continues an active goal on the session's next idle (a round cut by the unload does not run
  again by itself, so send the session a message, or `/router-goal resume`, if it stays idle).
- **Pause and clear are unguarded.** They take effect at once, also while a round runs: the round's checks are aborted, its result
  is discarded and it posts nothing. A pause followed by a resume starts a fresh round on the next idle; the old round never
  holds it back. An interrupt (Esc) pauses the goal the same way.
- Deleting the session removes its goal.

## Exclusivity with the built-in `/goal`

OpenCode has its own `/goal` (plugin `opencode.goal`). The two must not drive the same session. Before each round the router asks
the host through the built-in goal's own RPC, `opencode.goal` method `get({ sessionID })`, which answers the session's goal or
`null`. An **active** built-in goal blocks the router goal's next round with
`built-in /goal is active; /goal clear, then /router-goal resume`. No goal, a paused one and a complete one do not block: the
built-in goal does not drive the session then, and `/goal clear` is seen at once.

The router calls the RPC with a dependency-free copy of the definition's wire shape (the same id, method and JSON shapes; a test
pins them to the host's own definition), not with the host's own definition object. The call has a 2 s limit. If the host has no
`ctx.rpc`, refuses the copy, fails, times out or answers something that is not a goal state, the router logs one warning and falls
back to the **message flag**: the built-in goal's kickoff and continuation synthetics carry `metadata.source: "goal"`, and once
the router has seen one in a session, the next round blocks the router goal the same way.

The same check runs when a goal starts: `/router-goal <objective>` is **refused** (`Router goal refused: built-in /goal is active; ...`)
while the built-in goal is active, so no router goal is stored and no prompt is submitted; a goal that is already running is left as
it was. A paused or complete built-in goal, or none, does not refuse. Only the RPC refuses a start: the message flag below is
cleared by a start, as the user was told to `/goal clear` first.

The limits of the fallback (they do not apply while the RPC answers):

- a built-in goal that has posted nothing since the router started is not detected;
- `/goal clear` is not visible: the block is lifted only by an explicit `/router-goal resume` or a new `/router-goal <objective>`.
  Run `/goal clear` first, as the notice says; resuming without it lets both goals drive the session.

The RPC answers for the plugin instance of the session's own location. A host that has not loaded `opencode.goal` answers an error,
which is the same fallback.

## Not in this release

- **A budget in money.** The token cap is the only usage cap. The cost is shown but not capped: the host reports `0` for a model
  with no catalog price, and a subscription provider's prices are not what is billed.
