# Verification Gate (Layer 2)

Turns "the producer says it finished" into "the producer's output was objectively accepted" — producer ≠ grader; grader tier ≥ producer tier; one shared gate code path serves both wirings (GA-5).

## Live smoke lane in CI

The gated real-OpenCode smokes (`test/smoke/**`, run locally with `npm run smoke`) are excluded from the default `npm test` and from the per-push `test.yml` matrix — each one spawns a real `opencode run` against a live model.

They run in their own workflow, `.github/workflows/smoke.yml`:

- **Weekly**, on a schedule (Mondays, 07:17 UTC).
- **On demand** — Actions → *smoke* → *Run workflow* (`workflow_dispatch`).
- **Skips green without credentials.** The first step checks for the `ANTHROPIC_API_KEY` and `OPENCODE_API_KEY` secrets; if both are absent (forks, secretless checkouts) every later step is skipped and the run ends green with a `::notice`, never red.

### Dual-key gate and the smoke model

Either credential can drive the lane. **Anthropic wins when both are present** — it is the proven-stable default and needs no tier override.

| Secrets present | Model | `MODEL_ROUTER_SMOKE_MODEL` |
|---|---|---|
| `ANTHROPIC_API_KEY` (with or without the other) | `anthropic/claude-haiku-4-5` | not exported |
| `OPENCODE_API_KEY` only | `opencode-go/qwen3.7-plus` | `opencode-go/qwen3.7-plus` |
| neither | — | lane skipped green |

`MODEL_ROUTER_SMOKE_MODEL` overrides the model in both smoke files. **Unset, the Anthropic path is byte-identical to before** — no file is written and nothing is touched. An *empty* value counts as unset, because a GitHub Actions `env:` entry bound to an empty expression still exports `""`, which would otherwise slip through `??` and produce `--model ""`.

### Why an overrides file is required

`opencode run --model X` sets only the **orchestrator** model. Both smoke tests assert on behaviour inside a plugin-registered **subagent** (`Task(subagent_type="fast")`), whose model comes from the active preset's tier config — so it stays on Anthropic no matter what `--model` says. An earlier attempt that changed only `--model` produced a green run in which the guard-firing subagent was still `anthropic/claude-haiku-4-5`; that green proved nothing.

When `MODEL_ROUTER_SMOKE_MODEL` is set, each smoke file therefore also writes the project overrides file `.opencode/opencode-model-router.overrides.jsonc` (gitignored), repointing `fast`/`medium`/`heavy` of the active preset at the smoke model. Graders resolve through the same config, so they move too.

Two details that are easy to get wrong:

