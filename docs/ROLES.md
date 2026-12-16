# Roles mode: role × tier × assurance delegation (#84)

Roles mode replaces "the orchestrator picks a tier" with "the orchestrator picks a **role**; the router picks the
**tier**; the **assurance** of the dispatch decides how cheap that tier may be". It is opt-in and **OpenCode v2 only**:
with `routing.delegation: "tiers"` (the default) and on OpenCode v1 nothing on this page applies.

> **Decision record:** [`adr/0006-role-tier-assurance-delegation.md`](./adr/0006-role-tier-assurance-delegation.md).
> **Every key and default:** [`CONFIG_REFERENCE.md`](./CONFIG_REFERENCE.md#roles-delegation-84). **Engine side
> (role ladders, `decideRole`, exploration):** [`ROUTING_ENGINE.md`](./ROUTING_ENGINE.md#roles-mode-84). **Plan, spikes
> and QA reports:** [`plans/role-tier-assurance-delegation-plan.md`](./plans/role-tier-assurance-delegation-plan.md),
> [`qa/role-tier/spikes.md`](./qa/role-tier/spikes.md), [`qa/role-tier/`](./qa/role-tier/).
>
> Numbers on this page are the code's; `test/unit/docs-drift.test.ts` compares the roles table and the floor table
> with `SHIPPED_ROLE_SPECS` (`src/router/roles.ts`) and `authorityFloor` (`src/routing/roles/policy.ts`).

## Contents

- [The three axes](#the-three-axes)
- [Turning it on](#turning-it-on)
- [The shipped roles](#the-shipped-roles)
- [Action classes](#action-classes)
- [Separation rule and residual risks](#separation-rule-and-residual-risks)
- [Work roots](#work-roots)
- [Tier floor](#tier-floor)
- [Dynamic authority and the ladder](#dynamic-authority-and-the-ladder)
- [Budgets](#budgets)
- [Outcome signals](#outcome-signals)
- [Exploration](#exploration)
- [`router_run`](#router_run)
- [Background dispatches](#background-dispatches)
- [File leases](#file-leases)
- [Roles mode is decided at plugin start](#roles-mode-is-decided-at-plugin-start)
- [OpenCode v1 fallback](#opencode-v1-fallback)
- [Migration from `subagentTiers` and `agents`](#migration-from-subagenttiers-and-agents)
- [Observability](#observability)
- [Limits](#limits)
- [Where things live](#where-things-live)

## The three axes

A role dispatch is **role × tier × assurance**:

- **Role** — chosen by the orchestrator, by intent (`subagent(agent="explorer", …)`). The role carries a capability
  contract (its maximum authority), a prompt with the return contract, a guard profile, a call budget per tier and a
  descriptive default assurance (what its dispatches usually carry; never an input of the routing).
- **Tier** — chosen by the router for every dispatch: the class's static tier, clamped into the role's tier range and
  raised to the [authority floor](#tier-floor); with `routing.engine: "enforce"` the kernel's expected-cost decision
  (A27 evidence gate) may move it inside that window. The router always sets the per-call `model`; the orchestrator
  never does.
- **Assurance** — the **effective** detection of the dispatch, computed from three inputs only: whether the router's
  own verification gate will run the acceptance checks for this dispatch in its work root (`deterministic`), the route
  line's `d=` claim and the prompt's `[acceptance]` block. Without the gate it is the weaker of the claim and the block,
  capped at `grader` (`effectiveDetection`, A34): a claim alone is never deterministic, and a dispatch with neither is
  `none` — for every role. **Unlike a tier dispatch, a role dispatch without a `d=` claim is `none` even when its prompt
  has an `[acceptance]` block** (unless the gate runs its checks): write `d=grader` (or `d=deterministic`, which counts
  as `grader` without the gate) on the route line to claim it. The role's default assurance in the table below is descriptive only: it never raises or
  lowers a dispatch's detection. When no verification will run at all — enforcement `off`, `/bypass`,
  `enforcement.verify.require: "never"`, or a requested `cwd` outside the root the gate verifies in — the detection is
  `none`, whatever the claim or the block says.

## Turning it on

In the global override file `~/.config/opencode/opencode-model-router.overrides.jsonc`, then **restart OpenCode**:

```jsonc
{
  "routing": {
    "delegation": "roles",
    // only for later-created worktrees outside the trusted executor slots root (see Work roots)
    "workRoots": ["D:/git/my-repo-wt-*"]
  }
}
```

What changes after the restart:

- The seven role agents below are registered as router-defined agents with their **max** policy (deny-by-default,
  fail-closed; `execute`, `subagent`, `task`, `delegate` and `shell` denied explicitly; sensitive-file reads ask, as on
  the read-only tiers). In roles mode the role `general` replaces the host's native `general`, and a dispatch of the
  host's native `explore` is sent to `explorer` instead.
- The tools `router_run` and `router_request_authority` (the latter only when a dynamic role is enabled) are
  registered, and `router_git_*` run in the dispatch's work root.
- The orchestrator's system prompt carries `## Role Delegation Protocol (MANDATORY)` instead of the tier protocol: a
  role menu, the route-line keys, "never set `model` or pick a tier; name the role", a short "Cost:" paragraph on
  [slicing for cost](#tier-floor), and the resume rules (a resume keeps the dispatch's `[acceptance]` and `VERIFY:`
  lines; a new block replaces them). The tier agents `fast`,
  `medium` and `heavy` stay registered and callable (an explicit tier dispatch behaves as in tiers mode); the protocol
  just stops advertising them.

`routing.engine` keeps its meaning: under `static` a role dispatch gets the static default of its window and no
decision row is written; under `shadow`/`advise` the decision is logged and the static default (or the pinned
tier) is dispatched; under
`enforce` the kernel's switch applies (never on a resume) and [exploration](#exploration) may run.

## The shipped roles

The roles live in code (`SHIPPED_ROLE_SPECS`), not in `tiers.json`, so no configuration can widen their authority.
`roleAgents.<name>` (global layer only) may disable a role, replace its description or prompt (the router contract
block is always appended), narrow its tier range, change its budget (at most 2 × the shipped value) and `deny`
actions. Tier ranges are placed on the active preset's tier order (the cost order, adjusted by capability score on OpenCode v2); the bundled presets all order
`fast` < `medium` < `heavy`, so the ranges below apply as written.

<!-- roles-table -->
| Agent | Kind | Shipped description (intent) | Authority mode | Authority (max) | Tier range | Default assurance | Guard | Budget (calls per tier) | Host steps |
|---|---|---|---|---|---|---|---|---|---|
| `explorer` | `explore` | Read-only codebase exploration: finds files, symbols and facts in the work root. | `fixed` | `read`, `glob`, `grep`, `router_git` | `fast`–`medium` | `none` | `reader` | `fast` 30 · `medium` 40 | 95 |
| `researcher` | `research` | Web and library documentation research (webfetch, websearch, context7); no local file access. | `fixed` | `webfetch`, `websearch`, `context7` | `fast`–`medium` | `none` | `reader` | `fast` 30 · `medium` 40 | 95 |
| `runner` | `run` | Runs the repository's checks (tests, typecheck, lint, build) with router_run and reports the results; never edits. | `fixed` | `read`, `glob`, `grep`, `router_git`, `router_run` | `fast`–`medium` | `deterministic` | `reader` | `fast` 25 · `medium` 40 | 95 |
| `implementer` | `implement` | Implements a scoped change in the work root; runs checks when the task needs them. | `dynamic` | `read`, `glob`, `grep`, `router_git`, `edit`, `router_run` | `fast`–`heavy` | `none` | `producer` | `fast` 40 · `medium` 80 · `heavy` 120 | 255 |
| `reviewer` | `review` | Read-only senior review: defects, risks and regressions, confirmed with router_run where a run settles them. | `fixed` | `read`, `glob`, `grep`, `router_git`, `router_run` | `heavy`–`heavy` | `none` | `reader` | `heavy` 120 | 255 |
| `architect` | `design` | Read-only design analysis: framing, options, tradeoffs and a recommendation. | `fixed` | `read`, `glob`, `grep`, `router_git` | `medium`–`heavy` | `none` | `reader` | `medium` 80 · `heavy` 120 | 255 |
| `general` | `general` | General-purpose work in the work root; its authority follows the task's needs (local, edit, router_run). | `dynamic` | `read`, `glob`, `grep`, `router_git`, `edit`, `router_run` | `fast`–`heavy` | `none` | `producer` | `fast` 40 · `medium` 80 · `heavy` 120 | 255 |

- **Default assurance is descriptive.** `runner` ships `deterministic` because its results are router-observed runs,
  every other role ships `none`; neither value enters the routing. A runner dispatch is `deterministic` only when the
  router's gate runs its acceptance checks, like any other role's.
- **Fixed** roles get their whole max on every dispatch. **Dynamic** roles start from a base and add what the task
  needs: `implementer` starts with local + `edit`, `general` with local only; the classifier's `needs` add `edit`
  (`edit`) and `router_run` (`shell` or `network`), always inside the max. For a dynamic role a route-line `needs=`
  replaces the needs the text implies: the listed needs plus the route class's implied needs (`network` ⇒ `shell`)
  are the dispatch's needs, whether or not the text names them, always inside the role max. Without `needs=`, a
  `class=` keeps the needs the text names plus that class's implied needs, so the class it replaced takes its implied
  needs with it.
- `router_git` stands for the six `router_git_*` tools; `context7` for the context7 documentation tools, present only
  when an MCP server named `context7` is configured. `execute` (Code Mode) is denied to every role: its inner calls
  are never permission-checked and its catalog cannot be filtered (spike S8). `brave_*` search is not available to
  `researcher`.
- Every prompt ends with the work-root rule and the return contract (`DONE:` / `NEED MORE:` / `ESCALATE:`, evidence as
  `file:line`); roles that can edit add "if `edit` is denied return `ESCALATE: authority`; never deliver a diff as
  text".
- **Host steps** is the host's `steps` limit of the role agent: 2 × max(the top budget of the role, 25) +
  `REFUSAL_CAP` (10) + 5, so the router's `NEED MORE: budget` always comes before the host's own step limit, even with
  `budget=` at its maximum and on a tier the role has no budget for.

## Action classes

| Class | Actions |
|---|---|
| local | `read`, `glob`, `grep`, `router_git_*`; also `list`, `lsp`, `skill` and `external_directory` |
| exec | `router_run` |
| write | `edit` (and the host's `write`, `patch`, `multiedit`, `apply_patch`) |
| egress | `webfetch`, `websearch`, `context7_*`, `execute`, `shell`/`bash`, every MCP tool, `subagent`/`task`/`delegate`, and any tool name the router does not know (fail closed) |

`todowrite`, `todoread` and `question` are neutral (no repository data, no network). The classes are
`ACTION_CLASS` and `classifyAction` in `src/router/roles.ts`.

## Separation rule and residual risks

**No grant contains a local, exec or write action together with an egress action** (invariant I4). The validator
checks every shipped role, every `roleAgents` narrowing and, in roles mode, every #81 `agents` entry that has a role's
name. At dispatch time a grant that would mix them loses its egress, with a note. Consequences:

- A task that needs the web is split: `researcher` first, then its findings pasted into the `implementer` dispatch. A
  local role whose task mentions the web gets the note "web access is outside this role — use `researcher`".
- Raw shell is outside roles mode. A `shell`/`network` need maps to `router_run` (where the role allows it) and the
  note "raw shell is outside roles mode — dispatch a tier agent explicitly".
- No role can delegate (`subagent`, `task`, `delegate` are denied) and no role child may call a tool outside its
  role's action classes.

**What the rule does not cover** (documented residual risks):

- **Repository scripts may reach the network.** `router_run` runs `package.json` scripts and configured commands; what
  they do is repository content. The floor table raises write + exec to `medium`/`heavy` for that reason.
- **Untrusted repository content is a prompt-injection vector.** A file a role reads can carry instructions; the
  separation rule only removes the role's own read → egress path.
- **Flows routed through the orchestrator.** The orchestrator sees every role's result and can paste a local finding
  into a `researcher` prompt. The rule separates roles, not the session.
- **Host `grep` (ripgrep) may follow links inside the work root**, which the router does not see.
- **The host's tool-output folder.** Reading roles keep the host's inherited `external_directory` allow for its
  tool-output folder; the router narrows it per session to the files the host names in that session's structured
  `outputPaths` (never free text). On OpenCode 2.0.24 those events carry no `outputPaths`, so nothing is allowed there
  (see [Limits](#limits)).

## Work roots

Every role dispatch has exactly one **work root**: the session directory, or a git worktree of the same repository
named on the route line with `root=<absolute path>` (and repeated in ENVIRONMENT). `read`, `glob`, `grep`,
`router_git_*`, `edit` and `router_run` work inside it only; any other path is denied. A role child gets its task
without the route line, so the role prompt says: "The router's `Working directory:` line and the work root in this
dispatch's ENVIRONMENT win over the working directory in the host's environment block." The host's block can name the
parent's directory.

- **Resolution.** The `root=` text is normalised and compared with the session directory and with every entry of
  `git worktree list --porcelain` before any filesystem call on it; a match becomes its canonical long form. Anything
  else gives **no work root**, and a route line that declared `root=`, `repo=` or `branch=` and got none **refuses the
  dispatch**: the task call fails with `[router] role dispatch @<agent> refused: <note>` and the child never runs in the
  session directory instead. A dispatch that declared nothing is not refused (no declared target, no refusal); if it still has no work root, it keeps
  local reads in the session directory, and `edit` and `router_run` are withheld (note "no valid work root: write and
  run withheld").
- **`edit` and `router_run` need a validated work root.** On a fresh dispatch, on a resume and through the
  [ladder](#dynamic-authority-and-the-ladder) alike, a dispatch without one gets neither; `edit` never falls back to
  the session or plugin directory (only the local reads do).
- **`.git` is never edited.** A role's `edit` — every host edit tool (`edit`, `write`, `patch`, `multiedit`,
  `apply_patch`) — is refused for `.git` and anything under it, the work root's own or a nested repository's: every
  segment of the path as written and of its canonical form below the root is checked (case-insensitively, ignoring
  trailing dots and spaces and an NTFS `:stream` suffix; a link or junction into `.git` counts).
- **Registration.** The role agents' max policy allows `external_directory` for the worktree roots git lists when the
  agents are registered, plus the `routing.workRoots` globs (global layer only, default `[]`), never `*`. A worktree
  created after the plugin started outside the trusted executor slots root is covered only by a matching
  `routing.workRoots` glob (or a restart). Roles without local actions (`researcher`) get no `external_directory`
  rule.
- **Executor slots root.** On v2, role agents with local actions may work under the trusted slots root:
  `routing.executor.slotsDir` from the bundled configuration or global override, or `<repo drive>:\.omr-slots` by
  default. Each plan uses `<root>\<planId>`. `routing.workRoots` is not needed for it, including slots created after
  registration. This registered allowance does not widen a dispatch: each child still works only in its own validated
  work root. The executor home (`<git common dir>\omr-executor`) is denied, even if another directory allowance would
  cover it. A project-local `slotsDir` is ignored; a repository cannot grant itself an external slots root. If the
  executor home cannot be resolved, no slots-root allowance is added (fail closed). When the directory OpenCode was
  started in lies outside every `routing.workRoots` entry, the worktrees are still listed and the executor home is still
  denied, but there is no executor slots-root allowance. See [Assembly and lifecycle](./EXECUTOR.md#assembly-and-lifecycle).
  The plan executor is Windows, Linux and macOS only in this release: on other platforms it is inert, so role agents get
  no slots-root allowance and no executor-home lookup runs. The executor home in the git common directory (a host that
  runs the executor may share the repository) is still denied, whether or not it exists yet: starting
  at the listed worktree, else the directory OpenCode was started in, the router walks up in git's order (at each level
  a `.git`, then a bare repository, then the parent directory) and reads the `.git` it finds (and the `commondir`; each
  at most 4 KiB, regular files only, a linked `.git` refused) to find `<git common dir>/omr-executor` on disk, without
  running git. A bare repository does not end the walk (its shape can be committed to a checkout): the repository
  around it is found too, and every home found is denied. Under WSL a `.git` or `commondir` that names a Windows drive
  path (`gitdir: D:/…`, as Git for Windows writes it) is read at the drive's automount path (`/mnt/d/…`, or below the
  `[automount] root` of `/etc/wsl.conf`). Letter case does not matter on a Windows drive, but the deny matches
  case-sensitively, so such a home is also denied in every letter case: a second deny after it, with each ASCII letter
  of the home's path written as `?` (the host's one-character wildcard), and every allow is kept. Only the rules that
  deny cannot answer for are not granted (one warning): those that reach a home whose path is not ASCII (another
  Unicode spelling of it is not covered), and those that lie inside a home. When no repository is found, nothing is
  denied. When a repository is found but its executor home
  cannot be denied (a linked or unparsable `.git`, a pointer to a network or device path, a drive path outside WSL or
  missing below the automount root, or a home with no canonical form: a `.git` pointer naming no git directory, or a
  home path with a glob character (`[]{}?*`) or a `~N` segment), the router logs one warning and role agents get no
  `external_directory` rule at all (fail closed). On Linux, where the executor runs, git resolves the home; when git
  fails, the same on-disk lookup decides, and under WSL a home git resolves on a Windows drive
  (`<automount root>/<drive>/…`) is denied in every letter case too. The warning for the rules not granted has its
  own key, so it is logged next to an executor-home warning. On macOS, where the executor runs too, git resolves the
  home the same way; APFS and HFS+ ignore letter case by default, so the home is denied in every letter case the same
  way when some `external_directory` rule reaches it and an entry of its path below the highest such rule can be
  spelled in another case: the router looks each entry (or its nearest existing parent) up again with its case swapped,
  and a name the directory does not list as its own folds; a segment that is not ASCII, or a lookup that cannot tell,
  counts as folding. The `routing.workRoots`, `routing.repoParents`, approved-repository and worktree rules are all
  kept; the same withholding rules and warning key apply. On a case-sensitive volume nothing is added. On Linux (#246)
  a home off the Windows drives (under WSL too) is checked the same way, for a mount that ignores letter case
  (exFAT/vfat, CIFS, ext4 with casefold); there a segment that is not ASCII counts only when its volume folds, so a home
  on a case-sensitive ext4 volume gets nothing new. On such a volume, and on macOS, a rule is also not granted (same
  warning key) when, below it, a segment of the home holds a character its volume can spell with another: `;` or `` ` ``
  (NFD singletons), and on Linux `ss`, `st`, `ff`, `fi` or `fl` (ext4 casefold folds `ß` or a ligature such as `ﬁ` into
  two letters, which the deny's one `?` per letter does not match).
- **Canonical long form.** Write `routing.workRoots` entries in their canonical long spelling: an 8.3 short segment
  (`PROGRA~1`) is refused, because the host compares spellings and a short name can alias another directory.
- **Over-match.** `*` crosses separators: `D:/git/omr-rta-*` allows every directory starting with `omr-rta-`, nested
  paths included, for every role agent. The registered policy cannot tell dispatches apart; the router's permission
  hook narrows each session to its own bound work root (re-checked against a fresh `git worktree list`), and unknown
  bindings get no `external_directory` at all.
- `router_run` takes `cwd`, which must name the bound work root or the top level of another linked worktree of the
  same repository under the rules of [where it runs](#router_run); a network or device `cwd`
  (`\\host\share\…`, `//host/…`, `\\?\…`, `\\.\…`) that differs from the work root as text is refused before any
  filesystem call, unless the work root itself lies on that share (and then it is never a linked worktree).
- `router_git_*` run in the bound work root, never in the session location, and are limited to it: for a work root
  below the repository's top level every path and listing is limited to that subdirectory (a pathspec). They are
  refused when the work root belongs to another repository than the one the dispatch listed its worktrees in, or when
  a `.git` pointer (or a directory git reports) names a network or device path. With cross-repo configured, a role
  agent may pass `root` to read another repository of its read set instead (see **`router_git_*` in other
  repositories** below); the work root's limits above still apply to every call without it.
- **A role agent's `router_git_diff` is stat-first (#108).** With roles mode selected at start (OpenCode v2), a role
  agent's `router_git_diff` without `path` in mode `patch` (the default) or `cached`, in its work root or with `root`,
  changes in two ways, and the lines it lists carry handles that `router_git_show` expands (below). Tiers mode, the
  root session and OpenCode v1 keep the plain patch and today's schemas: only roles mode's `router_git_show` declares
  `handle`, `lines` and `side` (and `force`, see **Repeated identical answers** below), and no tool's description
  changes.
  - **Excluded content.** Lockfiles (`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`,
    `bun.lock`, `bun.lockb`, `Cargo.lock`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `composer.lock`, `Gemfile.lock`,
    `go.sum`, at any depth), snapshots (`**/__snapshots__/**`, `*.snap`), goldens (`test/golden/**`) and fixtures
    (`**/fixtures/**`) are left out of the patch and listed after it as `<path> | content excluded (<kind>, +a/-b)`.
    A file is classified by its new path only, so a file renamed out of a fixture directory is shown. Goldens and
    fixtures never exclude code or tests: a `*.test.*` or `*.spec.*` file, or one with a code extension (`.ts`,
    `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.vue`, `.svelte`, `.py`, `.pyi`, `.go`, `.rs`, `.java`,
    `.kt`, `.kts`, `.scala`, `.groovy`, `.rb`, `.php`, `.cs`, `.fs`, `.vb`, `.c`, `.h`, `.cc`, `.cpp`, `.cxx`, `.hpp`,
    `.hh`, `.m`, `.mm`, `.swift`, `.dart`, `.lua`, `.pl`, `.pm`, `.r`, `.ex`, `.exs`, `.erl`, `.clj`, `.zig`, `.nim`,
    `.sh`, `.bash`, `.zsh`, `.fish`, `.ps1`, `.psm1`, `.psd1`, `.bat`, `.cmd`, any case), is shown in full. An excluded
    file whose name is sensitive is listed as `<path> | sensitive: content withheld`. Their presence is never
    dropped; call again with `path` to get one file's patch.
  - **Summary above 8 KiB.** When the rest of the patch exceeds 8 KiB, or the excluded paths cannot be left out of it
    (more than 200 of them, or a git command line above 30000 characters with them), the answer is a summary with no
    hunks: a header with the totals, then one line per file in git's order, `<path> | +a -b` (`binary` for a binary
    file, `<old> => <new>` for a rename), excluded files as above, and sensitive files by name only,
    `<path> | sensitive: content withheld` (never their counts or content; a rename with a sensitive name on either
    side counts as sensitive). A summary is at most 4096 bytes; the line with the exact number of entries it leaves
    out, by category, may be followed by notes of at most 1 KiB (git's warnings, the skipped-links notice). The
    excluded list after a small patch has the same bound. Neither carries a content hash (a handle is a keyed digest,
    below). `path`, `mode: "stat"` and `mode: "name-only"` answer as before.
  - **Handles (`gd_`).** Every line of a summary or of the excluded list that is shown and not sensitive ends with
    ` | gd_<10 hex>` when a side of that file version can be expanded, and the list's header says
    `Expand a file's lines with router_git_show({ handle, lines: "a-b" }).` (for a diff that reads the working tree
    also `Handles expand the old side; read the working-tree side with read.`). Lines the 4096-byte bound leaves out,
    sensitive files, symlinks, submodules, unmerged paths and binary files get none; a binary file never gets one
    because git's count (`binary`) does not say which side is binary. A small patch without excluded files is
    unchanged. If the file listing changes or fails while the summary is made, the summary is still given, without
    handles, and says why (`[router_git] handles unavailable: the working tree changed while listing; call again`).
  - **Expanding a handle.** `router_git_show({ handle, lines?, side? })` answers with one header line,
    `[router_git] gd_3f9a1c2b0e new src/a.ts @ 1a2b3c4d5e6f, lines 10-40 of 212`, then those lines of that side's blob,
    each ending in LF (a CR stays with its line), with URL credentials redacted; a handle listed through `root` starts
    with the repository's provenance line. `lines` is `"a"` (from line a) or `"a-b"` (lines a to b), 1-based in that
    side's numbering (the hunk headers' numbers); without it the answer starts at line 1. A call shows at most 400
    lines or 16 KiB of whole lines (a single longer line is cut there, with a marker) and then says where to continue
    (`call again with lines 410-900`); an end past the last line is clipped (the header says so), a start past it is
    refused. `side` is `new` (the default) or `old` (the default for a deleted file). The sides are blobs pinned when
    the diff was listed, read with `git cat-file blob` (no filters, no textconv), at most 4 MiB; a blob with a NUL byte
    in its first 8000 bytes is refused as binary. A cached diff or a commit range has both sides; a diff that reads
    the working tree has the index's (or, with one `ref`, the commit's) blob as its old side, and its new side is the
    working tree, which `router_git_show` never reads: it refuses and points to `read` with offset/limit (the same line
    numbers). An added file has no old side, a deleted file no new side.
  - **Handle scope.** A handle belongs to the session whose summary listed it (looked up by the host's session id),
    lasts 2 hours after its last use, at most 1024 per session (16384 overall, least recently used dropped first), and
    is lost on a restart or with its session. Every expansion resolves the repository again: the bound work root must
    be the one the handle was listed in, a `root` is resolved again with the same admission checks, and the top level
    and work-root scope must be the recorded ones; both names are checked for sensitivity again. Only the stored blob
    id reaches git, never an argument of the call. `handle` cannot be combined with `ref`, `path` or `root`; the root
    session and tier agents are refused (`pass ref (and path) instead`).
  - **Guard.** Under a role's guard profile an expansion counts as a read: it moves the read-only cap banner
    (`[cap: N/MAX]`), an identical expansion (same handle, side and lines) is refused by `redundant_read` in `enforced`
    mode and flagged in `advisory`, and a producer's expansions count toward `read_budget`. A different `lines` range
    is another read. `router_git_diff`, `router_git_status`, every call without `handle` and a malformed one (refused
    before git runs) are not reads; tier agents and OpenCode v1 are unchanged
    ([guard table](./ENFORCEMENT.md#guard-evaluation-evaluateguards)).
- **Repeated identical answers (#108).** With roles mode selected at start (OpenCode v2), `router_git_diff`,
  `router_git_status`, `router_git_show` and `router_git_log` declare `force` (`router_git_blame` and
  `router_git_ls_files` do not). When a role agent repeats a call (same tool, same work root or `root`, same arguments
  once the defaults are filled in: `mode` `patch`, `limit` 20, `ref` `HEAD` for show; for a handle expansion the same
  `handle`, `lines` and `side`) and the answer is byte-identical to the last one that call got in full, the answer is
  one line instead:
  `[router_git] unchanged: this router_git_diff call returns exactly the answer of your previous identical call in this session (1834 bytes). Pass force: true to get it again.`
  `force: true` returns the full answer, byte-identical. Only answers above 512 bytes are compared. An error, a
  shorter answer, or an answer given after the call was aborted is always given in full, and the next identical call
  then answers in full too; a refusal before the call reached a repository (the work root could not be resolved, or
  `root` was refused) does the same for every call of that tool in the session.
  - **Window.** A stub is given only while fewer than 20 tool calls of the session have completed since the full
    answer it names (the host may prune old tool outputs from the context). After that the answer is given in full
    again and starts a new window; a stub never extends it.
  - **Forgotten.** A session's entries are dropped when it is compacted (the compaction hook, or the
    `session.compaction.ended` event), reverted (`session.revert.staged`, `session.revert.committed`,
    `session.revert.cleared`) or deleted; a resume keeps them. When the host does not let the router register its
    compaction hook, dedup is off for the whole process (one warning) and every answer is given in full.
  - **Memory.** The router keeps, per call, the SHA-256 of its key and the SHA-256 and length of the last full answer,
    in memory (at most 128 calls per session and 4096 in all, least recently used first), lost on restart.
  - **Guards.** A stub changes only the answer: the guards decide before the tool runs and count after it, as for a
    full answer. An expansion still counts as one read, stub or not. With the default
    `enforcement.guard.sameOpRetryCap` of 1, an identical expansion is refused by `redundant_read` in `enforced` mode
    before any answer is built, so a stub for one is seen in `advisory` mode (flagged) or with a higher cap.
    `force: true` is part of an expansion's guard fingerprint: the forced expansion is another read, counted once, and
    repeating it is a redundant read again.
  Banners added after the tool ran (the cap banner, the `[⚠ REDUNDANT]` flag, the lease note of `router_run`) are never
  compared. Other sessions, tiers mode and OpenCode v1 are unchanged, and no tool's description changes.
- The `git worktree list` runs that validate work roots inherit the user's system and global `safe.directory` values
  (only those), so a repository trusted that way does not fail with "dubious ownership".
- **Acceptance checks run in the work root.** The deterministic checks of a role dispatch's `[acceptance]` block run in
  its routed work root by default; a `cwd:` outside that root is refused. When the checks cannot run in the work root,
  the dispatch's detection is not `deterministic`, so the [floor](#tier-floor) is computed without the router's gate.

### Repositories below parent directories (cross-repo)

`routing.repoParents`, `routing.repoDepth` (1–4, default 2) and `routing.repoExclude` are global-only keys (OpenCode v2
roles mode, inert on v1). They name the directories whose repositories role dispatches may work in besides the session
repository, without a per-repository list:

```jsonc
{ "routing": { "delegation": "roles", "repoParents": ["D:/git"] } }
```

Registration adds a `<parent>/*` `external_directory` allow pattern to the local roles, so a repository cloned later
needs no restart. Changing `repoParents` does need one, and a parent must exist when the agents are registered.

**Naming the work root.** A dispatch still has one work root and edits only there. The route line names it with
`root=`, or by repository name and branch, which the router checks against git (values keep their case; an invalid
value refuses the dispatch, see below):

```text
[route class=implement needs=edit repo=app-a branch=feat/login]
```

`repo=` looks up `<parent>\<name>`, then `<parent>\*\<name>`; `<name>` is a repository name, or the directory name of
one of its linked worktrees below the parents (that worktree is the work root; with `branch=`, the worktree of its
repository on that branch). A name that matches several repositories or worktree directories (each listed as
`<worktree path> (repository <name>, branch <branch>)`), or a repository
with several worktrees and no `branch=`, refuses the dispatch and the candidates are listed. `root=<dir> branch=<b>` must
agree: the worktree at `<dir>` must be on `<b>`. `repo=<dir> branch=<b>` instead binds the worktree of that directory's
repository that is on `<b>`, which may lie outside the parents (admission rule 2 below). `root`, `repo` and `branch` must
agree when given together. With parents set, the protocol tells the orchestrator: name another repository with
`repo=<name>` (and `branch=<ref>` when it has several worktrees) instead of `root=`; each dispatch edits one
repository, and a role may read the others below `routing.repoParents`. A routed role dispatch that has a work root and
read access starts with a role header (`[router] You are @<role>. Execute this dispatch yourself.`), so the delegate is
told where it works. The header is emitted only when cross-repo is configured (`routing.repoParents` is set), the route
line declares a target (`repo=`, `branch=` or `root=`), or the work root differs from the session directory; otherwise the
dispatch prompt is byte-identical to what it was before the header existed (invariant I9). A fresh dispatch gets the header, the work root, and, when the grant is located, the repository,
branch and head: `Working directory: <root> (repository app-a, branch feat/login at 3f2c1a9). You are already there —
do not ask permission to read or write inside it.` A read-only role is told `read` instead of `read or write`. With
parents set, a second paragraph lists the session's repositories and where the role may read. The nonce line (or the
carried `[acceptance]` block of a resume) stays the last line of the prompt. A resume gets the header only when its
binding is exact, and without the head clause, which may be stale. A header the orchestrator copied from another dispatch
is always removed, and replaced only when the router adds its own (so a dispatch that gets no header keeps no copied one
either). A read-only role's repositories paragraph says only where it may read. No
header: no work root, no `read`/`glob`/`grep` (`researcher`), a delegate's dispatch, a non-exact resume, a dispatch for
which the header is not relevant (see above), or `dispatchHeader: false` (which still sends the role name and the `Working directory:` paragraph when the work root is not
the session directory).

**Admission.** On a v2 roles dispatch, when parents are set or `repo=`/`branch=` is given, the work root is bound
through admission. It is admitted when either:

1. it is a git top level 1 to `repoDepth` levels below a parent (never the parent itself), its canonical path stays
   below that parent, and it is not excluded by `repoExclude`; or
2. it is a worktree that a known repository lists: the session repository, or a repository in the session's working
   set. Its `git rev-parse --git-common-dir` must match that repository's, and it must still resolve to itself. What
   backs the admission is the repository that lists the worktree (git's main worktree, canonical), never the known
   entry's text: it must be the session repository, a repository with an approval that applies now and whose identity
   holds (the binding is then tagged with that approval), or a repository 1 to `repoDepth` levels below a parent. Any
   other known entry is skipped.

Text checks come before any git call: UNC, device, 8.3 and `..` paths are refused, and the refusal ends the dispatch
(`[router] role dispatch @<agent> refused: <note>`). A final gate runs on every
admission: `repoExclude` applies to both the shown and the canonical path, a candidate is never a configured parent or
an ancestor of one, and a path whose text lies below a parent must also lie below it canonically. An excluded or
link-escaping candidate is refused outright, with no fallback to rule 2. The linked worktrees of a repository excluded
by `routing.repoExclude` are excluded with it: a `repo=`, `branch=` or `root=` route line that names one is refused, and
they are kept out of the read set. When admission is in use, a `root=` other than
the session directory binds only through admission. The `repo=` lookup needs a `.git` entry before it runs git, skips
dot-directories, `node_modules` and excluded directories, visits at most 2000 directories and lists at most 10 notes.
The grant carries the repository, branch and worktree. The orchestrator session keeps a working set of up to 16 bound
roots, forgotten when the session is deleted. It grows only when `routing.repoParents` is set, from the accepted
grant's location and after the dispatch is registered; `branch=` alone still binds through declare-then-check but does
not grow it.

**Invalid route fields.** An invalid or duplicated `repo=` or `branch=`, or one that conflicts between route lines,
is an invalid declaration and refuses the dispatch with the note `<key>=<value> is not a valid repository name / branch
name: no work root. Fix the route line.` The same holds for a `root=` the route-line parser rejected (an invalid value, a
bare `root`, a duplicate or a conflicting one): the dispatch is refused with `root=<value> is not a valid absolute work root: no work root. Fix the route line.`
A refused dispatch fails the `task` call with `[router] role dispatch @<agent> refused: <note>`.

**Resume and the work root.** A resume of an exactly bound child keeps that child's work root. If its route line declares
another target (a `root=` that is neither the bound work root nor its worktree, another `repo=` name, another `branch=`,
or an invalid declaration), the resume is refused: `this child is bound to <work root> (repository <name>, branch
<branch>); a resume cannot change its work root: dispatch a new child`. A resume that declares nothing, or the bound
target, is unchanged. A route line is read from the first line of the prompt only: one placed after a copied header is
ignored (the copied header is stripped).

Branch names follow `git check-ref-format`, so `renovate/foo+bar` and `feat/ação` are valid. Names,
branches and paths echoed in refusals are quoted when they contain unsafe characters; an invalid branch shows as
`(unknown)`.

**Session in a subdirectory.** The work root stays the session directory when the bound worktree contains it and no
other git top level lies between them. A session in a worktree nested inside another (for example `.wt/feat` inside
main) is not kept.

**Read set.** A role may read, `glob` and `grep` in the work root, in the worktrees of the working set, and in
directories inside an admissible repository below the parents (checked with a synchronous `.git` probe, cached for 5
seconds). `external_directory` access to those directories is allowed in addition when the action is a read. Only paths
written fully qualified, or explicit search roots, reach the read set. A relative path, in any argument (`filePath`,
`path`, `file_path`, patch paths), or a pathless search is judged against the work root only and keeps the earlier
refusal. A repository in the read set needs a real `.git` (`HEAD` plus `objects` or `commondir`, or a gitdir file whose
target has `HEAD`); links are refused, a gitdir target is checked for network paths after realpath, and `HEAD` is read
only from a regular file of at most 4 KiB. `repoExclude` applies to every ancestor, and `.git` internals are never read
outside the work root: `read`, `glob` and `grep` still never open `.git` files there, while `router_git_*` read history
through hardened git, now also in another repository of the read set with `root` (see below). A read outside the work
root but inside the read set is annotated:

```text
[router: read from lib-b (main) at D:\git\lib-b — read-only in this dispatch]
```

**Edit refusals.** Edits stay in the work root. An edit elsewhere in the read set is refused with a message that says
where the path lives and what to do:

- same repository, other worktree: `edit: <path> is in worktree <wt> (repository <name>, branch <b>); this dispatch
  edits only in <W> (branch <wb>). The same file in your work root is <W>\<rel>.`
- another admitted repository: `edit: <path> is in repository <name> (branch <b>), which this dispatch may read but
  not edit. Finish the <W name> part and return NEED MORE: naming the <name> change; it needs a dispatch with
  repo=<name>.`

Any other path outside the read set keeps the earlier text (`read: <path> is outside this dispatch's work root <root>
(use an absolute path inside it)`). On Windows, a path written with an 8.3 short name (`PROGRA~1`) stays refused, and
so does every relative path when the session directory is spelled that way; the text says why instead. When the long
form lies in the work root it is named: `read: <path> uses an 8.3 short name; use the long path <long> (8.3 spellings
are refused)`; otherwise `read: <path> uses an 8.3 short name; 8.3 spellings are refused (use the absolute long
path)`. For a relative path, `<path> is relative to the session directory <dir>, which uses an 8.3 short name` takes
the place of `<path> uses an 8.3 short name`. The long path is looked up for the message only and never allows the
call. The worktree re-checks and `router_git_*` check against the binding's repository;
a `router_git_*` call with `root` checks against the repository it names.
A host `ask` for `external_directory` inside the work root or the read set is lifted to `allow` for an exactly bound
session when cross-repo is in use; a deny is never changed, and the session's own tool-output directory is never
lifted.

**`router_git_*` in other repositories.** A role agent reads the history of another repository of its read set by
passing `root` to a `router_git_*` tool: the absolute top-level path of a repository in the read set, or its name below
`routing.repoParents`. A name has the `repo=` semantics (a repository name, or the directory name of one of its linked
worktrees), with no branch argument: a name that matches several repositories, or a repository with several worktrees,
is refused and the paths to pass are listed. `root` is for role agents only, with an exact binding and `read`, `glob` or
`grep` in the grant. The argument is registered only on OpenCode v2 in roles mode when `routing.repoParents` is
non-empty at start; the tool map is fixed at start, so a restart is needed after adding parents. `root` equal to the
work root behaves as no `root`. Otherwise the tool runs in the admitted worktree with the same hardened git, read-only
(it never refreshes the index), and its output starts with the provenance line
`[router: read from <name> (<branch>) at <worktree> — read-only in this dispatch]`. Refusals start with
`[router_git] error: refused: ` and nothing runs; the reason names the value as `root=<value>`:

- not a role session (a tier agent or the orchestrator): `root is only for role agents (roles mode); this session
  inspects its own repository: omit root`; no exact binding: the I9 refusal of the tool; `router_git` without a local
  read action: `root reads another repository and needs read, glob or grep in this dispatch's grant (<actions>);
  router_git alone stays in the work root`; parents emptied by a reload after start: `root needs routing.repoParents
  (cross-repo is not configured); nothing ran`.
- the text, before any filesystem call: `has leading or trailing whitespace`, `is longer than 4096 characters`, an
  invalid path or name, or `names a .git directory`, each followed by `; pass the absolute top level of a repository or
  its name`.
- inside the work root: `root=<value> is inside your work root <W>; omit root and pass path=<rel>`.
- outside the read set, on the text alone (a junction from outside the parents is refused without being resolved):
  `root=<value> is outside this dispatch's read set (the work root, the session's repositories and the repositories
  below <parents>); nothing ran`; after `realpath`: `root=<value> resolves to <path>, outside this dispatch's read set;
  nothing ran`, or `root=<value> is not a directory; nothing ran`.
- below a repository's top level: `root=<value> is inside the repository at <top>; pass root=<top> and path=<rel>`.
- admission (depth, `repoExclude`, working set) refuses: its reason, with `; nothing ran.` in place of `: no work
  root.`; an absolute path in it outside the read set is shown as `<outside the read set>`. A worktree that admits
  as another path: `root=<value>: the admitted worktree <worktree> resolves to <path>; nothing ran`.
- a name: `root=<name> matches no repository below routing.repoParents (searched <parents>); nothing ran` (followed by
  `. The search stopped after 2000 directories` when the lookup was capped); `root=<name> matches <n> repositories:
  <paths>; nothing ran. Pass root as one of these absolute paths`; `root=<name> has <n> worktrees: <path> → <branch>;
  …; nothing ran. Pass root as one of these absolute paths`.
- the call's deadline or abort: `resolving the repository timed out; nothing ran`, `resolving the repository was
  aborted; nothing ran`; an unexpected failure fails closed with `resolving the repository failed; nothing ran`.

On OpenCode v1, in tiers mode or without parents at start the argument does not exist.

**Verification perimeter.** The perimeter is planned for every routed role dispatch with a work root when
`routing.repoParents` is set, even without `repo=`, and also when the grant has a cross-repo location or the session
working set holds other roots. It is the work root's repository, the working-set worktrees, and the admitted
repositories the work root links to through `node_modules` (store links excluded) or declares a dependency on outside
`node_modules` (a `file:` spec, tsconfig `references`, a Python editable install, a Go `replace`; read as text and never
pinned, see [Dependencies outside node_modules](./VERIFICATION.md#dependencies-outside-node_modules)), at most 16 (roots
past the cap are kept as unobserved), snapshotted at dispatch and at the gate. Links are de-duplicated by repository top level, found by
walking up to `.git` with no git call. Repositories are admitted (depth, `repoExclude`, working set) before any git
runs, and snapshotted with hardened git that keeps the inherited core settings (`autocrlf`, `eol`, `safecrlf`,
`longpaths`, `quotepath`) unless the repository sets them. A link or edge target that is not admitted is named `(not
admitted)` (at most 8 edge targets), never refused; one that could not be snapshotted is named `(not observed)`. A pending snapshot of another repository is
discarded when an unattributable writer runs, not only when it writes an overlapping directory, and that repository is
then "could not be observed". A planning failure fails closed, with a placeholder root "the verification perimeter
could not be planned…". When a root in the perimeter changed, or could not be observed, while the producer ran a tool
that can write anywhere, the result is unverifiable (for a sibling worktree of the work root's own repository the
reason suggests `branch=` instead of `repo=`): `the repository <name> at <root> also changed during the dispatch, and the
producer ran <tools>; a write there cannot be attributed, so the checks in <W> do not cover it. Dispatch that work with
repo=<name>, or verify it there.` (`could not be observed during the dispatch` for a missing snapshot). A pass with
more than one root shows its scope as a note, `verified scope: <W> (<branch> @ <head7>); also observed: …`; a changed
repository without writers is marked `changed during the dispatch`. A dispatch whose I4 already refuses at return (the
unattributable-writer case above) is not deferred: it is verified at once, before the return.

**Deferred verification across repositories.** A role dispatch with a perimeter, or with per-check `cwd=`/`scope=`, may
be deferred (`VERIFY:deferred`, the default; OpenCode v2). At return the router freezes the perimeter (the statuses for
I4 and I8, the working-set roots, the observed link and edge targets (those the producer added during the dispatch
included), the check placements and the link pins). The I4 window is the dispatch and is never decided again;
`router_verify` discovers consumers over the frozen working-set roots (through `node_modules` links and declared edges)
and observes the link and edge targets again (a changed one turns a pass UNVERIFIED; an unobservable one leaves a
would-be pass not judged and the handle open for another `router_verify`; a dependency the
producer removed during the dispatch is skipped unless the work root declares it again). The dispatch is verified at
once, not deferred, when I4 already refuses at return, when a linked repository could not be observed within the
deferral bound, when a dependency added during the dispatch could not be observed or more were added than the perimeter
has room for, and when a placement or a v2 tier per-check `cwd=` is refused (a refusal never reaches the deferred finish). Details are in
[Deferred verification across repositories](./VERIFICATION.md#deferred-verification-across-repositories).

- **With `routing.repoParents` set**, role dispatches are deferred by default where they used to be synchronous. A
  "continue and finish" resume of a deferred attempt therefore finds an attempt that was never gated (see "What a resume
  keeps"), and the detection is no longer `deterministic` for its change-set checks.

- **Checks in other repositories.** A check may run in another repository of the read set with `cwd=` and `scope=full`
  (`check: testsPass cwd="D:\git\app-a" scope=full`); the change is still captured in the work root. Syntax, refusals
  and the consumer caveat are in [Checks in other repositories](./VERIFICATION.md#checks-in-other-repositories). A
  `testsPass` in a consumer of the work root may use `scope=affected` instead: it runs `vitest related` (vitest 5 only)
  across the link, and any doubt is unverifiable; see
  [A consumer check with scope=affected](./VERIFICATION.md#a-consumer-check-with-scopeaffected).

**Limits.**

- A worktree outside the parents and the trusted executor slots root (for example under `%TEMP%`) is admitted by rule
  2, but the registered policy ends in
  a catch-all `deny` that the hook-level allow cannot override, so it still needs a `routing.workRoots` glob in long
  form or a restart; the same holds for a worktree of the session repository created after registration outside the
  trusted slots root. Creating worktrees below a parent or using executor slots avoids this.
- Changing `routing.repoParents` needs a restart.
- The role header is built only for a routed role dispatch (not for a delegate's) and names the work root and location
  the router bound; a role still cannot read or write outside its grant.

The rest of the design is in [the cross-repo design](./design/cross-repo.md).

### Repositories outside routing.repoParents

A repository outside `routing.repoParents` becomes a work root for role dispatches only after a human approved it with
`/router approve` (OpenCode v2, roles mode, owner decision D29). The flow:

1. A role dispatch names the repository with `root=<path>` and admission refuses it. When the refused candidate is one
   a human could approve, the router asks git about it (never the dispatch text) and appends to the refusal:
   `<path> is a git repository outside routing.repoParents (origin <origin>, branch <branch> at <head7>). Only the user
   can approve it: ask the user to run /router approve <path>, then dispatch again.` A detached HEAD reads `detached at
   <head7>`, and a path with spaces is quoted in the command. When the candidate cannot be approved, the note says why
   instead: `No approval can be requested for <path>: it <problem>.` When git does not answer within 8 seconds, the
   refusal stays as it is.
2. The human types `/router approve <path>` (quote a path with spaces: `/router approve "D:\my repo"`). The router
   inspects the path again, from git, and shows the identity it stored:

   ```text
   Approved repository D:\other\lib-c
     origin:  https://github.com/acme/lib-c.git
     branch:  main @ 3f2c1a9b4d5e
     roots:   1 root commit
     expires: 2026-10-26 (14 days after its last use; at the latest 2027-01-10)
   Stored in C:\Users\me\.config\opencode\opencode-model-router.repo-approvals.json.
   ```

3. The router reloads the role agents, so that their directory permission covers the repository, and adds
   `Role agents reloaded; dispatch again with root=<path>.`
4. The orchestrator dispatches again with `root=<path>`.

An approved repository works through `root=` only (scope OD-P4-2 (a)): the `root=` text must equal the approved path
before any filesystem call, and a different spelling that resolves to it is refused with a note that names the approved
path. `repo=<name>` does not look outside the parents. Once bound, the repository joins the working set and the read
set, `router_git_* root` works on it, and its linked worktrees are admitted by rule 2 through the working set (see
Limits below for the host's side). Registration gives each approved repository a `<path>\*` `external_directory` allow
pattern on the local roles, only while `routing.repoParents` is non-empty, the approval has not expired and is not
excluded by its text, the path still resolves to itself, and it passes the work-root checks.

**What is checked.** What the human sees and what gets stored come from git at approve time, never from the dispatch
text or the refusal note. `/router approve` refuses with `Not approved: <path> <reason>.` and `Nothing was stored.`
(the first three checks run before any git call):

- a path that fails the work-root text checks, or does not resolve to an existing directory;
- a path excluded by `routing.repoExclude`, as typed or resolved: `repoExclude` wins over an approval;
- a protected location, as typed or resolved: a drive or filesystem root, the user profile or an ancestor of it, and
  the OpenCode config directory (also `$XDG_CONFIG_HOME/opencode` and `OPENCODE_CONFIG_DIR`), the directory of the
  config file named by `OPENCODE_CONFIG`, `~/.opencode`, the OpenCode data, state and cache directories, the plugin
  install directory and the approvals store directory (each equal, an ancestor, or inside);
- anything but the main worktree of a repository: `<path>\.git` must be a local directory (not a link, not a `.git`
  file of a linked worktree, a submodule or a separate git dir), the path must be the git top level, and the git common
  directory must be its own `.git`. These refusals end with `; approve the main worktree`.

A repository below `routing.repoParents` needs no approval: `No approval needed: <path> is inside routing.repoParents
(<parent>); dispatch with root=<path>.` A repository that is or contains a parent is refused: `Not approved: <path>
is routing.repoParents entry <parent>; a repository that is or contains a parent cannot be approved.` (or `contains
routing.repoParents entry <parent>`); registration also skips a stored approval that is or contains a parent (text or
canonical form). One below a parent but deeper than `routing.repoDepth` is refused too: `No approval applies: <path>
is below <parent> but deeper than routing.repoDepth (<n>); the router refuses it with or without an approval.` Each of
these ends with `Nothing was stored.` The stored identity is the canonical path, the git common directory and the
root commits (`git rev-list --max-parents=0 HEAD`); the origin (credentials stripped) and the branch are shown but are
not part of the identity. The identity is checked again with git at every use: an entry whose path no longer resolves
to itself, whose common directory changed, or whose root commits differ no longer admits anything.

**The commands.** `/router` lists them only where they run:

```text
- `/router approve <path>` — approve a repository outside `routing.repoParents` for role dispatches with `root=<path>` (identity from git; quote a path with spaces)
- `/router repos` — list the approved repositories, their last use and expiry
- `/router revoke <path>` — remove an approval and drop the repository from every working set
```

They run only on OpenCode v2, in roles mode, with `routing.repoParents` non-empty, and only when typed by the human in a
top-level session: not a role session, not a known child of a dispatch, and a session the host reports without a
parent (a failed lookup refuses). Anywhere else `approve`, `repos` and `revoke` are not commands, and `/router` shows its
usual output. Only `approve` and `revoke` add or remove approvals (a binding through one only moves its last use); no
tool call, route-line field, dispatch text or project-layer key can create, extend or widen one.

- `/router repos` reads the store only (no git) and lists each entry with its origin, `approved:`, `last used:` and
  `expires:` times, marked `[expired]` or `[excluded by routing.repoExclude (<pattern>)]` where that applies.
- `/router revoke <path>` removes the entry (named by its text or its realpath), drops the repository from every
  working set and says so: `Revoked the approval of <path>.`, then `It was not in any working set.` or `Removed from the
  working sets (<n> bindings).`, then `A new dispatch with root=<path> is refused.` The role agents are then reloaded:
  `Role agents reloaded; root=<path> is no longer allowed.`

**Reload and restart.** After an `approve` or `revoke` that wrote the store, the v2 command adapter reloads the role
agents before it sends the text on, so the host's directory permission follows the store. When the reload fails, the
added line names the error and falls back to a restart: `The role agents could not be reloaded (<error>). Restart
OpenCode to use it.` after an approval, and `The role agents could not be reloaded (<error>). The router refuses
root=<path> now; restart OpenCode to remove its directory permission from the role agents.` after a revocation.
After a revocation or expiry, a child bound through the approval stops working in it (a store read, no git): an exact
resume, `router_run` and `router_git_*` refuse with `approval for <path> was revoked or expired: no work root. Only the
user can approve it again (/router approve <path>).` (a resume's note starts `resume refused: `).

**Expiry.** An approval expires `routing.repoApprovalDays` days (global only, 1–90, default 14) after its last use, and
90 days after it was approved at the latest, whatever its use. Each binding through an approval records the use (at
most one write per hour per repository). An expired entry admits nothing; approve it again to renew it. Expiry or a
lost identity takes effect at the next binding, when the stale entry is also dropped from the working set.

**The store.** The approvals live in `opencode-model-router.repo-approvals.json` next to the router state file
(`~/.config/opencode/`); its format is in [the configuration reference](./CONFIG_REFERENCE.md#roles-delegation-84). A file
that is not valid as a whole means no approvals (fail closed) and one notice; `/router repos` then says `The approvals
file <file> is invalid (<reason>); no approvals apply until it is fixed or removed.`, and `approve` and `revoke` refuse.

**Limits.**

- Worktrees of an approved repository outside its main tree are admitted by rule 2 once the repository is bound, but
  the host's directory permission covers only `<path>\*`, so they still need a `routing.workRoots` glob or a restart
   (Q7), as for any worktree outside the parents and the trusted executor slots root.
- The root commits change on an orphan-branch checkout, a deepened shallow clone or rewritten history; the approval is
  then lost and must be given again.
- At most 32 approvals and 256 KiB. Two OpenCode instances writing the store at the same time can lose one write; the
  command reads the file back and reports it.
- An approval that expires mid-session can still be read through the working set until the next dispatch of that
  session.

**Accepted residuals.**

- Code with host API access (`session.command`) or with a shell can approve: `router_run` in the work root runs
  repository code, so it can write the store.
- A human can approve a hostile clone; the command shows the origin, branch and root commits so the human can check.
- The host's `<path>\*` pattern is wider than admission and lingers after an expiry until the next reload of the role
  agents or a restart; the router's hook still narrows access in the meantime, as for `routing.workRoots`.

**OpenCode v1, tiers mode, no parents.** The feature is inert on OpenCode v1, in tiers mode and in roles mode without
`routing.repoParents`: `/router approve <path>` shows the usual `/router` output byte for byte, there is no store I/O
and no git call for approvals, and no approval admits anything. On v1, `routing.repoApprovalDays` gets at most the
existing one-time notice (see [OpenCode v1 fallback](#opencode-v1-fallback)).

## Tier floor

The window of a role dispatch is `[floor, ceiling]`:

- floor = max(the role's range floor, the authority floor below, `enforcement.escalate.floorTier`, the child's running
  tier on a resume, a raise the router recorded after a verification FAIL of this child);
- ceiling = the role's range ceiling; when the floor is above it, the floor wins and the range widens upward only
  (when the role has no budget for the tier it then runs on, the dispatch gets max(the role's budget for its ceiling
  tier, 25) calls, see [Budgets](#budgets));
- risk and scope = max(classifier, route line): the route line can raise them, never lower them;
- a route-line `tier=` pin is honoured inside the window; below the floor it is lifted (reason `lift:authority` or
  `lift:floor`), above the ceiling it is clamped (`clamp:ceiling`).

**Strict floor (`routing.roleFloor: "strict"`, the default).**
`authorityFloor(grant, detection, risk, scope)` — the effective detection decides the column:

<!-- authority-floor-table -->
| Grant contains | `deterministic` | `grader` | `none` |
|---|---|---|---|
| no write (local, egress or exec only) | `fast` | `fast` | `fast` |
| write without exec | `fast` if risk `low` and scope `single`, else `medium` | `medium` | `medium`; `heavy` if risk `high` |
| write + exec | `medium` | `heavy` | `heavy` |

Write authority goes to the cheapest tier only behind checks the router runs itself in the dispatch's work root, and
edit + execution never runs on `fast`: an edit can change what a script does, so write + exec is treated like running
code the agent wrote. After a verification FAIL the router raises the child's floor for its next resume itself; the
orchestrator never sets `tier=` or `model` for that.

**Gated floor (`routing.roleFloor: "gated"`, OpenCode v2 only).** The bundled `tiers.json` can set this mode;
the global override can change it (the code default is `"strict"`). Project overrides cannot set it.
This table applies only when verification actually runs **at return**: enforcement is on, not bypassed,
`verify.require` is not `never`, the verification placement is allowed, verification is not deferred, and the
effective acceptance is not `none`. It also requires that the next tier above `medium` within the role's ceiling and
active tier order is `heavy`; a ceiling of `medium`, a missing tier, or an intermediate rung does not qualify.
Otherwise the strict table applies. Effective detection and risk are unchanged;
in particular, a criteria-only acceptance needs a route-line `d=grader` claim to count as `grader`.

<!-- authority-floor-gated-table -->
| Grant contains | `deterministic` | `grader` | `none` |
|---|---|---|---|
| no write (local, egress or exec only) | `fast` | `fast` | `fast` |
| write without exec | `fast` if risk `low` and scope `single`, else `medium` | `medium` | `medium`; `heavy` if risk `high` |
| write + exec | `medium` | `medium`; `heavy` if risk `high` | `heavy` |

Exactly one cell changes: write + exec with effective `grader` detection and risk below `high` has authority floor
`medium` instead of `heavy`. All other floors, including role ranges, configured floors and running tiers, still
apply; bounds reason `gated:authority` is recorded only when gating lowers the final floor compared with strict.
Deferred `testsPass` does not qualify. The FAIL → heavy safety net remains: a verification **FAIL** raises a child that
ran on `medium` to `heavy` on its next resume (`raise:verification-fail:heavy`). For gated children, **UNVERIFIABLE**
at return also records the same raise (including a grader timeout or error, an exhausted gate budget, or no fitting
criterion), even when the result is accepted with a caveat. Strict children's UNVERIFIABLE behaviour is unchanged;
incomplete returns do not escalate.
Tier-agent and delegate (non-role) paths stay strict. On OpenCode v1 the key is inert and uses the existing single
“roles delegation requires OpenCode v2; using tiers” notice.

**Slicing for cost.** The roles protocol tells the orchestrator to slice non-design implementation into one edit-only
implementer dispatch per coherent change (one concern, a few files). Use `class=implement needs=edit d=deterministic`
on the route line and an `[acceptance]` block with `check: testsPass` for each slice. With verification enabled but
deferred, this backs effective `grader` detection and a `medium` authority floor even at `high` risk; without the
`d=` claim, detection is `none` and high-risk edit-only work still gets `heavy`. Explicit `needs=edit` replaces text-inferred
needs; `class=implement` alone can retain shell words from the task, and `class=debug` always implies run authority,
even with `needs=edit`. Leave runs to the gate or the runner. If the slice must run commands, use `needs=edit,shell`,
keep `d=deterministic` and a machine check, and add `VERIFY:required`: when the router gates that check at return,
effective detection is `deterministic` and the authority floor is `medium` under either table, even at `high` risk.
Deferred `testsPass` alone does not make write + exec deterministic. Other floors can still raise the tier.

## Dynamic authority and the ladder

**Grant** = role max ∩ (base ∪ needs-derived actions ∪ actions widened on resume) for dynamic roles; the whole max for
fixed roles. It is enforced three times: the agent's registered max policy (host), the router's permission hook
narrowing each session to its dispatch grant and work root, and the router's context hook removing non-granted tools
from that session's catalog. `router_run` and `router_git_*` check the binding themselves, because no permission hook
fires for plugin tools.

**Binding.** Each fresh role dispatch carries a router-made nonce: the description ends with ` [nonce <n>]` and the
prompt's last line is `OMR_NONCE=<n>`. The child is bound to its dispatch at its first context build. A binding is
**exact** only through that nonce; a missing, foreign or conflicting nonce makes it **unknown**: role max ∩ local
actions, no `router_run`, no `external_directory`, a note telling the child that authority is not widened for it
("… authority is not widened for it: dispatch a fresh task"), a `note:binding:unknown` annotation row and the advisor
finding `role-binding-unknown`. Ambiguity never widens authority: dispatch a fresh task instead of resuming.
Errors fail closed: a context-hook error leaves the role child an empty tool catalog, a permission-hook error denies.

On OpenCode v2, a resume of a **stale role child** whose nonce is unregistered or retired in this process (for example
after a restart, or once its dispatch has finished) is refused before a new attempt starts: it would run unbound, with local actions only and no work
root. Dispatch a fresh task with the same prompt and route line; do not resume that session. This also checks up to
four literal resume targets in Code Mode `execute`. Exact bindings, other unknown-binding causes, plan children,
live attempts and journaled dispatches awaiting recovery are not refused by this check. A failed host lookup warns
and leaves the resume unchanged. `routing.orphans.resume: "allow"` skips the early check and keeps the old behaviour;
the default is `"refuse"`.

**The ladder** (dynamic roles only):

1. The child calls `router_request_authority({ actions, reason })`.
2. Inside the role max the request is recorded and the child is told to stop with `ESCALATE: authority`. Outside the
   max it is refused, naming the role that has the action (`researcher` for egress, …); fixed roles, `execute`, raw
   shell, and `router_run` or `edit` without a work root bound to the dispatch are refused too.
3. The router annotates the parent's `subagent` result with resume guidance.
4. The orchestrator resumes the **same** `sessionID`. The grant widens only for an **exact** binding (an unknown one
   drops the request with the notice "authority request not applied: binding unknown: dispatch a fresh task.") and
   only when the resuming session is the dispatch's parent, the session the request was escalated to (any other
   resuming session drops it; a delegate's resume never applies it and leaves it for that parent). The floor is then
   recomputed — the per-call model may rise — and the decision row records the widening.

**What a resume keeps.** A resume prompt ("continue and finish") is not the task, so a resume of a role child is
decided on the facts of the dispatch it resumes: its class, confidence and needs (plus the resume's own needs), with
risk and scope the max of that dispatch's and the resume's own (raise-only). A resume that names no `[acceptance]`
block carries the dispatch's block, its `VERIFY:` lines (unless the resume names its own) and its `d=` claim (note
`acceptance carried from the resumed dispatch`); a resume with a new block replaces them. A carried block is checked
when the resume returns — a carried resume is never deferred — and judged on the child's cumulative changes since the
attempt that introduced the block. When that attempt was never gated (its verification was deferred, say), the
cumulative changes are unknown: the block's change-set checks (`testsPass`, `lintClean`) are unverifiable and cannot
back a `deterministic` detection.

## Budgets

| Item | Value |
|---|---|
| Role dispatch total | the role's budget for the routed tier (table above); `budget=<n>` on the route line raises it, never above 2 ×; a resume without `budget=` keeps the child's previous `budget=` (applied to the resume's own tier), one with `budget=` takes its own |
| Routed tier outside the role's range | when a floor (`enforcement.escalate.floorTier`, a running rung, the authority floor) lifts the dispatch above the role's ceiling, and when the role has no budget for that tier, the dispatch gets max(the role's budget for its ceiling tier, 25) calls — never less than the role on its ceiling, nor less than a tier agent (raised by `budget=` up to 2 ×) |
| Cumulative ceiling across resumes | 3 × the largest round budget the child had (total × 3 on the first round; a later round with a smaller budget never shrinks it) |
| Refused calls | not charged to the budget, not recorded as executed by the repeat check; a round is stopped for refusals once it has min(budget, `REFUSAL_CAP` = 10) of them and executed + refused calls reach the budget. Role-authority refusals and structured host permission denials count as refused calls too, in `advisory` mode as well (`advisory` never stops) |
| Host `steps` of a role agent | 2 × max(top role budget, 25) + `REFUSAL_CAP` + 5 (95 or 255 for the shipped roles) |
| Tier agents (`fast`, `medium`, `heavy`) | unchanged: 25 calls, cumulative × 3 |

Reader roles are never denied for "non-producing" reads; producer roles keep the read/draft guard. `CAP:N` (or
`CAP:none` with a `reason:` line) changes only the read-only call counter, and a role dispatch has a read-only call cap
only when it carries `CAP:N` or `CAP:none` (or when a `subagentTiers` entry maps the role's name to a tier, see
[Migration](#migration-from-subagenttiers-and-agents)); without one, only the total budget above bounds it.

**Budgets stop a child only in `enforced` mode.** The router's guard enforces total role budgets only
when the effective `enforcement.mode` is `enforced`; numeric read-only caps are advisory banners, not hard stops.
In `advisory` mode (the shipped default) it only warns: the child
is never stopped by the router, and only the host's own `steps` limit (above) ends a run that goes on. A child that
is out of budget (or of refusals) in `advisory` mode and returns `NEED MORE: budget` is still a budget stop: the
router records a `budget` signal and the parent's result gets the `[router budget]` note. In `off` mode the guard does
nothing.

**Exhaustion is not failure.** When the budget runs out the child is told to return `NEED MORE: budget` with a
progress summary, and the parent's result gets a note starting with `[router budget]` (also when the host's step limit
or a context overflow stopped the child). Resume the **same** `sessionID` with "continue and finish"; the router keeps
the child's tier and a resumed round takes its own budget. Budget exhaustion is recorded as a `budget` signal with no
tier penalty.

### Continuing a budget stop

`routing.continuation.budget` is `"off"` by default and OpenCode v2 only. With `"once"`, a role child that stops on its
budget is continued by the router once, before the parent gets its verdict, instead of leaving the parent to resume the
same `sessionID` itself. With `"off"` nothing changes: the verdict carries the `[router budget]` note and the parent resumes
the child, as above.

A dispatch is continued when all of these hold:

- It is a role dispatch of a root session whose result is **held** for verification: the verification is required and
  the router reserved a hold when the host acknowledged the dispatch as running (see
  [Required verification in the background](./VERIFICATION.md#required-verification-in-the-background)). A dispatch that
  is not held, such as one whose verification is deferred (the default for a DoD with `testsPass`), is not continued:
  its result reaches the parent as it is, and the parent sees the child's `NEED MORE: budget` text and the note itself.
- Its agent is a role agent that is still enabled. Tier agents and plan-executor tasks are never continued.
- The child's final text claims `NEED MORE: budget` and the budget guard backs the claim: it tracked the child and the
  child's budget, refusals or read-only cap were used up in that round, the check that gives the verdict its
  `[router budget]` note. A child that only writes `NEED MORE: budget` is not continued.
- The dispatch was not continued before and is not one recovered after a restart.
- The parent has not been interrupted since the router acknowledged the dispatch, and the router recorded the model
  the child ran on.

The router then resumes the same child through its own runner, with its role agent and model, a new guard round
(its call count restarts; the cumulative ceiling does not) and a prompt of two lines: `continue and finish`, then a
request for one complete final report of the whole task, because the parent sees only that reply, not the earlier one.
When the dispatch had an `[acceptance]` block, its `VERIFY:` and `VERIFY_WAIT:` lines and then that block follow as
the prompt's last lines. The result stays held until that second round ends: the parent sees
the held placeholder for the report of each round and gets one verdict, in one of these ends:

| The second round | The parent gets |
|---|---|
| answers | The verdict on its text, through the same gate, with `[router] continued once after NEED MORE: budget`. Round 1's `[router budget]` note is dropped. |
| answers `NEED MORE: budget` again | The same verdict, with its own `[router budget]` note. There is no third round. |
| could not start: the host refused the resume, no model was recorded, or the parent was interrupted after the eligibility check | The ordinary verdict on round 1's text, with the `[router budget]` note once and `[router] not continued: <reason>`. |
| started and failed, or returned no text | An `UNVERIFIABLE` verdict on round 1's text followed by `[router] not verified: the dispatch ended failed`, with the `[router budget]` note once and `[router] continuation failed: <reason>`. |

A continuation that starts adds a `note:continuation:budget` annotation row to the dispatch's decision row (see
[Observability](#observability)); a refused resume adds none. How interrupts, a restart and the host's reports affect it
depends on the host: see [OpenCode v2](./OPENCODE_V2.md#continuing-a-budget-stop).

## Outcome signals

Positive evidence comes only from external verification (invariant I6); budget and authority events never count as
failures (I7).

**Only verdicts move the outcome store.** The outcome store the kernel reads is moved only by verdicts: the router's
deterministic verdicts (weight 1) and independent grader verdicts (weight 0.5). `run`, `incomplete` and `redispatch`
are routing statistics only: decision-log annotation rows that `routing:stats` reads, never an input of a routing
decision. Their weights below are the mass those rows carry in the statistics.

| Signal | Weight | When |
|---|---|---|
| `verdict` | 1 (pass or fail) | the router's deterministic checks (never an LLM grader) |
| `run` | 1 (success only) | the child's own `router_run` of every npm-script-form acceptance check in the current attempt (runs of an earlier attempt of the same child never count), the latest run of each exited 0 and started after the child's last edit (see below) |
| `grader` | 0.5 (pass or fail) | an independent LLM grader: tier ≥ the producer's tier **and** another model (see below) |
| `incomplete` | 0.5 (failure) | an explicit `NEED MORE` / `ESCALATE` return without an observed budget stop or authority request |
| `redispatch` | 0.5 (failure, on the earlier attempt) | the same task (compared over its TASK section) sent again to a higher tier within 30 minutes |
| `budget`, `authority` | 0 (recorded, no tier penalty) | an observed budget stop; an authority request |
| `DONE` alone | 0 (no signal) | self-report never moves evidence |

**The `run` signal matches npm-script-form checks only.** An acceptance check counts for it only when its command is
exactly `npm test` or `npm run <name>` (also `npm t`, `npm run-script <name>` and the `npm.cmd` spellings), with no
further arguments. It is matched by **`router_run` entry name**: the check `npm test` needs a run of the entry `test`,
`npm run <name>` a run of the entry `<name>`, whether that entry is a `package.json` script or a `routing.run.commands`
entry of the same name (a command named `test` counts for `npm test`; one named `test-files` never does). A dispatch
with no check of that form gets no `run` signal. A check of any other form (a file check, another command) is never
matched to a run, so a `run` signal never shows that such a check passed: that is the deterministic gate's `verdict`.
The child's edits must also have been observed. A dispatch where any acceptance check has its own `cwd=` (even a relative
one inside the work root) gets no run signal at all: such a check may not run in the work root, so no check of that
dispatch is credited.

**Graders weigh half, and only when independent.** When an LLM grader (not the deterministic checks) judges a role
dispatch, there is never a weight-1 `verdict` signal. An independent grader's pass or fail writes a verdict row that
moves the outcome store by 0.5 (not one full observation) and a `grader` signal row. A grader that is not independent
— below the producer's tier, on the same model, or not known to be independent — records nothing at all: no store
change, no verdict row, no signal row. A false refusal after an independent grader's pass takes back only that 0.5 and
adds one failure; after its failure it tops the failure up to one. Tier dispatches keep full-weight grader verdicts.

A return without a contract prefix gives no signal. For verification, a progress note (no contract marker, ending with
a first-person "I'll continue …") or a budget stop is `incomplete`: never accepted, no next tier, no evidence. Signals
are written as annotation rows of the decision log (`note:signal:<kind>:<pass|fail|none>`), which is why downgrading
below the release that introduced them is unsupported.

## Exploration

Off by default. `routing.exploration.rate` (global layer only, `0` by default, at most `0.2`; a larger or invalid
value falls back to `0` with a notice) lets `enforce` send a share of role dispatches to a **cheaper** rung on purpose,
so cheaper tiers can earn evidence. It runs only when the effective detection is `deterministic`
(`routing.exploration.requireDetection` is fixed), never on a pinned, resumed or high-risk dispatch, and only to a rung
at or above the floor and strictly below the static default. The draw is seeded by the decision id (replayable); rows
carry `explore` and `propensity` and the reason `explore`. It is the one documented exception to "never down". In
tiers mode the rate is always `0`.

**Exploration effectively never touches `implementer`, nor `general` with an `edit` grant.** Their grants hold `edit`,
and their tasks are mostly classed `implement`, `debug` or `other`, whose base risk is `medium`: with `edit` the
[authority floor](#tier-floor) is then `medium`, which is the static default of `implement` and `debug`, so no rung is
at or above the floor and strictly below the default. Class `other` has no static tier, so its default is the floor
itself. Only a dispatch whose floor sits below its class's static tier can be explored — for these roles, in
practice a `general` dispatch classed `review` whose grant holds no `edit`.

## `router_run`

`router_run({ script, args?, cwd, summary?, force? })` runs **one** allowlisted entry in the dispatch's work root and returns
its exit code. It never spawns a shell itself (fixed argv, `shell: false`).

- **Where it runs (`cwd`).** In the dispatch's work root, or in the top level of another **linked worktree of the
  same repository** (the same git common directory): for example a clean baseline worktree, to run the same test
  there and in the work root (an A/B check). There is no configuration key: it is part of roles mode. The `cwd` is
  matched as text against the repository's own `worktrees/<id>/gitdir` entries, read through the same hardened `.git`
  pointers as the git tools (no git process, never a link or a network or device path); only a match, or a `cwd`
  near the work root (no `..`; on its drive on Windows, below its parent elsewhere), is resolved, and the worktree must
  point back to its entry. A network or device `cwd` is refused before any filesystem call. Refused with
  `cwd is not this dispatch's work root (<root>)`: the main checkout, a directory below a worktree, a `..` spelling,
  a missing or deleted worktree, the work root's own tree (the worktree that holds a work root below its top level,
  or a worktree nested in the work root), and **every other repository, also one in the read set**
  (`routing.repoParents`, the working set): only worktrees of the same repository are in scope. Refused with their
  own answers:
  - `cwd is a locked worktree (<path>)`: `git worktree lock` reserves it (the executor's slots are locked);
  - `cwd is the orchestrator's checkout (<path>)`: the worktree that holds the directory OpenCode was started in, also
    when that is a linked worktree or a directory below one;
  - `cwd is the work root of another dispatch (<path>)`: the worktree is, holds or lies inside the work root of
    another dispatch the router holds, bound or pending, so another agent may be editing it. A bound dispatch's root
    stays blocked until its session is deleted (or its binding leaves the router's bounded cache), also after it
    finished. With worktrees nested inside the main checkout (for example `.worktrees/`), a live dispatch without
    `root=` is bound to the main checkout, which holds every nested worktree: nested siblings are refused while that
    dispatch lives. For an A/B baseline, add a fresh worktree that no dispatch uses
    (`git worktree add --detach <path> <commit>`) and run there;
  - `cwd is not an admissible work root (<path>): <why>`: it fails the work-root admission, checked from the
    directory OpenCode was started in: outside `routing.workRoots` (when set), not listed by that directory's
    `git worktree list --porcelain`, or (with `routing.repoParents`) refused by cross-repo admission, for example by
    `routing.repoExclude`. This admission is stricter than `root=`: a dispatch's `root=` does not apply
    `routing.workRoots`, so a worktree listed at start but outside them is a valid `root=` and still no sibling here.
    The admission matches git's recorded spelling of the worktree (a symlinked parent, an 8.3 name or a `subst` drive
    stay as git wrote them) and requires it to resolve to the worktree itself. It runs git (bounded) and comes last;
    the other checks above run again after it, so a dispatch bound to the worktree or a lock taken on it meanwhile
    still refuses the run.

  In a sibling worktree the run reads that worktree's own `package.json` and `.npmrc`, with the same allowlist and argument
  rules; path arguments stay inside that worktree (`names a path outside the cwd's worktree`); no executable comes
  from it or from the work root; and the answer starts with
  `[router_run] cwd: <path> (linked worktree of this dispatch's repository)` (an error answer keeps
  `[router_run] error: …` first and ends with that line). Lease checks (`routing.leases.run`) look at the `cwd` given.
  Runs in the work root answer exactly as before.
- **Entries.** A `package.json` script named in `routing.run.scripts` (exact names; default
  `["test", "typecheck", "lint", "build"]`), or a `routing.run.commands` entry; a command wins over a script of the
  same name. Scripts take no caller arguments. To run another script (say `test:unit`), list it by name or add a
  command entry such as `{ "argv": ["npm", "run", "test:unit"] }`.
  A script call with arguments is refused with the configured argument-taking commands and their patterns, commands
  running the same package script first: by default, `package.json scripts take no caller arguments; use script "test-files" (args: test/*, --maxWorkers=*)`.
  Retry as `router_run({ script: "test-files", args: ["test/unit/x.test.ts"], cwd })`. If no command takes arguments,
  the hint remains `declare a routing.run.commands entry with "args" for "test"`. The tool description lists up to
  five argument-taking commands at registration, with long patterns truncated; refusals use the current config.
- **Arguments.** Only for a command entry that declares `args`: each pattern is an exact string or a prefix ending in
  `*` (`test/*`); an option-like argument (leading `-`, `@` or `+`) matches only a pattern with the same leading
  character. Every argument must also match `^[A-Za-z0-9_./:=@+-]{1,200}$` (at most 50 arguments). Confinement always
  applies: an absolute, drive, UNC or URL path or a `..` segment is refused, and a **single-dash** argument (`-x…`)
  carrying any `/`, `\` or `..` is refused (short-option clusters such as `-br../x` hide a path); pass paths through a
  checked `--long=value` argument instead.
- **Executables.** Shells (`cmd`, `powershell`, `sh`, `bash`, `env`, …) are refused as a command's executable, and no
  executable is resolved from inside the repository. npm runs as `node <npm-cli.js>` from the Node install, limited to
  `run`, `run-script`, `test`, `start`, `stop` and `restart` with the flags `--silent`, `-s`, `--quiet`, `-q`,
  `--if-present`, and with `--script-shell=<absolute system shell>`, `--node-options=`, `--workspaces=false`,
  `--update-notifier=false`, `--logs-max=0`, `--userconfig` and `--globalconfig` on its command line.
- **`.npmrc` refusals.** A work-root `.npmrc` that sets `workspace`, `workspaces` or `include-workspace-root` (npm
  would run another package's scripts) or `globalconfig`, `userconfig` or `prefix` (it would move npm's config files)
  makes the run refuse. Other repository `.npmrc` settings (cache, registry, …) still apply to npm. The user's own
  `~/.npmrc` may set `globalconfig`, which outranks the command line (user-owned, outside every work root).
- **Script bodies are trusted repository content**, run by npm's script shell exactly as `npm run <name>` would,
  including the `pre<name>` / `post<name>` hooks npm runs with them. `router_run` pins which npm, node and shell run
  them; it does not and cannot make a script safe.
- **Environment.** Dropped: every `npm_*` variable, `NODE_OPTIONS`, `PREFIX` and credential-like names (`TOKEN`,
  `SECRET`, `API_KEY`, `ACCESS_KEY`, `PRIVATE_KEY`, `CREDENTIALS`, anything containing `PASSWORD` or `PASSWD` such as
  `PGPASSWORD`, `PWD` at the end or before a `_` such as `MYSQL_PWD`, … and known provider keys); the working-directory
  variables `PWD` and `OLDPWD` themselves are kept. There is no passthrough option: credential-like names are always
  stripped. Relative `PATH` entries are removed; `CI=1` is set. **What stays reachable:** the ssh-agent socket, git credential helpers
  and the OS keychain, cloud CLI caches in the home directory (`~/.aws`, `~/.config/gcloud`, `~/.azure`,
  `~/.docker/config.json`, …) and credentials carried by variables with other names. A script can use them as you can.
- **Bounds.** Timeout `routing.run.timeoutMs` (default 600000 ms) with a process-tree kill; output bounded to 64 KiB
  with a notice; best-effort redaction of URL userinfo and credential-like query parameters (not a secret scanner).
- **Failure summary (#108).** `summary: "failures"` (opt-in) is for an entry that runs a vitest npm script: a script
  entry, or an npm `run`/`run-script`/`test` command, whose `package.json` body is one `vitest` command. Its first
  word is `vitest`, and it has no `;`, `&`, `|`, `<`, `>`, backquote, `$(`, `#`, line break or trailing backslash, no
  `--` argument, no quote, backslash, `$`, `%` or `^` inside an option name, and no `--reporter` or `--outputFile` of
  its own. The router appends `--reporter=json --outputFile=<OS temp>/omr-run-<uuid>.json` to the script's arguments
  (after a `--` it adds when the entry has none), reads that report after the run and deletes it, also when the run
  times out or fails to start. The OS temp directory is read once per call; only a file of that name directly in it
  is read or deleted (the verification runner's report-path check), and a relative temp directory (`TEMP`, `TMP` or
  `TMPDIR`) is refused before anything runs. A report above 8 MiB is not read (its size is checked first). The answer
  is the status line, the counts, then the failing tests grouped by file (`FAIL <file>`, `× <suite> > <test>`, a file
  that fails without a failing test as `× (file error)`), each with the first block of its error message (at most 4
  lines). Names and paths from the report are shown on one line (control characters and line breaks become spaces,
  ANSI escapes are removed) with URL credentials redacted, like the raw output. It is at most 4096 bytes: failure
  names come first, then error blocks in order while they fit, and a last line gives the exact number of failures
  (and files) and error blocks left out. Without a usable report (vitest did not start, timed out before reporting,
  the report is too large or is not a vitest JSON report), or when the run fails although the report lists no
  failure, the answer gives the reason and the output's last lines instead. Any other entry, a caller or fixed
  `--reporter`, `--reporters`, `--outputFile` or `--output-file` argument, and a caller or extra fixed `--`, are
  refused before anything runs. Without `summary`, and for the plan executor's checks, nothing changes.
- **Repeated identical runs (#108).** A run always executes and feeds the `run` signal, but when its answer, with
  `; duration <x>` removed from the status line, is byte-identical to the last one the same call (entry, `args`,
  `summary` and the directory it ran in) got in full, the answer is the run's own status line (after the cwd line of
  a sibling worktree) followed by
  `[router_run] unchanged: the output is exactly that of your previous identical run in this session. Pass force: true to see it again.`
  A different exit code or output gives the full answer, and `force: true` always does. Otherwise the rules of
  **Repeated identical answers** under [Work roots](#work-roots) apply: only answers above 512 bytes, within 20
  completed tool calls of the full answer, until the session is compacted, reverted or deleted.

## Background dispatches

On OpenCode v2 the roles protocol carries a `Background dispatches` block, the same one the tiers protocol gets,
so a role orchestrator is told to:

- continue any independent work after dispatching background work, and end the turn when none remains (the router
  wakes it);
- never poll or sleep;
- treat a held result as unusable until its verdict, and never report a task done while dispatches are listed in
  flight;
- resolve a lease refusal by waiting for the holder, not by retrying.

The whole block, the lease rule included, is left out when `routing.background.mode` is `off` (leases are still
enforced; only the prompt line goes), and the lease rule alone when `routing.leases.mode` is `off`.

Whether a `subagent` call to a role agent runs in the background is decided per call by `routing.background.mode`
(`auto` by default, `model`, `off`) and `routing.background.minPredictedMs` (default `45000`); the rules, the held
results and the per-turn lists are in [OPENCODE_V2.md](OPENCODE_V2.md#background-dispatches). A role call that
needs required verification is backgrounded only where its result can be held. A role dispatch that `auto` does not
select with a thin outcome store gets no `background` key, so the host default applies; with `off` it is sent as
before (`background: false` for a role-routed call).

For execution of a written plan, see [the plan executor guide](EXECUTOR.md): `/plan` and `router_plan`, human approval,
isolated slots, [leases and safety invariants](EXECUTOR.md#safety-model), recovery and the
[owner checklist](EXECUTOR.md#owner-checklist-for-the-next-real-plan). It requires roles mode at start and enforced
leases; plain role dispatches do not become plan tasks merely by running in the background. The plan executor is
Windows, Linux and macOS only in this release: on platforms other than Windows, Linux and macOS `router_plan` and
`/plan` are not registered, and when roles mode at start with enforced leases and verification not `never` would
assemble it the router logs one notice per process, `plan executor requires Windows, Linux or macOS; router_plan and
/plan are not registered`.

## File leases

On OpenCode v2 every child session (a role dispatch or a tier dispatch) takes a lease on the files it writes, for as
long as it runs. Root orchestrator sessions take none: a root write is refused only while a child holds that file,
and a root read, search or run is never refused. `routing.leases.mode` (`enforce`, the default, or `off`) switches
the leases; `routing.leases.run` (`annotate`, the default, or `refuse`) sets what `router_run` does when its work root
has files under edit by another session. A lease covers the file in its checkout: a child in another linked worktree
of the repository may edit its own copy of the same path. A plan task's lease also refuses another plan task's edit of
that path in any worktree of the repository.

What a child sees while another session holds a lease (`<holder>` is `<role> "<description>" (session <id>)`):

| Access | Result |
| --- | --- |
| Write to a leased file | `[router] Refused: <path> is being edited by <holder>. Finish without that file, or return `NEED MORE: lease <path>`. Do not retry: the lease ends when that session ends.` |
| Read of a file under edit | `[router] Refused: <path> is under edit by <holder>. Finish without it, or return `NEED MORE: lease <path>`.` |
| Write whose target the router cannot name while a holder edits in that checkout (for a plan task: in any worktree of that repository) | `[router] Refused: this <tool> call names no file the router can check, and <holder> is editing files in this checkout. Pass the file path explicitly, or return `NEED MORE: lease <tree>`.` (a plan task's refusal says `in this repository`) |
| More files leased than the limit | `[router] Refused: too many files are leased (<limit>). Return `NEED MORE: lease <path>`.` |
| `glob` or `grep` listing files under edit | The listed files are removed and one line is added: `[router] <n> result(s) omitted: under edit by <holders>.` |
| `router_run` in a tree with files under edit | `annotate`: the result gets `[router] ran while <holder> edits <n> file(s); result may be contaminated`. `refuse`: `[router] Refused: router_run in <tree> while <holder> edits <n> file(s) there. Wait for that session to end, or return `NEED MORE: lease <tree>`.` |
| Root write to a file a child holds | `[router] Refused: <path> is being edited by <holder>. Wait for that session to end.` |

A refusal is final for that attempt: the lease ends when the holder's execution ends, is interrupted or fails, when
its session is deleted, or after the six-hour sweep, so a retry in the same turn fails the same way. The child either
finishes without the file or returns `NEED MORE: lease <path>`, and the orchestrator re-dispatches once the holder
is done. If the session kind cannot be determined the session is treated as a root, which never blocks the
orchestrator and never overrides a child's lease. A required verification that would run in a tree where a child is
editing waits for those leases to end (checked on release, with a five-second poll) up to its deadline, then runs
with the usual caveat; the producer's own task never makes its own check wait. A lease table that cannot identify its
holder makes writes fail closed and allows reads and runs with one warning.

A lease protects a file only while its holder runs: once the leases end, the files the child wrote are readable (this
is also why a held result's text is protected but the files behind it are not). On OpenCode v1 the leases are not
registered.

## Roles mode is decided at plugin start

Role agents, `router_run`, `router_plan`, `/plan`, `router_request_authority` and the work-root resolver are registered only when the plugin
**started** with `routing.delegation: "roles"`. Switching the override to `roles` while OpenCode runs logs once

> roles mode (OpenCode v2 only): routing.delegation is now `roles`, but this OpenCode instance started in tiers mode;
> restart OpenCode to register the role agents and tools (tiers mode stays active until then)

and registers nothing.
Switching back to `tiers` drops the role agents at the next agent build, but the role tools stay registered until the
next start: restart OpenCode after either switch.

## OpenCode v1 fallback

On OpenCode v1, `routing.delegation: "roles"`, `roleAgents`, `routing.exploration`, `routing.run` and
`routing.workRoots` are validated but **inert**, with one log line per process at plugin start:
`roles delegation requires OpenCode v2; using tiers`. No role agent, tool, hook or prompt change is registered; v1
keeps the tier model. `routing.background` and `routing.leases` are likewise OpenCode v2 only: v1 has no background
policy, held results or leases, and its protocol has no `Background dispatches` block.
`routing.orphans.resume` is also inert on v1: the existing single v2-only-features notice names the configured key
and **orphan cleanup**; no separate notice or resume check is added.
`routing.continuation.budget` is ignored on v1 as well, valid or not, with no notice of its own: the single
v2-only-features notice does not name it, an invalid value logs no warning and `/router` lists no notice for it.
OpenCode v1 itself is deprecated ([ADR 0009](./adr/0009-opencode-v1-sunset.md)): on v1 the plugin also logs, once per
process, `OpenCode v1 support ends in opencode-model-router 3.0.0; upgrade OpenCode with "opencode upgrade --major"
(https://anoma.ly/notes/opencode-2-0)`; 3.0.0 removes v1 support, and the 2.x line gets security fixes only, until
2027-03-31.

## Migration from `subagentTiers` and `agents`

- **`subagentTiers.explore`.** In roles mode a dispatch of the host's `explore` goes to `explorer`, whose tier the
  router picks; remove the mapping. A `subagentTiers` entry for a role name (say `"explorer": "fast"`) gives that
  role's children the mapped tier's default read-only call cap (`tierCaps`, else 8 / 5 / 3 for `fast` / `medium` /
  `heavy`) and, for `fast`, the trivial-dispatch bypass (a trivial dispatch runs `enforced` as `advisory`); remove it.
- **#81 `agents` with a role name** (`runner`, `reviewer`, `researcher`, …). In roles mode an entry that passes the
  separation rule **replaces** the shipped role of that name (notice
  `agents.<name> replaces the shipped role agent <name> in roles mode`); one that fails it (for example `read` with
  `webfetch`) is dropped with a notice and the advisor finding `role-separation`, and the shipped role stays. Remove
  such entries to use the shipped roles. In tiers mode and on v1 they behave exactly as before.
- **Example** (the owner migration of this release): add `"delegation": "roles"` and `"workRoots"` to `routing`
  (keeping `engine`, `profile`, `margin`), remove `subagentTiers.explore`, remove the custom `agents` `runner`,
  `reviewer` and `researcher`, keep `routing.exploration` unset (`0`).
- **Kill switch.** Restore the previous override file (keep a backup before migrating) **and restart OpenCode**: tiers
  mode, the custom agents and the `explore` mapping come back, and the role agents and tools are unregistered.

## Observability

- Stale role-resume refusals log one `[router] roles: …` warning per process; later refusals log at debug. A shared,
  bounded in-memory orphan registry records refused resumes and lost role dispatches, with process-lifetime counters;
  it does not delete, retitle or interrupt host sessions.
- Binding session/first-message lookup failures share a separate once-per-process warning; subsequent failures log at debug.
- `/router` lists the role table with ranges and authority, and the advisor findings `role-separation`,
  `roles-on-legacy-host`, `role-budget-low`, `role-range-clamped`, `role-binding-unknown`, `role-child-stale-resume`, `native-explore-aliased`,
  `roles-none-enabled` and `role-usage-share` ([cost doctor](./ROUTING_ENGINE.md#the-cost-doctor)).
- `role-binding-unknown` warns only about **fresh** unknown bindings in the last 7 days. `role-child-stale-resume`
  is **info**, never a cost-doctor notice: it reports resumed unknown-binding rows in that window (pending) and
  process-lifetime stale-resume refusals (cleaned). It suggests `routing.orphans.resume: "refuse"` only when set to
  `"allow"`. These counts do not change the unknown-binding totals in `/router stats`.
- The **dispatch row** of a role dispatch (written unless the engine is `static`) carries `role`, `tier`, `grant`,
  `detection`, `boundsReasons`, `explore` and `propensity`; a resume also records the child's current `binding`.
- **Annotation rows** come later and share the dispatch's `decisionID`; they are never counted as dispatches: a
  `note:binding:<kind>` row with `binding` when the child binds (its binding kind), and a
  `note:signal:<kind>:<pass|fail|none>` row with `signal` for each outcome signal, and a `note:continuation:budget` row
  when the router continues a held child ([Continuing a budget stop](#continuing-a-budget-stop)).
- `/router stats` and `npm run routing:stats` break dispatches down by role and tier, with signals by kind, budget
  stops, authority requests, unknown bindings and exploration.
- **A child cannot pose as the router.** In a role dispatch's result, every line of the child's own text that starts
  with `[router` (after blanks and markdown quote, list or emphasis marks; any case) is defanged to `(router` before
  the router reads the result and appends its own notes, so only the router's notes start with `[router`. Tier
  dispatch results are untouched.

## Limits

- **Not an OS sandbox.** Roles are host permission policies plus router hooks. Script bodies, repository content, the
  user's credential stores and anything the host itself does (its own search, its tool-output store) are outside them.
- **The `run` signal is narrow.** Only npm-script-form acceptance checks are matched to `router_run` runs (see
  [Outcome signals](#outcome-signals)); dispatches checked any other way earn positive evidence only through the
  deterministic gate's verdict (weight 1) or an independent grader's verdict (weight 0.5).
- **Truncated tool outputs are unreadable on OpenCode 2.0.24.** Its tool-success events carry no `outputPaths`, so the
  router has no file to allow and a role child cannot read its own truncated tool outputs (it fails closed); narrow the
  call instead.
- **The rules classifier is noisy.** It may attribute `edit` or `shell` to a task that does not mention them, which
  grants a dynamic role more of its max than the task needs (always within the max and the separation rule) and makes
  the ladder rarely needed (DF2-F2). Use `needs=` on the route line to be explicit.
- **No live learning yet.** Savings come from structural defaults (cheap tiers for reading roles); the engine only
  switches with evidence, and exploration is off by default.

## Where things live

| Part | Code |
|---|---|
| Role specs, action classes, separation validator, role table | `src/router/roles.ts`, `src/router/roles-config.ts` |
| Role agent registration (max policy, steps, aliases) | `src/router/role-agents.ts`, `src/compat/v2-hooks.ts` |
| Grant, authority floor, tier window | `src/routing/roles/policy.ts` |
| Binding and the authority ladder | `src/routing/roles/binding.ts`, `src/routing/roles/authority.ts` |
| Role dispatch path, work root resolution | `src/routing/wire/dispatch.ts`, `src/routing/roles/work-root.ts` |
| Acceptance checks in the work root (gate refusal of a foreign `cwd:`) | `src/verify/gate.ts` |
| Role ladders, `decideRole`, exploration | `src/routing/engine/ladders.ts`, `src/routing/engine/kernel.ts` |
| Guard profiles and budgets | `src/router/guard-profile.ts`, `src/guard/` |
| `router_run` | `src/router/run-tools.ts` |
| Outcome signals | `src/routing/outcomes/signals.ts` |
| Roles protocol | `src/router/protocol.ts` |
