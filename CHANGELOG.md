# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Task commits and WIP snapshots now exclude untracked slot dependencies and `.omr-lfs-*` leftovers while
  respecting Git's default ignore file. New files in dependency directories with tracked content are still saved
  unless Git already ignores them (#315).

## [2.18.0] - 2026-12-22

### Added

- **OpenCode v2: a built-in Anthropic capability score table.** The Artificial Analysis Intelligence Index v5.0.2
  score (fetched 2026-12-16; high-effort runs include Claude Code's refusal fallback) per family and effort, low /
  medium / high / xhigh / max: Haiku 19 / 25 / 30 / 35 / 37, Sonnet 26 / 31 / 41 / 50 / 55, Opus 35 / 48 / 52 / 58 /
  59, Fable 54 / 56 / 62 / 62 / 65. `rungCapabilityScore`, `tierCapabilityScore` and `resolveCandidateScores`
  (index-aligned with `resolveCandidates`) return it on v2 and `undefined` elsewhere. It feeds the engine's kernel
  prior and never-down rule, the tier order of roles, health and grader, the validation of `candidates` order and two
  cost doctor findings (below). See
  [CONFIG_REFERENCE.md](docs/CONFIG_REFERENCE.md#built-in-anthropic-capability-score-table-opencode-v2).

- **OpenCode v2: cost doctor `dominated-rung` (info).** A rung that costs more than another rung of the same preset
  without a higher capability score. Listed in `/router`, never in a notice; silent on the bundled presets, on v1 and
  for rungs without a built-in score.

- **OpenCode v2: cost doctor `capability-evidence` (info).** First-attempt verdicts that contradict the built-in
  capability scores: a lower-scored rung that passed at least 0.10 more often than a higher-scored one (20+ verdicts
  each, one-sided z of 1.64 or more). Listed in `/router`, never in a notice.

### Changed

- **OpenCode v2: the delegation depth guard now refuses a dispatch past `enforcement.maxDelegationDepth` in
  `advisory` mode (the bundled default), not only in `enforced`. This is a behavior change.** By default
  (`maxDelegationDepth: 1`), a subagent can no longer start another subagent through `subagent` or `delegate`; before,
  it was warned and allowed. To opt out, set `enforcement.maxDelegationDepth: 2` (one more level) or `null` (no limit).
  `off` and `/bypass on` still allow the dispatch, no other guard changes in `advisory` mode, and OpenCode v1 is
  unchanged (it still warns) (#339).
- **The bundled `anthropic` and `hybrid` presets move to Claude 5.6.** `anthropic` `medium` is now
  `anthropic/claude-sonnet-5-6` and `heavy` `anthropic/claude-opus-5-6`; `hybrid` `heavy` is
  `anthropic/claude-opus-5-6`. Their cost ratios stay 5x (`medium`) and 20x (`heavy`) on both hosts, and on OpenCode v2
  they have no built-in capability score: the built-in tables below do not cover 5.6, because Artificial Analysis
  publishes it only on Index v5.1, which it states is not directly comparable with v5.0.2. The `github-copilot` preset
  is unchanged.
- **`claude-opus-5-6` and `claude-sonnet-5-6` are adaptive-only.** A `thinking.budgetTokens` on them is ignored with a
  warning, since Anthropic documents a 400 for thinking `enabled` and `disabled` on both.
- **OpenCode v2: a built-in Anthropic cost table prices the tiers and `candidates` rungs that state no `costRatio`.**
  Source: Artificial Analysis Intelligence Index v5.0.2 cost per task at list price, fetched 2026-12-16, normalized
  to Haiku 5.5 medium = 1 (one decimal; high-effort runs include Claude Code's refusal fallback). Keyed by model
  family and effort (the `variant` when it is an effort level, else the tier's `effort`), low / medium / high / xhigh /
  max: Haiku 0.4 / 1 / 1.9 / 3.2 / 5.5, Sonnet 1.5 / 2.3 / 4.8 / 12 / 29.5, Opus 2.9 / 7.2 / 10.2 / 17.8 / 29.5,
  Fable 9.1 / 11.2 / 26.7 / 43.6 / 78.1. It covers the measured models only: `anthropic/claude-haiku-5-5`,
  `anthropic/claude-sonnet-5-5`, `anthropic/claude-opus-5-5` and `anthropic/claude-fable-5-2`, each optionally
  followed by a date such as `-20260922`. Any other version (`claude-opus-4-1`, `claude-sonnet-4-6`,
  `claude-fable-5-1`) and any other provider (`github-copilot/*`, `openrouter/anthropic/*`) is not covered.
  Precedence for a tier: an explicit `costRatio` > the `costRatio` its own rung states in `candidates` > the table >
  the tier name's default (1 / 5 / 20). A rung that is not the tier's own takes the table's value by its model and
  variant, else the tier's; the tier's own rung costs what the tier costs. The bundled `tiers.json` drops the
  `costRatio` of `anthropic.medium`, `anthropic.heavy` and `hybrid.heavy` (the Haiku tiers keep 1, the table's own
  value); their Claude 5.6 models are not covered, so they keep 5 / 20 (above). On Claude 5.5 the same tiers price at
  4.8 (Sonnet high), 17.8 (Opus xhigh) and 10.2 (Opus high). OpenCode v1 is unchanged: no
  table, 1 / 5 / 20. A `(model, variant)` that two tiers price differently only because of this version (the table,
  or a `candidates` list that 2.17.0 ignored) is a config notice, not an error: where exactly one side states its
  price, that price applies to both sides; otherwise each tier keeps its own. A difference that 2.17.0 prices (no
  table) have too is still an error. See
  [CONFIG_REFERENCE.md](docs/CONFIG_REFERENCE.md#built-in-anthropic-cost-table-opencode-v2).
- OpenCode v2: `candidates` are checked in capability-score order where both rungs are in the built-in tables; a
  weaker later rung, or a descent caused only by table prices, is a config notice. A later rung whose price descends
  at the 2.17.0 prices (no table) is still an error, as in 2.17.0, even when its capability score is lower.
- OpenCode v2: role, health and grader tier order is the `costRatio` order adjusted by the capability score among
  Anthropic-table tiers, never at the cost of disabling a role. A preset whose `costRatio` order inverts
  `fast`/`medium`/`heavy` but whose capability order does not keeps its roles on v2, with one notice per preset asking
  to check the `costRatio`.
- OpenCode v2: within a tier, a rung's capability score shifts its kernel prior by up to half a rank. The engine's
  never-down rule (a dispatch with `risk: high` and no detection, per rank) also refuses a rung at the pick's rank
  with a lower capability score, and a rung counts as above another when its score is higher; the exploration target
  and resume check use the same comparison.
- **OpenCode v2: a tier `costRatio` that is set must be a number > 0.** `0`, negatives, non-numbers, `NaN` and
  `Infinity` are refused with `tiers.json: '<preset>.<tier>.costRatio' must be a number > 0 (got <value>)`; in an
  override layer the key is dropped with a config notice and the tier falls back to the table or the name default. On
  v1 an invalid tier `costRatio` is not checked, as before.
- The cost advisor recognises an unmodified bundled tier when `tiers.json` omits its `costRatio`: both sides of its
  comparison are now taken with the defaults applied (the bundled `anthropic.medium` and `heavy` omit it on v2).

### Fixed

- **Executor: `router_plan action=status` without `planId` in a session with no plan no longer tells the caller to
  repeat the same call.** The refusal (`no plan for this session`) now says that `action=compile` starts a plan; an
  unknown `planId` keeps the previous hint (#323).
- **Executor: landing with a merge or cherry-pick in progress in the owner checkout names it.** It was reported as
  `git merge failed (exit 128)` (or `dirty`). The landing is now refused as `merge-in-progress` or
  `cherry-pick-in-progress` with the commands that finish or abandon the operation; a revert or a bisect in progress
  still lands (#321).
- **Docs: the OpenCode host allows two levels of subagents by default since 2.6.0 (it was one).** The host would let
  `medium`, `heavy` and the built-in `general` agent dispatch one more level; the router's depth guard refuses it by
  default (see Changed). The README and the configuration reference say so, and how to allow nesting (#339).

## [2.17.0] - 2026-12-11

### Added

- **OpenCode v2: `routing.continuation.budget` continues a held role child once after `NEED MORE: budget` (#288).**
  With `"once"` (default `"off"`, which changes nothing), a role dispatch of a root session whose result is held for
  verification, and whose child's final text claims `NEED MORE: budget` with the budget guard backing the claim, is
  continued by the router on the same session instead of reaching the parent as a partial result. The result stays
  held until the second round ends, and the parent gets one verdict, on the second round's text, with
  `[router] continued once after NEED MORE: budget`. A continuation that cannot start gives the ordinary verdict on
  the first round's text with `[router] not continued: <reason>`; one that fails gives an `UNVERIFIABLE` verdict with
  `[router] continuation failed: <reason>`. Tier agents, plan-executor tasks, dispatches that are not held and
  dispatches recovered after a restart are never continued, and a dispatch is continued once. An interrupt of a
  running parent keeps the dispatches acknowledged before it from being continued and does not stop a continuation
  that is running; an interrupt of an idle parent is not visible to the plugin. The parent sees the held placeholder
  once more, for the second round's report. Ignored on OpenCode v1. See
  [ROLES.md](docs/ROLES.md#continuing-a-budget-stop) and [OPENCODE_V2.md](docs/OPENCODE_V2.md#continuing-a-budget-stop).

### Fixed

- **OpenCode v2: a background dispatch whose report reaches the parent before the child's end event no longer logs
  `an end event met an attempt that is not awaiting one` (#328).** OpenCode 2.5.1 hands the parent the child's
  `<background-result>` before the plugin sees the child's end event, so the report started the completion and the
  child's single end event then met it under way: every held role dispatch logged the warning once, on its normal path.
  The first end event after such a report is now expected and logs nothing; a second end event of the same run, or one
  that meets a closed or cancelled dispatch, still warns. The verdict and the rest of the completion are unchanged.
- **OpenCode v2 roles mode: an 8.3 short-name path is refused with a message that says so (#330).** On Windows a role
  child's `read`, `edit`, `glob`, `grep` or `external_directory` path written with an 8.3 segment (`MARQUI~1`), or a
  relative path whose session directory is spelled that way, was refused as "outside this dispatch's work root" even
  when it pointed inside it. It stays refused, and the message now says it uses an 8.3 short name and, when the long
  form lies in the work root, names that long path (`read: <path> uses an 8.3 short name; use the long path <long>
  (8.3 spellings are refused)`). The long path is used only in the message. Paths that are really outside keep the
  earlier text. See [ROLES.md](docs/ROLES.md#repositories-below-parent-directories-cross-repo).

### Documentation

- `docs/GOAL.md` and ADR 0007 (O6) now document the uncounted model turn a `/router-goal` end notice starts.

## [2.16.0] - 2026-12-11

### Added

- **OpenCode v2: opt-in endpoint health preflight (`healthCheck`).** When enabled, before a `subagent` dispatch that
  names a tier, fresh or resumed, the router probes the provider `/models` endpoint (OpenAI-compatible, TTL-cached) of
  the tier's model. When the tier is down, the dispatch keeps the agent it named, with its permissions and its prompt,
  and carries the model, and variant, of the next tier up that is not down; it changes neither tier nor agent. The
  walk follows the preset's tier order (by `costRatio` when every tier has one, otherwise as listed). A tier is down
  when its endpoint is unreachable or does not respond within `timeoutMs`, answers a status other than 2xx, 3xx, 401,
  403 and 429, or does not list the model (an empty `data` included). Unknown, and never escalated: 401, 403 and
  429, a redirect (never followed), a 2xx without a usable model list, a provider without a `baseURL`, a provider
  listing that fails (for `ttlMs`). A tier set to `probe: false` is never probed and stops the walk. A model the
  caller pins on a fresh dispatch skips the preflight. A config reload is honoured by the next dispatch, and by the
  grader once the plugin re-reads it. Inert on OpenCode v1, and on v2 unless `healthCheck.enabled` is `true`. Config:
  `healthCheck: { enabled, ttlMs (default 45000), timeoutMs (default 1500), probe: { <tier>: boolean } }`.
- **OpenCode v2: under `routing.engine: "enforce"` the health preflight keeps the engine's choice unless it is down.**
  The agent the engine routes an escalated dispatch to is always kept; the escalated model replaces the engine's only
  when the model the dispatch ended on is down. The decision row's reason ends with a `health: …` note.
- **OpenCode v2: the acceptance grader's tier is checked before the grader is dispatched.** The grader runs through the
  host's native runner, which fires no plugin tool hook, so a tier whose box had gone away made every verification
  `unverifiable` (`no route for model '<id>'`). With `healthCheck.enabled`, the grader's tier is checked with the same
  resolver and the same cached probes as dispatches, and the grader runs on the next tier that is not down; its
  timeout follows that tier and the verdict records the model used.

### Fixed

- **A plan whose repository's install step leaves a git operation in progress no longer pauses at its first
  integration.** The install runs in every slot, the integration and `ci` slots included. When it left a merge or a
  cherry-pick in progress (a `MERGE_HEAD` or `CHERRY_PICK_HEAD` in the worktree's git directory) with a clean tree, only
  task slots were checked: the queue reset the integration slot when its HEAD differed or `git status` was not empty,
  and neither shows an operation in progress. The first fast-forward then failed (`git merge failed (exit 128)`), the
  plan paused with a critical item, and unpausing failed the same way. This is not a 2.15.2 regression: the integration
  slot never had the check. Now every acquisition of an integration or `ci` slot in which an install ran (a new or
  recreated slot, a re-install after a manifest change, a repaired stage) gives the slot the same proof a new task slot
  gets, and resets it when the proof fails. A slot that is already leased is checked the first time it is handed out
  after the plugin starts, in a new process or after a reload of the plugin in a running one: a read of its git
  directory (the slot-pointer verification, then one `lstat` per entry, no git process) must show no merge,
  cherry-pick, revert or rebase in progress, and the slot is reset otherwise; a bisect is left alone (the reset does
  not end it, and it does not stop a fast-forward). Once is enough: an install is followed by the proof at the
  acquisition where it ran or by a second reset, and a git operation the plugin starts in the slot is finished or
  aborted by whoever holds it, or reset by the next step that uses the slot, so a later hand-out reads and resets
  nothing. After a reload of the plugin in a running process, that first check can meet a revert the previous instance
  is still building (one that outlived its shutdown wait): the slot is reset under it, the revert's commit fails or is
  left on no branch, and the integration branch does not move. So a plan that was already paused this way, or whose
  process stopped before the proof ran, is repaired the first time a new process acquires its integration slot (the
  integration resume after a restart, which taking up this fix needs anyway), not by an unpause in the process that
  paused it.

## [2.15.2] - 2026-12-10

### Security

- **The driver listing no longer lets git open the target of an include in a committed `.lfsconfig`.**
  On every platform, with a filter or merge program configured (for example a global git-lfs), the listing reads the
  repository's `.lfsconfig` from the index and from `HEAD` when the work tree has none. git follows an `include.path`
  in such a blob by default, so a repository whose committed `.lfsconfig` includes a file could make git open that
  path before the router's own check, which refuses the include, had looked at it. On Windows an included network
  path sends the user's credentials. Releases up to 2.15.1 did this when the work tree had no `.lfsconfig`.
  All three `.lfsconfig`
  reads (both blobs and the work-tree file) now pass `--no-includes`; the `include.path` entry is still listed, so the
  refusal is unchanged.

### Changed

- **The plan executor starts Git for Windows' real `git.exe`, not its `cmd\git.exe` redirector.** On Windows with a
  standard Git for Windows install, every executor git call and the driver listing before it went through
  `cmd\git.exe`, which starts `mingw64\bin\git.exe` as a child: a second process, about 15 ms, per call. The runners
  now start the real file when `cmd\git.exe` is the selected git and exactly one of `mingw64`, `clangarm64` or
  `mingw32` has a regular `bin\git.exe` outside every work-root guard and without a link on its path. Installs with
  that layout are switched too (PortableGit, MinGit, scoop's `apps\git\<version>\cmd`). Not switched: a
  shim (scoop's `shims\git.exe`), `bin\git.exe`, an MSYS2 or Cygwin git, a missing, ambiguous or linked sibling, any
  other platform, and any run whose work-root guard is the user's home directory, contains it or lies at or above its
  `bin` (there `$HOME/bin` would be repository content). A call and its listing share one resolution.
  Measured with a global git-lfs, medians of 6:
  `pool.reset` 1.83 s to 1.25 s, `cleanForChecks` 1.60 s to 1.24 s, a reused acquire 1.78 s to 1.35 s, a clean WIP
  snapshot 0.58 s to 0.42 s (3 runs), one listing 122 ms to 100 ms (9 runs). The environment is unchanged. The only
  difference seen in the shells git starts (aliases, filters) is the order of `PATH`: `$HOME/bin` comes before
  `mingw64\bin` and `usr\bin` instead of after them.
- **The plan executor's driver listing reads the `.lfsconfig` of a repository with a filter or merge program in one
  step, not three.** When a filter or merge program is configured (for example a global git-lfs), each git call's
  listing started `git rev-parse --show-toplevel` and the two `.lfsconfig` blob queries one after the other, three more
  git processes in series on top of the `git config` listing. They now start together, so the three cost the wall time
  of one. On Windows with a global git-lfs, one listing went from about 185 ms (median of 9) to about 102 ms, a slot
  `reset` from about 2.4 s to 1.7 s, `cleanForChecks` from about 2.1 s to 1.5 s, and a clean WIP snapshot from about
  0.74 s to 0.46 s. The gain exists where the work tree has no `.lfsconfig` (the usual case): the serial code then ran
  `rev-parse` and up to two blob queries in series. Where the work tree has the file it ran `rev-parse` and the file
  read, and now runs the same two stages with two blob queries beside `rev-parse`: no gain, two more processes. A
  listing still reads the configuration afresh before every git process and picks the `.lfsconfig` in the same order
  (the work tree's file, else the index's blob, else `HEAD`'s); its result is the same. Its errors are the same except
  when a query hangs: the three share the listing's deadline and are awaited together, so a blob query that is not
  read and hangs (a very large blob) holds the listing to the deadline and then fails it with the timeout error, where
  the serial code would have succeeded. The extra processes are the `config --blob` queries only (`rev-parse` always
  ran): both when the file exists, `HEAD`'s when the index's blob is read. A repository with no program configured
  still starts one process per listing.
- **Plan executor: a task slot created and read clean at the launch base starts without launch's forced reset.**
  When an acquisition adds a task slot itself (`worktree add` at the launch base) and provisions it, it now proves the
  slot clean once, and launch skips the forced reset and the work-in-progress save that precedes it. The proof is: the
  slot directory is a real directory, the reset's whole-slot link sweep runs (links removed, entry cap not hit),
  the worktree's git directory holds no operation in progress (merge, cherry-pick, revert, rebase, sequencer, bisect),
  `HEAD` is the base, and `git status` is empty. Re-provisioning a slot (`reprovisionSlot`) uses the same proof.
  Any failed or unreadable step means no proof, and launch resets the slot as before. A same-owner or recovered
  acquisition, a recreated slot, an interrupted create and a special slot never carry the proof. What the skipped
  reset no longer does: it does not retry a transient local LFS restore failure before the first task, and it does
  not restore a tracked file that the install marked assume-unchanged or skip-worktree and then edited.

### Fixed

- **OpenCode 2.3+: a background child's verification annotation reaches a parent whose turn ended on
  `router guarantees pending`.** When the parent's request showed the pending line for a child and the parent's turn
  then ended, the annotation (for a deferred child, the `[router] unverified · vrf_…` footer) waited for the user's
  next message, and the parent could give its final answer on unverified work. The router now posts it once, as an
  entry that resumes the parent, when the child's processing ends (at the turn's end, if processing ended first). Only
  a turn that succeeded leads to the entry, not a stopped or failed one. No entry follows when a request already
  showed the annotation or when the pending line was never shown. No timeout changed.
- **v2 observations: an executor git call's preparation row no longer lands behind later rows of its stream.**
  A call whose driver listing fails now records a preparation span that ends in error, where it used to open a
  service span pair.
- **Plan executor: the work-in-progress save and the task commit read a slot's files as the checkout wrote them.**
  A slot is checked out with the user's `core.autocrlf` / `core.eol` (the executor's own git calls apply them), but the
  runtime's save and commit ran a hardened git that ignores the user's configuration. When `core.autocrlf=true` came
  from the system or global configuration and the repository set no `text` attribute, the task commit stored a tracked
  CRLF file that git read by content as CRLF bytes, so a file the agent edited could land with every line ending
  changed. That showed whenever git read a file by content instead of its stat: a file edited by the agent, or one
  written in the same second as the index on a git without sub-second stat times (the save then also counted an
  untouched CRLF file as a change of the task). The save and the commit now carry the same conversion, and those blobs
  are normalised as the user's own git would do. A restored work-in-progress file is written as the rest of the slot
  is (CRLF under `core.autocrlf=true`). The lander's and the compiler's git reads use the same conversion. The
  conversion is read once and shared with the executor's own calls. If it cannot be read, a git call fails with that
  error and the next call reads again, so a slot release that needs a work-in-progress save keeps the slot leased and
  raises a blocking item until the configuration can be read.

## [2.15.1] - 2026-12-09

### Changed

- `/router-goal <objective>` is refused at start while the built-in `/goal` is active, not only at the first round.

### Fixed

- **Roles mode on OpenCode 2.3+ (every child runs in the background): binding rows, parent notices and outcome signals
  are recorded again (found by the roles smoke on OpenCode 2.4.6).** A role child that binds after the parent's call
  returned its `running` acknowledgement now gets its `note:binding:*` decision row. The router's notices about a held
  child (an authority request, a budget stop, an empty tool catalog) are appended to the child's `<router-verdict>`,
  the only report the parent gets, also when the child failed or was interrupted. When the child succeeds, its return
  and run signals (`note:signal:authority`, `budget`, `incomplete`, `run`) are written instead of never, and the
  dispatch's end is recorded, so a later dispatch of the same task to a higher tier writes `note:signal:redispatch`.

## [2.15.0] - 2026-12-09

### Added

- **`/router-goal`: 2M-token cap from `session.step.ended`; status shows tokens, cost; built-in `/goal` read by RPC.**
- **`router_run` (roles mode): `cwd` may be another linked worktree of the same repo; other repos stay refused.**
- **Plan executor: the owner's `router_plan abort` reaches a plan that another process runs (#288).** When another
  live OpenCode process holds the plan's ledger writer lock, the owning session's abort no longer fails with
  `E_LOCK_HELD`: it writes an `abort.request` file in the plan directory, without taking the lock, and answers
  `abort requested` with the holder's pid, host and session. The holder aborts on its next heartbeat (about 10 s)
  and removes the file. A request is bound to the plan's `orchestrator.boundAt`: a second call of the same session
  against that binding keeps it (`already requested at <time>`), a new owner's request replaces an older one, and
  a stale request (of an earlier owner or binding: the plan was adopted by another session, or removed and compiled
  again under its id) is voided: removed, the plan untouched. If the holder is dead, the next process to take the plan
  over honours the request before it launches anything: a repeated `abort` after the holder died does that takeover
  and answers `aborted` (once, and only when its own open did the abort), and the owner's `adopt` aborts the plan
  instead of adopting it and says so, while another session's `adopt` voids the request. When nobody holds the lock,
  no request is written: abort retries and aborts the plan directly. A session that does not own the plan gets
  `E_NOT_OWNER`, and no file is written. `E_LOCK_HELD` remains for a holder that
  cannot be asked now (a takeover or removal of the plan in progress, or a holder that stopped beating and cannot be
  taken over here): call `abort` again shortly. If the holder runs an older router that does not read abort requests,
  nothing happens until that process is stopped. See `abort` under
  [`router_plan` tool](docs/EXECUTOR.md#router_plan-tool).
- **Plan executor: `router_plan compile` takes a structured task list (#288).** With `tasks: [{id, title, dependsOn?,
  files?, phase?, acceptance?}]`, compile builds the plan from the list instead of parsing the plan file. Every
  dependency is an explicit edge, so there is no residue round: the draft never waits in `awaiting-residue`.
  Validation is strict, and every problem is counted in one `E_COMPILE` (`structured plan rejected (<n> problems):
  …`), which lists the first 50 and then `… and <k> more problems`; a value echoed in a problem or a warning is cut
  to 80 characters and ends in `…`. Caps: 1 to 500 tasks; per task, a title of at most 500 characters, `acceptance`
  of at most 8000, at most 200 `files` and 200 `dependsOn` entries, and a path of at most 400 characters. Each
  `dependsOn` entry must be a task id (up to 64 letters, digits, `.`, `_` or `-`, not only digits) and name another
  task of the list. A `files` path is repo-relative, and its spelling is normalized: `\` becomes `/`, a repeated
  `/` becomes one, and `.` segments (a leading `./`, a `/./`) and a trailing `/` are dropped, so `.\src\a.ts`,
  `./src/a.ts`, `src//a.ts`, `src/./a.ts` and `src/a.ts` are one path (and one plan id). The plan `path` is still
  required: the file must exist, and it anchors the repository and the plan id. A task without `files` (and no path
  in its title) has an unknown write set and runs serialized against every editing task, with the warning
  `structured-no-files`; `files: []` means it writes nothing, and on a task of a writing kind (not QA or manual)
  compile then warns `structured-files-empty`: an edit it makes anyway surfaces only as an integration conflict.
  Order comes from `dependsOn` only: a task whose title names another task of its phase (or a file that task
  creates) without depending on it warns `structured-unordered-mention`. All structured warnings together (these
  three, `structured-depends-duplicate` and `acceptance-malformed`) are capped at 50, then one
  `structured-warnings-capped` counts the rest exactly (`… and <k> more warnings`).
  Details: [Structured compile](docs/EXECUTOR.md#structured-compile).
- **OpenCode v2: `/router-goal` keeps a session working until a hard gate and an independent grader agree (#288).**
  `/router-goal <objective>` starts a goal in a root session; `/router-goal status` (or no argument), `pause`,
  `resume` and `clear` manage it. Each time the session goes idle, one round runs: first the hard gate, one
  deterministic `testsPass` run of the router's verification engine on the paths changed since the goal started,
  then, only after a pass, a grader on a different model than the session's. A failing round posts what is missing
  and resumes the session; a gate that cannot run, or a grader that fails, pauses the goal. Fixed caps block it: 30
  rounds, 3 stalled rounds in a row, 2 h of active time (paused time does not count). `pause` and `clear` abort the
  round in flight, which then posts nothing. Only a real process restart pauses an active goal (reason `restart`;
  `/router-goal resume` continues it): the goal's boot id is the process-wide token, so a hot reload of the plugin
  leaves it active. An unloaded copy of the plugin disposes its loop: it aborts the round in flight and does nothing
  more. The grader prompt puts the objective, the agent's last reply, the gate summary and the changed paths each in
  a block fenced with a random per-call nonce and tells the grader that a block's content is untrusted data. The
  change digest that detects stalled rounds is bounded: it uses `lstat` (a symlink counts by its target string,
  never followed) and opens a regular file without following a final symlink and without blocking where the OS
  supports it (`O_NOFOLLOW`, `O_NONBLOCK`; Windows has neither). It reads the file only when the open file's `fstat`
  shows a regular file within the caps of 8 MiB per file and 64 MiB per round; a file over 8 MiB, or over what is
  left of the round's budget, counts by its size and mtime. At most 2000 files are inspected; the files past that cap
  still count through their `lstat` size and mtime. The base ref (the commit at the goal's start) must be exactly
  40 or 64 hex characters; nothing else is passed to git.
  It is exclusive with the built-in `/goal`: once the router has seen the built-in goal's messages in a
  session, the next round blocks the router goal and says to run `/goal clear`, then `/router-goal resume`. It needs
  OpenCode ≥ 2.2.1 (`experimental.idle`): on an older v2 host every `/router-goal` answers `router goal needs
  OpenCode ≥ 2.2.1 (experimental.idle)`. On OpenCode v1 the command is not registered and nothing changes. Guide:
  [docs/GOAL.md](docs/GOAL.md).

### Changed

- **`graderTimeoutMs` 60→120 s, `gateBudgetMs` 90→300 s: a timed-out grader's retry gets a usable share of the budget.**
- **Plan executor: a phase gate runs only the tests its changes affect (`routing.executor.phaseSuite: "auto"`).** The
  suite takes the phase's changed files (`git diff --name-status` from the phase base to the head, the union of its
  tasks' integrated ranges) through the affected-test selection delegation verification already uses (vitest
  `related`, the pytest mapping), instead of running the repository's whole suite; reruns, the run at the phase base
  and the bisect probes start from the failing ids of that scoped run. The full suite runs instead, with the reason on
  the status board and in the step detail, when the phase changed a dependency, runner or build configuration file
  (`package.json`, lockfiles, `tsconfig*.json`, `vitest.config.*`, `pyproject.toml`, `conftest.py`, …), more than 100
  files, or has no recorded base; a command the planner cannot scope runs in full (`scopeNote: "no test mapping"`).
  `land` now runs the whole suite once before it fast-forwards when a phase suite of the plan ran scoped: a failure or
  an error (a timeout after one run) stops the landing with a blocking item. The new value `phaseSuite: "full"` keeps
  the whole suite at every gate; `"off"` and command lists are unchanged.
- **Plan executor: a phase-suite command killed at `routing.run.timeoutMs` fails after one run (#288).** The timeout
  is an infrastructure error (`timeout`): no full rerun and no run at the phase base follow it. The plan pauses with
  `integration-infrastructure`, and the item names the limit: `<command> exceeded routing.run.timeoutMs (<n> ms) and
  was killed; raise run.timeoutMs or narrow the phase suite`. A transient refusal (`prepare`, `spawn`, `slot-lost`)
  is no longer retried at once: the second try waits 2 s and the third 10 s. When the command itself exited but a
  process it left running held its output until the limit, the message says so and no longer suggests raising
  `run.timeoutMs`: `<command> exited, but a process it left running held its output until routing.run.timeoutMs
  (<n> ms) and was killed; end background processes in the command (raising run.timeoutMs will not help)`.
- **Plan executor: a phase whose tasks changed no files skips the phase suite (#288).** Only a phase whose own
  (non-QA) tasks integrated a change runs its suite; a phase of read-only tasks, or whose commits became empty on the
  integration head, goes to its QA gate without a run. On resume, a phase parked at `suite-running` or
  `suite-failed` with no change leaves the gate the same way, instead of running the suite or pausing the phase.
- **Plan executor: `router_plan status` shows the plan you are running (#288).** Without a plan id it shows the
  session's running plan first and lists the others. The board says whether a phase suite is really running (its
  command, commit and elapsed time) or parked; a plan that is not attached says why, and `Ready` says it was not
  computed instead of showing an empty list. The error for a plan of another repository names that repository. For a
  plan not attached in this process, `router_plan ready` prints `launchable not computed (plan not attached in this
  process: <reason>)` instead of `launchable 0`.
- **Plan executor: `compile` refuses a plan written as prose (#288).** A plan with no explicit task id and more than
  20 list items is refused with `E_INVALID_INPUT` and the plan grammar, instead of turning every bullet into a task.
  The `router_plan` description and docs/EXECUTOR.md ([Plan file grammar](docs/EXECUTOR.md#plan-file-grammar))
  document the grammar. Clearer errors for a plan outside a git repository, for a missing plan file, and for
  `E_STALE_BASE`, which now lists the changed paths and says to commit the plan file before compile. A repository git
  refuses because of its ownership (`dubious ownership`) is no longer reported as "not inside a git repository": the
  error names it and says how to trust it (`git config --global --add safe.directory <path>`).
- **CI: a pull request that changes code runs the Windows test + coverage job too.** A new `changes` job compares
  the whole pull request with its base (`scripts/coverage-gated-changes.ts`). It reads the gated files and prefixes
  from `vitest.config.ts`, and adds the files that define the gate or the run (this workflow among them), every file
  under `src/`, `test/` and `scripts/`, and the top-level code files `server.ts`, `tui.ts`, `tiers.json`,
  `tsconfig.json` and `.gitattributes`, so a test-only pull request is covered as well. The opt-in smoke files
  (`test/smoke/**/*.smoke.test.ts`), which the Windows job never runs, do not count; the smoke helpers under
  `test/smoke/helpers/` do. On a match the Windows job runs, and the coverage gate merges its input and blocks on
  every gate before the merge, as on master. Without the Windows input such a pull request fails the gate. Pull
  requests without code changes (docs, Markdown outside those directories, other workflows, smoke files only) keep
  the Linux-only run, where `src/verify/exec.ts` and `src/executor/` stay warn-only. A new push to a pull request
  cancels its run in progress. Master pushes and manual runs are unchanged.

### Fixed

- **OpenCode v2: an adopted background dispatch ended by its end event keeps its journaled inputs for verification.**
- **Roles: a sibling worktree changed by another dispatch is no longer unattributable unless `router_run` ran there.**
- **Verification: a timed-out grader is retried once on the next tier; a second failure names both attempts.**
- **OpenCode v2: router tool calls after plugin dispose say so and that nothing ran, not "The operation was aborted."**
- **`router_run`: an aborted call says OpenCode aborted it and whether the command had started.**
- **Executor: a plan whose activation throws is paused with a critical item; `resume` retries it.**
- **Executor: finished plans no longer leave empty slot folders or stale git worktree entries behind.**
- **Executor: a plan that cannot be re-attached after a failed adopt is paused, and its board says why.**
- **Executor: compile caps `unverified-task` and `path-ignored` warnings at 50 each, then `… and N more`.**
- **Repository tools: the soak's idle oracle accepts one capacity re-init per plan (#275).** The plan executor
  replaces a plan's capacity controller at most once after attaching it, at approval, but the idle oracle that
  `npm run soak:analyze` and the throughput smoke use accepted any number of re-inits before the first launch. A
  second one now makes that plan's idle evidence insufficient (`duplicate capacity-init`), never a violation. The
  other four observation-accuracy findings of #275 are settled in
  `docs/qa/critical-path-execution/deferred-findings.md`.
- **Plan executor: `router_plan abort` no longer fails with `E_LOCK_HELD` on a lock nobody uses (#288).** When the
  plan's ledger writer lock was held by an orphaned writer of the same process, or by a dead or stale holder, abort
  and every other plan action failed with `E_LOCK_HELD`. They now take the lock over. A plan that leaves memory always
  closes its writer, and abort's wait on the integration queue is bounded. `E_LOCK_HELD` now says `(this process)`
  for a holder in this process, and for a live holder in another process how to free it (abort from that process, or
  stop it: the lock frees when it exits on the same host, and a set time after it exits on another host). The owning
  session's abort no longer gets it from a live holder in another process: it asks that holder to abort (see Added).
- **`router_run` summary "failures": test files are counted as vitest counts them.** Describe blocks counted as files
  (a one-file run said `2 of 17`). A failed-test total the report does not name is now flagged, missing totals say
  `unavailable`, and failures left out to fit 4 KiB are counted: `… and K more failing tests in J files not shown`.

## [2.14.0] - 2026-12-07

### Added

- **OpenCode v2: `MODEL_ROUTER_BACKGROUND` overrides `routing.background.mode` at runtime.** `off`, `model` or
  `auto` (case-insensitive); an unknown value warns once and the configured mode applies. For one-shot runs
  (`opencode run`, CI, scripts), which exit when the orchestrator ends its turn: a background dispatch was lost with
  the process. `MODEL_ROUTER_BACKGROUND=off` keeps every dispatch in the foreground without editing the config.
  This holds on OpenCode 2.0.x to 2.2 only: from 2.3 the host runs every subagent in the background whatever the
  router asks (#191), and only the dispose warning reports the loss.
- **OpenCode v2: a background dispatch still running at dispose is reported.** One warning names the lost dispatches
  (agent, description, child session) and the fix, instead of the work disappearing silently.

### Deprecated

- **OpenCode v1 support is deprecated; 3.0.0 removes it (#279).** On OpenCode v1 the plugin logs one notice per
  process at start, `OpenCode v1 support ends in opencode-model-router 3.0.0; upgrade OpenCode with "opencode upgrade
  --major" (https://anoma.ly/notes/opencode-2-0)`, and otherwise works as before: no prompt, tool or command change.
  OpenCode moved to 2.0, where 1.0 plugins do not work. 3.0.0 (at least 30 days after this release) removes v1
  support; the 2.x line then gets security fixes only, until 2027-03-31. OpenCode v2 is unchanged. Decision record:
  [ADR 0009](docs/adr/0009-opencode-v1-sunset.md).

### Documentation

- **README brought in line with 2.13.2.** The protocol sample is now the text the bundled `tiers.json` produces
  (`@fast` at `medium`, `@medium` at `high`), and the ruleset is the shipped array. The time-box table gives the
  bundled values: `graderTimeoutMs` is `60000` for every grader tier, and `gateBudgetMs` is not shipped (code default
  `90000`). New: `/plan`, `/router-reload` and `/router approve|repos|revoke` in the commands table, work roots and
  cross-repo, `routing.background.*`, `routing.leases.*` and `routing.executor.*`, the #108 role-tool answers, the
  executor's LFS, start-gate, sweep, Windows-kill, WSL and letter-case notes, and that macOS is not exercised in CI.
  The clone URL names the real repository, and the deep-dive list names the executor guide and ADR 0007. In
  docs/CONFIG_REFERENCE.md the shipped-values row of `verify.graderTimeoutMs` now gives the bundled `60000`, and the
  per-tier defaults apply only when the key is absent. New docs-drift pins keep these parts in step with the code.

## [2.13.2] - 2026-11-29

### Fixed

- **Windows: a tree kill's PowerShell no longer keeps a temp dir busy (#256).** OpenCode v1: the same fix applies.

### Security

- **The tree kill of a timed-out or aborted command no longer runs `taskkill /T` (#256).** On Windows, a verification
  command still running at its deadline or abort, the runs still in flight when opencode exits, the snapshot's `git`
  and the router's bounded processes (`router_git`, `router_run`, the executor's `git`) were ended with
  `taskkill /T`, which follows parent PIDs at kill time, reused ones too. Each tree is now ended as the orphan sweep
  ends one since #246: the command is pinned by a handle against its spawn time, its tree comes from one process
  snapshot (a child only when it was created after its parent), and every process is ended through its handle,
  deepest first, then what they started since. The kill calls no cmdlet, so its Windows PowerShell 5.1 start takes
  about a second. It keeps the 5 s limit (10 s from the exit hook). After it, when the command cannot be pinned, or
  when PowerShell cannot run, the command alone is killed through its handle and the run's stderr says
  `[tree kill unavailable: <why>; only the command was killed]`; a tree not seen to its end adds
  `[tree kill incomplete: …]`. Under Constrained Language Mode (AppLocker, WDAC) the kill cannot run (exit 3), so
  what the command started (`npm`, `vitest`, its workers) keeps running where `taskkill`, a native program, ended
  it; it is never used as a fallback. A command whose exit was seen before the kill pinned it is not killed. Until
  the kill pinned it, the kill grace leaves the command to it, so under load a report may say `the process did not
  exit` where `taskkill` used to finish first. OpenCode v1: the same fix applies.

## [2.13.1] - 2026-11-29

### Fixed

- **OpenCode v2: the item of a dead server's verification in a slot closes once the slot is clear, also without a
  task (#252).** For a process journal that names its slot but no task, the blocking `F-` item says `the verification
  of a task`; the close check read only a one-word task id there, so a later sweep that found the slot clear left that
  item open. It now reads both and closes it. OpenCode v1 is unchanged.
- **OpenCode v2: a local LFS restore no longer leaves an unnamed `.omr-lfs-*` file after a failed put-back (#252).**
  When a restore failed and a replaced file could not be put back, the pointer copy kept beside it stayed in the work
  tree, named nowhere (after a failed replacement or a changed index entry). The file keeps its restored content, and
  the copy is git's pointer blob, so the copy is now removed; one that cannot be is named in the warning, as other
  temporary files are. OpenCode v1 is unchanged.
### Security

- **OpenCode v2: the orphan sweep of a timed-out or aborted verification no longer runs `taskkill /T` (#246).** On
  Windows, what a command left running after it exited was ended with `taskkill /T`, which follows parent PIDs at
  kill time, reused ones too. Each leftover's tree is now ended as the restart sweep ends one since #239: from one
  process snapshot, a child only when it was created after its parent, each process pinned against its own creation
  time (WMI's, with its UTC offset) and ended through its handle, deepest first, then what they started since. One
  root that fails no longer stops the others (Windows PowerShell 5.1 turned a `taskkill` stderr line into a
  terminating error). A tree the sweep cannot see to its end (a failed snapshot or follow-up query, a tree still
  growing after three rounds) adds `[orphan sweep incomplete: …]` to the run's stderr. The kill phase takes longer
  with many roots; the sweeper's 60 s limit still bounds it. OpenCode v1: the same fix applies.
- **OpenCode v2: on Linux the executor home is denied in every ASCII letter case on a case-insensitive mount (#246).**
  When the volume holding the home ignores letter case (exFAT/vfat, CIFS, ext4 with casefold), a case variant of the
  home missed its deny; it now also gets the deny with each ASCII letter written as `?`, as on macOS. The
  `external_directory` rules that reach it are kept, except a rule below which a segment of the home holds `ss`, `st`,
  `ff`, `fi` or `fl` (ext4 casefold folds `ß` or a ligature such as `ﬁ` into two letters), `;` or `` ` `` (NFD
  singletons): that rule is withheld with a `roles:executor-home-case` warning. On macOS `;` and `` ` `` withhold the
  same way. Asking the volume costs a few lookups per registration; a home on a case-sensitive volume gets nothing new.
  OpenCode v1 is unchanged.
- **OpenCode v2: on macOS starting a verification no longer waits for `ps` (#246).** Each root's start was read with
  a synchronous `/bin/ps` in the spawn hook (up to 2 s per run, blocking the event loop). The root is now journaled
  without a start, and `ps` fills it in asynchronously, only while the root has not exited and when `ps` shows it
  leading its recorded process group. A root whose start was never filled in parks its slot's recovered work at the
  next sweep, as one whose start `ps` could not read. OpenCode v1 is unchanged.

## [2.13.0] - 2026-11-29

### Added

- **OpenCode v2: the plan executor runs on macOS (#192).** `router_plan` and `/plan` are registered on macOS as on
  Windows and Linux. Other platforms stay inert: for such a config the router logs one notice per process, `plan
  executor requires Windows, Linux or macOS; router_plan and /plan are not registered`. Slots default to
  `<real home>/.omr-slots/<planId>`, as on Linux; a configured `routing.executor.slotsDir` must be its own real path
  (`/private/tmp/…`, not `/tmp/…`). macOS has no `/proc`, so a verification records each process tree's start from
  `/bin/ps` (whole seconds, UTC): after a restart a dead server's tree is killed only when its leader shows that start,
  and the slot's recovered work parks when `ps` cannot tell or shows a start before the recorded one. When the volume
  holding the executor home ignores letter case (APFS and HFS+ by default), the home is also denied in every letter
  case (each ASCII letter of its path written as `?`) and every `external_directory` allow is kept; only for a home
  whose path is not ASCII, or a rule inside the home, are the rules that reach it withheld, with a
  `roles:executor-home-case` warning. A failed venv step names the Xcode Command Line Tools behind `/usr/bin/python3`.
  macOS support is not exercised in CI: the darwin paths are covered only by seam tests on Windows and Linux, and the
  darwin-only tests run only under `npm test` on a Mac. Reports from real Macs are welcome. OpenCode v1 is unchanged.

### Changed

- **OpenCode v2: under WSL a home on a Windows drive is denied in every letter case, and the allows are kept (#192).**
  The `external_directory` allows that reach a home on a Windows drive (the main worktree, `routing.workRoots`,
  `routing.repoParents`, approved roots) were withheld; the home is now also denied with each ASCII letter of its path
  written as `?`, as on macOS, and the allows are kept. They are withheld, with a warning, only for a home whose path
  is not ASCII or a rule inside the home. OpenCode v1 is unchanged.

### Fixed

- **OpenCode v2: plugin dispose ends the dispatch captures still running in the background (#161).** A dispatch's
  change snapshot, head read and reference capture (and the snapshots of its perimeter and link pins) outlive the
  capture wait; dispose left their git processes running in the work root, and on Windows a process's current
  directory cannot be removed (EBUSY). Dispose now aborts them and waits, at most 5 s, until those processes have
  exited; a capture started after that is aborted before it spawns anything. OpenCode v1 is unchanged.
- **OpenCode v2: a reload during a plan launch no longer keeps the next executor waiting (#235).** A plugin dispose
  (a hot reload, `/router-reload`) while a launch had no confirmed child waited for the host call to give up; a host
  call that ignores the abort held the repository claim until the 30 s confirmation timeout. The new copy could not
  take over until then. A launch with a running child kept its flight and a 5 s timer after the dispose. Now the
  dispose ends every launch at once: the unconfirmed attempt is closed as lost and the claim is handed over.
  OpenCode v1 is unchanged.
- **OpenCode v2: the restart sweep of a dead server's verification trees no longer kills by parent PID (#239).** On
  Windows it ended each tree with `taskkill /T`, which follows parent PIDs when it runs, so a process whose parent PID
  was reused by a recorded process could be ended with that tree. A tree is now the process snapshot's descendants,
  each created after its parent, plus what they started since the snapshot; each process is pinned by a handle, its
  start re-checked against the snapshot, and ended through that handle, deepest first. A process that does not exit
  leaves the slot's work parked, and so does, never killed, a child not created after its parent (unless it predates
  the recorded run and does not name the slot) or a process whose start disagrees with the snapshot. A child naming the
  slot that a dead root started after its server died and after this server started is now reported, never killed,
  and listed apart in the item, while no process, one created at an unknown time, or a newer one holds the root's PID.
  Creation times are read with the UTC offset WMI gives for each, so the hour a DST change repeats no longer shifts
  them. A commit's removal of a stale `index.lock` is now refused while a dead server's verification may still run in
  the slot, as a reset's already was. OpenCode v1 is unchanged.

## [2.12.0] - 2026-11-29

### Added

- **OpenCode v2: a landing that leaves Git LFS pointer files in your checkout raises an info `L-` inbox item (#227).**
  The executor never downloads an LFS object (#208); its offline restore after the fast-forward only logged a warning
  to the server's stderr, which the TUI does not show, and an object missing from the local store was not reported at
  all. Now the landing raises one item (it still lands): the number of LFS files that stay pointer files and, per
  reason (the object is not in the local LFS store, the restore's bound of 10,000 files or 4 GiB was reached, or the
  restore failed), the first 10 paths with the command that fixes it (`git lfs pull` or `git lfs checkout`). A full
  restore raises nothing; slots and other git calls raise no item; the warnings are logged as before. OpenCode v1 is
  unchanged.
- **OpenCode v2: the plan executor runs on Linux (#192).** `router_plan` and `/plan` are registered on Linux as on
  Windows (roles mode at start, enforced leases, verification not `never`). macOS is not supported yet: it stays inert
  and, for such a config, logs one notice per process, `plan executor requires Windows or Linux; router_plan and /plan
  are not registered`. Slots default to `<real home>/.omr-slots/<planId>` (mode 0700, refused when another user owns
  it); a repository that is or contains the home directory must set `routing.executor.slotsDir`. Each slot runs its
  own install, as on Windows. Under WSL a repository whose toplevel or executor home is on a Windows drive (below
  the automount root, `/mnt/<drive>` by default) is refused at start with `the repository is on a Windows drive (…);
  run the plan executor from Windows`, a slots root there with `the executor slots root is on a Windows drive (…)`,
  and every repository when `/etc/wsl.conf` names an unusable `[automount] root`. Role agents on Linux resolve the
  executor home through git and get the slots-root allowance. Under WSL the `external_directory` rules that could
  reach a home on a Windows drive in another letter case are withheld also when git resolved it, with a warning of its
  own. Only a one-letter drive mount below the automount root counts as a Windows drive, not the root itself or
  `/mnt/wslg`. OpenCode v1 is unchanged.

### Fixed

- **OpenCode v2: the provider of a capacity signal from the retry hook (#190).** A retry hook that ran before its
  step's `session.step.started` was processed labelled its rate-limit or usage-limit signal `unknown`: it reduced or
  paused an `unknown` provider, raised `provider unknown paused …`, and kept the real provider from being reduced for
  that step. The hook's own `model.providerID` now labels its signals and sets the session's provider, so an early
  retry of a plan child is also stopped while that provider is paused. OpenCode v1 is unchanged.
- **OpenCode v2: a plan action before the executor has started (#190).** A hot-reload copy publishes its executor
  before the adapter starts it, so a `router_plan` or `/plan` action could approve and launch work that missed its
  children's host events. A state-changing action now waits for the start, at most 10 s, then is refused with
  `the plan executor is still starting; call again`; after a dispose it is refused, and reads never wait.
  OpenCode v1 is unchanged.
- **OpenCode v2: the integration queue never uses a verified task's slot that another task holds (#221).** Recovery,
  unpause and resume enqueue every verified task, and the queue trusted the slot its ledger names: another task that
  had taken that slot meanwhile could have its worktree reset and later released. A task whose ledger slot the pool no
  longer leases to it (gone, back in the pool or another task's) is now refused at dequeue with one blocking item
  naming the task and the slot; that slot is never rebased, checked, rolled back or released, and `pool.release`
  refuses a release for another owner. OpenCode v1 is unchanged.
- **OpenCode v2: a root request whose last message ends in a server tool result keeps a cache breakpoint (#233).**
  When the orchestrator's last message held only a provider-executed tool call and result (such as a web search), the
  router put its cache hint on the result, the host dropped it there, and the request went out with no message
  breakpoint at all. The hint now goes on the nearest earlier part that carries one: the last visible text, else the
  last tool result or media part, of that message or the nearest earlier message that has one. It never goes on a
  server tool, reasoning or blank text part, and there is still at most one router hint per request; with no such part
  there is none. Requests without server tool parts are unchanged. OpenCode v1 is unchanged.
- **OpenCode v2: the restart sweep of a dead server's verification trees no longer takes a live server for dead
  (#229).** On Windows a server PID that still answers is judged by the creation time of the process holding it,
  against the journal's roots instead of a start derived from uptime, so a wall-clock step at boot or a startup over
  5 s no longer lets the sweep end a live server's checks: created before the earliest root it is the live server,
  created after every root a later owner of the PID, and in between nothing is killed and the slot's work parks. The
  slot is matched by the pool's path, whatever spelling (a junction, another case) the journal recorded. A dead root's
  child created after this server started, while the dead server's run could still start processes, is now reported
  instead of skipped, never killed, and listed apart in the item. A stale `index.lock` whose path contains an
  apostrophe is now recognised and removed, and only the lock git named is removed: a ref lock such as
  `…/t/index.lock` (a task id `index`) or `…/t/search-index.lock` no longer removes the slot's `index.lock`.
  OpenCode v1 is unchanged.

## [2.11.0] - 2026-11-28

### Added

- **OpenCode v2: an overrides file can remove a key it inherits inside `presets` by setting it to `null` (#80).** The
  bundled `anthropic` preset sets `effort` on every tier and no overrides file could take it away, so the cost doctor's
  `variant-effort` advice (drop `effort`, list `candidates`) could not be followed: `"effort": null` was an invalid
  value, and its key path was dropped with a notice. On OpenCode v2 a `null` at any depth inside `presets` (a preset, a
  tier, a tier key) now removes that key from the merged config before validation, as if no layer had set it; a `null`
  with nothing to remove is a no-op. A removal that leaves the config invalid (a tier without `model`) is dropped with
  its key-path notice like any invalid value, and the project-local file still cannot touch a global-only key. Outside
  `presets` a `null` keeps its meaning as a value (`enforcement.maxDelegationDepth: null`,
  `enforcement.verify.graderTemperature: null`). OpenCode v1 is unchanged. See "Removing an inherited key with
  `null`" in docs/CONFIG_REFERENCE.md.
- **OpenCode v2 roles mode: a role agent's `router_git_diff` is stat-first (#108).** Without `path`, in mode `patch`
  or `cached`, lockfiles, snapshots, goldens and fixtures (a fixed list, by a file's new path; goldens and fixtures
  never include code or tests) are left out of the patch and listed after it as `content excluded (<kind>, +a/-b)`.
  When the rest of the patch exceeds 8 KiB, or the excluded paths cannot be left out of it (more than 200, or a git
  command line above 30000 characters), the answer is a summary instead: one `+added -removed` line per file,
  excluded files marked, sensitive files (either name of a rename) by name only as `sensitive: content withheld`,
  at most 4096 bytes, with the exact count of entries left out. `path`, `mode: "stat"` and `mode: "name-only"` answer
  as before; tiers mode, the root session and OpenCode v1 are unchanged. See docs/ROLES.md.
- **OpenCode v2 roles mode: `router_run({ summary: "failures" })` for vitest npm scripts (#108).** Opt-in. The router
  appends `--reporter=json --outputFile=<OS temp file>` to the script, reads the report (up to 8 MiB, its size
  checked first) and deletes it, also after a timeout or a failed start, and answers with the counts and the failing
  tests grouped by file, each with the first block of its error, within 4096 bytes (names first, then error blocks
  while they fit, then the exact count of what was left out). Names and paths are kept on one line with URL
  credentials redacted. Without a usable report it gives the reason and the output's last lines. Another entry, a
  script body that is not one plain `vitest` command, a caller `--reporter`, `--outputFile` or `--`, and a relative
  OS temp directory are refused before anything runs; without `summary` nothing changes. See docs/ROLES.md.
- **OpenCode v2 roles mode: `gd_` handles on a role agent's `router_git_diff` summary, expanded by `router_git_show`
  (#108).** Every shown, non-sensitive line of a summary or excluded list that has a side with lines ends with
  ` | gd_<10 hex>`, a keyed digest of that file version for this session (not a content hash). Lines left out by the
  4096-byte bound, binary files, symlinks, submodules and unmerged paths get none.
  `router_git_show({ handle, lines: "a-b", side? })` returns a header line, then those lines of the blob of that side
  (`new` by default, `old` for a deleted file), at most 400 lines or 16 KiB per call, with where to continue. Blobs
  are read with `git cat-file blob` (at most 4 MiB). The working-tree side is never read: the call refuses and points
  to `read`. Handles are kept in memory per session (2 hours after last use, 1024 per session) and are lost on
  restart. Every expansion resolves the work root or `root` again, re-checks sensitive names, and passes only the
  stored blob id to git. Under a role's guard profile an expansion is a read: `redundant_read` refuses an identical
  repeat, `read_budget` applies to producers, and the read-only cap banner counts it. Tiers mode, the root session and
  OpenCode v1 are unchanged. See docs/ROLES.md and docs/ENFORCEMENT.md.
- **OpenCode v2 roles mode: a repeated identical answer is a one-line stub; `force: true` gives it in full (#108).**
  `router_git_diff`, `router_git_status`, `router_git_show`, `router_git_log` and `router_run` declare `force`. When a
  role agent repeats a call (same tool, repository and arguments, defaults filled in; for a `gd_` expansion the same
  handle, `lines` and `side`) and the answer is byte-identical to the last one that call got in full, the answer
  names the earlier call and its size instead. The guards still see every call as before. `router_run` still
  runs and is recorded, keeps its status line and ignores the duration in it. Only answers above 512 bytes are
  compared; errors, aborted calls and refusals never are, and make the next identical call answer in full. A stub is
  given only within 20 completed tool calls of the full answer it names. The SHA-256 and length of the last answer per
  call stay in memory (128 calls per session, 4096 in all) until the session is compacted, reverted or deleted; without
  the host's compaction hook dedup is off (one warning). Other sessions, tiers mode and OpenCode v1 are unchanged, and
  no tool description changes. See docs/ROLES.md.

### Fixed

- **OpenCode v2: a restart no longer re-verifies a plan task over the dead server's still-running checks (#189,
  R2-pre-2).** A server killed by a signal skips the exit hook that ends its verification process trees, so the
  restart's re-verification raced them (its clean, files held open on Windows, ports and locks) and could judge the
  wrong tree. Plan-task verifications now record each process tree at spawn (its start, deadline and exit) in
  `<executor home>/verify-trees/<plan>/<task>#<n>.json`. Before recovered work runs, one bounded sweep per activation
  kills the trees of dead servers, and only these processes. On Windows: a recorded root still running whose creation
  time lies in its spawn window (and before both the process now holding the dead server's PID and the sweep's process
  snapshot), whose parent is the dead server and whose command line names its command or the slot, with its tree; and
  a child of a recorded root that exited, created before that root's run ended (its exit, else its deadline plus the
  kill grace, and at most 5 s after the dead server's last heartbeat: a journal with roots in flight has its
  modification time refreshed every 2 s), whose command line names the slot, with its tree. On POSIX: a recorded
  process group whose leader has the start ticks recorded at spawn. Any other process found where a recorded tree would
  be is reported, never killed. A kill that cannot be confirmed (for example Constrained Language Mode, or a process
  that does not name the slot) parks the slot's recovered work as `verify-tree-alive`, with one blocking item naming the
  PIDs (a process started after the dead server's run could still start processes is listed apart, as possibly the
  user's own); a journal that cannot be read or fails validation parks its task and is kept. `/plan resume` sweeps
  again and closes the items of slots it finds clear. A restart's slot reset now removes a stale `index.lock` (git's
  `Unable to create` error only) at most once, never in such a slot, and reports a reset that still fails. OpenCode v1
  is unchanged.
- **OpenCode v2: the advise route hint is no longer lost after a dispatch (#191).** The hint is classified from the
  latest user text. OpenCode 2.3+ reports every child to the orchestrator as a user-role entry after the tool result,
  so the hint classified that entry (the host's `<background-result>`, the router's held placeholder or its
  `<router-verdict>`) instead of the user's ask, and the turn-state tail lost the hint or got another one within the
  same turn (seen on OpenCode 2.4.2). A user text that starts with a child report or a router verdict is now skipped,
  as the `Instructions from:` attachments already were; the 2.0.x `<subagent …>` report of a background child is
  skipped too. Requests without such an entry pick the same text as before. OpenCode v1 is unchanged.
- **OpenCode v2: off Windows the executor-home deny for role agents no longer fails open (#192, QA-62C-15).** Off
  Windows the router finds `<git common dir>/omr-executor` on disk, without git, and denies it to role agents. A bare
  repository, or under WSL a `.git` or `commondir` naming a Windows drive path (`gitdir: D:/…`, as Git for Windows
  writes it), resolved no common directory, so the home was not denied and nothing was logged. The lookup now walks up
  in git's order (`.git`, then a bare repository with a `HEAD` git accepts, then the parent directory), goes on past a
  bare repository to the repository around it (a bare shape can be committed to a checkout) and denies every home it
  finds, and under WSL reads a drive path at its automount path (`/mnt/d/…`, or below the `[automount] root` of
  `/etc/wsl.conf`). On a Windows drive, where letter case does not matter, every `external_directory` rule that could
  reach a home in another case is not granted (one warning). When a repository is found but its executor home cannot
  be denied (a linked or unparsable `.git`, a pointer to a network or device path, a drive path outside WSL or missing
  there, or a home with no canonical form: a `.git` pointer naming no git directory, or a home path with a glob
  character or a `~N` segment), the router logs one warning and role agents get no `external_directory` rule at all
  (fail closed). Windows is unchanged. See docs/ROLES.md.
- **OpenCode v2: a held `<router-verdict>` uses v2 vocabulary (#191).** The verdict of a background-verified dispatch
  (every verified dispatch on OpenCode 2.3 and later) carried the OpenCode v1 tool result: a `task_id: …` line, the
  child's text inside `<task_result>`, and the escalation hint ``re-run via `Task(subagent_type="medium")` ``. It now
  carries what a foreground result shows on v2: the child's own text, unchanged, then the router's lines in v2
  vocabulary, for example ``re-run via `subagent(agent="medium")` (escalated from fast)``. OpenCode v1 is unchanged.
- **OpenCode v2: the plan executor applies filters set only in system or global configuration (#162).** Its hardened
  git reads no system or global configuration, so a filter (or merge driver) set only there, such as a globally
  installed Git LFS or git-crypt, was not applied: executor commits stored the raw content and checkouts wrote LFS
  pointer files. Every filter `clean`, `smudge`, `process` and `required` and merge `driver` whose value comes from
  system, global or command-line configuration is now passed to the executor's git with `-c`, so it runs the filter
  programs plain git runs, and a global Git LFS works without `git lfs install --local`. Those programs still run
  without the rest of the user's system and global configuration (`credential.helper`, `lfs.*`, a custom
  `core.attributesFile`, the system gitattributes). Git LFS objects already in the local store are checked out as
  content; the executor's git never downloads one (#208, under Security). A forwarded filter program (git-lfs) also
  reads the repository's configuration and `.lfsconfig` itself: see #184 under Security.
  A driver only the repository's own configuration sets (or sets differently) is still blanked, and nothing is taken
  from it. A user value `-c` cannot carry as git reads it (a line break, or a byte that is not UTF-8) is not passed
  on: that filter is blanked and marked required, so git refuses only where it is used. The verification snapshot and
  reference pass nothing on and send the same git commands as before; one change reaches them: an include target
  whose existence check hangs now fails the snapshot closed after its own 10 s timeout (OpenCode v1 and v2).
- **Repository tools: `npm run soak:analyze` runs on Node 26, and the development Node floor is documented (#195).**
  The analyzer's loader called `module.stripTypeScriptTypes` with `mode: "transform"`, which Node 26 removed, so every
  run exited 2 with `The property 'options.mode' must be one of: 'strip'`. It now uses strip mode (Node 22.13 and
  later); the product modules it imports already use erasable syntax only. `engines.node` stays `>=22`: it describes
  the published plugin, not the repository tools. CONTRIBUTING.md now states the development floor separately: Node
  22.18 / 23.6 or newer for the coverage merge and `npm run routing:stats`, Node 22.13 or newer for the soak analyzer.
- **OpenCode v2: plan executor restart and recovery edge cases (#189).** A repository toplevel spelled with a Windows
  8.3 short name is now the same repository as its long form, so its plans are no longer treated as foreign. At start,
  a plan of this repository whose writer lock is stale is taken over and reconciled even when the restart report
  missed it, instead of waiting for an adopt or another restart; a live holder is still refused. A plan whose
  recovery cannot classify its tasks is no longer run unrecovered: it is paused with one blocking item naming the
  cause, and resuming it runs the recovery again. Recovery adopts a child only when the attempt records it. Adopting a
  completed or aborted plan is refused before its attachment closes, so an abort's cleanup (child stops, slot saves
  and releases) is no longer cut off. Recovered work that waits for leases another holder has no longer wakes the
  orchestrator. Once the slot pool closes, no slot claim waits on its base lookup any more, and none claims a slot.
  A task held because another holder has its leases, whose slot record vanishes meanwhile, stays held (QA-4.2-31): its
  slot is re-provisioned from the task branch and kept, and the task resumes once (commit, verification or the
  integration queue) when the leases are free. It no longer loses the new slot and gets an item asking to restore a
  task branch that was fine; a task held this way for the first time gets the hold item. When re-provisioning fails,
  the item names the reason (a lease registry at capacity, a failed checkout, …); it asks to restore the task branch
  only when the branch is missing or does not reach the attempt's commit. Such a failure also ends the task's hold, so
  a later lease release no longer resumes it on its old slot after that slot went back to the pool. A held task whose
  slot the pool now records as free or leased to another task is re-provisioned as well, instead of being resumed on
  that slot.
- **OpenCode v2: a held background verification whose verdict cannot be settled no longer stays `verifying` (#193).**
  When a step before the held gate settled its pending entry threw, the entry stayed `verifying` with no verdict posted,
  and `router_verify` on its handle waited for that run until its deadline. The entry now settles exactly once as
  `UNVERIFIABLE` with the scrubbed error as its reason, the verdict is posted to the parent session, and the error is
  logged. OpenCode v1 is unchanged.
- **OpenCode v2: plan executor integration lineage, regression runs and breaker window (#188).** When a reverted
  task's retry branch is reused, it is rebased from the newest journaled upstream its tip contains (also when its retry
  landed as a rebased copy), so it does not replay other tasks' reverted changes. A revert whose culprit has no failing
  test ids is no longer landed without its regression run: the phase suite commands are resolved once more, and if they
  still do not resolve the revert is not built and the item gives the reason; a suite setting pauses only that phase
  (unpausing reruns the suite), a resolver error pauses the plan (unpausing rebuilds the revert). After a restart, a
  completed task's commit is looked up on its task branch, whose tip its slot is then re-provisioned from; a commit only
  another ref reaches raises the blocking item, naming it. A commit failure cancelled by an abort stays in the
  circuit-breaker window.
- **OpenCode v2: observation and visibility gaps outside the soak (#194).** The plan executor's streak of launches
  lost before their child started remembers every capture of the streak, not only the last, so interleaved losses
  under captures C1, C2, C1 count C1 once; a capture is its boot id, epoch and router call, not the call id alone.
  A role decision row's `trace.riskSources.term` names an open high-risk term by its vocabulary stem (`deploy`), never
  the rest of the prompt's word (`deploySecretAlice`), and a term that can span words by its table id, also when the
  prompt joins them with hyphens (`npm-acme-internal-publish`). A failed verification snapshot is labelled `harden` or
  `finalize` when it fails outside a git call. Recovered work parked without a root context, or behind held leases,
  is counted once per park in the ledger (`recovered-work-parked`, with task, attempt, work kind and reason).
- **OpenCode v2: plan executor lifecycle (#190).** A hot-reload copy no longer takes the old copy's `/plan` for a
  user command; a failed adopt is undone; the runtime starts only after its retry hook is registered and never after
  dispose. An executor whose wiring fails at startup is disposed with one warning
  (`executor: it could not be wired; it is disposed and plans are not executed`), and the plugin starts without it.
  A user-defined `/plan` with exactly the router's `/plan` description is treated as the router's own. Disposal now
  waits, at most 10 s, for a start in flight; a start that ends later attaches nothing and closes the ledger it opened.
- **OpenCode v2: the plan executor's slot release, lock release and purge fail closed (#187).** `purge` now refuses
  while the gc leaves a slot of the plan behind (files in use, a folder git does not list as locked by the executor,
  an entry without a slot marker): the refs and the ledger are kept, and the error names each slot and the way out
  (close what holds the files; or check the folder for work, then `git worktree unlock` and
  `git worktree remove --force` it, see [EXECUTOR.md](docs/EXECUTOR.md#interrupted-attempts)). A slot the gc began
  deleting after its unsaved-work check passed is marked `removing`, so the next purge finishes it instead of refusing
  the half-deleted folder as unsaved work. A slot whose pool record cannot be read is no longer released on a guess. A
  repo lock the integration queue cannot remove on release is reported and retried in the background (5 times, only
  while the file is still that lock's), and a failed restart `reset`/`clean` of a slot (non-zero git exits included)
  is logged; the task's next launch still resets that slot through the pool and is skipped if that reset fails. A
  package manager install lock whose owner died on this host is no longer taken over at once (the install's process
  tree can outlive the killed server), and a fresh rerun deletes `.venv` or `node_modules` only under that lock:
  provisioning after a crash waits until the lock's heartbeat is 60 s old. This supersedes the rule in the phase 2.4
  report ("stale when the pid is dead on this host or the heartbeat is older than 60 s").
- **Roles mode: `trace.needTerms` no longer logs prompt words (#200).** A needs-table term whose pattern has a gap
  (`\s`, `[^\n]`, `.`, `*`, `+`, `{m,n}`) logged what it matched, so "remote acme internal push" was recorded as
  `network:remote acme internal push`. Such a term now logs its id in the needs table (`network:term-5`), also when
  the prompt joins the words with hyphens, by the same rule as `trace.riskSources.term` (#194). Single-word terms
  still log the word, and a match is never logged with blanks. Rows written earlier are not rewritten.
- **OpenCode v2: purging a plan no longer touches another plan's slots (#202).** `router_plan action=purge` collected
  the clean slots of every other plan in the repository, a paused one included, once their slot marker was more than
  7 days old. It now follows the manual gc's rule: the slots of a plan whose ledger exists are kept, whatever their
  age. Unsaved work in another plan's slot no longer refuses the purge; unsaved work in a slot under this plan's slots
  directory still does.
- **OpenCode v2: with `routing.background.mode: "off"`, a verified dispatch is verified again on OpenCode 2.3+
  (#191).** Since 2.3 the host runs every native subagent child in the background and returns only a running
  acknowledgement, so under `off` the router never saw the child's final text: the call got `[router] This subagent is
  still running. Its result has not been verified…` and no verification ever followed. Under `off` the router still asks
  for the foreground, but a root orchestrator's verifying call the host backgrounds anyway is now held and verified as
  under `auto`: the acknowledgement says `Its result is held until verification finishes.`, the `<background-result>`
  text stays hidden until the verdict, the `<router-verdict>` entry is posted once, and the router state lists the hold.
  The check of a background completion waits for the file leases of its tree, held or not. This also covers a verified
  call the user backgrounds on 2.0.x, which was only marked unverified. A role-routed call is tracked without a hold
  (`Router guarantees apply when it completes.`): it keeps its binding and its budget and authority notices, its
  child's report gets the `[router` line defang of a foreground role result, and after a restart a lost role call wakes
  the orchestrator once. Other calls, foreground results (OpenCode 2.0.x, still verified without a lease wait), the
  dispatch arguments and the protocol are unchanged under `off`. The pending journal is now read under `off` too; while
  it cannot be read, a report the router cannot prove processed is withheld and a resume of a child it does not know is
  refused, as under `auto`, but an untracked call dispatched by this process and session keeps its report and its
  resume in that session. A verified dispatch made by a child session is still not verified on 2.3+, in any mode.
- **OpenCode v2: a same-process adopt and the old attachment's verification (#190).** Work of the cut attachment stops
  at its next checkpoint without an inbox item: a re-provisioning slot claim still queued is cancelled (a provisioning
  already running finishes), and no trailer search, commit or `cleanForChecks` starts after the cut. The adopt still
  waits for work in progress; after 5 s it logs one warning naming what it waits for (`close-wait-slow` observation).
  A plan-task grader is cancelled with its gate's deadline, also one whose session the host creates after the cut, and
  a cut or timed-out gate is drained, at most 5 s with one warning, before its lease exemptions go or a retry starts.
  The next attachment waits for an observation the old one started and verifies the observed attempt instead of the
  restart fallback, which counted an attempt whose child committed on its own as `unverifiable`. A user `abort` cuts
  that work the same way: a just-aborted plan gets no "restore the task branch" item.
- **OpenCode v2: Git LFS no longer stops the plan executor (#215).** Every Git LFS filter run (checkout, commit)
  installs its `pre-push`, `post-checkout`, `post-commit` and `post-merge` hooks into `core.hooksPath`, which was
  the executor's empty hooks directory: git ran `post-checkout` in the same call, and every later executor call failed
  with `hooks directory is not empty`. The executor's `core.hooksPath` is now an empty regular file
  (`<executor home>/git/hooks-off`, checked before every call), under which git finds no hook and Git LFS installs
  none. An older home's `git/no-hooks` directory is no longer used.

### Security

- **OpenCode v2: the plan executor's git-lfs no longer runs programs the repository or its `.lfsconfig` names (#184).**
  A filter program the executor's git runs (git-lfs, forwarded since #162 or kept as a `git lfs install --local` copy)
  reads the repository's configuration and `.lfsconfig` itself. An agent in a slot could
  `git config lfs.extension.x.clean evil` and have the executor's next `add` run `evil`, and a committed `.lfsconfig`
  could register a custom transfer agent that the LFS server it names then selects for a download. Before every
  executor git call the executor now derives what git-lfs would read: every repository entry (local, worktree, include
  targets of any condition) and the `.lfsconfig` present when the call starts (the work tree's, else the index's, else
  `HEAD`'s, as git-lfs picks it; read only when a filter or merge program is configured) is rebuilt as the `key=value`
  lines of `git config -l`, split at line breaks and each line at its first `=`, as git-lfs splits them. So a key
  holding `=` or a value holding a line break cannot forge a setting. Every derived key that is an extension
  `clean`/`smudge`, holds a custom transfer agent's path or args, names a standalone transfer agent, or is
  `core.sshCommand`, `core.askPass` or `lfs.storage` is blanked with `-c`, matched after case folding as Go's
  `strings.ToLower` or JavaScript would fold it; from `.lfsconfig`, an extension's `clean`/`smudge` is left alone, as
  git-lfs ignores it there. A credential helper resets the helper list with `-c credential.helper=`. Nothing is kept
  for also being in the user's configuration. A blanked extension makes git-lfs fail, so with `filter.lfs.required`
  git refuses the write. An LFS download that needs a repository-configured credential helper now fails with `E_GIT`.
  The call is refused (`E_GIT`) when a derived key cannot be passed with `-c` exactly (a CR, a byte that is not UTF-8,
  a malformed name, a section or variable that is not lowercase); when the `.lfsconfig` is a link, is not a regular
  file or includes another file (git would read the included file, perhaps from a network share); and when a
  repository include target (any condition, existing or not) is inside a work tree of the repository, since the
  call's own checkout may write it before git-lfs reads it: a tracked config included with
  `include.path=../.gitconfig` (or similar) refuses every executor call. Not covered yet: a `.lfsconfig` the call's
  own checkout, cherry-pick or rebase writes before git-lfs starts (a server it names could still select a custom
  transfer agent). Config-based hooks (`hook.<name>.command` with `hook.<name>.event`, which git 2.56 runs whatever
  `core.hooksPath` says) are refused too, whatever the git version and with or without forwarding: when the
  repository's configuration (local, worktree, an include target of any condition) sets any `hook.<name>.command` or
  `hook.<name>.event`, every executor git call fails with `E_GIT` ("repository config defines git hooks"). The
  verification snapshot and reference (OpenCode v1 and v2), whose `worktree add` and index writes fire hook events
  too, refuse the same way through one more `git config` pre-check listing; their own git commands are unchanged.
- **OpenCode v2: the plan executor's git never downloads Git LFS objects (#208).** Every executor git call sets
  `GIT_LFS_SKIP_SMUDGE=1`: during a checkout, cherry-pick, rebase, fast-forward merge or `worktree add`, Git LFS asks
  no endpoint and starts no transfer program the repository's configuration names (`lfs.customtransfer.*`), even
  when the same checkout writes the `.lfsconfig` naming the endpoint. The executor then restores, offline, each LFS
  file whose object is already in the local LFS store, in slots and in the owner checkout when landing: it copies the
  object itself (size and sha256 checked) and git re-hashes the file through Git LFS's clean filter. Nothing is
  restored when the configuration names a Git LFS extension (`lfs.extension.*` in any letter case, whose programs
  clean would run) or opts out (`--skip`); `lfs.fetchinclude`/`lfs.fetchexclude` select the files (an include read
  conservatively: case-sensitive, a pattern with a `/` anchored at the root). A missing object stays a pointer file
  (`git lfs pull` fetches it). The restore never fails the call: over 10,000 files or 4 GiB, or on an error, the files
  stay pointer files and the executor logs a warning, which also names a temporary `.omr-lfs-*` file it could not
  remove (slots ignore that name). See [Safety model](docs/EXECUTOR.md#safety-model).
- **Development dependencies: patched `toml`, `zod`, `effect` and `minimatch`.** The lockfile resolved vulnerable
  versions through the `@opencode-ai/plugin` peer (`effect` 4.0.0-beta.83 with `toml` 4.3.0, `zod` 4.1.8) and the
  `@opencode/plugin` dev dependency (`minimatch` 9 and 10). `package.json` now overrides them to `effect` ^4.1.0 (which
  no longer depends on `toml`), `zod` ^4.6.6 and `minimatch` ^11.0.1. The published package has no dependencies, so
  installs of the plugin are not affected; this only changes what a clone of the repository installs.

## [2.10.0] - 2026-11-27

### Changed

- **OpenCode v2: plans in different repositories can run at the same time in one Claude Code process.** Executor
  ownership is scoped to the repository's shared git common-directory home, not the whole process. A second plugin
  copy for the same repository (including linked worktrees) still waits for the owner to dispose before taking over.
- **A filter defined only in a repository's own configuration now stops the verification reference (OpenCode v1 and
  v2) and the plan executor (OpenCode v2) instead of being skipped.** Where git writes (executor commits, WIP saves
  and restores, checkouts, resets, cleans, the reference's `stash create` and checkout), a filter that only the
  repository's local, worktree or included configuration defines is blanked and marked required, so git refuses rather
  than storing or checking out unfiltered content. Repositories whose filter lives only in local config (git-crypt,
  `nbstripout --install`, a local-only Git LFS) now get an executor error or no reference. Remedy: define the filter in
  global config (`git config --global filter.<name>.clean …`); a repository copy identical to the global one keeps
  working, and the plan executor currently needs that copy: with the filter only in global config, the executor's git
  does not see it and commits the content unfiltered (see Fixed). The executor also refuses to land into an owner
  checkout with populated submodules (land manually), because the cleanliness check would run git inside them with
  their own configuration.

### Fixed

- **OpenCode v2: held results are held again on OpenCode 2.3.0 and later, and the host's reports about the router's own
  children no longer show their raw text to the orchestrator (#174, observed on 2.4.2).** Those hosts report a finished
  child to its parent as `<background-result kind="subagent" sessionID="…" state="…" …>…</background-result>`, which
  the router did not recognise (it knew only OpenCode 2.0's `<subagent …>`): a held background result reached the
  orchestrator before its verdict, and the router did not take the completion from that report. One matcher now reads
  both shapes, attributes in any order, for the completion scan, the held placeholder (in every request and every
  compaction), the `[router` line rewrite of child text and the fail-closed redaction. The host also reports the
  router's own children (an LLM grader, a `router_delegate` producer, a plan-executor task) to the session that ran
  them. In every request and every compaction their report now carries one line,
  `[router] internal child finished; its result is handled by the router.`, in place of the child's text; the router
  still knows its children for an hour after their run, also after it removed them. The extra turns the host starts
  for those reports are not removed.
- **OpenCode v2: the router's own child runs work again on OpenCode 2.3.0 and later (#167, reported on 2.4.1).** Those
  hosts answer every native `subagent` call at once with a running result, so every child the router runs itself (an
  LLM grader, a `router_delegate` producer, a plan-executor task) was refused as pending and interrupted: verification
  came out UNVERIFIABLE, and delegations and plan tasks failed. The router now waits for its own running child
  (`session.wait`; the wait ends with the run's deadline or cancellation even where the host does not cancel it) and
  uses the child's final answer: the newest assistant entry of its current turn, only when that step ended and has
  text. A child whose run ended on a step without a final answer (cut mid-stream, or stopped after a tool call) is not
  used, and the text of an earlier step is never taken instead. A resumed child (delegate producer or plan task) is
  read only from what its new run added after a marker taken before the run, and only from an answer that follows this
  run's own prompt there; otherwise the previous turn's answer could be taken. A child that ends with no answer, an
  empty one or an error, a run that ended failed or interrupted, a failed, aborted or timed-out result, or a cancelled
  wait is not used: the run fails as before and the child is interrupted. The grading service span reports `completed`
  only once the child really completed.
- **Router-run git commands in the work root no longer run repository-configured programs.** The verification
  snapshot of the work root and the reference worktree's git calls now turn off `core.fsmonitor`, hooks (including
  `post-index-change` on an index write), `gpg.ssh.defaultKeyCommand` and the external diff, refuse the `ext`, `file`,
  `ssh`, `git`, `http`, `https`, `ftp` and `ftps` transports and any `protocol.<name>.allow` the repository sets, and
  run with `GIT_NO_LAZY_FETCH=1`, while keeping git's index refresh, so snapshot fingerprints are unchanged. The
  default snapshot's `status` no longer rewrites the user's index, and a submodule is refused before `status` or `diff`
  runs. The snapshot (default and hardened), the reference worktree and every executor git call (GitOps, the
  runtime's commits, WIP saves and restores, resets and cleans, the integration git and the landing probes) also blank
  the filter (`clean`, `smudge`, `process`) and merge drivers that only the repository's own configuration names,
  including the drivers its include files set, whatever the include's condition (a missing include target is skipped,
  as git skips it, and so is a dangling include link; on Windows one naming a reserved device such as `NUL` is
  refused); the executor reads them again for every git call. A driver set identically in system or global
  configuration keeps working, so for the default snapshot and the reference a global Git LFS and its
  `git lfs install --local` copy are unaffected (the hardened snapshot reads no system or global configuration and
  sees only the repository's copy, read-only, as before). The plan executor's hardened git does not read system or
  global configuration either, so it currently needs the filter in the repository's local configuration too (for Git
  LFS, `git lfs install --local`): a filter set only globally is not applied by the executor, so it stores and checks
  out that content unfiltered (tracked in #162). The listing runs in the environment of the command it protects. The
  router's other hardened git calls now blank `gpg.ssh.defaultKeyCommand` and refuse `ftp`/`ftps` too. Reading driver
  scopes needs git 2.26 or newer. If the driver configuration cannot be read (or the legacy `GIT_CONFIG` variable is
  set, for the reference), there is no snapshot or reference, and no executor git call runs.
- **One invalid value in an overrides file no longer drops the whole file (#80).** A bad tier `effort`, an
  `activePreset` naming no preset or an out-of-range `routing` key used to discard every other key of that file too,
  `routing` included. Now only the offending key path goes: the top-level key it sits under, or inside `presets` the
  narrowest of preset, tier and tier key (`presets.anthropic.fast.effort`). Each dropped path adds one config notice,
  `ignoring <path> from <file>: <reason>; the rest of the file applies` (`/router` lists it as
  `router: config notice: …`), and the rest of the file applies. The global override is still settled before the
  project-local one, so a conflicting project key is the one dropped (QA-4.1-21). A file none of whose top-level keys
  can be kept is dropped as a whole, as before. Valid configs load unchanged. OpenCode v1 and v2.
- **OpenCode v2: a background dispatch whose acknowledgement fails gives its reserved held handle back at once.** The
  handle reserved for the hold just before the in-flight attempt is registered was released only once an attempt
  existed: when the registration returned nothing or threw, the reservation stayed for `HELD_RESERVATION_TTL_MS`
  (7 h), took one of the session's pending slots and made `router_verify` answer `held` for a dispatch that is not held.
  It is now released on both failure paths.
- **OpenCode v2: `router_verify` on a background handle whose child is still running answers `held`, not `unknown handle`.**
  The handle is reserved and listed every turn from the background ack but registered only when the child finishes, so
  until then the registry did not know it and an orchestrator that polled it got `unknown handle` again and again. The
  session the handle was issued to now gets the held answer, and the verdict is replayed once it settles. Another
  session's reserved handle still reads as unknown, and a reservation is released when the held entry cannot be
  registered, so the handle is not answered `held` for hours after the gate posted its verdict directly.
- **`router_verify` answers an unknown handle terminally, and a call without a session id explicitly.** `unknown handle`
  now says the session has no record of it (never issued here, issued to another session, or no longer tracked after a restart,
  eviction or a failed background run) and that retrying will not change the answer. A call with no session id, for handles or `pending: true`,
  is answered `no session` instead of `unknown handle` or "no unverified delegations in this session". Wording only on
  OpenCode v1.
- **Plan executor: task commits and slot WIP saves use the user's resolved git identity even when it is only global.**
  Both paths explicitly disable signing and keep hooks and global config disabled in hardened git. Failures retain a
  sanitized stderr tail and exit code in warnings, metrics or attempt contexts, and blocking inbox items, with identity
  setup guidance when no identity is configured.
- **OpenCode v2: a hung plan-executor disposal no longer holds location cleanup forever.** The adapter waits at most
  30 seconds, warns on timeout, aborts the launcher's controllers and continues teardown. The original disposal remains
  observed and keeps the repository claim until it completes; restart the host if that claim stays stuck.
- **OpenCode v2: resumed background dispatches keep their own results and verification handles.** Historical completions
  first scanned after a resume no longer supply the resumed attempt's result, and held placeholders retain their attempt's
  announced handle instead of changing to the newest handle for the same child session.
- **OpenCode v2: repeated background finishes no longer discard a dispatch's verification.** A live held call keeps
  its original gate and verdict instead of being reclassified as a read-only delegation after its inputs were consumed.
  Missing dispatch inputs are reported explicitly as UNVERIFIABLE, never inferred as no acceptance and no changes.
- **OpenCode v2 / roles mode: `router_run` points script calls with arguments to configured commands.** Refusals
  list argument patterns, with commands running the same package script first (such as the default `test-files`);
  the tool description also includes a bounded list of commands accepting arguments. Argument acceptance is unchanged.
- **Plan executor: recompiling a plan after abort and purge in the same process can be approved again.** A new plan
  reusing the same id gets fresh slot pools and collection state; stale slot handles from the purged plan remain fenced.
- **OpenCode v2 / roles mode: each parallel tool call of a role agent is checked against its own arguments (#86).** The
  `execute.before` authority check now reads the call's tool and input when the hook is invoked, not after its awaits,
  so a refusal no longer names another parallel call's path when the host reuses or rewrites a pending call's event.
- **OpenCode v2: read-only tiers recognise the host 2.0.31 default permissions.** Host 2.0.31 dropped the
  `external_directory * ask` default, so its defaults were treated as explicit rules: the host's `.env` read rules were
  re-appended after the tier policy and `host default permissions not recognised` was logged. Both the 2.0.22 and the
  2.0.31 default sequences are now recognised (longest match); unknown sequences still fail closed. The v2 adapter now
  typechecks against `@opencode/plugin` 2.0.31.
- **Verification never runs a `git` found in the work root (#141).** The verification's git calls in a work root (the
  commits-since-dispatch diff, the test searches, the HEAD and reflog reads, the tree snapshot and the failure-recheck
  reference) ran a bare `git`, which Windows can resolve from the working directory, so a model could plant a `git.exe`
  there. They now run git by absolute path from outside the work root, as the router's git tools do, and refuse to run
  when the only git is inside it. The diff, the test searches and the HEAD reads also pass the router's hardening
  options (no hooks, fsmonitor, pager or signature programs, no optional locks). A security fix, on OpenCode v1 and v2.
- **OpenCode v2: a host session lookup that never answers no longer stalls the file tools (#161).** The session
  record (directory, parent, agent) that the role checks, the file leases and the stale-resume check read gives up
  after 10 seconds and then counts as a failed lookup, repeated after 2 seconds. A role agent's call is then refused
  (its check needs the record), and a resume of that session is not checked for staleness. The file leases give up at
  their own 5-second bound and skip their check for the call. A host answer that is no session record counts as a
  failed lookup too. The session's current directory, which a tool call looks up once for both a relative
  `read`/`write`/`edit` path and the git metadata guard, gives up after 2 seconds; the call then uses the directory of
  the session's last successful lookup, else the session record's. When no directory is known, a relative `read`,
  `write` or `edit` path fails the call (`[router] Refused: the session's location could not be read (…)`), as a
  failed lookup did before, and the git metadata guard refuses a delegated session's write (see Security).
- **OpenCode v2: the git metadata guard checks a moved session in its current location (#161).** The `filePath` that a
  relative `write` or `edit` `path` becomes was already resolved against a lookup made per call, but the guard resolved
  everything else against the directory the session had at its first lookup: patch and `apply_patch` headers and their
  path arguments, `multiedit` targets, the other path keys of a `write` or `edit` (`path` as written, `file`,
  `file_path`), and the session's repository (its git and common directories). After the host moved the session these
  were checked against the old directory. The guard now uses the call's own lookup, the one the relative path uses. The
  file leases and the role checks still use the session's first directory.
- **OpenCode v2: a tool call's bookkeeping uses the directory its checks used (#161).** After a tool ran, the router
  looked the session's directory up again to resolve the call's relative `read`/`write`/`edit` path for the
  changed-file record, the session's tool history and the guard's after-call step. That lookup could wait up to about
  12 seconds on a host that did not answer (2 seconds for its own lookup, then up to 10 for the session record when no
  earlier directory was known), could see a session the host had moved since, and when no directory was known it
  skipped that bookkeeping for the call. The router now keeps, per call, the directory the call was checked against
  and reuses it, without asking the host again. So the after-call step records the directory the call was checked
  against: a session the host moves while the call waits (for example on a permission prompt) is recorded at its old
  location. It keeps at most 1000 calls, for up to an hour each (a call can wait that long on a permission prompt),
  only for the session that made the call, and drops a call's entry when the call is refused and a session's entries
  when the session is deleted. Past that, or when the call's checks needed no directory, it looks the directory up as
  before.
- **OpenCode v2: five more host lookups no longer wait forever on a host that does not answer (#161).** Each now gives
  up after 10 seconds, the bound of the session record, and then counts as a failed lookup, with the same result as
  before:
  - reading a role child's session to bind it to its dispatch: the child stays unbound, so its role calls are refused;
  - reading that child's first message for the binding: the child is bound by its title, as when that read fails;
  - reading a session's first message to check a plan task: the tool call is not checked and the next call tries again;
  - reading a resume target's first message for the stale-resume check: the target counts as one that could not be
    checked, so the resume is not refused as stale;
  - checking whether a session is the root (the legacy plugin's lookup): the session is not proven to be the root, so
    the git metadata guard refuses only the writes it refuses for a delegated session (paths that name git metadata,
    or any write while the session's directory is unknown), and the delegation instructions are still added to its
    prompt. On OpenCode v1 this lookup is not bounded, as before.

### Security

- **A bare repository opened as the project is protected as git metadata (#161).** When OpenCode is opened at a bare
  repository that holds its worktrees (`proj.git`), the git metadata guard did not see a repository there (it looks
  for `.git`), so delegated agents could write the repository's own files: `config`, `hooks/`, `HEAD`, `objects/`,
  `refs/`. The guard now recognises git's bare shape (a `HEAD` file and `objects` and `refs` directories, which may be
  links to local directories) in the session directory or the nearest directory above it with that shape, unless a
  checkout comes first, and refuses writes into that repository with the usual refusal. The files of its linked
  worktrees inside it stay writable, if the worktree's admin directory and its `.git` file point at each other and the
  admin directory's `commondir` names the repository (the `.git` file itself stays refused); a worktree inside one of
  git's own directories (`hooks`, `objects`, `refs`, `lfs`, …) never is. A session in a linked worktree is checked as
  before. OpenCode v1 and v2.
- **A patch call whose extra patch text cannot be read is refused (#161).** The host reads the first string among
  `patchText`, `patch_text`, `patch` and `input`; the git metadata guard also reads the others. One of those with a file
  header that names no path (`*** Add File:` and nothing after it) was skipped, and now makes the call refused like an
  unreadable patch. Another key's text without file headers is still ignored. OpenCode v1 and v2.
- **OpenCode v2: a delegated session's write is refused while its directory is unknown (#161).** When the session's
  directory cannot be looked up and none is known, the git metadata guard cannot resolve the call's paths and the
  session's repository. An `edit`, `write`, `multiedit`, `patch` or `apply_patch` call of a delegated session (a tier
  or plugin agent, any session the router has not proven to be the root) is then refused: `[router] Refused: the
  session's location could not be read, so this write cannot be checked for git metadata, which delegated agents may
  not write (fail closed).` A path that names git metadata keeps the usual refusal. Before, the guard resolved such a
  call against the plugin's directory and could miss the git metadata of the session's own repository (for example
  `../<name>.git/config` from a linked worktree of a bare repository). The cost: while no lookup of that session's
  directory has succeeded in this process (neither a tool call's own lookup nor the session record; other host
  answers about the session do not count), its `patch`, `apply_patch` and `multiedit` calls and its `write` and
  `edit` calls with an absolute path fail (with a relative path they fail already, see Fixed). A refused call first
  waits for its lookups to give up: 2 seconds for the call's own lookup, and up to 10 more for the session record
  when there is none yet. This refusal does not apply to read-class calls, but a relative `read` path fails in the
  same state, as described under Fixed. The orchestrator is not affected once the router knows it as the root; a
  root session not yet resolved as the root is refused like a delegated one, or waits for that lookup.
- **Delegated agents can no longer write repository git metadata with the file tools (edit, write, multiedit,
  patch).** Role agents were already refused; tier agents, plugin agents (#81) and every other delegated session now are
  too. An `edit`, `write`, `multiedit`, `patch` or `apply_patch` call is refused when a file it names is `.git` or below
  it, in any spelling the filesystem treats as `.git` (case, trailing dots or spaces, NTFS streams, 8.3 names, a link,
  `..` read either as the filesystem or as the host resolves it), or lies in the git or common directory of the
  session's repository (a linked worktree's too, also a bare repository that holds the worktree; the checkout's own
  files stay writable). On OpenCode v2 paths resolve against the session's own location. A path the router cannot
  resolve, and a patch whose files it cannot read, is refused as well; that includes UNC and device paths, except paths
  inside the session's own directory when the project itself is on a share. The refusal reads `[router] Refused:
  writing git metadata (<path>) is not allowed for delegated agents.` The orchestrator session is not affected;
  `/bypass` and the enforcement mode do not turn the check off. Shell commands are not covered. Ordinary files and
  `.gitattributes`, `.gitignore` or `.github/` are unaffected. The published agent permissions are unchanged. OpenCode
  v1 and v2.

## [2.9.1] - 2026-10-25

### Changed

- **`hybrid` preset: `medium` and `heavy` run at `high` instead of `xhigh`.** `openai/gpt-6.1-sol-fast` (variant)
  and `anthropic/claude-opus-5-5` (variant and effort) drop one reasoning level to cut cost; models and cost ratios are
  unchanged.

## [2.9.0] - 2026-10-25

### Added

- **OpenCode v2: `routing.orphans.resume`**, `"refuse"` by default or `"allow"` to skip the early stale-role-resume check.
  A bounded process-wide registry tracks refused resumes and lost role dispatches; the first refusal warns, later
  ones log at debug. Binding-lookup failures share a separate process-once warning, then log at debug. Inert on v1,
  where the existing v2-only-features notice also names orphan cleanup.
- **OpenCode v2: role-dispatch decision rows record where their risk came from.** `trace.riskSources` lists the class
  base risk, the rules estimate, the route line's `risk=` claim, the merged facts, any inherited resume risk and the
  effective risk, plus an optional bounded vocabulary label (a single word or a table id, never prompt text). Routing
  is unchanged; older rows stay readable.
- **OpenCode v2: configurable `routing.roleFloor: "gated"`** (bundled `tiers.json` or global override, not project overrides;
  code default `"strict"`). A role dispatch that may edit
  and run commands, whose detection is `grader`, whose risk is not `high`, whose return gate runs and whose role can
  be raised from `medium` straight to `heavy`, gets a `medium` authority floor instead of `heavy` (bounds reason
  `gated:authority`, recorded only when gating lowers the final floor). A verification FAIL, and for gated children also
  an UNVERIFIABLE return, raises the resumed child to `heavy`. Every other floor cell is unchanged; inert on OpenCode v1.
- **OpenCode v2: intrinsic service observations for the amended G8 oracle (A-6.1-1).** With the opt-in observations
  below, verification checks/grading, integration rebase/checks/fast-forward and phase-suite commands emit paired
  service spans that bracket only their execution; preparation, slot and lease waits, and retry backoff are recorded as
  separate spans so they cannot inflate a bound term. Off by default and inert on OpenCode v1.
- **OpenCode v2: opt-in diagnostic observations.** Set `MODEL_ROUTER_V2_OBSERVATIONS=<directory>` to an existing
  directory before setup to write bounded, sequence-numbered JSONL streams, sealed on adapter disposal. They
  record dispatch native-argument fingerprints, completion effects, scheduler and physical-slot transitions,
  without prompt or file content. Off by default and inert on OpenCode v1.
- **CPX e2e smoke diagnostics:** bounded wrapper/child-command timings and host/setup/launch checkpoints are
  retained with failure evidence before scratch cleanup. These are diagnostic observations only; executor
  behavior, offline checks and G1–G12 bounds are unchanged.
- **CPX soak: `npm run soak:analyze` offline soak analyzer (amendment A-6.1-3).** It reads retained soak evidence and
  reports observations, violations and per-criterion and per-subcase status. Subcases the current logs cannot show
  are reported as `not-observable` declared gaps, never as passes (A-6.1-6); an overall passing verdict requires at least
  five working days and every required criterion to be `ok`. Absence of evidence is never a pass.
- **OpenCode v2: `/router stats` shows a "Dispatch durations" table and an "Orchestrator cache-read share" line** when
  timing logs exist.
- **OpenCode v2: background dispatch.** A subagent dispatch whose predicted duration is long runs in the background
  (`routing.background.mode`: `auto` decides from the predicted duration, `model` lets the orchestrating model decide,
  `off` keeps every dispatch in the foreground as before; `routing.background.minPredictedMs` sets the `auto` threshold).
  The router state lists the dispatches in flight and those completed since the last turn, and the router guarantees
  apply when a background child completes.
- **OpenCode v2: held results with verdict delivery.** The result of a background dispatch that requires verification
  is held: the orchestrator sees a placeholder until the verification gate settles, a resume of the held child is
  refused, and the verdict is posted to the orchestrator's session. A held result whose gate gives no verdict (a
  failed or interrupted child, no verification required, an error in the gate, a restart that lost the verification
  data) is posted as `UNVERIFIABLE` with its reason, never as `PASS`. `router_verify` refuses a held handle: its own
  gate posts the verdict.
- **OpenCode v2: work leases** (`routing.leases.mode`, `routing.leases.run`). A child session holds a lease on each
  file it edits in its checkout; another child's edit of that file in the same checkout is refused until the lease is
  released (a plan task's lease also refuses another plan task's edit of that path in any linked worktree), search
  results under another holder's edit are omitted, and `router_run` annotates or refuses a run on a leased target.
- **OpenCode v2: restart recovery.** In-flight dispatches, held results and pending verifications are journaled in
  `pending.jsonl` in the per-user state directory (`~/.local/state/opencode-model-router`, or
  `$XDG_STATE_HOME/opencode-model-router` when set, outside Windows), never in the temp directory. `/router approve`
  refuses that directory and any repository inside it (a protected location). After a restart the router recovers a
  dispatch whose child finished, re-posts a verdict that was reached but not delivered, and keeps posted results
  hidden. A restored pending verification keeps its cross-repo checks: the branch and HEAD recorded at return, the
  unobservable writers and the check placements of a deferred dispatch are journaled and checked again, and a record
  with a malformed one is dropped. A dispatch's perimeter is not journaled, so `router_verify` on a restored handle
  whose dispatch had one reports `UNVERIFIABLE` (`perimeter lost in restart`), never `PASS`. A held result's
  dispatch-time head is journaled and checked again: a held result whose head or perimeter was lost settles
  `UNVERIFIABLE`, and a restored held result settles in place. A journal that vanishes under a running process is
  rewritten from memory. OpenCode v1 ignores every `routing.background.*` and `routing.leases.*` key and logs one
  notice per process that names them.
- **OpenCode v2: the plan executor is Windows only in this release.** Its execution slots need a drive-letter path
  (`routing.executor.slotsDir`, default `<drive>:\.omr-slots\<planId>`). On platforms other than Windows it is inert:
  `router_plan` and `/plan` are not registered, `/router` does not list `/plan`, role agents get no slots rule and no
  executor-home lookup runs (`<git common dir>/omr-executor`, found on disk without running git, is still denied to
  them whenever the common directory resolves, even before it exists), invalid `routing.executor.*` values are not reported, no executor discovery runs at start, and when
  roles mode at start with enforced leases and verification not `never` would assemble it the router logs one notice
  per process, `plan executor requires Windows; router_plan and /plan are not registered`.
- **OpenCode v2: plan executor registration.** `router_plan` and `/plan` are registered only in roles mode selected at
  start, and `router_plan` resolves the executor at call time; `/router` lists `/plan` only when it is registered, not
  user-defined, and the executor prerequisites hold (roles delegation, enforced leases, verification not `never`, a
  location inside `routing.workRoots` when configured). State-changing and authority actions (`compile`, `residue`, `approve`, `adopt`, `abort`, `purge`, `land`,
  `answer`, `pause`, `resume`, `add-tasks`, `done`, `gc`, and any other state-changing action) require a proven
  depth-0 session with no parent, with no bound-plan-child exception; failed parent lookups refuse. Read-only
  `status`, `ready`, `export` and `/plan inbox` allow roots or exactly bound plan children reading only their own
  explicitly named plan, never another plan. The same rule guards the tool and command. An existing user-defined
  `/plan` is preserved: v2 checks the host command registry, logs one conflict warning and keeps `router_plan` available;
  v1 adds no `/plan` notice for that user command. Active plans add executor instructions to router state after the plan
  section. Assembly requires a git repository, roles delegation, enforced leases and a plan-task verifier with
  verification enabled; otherwise the tool and command report why the executor is unavailable. The keys, tool and
  command have a user guide ([docs/EXECUTOR.md](docs/EXECUTOR.md)) and a design record
  ([ADR 0007](docs/adr/0007-critical-path-execution.md)); `slotsDir`, `integrationChecks`, `phaseSuite`,
  `provision` and `python` are trusted keys that only the global override sets. `/router approve` refuses a repository's
  executor home (`<git common dir>\omr-executor`, with its plan and slot-marker directories) and any repository inside
  it; that check runs git within one 15 s bound in all, and
  refuses a candidate it could not finish in time. OpenCode v1 ignores every `routing.executor.*` key and logs one
  notice per process that names them; a best-effort `/plan` use without a user-defined command shares that notice and
  adds no output. The v1 tool, command and help maps are unchanged. Breaker answers and QA-cap `accept`/`fix` answers
  that unpause a phase re-enqueue its verified tasks and wake the integration lanes, without duplicating queued entries
  or bypassing task leases. Foreign plans attach read-only: startup and failed-adopt recovery check the ledger's
  repository before opening a writer, so viewing a foreign plan takes no writer lock and changes no writer epoch or
  journal. Status remains available; mutation requires that repository. The trusted slots root stays allowed after a
  restart or `/router-reload` while slot and integration worktrees exist; roots inside or above a non-slot checkout are
  refused, and the default slots drive comes from the location's repository toplevel; a registered worktree whose folder
  is gone never blocks that allow. One executor runs per process: a plugin copy refused by the process claim waits and
  assembles once the holder disposes, running recovery once, and is wired into the host exactly like an executor
  assembled at start (plan state, executor instructions, host events, retry stop, ordered disposal). Plan-task
  verification is cancelled first at disposal, a verdict decided before disposal is still journaled, manual `gc` of a
  completed plan waits for pending phase tags, and `purge` creates no directories, removes the empty plan directory and
  skips collection for an invalid `slotsDir` when the plan holds no slot markers. A `NEED MORE: budget` end resumes
  the same child session as many times as the guard's cumulative call multiplier allows (`BUDGET_RESUMES`), then
  parks as `budget-cap`; each budget resume starts a new guard round for that child across plugin locations (its per-dispatch budget and read
  count restart, the cumulative ceiling stays). A superseded run's late rejection cannot interrupt or unregister its resumed round.
  Plan children keep their resolved tier for both round budgets and cumulative ceilings. An editing task's
  child gets the executor's `CAP:12` read cap (its `[cap: n/12]` and `CAP REACHED` banners, as a routed child's `CAP`)
  and its route's `budget=` as its call budget; interrupted, parked or lost attempts keep
  their uncommitted work on `omr/<plan>/wip/<task>` for the next attempt; WIP refs remain until purge, including after
  abort. Unsaved-slot holds are rebuilt after restarts; gc and purge retry saving before collection. Purge waits up to
  30 seconds for abort cleanup and refuses if it is still pending. Successful clean or presaved releases clear rebuilt
  holds too, preventing duplicate abort releases; retained gc predicates still refuse any remaining hold.
  Metadata-less slot directories are quarantined,
  not counted as clean, and pool gc preserves uncommitted work unless the caller explicitly marks it saved.
  Orchestrator-shell filtering drops only the semicolon-delimited clause marked `(orchestrator shell)`, not its
  neighbours, and compilation warns on mixed criteria lines. A block left with no criteria and no checks falls back to
  the inferred DoD. A cap written in the plan is neutralised with the task's other directives, and shared-context
  directives are neutralised at compile, keeping the stored text identical at launch; editing tasks receive the
  executor's own `CAP:12`, placed first (right after `PLAN CONTEXT`, before the shared context and the task text), so
  it is the first cap token in the child prompt even when a plan token split across lines survives neutralisation.
  Compilation takes the base branch tip from the repository toplevel (detached HEAD is refused) using the
  full branch ref, so a same-named tag cannot confuse it; approval reads the actual plan's ledger rather than deriving
  its id from the slots directory and refuses a moved base with `E_STALE_BASE`. Integration/CI worktrees start from
  the ledger's integration head. Disposal no longer waits on a launch begun after it started: once a plan is disposing,
  the runtime hands the launcher no new child and no budget resume. A park whose slot work could not be saved keeps
  the slot on the parked task (the ledger accepts a slot on a parked task for this), so the slot is never reset or
  released while that work is unsaved. After an abort, slot collection (automatic or `gc`) waits until each cancelled
  child's slot was saved and released, or held when its save failed, so a slot is never collected mid-save.

### Changed

- **OpenCode v2: the cost doctor separates fresh unknown bindings from stale role resumes.**
  `role-binding-unknown` warns only for fresh children; the new `role-child-stale-resume` info finding reports
  resumed unknown-binding rows over 7 days and this process's refused resumes, without a notice. It suggests
  `routing.orphans.resume: "refuse"` only when set to `"allow"`; role-stats totals are unchanged.
- **OpenCode v2: stale role-child resumes are refused before a new attempt starts.** An unregistered or retired
  dispatch nonce would leave the child unbound (local actions only, no work root): dispatch a fresh task with the same
  prompt and route line instead. Plan children, live/recovering attempts and other unknown-binding causes are unchanged.
  A lost role-dispatch wake adds `Dispatch a fresh task: resuming it is refused.` only with live roles and resume mode
  `"refuse"`. The refusal covers dispatches lost in a restart or already finished, and names the call's agent.
- **OpenCode v2: roles protocol teaches slicing for cost within its existing byte budget.** Non-design work is split
  into edit-only implementer dispatches (`class=implement needs=edit d=deterministic` + `testsPass` acceptance), keeping
  the authority floor at most `medium` even at high risk when verification is enabled; a slice that must run commands
  gets a machine check and `VERIFY:required`, avoiding the `heavy` write + exec authority floor when the router gates
  it. Routing is unchanged.
- **CI: pull requests are Linux-only; one Windows Node 22 typecheck + full-suite coverage job runs on master pushes
  and manual runs.** Linux e2e and Bun smoke stay blocking. Without Windows coverage, only `src/verify/exec.ts`
  and the `src/executor/` prefix are warn-only; with it, all coverage gates block (G-21).
- **OpenCode v2: register `router_plan` and `/plan` only in roles mode selected at start, like `router_run`.** Tiers
  mode no longer carries the unusable plan-tool schema; switching to roles needs a restart. `/router` help never
  advertises an unregistered or user-defined `/plan`. OpenCode v1's tool, command and help maps are unchanged.
- **OpenCode v2: shorter serial integration entries.** Integration checks on the slot the queue has just rebased to the
  candidate no longer reset it a second time (clean and HEAD check only, falling back to the full prepare on a HEAD
  mismatch or provisioning drift), and the check-selection reads overlap the clean. Bisect probes, reruns, reverts and
  phase suites keep the full prepare.
- **CPX e2e smoke: the G8 makespan bound is recorded, not asserted (owner amendment A-6.1-2).** The throughput run
  still reconstructs and records makespan, CP_eff, W_auth/p, ΣI_service, the bound, the ratio and whether it was met;
  service-evidence integrity and the 10,000 ms idle-with-ready ceiling stay asserted. Delegated grading observed as
  `service-unattributed` is recognized verification evidence credited at zero intrinsic cost, so the computed bound is
  conservative.
- **CPX e2e smoke: amended G8 intrinsic-service oracle (A-6.1-1).** The bound uses the pre-run DAG, authored work,
  attributable verification/integration/phase-suite service and configured parallelism, with fail-closed evidence
  checks and raw CP/integration diagnostics retained. Throughput uses the default integration batching; resilience
  keeps singleton batches.
- **OpenCode v2: declared plan writers must produce a diff in every verification mode.** The owner's 2026-10-14
  amendment to M39 makes a nonempty write footprint with no changes a counted `commit-failed` (`no changes`) for
  `VERIFY:required`, `deferred` and `none`: bounded retries, then park, never silent `done`. No idempotent exception
  is allowed. Empty-write no-change success and its phase-gate reconciliation are preserved.
- **OpenCode v2: per-turn router state moves out of the system prompt.** The pending-verification list, late
  verification notices and the route hint are delivered in a per-turn `<router-state>` message appended after the
  conversation, so the system prompt stays byte-stable across turns. Late notices are repeated every turn until
  `router_verify` reads them. OpenCode v1 is unchanged.

### Fixed

- **OpenCode v2: `/router` lists `/plan` only when `/plan` is registered and the executor can assemble.** That is roles
  mode selected at start and still configured, no user-defined `/plan`, enforced leases, verification not `never` and a location inside
  `routing.workRoots` when configured. Without a routing block, help remains byte-identical to the legacy output;
  OpenCode v1 is unchanged.
- **OpenCode v2: a task blocked by a reverted dependency keeps its unsaved work.** The integration queue no longer
  gives such a task's slot back to the pool unsaved. The work is first saved at the task's WIP ref (a failed save keeps
  the slot leased). A running task's slot is released once, by the executor, after its cancelled child has ended.
- **OpenCode v2: recovered plan work keeps interrupted-attempt safety.** Re-provisioning saves an owned slot before
  releasing or resetting it and retains unsaved-work holds on failure. Recovered budget ends wait for root-context
  admission before resuming the same child; launcher-liveness evidence follows the current resume round. Abort drains
  attachment verification before saving/releasing its slots, and collection waits for those pipelines too.
- **OpenCode v2: executor recovery no longer deadlocks when a task was verifying at restart.** Recovered
  re-verification (and a finished child's completion) no longer blocks the recovery barrier: it waits for the owning
  root's next router call, then runs. An adopt cuts the old attachment's graders, and a cut observation is no longer graded as a counted
  `unverifiable` by the next attachment.
- **OpenCode v2: plan slots are claimed in launch-priority order.** A slot acquisition took its place in the pool's
  queue only after its own `git rev-parse` returned, so the highest-priority task could claim the last slot and wait
  behind every other slot's provisioning. Claims now queue in call order and await their base lookup inside the claim.
- **OpenCode v2: after a host restart, the executor requeues a plan child at once when its launching process is
  provably gone.** It records each child's launcher (pid, hostname, per-process token); recovery treats a child as lost
  without the 60 s liveness probation only when that process is dead on this host and the child was not running a tool
  when the host stopped (host contract C16). A child stopped inside a tool, whose processes (for example a `router_run`
  test run) can outlive the host, keeps the probation, as does every other case.
- **OpenCode v2: diagnostic observations record a scheduler graph row for every committed ledger batch**, including
  metric-only batches, so a runtime row never reports a ledger sequence that no graph row preceded.
- **OpenCode v2: a plan-task verification that cannot snapshot its slot says why.** The unverifiable result now
  includes a bounded, scrubbed reason (for example a git timeout or a missing file) naming the git stage that failed;
  it still fails closed. A grader that cannot start, and each transient verification rerun, log their reason.
- **OpenCode v2: integration check selection never treats a failed `git show` as a missing file.** Only git's explicit
  "path does not exist" error means absent; any other read failure fails the check as `prepare`, never a `no-checks`
  pass. A failed prepare now waits for its overlapped reads before the slot is retried.
- **OpenCode v2: integration-check pytest uses the slot's virtual environment again.** Since the guarded-executable
  change, pytest checks ran the host interpreter without the slot's environment. They again run the slot's provisioned
  `.venv` interpreter with `VIRTUAL_ENV` set, the virtual environment first on `PATH` and `PYTHONPATH`/`PYTHONHOME`
  unset, as `router_run` does; credentials stay stripped and `ComSpec` is the validated system shell on Windows. The
  `.venv` interpreter is accepted only when it matches the slot's post-provisioning snapshot (path, size and
  modification time), the same trust rule as `router_run`. Otherwise the absolute host interpreter outside the slot runs.
  A file planted in the slot root is never selected. As in `router_run`, a slot without a detected Python manager gets
  no virtual environment (and unsets `PYTHONPATH`, `PYTHONHOME` and `VIRTUAL_ENV`); only outside a registered slot do
  the host's values pass through. The interpreter is resolved again from the configuration for every slot a command
  runs in, never reused from another slot.
- **OpenCode v2: QA fix tasks get a launchable route line for any repository path.** A repository or phase root that
  cannot be written safely into a route line (brackets, quotes, separators) is omitted, since the slot root is always
  appended at launch; fix tasks stored by the earlier build with an unbracketed line launch as well.
- **OpenCode v2: the executor's default QA fix task route line is now a well-formed `[route ...]` line**, so a fix task created at runtime without a phase `FIX` template launches instead of failing route rendering.
- **OpenCode v2: service observations exclude process preparation, mark native grading without provider-attempt events as insufficient evidence, and attribute plan-task checks and grading to the checked candidate.**
- **OpenCode v2: the executor admits tasks to physical slots in critical-path priority order.** A lower-priority
  task no longer takes the only free slot ahead of a higher-priority ready task, and a durable slot release reschedules
  slot-blocked tasks at once instead of waiting for their retry backoff.
- **OpenCode v2: reused executor slots no longer launch dirty or at the wrong base after dependency provisioning.** An
  acquisition whose reset ran an installer afterwards gives no reset proof, so the launch resets the slot again.
- **OpenCode v2: executor children adopted after a launch-confirmation timeout get their timing row**, exactly once,
  without reviving the launch's settled completion effects.
- **OpenCode v2: executor launches reuse acquisition's verified reset at the current integration head, avoiding a duplicate reset while retaining full preparation for moved heads and unproven leases.**
- **OpenCode v2: the executor's idle-with-ready metric reports a duration exactly equal to its endpoints.**
- **CPX e2e G8 idle checks reconstruct maximal episodes from committed v2 observations.** Failed slot/launch
  reservations no longer hide stalls by fragmenting ledger metrics. The unchanged 10,000 ms ceiling applies to
  whole episodes; every ledger fragment must be covered, and missing seals, sequence gaps or dropped events fail
  closed. The asserted G8 idle predicate, confirmed by the owner on 2026-10-14, is **A: durable ready work with
  provider capacity**, so time spent waiting for a physical slot counts as idle. The physical-slot-blocked/launchable
  split (predicate B) is diagnostic only and cannot shorten an asserted episode; the 10,000 ms bound has not been
  relaxed. Per-host streams are retained before scratch cleanup, including incomplete failure/restart diagnostics.
- **CPX e2e smoke throughput checks follow the strict G8 contract:** provider delays and the independent CP/W
  oracle use authored fixture milliseconds, makespan has no additive slack, and idle with ready work is capped at
  10,000 ms. By owner amendment (2026-10-14) the fixed 90 s per-host watchdog, which cannot hold a complete run
  (measured serial integration alone is ~75–85 s), is replaced by one derived from the contract: a 60 s setup
  watchdog, then 1.3 × max(CP, W/p, entries × 5 s) plus a 60 s audit margin, capped at 300 s per host. The
  per-entry allowance only sizes the watchdog; the G8 assertion keeps the measured serial integration.
- **OpenCode v2: malformed shared lease registry entries no longer disable enforcement.** Entries are validated
  individually; an invalid entry is refused without replacing it or disturbing valid registries. If the registry cannot
  start with leases enforced, lease-checked file, search, git and run tools are refused instead of bypassing enforcement.
- **OpenCode v2: plan checks re-resolve inherited router commands for the prepared execution slot.** Phase suites,
  base checks, bisect probes and revert regressions refresh the command executable, environment and authorization
  against the checkout under test rather than reusing the integration worktree's resolution. Explicit working-directory
  and environment overrides are preserved. Configured commands and commands with explicit `cwd` or `env` overrides
  execute unchanged in full instead of being replaced by scoped runs; ordinary equivalent package-script test scoping
  is retained.
- **OpenCode v2: plan phase bisects distinguish actual file-scoped checks from full-command fallbacks.** A full or
  mixed run cannot establish isolated-file evidence. With a failing base and no valid isolation, a regression remains
  unattributed instead of blaming the wrong task; a file-scoped bisect also stops unattributed if a historical probe
  falls back to full commands. Genuine file-scoped bisects are preserved.
- **OpenCode v2: explicit plan-writer routes are checked against the selected role's edit grant.** Compilation uses
  the resolved role policy, including configured permission narrowing, rather than class/tier heuristics. A writer
  routed to a general role without an `edit` grant is rejected with a task and line diagnostic; valid edit-capable routes
  remain accepted.
- **OpenCode v2: failed rebase cleanup preserves the initiating Git error.** Cleanup checks the slot's rebase state
  before aborting and retains the original failure alongside any cleanup error. Integration refusals persist bounded
  diagnostic details in the journal with URL credentials redacted from keys and string values before clipping, with
  bounded traversal and output handling.
- **OpenCode v2: inferred plan writers no longer launch as read-only explorers.** Before role selection, explicit
  or ownership-inferred write footprints reconcile automatically inferred read-only classes and add the `edit` need,
  keeping the tier, pin, risk and existing needs. Incompatible authored read-only routes fail compilation with a task
  and line diagnostic instead of being silently overridden. Manual/preflight/QA tasks and `Writes: none` are excluded;
  explorer permissions are unchanged.
- **OpenCode v2: plan phase suites and base checks run in the CI slot at the commit under test, not the integration worktree's current head.**
- **OpenCode v2: plan phases no longer stall after a no-change completion.** Tasks that finish without a commit and
  manual/preflight tasks reported done reconcile their phase gates and dependent phases, so QA launches without another
  orchestrator turn.
- **OpenCode v2: work leases no longer collide across linked worktrees.** Two child sessions that edit the same
  repo-relative path in two worktrees of one repository (`git worktree add`) are both allowed: an ordinary write lease
  is keyed by its checkout, not by the repository, and a write whose target the router cannot read is refused only while
  another child holds a lease in the same checkout. The leases of plan tasks stay repository-wide among plan tasks, so
  two plan tasks that edit one path in two slots still refuse each other, and a plan child's write whose target the
  router cannot read is checked against the plan-task leases in the whole repository. A path spelling that may name
  any file (a device path, an 8.3 short name, a drive-relative path) still fails closed against every holder anywhere.
  A refusal names the file under edit and asks for the requester's own path in `NEED MORE: lease` (repo-relative for a
  plan task). Reads were already keyed by the file on disk. OpenCode v1 is unchanged.
- **OpenCode v2: plugin module copies share one process-wide lease registry.** Snapshot restoration is attempted only
  once when the registry is created, even if the snapshot is missing or invalid, so a later location cannot overwrite
  live leases by restoring again.
- **OpenCode v2: a resumed background dispatch delivers its own answer.** It no longer takes an earlier turn's
  completion as its own result, even when the earlier turn was still being processed when the parent saw it, nor the
  child's earlier answer. Completions are told apart by the message that carries them rather than by their text, so two
  turns with the same answer each get one verdict; a dispatch whose child ended before its answer could be read is
  read again on the parent's next request instead of waiting for the 6 h sweep. Known limit: the set of completions
  already taken lives in memory, so a resume right after a plugin restart can still mis-attribute.
- **OpenCode v2: background dispatches without a deterministic check are graded.** Their grader launches as the
  orchestrator agent that made the call, also after a restart, never from a role child's context (which denies
  `subagent`); an entry journaled by an older build falls back to the parent session's current agent and its latest
  assistant message (looked up for at most 2 s, and not for a completion that did not succeed), and a result that
  could not be verified is tagged `UNVERIFIABLE` instead of `PASS`. Acceptance is unchanged. OpenCode v1 is unchanged.
- **OpenCode v2: one plugin copy per process decides each background call.** Call claims are process-wide across the
  plugin copies a host loads per location (bounded to 8000 claims in all, the oldest of any copy evicted first): a
  call that reaches several copies is completed once, and the claiming copy's background decision stands. A copy that
  lost the claim leaves the call's `background` flag as it found it and does not tell the orchestrator the result is
  unverified. OpenCode v1 is unchanged.
- **OpenCode v2: an unrecorded child session never backgrounds a dispatch.** A child the plugin never recorded (after a
  reload, or past the 1000-entry bound) no longer counts as a root parent in the background decision (root parents
  only): its kind comes from the role decision's session read or from the host, and a failed lookup keeps the
  foreground value. OpenCode v1 is unchanged.
- **OpenCode v2: background-first runs write `turns.jsonl` rows.** The end of a root session's run now closes its
  orchestrator turn, so the kickoff and each wake-up (runs that no user prompt starts) get one row each, even while a
  background dispatch is still open. OpenCode v1 is unchanged.
- **Role prompts: the dispatch's work root wins over the host's environment block.** The work-root rule of every role
  prompt now says that the router's `Working directory:` line and the work root in the dispatch's ENVIRONMENT win over
  the working directory in the host's environment block (role children get the task without the route line), so a role
  no longer refuses its work root because the host named the parent's directory.
- **OpenCode v2: a second booted location no longer settles another location's running dispatch as `lost in
  restart`.** When one host process loads a router instance per location, each instance now keeps a beat file in
  `pending.instances` next to `pending.claims` while it holds a session claim. A new instance refuses to adopt a
  session whose claim belongs to a live sibling instance, so that instance's records stay dormant and its verdict is
  the only one delivered. A dead owner (stale beat, or dead pid) is still recovered as before. Journal and claim
  records written by earlier builds read as before. OpenCode v1 is unchanged.
- **OpenCode v2: no start-up reference GC in a location outside `routing.workRoots`.** When `routing.workRoots` is
  configured and non-empty, an instance loaded in a directory outside every entry skips the start-up reference GC and
  logs one info line naming the skip. Role agent registration in roles mode still lists the repository's worktrees
  there (`git worktree list`, read-only), so a `routing.workRoots` glob meant for later-created worktrees does not drop
  the existing ones from the role agents' `external_directory` rules. With executor enforcement enabled, role agents
  still deny the executor home there when worktrees were listed or their listing failed, and get no executor slots-root
  allowance. The location check uses the documented
  glob semantics (`*` crosses separators, as in the role agents' rules) and compares canonical paths. Without
  `routing.workRoots` nothing changes. OpenCode v1 is unchanged.
- **OpenCode v2: `router_verify` on a held background handle reports the verdict its gate reached** (method, outcome,
  reasons, caveats and notes). It used to settle every held gate verdict as a deterministic result with no caveats, so
  a checker that could not verify showed "UNVERIFIED: deterministic" without the grader's reason and a pass with
  caveats showed "✓ verified". The stored pass/outcome always match the posted tag (a trivial dispatch the gate accepts
  unverified reads pass, a pass that `strictUnverifiable` rejects reads fail, also when re-posted after a restart). The
  posted verdict is unchanged. OpenCode v1 is unchanged.
- **OpenCode v2: plugin copies loaded per booted location share the pending journal safely.** A fresh writer mark of
  the same process under another module token counts as a live writer (start-up compaction is skipped), each copy
  compacts through its own temp file, and a recreate merges the records of every copy. Beat files in
  `pending.instances` are written atomically, a half-written beat counts as live while its modification time is
  fresh, and stale beats are swept at start. When the host evicts a location while its child still runs, the adopting
  instance keeps that dispatch dormant until its end event instead of reporting it `lost in restart`.
- **OpenCode v2: the background decision's parent lookup is bounded.** An unrecorded parent is looked up at most once
  and for at most 1 s; on timeout the dispatch stays in the foreground.
- **OpenCode v2: plugin copies loaded per host location share one timing recorder.** When one host process loads the
  plugin once per location, `turns.jsonl` no longer gets repeated rows and its turn numbers no longer restart, and the
  `/router stats` orchestrator cache-read share is no longer over-counted. The recorder is shared per directory across
  the copies of one build; a recorder registered by a build with another registry version is left alone. OpenCode v1 is
  unchanged.
- **Plan executor: a child adopted after a restart no longer writes into a released slot.** When its task is blocked by
  a reverted dependency or the plan is aborted, the child is interrupted and awaited before its slot is saved and
  released. If it cannot be stopped, the slot stays held with one blocking inbox item.

### Security

- **OpenCode v2: executor check discovery uses absolute, guarded executables.** Git searches use hardened arguments
  and environment; pytest resolves its interpreter outside guarded checkouts, or takes the slot's provisioned
  virtual-environment interpreter as `router_run` does. Both use a credential-stripped run
  environment with explicit full-environment replacement and Windows current-directory search protection, so process
  inheritance cannot restore provider credentials. Other process callers retain their default environment merging.
- **OpenCode v2 (v1 unchanged): an unbound plan child is refused every tool call.** A child session whose first message
  is a plan launcher prompt (`PLAN CONTEXT` followed by the launch header at its grammar position) but that has no
  matching plan binding is refused every tool call (fail closed). The prompt is recognized at the start of the message
  or right after the one preamble line the host puts before a subagent's first message ("You are a subagent spawned by
  another session."); any other leading text makes it an ordinary prompt. Parallel tool calls of such a session all
  wait for the same check, and an ordinary prompt is never refused, even when the session's kind cannot be looked up.

## [2.8.0] - 2026-10-13

### Added

- **Approve repositories outside routing.repoParents with /router approve (OpenCode v2, roles mode; inert on v1)
  (#107).** A role dispatch with `root=<path>` outside `routing.repoParents` is refused with a note composed from git
  that names the repository and ends `Only the user can approve it: ask the user to run /router approve <path>, then
  dispatch again.` The human types `/router approve <path>` in a top-level session: the router reads the repository's
  identity from git (path, git common directory, root commits; origin and branch are shown), stores it and reloads the
  role agents (`Role agents reloaded; dispatch again with root=<path>.`; if the reload fails, `Restart OpenCode to use
  it.`); dispatch again with `root=<path>`. Only the main worktree of a repository can be approved, never a protected
  location (a filesystem root, the user profile, the OpenCode config, data, state or cache directories, the directory
  of the `OPENCODE_CONFIG` file, `~/.opencode`, the plugin install directory, the approvals store directory), nor a
  repository that is or contains a `routing.repoParents` entry; `routing.repoExclude` wins, and the identity is checked
  again at every use. After a revocation or expiry, an exact resume, `router_run` and `router_git_*` of a child bound
  through the approval are refused. The approvals are stored in `opencode-model-router.repo-approvals.json` next to the router state file.
  `/router repos` lists the approvals, their last use and expiry; `/router revoke <path>` removes one and drops the
  repository from every working set. An approval expires `routing.repoApprovalDays` (new key, global only, 1–90, default
  14) days after its last use, and 90 days after approval at the latest. Worktrees of an approved repository outside its
  main tree still need `routing.workRoots` or a restart. See
  [Repositories outside routing.repoParents](docs/ROLES.md#repositories-outside-routingrepoparents).
- **Dependencies outside `node_modules` (OpenCode v2, roles mode; inert on v1) (#107).** A role dispatch's perimeter
  also holds the repositories the work root declares a dependency on outside `node_modules` (owner decision D24, Tier
  A): `file:`, `link:` and `portal:` specs in `package.json` (root and workspace manifests, `overrides`, `resolutions`,
  `pnpm.overrides`); tsconfig/jsconfig `extends`, `references`, `paths`, `baseUrl`, `rootDirs`, `typeRoots`, `include`
  and `files`; Python editable installs in a venv inside the work root (`.pth`, `.egg-link`, setuptools editable
  finders); Go `replace` and `go.work use`. They are read as text, never evaluated, and bounded; no config key. An
  admitted target is observed for I4, named in the verified-scope line and observed again at `router_verify` (S11), but
  never pinned, so the reference does not cover it. A target that is not admitted is named `<name> (not admitted)`,
  never refused. A working-set worktree that declares an edge into the work root is a consumer:
  `links this work root (<via>)`, never the raw spec. A bound that cuts the reading at dispatch is logged:
  `[verify] dispatch perimeter: declared dependency edges were cut by a bound`. See
  [Dependencies outside node_modules](docs/VERIFICATION.md#dependencies-outside-node_modules).
- **Roles mode (OpenCode v2; cross-repo, #107, owner decision Q10): `repo=` also matches a worktree directory name.** A
  route line's `repo=<name>` also matches a linked worktree whose directory name is `<name>` below `routing.repoParents`,
  and binds that worktree (with `branch=`, the worktree of its repository on that branch). A repository and a worktree
  directory sharing the name, or two such worktree directories of different repositories, are refused as ambiguous, each
  candidate listed as `<worktree path> (repository <name>, branch <branch>)`.
- **Role dispatch header (OpenCode v2 roles mode; inert on v1) (#107).** A routed role dispatch with a work root and
  read access now starts with a short header naming the role, the work root and, when known, the repository, branch and
  head, so a role delegate is told where it works; the nonce line or carried acceptance block stays last. A header the
  orchestrator copied from another dispatch is always stripped, and replaced only when the router adds its own. The
  header is emitted only when it is relevant (owner decision Q8, invariant I9): `routing.repoParents` is set, the route
  line declares `repo=`, `branch=` or `root=`, or the work root differs from the session directory; otherwise the
  dispatch prompt is unchanged. No
  header for a delegate's dispatch or a non-exact resume; with `dispatchHeader: false` there is no header either, except that a work root other
  than the session directory still gets a minimal header (the identity and `Working directory:` paragraphs). The role
  work-root rule now points to the `Working directory:` line. A read-only role is told "You read only in your working
  directory." in the header wording, although its read set can also include the working set.
- **Checks in other repositories (OpenCode v2, roles mode) (#107).** A check of the `[acceptance]` block can run in
  another repository of the read set: `check: testsPass cwd="<repo>" scope=full`. A relative `cwd=` stays inside the
  work root; an absolute one must be in the read set; one outside it, or a `scope=` that is neither `affected` nor
  `full`, is unverifiable and nothing runs. Changes are always captured in the work root; a change that no check root
  covers is unverifiable (`is not covered by any check root`). A `testsPass` or `lintClean` check in another repository
  must use `scope=full`; its failure there is unverifiable, never a fail, and it gets no reference. A working-set
  worktree whose `node_modules` links into the work root is a consumer: a pass with a change and no tests, build, lint
  or run check placed in it is UNVERIFIED, with the suggested check line. Consumers are discovered by package name
  (a `node_modules` link into the work root) in the working set only; when discovery stops on its budget before
  finishing a worktree, a pass with a change is UNVERIFIED (`consumer discovery stopped before finishing …`), so a
  consumer may remain undiscovered. The link scan is bounded, and consumer discovery runs under the gate deadline. A
  check placed in a consumer clears that incomplete-discovery caveat. When the change of the work root could not be
  observed and no check covers it, the result is refused. A link target pinned at dispatch and
  unchanged since keeps the reference exact (link pins). A tier dispatch on v2 refuses a per-check `cwd=`
  (`a per-check cwd= is honoured only in roles mode`); `scope=` alone is ignored; v1 ignores both keys. A dispatch with
  per-check keys may be deferred, see "Deferred verification across repositories" below. The configured roles protocol
  (`routing.repoParents`) teaches the syntax.
- **Deferred verification across repositories (OpenCode v2, roles mode) (#107).** A role dispatch with a perimeter or
  with per-check `cwd=`/`scope=` keys may now be deferred (`VERIFY:deferred`, the default). At return the router freezes
  the perimeter (the statuses for I4 and I8, the working-set roots, the observed link targets, the placements and the
  link pins). The dispatch is verified at once, not deferred, when I4 already refuses at return, when a linked
  repository could not be observed within the deferral bound, and when a placement or a v2 tier per-check `cwd=` is
  refused (the refusal reaches the verification, never the deferred finish). At
  `router_verify` the I4 window is the dispatch (never decided again), consumers are discovered over the frozen
  working-set roots, and link targets are observed again: one that changed since the producer returned, or cannot be
  observed again, turns a pass UNVERIFIED with a caveat (a fail keeps it). Correction since P2e QA round 1: a pass held
  back only by links that cannot be observed again is retryable instead: the handle is reported as not judged and stays
  open, so call `router_verify` again (see `docs/VERIFICATION.md`, "Deferred verification across repositories"). A
  placement whose path or git top changed since return runs nothing; one that cannot be checked now (an error other
  than a missing directory) runs nothing and also stays open. Link pins kept for the deferred entry keep the reference
  exact. With `routing.repoParents`
  set, role dispatches are now deferred by default where they used to be synchronous; a "continue and finish" resume of
  a deferred attempt cannot back a `deterministic` detection (see `docs/ROLES.md`).
- **Cross-repo work in roles mode (OpenCode v2; inert on v1) (#107).** New global-only keys `routing.repoParents`,
  `routing.repoDepth` (1–4, default 2) and `routing.repoExclude` name the directories whose repositories role
  dispatches may work in; registration adds `<parent>/*` `external_directory` allow patterns, so new clones need no
  restart. The route line accepts `repo=<name>` and `branch=<ref>` (case kept), and the work root is bound through
  admission (a git top level below a parent, or a worktree of a known repository). A role may read, glob and grep the
  work root, the session's working set and the admissible repositories below the parents (reads outside the work root
  are annotated `[router: read from <name> (<branch>) …]`) but edits only in its work root; edit refusals name the
  other worktree or repository and the `repo=` dispatch needed. The verification perimeter snapshots the repository,
  the working set and `node_modules`-linked repositories; an unattributable write there makes the result
  unverifiable. The protocol and the tier dispatch header gain a cross-repo sentence. Limit: a worktree outside the
  parents still needs a `routing.workRoots` glob or a restart.
- **Cross-repo hardening after two QA rounds.** Only fully qualified paths and explicit search roots reach the read set;
  a relative path stays judged against the work root. A final admission gate checks `repoExclude` on the shown and the
  canonical path and refuses a candidate that is a parent, an ancestor of one, or a link out of it, with no fallback to
  the worktree rule. An invalid, duplicated or conflicting `repo=`/`branch=` is no longer ignored: it is an invalid
  declaration, and the dispatch is refused with the note
  (`<key>=<value> is not a valid repository name / branch name: no work root. Fix the route line.`, see the owner
  decision Q9 entry under Changed). The verification perimeter is planned for every routed role dispatch with a work root whenever
  `routing.repoParents` is set, even without `repo=`; a pass shows `verified scope: …` and link targets are named
  `(not admitted)` or `(not observed)`.
- **`router_git_*` in other repositories (OpenCode v2, roles mode; inert on v1) (#107).** A role agent with an exact
  binding and `read`, `glob` or `grep` in its grant may pass `root` to a `router_git_*` tool to read the history of
  another repository of its read set, by absolute top-level path or by name below `routing.repoParents` (`repo=`
  semantics, no branch). The output starts with the read-provenance line; git stays read-only. The argument exists only
  when `routing.repoParents` is non-empty at start (restart after adding parents); tier agents and the orchestrator are
  refused, and every refusal runs nothing (see `docs/ROLES.md`).
- **A consumer `testsPass` with `scope=affected` runs `vitest related` across a link (OpenCode v2, roles mode; inert on
  v1) (#107).** An explicit `scope=affected` on a `testsPass` in another repository runs the consumer's tests related
  to the change in the work root (vitest 5 only; jest, pytest and other vitest majors are unverifiable). A run that
  selects no test, or misses a consumer test file that imports a package of the work root, is unverifiable; so is a
  failure. A `testsPass` without `scope=` and a `lintClean` there still must use `scope=full` (see `docs/VERIFICATION.md`).

### Changed

- **Worktrees of an excluded repository are refused (OpenCode v2, roles mode) (#107).** The linked worktrees of a
  repository excluded by `routing.repoExclude` are now excluded with it: a `repo=`, `branch=` or `root=` route line that
  names one is refused, and they are kept out of the read set.

- **A full-scope `testsPass` is no longer run synchronously when the producer changed nothing (OpenCode v2) (#107).**
  Before, a dispatch with no changed files and config `testScope: "full"` ran the full suite synchronously before the
  return. On OpenCode v2 such a dispatch (and one whose `testsPass` check has `scope=full`) now defers instead of
  blocking the return; for a `delegate` this also means no synchronous ladder. Config `testScope` does not affect
  `lintClean` (only a per-check `scope=full` runs lint unscoped), so a `lintClean`-only dispatch with no change still
  passes without running anything. v1 is unchanged (owner decision OD-P2e-2).
- **Roles mode (OpenCode v2; cross-repo, #107, owner decision Q9): a refused declared target refuses the dispatch.** When
  a role dispatch's route line declares `repo=`, `branch=` or `root=` (or an invalid `repo=`, `branch=` or `root=`: a
  rejected, bare, duplicate or conflicting value, noted `root=<value> is not a valid absolute work root: no work root.
  Fix the route line.`) and the router cannot bind a work root for it, the `task` call now fails with
  `[router] role dispatch @<agent> refused: <note>` instead of running with no work root in the session directory. An
  exact resume whose route line names a different target than the child's bound root is refused too (`this child is
  bound to <work root>; a resume cannot change its work root: dispatch a new child`). A dispatch that declares nothing,
  a delegate's dispatch and a resume that declares nothing or the bound target are unchanged.

### Fixed

- **A dependency the producer adds during a deferred dispatch is frozen at return (OpenCode v2, roles mode) (#107).**
  `router_verify` reported a dependency of the work root added during the dispatch as changed (`the linked repository
  <name> at <root> changed since the producer returned; …`) every time. The work root's package links and declared
  edges are now read again when the producer returns (owner decision D26): a new admitted dependency is observed then,
  and `router_verify` compares it with that state; one that cannot be observed within the deferral bound, or more new
  dependencies than the perimeter has room for, verify the dispatch at once (no handle); a new one that is not admitted
  is named `<name> (not admitted)` in the verified-scope line. A dependency the producer removed during the dispatch is
  no longer observed again at `router_verify`, unless the work root declares it again (then it is "changed").
- **A change set that mixes paths inside and outside the observed repository is no longer verified as a pass on the
  inside paths alone.** The runner dropped the outside paths with a note and ran the scoped checks on the rest, and a
  grader, which checks against and runs in the working directory, could not inspect them. The gate now reports
  `unverifiable` ("the producer also changed files outside `<root>`: …", at most five paths named) on both the
  deterministic and the grader path, where `<root>` is the git top-level the change set was observed in (for a deferred
  `router_verify`, the one recorded at registration), so edits in sibling packages of one monorepo are not flagged. Any absolute changed path outside the repository, for example a
  scratch file in the temp directory written by a write tool, mixed with repository edits, now makes the result
  unverifiable; there is no temp-directory exemption (fail closed). A relative path that climbs out of the root
  (`../x.ts`, resolved against the base) counts as outside. A change set that is entirely outside keeps its existing
  message, and that all-outside safety net now also applies on the grader path (it used to run on the deterministic
  path only).
- **`verify`: the pre-existing-failure reference is now approximate (cause `external-link`) when a package in a linked
  `node_modules` is a link to a directory outside the repository**, for example an npm `file:` dependency or
  `npm link`, a yarn/pnpm `link:`/`portal:` package, or a workspace link. Previously the rerun loaded that directory's
  live code, so a failure caused by a change there was also reproduced at the reference and excused as pre-existing.
  An approximate reference never excuses a failure, so such a run is now unverifiable.
- **`verify`: a package link to the repository root or to an ancestor of it is now an approximate reference too (cause
  `root-link`).** The label is root-relative even when the linked `node_modules` itself lives outside the repository.
  Only a real path whose parent directory is `node_modules` (or `node_modules/@scope`) counts as a package store and is
  exempt from `external-link`; dot-entries such as `node_modules/.cache` are ignored. Residual limits: nested links
  (`node_modules/<pkg>/node_modules/<dep>`, `.pnpm/*/node_modules/<dep>` for a transitive `link:`) and yarn PnP
  `portal:`/`link:` are not detected. Cost: in a worktree whose `node_modules` is a junction to another checkout, every
  package link into that checkout is an `external-link`, so failing tests there are unverifiable.
- **A branch switch of the verified working tree now makes the result unverifiable instead of passing on the other
  branch.** Previously the diff between the two heads became the change set, so the checks verified another branch.
  The dispatch reads a cheap head state (top-level, HEAD, branch name and the reflog entry count; one
  `git rev-parse` and one `git rev-list --walk-reflogs --count HEAD`), kept even when the full snapshot is contaminated
  or unavailable, and the gate reads it again. The gate reports `unverifiable` ("the working tree `<root>` switched
  from `<A>` to `<B>` during the dispatch; the checks would verify another branch") for another branch name, and
  "moved or was rewritten … (reflog: "<detail>")" for a same-branch history rewrite: a reflog that shrank, a HEAD
  that moved without a reflog entry, a reflog window that does not start at the dispatch head and end at the current
  head, or a reflog entry that moved HEAD for any reason other than a commit (including amend, initial and merge),
  `merge`, `cherry-pick`, `revert`, `am` or `pull` without rebase (so checkout, reset, rebase, `pull --rebase` and an
  unnamed `update-ref` count). Entries that left HEAD where it was (`git stash`, an unstaging `git reset`, a checkout
  of the current branch, `merge --abort`, `cherry-pick --abort`) are ignored, and commits alone, also on a detached
  HEAD, are not a move. A reflog count of 0 (reflogs disabled) leaves the decision to the branch-name rule. A
  relocated top-level is reported too. The same checks with "since
  the producer returned" cover a checkout between the producer's return and `router_verify`. `router_verify` now reads
  the head state itself and no longer depends on the full snapshot for this check. Detached to detached at another
  commit counts as a switch (reported as "moved"), and so does a new branch created at the same commit (fail closed).
  Nothing is compared when there was no repository, or HEAD was unborn, at dispatch start (a producer that runs
  `git init` or makes the first commit). If the dispatch head read failed, the dispatch snapshot's head and branch
  stand in; only when both are unknown does the gate refuse ("cannot confirm the branch of `<root>`"). The dispatch
  head read gets the whole `baselineTimeoutMs` per git process. `router_verify` gives the retryable form of that
  message, and reports the handle as not judged, only when the head state cannot be read at all. On a move the commit diff is not run, so no path from the
  other branch enters the change set. A switch the deferred finish already detected is carried to the required gate.
- **A pass on an empty change set is no longer reported as verified when the producer ran a tool whose writes the
  router cannot observe** (`bash`, `router_run`, Code Mode `execute`, MCP and unknown tools). The result is
  `unverifiable` with the caveat `no change was observed in <root> but the producer ran <tools>; a write those tools
  made cannot be seen, so this is not a verified pass`, on the deterministic and the grader path, and at
  `router_verify`. Read-only router tools (`router_git_*`, `router_request_authority`) and the context7 and Brave
  documentation and search tools count as non-writing, matched by exact name; they also no longer discard an
  in-flight change capture. The delegating tools `task`, `delegate` and `subagent` always count as writers (a nested
  child's writes are not in the producer's lineage) but still do not contaminate captures. A writer is counted in the
  before-hook once the guard allows the call, so a call that errors still counts. Tool names are matched
  case-insensitively and sanitised in the caveat. Known limit: a user MCP server named `router`, `context7` or `brave`
  that exposes those exact tool names would be treated as non-writing.
- **Roles mode: a carried role attempt now inherits the lineage's branch check and its unobservable-writer tally.** A
  carried attempt is a resume that re-checks an earlier attempt's acceptance block. A branch switch since the attempt
  that introduced the block (`... since the attempt that introduced this acceptance; ...`), or a switch any earlier
  attempt already found (stored in the lineage; an inherited reason is prefixed "in an earlier attempt of this
  acceptance: "), now makes it unverifiable. A carried attempt whose tree cannot be read, while the introducing attempt
  recorded a branch, is unverifiable too. A "cannot confirm" reason is not recorded as the lineage's switch, and a
  switch the deferred finish saw is folded into the attempt before the lineage records it. Carried attempts compare
  names and heads only. Previously only the current dispatch's own window was checked.
- **OpenCode v2: a tier `subagent` call now passes the child session ID (from `result.output.sessionID`) to
  verification**, so the child's edits and unobservable writers join the producer's lineage. Visible effects on
  OpenCode v2 tier calls: a child's shell writes now count as unobservable writers; a child's edits reach the change
  set; `VERIFY:deferred` tier calls now really defer and return a `vrf_` handle; and the trivial-dispatch skip,
  outcome ingestion and false-refusal detection now run for tier children.
- **These verification fixes also change verdicts on OpenCode v1.** v1 shares the verification engine, and the v1
  freeze allows integrity fixes; the changes only make verdicts stricter (a pass can become `unverifiable`, never the
  reverse).

## [2.7.0] - 2026-10-10

### Added

- README: 90-second demo video below the title.

### Removed

- **Breaking (requirement): Node.js 20 is no longer supported.** Node.js 20 reached end-of-life in April 2026; the
  minimum is now Node.js 22 (`engines.node` is `>=22`, and the CI matrix runs Node 22 and 24).

### Fixed

- A file edited by another writer during verification (for example LF lines appended to a CRLF file) could be
  misreported as a checkout line-ending conversion, which made the reference approximate and turned a provable
  rejection into an unverifiable result. The drift diff is now re-taken, limited to those paths, before they are
  flagged. A re-diffed path gets the dependency and workspace-link drift checks and is then judged like any file
  edited after dispatch: it is flagged only when the reference's checkout converted it (still the case under
  `* text=auto` with native CRLF), and a failed re-diff keeps the flag (#88).

## [2.6.1] - 2026-10-09

### Fixed

- **OpenCode v1 no longer drops `agent.<tier>.permission` and `.tools` for `@medium` and `@heavy`.** The v1 `config`
  hook replaced the user's `opencode.json` entry wholesale for every non-read-only tier except `fast`; it now keeps
  the user's `permission` and `tools` for every non-read-only tier (#97). Output without user entries is unchanged,
  and v2 was already correct.

## [2.6.0] - 2026-10-09

### Changed

- **Bundled `anthropic` preset values.** `@fast` is now `anthropic/claude-haiku-5-5` with variant/effort `medium`
  (was `low`); `@medium` is now `anthropic/claude-sonnet-5-5` with variant/effort `high` (was `medium`). `@heavy` is
  unchanged.
- **Bundled `hybrid` preset values.** `@fast` is now `anthropic/claude-haiku-5-5` with variant and effort `medium`
  (was OpenAI `gpt-6-luna-fast`); `@medium` is now `openai/gpt-6.1-sol-fast` with variant `xhigh` and no `effort`
  (was `gpt-6-astra-fast`). `@heavy` is unchanged.
- **A preset chosen with `/preset` that no layer defines is now reported.** The config load adds one notice,
  `the preset '<name>' chosen with /preset is not defined (defined: …); using '<active>'`, and keeps routing on the
  configured `activePreset` (OpenCode v1 and v2 alike, since both load the same config). An overrides file whose own
  `activePreset` names an undefined preset still drops that whole layer, as before.

### Removed

- **Bundled presets `hybrid-2` and `fable-effort`.** The bundled presets are now `anthropic`, `openai`,
  `github-copilot`, `google`, `hybrid` and `zai`.

  **Migration.** If you use `hybrid-2` or `fable-effort`, or want the previous `hybrid` values back, copy that block
  into `presets` in `opencode-model-router.overrides.jsonc` and keep `activePreset` pointing at it. The 2.5.0
  `fable-effort` block:

  ```jsonc
  {
    "presets": {
      "fable-effort": {
        "fast": {
          "readOnly": true,
          "model": "anthropic/claude-fable-5-1",
          "effort": "low",
          "costRatio": 1,
          "description": "Fable 5 at low effort for exploration, search, and simple reads (token-spend ratios are estimates; same model across tiers preserves prompt cache)",
          "steps": 30,
          "whenToUse": [
            "Codebase exploration and search",
            "Simple file reads and listing",
            "Grep/glob operations",
            "Quick lookups and research"
          ]
        },
        "medium": {
          "model": "anthropic/claude-fable-5-1",
          "effort": "high",
          "costRatio": 3,
          "description": "Fable 5 at high effort for implementation and standard coding (costRatio is an estimated token-spend multiplier, not a price difference)",
          "steps": 50,
          "whenToUse": [
            "Feature implementation",
            "Refactoring",
            "Writing tests",
            "Bug fixes"
          ]
        },
        "heavy": {
          "model": "anthropic/claude-fable-5-1",
          "effort": "xhigh",
          "costRatio": 6,
          "description": "Fable 5 at xhigh effort for architecture, complex debugging, and security (costRatio is an estimated token-spend multiplier, not a price difference)",
          "steps": 120,
          "whenToUse": [
            "Architecture decisions",
            "Complex debugging (after 2+ failures)",
            "Security review",
            "Performance optimization"
          ]
        }
      }
    },
    "activePreset": "fable-effort"
  }
  ```

  The 2.5.0 `hybrid-2` block and the previous `hybrid` block are in `git show v2.5.0:tiers.json` (or in the 2.5.0
  package's `tiers.json`); copy a block under its own name. For the previous `hybrid`, use a new name (for example `hybrid-2-5-0`) and set`n  `activePreset` to it: preset overrides merge key by key, so a block copied under `hybrid` would keep keys the new`n  bundled tiers set and the old ones do not (the new `@fast` has `effort: "medium"`).

  **Define the preset in the same file as `activePreset`.** An overrides file whose `activePreset` names a preset no
  layer defines is dropped as a whole layer, so its other settings are lost too. A preset you last chose with
  `/preset` and that is no longer defined only produces the notice above and routes on the configured `activePreset`.

## [2.5.0] - 2026-10-09

### Added

- **OpenCode v2 TUI status (#90).** The package ships a TUI entry, `tui.ts` (plugin id `opencode-model-router.status`),
  that OpenCode v2 (2.0.24 or later) auto-loads for every package listed in `opencode.json` `plugins` when the server
  entry loads. The main session's prompt footer shows `effort <value>` when no variant is selected; a delegated
  session's view shows `<agent> · <model> · <effort>` above the composer. Opt-in (off by default, so the main session
  shows only the footer's effort): with `"options": { "runningRow": true }` the main session lists running delegates
  above the composer, one `<agent> · <model> · <effort>` row each, at most `maxRows`, then `+<k> more`. Options
  `enabled`, `footer`, `childView`, `runningRow` and `maxRows` go in OpenCode v2's TUI config file `cli.json`; turn it
  off with `enabled: false` or `"-opencode-model-router.status"`. The v2 server plugin answers the plugin rpc
  `opencode-model-router.effort` (`effortOf`) with the effort each session's latest turn carried; while it has no
  answer, the footer shows `effort default` and the delegate rows show the message's variant. Inert on OpenCode v1,
  which never loads `tui.ts`. See [TUI status](docs/TUI_STATUS.md).

### Changed

- OpenCode v1 support is in feature freeze: v1 keeps working and gets fixes for regressions and security issues only;
  every new feature targets OpenCode v2 and stays inert on v1 (at most one notice, no behaviour). See
  [AGENTS.md](AGENTS.md#host-support-policy).

## [2.4.0] - 2026-10-09

Role × tier × assurance delegation (#84), opt-in on OpenCode v2: role agents, tier floors from authority × detection,
validated work roots, `router_run` and work-root-scoped `router_git_*`, and outcome signals from external verification
only. OpenCode v1 is unchanged apart from the changes listed below; the roles keys are validated and inert there. See
[Roles mode](docs/ROLES.md) and [ADR 0006](docs/adr/0006-role-tier-assurance-delegation.md).

**Upgrade notes.** Read these entries under [Changed](#changed) before upgrading:

- **Breaking (behaviour): `fast` is now host-enforced read-only on v1 and v2 (#77).**
- The #84 behaviour change: guard and verification fixes for every host and mode, OpenCode v1 included.
- Its **Downgrades** item: downgrading past this version is unsupported.

### Added

- **Roles mode: role × tier × assurance delegation (#84), OpenCode v2, opt-in.** With `routing.delegation: "roles"`
  the orchestrator dispatches seven role agents — `explorer`, `researcher`, `runner`, `implementer`, `reviewer`,
  `architect`, `general` — and the router picks the tier and the per-call model of every dispatch. Decided at plugin
  start: restart OpenCode after switching. See [Roles mode](docs/ROLES.md) and
  [ADR 0006](docs/adr/0006-role-tier-assurance-delegation.md).
  - Role contracts in code (`SHIPPED_ROLE_SPECS`): maximum authority, tier range, a descriptive default assurance,
    guard profile, call budget per tier; `roleAgents.<name>` (global only) can only narrow them. A role whose tier
    range the active preset's `costRatio` orders against the tier names is disabled with a notice.
  - Least privilege with capability separation: no grant mixes local, exec or write actions with egress; Code Mode
    `execute`, shell and delegation are denied to every role; `researcher` is web and docs only.
  - Tier floor from authority × effective detection (`authorityFloor`): edits reach `fast` only behind the router's
    own deterministic checks on a low-risk single-file change; edit + run never below `medium`. After a verification
    FAIL of a role child the router raises its tier on the next resume itself; the orchestrator never sets `tier=`
    or `model`.
  - Dynamic authority for `implementer` and `general`, with nonce-exact binding and a resume-based ladder
    (`router_request_authority` → `ESCALATE: authority` → resume the same session; widening only for exact bindings).
  - Work roots: `root=` on the route line (a git worktree of the repository) and `routing.workRoots` globs; the router
    narrows each session to its own root. A role dispatch's acceptance checks run in its work root; a `cwd:` outside
    it is refused. Role `edit` needs a validated work root (on the authority ladder too) and never falls back to the
    session or plugin directory; it never writes `.git` or anything below it, through any host edit tool.
    `router_git_*` are limited to the work root (a pathspec for a work root below the repository's top level) and are
    refused for a repository other than the dispatch's or a `.git` pointer to a network or device path. The
    `git worktree list` runs that validate work roots inherit the user's `safe.directory` values.
  - `router_run`: `package.json` scripts listed by exact name and `routing.run.commands` with fixed argv, argument
    patterns, pinned npm script shell and config files, refused `.npmrc` keys and a credential-stripped environment;
    single-dash arguments carrying `/`, `\` or `..` are refused. A network or device `cwd` is refused before any
    filesystem call. Credential-like variables (`PGPASSWORD`, `MYSQL_PWD` included; `PWD` and `OLDPWD` kept) are
    always stripped: `routing.run` has no passthrough option.
  - Role budgets (`budget=` up to 2×; a resume without `budget=` keeps the previous one), `NEED MORE: budget` with a
    `[router budget]` resume note, never a tier penalty. Role agents' host `steps` = 2 × max(the top role budget, 25)
    + `REFUSAL_CAP` (10) + 5. A dispatch that a floor lifts above its role's ceiling, on a tier the role has no budget
    for, gets max(the role's budget for its ceiling tier, 25). The cumulative ceiling is 3 × the largest round budget
    the child had. A role dispatch has a read-only call cap only when it carries `CAP:N` or `CAP:none`. A
    `subagentTiers` entry for a role name gives that role's children the mapped tier's default read-only cap (and, for
    `fast`, the trivial-dispatch bypass): remove such entries in roles mode.
  - Refused calls of a role child — role-authority refusals and structured host permission denials — count toward
    `denied_cap` in `advisory` mode too (`advisory` still never stops). In `advisory` mode a child out of budget that
    returns `NEED MORE: budget` records a `budget` signal and the parent's result gets the `[router budget]` note.
  - Resumes of a role child keep the dispatch's class and needs (risk and scope: the max of both), its `[acceptance]`
    block, `VERIFY:` lines and `d=` claim; a new block replaces them. Carried checks run at the resume's return (never
    deferred) on the child's cumulative changes, and are unverifiable when the attempt that introduced them was never
    gated. An authority request widens the grant only when the resuming session is the dispatch's parent, never on a
    delegate's resume.
  - A role dispatch's detection is `none` when no verification will run (enforcement `off`, `/bypass`,
    `verify.require: "never"`, a `cwd` outside the root the gate verifies in).
  - Dynamic roles: a route-line `needs=` replaces the needs the text implies (the listed needs plus the route class's
    implied needs, always inside the role max), and `class=` without `needs=` keeps the text's needs plus that class's
    implied needs, dropping those of the class it replaced; a role dispatch is classified in its work root. Decision rows carry
    `trace.needTerms` (vocabulary labels, `term-<n>`, `url`, `path`, never free task text).
  - In a role dispatch's result, child lines starting with `[router` are defanged to `(router`, so only the router's
    notes start with `[router`.
  - Outcome signals from external verification only (deterministic/run 1, independent grader 0.5, incomplete 0.5,
    re-dispatch 0.5, `DONE` alone 0; the `run` signal matches npm-script-form checks only and counts only the current
    attempt's runs). Only verdicts (deterministic, and independent graders at 0.5) move the outcome store the kernel
    reads; `run`, `incomplete` and `redispatch` rows are routing statistics only. An LLM grader's verdict of
    a role dispatch moves the outcome store by 0.5 with a `grader` signal row only when the grader is independent
    (tier ≥ the producer's, another model); any other grader records nothing (no store change, no verdict row), so
    `routing:stats` shows fewer verdict rows for role dispatches. Role × tier statistics and the advisor findings
    `role-separation`,
    `roles-on-legacy-host`, `role-budget-low`, `role-range-clamped`, `role-binding-unknown`,
    `native-explore-aliased`, `roles-none-enabled`, `role-usage-share`.
  - Exploration of cheaper rungs (`routing.exploration.rate`, off by default, at most 0.2, `enforce` and deterministic
    detection only).
  - New keys: `routing.delegation`, `roleAgents`, `routing.exploration`, `routing.run`, `routing.workRoots`. On
    OpenCode v1 they are validated and inert, with one notice.
- **`agents` block: subagents defined by the router (#81).** `tiers.json` and the global override can define
  subagents that run on a tier of the active preset (following `/preset`), with `readOnly`/`allowTools` or an
  explicit `permission`, on v1 and v2 with fail-closed permissions. Project overrides cannot define `agents`
  (A18). `/router` lists them under "Plugin agents". On OpenCode v2 a `permission` key naming `write`, `patch`,
  `multiedit` or `apply_patch` only narrows that tool and `edit` decides; a key that allows or asks for what the
  agent's `edit` rules deny gets a config notice.
- Six shell-free `router_git_*` inspection tools: status, log, diff, show, blame,
  ls_files. Fixed hardened argv, strict paths/refs, bounded output, timeout/tree
  cancellation, and remote-URL userinfo redaction; no write commands or arbitrary
  options. Read-only tiers can also use configured Context7 docs lookups.
  See [Read-only tiers](docs/READ_ONLY_TIERS.md) for policy, overrides and limits
  (not an OS sandbox).

### Fixed

- **Plugin agents round-1 fixes (#81).** `allowTools` can no longer grant edit, delegation, Code Mode `execute` or shell, rejects leading wildcards and never reaches the legacy `tools` booleans; grep output is redacted for every plugin agent on v1 and v2; v1 `subagentTiers` still maps host built-ins such as `explore`; stale plugin agents are removed on reload; one preset resolver; v2 skips colliding non-subagent host agents. See `docs/qa/plugin-agents.md`.
- `subagentTiers` no longer creates phantom primary, allow-all agents for names that no agent defines; such
  names are skipped with a notice. On v2 the router re-checks at the first prompt, so `opencode.json` agents
  registered after startup still get the tier model.

### Changed

- **Behaviour change (#84): guard and verification fixes for every host and mode** (v1, v2 tiers mode and roles mode;
  each ships with a before/after golden):
  - **Reader guard profile.** The read-only `fast` tier, dispatches routed `class=review|recon|search` (OpenCode v2
    with a routing engine other than `static`; never on v1), dispatches with `CAP:none` + `reason:` and reader roles are no longer denied or warned for "consecutive non-producing" reads;
    readers are told to emit their final answer instead of to take a producing action.
  - **Uncharged denials.** A refused call is no longer charged to the call budget nor recorded as executed by the
    repeat check; a round is stopped for refusals only when it has min(budget, 10) of them and its executed plus refused
    calls reach the budget.
  - **Whole criteria.** Verification never cuts a criterion: the inferred criterion is the first task line whole (or
    its leading whole sentences within 4000 code points), and grader criteria are kept whole within 4000 code points.
    **Explicit `[acceptance]` lists over 4000 code points are no longer graded in full:** the overflow is named
    ("n criteria omitted") and not graded, and a pass on the rest is unverifiable.
  - **Header strip.** The router's dispatch header (through its first `---` separator) and router directives
    (`CAP:`, `VERIFY:`, `VERIFY_WAIT:`, `reason:`, `[route …]`, `[router]`) are no longer gradable criteria.
  - **Progress notes are incomplete.** A contract follower's progress note, and a `NEED MORE: budget` return backed
    by the guard's state, is an `incomplete` verdict (`[router ⚠ INCOMPLETE]`): never accepted, no next tier, no
    evidence, resume the same session. The budget claim is read from the return prefix; a progress summary written
    before a line-start `NEED MORE: budget` still counts.
  - **`root=` in the header.** The dispatch header's `Working directory:` names the route line's `root=` when present
    (byte-identical otherwise).
  - **Verification reasons, in tiers mode too.** Verification reasons are rendered one per line with line breaks
    joined, at most 20 items plus a count of the rest; an LLM grader's text is cut at 500 characters. A list of at
    most 20 one-line reasons renders as before.
  - **Downgrades.** Outcome signals are written as annotation rows of the decision log, which earlier versions drop
    only through their decision-id dedupe: downgrading past this version is unsupported.
- `anthropic` preset: `fast` tier now uses Claude Haiku 5.5 (low) instead of Sonnet 5.5 (low).
- **Breaking (behaviour): `fast` is now host-enforced read-only on v1 and v2 (#77).** Shell, edits,
  Code Mode, delegation and unspecified MCP tools are denied, including inherited
  ask grants outside the permitted actions, even
  for existing configs without the new optional tier `readOnly` boolean.
  Opt out by setting `presets.<preset>.fast.readOnly: false` in a router override
  file. V2 inherited session grants no longer override the agent's own denies or
  asks, but remain intact for children resumed as medium/heavy. Drifted host
  defaults fail closed. Agent-specific resource overrides on
  permitted actions remain supported; other tiers are unchanged. Legacy v1
  hosts that honour only tool booleans cannot enforce sensitive-read approval.
  `rename` moves from the fast taxonomy to medium. Fast prompts distinguish
  direct tools from the separate Code Mode catalog.
  One shared sensitive-file policy now drives read asks, read-only grep output
  filtering, and Git patch exclusions/refusals. Git show accepts commits only
  (no blob ids or `rev:path`); log includes filtered patches. The list includes
  `*.env`/`*.env.*` and additional credential stores; exact SSH public-key `.pub`
  names and `*.env.example` are intentionally readable. Saved project-wide
  “always allow” approvals are applied after host deny checks (QA-77-P8), but the
  v2 router hook now restores the protected agent's ask. Auto-answer modes may
  still approve that ask; denies remain denied.

## [2.3.0] - 2026-10-07

### Added

- **Cost-aware routing engine (#74), OpenCode v2, opt-in.** A `routing` block
  turns on a decision engine that picks the `(agent, model#variant, retry path)`
  of each dispatch from an expected-cost formula fed by typed task facts decided
  in code and a scoreboard of verified outcomes per `(task class × agent ×
  model#variant)`. With no `routing` block the plugin behaves exactly as 2.2.0.
  Suggested in #73 by @javizuurc (giving custom agents and the context of the work
  to a routing step that decides who does it); implemented from scratch with the
  decision kept in code, and TypeSafe supported as an optional classifier backend.
  - `routing.engine`: `static` (default), `shadow` (decide and record), `advise`
    (generated `R:` line and a stable one-line `Route hint`, advise only) and `enforce` (no hint; reroute under
    a strict margin, an evidence gate of 5 effective (decayed) outcomes on the
    candidate's own key, permission and
    floor rules, and the D9 never-down gate: high-risk work without detection
    cannot run below the pick's capability rank or at lower effort on the same
    model; detection uses the weaker route-line/acceptance claim. A dispatch
    carrying `[route … pin]` is never rerouted).
  - A task classifier (rules, an optional first-line `[route …]` directive, and
    optional `host`, `openai-compatible` and `typesafe` backends; `host` is
    experimental). Backends see a bounded, scrubbed excerpt only, never a task
    that names a credential, and are configurable only from the global override.
  - An outcome store and a decision log under the trajectory directory, with
    cost units that never mix USD and `costRatio` and a zero cost for an unpriced
    model treated as unknown.
  - Same-session variant steps: a failed verification retries on the same
    model's next variant, resuming the child session, before the ladder pays for
    a bigger model (`enforcement.escalate.variantSteps`, `tiers.<t>.candidates`,
    `routing.sessionReuse`).
  - Native agents (`explore`, `general`) as default candidates on v2
    (`routing.roles`; `roles: {}` disables them). The plugin never raises
    `subagent_depth`.
  - A cost doctor: findings in `/router` (title model, unpriced and missing
    models, impossible variants, subscription pricing) and at most one notice,
    delivered as a synthetic transcript entry, throttled per project.
    `variant-effort` reports an empty variant ladder when a tier also sets effort
    options; it fires on bundled `hybrid-2`/`anthropic` once a `routing` block
    exists (unless variant steps are explicitly off). `effort-variant-mismatch`
    reports different `variant` and `effort` values with a live engine and variant
    steps off: the wire effort and learned outcome key would differ.
    Throttle/pending state is stored as `advisor-notice.<hash>.json` with an
    `advisor-notice.<hash>.lock` file in the outcomes directory, per project.
  - `/router stats` and `npm run routing:stats` (the script needs Node 22.18 / 23.6 or
    newer and is not part of the package); `/annotate-plan` emits `[route …]`
    lines and pins `[tier:heavy]` steps when the engine is live; the bare
    `/router` view prints `router: engine=<mode> build=<version>+<sha7>`.
    It also prints `router: config notice:` lines for findings from the last
    config load. A18: `routing.outcomes.path`, like classifier backend settings,
    is accepted only from bundled config or the global override; project-local
    values are dropped with a one-time warning.
  - Documentation: `docs/ROUTING_ENGINE.md`, `docs/adr/0005-cost-aware-routing-engine.md`
    and the `routing` section of `docs/CONFIG_REFERENCE.md`.

### Changed

- With a `routing` block, `enforcement.escalate.variantSteps` defaults to `auto`
  on OpenCode v2 (without one it stays `none`, so the 2.2.0 ladder is
  unchanged); `enforcement.escalate.effortBumpMax` also caps the variant ladders
  read from the model catalog.
- OpenCode v1: the `routing` block is validated and `routing.engine` is forced
  to `static` with one log line; setting `routing.roles` explicitly adds a
  prose-only destination suffix to the `R:` line.

## [2.2.0] - 2026-10-05

### Added

- Config hot reload: the router re-reads `tiers.json`, the global and project
  overrides files and the state file when their mtime/ctime/size fingerprint changes,
  with no restart. A source that turns invalid or unreachable keeps the last valid
  config (the reason is surfaced by `getConfigReloadError()`); only ENOENT/ENOTDIR
  count as a removed file. `/router-reload` forces a reload, and on OpenCode 2 the
  agent and command registry is refreshed on reload and after `/preset`.
- `hybrid-2` preset: `@fast` → `openai/gpt-6-luna-fast` (medium), `@medium` →
  `anthropic/claude-sonnet-5-5` (xhigh), `@heavy` → `anthropic/claude-opus-5-5`
  (xhigh).

### Fixed

- Project overrides are found again on opencode v2 service mode (#70): the override
  lookup and the config cache are now keyed by the host-provided project directory
  instead of `process.cwd()` (which the v2 server moves to `$HOME`), so several
  projects in one process each keep their own config, reload state and error.

## [2.1.0] - 2026-10-05

Observations by @MetalbolicX in opencode-smart-router (#17); implementation written from scratch.

### Added

- Delegation depth guard (#66), configured by `enforcement.maxDelegationDepth`
  (default `1`; `null` disables it).
- Effort bump before escalation (#67), configured by
  `enforcement.escalate.effortBump` (default `true`) and
  `enforcement.escalate.effortBumpMax` (default `"xhigh"`, further capped per model).

### Changed

- The automatic ladder's existing same-tier retry now runs one effort level higher
  by default on eligible tiers: explicit valid `effort`, no `variant`, a recognised
  Claude or OpenAI model family, no winning explicit provider setting, and room
  below the effective ceiling. This adds no attempt and
  still respects attempt and cost ceilings. It applies only to the optional
  `delegate` tool's automatic ladder, not native `task`/`subagent` or manual retries.
  Only `fable-effort` fast/medium are eligible among bundled presets; at the default
  cost ceiling, a run starting at fast stops before medium's bump. Set
  `enforcement.escalate.effortBump: false` to restore the previous retry behaviour.
- Dispatches past `enforcement.maxDelegationDepth` (default `1`) are warned in
  `advisory` mode (the bundled default) with `[⚠ GUARD:delegation_depth]` and refused
  in `enforced` mode. Set `enforcement.mode: "enforced"` to enforce it unless the
  caller tier's `enforcement.perTier` entry overrides `mode`; `MODEL_ROUTER_ENFORCE=1`
  overrides both and forces enforcement. Set `enforcement.maxDelegationDepth: null`
  to opt out of the guard. Enforcement mode `off`, a caller-tier `perTier: "off"`
  (unless the environment gate forces enforcement), and `/bypass on` also disable
  the check. OpenCode 2's own
  `experimental.subagent_depth` cap remains independent.
- On OpenCode 2, router-modified `subagent` results now keep the host's
  `<subagent sessionID=…>` envelope part and append the router's text as a separate
  part, preserving the resume handle instead of replacing the envelope with plain
  text. This applies when host text exists and the router output starts with the
  child's text after trimming trailing whitespace. Missing host text or a
  non-suffix rewrite uses the full router output as one text part instead, retaining
  non-text attachments without losing or duplicating the child's text. Structured
  output and metadata handling are unchanged.

### Fixed

- **OpenCode v1 behaviour change:** tier `effort` (for OpenAI-family models),
  `reasoning.*` and `thinking.budgetTokens` settings that v1 silently dropped now
  reach requests through provider-native registered keys: `reasoningEffort`,
  `reasoningSummary` and `thinking: { type: "enabled", budgetTokens }`. User config
  keys and provider-specific precedence/gates are unchanged; Claude `effort` was
  already registered with its native key.
  - OpenAI-family detection is regex-based: Copilot/OpenRouter/Azure `gpt-*`,
    `gpt-oss` through Ollama/Groq, and non-reasoning GPT models with configured
    `effort` or explicit `reasoning.effort` now receive `reasoningEffort` (and
    configured summaries use `reasoningSummary`). IDs containing `o1`/`o3`/`o4`
    delimited by `/`, `-` or `_` (or the start/end of the ID), including bare IDs
    and false positives such as `mistral/magistral-o1`, are also treated as OpenAI.
    OpenAI-family tiers with a truthy `thinking.budgetTokens` now also send
    `thinking: { type: "enabled", budgetTokens }`; non-Claude budgets are not gated.
    Whether the SDK strips unsupported options for non-reasoning models is unverified.
  - Claude tiers with an applicable `thinking.budgetTokens` now send `thinking`;
    adaptive-only Claude still drops manual budgets. Unknown-family tiers (such
    as Bedrock Claude or Gemini) with explicit `thinking.budgetTokens` or
    `reasoning.*` also receive the native keys; their provider effect is unverified.
  - Latency/cost may rise, or a provider may reject newly delivered settings.
    To restore the previous behaviour, remove `effort`, `reasoning.*` or `thinking`
    from the affected tier. **Bundled presets are unaffected by this registration
    fix:** none sets `reasoning` or `thinking`, and their explicit `effort` settings
    are Claude's already-native key.

## [2.0.0] - 2026-10-04

The router now runs on OpenCode v2 through a separate server entrypoint. **OpenCode v1
remains supported**: the callable v1 entrypoint and every config key are unchanged. The
major version marks the new host support and the updated bundled preset defaults. See
[the compatibility notes](docs/OPENCODE_V2.md).

### Added

- OpenCode v2 compatibility through a separate server entrypoint, fixing the
  `Expected object at ["default"]` plugin validation error while preserving the
  callable v1 entrypoint. The adapter translates agent registration, commands,
  prompts, tool guards and verification to v2's domain APIs, and uses native
  subagents for producer/grader sessions. A subagent's `background` request is
  kept unless the router verifies that dispatch. Only router-added instructions
  are translated to v2 tool names. V2 tier options reach requests through the
  context hook, not unused agent settings. V2 ≥2.0.21 removes temporary children
  after use; 2.0.20 retains their history. Anti-narration warnings appear as
  synthetic transcript entries. Includes an opt-in provider-backed v2 e2e smoke
  adapted from @ChronosWS (Cliff Hudson). See
  [the compatibility notes](docs/OPENCODE_V2.md).
- **Behavior note:** on v2, graders send no temperature (the provider default
  applies, not `graderTemperature`) unless the exact `provider/model` is listed in
  `enforcement.verify.graderTemperatureModels` (reported by @ChronosWS).

### Changed

- Bundled presets updated: `anthropic` fast → Sonnet 5.5 low, medium → Sonnet
  5.5 medium (was Opus 5.5 low); `openai` medium → `gpt-6.1-sol-fast` xhigh;
  `hybrid` fast → Luna medium, medium → Astra high, heavy → Opus 5.5 xhigh
  (was Fable 5.1 max). The orchestrator prompt grows by 11 characters:
  3,249 / 4,021 / 6,221 for base / Claude / Claude with enforcement.
- `hybrid` heavy now also sets `effort: "xhigh"`, like the `anthropic` preset's
  heavy tier, so Opus 5.5 receives the effort and not only the variant. The
  `github-copilot` heavy description names Fable 5.1, the model it runs.
- V1 graders no longer send `graderTemperature` to models whose capabilities
  report `temperature: false`.

### Fixed

- Setting `enforcement.verify.graderTemperature` to `null` removes any grader temperature,
  including pre-existing values and v2 allowlisted models. Numeric values still respect
  v1 model capabilities and the v2 allowlist. Grader response/API failures are reported as
  SDK errors with metadata-only details before verdict parsing, rather than as parse failures.
- Native `task` acceptance checks could run in the router directory instead of the producer's worktree: `[acceptance]` now supports `cwd:` (a supplied tool cwd wins), and the deterministic gate returns unverifiable without running checks when all changed paths are absolute and outside its base.
- Windows e2e self-check waits for sampler snapshots instead of a fixed 2.5 s window (#61).
- Parallel deferred finishes now share their gate-time tree snapshot, as dispatch
  starts already did. A run only serves finishes that asked before it started.
  Unshared, 20 parallel deferred delegations on a 4-core Windows host ran 20
  snapshots and 19 hit the 2 s finish bound, leaving their changes unattributed
  (risk high). Measured with that affinity: finish p50 2.11 s → 0.96 s, 19 → 0 capped.

### Documentation

- README updated for OpenCode v2 support, presets and requirements.

## [1.15.0] - 2026-09-28

The acceptance gate no longer runs a test suite per delegation. `testsPass` now runs only
the tests affected by the producer's changes, and the dispatch-time baseline is replaced
by a git reference captured in well under a second. **By default, delegations are no
longer verified unless the orchestrator asks for it**, either with `VERIFY:required` on
the dispatch or with a `router_verify` call on the returned handle, or unless
`enforcement.verify.background` is enabled. A deferred delegation is marked unverified,
carries a risk signal and stays in a pending list until it is checked. The full suite is
CI's job. See `docs/adr/0003-affected-test-verification.md`.

### Added

- **New `enforcement.verify` keys.** These are `testScope` (`"affected"`, or `"full"`
  as the explicit opt-in), `maxWorkers` (default 2), `lowPriority` (default `true`),
  `maxConcurrentVerifications` (default `max(1, floor(cores / 8))`), `defaultVerify`
  (default `"deferred"`), `captureWaitMs` (default 5 s, never more than
  `baselineTimeoutMs`), `background` (default `false`), `pendingTtlMs` (default 1 h),
  `slotWaitMs` (default 60 s), `batchWindowMs` (default 2 s), `failureRecheck` (default
  `true`) and `recheckTimeoutMs` (default 60 s). See `docs/CONFIG_REFERENCE.md`.

- **`VERIFY:` and `VERIFY_WAIT:` dispatch directives.** `VERIFY:required` gates a
  delegation synchronously and keeps the escalation ladder. `VERIFY:deferred`, the
  default, returns at once. `VERIFY_WAIT:<n>s` sets how long the dispatch waits for the
  reference capture before the producer starts. It never blocks beyond that.

- **`router_verify` tool.** A deferred delegation returns a `vrf_…` handle together with
  an "unverified" disclaimer and a deterministic risk signal. `router_verify` runs the
  verification for that handle on demand, within a deadline, and returns the verdict.

- **Pending list.** Unverified delegations are listed in the prompt until they are
  verified or their handle expires (`pendingTtlMs`), so the orchestrator can see what it
  is building on.

- **Opt-in background verification.** With `background: true`, deferred verifications
  also run in the background through the verification slot at low priority, and failures
  reach the orchestrator as late notices. It is off by default, so no CPU is spent on
  verdicts nobody asked for.

- **pytest support.** `testsPass` scopes pytest runs by module mapping, and `pytest` and
  `uv run pytest` are allowlisted. A green pytest scope passes. A failing one is always
  `unverifiable`, because an editable install imports the live tree, which makes the
  reference rerun impossible.

### Changed

- **Gate labels say what was verified.** A result the gate let through without verifying it
  (unverifiable: gate timeout, slot busy, budget exhausted, no reference; or a pass carrying a
  caveat) is headed `[router ⚠ UNVERIFIED: <method>]` above its `Verification caveats — NOT
  verified` list, instead of `[router ✓ accepted: …]` (plan G2, QA-3.1-21). A clean pass,
  which used to add no text on a native `Task()`, now ends with `[router ✓ verified: <method>]`,
  and a pass with notes uses the same label (QA-3.1-18). Accept/reject policy is unchanged.
- **`testsPass` runs only the affected tests.** The runner adapter builds the command
  (`vitest related`, `jest --findRelatedTests`, pytest module mapping) and spawns it
  without a shell. When scoped tests fail, only those test files are rerun in an
  ephemeral worktree at the dispatch reference. Failures that also fail there were
  already present, so they are excused with a note rather than blamed on the producer.
  The router never falls back to a full suite: when scoping is impossible (an unknown
  runner, a composite script, a config-file change) the result is `unverifiable` with a
  caveat, which is accepted unless `strictUnverifiable` is set.

- **Deferred verification is the default.** A delegation with no `VERIFY:` directive
  returns immediately as unverified. The synchronous cost is up to `VERIFY_WAIT`
  (default `captureWaitMs`, 5 s) at dispatch for the reference capture, paid in either
  mode, plus at most 2 s at return for the git-only snapshot of the producer's changes
  (measured at about 0.4–0.5 s).

- **`enforcement.verify.baselineTimeoutMs` now bounds the git-only reference capture.**
  It used to bound the dispatch-time baseline test run. Its default changed from 60 s to
  15 s.

- **The bundled `tiers.json` no longer sets `gateBudgetMs`.** The key is still supported;
  its in-code default of 90 s (90000 ms) applies.

- **Verification runs at low priority, through a machine-wide slot, in batches.**
  Commands run at below-normal OS priority with the runner's worker cap. A cross-process
  semaphore in the OS temp directory limits concurrent verifications across every
  opencode process on the machine. Requests for the same runner root that arrive within
  `batchWindowMs` are merged into one scoped run, and failures are attributed back to
  each request.

- **Deprecations.** `enforcement.verify.testBaseline` is deprecated in favour of
  `failureRecheck`. Any value logs a once-per-process warning, and `testBaseline: false`
  still turns the recheck off.

### Fixed

- **A gate that runs out of budget now kills the verification process tree.** The gate
  budget's abort signal reaches the running command instead of abandoning it.

- **The native `task` path's required gate has a budget.** `accept(…)` there was not
  wrapped in a timeout, so a slow check could hold the `task` result indefinitely. It is
  now bounded by `gateBudgetMs`, like the `delegate` path.

- **pytest: a changed module no longer passes as "no affected tests".** A changed module
  used to map only to test files named after it (`test_<stem>.py`, `<stem>_test.py`), so
  a test such as `tests/test_mod02_1.py` that imports it was never run. It now maps to
  the test files that name its stem as a whole word (`git grep -F -w`, which matches
  every import spelling), plus the name-matched tests. When no test maps, or a
  `conftest.py` names the module, the check is `unverifiable` (`unmapped-module`), never
  a pass. When `testpaths` decides the collection, only tests under it are inputs.
  Residual: only direct importers run. A test that reaches the module through another
  source module or a dynamic import is not run, and a change to non-`.py` files alone
  (for example a data file a module reads) still gives "no affected tests".

- **An unknown tool during the dispatch capture no longer seeds the baseline.** Only
  tools known not to write (read, glob, grep, list, ls, codesearch, webfetch, websearch,
  lsp, todoread, todowrite, question, skill, plan_enter, plan_exit, invalid, task, the MCP
  resource readers, delegate and router_verify) leave an in-flight snapshot or capture
  alone. Any other tool, MCP and custom tools included, that runs in that window makes
  the dispatch's change set unavailable and its reference none, so that dispatch is
  `unverifiable` instead of a possible clean pass. Residual: a write with no tool event
  (an external editor, an MCP server writing after its call returned), or a tool that
  writes under a non-writing name, is not seen.

## [1.14.0] - 2026-09-26

Test baselines could saturate every core on a machine running several delegations: a
full test suite was started on every dispatch, and on Windows a timed-out suite kept
running as orphaned workers after the router had given up on it.

### Changed

- **The bundled `anthropic` preset moves heavy to Opus 5.5 and lowers medium's
  effort.** `heavy` is now `anthropic/claude-opus-5-5` at `xhigh` effort (was
  `anthropic/claude-fable-5-1` at `max`), and `medium` stays on Opus 5.5 with
  `effort`/`variant` `low` (was `high`). Tier descriptions state the new settings.
  Presets overridden in `opencode-model-router.overrides.jsonc` are unaffected.

### Fixed

- **A timed-out or aborted test baseline no longer leaves the suite running.**
  Verification commands ran through `child_process.exec`, whose `timeout` and
  `signal` only kill the shell it spawned. A test command is a process tree
  (`cmd /c npm test` → npm → vitest → one worker per core), so on Windows the
  60-second baseline budget expired, the shell died, and every worker kept running
  until the suite finished on its own. Commands now run through a helper that kills
  the whole tree on timeout or abort: `taskkill /T /F` on Windows, the process group
  on POSIX. This also covers `testsPass`, `buildPasses`, `lintClean` and `run`
  checks.

- **Read-only dispatches no longer run the test suite.** Every `task` or `delegate`
  dispatch started a baseline capture of the default test command to warm the cache,
  including exploration fan-outs that are never judged by `testsPass`. Those captures
  were almost always discarded, because any shell or edit tool in the directory
  contaminates them, so each dispatch paid for a full suite and gained nothing. A
  baseline is now captured only when the dispatch's DoD carries a `testsPass` check.

- **At most one baseline capture runs per directory and command.** Captures are
  cached by tree fingerprint, which changes with every edit, so dispatches landing
  while a suite was already running each started another. A dispatch that finds a
  capture in flight for the same directory and command now gets no baseline — the
  same `unverifiable` outcome as a contaminated capture — instead of a second suite.

## [1.13.0] - 2026-09-24

A forced delegation of a request that carries no task produced a `task` call with no
prompt, which the harness rejected with a terse schema error. The router now repairs
such calls or refuses them readably. This release also gives the orchestrator's
read-only allowance a single consistent statement, and stops explicit thinking and
reasoning fields from reaching Claude models that cannot use them.

### Added

- **`taskPromptRepair` fills in or refuses prompt-less `task` calls.** A forced
  delegation of a request that carries no task — a bare greeting sent through an
  explicit tier mention, say — made the model emit a `task` call with a description
  and a tier but no prompt, and the harness rejected it with a bare schema error
  naming the missing key. The `task` before-hook now repairs the call ahead of the
  dispatch header: when `prompt` is absent, `null` or blank and `description` is a
  non-empty string, the trimmed description becomes the prompt and the call proceeds
  with the dispatch header applied normally. When there is no usable description the
  call is refused with a `[router]` error saying that `task` needs a non-empty
  `prompt`, and that a request carrying no task (a greeting, an acknowledgement)
  should be answered directly rather than delegated. A prompt of a non-string type
  is left for the harness, and frozen args that cannot be repaired are left alone.
  The flag defaults to `true`; set `taskPromptRepair: false` to restore the previous
  behaviour. Non-boolean values are rejected by `validateConfig`. See
  `docs/CONFIG_REFERENCE.md`.

### Changed

- **The orchestrator's read-only allowance is stated as one mechanism.** The injected
  protocol gave the same rule three incompatible readings: the orchestrator line said
  information-gathering should be dispatched to @fast rather than run directly, then
  capped direct read-only calls at about two per turn, and the rules array added a
  separate licence for trivial single-call work that acknowledged neither. Dispatch
  is now the stated default, and direct calls are a named allowance for lookups that
  settle a question outright; the trivial-work rules in the shipped `tiers.json` now
  spend that allowance instead of competing with it, and the per-mode overrides are
  reconciled the same way. No cap number moved: the base allowance is still two,
  budget mode is still one, and the dispatch baselines are unchanged. Only the
  protocol prose changed, so the injected prompt and the README's measured
  prompt-size figures move by the length of the new wording. The README's sample
  rules line is regenerated from the shipped configuration; it had shown eight rules
  where the shipped array has ten.

### Fixed

- **The invalid-effort warning goes through the plugin logger.** Every other
  `buildAgentOptions` warning passed the plugin logger, but an unrecognised `effort`
  value always went to `console.warn`, even when a logger was supplied. It now uses
  the logger like its siblings; without one the behaviour is unchanged.

- **Explicit `thinking` and `reasoning` fields are gated for Claude models.**
  `buildAgentOptions` emitted `budget_tokens` and `reasoning_effort` /
  `reasoning_summary` without consulting the model, so a tier on an adaptive-only
  model — the bundled `anthropic` preset's `@medium` is `anthropic/claude-opus-5-5` —
  that also set `thinking.budgetTokens` registered a manual thinking budget on a model
  that only accepts adaptive thinking (the HTTP 400 this is said to cause is reported,
  not reproduced here; see the provider gate in `docs/CONFIG_REFERENCE.md`), and the
  budget outranked the `effort` that would have applied. A Claude tier now never
  registers `reasoning_*` (OpenAI parameters), and a tier on a model whose wire-compat
  catalogue entry carries `rejects_disabled_thinking` (`claude-opus-5-5`,
  `claude-fable-5`, `claude-fable-5-1`, `claude-mythos-5-1`, matched by the new
  `isAdaptiveOnlyClaudeModel`) never registers `budget_tokens`; the budget is then
  treated as unset, so `effort` still applies. Each drop warns once per tier.
  Non-Claude tiers are unchanged. Ids of the form
  `<provider>/<namespace>.claude-…`, such as `bedrock/us.anthropic.claude-…`, are not
  recognised as Claude, so they get no Claude prompt prefix, no Anthropic effort
  routing and no gate; the README had claimed they were detected and now says so.

## [1.12.1] - 2026-09-23

The delegate instruction filter introduced in 1.12.0 never removed anything in a live
session, and the change that makes it take effect would, on its own, have deleted
unrelated system-prompt text. Both are fixed together.

### Fixed

- **`delegateInstructions` stripping now reaches the request.** The filter ended with
  `output.system = output.system.flatMap(...)`, which rebinds the hook's output
  property. opencode keeps its own reference to the array it passes to
  `experimental.chat.system.transform` and reads that reference back after the hook
  returns, so every removal was computed and then discarded. Protocol injection had
  always worked only because it used `push`, which mutates the same array. The
  filter now writes its result back with `splice` over the original array and never
  rebinds `output.system`. The 1.12.0 tests passed because they asserted on the
  rebound property rather than on the array the host still holds.

- **Removal is bounded to the instruction file's own text.** A block was defined as
  running from its `Instructions from:` marker to the next marker or the end of the
  entry, which was correct only while each instruction file arrived as its own array
  element. The runtime joins the agent prompt, every instruction file and any
  trailing system text into one string, so the last block extended to the end of
  everything: a reproduction with a trailing `<mcp_instructions>` block lost the whole
  MCP section along with `CLAUDE.md`, shrinking the prompt from 839 to 465 characters.
  The filter now reads the file named by the marker (cached per path and revalidated
  against its modification time) and removes exactly the marker line plus the longest
  rendering of the file's contents — as read, LF-to-CRLF, CRLF-to-LF, or any of those
  with trailing whitespace trimmed — that is an exact prefix of the block, keeping
  whatever follows. If the file cannot be read or does not match, the block is kept
  whole: leaving an instruction in place is unhelpful, deleting an unknown span of
  the system prompt is not recoverable. The reader is an optional fourth parameter
  (`InstructionFileReader`), so tests exercise the logic without touching disk; the
  plugin's call site is unchanged.

## [1.12.0] - 2026-09-23

A subagent was refusing dispatched work outright — returning `ESCALATE: The Task tool
is not available in this session` or `the available tools here are not the
Read/Grep/Glob/Bash tools described in the request` — without making a single tool
call. This release is about the several independent causes behind that, and about an
acceptance gate that was rejecting work for its own inability to check it.

### Fixed

- **The orchestrator delegation protocol no longer leaks into subagent sessions.**
  Classification was an allowlist of tier names: `if (!input.agent ||
  !tierNames.includes(input.agent))`. So `general`, `explore`, every
  markdown-defined agent and — by construction — every agent mapped through
  `subagentTiers` was never recognised as a child, because
  `resolveSubagentOverrides` deliberately skips any name that collides with a tier.
  The two features were mutually exclusive. Unrecognised children were then told
  `You are the orchestrator: route each task to the right tier and delegate it with
  Task(...)`, which is a MANDATORY instruction they have no tool to satisfy, and a
  literal-minded model refuses the dispatch rather than improvising. Children are now
  classified by `parentID`, from the `session.created` event with a memoised
  `session.get` fallback — the code comment had claimed this mechanism for some time,
  but the only event handler began `if (event?.type !== "session.idle") return;` and
  no `session.created` branch existed. Grader sessions are excluded too; they are
  created synchronously and would otherwise stall until their budget expired. The
  guard also now fails closed: a transform with no session id no longer injects.

- **Tier prompts no longer assert a missing capability.** All six shipped prompts
  ended their opening paragraph with `You have no Task tool and cannot sub-delegate.`
  The statement is true — the runtime denies `task` to children on its own — but
  training a hand-back reflex next to orchestrator text demanding delegation is what
  produced `I cannot invoke a medium subagent… dispatch it from the orchestrator`.
  The sentence is replaced with `You execute this dispatch yourself and do not
  re-delegate it`, and a provider-neutral tool-authority clause is appended once at
  agent assembly: your own schema is authoritative, tool names in a dispatch are
  descriptive and vary by provider, an empty search result is a result, and refusing
  because a named tool looks unavailable is not an acceptable answer. This matters
  most in a mixed-family setup, where a dispatch written in one vendor's tool
  vocabulary reads to another vendor's model as a list of tools it does not have.

- **Reading a different region of an already-opened file is no longer flagged as
  redundant.** The read fingerprint was the path alone, so lines 400–600 of a file
  whose first 200 lines had been read collided with the earlier call and produced
  `[⚠ REDUNDANT]`. Combined with prompts that said to stop immediately on that
  marker, it halted legitimate work. The fingerprint now includes any range
  arguments; a read with no range keeps its previous fingerprint exactly, so no
  banner output moved. The prompts now say the marker means stop repeating ground you
  already covered, and that a different region is not a repeat.

- **The announced read-only budget is the one actually charged.** The dispatch header
  resolved the cap from `tierCaps`, while enforcement resolved it from the dispatch's
  own `CAP:` directive and the `reason:` justification rule, so the header could
  announce a budget the guard would not honour. Both sides now read the same
  directive through the same parser, and a test pins their equality so neither can
  drift alone.

- **Subagent-tier mappings now carry a tier.** An agent listed in `subagentTiers` was
  correctly excluded from protocol injection but remained untiered, which silently
  disabled its caps, verification and escalation. It now resolves to its mapped tier.
  Alongside it: a non-2xx `session.get` is no longer cached as "root" (the generated
  client resolves rather than throws, so the error object was read as an absent
  `parentID`), failed lookups are retried after 30s instead of every step, and
  `session.deleted` evicts the classification state.

- **A polynomial-ReDoS finding in delegate instruction filtering.** CodeQL flagged the
  path normalizer behind `delegateInstructions`, the same class as the two 1.11.1
  fixes. Its trailing-slash strip, `/\/+$/`, re-scanned a run of slashes from every
  start offset, so a project directory or an `Instructions from:` marker path made of
  many slashes cost O(n²). It is now a linear backwards scan with identical semantics:
  trim, backslashes to slashes, lower-case, then drop trailing slashes.

### Added

- **Orchestrator instruction files are stripped from delegate sessions**
  (`delegateInstructions`, default `strip-global`). opencode injects instruction
  files — `AGENTS.md`, a global `CLAUDE.md` — into every session, children included.
  A global orchestrator persona therefore reached every delegate telling it to fire
  a `fast` agent via `Task` for any read-only work, and to treat a dispatch's
  `REQUIRED TOOLS` list as a whitelist. Project-local files are kept by default
  because they usually carry conventions the delegate needs; `strip-all` removes
  every instruction file, `keep` restores the previous behaviour.

- **A mechanical dispatch header on every tier dispatch** (`dispatchHeader`, default
  on). Roughly 260 tokens stating the tier identity, that the delegate executes the
  work itself, the working directory and that it is already there, that tool names
  are descriptive rather than restrictive, that empty results are results and
  `.gitignore` filtering is not a broken tool, and the resolved read budget with what
  the runtime's banners mean. This is dispatch hygiene that previously had to be
  retyped by hand into every prompt, which is exactly the kind of thing that stops
  being done.

- **Hand-backs made without trying are detected** (`falseRefusalDetection`, default
  on). A child that returns `ESCALATE:` / `NEED MORE:` / `SCOPE GROWTH:` with a
  capability complaint and **zero recorded tool calls** gets its result annotated for
  the orchestrator: no tool call was observed, so the capability claim is untested
  rather than demonstrated, and a tier escalation on that result is suppressed. The
  detector requires all three signals together, so a genuine scope hand-back after
  real work is untouched.

- **A third verification outcome: `unverifiable`, distinct from a failed check**
  (`enforcement.verify.strictUnverifiable`, default off). The gate was rejecting —
  and the ladder escalating a tier on — its own inability to check: a command the
  allowlist refused, `buildPasses` in a repo with no build script, a grader that
  timed out, a path it could not resolve. None of those are evidence that the
  producer failed. They are now reported as caveats on an accepted result, which
  never claims the check passed; `strictUnverifiable` restores rejection, but
  terminates the ladder instead of escalating. Grader timeouts also scale with tier
  (60s / 180s / 600s) rather than a flat 60s a thinking model cannot meet.

- **`testsPass` is judged against a measured baseline** (`enforcement.verify.testBaseline`,
  default on; `baselineTimeoutMs`, default 60s). A suite with pre-existing unrelated
  failures made every delegation unacceptable. A dispatch-time baseline is now
  captured out of band, keyed by working directory, `HEAD`, a working-tree
  fingerprint and the exact test command, and cached across dispatches. It is
  discarded the moment it could have been contaminated by the producer's own edits,
  because a contaminated baseline errs in the dangerous direction: a newly introduced
  failure would appear in both runs and be excused. Equal failure counts or equal
  non-zero exit codes do not prove the identities are unchanged, so they yield
  `unverifiable` rather than a pass. A green baseline followed by a failure still
  rejects. The grader is also handed the producer's own change delta instead of an
  unqualified dirty tree, so it stops reporting "no files were modified" against
  changes that predate the dispatch.

## [1.11.1] - 2026-08-24

### Added

- **Community health files.** `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, a
  pull request template, and a bug report form. The contributing guide writes down the
  parts that are easy to miss from outside: golden snapshots are parameterized over every
  preset and must be regenerated, model refs are only format-validated so the provider id
  has to be checked against the models.dev catalog, and a new preset also needs a
  `fallback.global` chain plus the README and config-reference counts.

### Fixed

- **Two polynomial-ReDoS findings on LLM-influenced input.** CodeQL flagged the guard's
  ad-hoc script detection (`isSelfScript`) and the subagent task-result parser. The guard
  now caps the command it scans at 20k characters and fails closed above that: truncating
  would let padding push a redirect past the scan window, and a shell command that long is
  itself a signal. The task-result parser dropped its regex entirely for a linear `indexOf`
  scan — even a lazy capture backtracks polynomially on repeated open tags with no close —
  keeping the same semantics: first open tag, first close tag after it, case-insensitive,
  trimmed at the use site, raw output as the fallback.

## [1.11.0] - 2026-08-24

### Added

- **A `zai` preset, routing GLM models through the Z.AI Coding Plan.** `@fast` takes
  `glm-4.7`, `@medium` and `@heavy` share `glm-5.3` at `high` and `max` effort. Contributed
  by @MarCYK in
  [#37](https://github.com/marco-jardim/opencode-model-router/pull/37), closing
  [#18](https://github.com/marco-jardim/opencode-model-router/issues/18).

  Landed with three fixes on top. The preset originally named the `zai` provider, but
  `glm-5.3` is not published under it in the models.dev catalog opencode resolves against
  — it exists only under `zai-coding-plan`, whose reasoning options (`low`/`high`/`max`)
  are also what make the `high` and `max` variants valid. All three tiers now point at
  `zai-coding-plan/*` and say so in their descriptions, since the plan is a prerequisite.
  `fallback.global` gained a `zai-coding-plan` chain, so a Z.AI outage now fails over
  instead of dead-ending. And `costRatio` follows the `fable-effort` precedent — `1`/`3`/`6`
  as an estimated token-spend multiplier, not a price difference, because `@medium` and
  `@heavy` are the same model on a flat-rate plan where the catalog prices every model at
  zero.

## [1.10.0] - 2026-08-20

Minor release. Config errors are caught at load instead of drifting to a later turn,
the logging path 1.9.0 introduced is finished — it was losing messages entirely in
short-lived processes, and one warning had never been routed through it at all — and
there is now a smoke lane that needs no credential and therefore actually runs.

### Added

- **A credential-free smoke lane, running on every push.** `opencode debug agent`
  loads the plugin, runs the `config` hook, resolves overrides and registers agents
  with no API key and no model call, so an end-to-end check of registration costs
  ~20s. The existing smoke lane is gated on secrets, which made it a green no-op on
  forks — and meant the only test covering the `config` hook had been asserting the
  pre-1.8.0 anthropic preset for a whole release without anyone finding out. Those
  pins are repaired, and the new lane asserts that **stderr is empty**, which is
  coverage unit tests structurally cannot provide: they hand the plugin a stub client,
  so they have neither a real SDK receiver nor a real process's stderr to check.

- **A malformed tier `model` is rejected when the config loads, not on some later
  turn.** `"model": "claude-sonnet-5"` — a ref missing its provider — used to validate
  clean and only surface as a catalog issue on a turn that happened to have the catalog
  in hand, or never, if the fetch failed. The `provider/model` shape needs no network,
  so it is now decided at load, alongside the existing `effort` and `promptStyle`
  checks. `parseModelRef` moved to `config.ts` (re-exported from `catalog.ts`) so load
  validation and catalog lookup share one definition of well-formed: passing the first
  now guarantees parsing in the second. Observed by @MetalbolicX in
  [#17](https://github.com/marco-jardim/opencode-model-router/issues/17); implementation
  is independent of the fork's.

  Behaviour change for an existing malformed config: an overrides file carrying a bad
  ref is now dropped with a warning naming the offending value, and the bundled
  defaults stand. Startup is never blocked — the layer-drop path already guaranteed
  that, and there is now a test pinning it for this case specifically.

### Fixed

- **The orphaned-pattern warning no longer suggests a fix that cannot apply.** It still
  told the user a provider rename was the likely cause and to update
  `modelGenerations.strong` to match. Since 1.9.0 normalizes separators, a rename is
  matched rather than orphaned, so the only way to reach the warning is a user-authored
  pattern naming something genuinely absent. The copy now says that and forecloses the
  separator fix explicitly.

- **Passive warnings are no longer lost in short-lived processes.** 1.9.0 sent them to
  opencode's log fire-and-forget, which is right for a hook — a warning must never
  block one — but in `opencode run` or `opencode debug` the post never settled before
  the process exited, and the console fallback never fired because nothing had failed.
  The warning reached neither the log nor the terminal. The plugin API has
  `dispose?: () => Promise<void>`, and opencode calls *and awaits* it even on a
  two-second run, so the logger now tracks in-flight posts and `dispose` drains them.
  The tracked promise is the already-`catch`-wrapped one, so a failing post can never
  reject out of teardown. ([#36](https://github.com/marco-jardim/opencode-model-router/issues/36))

- **The `opencode-anthropic-fix` dependency notice reaches the log instead of the
  terminal.** 1.9.0 routed five of the six `warnAgentOptionsEffortOnce` call sites
  through the logger and missed the one in `index.ts`, so that warning kept writing to
  stderr — the exact symptom the change existed to remove. Found by running a real
  process, not by a test; there is now a test.

## [1.9.0] - 2026-08-20

Minor release. One real bug — prompt-style resolution broke when a provider renamed a
model across separators — plus the diagnostics that were compensating for it, which are
gone now that the cause is fixed.

### Fixed

- **`promptStyle: "auto"` survives a provider renaming a model across separators.**
  `isStrongModel` matched patterns case-insensitively but not separator-insensitively, so
  the moment a provider shipped `claude-opus-4.8` where the pattern said `opus-4-8`, the
  tier silently stopped resolving as strong and dropped from `goal-oriented` to
  `prescriptive` — a different system prompt, with nothing said. Matching now normalizes
  case and `.`, `-`, `_` on both sides. The provider boundary is preserved: `/` is not
  normalized, so a pattern cannot match across it. A pattern consisting only of
  separators now matches nothing instead of everything.

  This is not hypothetical drift. Our own `tiers.json` carries the same model as
  `anthropic/claude-haiku-4-5` and `github-copilot/claude-haiku-4.5`, because each
  provider spells it its own way.

- **Passive warnings go to opencode's log instead of the terminal.** `console.warn`
  from a plugin lands on the server's stderr, which the TUI does not own, so a warning
  painted over whatever the terminal was drawing. Stale-model, orphaned-pattern and
  agent-option warnings now post to `POST /log` via `client.app.log` with a
  `model-router` service tag and structured `extra`. Fire-and-forget and fail-soft: a
  server without the endpoint, a rejected post, a post that resolves reporting an error,
  and a synchronous throw all fall back to `console.warn`, so a diagnostic is never
  silently dropped.

  Config-parse warnings deliberately still use `console.warn`. They are emitted from
  `loadConfig`, which runs before a client exists, and they only fire on a malformed
  override file — a case where being loud is the point.

### Removed

- **`modelGenerations.claude5x`.** The field was declared, type-validated on load and
  documented in three places, and never read by anything. `isStrongModel` reads
  `strong`, and the default `strong` list was a module-level constant computed once
  from the built-in array, so a user's `claude5x` could not reach it. Setting it did
  nothing, and passing validation implied otherwise. An existing config carrying the key
  still loads — unknown keys under `modelGenerations` are ignored, not rejected.

  The note that `strong` was "a superset of `claude5x` by construction — every Claude 5.x
  model is a strong model" is gone with it. It had stopped being true in both directions:
  `claude-opus-5` was strong without being in `claude5x`, and `claude-sonnet-5` ships on
  two tiers as a Claude 5 model that is deliberately not strong. `strong` is curated per
  model, and the docs now say so.

- **Near-miss detection for orphaned strong-model patterns.** It existed to spot exactly
  the rename the matcher now absorbs, so under the fixed matcher a near miss *is* a match
  and can no longer be an orphan — the code was unreachable. The `/router models` output
  and the passive warning both drop the "served under a different separator" hint. What
  remains is narrower and honest: a pattern **you** wrote in `modelGenerations.strong`
  that matches nothing your providers serve is still reported, because that is a claim
  about your environment that turned out to be wrong. Shipped defaults are never
  reported — most of a cross-provider union is unserved on any given install, and saying
  so is noise you cannot act on.

### Changed

- **`@opencode-ai/plugin` peer range is now `>=1.0.0 <2.0.0`.** The open-ended `>=1.0.0`
  claimed compatibility with a major version that does not exist yet and whose plugin API
  is by definition unknown.

## [1.8.0] - 2026-08-19

Minor release: every vendor preset is refreshed to the current generation of models.
No routing logic changed — the tier structure, patterns and enforcement behavior are
the same, only the model ids (and the reasoning effort attached to them) move forward.

### Changed

- **`anthropic` preset** now routes `fast` → `sonnet-5`, `medium` → `opus-5` at `high`
  effort, and `heavy` → `fable-5` at `max`.
- **`openai` preset** now routes `fast` → `gpt-5.6-luna-fast`, `medium` →
  `gpt-5.6-terra-fast` at `high` effort, and `heavy` → `gpt-5.6-sol-fast` at `xhigh`.
- **`google` preset** now routes `fast` → `gemini-3.5-flash-lite`, `medium` →
  `gemini-3.7-flash`, and `heavy` → `gemini-3.1-pro-preview`.
- **`github-copilot` preset** now routes `medium` → `claude-sonnet-5` and `heavy` →
  `claude-fable-5`.
- **`hybrid` preset** now routes `medium` → `gpt-5.6-terra-fast` and `heavy` →
  `claude-opus-5` at `max` effort.

## [1.7.0] - 2026-08-19

Minor release: live model-catalog discovery and validation — `/router models`, stale-model
and fallback-chain checks, orphaned strong-pattern detection with near-miss naming — plus
`subagentTiers` for routing pre-existing subagents, resolved prompt style in `/tiers`, and
a set of enforcement and noise fixes. Routing behavior is unchanged unless you opt into
the new keys.

### Added

- **Near-miss reporting for orphaned strong-model patterns.** When a pattern matches
  nothing served, `/router models` and the startup warning now name any served model
  that matches once `.`, `-` and `_` are normalized away. The known failure is a
  provider moving between separator styles rather than a wrong name, so this turns
  "this matches nothing" into "this matches nothing, and here is the id it means".

- **`subagentTiers`, opt-in routing for your own subagents.** A map of agent name to
  tier name repoints pre-existing custom subagents at the active preset's models, so
  they follow `/preset` instead of pinning a model id in their own agent files. A
  subagent that declares no `model` otherwise inherits the model of whoever invoked it,
  which quietly runs cheap read-only helpers at orchestrator prices. Absent or empty
  means no agent is touched.
- **`/router models [provider]`** lists valid model ids from opencode's live provider
  catalog, with each provider's default and any `deprecated`/`alpha`/`beta` status.
- **Stale-model validation.** Bare `/router` checks the active preset's tier models
  against the catalog and reports missing or deprecated ids with the closest valid
  suggestions; the same check is logged once per session. Report-only, so the plugin
  never changes a model for you. A bad model id previously failed silently on every
  subagent dispatch.

### Fixed

- **Orphaned-pattern warnings the user could not act on.** A pattern from the shipped
  default list is now reported only when a near-miss proves the model is served under a
  drifted separator; a pattern you wrote in `modelGenerations.strong` is still always
  reported. An anthropic-only install no longer warns that `claude-mythos-5` matches
  nothing — that provider simply does not sell it.

- **Dormant fallback chains reported as broken.** `fallback-provider-unknown` now fires
  only when the active preset actually routes to that provider. The shipped chains cover
  every provider, so a single-provider install was warning about chains that are inert by
  design. Chain entries naming a preset that does not exist are still reported.

- Removed a stale `buildAgentOptions` from `src/commands/output.ts`. It was live when
  the presentation layer was extracted, but `src/router/agent-options.ts` later became
  the real implementation and gained `effort` handling. The orphan was reachable only
  from its own test, and importing it by mistake would have silently dropped `effort`.

- **`thinking.budgetTokens: 0` no longer swallows a tier's `effort`.** Behavior change:
  suppression used `budgetTokens != null` while emission required a truthy value, so a
  Claude tier with `thinking: { budgetTokens: 0 }` plus `effort` warned that "explicit
  thinking wins" and then registered neither key. A truthy `budgetTokens` is now the
  single notion of "thinking was asked for": `0` is ignored (one-time notice per tier)
  and `effort` applies normally.
- **Enforced-mode hard blocks now apply to non-trivial `@fast` recon.** Trivial
  classification exempted *any* `fast`-tier dispatch whose text matched a `fast`
  taskPattern stem (`read`, `search`, `grep`, …) from enforcement, so a multi-file
  recon dispatch was treated as "trivial" and `guardBeforeCall` downgraded
  `enforced` → `advisory`. The `read_budget` guard could therefore never
  hard-block a `@fast` subagent — the precise runaway it exists to bound.
  `classifyTrivial` now additionally requires single-shot shape: at most one named
  file path (well-known extensionless files like `Makefile` or `LICENSE` count),
  no multi-step marker (numbered or colon-numbered lists, sequencing words, `;`,
  `&&`), no enumeration of three or more subjects, no multiple imperative lines,
  no distributive breadth quantifier (`every` / `all` over a plural or collective
  target class, as in `read all guard modules` — partitive depth over a single
  file such as `read every line of package.json` stays trivial), and a length
  backstop. Genuine single-shot lookups stay exempt, and real work
  was never trivial either way. Present since
  proportional enforcement landed (`80abf05`) and shipped in every release that
  included it. The `enforcement.proportional.trivialBypass` knob and its semantics
  are unchanged.

## [1.6.0] - 2026-08-18

Minor release: a salvage port of the features worth keeping from an abandoned branch —
per-tier reasoning effort, goal-oriented prompts, session-resume accounting, time-boxes
on every verification hop, and idle eviction for the delegation store. Routing behavior
is unchanged unless you opt into the new keys.

### Added

- **Per-tier `effort`.** Each tier may declare a reasoning-effort level that is forwarded
  to the provider on dispatch. The bundled `fable-effort` preset uses it to run all three
  tiers on the same model at different effort levels, so the cost ladder comes from
  reasoning depth rather than model size.
- **Goal-oriented prompt styles.** `promptStyle` (`auto` | `prescriptive` | `goal-oriented`),
  `modelGenerations`, and `tierPromptsGoalOriented` let a tier ship a goal-oriented prompt
  instead of the terse rule list. Under `auto` a tier switches to the goal-oriented text
  when its model matches a declared newer generation; everything else keeps the prescriptive
  prompt.
- **Session-resume accounting.** A resumed session no longer restarts its budget: the
  cumulative ceiling carries across resumes, and registration now returns a `RegisterResult`
  so callers can see whether a dispatch was newly counted or replayed.
- **Time-boxes on delegate, grader, and gate.** `delegateTimeoutMs` (default 600000),
  `graderTimeoutMs` (default 60000), and `gateBudgetMs` (default 90000) bound each hop.
  They are fail-closed: a hop that runs out of budget is reported as unmet, never as
  silently satisfied.
- **Idle-TTL eviction for the delegation store.** Entries idle for more than an hour are
  swept, throttled to at most one sweep every five minutes. The sweep is timer-less — it
  piggybacks on store access — so it adds no background handles and nothing to unref in
  tests.
- **`cwd`-scoped verification.** A delegation may carry a `cwd`, which scopes the
  deterministic file checks and the grader's session lookup to that directory.
- **Evidence-grounding clauses in the medium and heavy tier prompts.** Subagents are told
  to check each reported claim against a tool result from the same session and to say so
  explicitly when a claim is unverified.
- **An explicit `enforcement` block in `tiers.json`.** Every key is now written out at the
  value that was previously the effective default, so the shipped behavior is unchanged and
  readable rather than implicit. `validateEnforcement` type-checks every shipped key.

### Changed

- **`CAP:none` now requires a `reason:` line.** A dispatch that says `CAP:none` without a
  `reason:` line in its text falls back to the tier's baseline cap instead of lifting it.
  The protocol states this in two places (rule 7 and the per-dispatch paragraph), which is
  the whole of this release's prompt growth: the routing protocol goes from 2,970 to 3,089
  characters, and the Claude and enforcement paths grow by the same 119 characters. See the
  token-overhead table in the README.
- **Under `promptStyle: "auto"`, some bundled tiers switch to goal-oriented prompts.** Tiers
  whose model is `claude-fable-5` or `claude-opus-4-8` — `anthropic.heavy`, `hybrid.heavy`,
  and all three `fable-effort` tiers — now receive the goal-oriented text. Set
  `promptStyle` to `prescriptive` to keep the previous prompts.

### Fixed

- **Child-session disposal is idempotent.** Disposing a session that was already disposed
  is a no-op instead of throwing.
- **Gate-timeout aborts are scoped per delegation.** A gate that runs out of budget aborts
  only its own delegation; concurrent delegations are no longer cancelled with it.
- **`fileExists` reasons are honest about absolute paths.** The reason string reports the
  path that was actually checked rather than the relative form that was passed in.
- **No more orphan `lastTouch` entries.** Touch records are removed with their delegation
  instead of accumulating for the lifetime of the process.

### Deliberately not ported

Several things from the source branch were left behind on purpose. The **lessons memory store**
(~800 lines) has no measurement behind it — if it is revisited it must arrive opt-in and
default-false rather than as a new always-on subsystem. The **anti-context-anxiety clause**,
the **INTENT section**, and the **workspace-root line** would re-add the prose that [#21]
deliberately removed. Flipping `activePreset` to `"opus"` would change the default for every
user, and flipping `enforcement.mode` to `"enforced"` would turn an advisory layer into a
blocking one; both stay as they are. `src/guard/smoke-evidence.ts` is test-support only and
carries no runtime behavior, so it was left as optional and not ported.

### Credits

Refactors [#26], [#27], and [#28] by Lucas Húngaro were merged while this port was in
progress, and the ported code is built on top of them.

[#26]: https://github.com/marco-jardim/opencode-model-router/pull/26
[#27]: https://github.com/marco-jardim/opencode-model-router/pull/27
[#28]: https://github.com/marco-jardim/opencode-model-router/pull/28

## [1.5.0] - 2026-08-18

Minor release: update-safe configuration overrides, so customizations survive the plugin
updates that overwrite the cached package file.

### Added

- **Update-safe config overrides.** `~/.config/opencode/opencode-model-router.overrides.jsonc`
  (global) and `<repo>/.opencode/opencode-model-router.overrides.jsonc` (project) are
  deep-merged over the bundled `tiers.json` — specify only the keys you want to change.
  The project file is located by searching upward to the repo root and wins over the
  global file, which wins over the bundled defaults. Models, tiers, and whole presets can
  now be customized without editing the cached package file, which every plugin update
  overwrites. An overrides file can also define an entirely new preset — `model` is the
  only required field per tier: `costRatio`/`steps` default to the conventional `1`/`5`/`20`
  and `30`/`50`/`120` by tier name when omitted, and `description`/`whenToUse` are optional.
  Contributed by Lucas Húngaro. ([#22], closes [#2] and [#4])
- **JSONC in the override files.** `//` and `/* */` comments and trailing commas are
  accepted, via a small zero-dependency parser (`src/router/jsonc.ts`). No new runtime
  dependencies.
- **`/router overrides`** — prints the global and project override paths, which of them
  exist, and the merge precedence.

### Fixed

- **The upward search for the project override file is now bounded.** It stops at a
  `.git`, `.hg`, or `.svn` marker, at 16 levels above the working directory, or at the
  user's home directory. A tree containing no repo marker previously walked all the way
  to the filesystem root, so running opencode from a non-repo directory could silently
  adopt an unrelated ancestor's override file. `package.json` is deliberately not treated
  as a repo marker: in a monorepo it would stop the walk at `packages/<pkg>/` before
  reaching the repo-root `.opencode/`. ([`8710a84`])

[`8710a84`]: https://github.com/marco-jardim/opencode-model-router/commit/8710a84
[#2]: https://github.com/marco-jardim/opencode-model-router/issues/2
[#4]: https://github.com/marco-jardim/opencode-model-router/issues/4
[#22]: https://github.com/marco-jardim/opencode-model-router/pull/22

## [1.4.0] - 2026-08-18

Minor release: session lifecycle fixes, more reliable read-only delegation, and a
smaller routing protocol with measured overhead documentation.

### Fixed

- **Grader and producer child sessions are now parented and disposed.** The plugin
  previously created backend sessions for every grader and producer attempt but never
  aborted or deleted them, including on the happy path, leaving orphaned top-level
  sessions in the TUI. ([`40c9b94`])
- **Layer-2 grading now skips read-only research delegations** when the DoD is inferred,
  checker-only, and no files changed. This prevents false "not accepted" notes on
  legitimate research results. Contributed by Lucas Húngaro. ([#20])
- README prompt-overhead figures now use measured character counts and explicit token
  estimate ranges. The previous `~210 tokens` claim understated the former default
  Claude path by roughly eight to nine times.

### Added

- A drift test now pins the acceptance-check grammar shared by the `/annotate-plan`
  template, `parseAcceptanceBlock`, and the delegation protocol. ([`19171ea`])

### Changed

- **The delegation protocol was rewritten without dropping routing rules.** On the
  default Claude path it is 46.6% smaller, from 7,006 to 3,742 characters. Contributed
  by Lucas Húngaro. ([#21])
- **The anti-narration guardrail is now opt-in.** Set the top-level `antiNarration`
  boolean to `true` to restore the prompt clause and detector; the default is `false`.
  ([#21])
- The package now declares Node.js 20 or later through `engines.node`. ([`6fa9bab`])

[`19171ea`]: https://github.com/marco-jardim/opencode-model-router/commit/19171ea
[`40c9b94`]: https://github.com/marco-jardim/opencode-model-router/commit/40c9b94
[`6fa9bab`]: https://github.com/marco-jardim/opencode-model-router/commit/6fa9bab
[#20]: https://github.com/marco-jardim/opencode-model-router/pull/20
[#21]: https://github.com/marco-jardim/opencode-model-router/pull/21

## [1.3.1] - 2026-08-16

Patch release: bug fixes, documentation, and release-engineering only. No runtime
behaviour changes beyond the corrected `github-copilot` model identifiers.

### Fixed

- **`github-copilot` preset model IDs** now use the dot-separated form the provider
  actually serves (`claude-haiku-4.5`, `claude-sonnet-4.6`, `claude-opus-4.6`) instead of
  the dash-separated variants, and the non-existent `/thinking` suffix has been dropped
  from the `@heavy` tier. Delegations under this preset previously referenced models that
  could not be resolved. ([#10], fixes [#9])
- Golden snapshot for the `github-copilot` delegation protocol realigned with the
  corrected identifiers above.

### Added

- **Continuous integration.** A `Test` workflow runs `npm ci`, the full suite, and
  `npm run typecheck` on Node 24 for every pull request and every push to `master`.
- **Automated publishing via npm Trusted Publishing (OIDC).** Pushing a `v*` tag builds
  and publishes from GitHub Actions with SLSA provenance attestation and no long-lived
  npm token. Third-party actions are pinned by commit SHA.
- **`package-lock.json` is now tracked**, making installs reproducible across
  contributors and CI. It is not included in the published tarball.

### Changed

- README install and configuration instructions corrected and expanded, including how the
  `tiers.json` cache behaves. ([#7])
- Development dependencies `vitest` and `@vitest/coverage-v8` upgraded to 4.x. Both are
  bumped in lockstep because `@vitest/coverage-v8` pins an exact `vitest` peer; Dependabot
  is now configured to group them. Dev-only — no effect on the published package. ([#8])

[#7]: https://github.com/marco-jardim/opencode-model-router/pull/7
[#8]: https://github.com/marco-jardim/opencode-model-router/pull/8
[#9]: https://github.com/marco-jardim/opencode-model-router/issues/9
[#10]: https://github.com/marco-jardim/opencode-model-router/pull/10

## [1.3.0]

### Changed — advisory enforcement is now the default

- **Default enforcement mode flipped `off` → `advisory`.** With `enforcement.mode`
  unset, every non-trivial delegation is now verified and any miss surfaces a
  non-blocking forcing-note; the orchestrator system prompt grows by ~200 tokens for
  the DoD/acceptance section, and subagents may receive non-blocking guard banners.
  Nothing is ever hard-blocked in `advisory`. To restore the previous byte-identical
  behaviour (zero added tokens, zero new latency), set `"mode": "off"` explicitly, run
  `/router enforce off`, or set `MODEL_ROUTER_ENFORCE=0`.
- **The custom `delegate` tool is now hidden by default.** Delegation routes through the
  native `Task()` tool so subagents render inline in the TUI instead of running in an
  invisible orphan session (fixes the `delegate [tier=…, task=…]` stall). The
  independently-verified `delegate` tool remains available behind an opt-in flag.
- The acceptance forcing-note now includes tier-escalation guidance
  (`Task(subagent_type="<nextTier>")`) when a delegated result is not accepted.

### Added

- `experimental.verifiedDelegateTool` config flag in `tiers.json`, and the
  `MODEL_ROUTER_VERIFIED_DELEGATE=1` environment variable, to opt back into the
  authoritative `delegate` tool.

## [1.2.0]

### Added — Enforced delegation (opt-in, default OFF)

A three-layer enforcement system that makes tiered delegation *reliable* instead of
advisory. **It is opt-in and disabled by default**: with `enforcement.mode` unset (or
`"off"`), behaviour is byte-identical to previous releases — no added prompt tokens, no
new runtime behaviour. Enable per repo via `enforcement.mode` in `tiers.json`, per run
via the `MODEL_ROUTER_ENFORCE=1` environment variable, or per session via
`/router enforce <off|advisory|enforced>`. Enforcement applies only to subagent/delegate
sessions; the orchestrator session is never gated.

- **Layer 1 — hard-block guard** (`tool.execute.before`): an in-band, throw-to-block
  guard for subagent sessions. Enforces a tool-call budget ceiling, anti-redundancy
  (repeated identical reads), and anti-self-script (ad-hoc `bash` execution such as
  heredocs / `node -e` / `cat >`), with an optional deliverable-first rule. Writing
  source files is *never* blocked by default (`blockScriptWrites` is opt-in).
  `off` is a no-op, `advisory` surfaces a banner, `enforced` blocks.
- **Layer 2 — independent acceptance gate**: turns "the producer says it's done" into
  "the output was objectively accepted". A Definition-of-Done is parsed from an
  `[acceptance]` block (Mode B) or auto-inferred from the dispatch (Mode A) and checked
  either deterministically (`run` / `fileExists` / `schemaMatch` / `testsPass` /
  `buildPasses` / `lintClean` behind an allowlisted exec/fs seam) or by an **independent
  grader** in a fresh session at a tier ≥ the producer's. Fail-closed: any error,
  unparseable verdict, or non-independent grader counts as a failure. Never silently
  accepts a non-trivial delegation that lacks a checkable DoD.
- **Layer 3 — quality-escalation ladder**: on a failed gate the authoritative `delegate`
  tool retries, then escalates `fast → medium → heavy`, then returns an honest
  `status: unmet` — never a fake pass. Provably terminating (bounded by
  `maxAttemptsPerTier`, `maxTotalAttempts`, and a cost ceiling) and composes with the
  existing advisory provider-failover chain without double-counting attempts.

### Added — tooling & APIs

- New `delegate` tool (authoritative produce → verify → escalate in one call) alongside
  the existing raw `Task()` path (advisory-grade verify-dispatch).
- New `/router enforce <off|advisory|enforced>` command (persisted atomically).
- New `enforcement` configuration block in `tiers.json` (fully validated; see
  `docs/CONFIG_REFERENCE.md`). Per-mode example presets in `docs/ENFORCEMENT_PRESETS.md`.
- TypeScript + Vitest test infrastructure, golden-snapshot characterization tests, and a
  coverage gate. Documentation suite: `docs/ENFORCEMENT.md`, `docs/VERIFICATION.md`,
  `docs/ESCALATION.md`, `docs/CONFIG_REFERENCE.md`, `docs/MIGRATION.md`, and ADRs
  `docs/adr/0000`–`0002`.

### Security

- Secret scrubbing (`scrubText`) is applied to every model-visible string the enforcement
  layers emit — forcing messages, grader prompts, scorecards, and trajectory dumps.
- The deterministic verifier runs only allowlisted binaries, rejects shell
  metacharacters, and blocks interpreter eval flags (`node -e`, `python -c`, …).

### Notes

- Default is OFF; upgrading changes nothing until you opt in. See `docs/MIGRATION.md`.
- The bundled per-mode enforcement presets are **preliminary** (tuned from fixtures, not
  field telemetry) and are documented rather than written into `tiers.json`.