- **No `variant: ""`.** The bundled `anthropic` preset sets `variant` and `effort` on every tier, and the loader deep-merges, so siblings survive and keys cannot be deleted. Patching that preset with `variant: ""` no longer works: the tier validator requires a non-empty variant id, so each `variant: ""` key is dropped with a config notice (#80) and the bundled Anthropic `variant` and `effort` ride along to the smoke model. `guard-hardblock` therefore writes a dedicated `smoke-model-override` preset whose tiers carry only `model` and makes it the active preset (`test/smoke/helpers/tier-override.ts`, pinned by `test/unit/smoke-tier-override.test.ts`). `layer2-gate` still writes the old `variant: ""` patch, so its tiers run on the smoke model with the bundled Anthropic `variant` and `effort`.
- **Lifecycle is leak-free.** Each file captures any pre-existing overrides content, writes its own, and restores-or-unlinks in a `finally` — mirroring how `layer2-gate.smoke.test.ts` already manages its temporary repo-root `opencode.json`. The logic is duplicated in both files rather than shared, deliberately: each runs as an independent live process and local reasoning beats cleverness here.

`vitest.smoke.config.ts` sets `fileParallelism: false`. Two concurrent `opencode run` processes contend on the CLI's local SQLite state database and the loser exits 1 after ~0.7s with `Error: Unexpected error / database is locked`.

### Live validation record

Validated **2026-08-19** against `opencode-go/qwen3.7-plus`:

- Full lane green — `guard-hardblock` 137.5s, `layer2-gate` 94.1s, both exit 0.
- The only provider/model pair in either captured transcript was `"providerID":"opencode-go","modelID":"qwen3.7-plus"` — no Anthropic fallback anywhere. `guard-hardblock` now asserts this in-test whenever `MODEL_ROUTER_SMOKE_MODEL` is set, so a silent fallback fails the run instead of passing it.
- **Auth mechanism: the environment variable, nothing else.** Proven by moving `~/.local/share/opencode/auth.json` aside and unsetting `ANTHROPIC_API_KEY`, then running the lane green on `OPENCODE_API_KEY` alone (credential store restored byte-identically, SHA256 verified). CI needs no `opencode auth login` and no materialized `auth.json`.
- `opencode-go/mimo-v2.5` was tried first and **failed behaviourally** as orchestrator: 133.7s, exit 0, but zero read-guard markers — it never drove enough sequential reads to trip the budget. Not a gate regression; it is not a suitable smoke driver.

Cost note: the OpenCode Go arm bills against the OpenCode Zen subscription quota, not per-token Anthropic spend — the weekly lane is ~4 live model calls and is comfortably inside quota.

## Definition of Done

A DoD is an `[acceptance] ... [/acceptance]` block (alias `[dod] ... [/dod]`). **Both** the open and close tags are required (strict); a block missing either tag is silently ignored.

### Directives

```
[acceptance]
check: <kind> [key=value | key="quoted value"]   # repeatable
criteria: <free text>                              # repeatable; non-empty
deliverable: <path or description>                 # last one wins
kind: <enum>                                       # parsed; always re-derived — see Normalization
[/acceptance]
```

### Check kinds

| kind | required keys | optional keys |
|---|---|---|
| `run` | `command` | `expect` (substring in stdout/stderr; exit 0 also required) |
| `fileExists` | `path` | — |
| `schemaMatch` | `path` (JSON file to check), `schema` (inline `{…}` or path to JSON file) | — |
| `testsPass` | — | `command` (default `npm test`) |
| `buildPasses` | — | `command` (default `npm run build`) |
| `lintClean` | — | `command` (default `npm run lint`) |

`run` commands must be on the allowlist (`npm` / `npx` / `pnpm` / `yarn` / `bun` / `node` / `tsc` / `tsx` / `vitest` / `jest` / `eslint` / `prettier` / `pytest`, plus `uv run pytest …` only) and must not contain shell metacharacters. Per-check timeout applies to all `run` calls.

### Normalization

The `kind` directive is always **re-derived** from the block's contents — the literal `kind:` value is parsed but ignored:

| condition | derived kind |
|---|---|
| has any `check:` directive | `deterministic` |
| has `criteria:` only | `checker` |
| neither | `none` |

This makes a vacuous always-pass deterministic DoD structurally impossible and prevents a SKIP from being smuggled in via an empty block.

## DoD Sourcing

### Mode A — on-the-fly (dispatch)

Parse the `[acceptance]` block from the dispatch text. If none is present, **auto-infer** one (`inferDoD`):

- Categorises the task: `bugfix` / `refactor` / `writeFile` / `impl` / `test` / `unknown`.
- Adds command-backed checks only when a command hint is available; otherwise falls back to a `checker` DoD whose criterion summarises the dispatch.
- Inference is never vacuous; source is recorded as `inferred`.

`verify.requireExplicitDoD: true` disables inference and demands an explicit block instead.

### Mode B — plan annotation

The plan's own `[acceptance]` block is the DoD (source `annotation`). A non-trivial plan task with no acceptance block is a strict plan-authoring error.

### Proportional skip (GA-6)

A **trivial** dispatch carrying only an **auto-inferred** DoD is skipped. An **explicit** or **annotation** block is always verified regardless of how the dispatch is classified.

### No-files-changed skip

A native `Task()` dispatch is also skipped when all three hold: the DoD is **inferred**, its kind is **checker** (no deterministic checks to run), and the delegation **changed no files**. Inference always synthesizes a criterion from the task's first line, so without this rule a research delegation gets graded against an imperative it was never meant to satisfy, and legitimate findings come back with a false "not accepted" note.

**Know the trade.** This is a property of the delegation, not of its intent, and the two are indistinguishable under an inferred DoD. An *implementation* delegation that reports success but writes no files is skipped by the same rule, so the grader no longer gets a chance to flag "claims the work is done but changed nothing". If you want that case verified, give the dispatch an explicit `[acceptance]` block: explicit and annotation DoDs are always verified, and a `check:` directive makes the DoD deterministic rather than checker-only, so neither condition above is met.

## Artefact

The gate verifies the artefact attributed to the producer session:

```
{
  changedFiles:      // files written/edited by the producer — not a global git diff
  finalReturnText:   // the producer's final return text
  declaredOutputs:   // outputs the producer explicitly declared
}
```

## Verdict

```ts
{
  pass:      boolean
  method:    "deterministic" | "checker" | "none"
  reasons:   string[]
  evidence?: string
  skipped?:  boolean
}
```

**Fail-closed.** Any error, timeout, unparseable grader reply, or non-independent grader yields `pass: false` with a reason. A skipped verdict is never a pass.

## Deterministic Verifier

Runs checks via an injected exec/fs seam. Key invariants:

- Command allowlist enforced; shell metacharacters rejected; per-check timeout applied.
- Every command check (`testsPass`, `buildPasses`, `lintClean`, `run`) takes a machine-wide verification slot, runs at low priority and is bounded by the gate deadline. Checks of one gate run one after another and never hold two slots at once.
- `buildPasses` and `run` also keep the per-workspace mutex. `testsPass` does **not** use it, because that lock would serialize exactly the concurrent gates that [batching](#batching) merges.
- Empty checks array → SKIPPED (never PASS).

## `testsPass`: affected tests, not the whole suite

`testsPass` runs only the tests the change can affect. It then judges any failures against the tree as it was when the delegation was dispatched. The design lives in the `testsPass PIPELINE` header of `src/verify/deterministic.ts` (T1–T11). The flow diagrams are in `docs/FLOW_DIAGRAMS.md` §9–§11.

### Required path (the gate)

A `VERIFY:required` delegation, and every `router_verify` or background run, goes through these steps:

1. **Gate and deadline.** Each gate invocation, and each `router_verify` call, creates one deadline of `gateBudgetMs` with its own `AbortController`. Every later step is bounded by the time that remains. A step whose bound is 0 is not started.
2. **Changed files.** The files come from the tool edits the router observed for the producer session. On a retry or escalation this is the **union of every attempt** in the lineage, all judged against the one dispatch reference. The set also includes:
   - files that were already dirty at dispatch and whose per-file content digest has changed since then;
   - the files of commits made since the dispatch snapshot's head.

   When attribution fails, the set is `"unavailable"`, never `[]`, and the check is unverifiable. When the set mixes paths outside the observed git top-level (absolute, or relative ones that climb out with `..`) with paths inside it, the gate returns unverifiable before any scoped run (the runner would drop the outside paths): see [Unverifiable](#unverifiable). A branch switch of the working tree during the dispatch is also unverifiable (see [Branch switch](#branch-switch)).
3. **Static scoping.** `planScopedRun` turns the command and the changed files into a scoped spec (vitest `related <files>`, or the affected test files). If no test is affected, the check passes with a note. If scoping is impossible, the check is unverifiable. It never falls back to an unscoped run. Only an explicit `testScope: "full"` runs the resolved command as written.
4. **Slot.** `acquireSlot` waits for a machine-wide slot (`maxConcurrentVerifications`), for at most `slotWaitMs` capped by the deadline. One hold covers the scoped run **and** its recheck.
5. **Scoped run.** The spec runs as argv, never through a shell. It runs at low priority with the `maxWorkers` cap and the deadline's abort signal. Its result is read from the runner's report on every path, including timeout, abort and spawn errors.
6. **Recheck on failure.** If the run has failing tests, their test files are rerun in a temporary worktree materialized at the dispatch reference. The recheck is skipped with fewer than 10 s left (`RECHECK_MIN_REMAINING_MS`). GC, materialization and the rerun share one `recheckTimeoutMs` sub-deadline. A reference that is not **exact** (see [Unverifiable](#unverifiable)) is never rerun.
7. **Verdict.** `judgeScoped(scoped, recheck)` produces the verdict:

| outcome | when | gate result |
|---|---|---|
| **pass** | the scoped run is complete, has no collection error and no failing test; or no test is affected | accepted, labelled `[router ✓ verified: deterministic]` |
| **pass — "no worse than before"** | every failing test id also fails at an **exact** reference, and the scoped inventory is complete | accepted, labelled `[router ✓ verified: deterministic]` with the note `no worse than before; pre-existing failures: …; suite is NOT green` |
| **fail** | at least one failing id is **proven** introduced against an exact recheck: it fails now and passed at the reference, or its test file did not exist at dispatch | rejected; only the introduced ids are named |
| **unverifiable** | anything else (below) | returned **with a caveat** under `[router ⚠ UNVERIFIED: <method>]`, or rejected when `strictUnverifiable` is on |

A fail is always backed by a proven id. A result that cannot be decided either way is unverifiable, never fail and never pass.

8. **Escalation.** A rejection follows the existing `onFailure` handling and the escalation ladder (`docs/ESCALATION.md`). The `delegate` tool retries up the ladder. The native `task` path appends a forcing note.

Residual limits (JS runners, QA-G-7): `vitest related` and `jest --findRelatedTests` follow **static** imports only. A test that reaches the changed file only through a file read (a fixture, a JSON or data file loaded from disk), a dynamic `import()` or `require()` with a non-literal specifier, or a cross-package effect is not run, and the scope can pass without it, or report "no affected tests". Config and global-setup changes are reported as unverifiable. See ADR 0003, "Consequences".

Affected scoping across a link (OpenCode v2, roles mode): a `testsPass` in a consumer of the work root with an explicit `scope=affected` runs the consumer's tests related to the change in the work root, with vitest 5 only. See [A consumer check with scope=affected](#a-consumer-check-with-scopeaffected).

### Deferred path (the default)

The mode is chosen by directives in the orchestrator's dispatch prompt. A subagent cannot select its own mode.

- `VERIFY:required`, or `VERIFY:deferred` (the default).
- `VERIFY_WAIT:<n>s` or `VERIFY_WAIT:<n>ms`: `0` is allowed, and the value is capped at `baselineTimeoutMs`. A malformed value falls back to `captureWaitMs` and is logged.

Deferral applies to delegations whose DoD has a `testsPass` check. Such a DoD defers **as a whole**: its build, lint, `run` and criteria checks are deferred too, also when the producer changed nothing (then with risk `low`). The one exception is a `testsPass`-only DoD whose producer provably changed nothing: it takes the required gate, which passes it ("no changed files") without running a process. On OpenCode v2 that exception does not apply when the `testsPass` is full scope (config `testScope: "full"` or a per-check `scope=full`): such a dispatch defers. A DoD **without** `testsPass` (for example `buildPasses` only) is gated synchronously in either mode, and its checks run before return. On the native `task` path, a dispatch made while the enforcement mode is `off` gets no gate at all. The full list of conditions is in `docs/CONFIG_REFERENCE.md` → "Which delegations defer".

1. **Dispatch.** When the DoD has `testsPass` and `failureRecheck` is on, the router starts a **git-only** reference capture of the working tree. It never runs the test command at dispatch time. The dispatch waits for the capture for at most `VERIFY_WAIT` (default `captureWaitMs`), then starts the producer anyway. The capture keeps running for up to `baselineTimeoutMs`. A capture that fails or times out means "no reference". It never blocks or fails the dispatch.
2. **Producer returns.** The deferred finish takes a git-only tree snapshot, bounded at 2 s (`DEFERRED_FINISH_MS`). From that snapshot it computes:
   - the changed files;
   - static scoping (no spawn);
   - a **risk** level (`low` / `medium` / `high`). Unattributed changes are `high`, and a capture still in flight raises the risk one step.

   It then **registers** a pending entry (TTL `pendingTtlMs`) and returns the producer's result **at once** with a footer shaped like `[router] unverified · vrf_<id> · risk <level>`. No tests run. A deferred result is never labelled verified or accepted.
3. **Later, `router_verify`** (`["vrf_<id>", …]` or `pending: true`), called only if the orchestrator decides to, runs the **same required path** on the **current** tree against the stored reference. It returns a verdict per handle and never dispatches a retry. Per-file digests taken right after the producer returned detect **drift**: when those files changed since then, a pass becomes `unverifiable` with a drift notice naming the drifted paths (a fail stays a fail). The branch and HEAD recorded at return are also compared with the tree at `router_verify`; a switch since the producer returned is unverifiable (see [Branch switch](#branch-switch)). A settled verdict is cached: a second call replays it and runs nothing.
4. **`background: true`** (off by default; when off, no queue or timer exists) queues the same run automatically once the settle delay has passed. A fail or unverifiable result becomes a late notice. A pass is silent. On OpenCode v1 the notice is a one-time block in the orchestrator's system prompt. On OpenCode v2 it arrives in the per-turn router state (see [Per-turn router state](OPENCODE_V2.md#Per-turn-router-state)) and stays there on every turn until `router_verify` returns its handle: a notice that was read once is not lost.

Open handles are listed in the orchestrator's system prompt on OpenCode v1, newest first, capped at 5. On OpenCode v2 the pending list and the late notices arrive in the per-turn router state: a `<router-state>` message the router appends after the conversation on every request and never stores in the session history, so the system prompt, and the prompt cache that covers it, stay unchanged from turn to turn. Handles are scoped to the orchestrator session. On OpenCode v1 they live in memory: a restarted opencode process loses them (`unknown handle: this session has no record of it (never issued here, issued to another session, or no longer tracked after a restart, eviction or a failed background run); retrying will not change the answer`). A call that carries no session id is answered `no session` instead. On OpenCode v2 they are also written to disk and survive a restart (see [Pending handles survive restarts](#pending-handles-survive-restarts)).

### Required verification in the background

On OpenCode v2 a `VERIFY:required` delegation can run in the background (`routing.background`, see [OpenCode v2](OPENCODE_V2.md#background-dispatches)). The router then keeps the guarantee of the required path at the time the child finishes, not at the time of dispatch:

1. **Dispatch.** When the host reports the child as running in the background, the router reserves a handle (`vrf_<id>`), writes the in-flight record and the hold to disk, and answers the orchestrator with `[router] Running in the background (<child>). Its result is held until verification finishes.` The dispatch reference is captured as for a foreground call. Without a hold (a user-backgrounded call that cannot be held) the answer is `[router] Running in the background (<child>). Its result will arrive unverified; the verdict follows in the router state.`; for an unverified call it is `… Router guarantees apply when it completes.`
2. **Hold.** Until the verdict exists, the child's completion text is replaced by `<subagent sessionID="<child>" state="held">held — verdict pending (vrf_…)</subagent>` in every request and compaction. Resuming the held child is refused.
3. **Completion.** When the child ends, the router reads its final text, computes the changed files at that moment and runs the same required gate as a foreground call (the [required path](#required-path-the-gate)). It does not wait for the orchestrator to ask. Only a child that succeeded is verified: a failed, interrupted or unknown end runs no gate, and its hold is released as `UNVERIFIABLE`. Only a verdict of the gate is a verdict: when the gate gives none (verification not required, a read-only delegation skipped, a deferral, an error in the gate), the held result is posted as `UNVERIFIABLE` with the reason, in a closing `[router] UNVERIFIABLE — <reason>` line, never as `PASS`. From the background acknowledgement, when the handle is reserved, until the verdict exists, `router_verify` refuses the handle as held, even before the child has finished and the entry is registered (only for the session the handle was issued to; for any other session it stays unknown). A handle whose reservation was released (the acknowledgement failed, the dispatch inputs were lost, or the held entry could not be registered) is unknown, and the gate then posts its verdict directly. The refusal reads `held background result: its own verification gate posts the verdict to this session when it settles; nothing was run.`): the gate claims and settles its entry in one step when it ends, so there is no run to join. After the verdict, `router_verify` replays the cached one. After a restart, a gate re-run claims the entry before it starts (`router_verify` then joins that run), and a held entry whose verdict the router posts itself (posted again, found already posted, or `UNVERIFIABLE` with `verification data lost in restart` when the restart lost the change set) is settled with that verdict, so `router_verify` no longer says that the verdict follows.
4. **Verdict.** The router posts `<router-verdict handle="vrf_…" sessionID="<child>" verdict="PASS|FAIL|UNVERIFIABLE">` to the parent session with the text a foreground call would have returned, and wakes the parent. Only then is the result usable. A child that did not end successfully (failed, cancelled), or whose processing failed, gets an `UNVERIFIABLE` verdict with the child's text and `[router] not verified: <reason>`; no gate runs. A dispatch lost across a restart gets the same verdict (see below).
5. **Leases.** If the tree is still being edited by another session, the check waits for those file leases to end, up to its deadline, then runs with the usual caveat. The verification of a task never waits for the leases of its own task.

**A continued dispatch.** With `routing.continuation.budget: "once"` (see [Continuing a budget stop](ROLES.md#continuing-a-budget-stop)), the hold of a role dispatch whose child stops on its budget ends after a second round of that child, not after the first: step 3 runs on the second round's text, and the verdict carries `[router] continued once after NEED MORE: budget` in place of round 1's `[router budget]` note. When the second round could not start, the verdict is the ordinary one on round 1's text, with `[router] not continued: <reason>`. When it failed, the verdict is `UNVERIFIABLE` on round 1's text, as for any child that did not end successfully (step 4), with `[router] continuation failed: <reason>`. Either way there is one hold, one handle and one verdict.

The `Held for verification` and `Completed since your last turn` sections of the per-turn router state show each handle and its state (verifying, waiting for a lease, or the annotations of the finished gate). When the result cannot be held because the host lacks the hooks, a required call is not backgrounded; if the user backgrounds it, the completion is visible, the gate still runs, and the verdict arrives as a late notice. A call that a child session made is never taken over: when it runs in the background (every call on OpenCode 2.3 and later, in any mode) it is not verified (see [OpenCode v2](OPENCODE_V2.md#background-dispatches)). With `routing.background.mode: "off"` none of this happens, except for a required call of a root orchestrator that the host runs in the background anyway: every call on OpenCode 2.3 and later, or one the user backgrounds (#191). That call is still held and verified as in steps 1 to 5; a foreground check under `off` still does not wait for file leases.

### Pending handles survive restarts

On OpenCode v2 the router appends its dispatch and verification state to `pending.jsonl` in a durable per-user state directory: `$XDG_STATE_HOME/opencode-model-router` when that variable is an absolute path (not on Windows), else `~/.local/state/opencode-model-router`. It never lives in the temp directory, and `routing.outcomes.path` does not move it. The file is append-only, one JSON object per line with `"v": 1`. It records the in-flight dispatches (with the DoD and the description text), the dispatch reference once it is captured, the pending entries and their state (`unverified`, `verifying`, `verified`, `held`), the verdict posting, and removals. The `inflight` and hold records are fsynced before the router acknowledges the dispatch; the other records are appended without an fsync. One writer per process appends them in order. The file is compacted only at start, while no other writer is live (see the writer marks below); a forgotten session's records are ignored on reload.

After a restart:

- A torn or invalid line, and a line of an unknown version, is skipped.
- Records older than the default pending time-to-live (one hour) are dropped on reload, and a restart does not re-read `enforcement.verify.pendingTtlMs`. A held entry past that age becomes `UNVERIFIABLE` instead, so its verdict is still delivered. Hold records have no TTL; they end when the verdict is posted or the session is forgotten.
- A reloaded record stays dormant until the process sees its parent session (a hook, an event, or `router_verify` from that session id). It is never replayed into another session.
- On adoption the process takes an exclusive claim file in `pending.claims` (a stale claim of a dead pid is ignored), so two host processes never verify or post the same handle twice.
- One host process can load a separate copy of the plugin per booted location. Each plugin instance keeps a beat file in `pending.instances`, next to `pending.claims`. The instance writes it with its first claim and re-stamps it with its claims, every minute. A copy treats a claim of its own pid under another instance's token as taken while that beat is fresh (five minutes). The beat is written to a temp file and renamed into place. A beat that cannot be read (half-written) goes by its modification time, so a recent one still counts as live. An instance removes its beat when it is disposed, and the next instance to start sweeps the stale beats of crashed instances.
- Each writer of `pending.jsonl` keeps a mark in `pending.writers` (`<pid>.<token>`, one per process and plugin copy) and re-stamps it while it appends. On its first load a process compacts the file only while no other writer is live. A writer is live when its pid is alive and its mark is fresh. A sibling copy of the plugin in the same process also counts as live when one of its beat files in `pending.instances` is fresh. Each copy writes its compaction to its own temp file, so two copies in one process never drop each other's appends or marks.
- A dispatch that was in flight with no processed record is checked through its child session: if the child finished, it is processed as at completion; otherwise it is reported as `the dispatch was lost in a restart`, and a held one gets an `UNVERIFIABLE` verdict (`not verified: lost in restart`).
- For a lost role dispatch the parent notice adds `Dispatch a fresh task: resuming it is refused.` only when roles are live and `routing.orphans.resume` is `"refuse"`. By default (`routing.orphans.resume: "refuse"`), a later resume of a role child whose nonce is unregistered or retired in this process (lost in a restart, or already finished) is refused before starting an attempt: dispatch a fresh task with the same prompt and route line instead. Exact bindings, plan children, live attempts and dormant journaled records stay on their existing paths; recovery runs before this check. `"allow"` restores the old resume behaviour and omits that extra wake sentence, without restoring the lost binding or work root. The setting is OpenCode v2 only and does not affect tier children.
- The dispatch references the pending entries need are kept out of the reference garbage collection.
- A pending entry keeps what its verification needs across the restart: the branch and HEAD recorded at return, the unattributed writers, the check placements, and for a held result the branch and HEAD read when the dispatch began. Each of these is checked on reload, and a record with a malformed one is dropped. With the head restored, the [branch switch](#branch-switch) check runs after the restart as it did before.
- The perimeter of a dispatch across repositories (see [Deferred verification across repositories](#deferred-verification-across-repositories)) is not written to disk. An entry that had one settles `UNVERIFIABLE` with `perimeter lost in restart`, at `router_verify` and for a held result alike. An entry whose gate checks a dispatch-time head that was not saved with it (the head read gave no value) settles `UNVERIFIABLE` with `cannot confirm the branch: the dispatch-time head was lost in restart, so the checks could verify another branch. Re-dispatch, or send a fresh [acceptance] block.`
- A restored held result is settled in place by its gate re-run, which never defers it again. A restored background task is gated in the work root recorded for it.
- If the file cannot be loaded, the router stops holding new results and redacts every `<subagent>` element it has not seen processed until a later retry succeeds.

The DoD and description text of a delegation are therefore stored on disk, in that per-user state directory. OpenCode v1 keeps its in-memory behavior and writes no `pending.jsonl`. The router does not have a setting to turn the persistence off.

**Lineage caveat.** A native `task` re-dispatch after a rejection captures a reference that already contains the failed attempt. A test that attempt broke would read as pre-existing. The router keeps a per-session ledger of proven-introduced ids and downgrades such a pass to **unverifiable**, with a caveat naming the earlier delegation. The ledger matches ids only, so a renamed test escapes it.

### Batching

Concurrent `testsPass` checks that would run the same program, in the same directory, with the same options and environment, share one **window** of `batchWindowMs`. The window is capped at `gateBudgetMs / 10`, and `0` disables batching.

- The window closes at its deadline, or at once when it holds `maxBatchSize` requests. Arrivals never extend it.
- It also closes **early** when nothing else could join, for example when the gate is alone. A lone request never waits.
- It also closes early before any member's reserve (recheck threshold plus a margin, scaled by the last measured run time) would be eaten.
- Members are **pooled** into one scoped run over the union of their files, one slot hold per batch, only when **every** member's remaining budget covers the batched schedule. Otherwise every member runs **solo**, exactly as it would without batching.
- Each member receives the verdict it would have had solo: failures are attributed back per request and each is rechecked for its own reference. The one exception is a flaky runner, which can turn a would-be pass into unverifiable in a batch. A batch never creates a pass.

### Unverifiable

Unverifiable means the router could not tell whether the change broke tests. It occurs when:

- **the slot is busy**: no verification slot within `slotWaitMs`, or the deadline ran out while waiting;
- **the budget is exhausted**: the scoped run timed out or was aborted, fewer than 10 s were left for the recheck, or the reference rerun timed out;
- **there is no reference**: the capture failed or timed out, had not resolved within the gate budget, the dispatch was not tracked, `failureRecheck` is off, or the reference vanished or could not be materialized;
- **the reference is approximate**: files differ from the dispatch state in a way the reference cannot reproduce. Only inert files such as `coverage/`, `*.log` and caches are ignored. This includes outside code that the reference cannot pin (`external-link`, `root-link`): see [Package links to outside code](#package-links-to-outside-code);
- **the tests are pytest failures**: a pytest reference rerun is never attempted (`runner-unsupported`), because an editable install imports the live tree's sources. Green pytest runs still pass;
- **a pytest module maps to no test, or a package `__init__.py` was deleted** (`unmapped-module`): see [pytest module mapping](#pytest-module-mapping);
- **an unknown tool ran during the dispatch capture**: see [Dispatch capture and unknown tools](#dispatch-capture-and-unknown-tools);
- **a run is incomplete**: a missing or partial report, a collection error without identifiable test files, a zero-test rerun, or failing ids that cannot be matched to a reference result;
- **scoping is impossible**: changed files are unavailable, or no planner exists for the command (S6);
- **the change set spans repositories**: at least one changed path lies outside the git top-level the change was observed in (an absolute path, or a relative one that climbs out with `..`), mixed with paths inside it (a change set entirely outside has its own reason). The checks, or a grader, would cover only the inside paths, so the gate never passes the whole set; see [`cwd`-scoped verification](#cwd-scoped-verification);
- **the working tree switched branch or was rewritten**: HEAD moved to another branch, the top-level changed, or the reflog shows a `checkout`, `reset`, `rebase` or another entry that moved HEAD for a reason other than a commit, merge, cherry-pick, revert, am or non-rebase pull (or a shrunk reflog, or a HEAD that moved without a reflog entry), during the dispatch or between the producer's return and `router_verify`. Detached → detached at another commit counts, and so does a new branch created at the same commit (fail closed); commits alone do not. The diff between the two heads would become the change set and the checks would verify another branch or a tree without the producer's work. See [Branch switch](#branch-switch);
- **the branch cannot be confirmed**: the head state could not be read when the dispatch started although it is readable at the gate, or it could not be read at `router_verify`, or (roles) a carried attempt's tree could not be read while the introducing attempt recorded a branch. The router cannot tell whether the checks would run on the same branch. The `router_verify` form is retryable;
- **an empty change set after a tool whose writes cannot be observed**: no change was observed, but the producer ran `bash`, `router_run`, Code Mode `execute`, an MCP tool, an unknown tool, or a delegating tool (`task`, `delegate`, `subagent`), so a write it made cannot be seen. See [Unobservable writes](#unobservable-writes);
- **a carried role attempt on another branch**: a resumed role attempt that re-checks an earlier attempt's acceptance block runs on a branch other than the one the attempt that introduced the block saw, or an earlier attempt of the lineage already found a switch (the reason is prefixed "in an earlier attempt of this acceptance: "). See [Branch switch](#branch-switch);
- the command is not allowlisted, the check errored, or the lineage caveat applies.

By default an unverifiable result is **returned with a caveat** that names the reason. Set `verify.strictUnverifiable: true` to reject it instead. Unverifiable never counts as verified. It is not proof that the tests pass, and it is never labelled accepted or verified (plan G2). A gate that timed out, for example, renders:

```
[router ⚠ UNVERIFIED: none]
Verification caveats — NOT verified (acceptance is not a passing check):
- verification gate timed out after 6000ms
```

A clean pass renders the single line `[router ✓ verified: <method>]` (`deterministic` or `checker`), on the `delegate` tool and on a native `Task()` alike. A pass that carries a caveat (for example concurrent delegations in the same tree) is labelled `UNVERIFIED` too.

### pytest module mapping

pytest has no related-tests mode, so the planner maps changed files to test files itself (Phase 3.1, E2E-1):

- A changed test file is an input itself.
- A changed module maps to every test file that **names** it, joined with the tests named after it (`test_<stem>.py`, `<stem>_test.py`). The names come from one whole-word content search (`git grep -F -w`) for the module's name (its file name without `.py`; for a package's `__init__.py`, the package name) over the `python_files` patterns and `conftest.py`. Any import layout therefore selects the test: a name anywhere in a parenthesised, isort grid-wrapped or backslash-continued list, CRLF or CR line ends, `import app.mod02 as m`, relative imports, `importlib.import_module("app.mod02")`, `__import__`, and `app.mod02.f()`. A longer name such as `mod020` does not match, and a name with regex metacharacters (`mod+1`) is matched literally. The search over-includes (a comment or a string that names the module selects its file too) and never drops a file for its import layout (QA-G-10: the import-shaped `git grep -E` of QA-G-2 missed wrapped imports and passed over a failing importer).
- One exception keeps a module named like the regular package that holds it (`app/app.py` beside `app/__init__.py`) from mapping to every `from app.modNN import …` test (QA-G-2). For such a module only, each hit is read, and a file is dropped when every whole-word `app` in it heads a longer module path in a one-line import statement (`from app.mod01 import x`, `from ..app.mod01 import x`, `import app.mod01, app.mod03 as m`). Every other use keeps the file: `from app import x`, `import app`, `from app.mod01 import app`, `app.mod01.f()`, a string, a comment, a statement split over lines or joined with `;`. A file that cannot be read, is over 1 MiB, or no longer holds the name is kept too. Other modules read nothing, since a module can serve its own dotted names (`six.py` and `from six.moves import x`). A package's `__init__.py` keeps every hit: any import of the package or its submodules runs it.
- It fails closed. When no in-scope test maps to a changed module, or a `conftest.py` names it (its fixtures reach tests that never name the module), the check is unverifiable with S6 `unmapped-module`. More than 20 test files that name it (`STEM_MATCH_LIMIT`, counted after the `app/app.py` exception) give S6 `stem-too-common` rather than a near-full suite. One unmapped module makes the whole change unverifiable. A failed search is S6 `search-failed`.
- Test names are matched literally. Glob metacharacters in a stem (`app/mod0[1-2]_[1-3].py`) are bracketed in the `git ls-files` pathspec, so they never match other tests (QA-G-3).
- Deleted files fail closed too:
  - A deleted or renamed-away `__init__.py`, anywhere in the change set, makes the check unverifiable: S6 `unmapped-module` with `package structure changed: <path> deleted; pytest import paths may shift`. This is decided before any search, so static scoping reports it too, and it applies even when `python_files` matches `__init__.py` (on Windows the name is compared case-insensitively). Without its `__init__.py`, pytest's rootdir-based import (the default `prepend` mode) names and places every module under the directory differently. A relative import there (`from . import helper`) fails. Each test module becomes top-level and can collide with another of the same basename ("import file mismatch"). The directory also goes to the front of `sys.path`, so its modules shadow same-named modules that tests anywhere else import. No static mapping of that is trustworthy. The earlier directory listing ran the package's own tests, but missed the tests broken by shadowing (QA-G-22) and missed a directory whose case differed from the index (QA-G-23), so it was replaced (QA-G-21..23).
  - A deleted module is searched by its own Python name (`index` for `app/index.py`) as a substring (`git grep -F`) over the `python_files` patterns **and `conftest.py`**, joined with the tests named after its stem (QA-G-17). A `conftest.py` that names it gives S6 `unmapped-module`, as for a changed module, since its fixtures reach tests that never name the module (QA-G-19). No test at all gives S6 `deleted-no-tests`, and more than 20 give S6 `stem-too-common`.
  - When the deleted module's package `__init__.py` still exists and names it as a whole word (`from .index import VERSION`), every import of the package now fails, so the importers of the package name (a whole-word search, `conftest.py` included) join the inputs. An `__init__.py` that cannot be read counts as naming it (QA-G-18).
  - A deleted or renamed-away test file is not always a leaf: other tests may import it (`from test_base import Base`, `from .test_base import x`). Its module name is searched as a whole word over the test files and `conftest.py`. The tests that import it run, a `conftest.py` that names it gives S6 `unmapped-module`, and more than 20 give S6 `stem-too-common`. A test file that nothing names only adds the note `deleted test file not run: <path>`, as before (QA-G-20). Each deleted test file counts as one pending search, in static scoping and against the 50-search limit.
- When `testpaths` decides the collection (no path argument, pytest started in its rootdir, every config sets `testpaths`, no `-o testpaths=`, `--pyargs` or `--rootdir`, plain entries only), only tests under it are inputs. In any other case every test under the runner directory is a candidate: an extra input can add a failure, never hide one.

Residual limits: only tests that **name** the module run. A test that reaches the changed module only through another source module (`app/mod02.py` importing `app/mod01.py`), a package re-export (`from app import *`), or a dynamic import that never spells its name (`import_module("app." + n)`) is not run, and the scope can pass without it. For a deleted module, only its own package's `__init__.py` is followed (one level, and only when it names the module). The `app/app.py` exception assumes `app` in `from app.mod01 import x` is the package: it would drop an importer only if `app/app.py` served submodules itself (as `six.py` serves `six.moves`) and a test reached them as `app.<x>` with `app/` on `sys.path` ahead of its parent, or as `.app.<x>` from inside `app/`. A change to non-`.py` files alone (a data file a module reads, `.pyi`, `.pyx`, a binary extension) still gives "no affected tests".

### Dispatch capture and unknown tools

While a dispatch's tree snapshot or reference capture is still in flight (a `VERIFY_WAIT` shorter than the capture, or `VERIFY_WAIT:0s`), a write would land in the baseline and hide itself: "no changed files", or a failure that looks pre-existing at the reference. So the router fails closed (Phase 3.1, E2E-3):

- Only tools known not to write leave an in-flight snapshot or capture alone: `read`, `glob`, `grep`, `list`, `ls`, `codesearch`, `webfetch`, `websearch`, `lsp`, `todoread`, `todowrite`, `question`, `skill`, `plan_enter`, `plan_exit`, `invalid`, `task`, `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`, `delegate` and `router_verify` (`NON_WRITING_TOOLS` in `src/verify/dispatch.ts`).
- Any other tool that runs in an overlapping directory during that window counts as a write: the shells, the edit tools, and every tool the router does not know, **MCP tools** (named `<server>_<tool>`, even read-only ones, except the exact names of the read-only router tools `router_git_*` and `router_request_authority` and the context7 and Brave documentation and search tools, which are non-writing and leave the capture alone) and custom or plugin tools included. A tool without a `cwd` argument overlaps every pending capture. That dispatch's change set becomes unavailable and its reference none, so its `testsPass` result is **unverifiable**, never a pass.
- `task` and `delegate` start sessions whose own tool calls are observed, so parallel dispatches do not contaminate each other by starting. Outside the capture window nothing changes. For the producer's own pass they still count as unobservable writers (a nested child's writes are not in the producer's lineage; see [Unobservable writes](#unobservable-writes)).

Residual limits: a write with no tool event (an external editor, an MCP server that writes after its call returned, the user's own `!` shell) cannot be seen by any hook. A tool that writes under a non-writing name (for example a custom tool called `lsp`) is not caught.

Dispatches that start together share their snapshot and capture (one run per key: directory, priority, `baselineTimeoutMs`). A dispatch that arrives just after a run started waits for that run and then its own, while its timeout counts from its own request; when one snapshot or capture takes longer than half of `baselineTimeoutMs`, such an early arrival can time out first. That fails closed: no change baseline, reference none, verdict `unverifiable` (QA-3.1-24).

### Concurrent dispatches in one working tree

Delegations that run at the same time in one working tree share that tree. Their change sets overlap: each dispatch's changed files can include a sibling's edits, and a failure a sibling introduced reads as introduced by this one. A rejection that lists introduced failures while other delegations overlapped it carries the caveat `other delegations ran in this working tree concurrently (N); introduced failures may come from their edits`. This fails closed: a sibling's breakage can reject a delegation, never make a broken one pass. Use separate worktrees for delegations that must be judged in isolation (QA-3.1-2).

### Package links to outside code

A package inside a linked `node_modules` (npm `file:` dependencies and `npm link`, yarn/pnpm `link:`/`portal:`, workspace links) can resolve to a directory outside the repository. An admitted link target is pinned at dispatch: its snapshot identity plus a bounded digest of its ignored files (`node_modules` excluded). The reference stays exact when the pin is unchanged at materialize. It becomes approximate when the pin cannot vouch for that code, and the cause is `external-link` when:

- the target changed since dispatch, is not admitted, or is not a git repository;
- its ignored-files digest is over the bounds, or it has skip-worktree or assume-unchanged entries;
- a deeper external link exists (a target's own external links are followed one level);
- an unattributable writer ran while the pin was computed;
- the pin was not ready within the gate bound;
- the target's perimeter snapshot was discarded by an overlapping write;
- the gate is a retry gate (pins are used by the first required gate only).

Link pins apply to roles mode on OpenCode v2. Otherwise a link is approximate as follows:

- `external-link`: the link's real path is outside the repository.
- `root-link`: the link points to the repository root or an ancestor of it.

The cause carries the root-relative path of the link (for example `node_modules/lib-b` or `node_modules/@s/b`), even when the linked `node_modules` itself lives outside the repository. An approximate reference never excuses a failure: the failure is not attributed to the dispatch, and the check is reported **unverifiable**. Exemptions and limits:

- Only a real path whose parent directory is `node_modules` (or `node_modules/@scope`) counts as a package store and is exempt. That exemption also covers an outside real path whose parent happens to be named `node_modules`. Dot-entries such as `node_modules/.cache` are ignored. A link that resolves inside the repository is still covered by `workspace-link-drift`.
- Residual limits: nested links (`node_modules/<pkg>/node_modules/<dep>`, and `.pnpm/*/node_modules/<dep>` for a transitive `link:`) and yarn PnP `portal:`/`link:` are not detected. In roles mode on OpenCode v2, a `portal:`/`link:` spec in `package.json` is still read as a declared dependency edge: its target joins the dispatch perimeter, but it is never pinned, so the reference does not cover it (see [Dependencies outside node_modules](#dependencies-outside-node_modules)).
- Cost: in a worktree whose `node_modules` is a junction to another checkout, every package link into that checkout is an `external-link`, so failing tests there are unverifiable.

### Process limits (all platforms)

- **What a normal exit leaves running** (QA-G-5). When a verification command exits on its own, what it left in the background is ended with it on POSIX: the run's process group is killed when the run settles (`cmd &`, a child that was not waited for). A descendant that left the group (`setsid`, Node's `detached: true`) is not reached. On Windows nothing is swept after a normal exit: the orphan sweep (a PowerShell start, 0.2–6 s of CPU) runs only for a deadline or an abort, so a detached or background descendant of a passing command keeps running outside the verification slot, and repeated verifications can accumulate them.
- **Unhandled signals.** Runs still in flight when opencode exits are killed from a `process.once("exit")` hook. Death by an unhandled signal (SIGTERM, SIGHUP, Ctrl-C, per the host's policy) skips that hook on every platform, POSIX process groups included, so those runs are not killed by the router.

### Windows limits

- **Junction-based `node_modules` at the reference.** The reference worktree links the live tree's `node_modules` with directory junctions. A reference rerun therefore uses today's installed dependencies, not the dependencies from dispatch time. Cleanup takes care not to follow those junctions into the live tree.
- **8.3 short paths.** A project directory (`ctx.directory`) or `%TEMP%` spelled as an 8.3 short path (`C:\Users\ABCDEF~1\…`, the default `%TEMP%` spelling on many hosts) is supported. The recheck resolves the runner and maps paths with the native realpath (long form). Before Phase 3.1 (QA-2.4-23, E2E-2), every reference rerun on such a setup was unplannable (`runner not installed`), so introduced failures were accepted with a caveat.
- **Orphan processes.** Abort kills the process tree of the run. A descendant whose parent died before it was pinned, such as a detached grandchild of a short-lived middle process, cannot be attributed safely and is **not** killed. The run still resolves within the 2 s kill grace (`KILL_GRACE_MS`), and the report notes any force-closed output streams.
- **Tree kill of a running command.** On a deadline or an abort, the tree of a command that is still running is ended the way the orphan sweep ends one, never with `taskkill /T` (#256). The command is pinned by a handle against the time it was spawned. Its tree comes from one process snapshot, a child only when it was created after its parent. Every process is ended through its handle, deepest first and the command last, then what they started since. The same kill ends the snapshot's `git` and every bounded process of the router (`router_git`, `router_run`, the executor's `git`) on a timeout or abort, and, from the exit hook, every run still in flight when opencode exits: one PowerShell for all of them, at most 10 s. It calls no cmdlet, so its Windows PowerShell 5.1 start takes about a second instead of a module discovery (~16 s on a long module path). It has 5 s. Its PowerShell, like the sweeps', runs in LocalAppData (else the Windows directory): never the project, and never the temp directory, which a PowerShell still waiting there would keep busy. A kill that is skipped closes the script's stdin and ends it; the snapshot's `git` is held for a dispose until its tree kill reported. When it cannot run, hits that limit or cannot pin the command, the command alone is killed through its own handle, and its tree may still run: the run appends `[tree kill unavailable: <why>; only the command was killed]` to stderr if it has not settled yet (the snapshot's `git` logs it once per process, `router_git` and `router_run` warn). A tree it could not see to its end adds `[tree kill incomplete: pid <root> (<why>)]`. It is never replaced by `taskkill`. Until the kill has pinned the command, the kill grace leaves the command to it: a command killed first could free its PID before the kill pins it, and its tree would be out of reach. The kill waits for its go-ahead once the command is pinned, as the orphan sweep does: a command whose exit this process saw first is not killed at all (its PID may already be another process's), and its leftovers are swept as after any exit. A run's journal keeps its root until the kill reported.
- **Tree kill under Constrained Language Mode.** Under AppLocker or WDAC, Windows PowerShell runs in Constrained Language Mode and the tree kill exits at once (exit 3), as the orphan sweep does. A timed-out or aborted command is then killed alone, through its handle: what it started (`npm`, `vitest` and its workers below `cmd.exe`) keeps running, and the run says `[tree kill unavailable: PowerShell is not in FullLanguage mode (exit 3); only the command was killed]`. Before #256, `taskkill /T` (a native program, which that mode does not stop) ended those trees, with the PID-reuse risk this kill removes.
- **Orphan sweep needs FullLanguage PowerShell.** The sweeper runs Windows PowerShell 5.1 and needs FullLanguage mode. Under Constrained Language Mode (AppLocker/WDAC) it exits at once and kills nothing; the run appends `[orphan sweep unavailable: <reason>]` to stderr if it has not settled yet. It never runs `taskkill /T`, which follows parent PIDs at kill time, reused ones too (#246): each tree comes from one process snapshot, a child only when it was created after its parent, and every process is pinned against its own creation time and ended through its handle, deepest first, then what they started since. One tree that fails does not stop the others. A tree it could not see to its end (the snapshot or a follow-up query failed, the tree still grew after three rounds, or its sweep failed) adds `[orphan sweep incomplete: pid <root> (<why>)]` to stderr if the run has not settled yet. The kill phase now takes longer with many roots (a follow-up query per root, and up to 5 s each for its processes to exit); the sweeper's 60 s limit still bounds the whole sweep, and the kill grace still bounds the run.
- **The tree kill under CPU saturation.** A load that slows the tree kill's PowerShell past its time limit (5 s, 10 s from the exit hook) can leave part of a tree running; the command itself is then killed alone. The exit hook ends the trees one after the other, each with its follow-up rounds (up to 5 s for its processes to exit, and a query per round), within its one 10 s limit, so with several runs in flight a slow tree can leave the later ones to the fallback: each of their commands is killed alone. It also ends the trees of the snapshot's `git` and the router's bounded processes whose own tree kill was still running.
- **Low priority is applied after spawn.** On Windows, `lowPriority` lowers the direct child right after it is spawned; descendants inherit the class when created. Anything the child spawns before that call runs at normal priority. The window is tiny, but it is not a guarantee.

## Checker (Independent Grader) Verifier

Builds a skeptical grading prompt from the DoD criteria + assembled artefact and dispatches to a **fresh** grader session:

- Structural producer ≠ grader guarantee, plus a defensive sessionID-inequality check.
- Grader tier = `atLeastProducerTier(producer)`, raised to `verify.minGraderTier`, never below the producer.
- Grader temperature is configured via `graderTemperature` (default `0`). V1's
  `chat.params` hook skips it when the host sets `capabilities.temperature: false`.
  V2's context hook omits it unless the exact `providerID/modelID` is listed in
  `graderTemperatureModels`; v2 exposes no model temperature capability flag.
  Set `graderTemperature` to `null` to remove any temperature value from grader params,
  including one set earlier or on a v2 allowlisted model.
- Prompt is anti-rubber-stamp: cite evidence per criterion, default to FAIL on any uncertainty, no benefit of the doubt.
- Grader must return strict one-line JSON `{"pass":boolean,"reasons":[...]}` — unparseable response → FAIL.
- All artefact text, file paths, declared outputs, and grader reasons are scrubbed before reaching or leaving the grader.

## Two Wirings, One Gate (GA-5)

### (i) verify-dispatch — advisory

Observes the built-in `task` tool's after-hook (`<task_result>` text + child session's changed files), runs the gate, and appends a scrubbed forcing note when not accepted. Cannot retry a `task` call that already finished.

### (ii) `delegate` tool — authoritative

The plugin-owned `delegate` tool produces via the OpenCode client, runs the gate, and on FAIL hands off to the Layer-3 escalation ladder. Returns only an accepted result or an honest `status: unmet`. Never returns a fake pass.

## Time-boxes

`session.prompt` has no client-side bound, so a model or transport that never answers would leave a delegation waiting forever — no status, no disposal, nothing for the ladder to act on. Three ceilings in `src/verify/timeout.ts` turn "never returns" into an honest failed attempt:

| key | default | bounds |
|---|---|---|
| `delegateTimeoutMs` | `600000` (10 min) | one producer `session.prompt` turn |
| `graderTimeoutMs` | `120000` (2 min), the bundled `tiers.json` value for every grader tier | one grader `session.prompt` turn |
| `gateBudgetMs` | `300000` (5 min) | the whole acceptance gate, grader ladder included |

**Fail-closed, in both directions.** A gate that runs out of budget never passes: it is `unverifiable` with the reason `verification gate timed out after <n>ms`, rendered `[router ⚠ UNVERIFIED: none]` (returned with that caveat by default, rejected under `strictUnverifiable`), and a failure the gate had already observed before the timeout still rejects it — because the one thing worse than a slow verifier is a fast fabricated pass. And an unusable configured value (zero, negative, non-finite, non-numeric) falls back to the *default* ceiling, never to "no ceiling"; `validateEnforcement` already rejects those in `tiers.json`, so `timeoutMs()` is defence in depth for config that reaches the runtime through an override layer or a hand-built `RouterConfig`.

**A real cancellation, not an abandoned wait.** Every call site pairs the rejection with `session.abort` — directly, or via `disposeChildSession`, which aborts before it deletes. The abort is a genuine server-side call, so the underlying turn actually stops.

**The gate's abort is scoped to its own delegation.** Each `accept()` call tracks the grader sessions *it* opened and aborts only those. The wiring-global grader set is shared by every concurrent delegation, so aborting that here would kill a healthy grader belonging to someone else's work — reachable with the shipped config, where deterministic checks (up to 120 s per command) and the grader ladder (up to 120 s per turn) share one 300 s gate budget.

**Producer failure is not a timeout special case.** A producer that throws (including on its own ceiling) short-circuits to `pass: false` with `producer failed: <message>`; the gate is not even opened. A non-timeout gate error reports `verification failed (fail-closed)`. `RouterTimeoutError` is a distinct class precisely so these three stay distinguishable instead of collapsing into one message.

## `cwd`-scoped verification

A delegation may declare a `cwd`. When it does, verification is scoped to that directory instead of the router's own:

The native `task` tool has no `cwd` argument: declare `cwd: <dir>` inside its `[acceptance]` block when the producer works elsewhere (for example, in a git worktree). Paths may be plain or surrounded by single or double quotes. A non-empty `args.cwd`, when a tool supplies one, wins over the block's `cwd`; the custom `delegate` tool follows the same rule, including deferred `router_verify` checks. No directory is inferred from free prompt text.

```text
[acceptance]
cwd: "/path/to/worktree"
check: testsPass
[/acceptance]
```

- **Deterministic checks.** `resolveBaseDir` (`src/verify/paths.ts`) resolves the effective base: no `cwd` → the router's directory (byte-identical to the previous behavior), an absolute `cwd` → that path, a relative one → joined onto the router directory. Every `fileExists`, `fileContains`, and command check then resolves through `resolveAgainst` and runs with `cwd` set to that base.
- **The grader session.** `req.cwd` is passed as `query: { directory: req.cwd }` when the grader session is created. Naming the directory in the prompt text is not enough: without the query parameter the grader's own tools resolve against the router's cwd, so it would report "file not found" for files that are plainly there.
- **The producer is deliberately NOT scoped.** Only the verification side takes the `cwd`. The producer runs where OpenCode put it.

An absolute check path bypasses the base directory entirely, and the failure reason says so — it names the path that was actually checked rather than claiming the file was missing "in `<cwd>`", a directory the check never looked in.

As a safety net, if the changed-file list is non-empty and **every** path is absolute and outside the effective base, the deterministic gate skips checks and returns **unverifiable**, with this reason (also a caveat): `the producer changed files only outside <base> (e.g. <firstPath>); checks run there cannot see them. Add "cwd: <dir>" to the [acceptance] block to verify where the work landed.` Any relative path or any path inside the base preserves normal checking, unless the change set is mixed (next paragraph); sibling-prefix directories are outside. Both sides are compared as canonical paths (`canonicalPath` in `src/verify/dispatch.ts`, injected through `GateDeps.canonicalPath`), so a Windows 8.3 short name, a symlink or a junction to the base is not mistaken for another directory. The all-outside rule applies to the grader branch too, and a relative path that climbs out of the base (`../x`, resolved against the base) counts as outside. The grader path therefore also refuses a deliverable that the producer wrote outside the cwd.

A **mixed** change set (at least one path outside the change root, and at least one path inside it; a relative path counts as inside unless it climbs out of the root, like `../x.ts`) is also **unverifiable**, on both the deterministic and the grader branch, with this reason (also a caveat): `the producer also changed files outside <root>: <outside paths>; checks scoped to <root> cannot see them, so the change set cannot be verified as a whole. Verify those paths in their own repository, or dispatch that work separately.` At most five outside paths are named, then `and N more`. Without it the runner would drop the outside paths with a note and the scoped checks on the inside ones would pass; a grader checks against, and runs in, the working directory. `<root>` is the git top-level of the tree snapshot the change set was observed in (`Artefact.changeRoot`; for a deferred `router_verify` the root recorded at registration), not the `cwd`, so edits in sibling packages of one monorepo are not flagged; without a snapshot root the effective base stands in. There is no exemption for the temp directory: a scratch file written outside the repository by a write tool, mixed with repository edits, makes the result unverifiable. The all-outside rule above still runs first, with its own message. The usual `strictUnverifiable` policy applies: accepted with a caveat by default, rejected when strict.

#### Branch switch

A switch of the verified working tree to another branch, or a rewrite of its history, makes the result **unverifiable** instead of a pass on the other branch. Before, the diff between the two heads became the change set, so the checks verified another branch.

**Head state.** The dispatch reads a cheap head state: one `git rev-parse --show-toplevel HEAD --symbolic-full-name HEAD` plus `git rev-list --walk-reflogs --count HEAD` (top-level, HEAD, branch name, reflog entry count). It is kept even when the full snapshot is contaminated or unavailable, and each git process gets the whole `baselineTimeoutMs`. The gate reads it again and applies `treeMove`, in this order:

1. another top-level → **relocated**;
2. another branch name → **switched** (`moved` when both sides are detached);
3. both reflog counts known: a count that shrank → **rewritten** ("the reflog has fewer entries than before"); the same count with another HEAD → rewritten ("HEAD moved without a reflog entry");
4. a reflog window since the dispatch (`readReflogWindow`: `git log -g -n <k+1> --format=%H%x09%gs HEAD`) is judged by what moved HEAD. It must start at the dispatch head and end at the current head, otherwise the result is rewritten ("the reflog window does not line up with the recorded HEAD"). An entry whose commit equals the previous entry's is HEAD-neutral and ignored (`git stash`, an unstaging `git reset`, a checkout of the current branch, `merge --abort`, `cherry-pick --abort`). An entry that moved HEAD is accepted only for commits (including amend, initial and merge), `merge`, `cherry-pick`, `revert`, `am` and `pull` without rebase. Anything else that moved HEAD is rewritten: checkout, reset, rebase, `pull --rebase`, and an unnamed `update-ref` ("an unnamed reflog entry"). Commits alone, also on a detached HEAD, are no move;
5. no window, or a reflog count of 0 (reflogs disabled) → the name rule decides, which fails closed on an unknown branch.

The reasons (also caveats). `<when>` is "during the dispatch" or "since the producer returned"; `<A>` and `<B>` are each one of `branch <name>`, `detached HEAD at <7-char sha>` or `an unknown branch`:

- switched: `the working tree <root> switched from <A> to <B> <when>; the checks would verify another branch. Check out <A> again and re-dispatch, or send a fresh [acceptance] block on the current branch.`
- rewritten: `the working tree <root> moved or was rewritten <when> (reflog: "<detail>"); the checks could verify a tree without the producer's work. Re-dispatch, or send a fresh [acceptance] block.` The detail is cleaned and at most 120 characters.
- relocated: `the working tree <root> is now <root2> <when>; the checks would verify another tree. Re-dispatch in the intended worktree.`
- `the working tree <root> switched from <A> to <B> since the attempt that introduced this acceptance; …` for a carried role attempt (below).
- `cannot confirm the branch of <root>: …` in the cases below.

**Fail closed.**

- If there was no repository, or HEAD was unborn, when the dispatch started (the producer runs `git init` or makes the first commit), nothing is compared and nothing is refused.
- If the dispatch head read failed, the dispatch snapshot's head and branch stand in. Only when both are unknown: `cannot confirm the branch of <root>: the working tree could not be read when the dispatch started, so the checks could verify another branch. Re-dispatch, or send a fresh [acceptance] block.`
- A reflog that grew but whose entries cannot be read → rewritten ("the reflog entries could not be read").
- Dispatch head known but gate head unreadable → the snapshot name comparison is the fallback.
- On a move the commit diff is not run (`committed` "unavailable"), so no path from the other branch enters the change set.
- A switch during the dispatch on the deferred path is not deferred: the required gate refuses it, and a switch the deferred finish detected is carried to the gate even if the gate's own read misses it.

**`router_verify`.** The registration records the head state at return (root, head, branch, reflog count). `router_verify` reads it again, in parallel with its other work, and applies `treeMove` "since the producer returned"; it no longer depends on the full snapshot for this check. `cannot confirm the branch of <root>: the working tree could not be read at router_verify, so the checks could verify another branch. Run router_verify again, or re-dispatch.` is given only when the head state cannot be read. It is retryable: the tool reports the handle as not judged and asks for another `router_verify` call. Entries registered without a root or reflog use the name rule only.

**Roles.** A **carried** role attempt (a resume that re-checks an earlier attempt's acceptance block) inherits the lineage's branch check: its tree is compared with the tree of the attempt that introduced the block. A switch found by any attempt is stored in the lineage and inherited, and an inherited reason is prefixed "in an earlier attempt of this acceptance: ". A switch the deferred finish saw is folded into the attempt before the lineage records it. A "cannot confirm" reason is not recorded as the lineage's switch. A carried attempt with no readable tree, while the introducing attempt recorded a branch, gives `cannot confirm the branch of <root>: the working tree could not be read for this carried attempt, so the checks could verify another branch. Send a fresh [acceptance] block, or re-dispatch.` Carried attempts compare names and heads only; the reflog window applies within one dispatch and between return and `router_verify`.

**Limits.**

- One branch checked out in two worktrees (`--ignore-other-worktrees`): commits made in the other worktree move this HEAD on the same branch and become part of the change set.
- A same-branch history rewrite across a roles lineage is not detected (carried attempts compare names and heads only).
- The dispatch-time head read may complete after the producer's first git command when `VERIFY_WAIT:0s`.

#### Unobservable writes

A pass on an **empty change set** is not a verified pass when the producer ran a tool whose writes the router cannot observe. The router attributes changes from the tree snapshot and the write tools' own events; a `bash` or `router_run` script, a Code Mode `execute` call, an MCP tool or a tool the router does not know can write without either. The result is **unverifiable** (also a caveat), on the deterministic and the grader path and at `router_verify`:

- `no change was observed in <root> but the producer ran <tools>; a write those tools made cannot be seen, so this is not a verified pass`

Which tools count:

- **Unobservable writers**: every tool that is neither a write tool nor non-writing, among them `bash`, `router_run`, Code Mode `execute`, MCP tools (named `<server>_<tool>`) and unknown or custom tools.
- **Delegating tools**: `task`, `delegate` and `subagent` always count as writers, because a nested child's writes are not in the producer's lineage. They still do not contaminate captures. Every delegating producer with an empty change set therefore gets the caveat.
- **Non-writing** (not counted, and they leave an in-flight change capture alone, see [Dispatch capture and unknown tools](#dispatch-capture-and-unknown-tools)): the existing non-writing names (`NON_WRITING_TOOLS`) plus the exact names `router_git_status`, `router_git_log`, `router_git_diff`, `router_git_show`, `router_git_blame`, `router_git_ls_files`, `router_request_authority`, `context7_resolve-library-id`, `context7_query-docs`, `context7_get-library-docs` and the Brave search tools. A name prefix is not trusted.
- A writer is counted in the before-hook once the guard allows the call, so a call that errors or throws still counts.
- Tool names are matched case-insensitively and sanitised in the caveat. Known limit: the allow-list is exact names, so a user MCP server named `router`, `context7` or `brave` that exposes those exact names would be treated as non-writing.

A non-empty change set carries no such caveat: the observed changes are checked as usual. The writers of a role lineage are folded across its attempts, so a carried attempt keeps the tally. The usual `strictUnverifiable` policy applies: accepted with a caveat by default, rejected when strict.

## Checks in other repositories

A role dispatch edits one repository, its work root `W`. A check of the `[acceptance]` block may still run in another repository of the read set, for example a consumer of `W`. Each check takes two optional keys:

```text
check: testsPass cwd="D:\git\app-a" scope=full
```

- **Syntax.** `cwd=<dir>` is where the check runs; `scope=affected|full` (case-insensitive) says whether `testsPass` and `lintClean` run on the affected files or in full. Roles mode on OpenCode v2 only.
- **Where `cwd=` may point.** A relative `cwd=` stays inside `W`; one that leaves `W` is refused even when it lands in the read set. An absolute `cwd=` must be inside `W` or in the read set (see [Read set](./ROLES.md#repositories-below-parent-directories-cross-repo)). A check with only `scope=` runs where the block runs. A `cwd=` is refused as text, before any filesystem probe, when it is a UNC or device path (`\\…`, `//…`), has a `.git` segment (case-insensitive, with any trailing dots or spaces: `.git.` and `.git ` name `.git` on Windows), or, on Windows only, has an 8.3 short-name segment (`PROGRA~1`; `my-library~2` and a POSIX `backup~1` are ordinary names). A `cwd=` whose resolved path has a `.git` segment (a link or junction into `.git`) is refused too. These are refused with the same `is outside the work root <W> and its read set` reason as any other `cwd=` outside. A placement inside `W` is never treated as another repository: a nested `.git` in `W` (a vendored repository, a fixture) does not make it one.
- **Refusals.** The first offending check refuses the whole block: the verdict is **unverifiable** and nothing runs, whichever verifier the DoD names.
  - `check <n> (<kind>) cwd=<text> is outside the work root <W> and its read set; nothing ran`
  - `check <n> (<kind>) scope=<text> is not affected or full; nothing ran`
- **Tier dispatches.** On OpenCode v2 a tier dispatch (no routed role) honours no per-check `cwd=`: it is unverifiable and nothing runs, `check <n> (<kind>) cwd=<text>: a per-check cwd= is honoured only in roles mode; nothing ran`. A `scope=` alone is ignored there. On OpenCode v1 the keys are ignored (v1 is in feature freeze).
- **Changes are captured in `W`.** The change set is always the one observed in `W` (I2); a check in another repository does not move it. With placed checks, every changed path must lie inside some check root (the repository of a placed check, or `W` for an unplaced one); otherwise the verdict is unverifiable: `the change in <paths> is not covered by any check root (<roots>); nothing ran` (I3); `<roots>` reads `(no check root)` when no check root is known. When the change baseline is unavailable the change in `W` is unknown, not empty: unless an unplaced check, or a check whose repository top contains the change root, runs there (a check in a nested repository inside `W`, such as a submodule or vendored repository, does not cover it), the verdict is unverifiable and nothing runs: `the change in the work root could not be observed and no check runs there (<roots>); nothing ran`.
- **A check in another repository.** `testsPass` and `lintClean` must use `scope=full`, because affected tests cannot be attributed to a change in `W`. The one exception is a `testsPass` with an explicit `scope=affected`, which runs the consumer's tests related to the change in `W` (see [A consumer check with scope=affected](#a-consumer-check-with-scopeaffected)). A `lintClean` without `scope=full`, or a `testsPass` without any `scope=`, is unverifiable and does not run: `check <n> (<kind>) runs in another repository (<cwd>) and must use scope=full: affected tests cannot be attributed to a change in the work root`. A failure of any check in another repository is **unverifiable, never a fail**: `a check in another repository (<cwd>) failed; the change under verification is in the work root, so this failure can be neither excused nor attributed: <reason>`. Such a check gets no reference: `the check runs in another repository; the dispatch reference covers the work root only`.
- **Consumers.** A working-set worktree whose `node_modules` links into `W` is a consumer of `W`. So is one with no such link that declares a dependency edge into `W`'s repository (see [Dependencies outside node_modules](#dependencies-outside-node_modules)), for example an uninstalled `file:` dependency. A pass with a change and no `testsPass`, `buildPasses`, `lintClean` or `run` check placed in the consumer is **UNVERIFIED**, with the check to add: `<name> at <root> links this work root (node_modules/<entry>) and no check ran there; add a check such as: check: testsPass cwd="<root>" scope=full`. For an edge consumer the parenthesis names the edge instead, never its raw spec: `links this work root (<via>)`, where `<via>` is the edge's label (for example `package.json dependencies (file:)`), followed by ` in <file>` (the declaring file, relative to the consumer) when the label does not already start with that file name. A `fileExists` or `schemaMatch` check in the consumer does not count. An unavailable change baseline counts as a change. When consumer discovery stopped on its budget before finishing a worktree, a pass with a change (or an unavailable baseline) is likewise **UNVERIFIED**, once per worktree: `consumer discovery stopped before finishing <name> at <root>; a repository there may link this work root unchecked; add a check such as: check: testsPass cwd="<root>" scope=full`. A `testsPass`, `buildPasses`, `lintClean` or `run` check placed in that root clears it, as for a consumer. An empty, available change set and a fail carry no such caveat.
- **Deferral.** A dispatch with per-check keys may be deferred like any other (`VERIFY:deferred`, the default); see "Deferred verification across repositories" below. It is verified at once, not deferred, only in the cases listed there.
- **No run signal.** A dispatch where any check has its own `cwd=` (even a relative one inside `W`) gives no run signal at all to the [outcome signals](./ROLES.md#outcome-signals).

A link into a repository that was pinned at dispatch and has not changed since keeps the reference exact (link pins): it is not an `external-link`, see [Package links to outside code](#package-links-to-outside-code).

### Dependencies outside node_modules

A role dispatch's perimeter also holds the repositories `W` declares a dependency on outside `node_modules`: its declared dependency edges (OpenCode v2, roles mode; inert on v1, no config key). The router reads them as text from `W`'s files; repository code is never evaluated, and a malformed file is skipped.

- **What is read.**
  - `package.json` of `W` and of each of its workspace packages (`workspaces`, an array or `{ "packages": [...] }`): `file:`, `link:` and `portal:` specs (a `file://` URL counts as `file:`) in `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `overrides` (nested objects included), `resolutions` and `pnpm.overrides`. Tarballs, `workspace:`, `npm:`, git and URL specs, and a bare path without a protocol (`"../x"`), are not edges; `pnpm-workspace.yaml` is not read.
  - `tsconfig.json`, `jsconfig.json` and the `tsconfig.*.json` files at the root of `W`, and the `tsconfig.json` of each workspace package, parsed as JSON with comments: `extends` (a relative or absolute path; a package name is resolved through `node_modules` and is not an edge; the chain is followed only inside `W`), `references[].path`, `compilerOptions.paths` (the static prefix of each value, before its first wildcard, joined to `baseUrl`), `compilerOptions.baseUrl`, `rootDirs` and `typeRoots`, and the static prefix of each `include` and `files` entry. Outputs (`outDir`, `declarationDir`, `tsBuildInfoFile`) are not read.
  - Python editable installs in a virtual environment inside `W` (`.venv`, else `venv`, holding `pyvenv.cfg`; its `Lib/site-packages` or `lib/python3.*/site-packages`): the path lines of `*.pth` files (an `import` line is skipped, never run), the first line of `*.egg-link` files, and the `MAPPING` values of setuptools editable finders (`__editable___*_finder.py`), read as text and never executed.
  - Go: `replace … => <local path>` in `go.mod` and `go.work`, and `use` in `go.work`. A replacement by a module path is not an edge.
- **Admission, by text first.** A target is resolved, as text, against the directory of the file that declares it. A UNC or device path, or a target outside every `routing.repoParents` entry and every working-set worktree, is not admitted, with no filesystem call. A target under a `node_modules` segment is skipped (package links cover it), as is one in `W`'s own repository or in another worktree of it; a Python path line outside every parent is dropped silently. Otherwise the nearest existing directory of the target is resolved (a `dist/` not built yet resolves to its repository); its real path must still lie below a parent or inside a working-set worktree (a junction leading out is not admitted), and the git top level of its repository is admitted as a link target's is (`routing.repoParents`, `routing.repoDepth`, `routing.repoExclude`).
- **In the perimeter, never pinned.** An admitted target is a root of the perimeter: it is observed for I4 (a change there during the dispatch, while an unattributable writer ran, makes the result unverifiable) and named in the verified-scope line (I8), and it counts toward the perimeter's 16 roots (past them it is kept, named `<name> (not observed)`). It is never pinned, so the reference does not cover it. A link and an edge into one repository are one root, the link, which is pinned; an edge into a working-set worktree leaves it a working-set root, not pinned. A target that is not admitted is never observed and never refused: the verified-scope line names it `<name> (not admitted)`, by the last segment of its path.
- **Edge labels.** A router line names an edge by a fixed label, never by its spec: `package.json <field> (<protocol>)`, where `<field>` is one of `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `overrides`, `resolutions` and `pnpm.overrides`, and `<protocol>` one of `file:`, `link:` and `portal:` (for example `package.json devDependencies (link:)`); `tsconfig extends`, `tsconfig references`, `tsconfig paths`, `tsconfig baseUrl`, `tsconfig rootDirs`, `tsconfig typeRoots`, `tsconfig include` and `tsconfig files` (a jsconfig too); `python editable install`; `go.mod replace`, `go.work use` and `go.work replace`.
- **Consumers.** A working-set worktree with no `node_modules` link into `W` is a consumer of `W` when one of its declared edges (the same kinds, read in that worktree) lies inside `W`'s repository; see "Consumers" in [Checks in other repositories](#checks-in-other-repositories) for the caveat, `links this work root (<via>)`, where `<via>` is the edge's label, followed by ` in <file>` (the declaring file, relative to the consumer) when the label does not already start with that file name. The match is by text: the edge's target, resolved against its declaring file's directory, is compared with `W`'s git top level as given, as its real path, and as spelled below every spelling of a `routing.repoParents` entry (so a `file:` edge written through a junction-spelled parent is a consumer too). An edge that reaches `W` only through another junction is not seen, and a target under a `node_modules` segment is not a consumer edge.
- **At `router_verify` (S11).** An admitted edge target is frozen at return and observed again with the link targets, with the same caveats (see [Deferred verification across repositories](#deferred-verification-across-repositories)). When the producer returns, the router reads `W`'s links and edges again:
  - A dependency the producer added during the dispatch is snapshotted then, within the deferral bound, and frozen: unchanged at `router_verify`, it adds no caveat; changed since the return, it is "changed". One that cannot be observed within the bound, or more new dependencies than the perimeter's 16 roots leave room for, means the dispatch is verified at once (no handle). One that is not admitted is named `<name> (not admitted)` in the verified-scope line, as a dispatch-time one.
  - A dependency the producer removed during the dispatch is not observed again at `router_verify`, unless `W` declares it again; then it is "changed". This needs a complete read at return: when a bound cut it, nothing is taken as removed.
  - A dependency added after the return is "changed".
- **Bounds.** Each file is stat'ed before it is read, and a file over 1 MiB is skipped. Per root: at most 64 distinct targets, 128 files and 64 workspace packages (528 files and 256 packages when the edges of a working-set worktree are read for consumers), from at most 64 `workspaces` patterns whose listings read at most 8000 entries in total; 8 root `tsconfig.*.json` files; an `extends` chain at most 4 deep, at most 8 entries of one `extends` array; `overrides` at most 4 levels deep; one site-packages listing of at most 4000 entries, and at most 64 `.pth`, finder and `.egg-link` files. A spec longer than 4096 characters, or a target more than 32 directories below its parent, is not admitted, with no filesystem call. At most 8 unadmitted targets are named; the others are counted only. When a bound cuts the reading at dispatch, or more than 8 targets are not admitted, the targets cut are not in the perimeter, and the router logs `[verify] dispatch perimeter: declared dependency edges were cut by a bound`. When a bound cuts the reading of a working-set worktree that is not a consumer, consumer discovery reports it as not finished (`consumer discovery stopped before finishing …`, above).
- **Repository text in router lines.** Repository text that the verified-scope line and the S11 caveats quote (a root's name or path, a branch, a head) is capped at 256 characters, with a trailing `…` when cut, then escaped (no control, format or bidirectional characters, no `[` or `]`); an unadmitted edge target's name is at most 64 characters. An edge consumer's `<via>` is escaped the same way. A raw spec is never shown.
- **Limits.** An edge never makes the reference approximate (a documented limit). The reference runs in a worktree of `W` under the temp directory: a relative edge leaving the repository does not resolve there, so a check that loads code through it fails in the reference at import and its failure cannot be excused; an absolute edge loads its target's current code into the reference, not the code at dispatch. Other ecosystems (Cargo `path`, .NET `ProjectReference`, Gradle/Maven, requirements `-e` lines, `pyproject.toml` paths), bundler and test-runner aliases, relative `../` imports in source files, submodules and symlinks outside `node_modules` are not read.

### A consumer check with scope=affected

A `testsPass` placed in a consumer of `W` may scope its run to the change in `W` instead of running in full (OpenCode v2, roles mode; inert on v1):

```text
check: fileExists path="src/index.ts"
check: testsPass cwd="D:\git\app-a" scope=affected
```

- **Opt-in only.** Only an explicit `scope=affected` on a `testsPass` in another repository does this. A `testsPass` there without `scope=`, and a `lintClean` there without `scope=full`, keep the refusal above.
- **vitest 5 only.** The consumer's command must be vitest and its resolved vitest major 5. jest, pytest and other vitest majors are unverifiable (S6, `cross-link-unsupported`): `a change in a linked repository needs vitest 5 to scope: this check runs <kind>`, or `a change in a linked repository needs vitest 5 to scope: the resolved vitest is <version>`.
- **The run.** The router runs `vitest related` in the consumer with the changed files of `W` in every spelling the consumer can reach them by: the real path, `W`'s root as given, and the realpath (as Node resolves it) of each consumer link into `W`. A changed test file of `W` is dropped with a note. A changed `package.json`, lockfile, `tsconfig*.json` or vitest/vite config of `W`, or a file of `W` the consumer's config names as a setup file, is unverifiable (`config-changed`), as in `W` itself.
- **Zero selection.** A run that selects no test is unverifiable, never "no affected tests": `vitest selected no test in <cwd> for the change in <W>; the link may not be followed (resolve.preserveSymlinks, a built entry, or no test imports the changed files): use scope=full`. A consumer whose vitest config sets `resolve.preserveSymlinks: true` lands here: vitest then sees the files of `W` only under `node_modules`, and never relates them.
- **Completeness.** Before the run, the router lists the consumer test files whose content names a package of `W` in an `import` or `require` specifier. A run that did not run each of them is unverifiable: `vitest did not run <n> consumer test file(s) that import the linked repository (<files>); the link may not be followed: use scope=full`. When vitest gives no per-file results the list cannot be checked, and the run is unverifiable too. When the list cannot be built: `cannot check which consumer tests import the linked repository <W>: <why>; use scope=full` (`cross-link-unchecked`).
- **Build output.** Git-ignored build output of `W` (for example `dist/`) is an input only when it was written during the dispatch. When a source of `W` changed after the newest build output, the check is unverifiable (`cross-link-build-stale`): `the build output in <W>/<dir> is older than <rel> changed in the linked repository; rebuild it (e.g. a buildPasses check in the linked repository before this one) or use scope=full`. Rebuild first with a `buildPasses` check in `W`, placed before the consumer check. When the ignored modules of `W` cannot be listed, or are too many: `the ignored modules of the linked repository could not be listed: <W>` (`cross-link-ignored-unavailable`), `too many ignored modules in the linked repository to pass as inputs: <W>` (`cross-link-ignored-over-bounds`).
- **Other S6 reasons.** A consumer vitest config that sets `projects` or `workspace`, or a `vitest.workspace.*` file: `the consumer's vitest projects are not read; use scope=full` (`cross-link-unchecked`). A changed file of `W` that is gone (deleted, or the source of a rename): `changed file gone in the linked repository (deleted or renamed away): <rel>` (`cross-link-gone`). A changed file whose every spelling contains `node_modules`: `the path of <rel> in the linked repository contains node_modules, which vitest never follows` (`cross-link-unreachable`).
- **Verdict.** As for any check in another repository, the check gets no reference (it is `none`), and a failure is **unverifiable, never a fail**. A green, complete run passes.
- **The change in `W` still needs a check there.** The consumer is not a check root for `W`'s change, so I3 still applies: the block needs a check that runs in `W` too (an unplaced check, as `fileExists` above).
- **Limits.** The completeness list holds only static imports that name a package of `W`. A consumer test that reaches `W` only through a relative `../` specifier, a vite alias or a helper module is not in it; when vitest misses such a test, the run can pass without it. The [residual limits](#required-path-the-gate) of `vitest related` apply as well.

### Deferred verification across repositories

A role dispatch with a perimeter (a read set below `routing.repoParents`, a working set of several repositories) or with per-check `cwd=`/`scope=` keys may be deferred (`VERIFY:deferred`, the default). OpenCode v2, roles mode only; on v1 nothing changes.

- **Frozen at return.** When the producer returns, the router freezes the perimeter for the handle: the statuses that I4 (no unobserved writer in a repository of the perimeter) and I8 read, the working-set roots, the observed link targets (with the targets of `W`'s declared dependency edges, and the dependencies the producer added during the dispatch), the check placements and the link pins. A `routing.repoParents` dispatch is therefore deferred by default where it used to be synchronous.
- **Verified at once.** The dispatch is not deferred: it is verified before return (internally the reason `cross-repo`, which is not shown to anyone), when:
  - I4 already refuses at return (a repository of the perimeter changed during the dispatch while an unattributable writer ran);
  - a linked repository could not be observed within the deferral bound;
  - a dependency the producer added during the dispatch could not be observed within the deferral bound, or more were added than the perimeter's 16 roots leave room for (see [Dependencies outside node_modules](#dependencies-outside-node_modules));
  - a check placement is refused, or a v2 tier dispatch carries a per-check `cwd=` (see above). A refusal never reaches the deferred finish: the dispatch is verified at once, with its refusal.
- **At `router_verify`.**
  - The I4 window is the dispatch. It is not decided again: a write made after the producer returned does not turn the verdict.
  - Consumers (see "Consumers" above) are discovered over the frozen working-set roots, at the gate that runs the checks.
  - Link targets are observed again (S11). A link target that changed since the producer returned turns a pass **UNVERIFIED** with a caveat; a fail stays a fail and carries it. A link target that cannot be observed again (no snapshot in time, or a link that cannot be resolved now) is treated as transient: when such targets are all that hold back a pass, the handle is reported as not judged, with the caveat, and stays open; call `router_verify` again for a verdict (until the handle expires). If any target also changed, the pass is UNVERIFIED; a fail stays a fail and carries the caveat. The caveats:
    - `the linked repository <name> at <root> changed since the producer returned; the checks ran against its new state`
    - `the linked repository <name> at <root> could not be observed again since the producer returned`
  - A placement whose path or git top changed since the producer returned runs nothing: `check <n> (<kind>) cwd=<cwd> no longer resolves to the same repository since the producer returned; nothing ran`.
  - A placement that cannot be checked now (an error other than a missing directory, for example `EPERM` or `EBUSY`, while resolving its path) also runs nothing, but the handle is reported as not judged and stays open for another `router_verify`: `check <n> (<kind>) cwd=<cwd> could not be checked since the producer returned (<code>); nothing ran`.
  - Link pins kept for the deferred entry keep the reference exact.
  - After a restart (see [Pending handles survive restarts](#pending-handles-survive-restarts)), the check placements, the unattributed writers and the branch and HEAD at return are restored with the entry, so the placement checks above and the [branch switch](#branch-switch) check run as they did before. The frozen perimeter is not restored: an entry that had one settles `UNVERIFIABLE` with `perimeter lost in restart`, and nothing runs.
- **A full scope defers instead of blocking the return (OpenCode v2).** A dispatch with no changed files and a full-scope `testsPass` used to run the full suite synchronously before the return (it was never passed as "no changed files"); on OpenCode v2 it now defers instead, and for a `delegate` that also means no synchronous ladder. This holds for a `testsPass` check with `scope=full` and for config `testScope: "full"` (OpenCode v1 is unchanged). Config `testScope` does not affect `lintClean`: only a per-check `scope=full` runs lint unscoped, so a `lintClean`-only dispatch with no change still passes without running anything.
- **A placement whose directory did not exist at return** is reported at `router_verify` as `no longer resolves to the same repository since the producer returned` (the message above): nothing runs for that check.
- **What S11 does not cover.** S11 observes the direct link targets of `W` again and notices a link retargeted or added after the return. It does not cover nested link targets, ignored files (for example `dist/`) or skip-worktree/assume-unchanged edits in the linked repository. The reference stays exact only through link pins.
- **Declared dependency edges at S11.** S11 observes the admitted targets of `W`'s declared dependency edges again as it does link targets, with the same caveats, and notices an edge added or retargeted after the return; an edge target is never pinned. See [Dependencies outside node_modules](#dependencies-outside-node_modules).
- **A deferred pass names the producer's repository as it was at return.** Consequences for roles (a "continue and finish" resume of a deferred attempt, detection no longer `deterministic`) are in [ROLES](./ROLES.md#repositories-below-parent-directories-cross-repo).

## `verify` config keys

| key | default | notes |
|---|---|---|
| `require` | `"whenDoDPresent"` | `"never"` disables the gate entirely; `"always"` auto-infers when no block is present |
| `preferDeterministic` | `true` | — |
| `graderPolicy` | `"atLeastProducerTier"` | — |
| `minGraderTier` | — | Floor on grader tier regardless of producer |
| `graderTemperature` | `0` | Numeric values respect v1 host temperature capability and are sent on v2 only for listed models. `null` removes any temperature value, even if set earlier or allowlisted. |
| `graderTemperatureModels` | absent | `string[]`; v2-only exact `providerID/modelID` allowlist (absent means none). Override arrays replace rather than concatenate; `[]` clears it. |
| `requireExplicitDoD` | `false` | Mode A: `true` = demand explicit block, no inference |
| `delegateTimeoutMs` | `600000` | Producer turn ceiling — see [Time-boxes](#time-boxes) |
| `graderTimeoutMs` | `120000` | Grader turn ceiling (bundled `tiers.json`, every grader tier) |
| `gateBudgetMs` | `300000` | Whole-gate ceiling |
| `strictUnverifiable` | `false` | `true` rejects an unverifiable verdict instead of accepting it with a caveat |

Resource-budget keys used by `testsPass` and the deferred path: `failureRecheck`, `baselineTimeoutMs`, `captureWaitMs`, `recheckTimeoutMs`, `slotWaitMs`, `maxConcurrentVerifications`, `lowPriority`, `maxWorkers`, `batchWindowMs`, `pendingTtlMs` and `background`. Their defaults and bounds are in `docs/CONFIG_REFERENCE.md`.

Full schema: see `docs/CONFIG_REFERENCE.md`.

## Examples

### Deterministic (derived kind: `deterministic`)

```
[acceptance]
deliverable: src/parser.ts
check: fileExists path=src/parser.ts
check: buildPasses
check: testsPass command="npm test -- --testPathPattern=parser"
check: run command="node -e \"require('./src/parser')\"" expect="loaded"
[/acceptance]
```

### Checker (derived kind: `checker`)

```
[acceptance]
deliverable: docs/ARCHITECTURE.md
criteria: Document covers data flow from ingestion to storage with a sequence diagram.
criteria: Every public API surface is listed with request/response shape.
criteria: No section is a copy-paste of the dispatch prompt.
[/acceptance]
```

### Mixed — checks win (derived kind: `deterministic`)

```
[dod]
deliverable: src/auth/token.ts
check: fileExists path=src/auth/token.ts
check: lintClean
check: testsPass
criteria: Token expiry is configurable and defaults to 15 minutes per spec.
[/dod]
```

> Because checks are present the block is `deterministic`; the `criteria:` line does not trigger a grader pass. Add a separate `[acceptance]` block with criteria only if an independent grader review is also required.

### Explicit block on a trivially classified dispatch

```
[acceptance]
deliverable: scripts/migrate.ts
check: fileExists path=scripts/migrate.ts
check: run command="npx tsx scripts/migrate.ts --dry-run" expect="0 rows affected"
[/acceptance]
```

> Even if the dispatch would be classified trivial by GA-6, an explicit block is always verified.

## See also

- `docs/CONFIG_REFERENCE.md` — full schema for the `verify` block and all enforcement keys.
- `docs/ESCALATION.md` — Layer 3: what happens after the gate returns `pass: false`.
