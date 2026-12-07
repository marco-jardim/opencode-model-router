# ADR 0008 — Per-Dispatch Model Selection for Opted-In Custom Subagents

> **Status:** Accepted **Date:** 2026-12-07 **Wave/Phase:** Custom-agent model routing (#168), design
> **Supersedes:** none **Depends on:** ADR 0004 (delegation depth guard: unchanged, never raised), ADR 0005 (cost-aware routing engine: classifier, kernel, A30 resumes, A34 never-down, outcome store), ADR 0006 (role × tier × assurance: tier windows, the always-set model of I2, the grader weighting of D10)
> **Deciders:** owner (Marco Jardim); the direction was agreed on #168 before this record
> **Spikes:** [`../qa/role-tier/spikes.md`](../qa/role-tier/spikes.md) S1 and S13 (test `test/smoke/role-spikes.smoke.test.ts`; S13 added in `fabcaf72`) **User guide:** a `customAgents` section of [`../CONFIG_REFERENCE.md`](../CONFIG_REFERENCE.md), written with the implementation
> **Issue:** [#168](https://github.com/marco-jardim/opencode-model-router/issues/168)

## Context

Users define their own subagents in OpenCode's `agents/` directory (or `opencode.json`), each with its own prompt,
permissions, skills and MCP servers: a `security-reviewer`, a `db-migrator`, a `docs-writer`. Such an agent has its
specialization fixed, but the work given to it is not: a one-line lookup and a cross-module design review reach the
same agent. Today the agent runs on one model whatever the task, and the only ways around that are bad ones:

- **`subagentTiers`** maps an agent to **one** tier (`docs/CONFIG_REFERENCE.md:81`). On v2 the router fills the tier's
  `model#variant` into a call that names no model (`src/compat/v2-hooks.ts:3780-3791`, `:3847`). One model per agent.
- **One copy of the agent per tier** (`security-reviewer-fast`, `-medium`, `-heavy`). Every copy grows the orchestrator's
  "Available subagents" list on every turn, and copies drift (ADR 0005, "Tiers as agents only", rejected).
- **Roles mode** picks a tier per dispatch inside a window, but only for the seven shipped role agents
  (`SHIPPED_ROLE_SPECS`, `src/router/roles.ts:256-278`). `roleAgents` can only narrow them, and that restriction is
  deliberate, so that no configuration can widen authority (ADR 0006 D2, `docs/CONFIG_REFERENCE.md:1098`).

The need of #168: **the tools follow the agent's specialization; the model follows the task.** The router already
classifies each task (ADR 0005 D3/D4, D13). What is missing is a way to apply that classification to the model of a
user agent, without touching anything else about the agent.

Evidence:

| Id | Evidence | Source |
|---|---|---|
| E1 | On OpenCode 2.4.5 a per-call `model: provider/model#variant` wins over a custom agent's own `model`, on Anthropic Messages (`claude-sonnet-5-5`, effort `medium`) and OpenAI Responses (`gpt-6-luna`, effort `high`): stored child model, wire model and effort all follow the per-call ref. With no per-call model the child runs on the agent's own model. | S13, `docs/qa/role-tier/spikes.md`; `test/smoke/role-spikes.smoke.test.ts` |
| E2 | Corrected (#273): v2 reads an agent's variant only inside `model: provider/model#variant`; a separate `variant` key (v1 syntax, used by a first S13 run) is ignored. With the v2 syntax the agent's own model and variant reach the provider. | S13, `docs/qa/role-tier/spikes.md` |
| E3 | An agent without a model, dispatched without a per-call model, runs on the **parent session's** model and variant, not on the host default. | S1, `docs/qa/role-tier/spikes.md:22-36` |
| E4 | A resume with another `model#variant` moves the same child, history kept, even across providers. The per-call model overriding the agent model was already observed on 2.0.x. | S7, `docs/qa/role-tier/spikes.md:136-150`; ADR 0006 E10 |
| E5 | A host-defined agent's own policy binds a child only when the parent session grants nothing broader; under an allow-all parent the host advertises and applies tools the agent's policy does not list. Only router-registered agents are narrowed by the router's own hooks. | S9, S11, `docs/qa/role-tier/spikes.md` |
| E6 | The verification gate is agent-agnostic. A producer outside `escalate.ladder` gets only the generic "re-run the delegation" hint. | S10, `docs/qa/role-tier/spikes.md`; `src/index.ts:4157-4170` |
| E7 | In tiers mode `route()` returns no model outside `enforce`: `static` is untouched before any host call (`src/routing/wire/dispatch.ts:2502-2503`); shadow/advise only log and strip (`:1622`, `:1684-1723`). The role path always sets the model, in every engine mode (I2, `:271`; `src/routing/wire/runtime.ts:79-101`). | code |
| E8 | `execute.before` order: `tierModel` (only for a `subagentTiers` agent and only when the call names no model) → `dispatchRouter.route()` → apply `prompt`/`agent`/`model` → `tierModel` fills a missing model → legacy hook → `nativeArgs`. | `src/compat/v2-hooks.ts:3774-3848`, `:3858-3863`, `:3931`; `docs/qa/cost-aware-routing/phase-2.2.md:42` |
| E9 | `execute.before` changes to `subagent` arguments reach the child and stay out of the parent's stored history and later requests, so cache stability holds. The `subagent` tool advertises `model`. | ADR 0007 C11 and C9 |
| E10 | A producer whose tier is not on the grader ladder ranks highest, so it is graded on the top tier. For a non-tier dispatch the producer tier is the `subagent_type`, which is the agent name. | `src/verify/checker.ts:252-268`, `:450-453`; `src/index.ts:3936-3939` |
| E11 | Verdicts of tier and host dispatches move the outcome store at full weight, grader verdicts included. A role dispatch's grader verdict counts 0.5, and only from an independent grader (tier ≥ producer, another model). | `src/routing/outcomes/ingest.ts:439-444`, `:797-803`, `:831` |
| E12 | A non-role agent's outcome key is `class|host:<agent>|provider/model#variant`. | `src/routing/outcomes/ingest.ts:572-573`; `src/routing/outcomes/types.ts:227-234` |

E1 removes the need for per-tier copies. E2 and E3 decide how the variant and the fallbacks are handled. E5 decides
what the router must not claim to know about a host-defined agent.

## Decision

### D1 — Opt-in per agent name; OpenCode v2 only; inert on v1

Only agents named in `customAgents` are routed. The router never enumerates or auto-enrolls agents: there is no `*`
key, no glob and no "all subagents" switch. An agent that is not listed behaves exactly as today: its own model,
`subagentTiers`, or the parent's model (E1, E3). Listing an agent is the owner's consent to replace that agent's own
model on every routed dispatch; an agent whose model is pinned on purpose is simply not listed (D6).

The feature exists on OpenCode v2 only (AGENTS.md, host support policy). On v1 the key is validated but inert: no hook
reads it, no argument changes. It joins the existing single v2-only notice per process (`src/index.ts:997-1013`, keys
from `configuredV2OnlyKeys`, `src/router/config.ts:2192-2210`, extended to read the top-level `customAgents`), worded
`custom-agent routing requires OpenCode v2; ignored: customAgents`. That is at most one notice per process, as roles
mode does it (`src/router/config.ts:4213-4222`, `ROLES_V1_NOTICE`).

### D2 — Configuration: a top-level, global-only `customAgents` map

```jsonc
{
  "customAgents": {
    "security-reviewer": { "tierRange": { "floor": "medium" } },              // medium..heavy
    "docs-writer": {},                                                      // the whole preset
    "db-migrator": { "tierRange": { "floor": "heavy", "ceiling": "heavy" } } // one tier, its variant included
  }
}
```

```ts
export interface CustomAgentRouting {
  /** Positions in the active preset's cost order (`presetTierOrder`). Absent = the whole order. */
  tierRange?: { floor?: string; ceiling?: string };
}
// RouterConfig (next to `subagentTiers`, src/router/config.ts:461)
customAgents?: Record<string, CustomAgentRouting>;
```

| Key | Type | Default | Values | Layers |
|---|---|---|---|---|
| `customAgents` | `Record<string, CustomAgentRouting>` | `{}`: nothing is routed | keys are agent names: letters, digits, `.`, `_`, `-`, at most 64 characters (the `AGENT_NAME` rule, `src/router/roles-config.ts:67`) | tiers.json, global (stripped from the project layer with a notice) |
| `customAgents.<name>.tierRange.floor` | `string` | the cheapest tier of the active preset | a tier of the active preset | as `customAgents` |
| `customAgents.<name>.tierRange.ceiling` | `string` | the dearest tier of the active preset | a tier of the active preset, not below `floor` | as `customAgents` |

- **Order.** A range is a pair of positions on `presetTierOrder` (by `costRatio`, else listing order,
  `src/router/roles.ts:428-433`), the same order role windows and role ladders use
  (`src/routing/engine/ladders.ts:566-570`). Custom ranges are positions, not canonical names, so the
  `costInversion` problem of shipped role ranges does not arise.
- **Validation** is tolerant and per entry, as for the router's `agents` block (`docs/CONFIG_REFERENCE.md:123-132`). An
  invalid entry is removed with a `router: config notice:` line and the rest of the layer stays in force. Unknown keys
  get a notice; `model` and `variant` get a specific one ("the model follows the task; set `tierRange`").
- **Rejected at load** (entry removed, notice):
  - an invalid name, `*` or a glob;
  - a tier name of the active preset; re-checked on `/preset`, as the `agents` block's reserved names are
    (`docs/CONFIG_REFERENCE.md:131-132`);
  - `model-router-grader` (`src/router/plugin-agents.ts:44`);
  - `ROUTING_RESERVED_AGENTS` (`build`, `plan`, `title`, `summary`, `compaction`, `src/router/config.ts:3139`);
  - the seven shipped role names (`src/router/roles.ts:256-278`), in **either** delegation mode, so that the
    meaning of an entry never changes with `routing.delegation`;
  - a name in the router's `agents` block, whose `tier` decides its model (`docs/CONFIG_REFERENCE.md:154-156`);
  - a `floor` above the `ceiling`.
- **Unknown tier.** A `floor` or `ceiling` the active preset lacks makes the entry inert for that preset, with a
  notice.
- **Checked at the first prompt.** Host agents appear after setup (`src/compat/v2-hooks.ts:2938-2947`), so these checks
  follow the `subagentTiers` pattern at `src/compat/v2-hooks.ts:3261-3269`, once per name and process:
  - a name absent from `ctx.agent.list()`: "not defined; skipped (the router never creates it)". Dispatching it
    fails in the host anyway (`Unknown agent`, S12);
  - a `mode: primary` agent;
  - a host built-in agent (the setup seed, `HOST_SEED_AGENTS`, `src/compat/v2-hooks.ts:2975-2976`): inert, deferred
    (see Scope).
- **`mode: all` is accepted.** The router changes only the per-call model of a `subagent` call and never the agent
  record, so the agent's primary use is untouched. `subagentTiers` refuses non-`subagent` modes
  (`src/router/subagents.ts:85-88`) because it rewrites the record (`:103-112`); this feature does not.
- **Top level, not `routing.customAgents`.** Any `routing` block, even `{}`, makes `variantSteps` default to `auto` on
  v2 (`resolveVariantSteps`, `src/router/config.ts:4289-4294`, ADR 0005 A15) and activates the cost doctor (ADR 0005
  Consequences). An opt-in for one agent must not change the tier ladder of every other dispatch. The sibling
  agent-scoped maps (`subagentTiers`, `roleAgents`, `agents`) are top level as well.
- **Global only.** The opt-in overrides the model the agent's author chose. A cloned repository must not be able to
  move a user's agent to a cheaper or dearer model, so a project layer is stripped of the key with a notice, like
  `roleAgents` (`src/router/config.ts:2729-2734`; layer rule A18).
- **Hot reload.** The key is read per dispatch (`loadConfig`, `src/compat/v2-hooks.ts:3775`). A change applies to the
  next dispatch without a restart, and removing an entry is the kill switch.

### D3 — The router sets the model and nothing else

For a routed custom dispatch the router writes `args.model = provider/model[#variant]` and strips a first-line route
line (as the tier path does, ADR 0005 D13). It never writes:

- `agent`/`subagent_type`, the description (no nonce) or `background` (no forced foreground;
  `src/compat/v2-hooks.ts:3836`, `:3880` force only role dispatches);
- tools, permissions, `steps`, the system prompt or the dispatch header (added only for active tiers, P-16).

There is no binding, no grant, no work root and no role budget. The guard treats the child like any host agent.
This is the contrast with roles mode, where the router **owns** the agent's authority and therefore restricts the set
to shipped specs that can only be narrowed. Here the router owns nothing but the model, so no authority can be widened
or narrowed (E1, E5). The argument change does not reach the parent's history (E9).

### D4 — The dispatch path: one new branch in `route()`

The adapter's `execute.before` is unchanged (E8). `route()` simply returns a `model` for an opted-in agent, which the
adapter already applies (`src/compat/v2-hooks.ts:3845-3846`). `routeInner` (`src/routing/wire/dispatch.ts:2481-2524`)
gains one branch: runner and grader calls are skipped (`:2489-2498`) → role path (`:2499-2501`) → **custom path** →
tier path (`:2502-2518`). The custom path:

1. **Prepare.** `prepareCustom(agent, cfg)` in `src/routing/wire/runtime.ts`, modelled on `prepareRoles`
   (`:288-330`), returns `null` unless `agent` is a validated `customAgents` name on v2. Nothing is touched before
   that check, so the static no-op guarantee (`runtime.ts:11-12`) still holds for every other agent. Like
   `RolePrepared` it exists in every engine mode: store and decision-log queue only when `engine != static`
   (`:306-312`), `catalog.ensure()` always (`:314`), classifier dependencies from the config (`:328`).
2. **Claim and read.** The call is claimed once per process (A3, as `:2504`, `:2514`) and the dispatching session is
   read. A dispatch from a child session (`parentID != null`) is left untouched, as in the tier path (`:2516`; D11).
3. **Agent view.** From `deps.runtime.agents(...)` (`:2517`; 5 s cache): the named agent must exist and not be
   `primary`; otherwise the call is untouched and one notice per name is logged. The agent's own model
   (`agentModelRef`, `src/routing/wire/host-info.ts:119-124`) is kept for the row only (D10).
4. **Classify** once, as the tier path does (`:1600-1611`): first-line route line, stripped. Detection is the weaker of
   the route line's `d=` and the prompt's `[acceptance]` block (`:1607`, A34). A resume decides on the facts of the
   dispatch it resumes (`resumeFactsOf`, `:1245-1258`).
5. **Window.** Floor = max of: the configured `floor`, `enforcement.escalate.floorTier`, the running rung on a resume
   (`runningRungOf`, `:2003-2014`) and a pending raise after a FAIL (`pendingResumeRaise`, `:1014-1022`; D7). Ceiling =
   the configured `ceiling`, raised to the floor if below it. A route-line `tier=` pins inside the window and is
   lifted or clamped as `tierBounds` does (`src/routing/roles/policy.ts:428-440`). This is `tierBounds` (`:373-443`)
   **without its authority source**, which a range-only spec does not have (see "No authority floor" under Scope).
6. **Ladder.** `buildRoleLadder` (`src/routing/engine/ladders.ts:611`) on the window, with a new `origin` input set to
   `"host"`. Today the origin is hard-coded to `"role"` (`:614`); with `host`, candidate keys equal the keys ingestion
   writes for the child (E12), so the kernel reads the evidence this agent produced. The static default is the class's
   taxonomy tier (`CLASS_STATIC_TIER`, `src/routing/classify/types.ts:459-468`) clamped into the window; `other`, or a
   class tier off the ladder, gives the floor (`ladders.ts:606-607`).
7. **Decide** with `decideRole` (`src/routing/engine/kernel.ts:670-759`), exploration rate 0 (exploration stays a
   roles-mode feature, `src/router/config.ts:4228`).
8. **Place.** An explicit caller `model` goes through `placeCallerModel` (`dispatch.ts:1048-1071`; D6). The variant
   goes through `placeInCatalog` (`:1292-1323`; D12). If `placeInCatalog` returns `null` the call is untouched (D11),
   where the role path refuses (`:2208-2210`).
9. **Outcome.** `{ mode, prompt?, model, decisionID?, custom: { agent, tier, window } }`. `role` stays undefined, so no
   role handling fires in the adapter. The `decided` entry carries `custom`, so that `commit` registers the routed
   `tier` and `agentKind: "custom"` in the dispatch record (`:2601-2614`; today `tier` is set only for role or router
   agents, `:2606`).

Change map:

| File | Change |
|---|---|
| `src/router/config.ts` | type; tolerant validation; project-layer strip (beside `stripGlobalOnlyRolesKeys`, `:2729-2746`); `configuredV2OnlyKeys` reads `customAgents` |
| `src/index.ts` | v1 notice feature name (`:997-1013`); FAIL-hint condition (`:4167`, D7). No other v1 code path. |
| `src/routing/wire/runtime.ts` | `prepareCustom` |
| `src/routing/wire/dispatch.ts` | `routeInner` branch; `decideCustomDispatch`; `commit` tier and flag; `noteDecision` branch (`:2532-2544`); `escalationOf` (`:974-981`) |
| `src/routing/engine/ladders.ts` | `buildRoleLadder` `origin` input; `roleAgentExclusion` reason `custom-agent` (`:238-247`; D8) |
| `src/routing/roles/policy.ts` | range-only bounds |
| `src/routing/outcomes/types.ts`, `ingest.ts`, `stats.ts` | `DecisionRow.agentKind`; grader weighting (D9); a stats line (D10) |
| `src/compat/v2-hooks.ts` | first-prompt notices only (beside `:3261-3269`); no change to the `execute.before` order |

### D5 — What each engine mode does

Opting an agent in is the instruction to apply its range. The engine mode decides what is **learned and logged**, and
whether evidence may move the dispatch **inside** the window. This departs from the tier path (E7) and is the role
path's I2 rule (`dispatch.ts:271`): a routed custom dispatch always carries a model.

| `routing.engine` | Model set | Rung dispatched | Decision row | Outcomes recorded |
|---|---|---|---|---|
| `static` (default, also with no `routing` block) | yes | static default in the window; ≥ running rung on a resume; pin, raise and `floorTier` apply | none (as role rows, `:2232`) | no (`outcomes: false`, as `:2386`, `:2612`; ingestion skips it, `ingest.ts:555`) |
| `shadow` | yes | same as `static` | yes; the kernel's would-switch is logged (`switched` as a would-switch, as `:2235`) | yes |
| `advise` | yes | same as `static` | yes (no advise hint: the hint concerns the orchestrator's tier choice) | yes |
| `enforce` | yes | the kernel's switch inside the window: evidence gate A24/A27, strict margin D9/A16, never-down A34; never on a resume (A30, `kernel.ts:719-722`) | yes | yes |

A user with no `routing` block therefore gets class-based selection inside the range and no learning. Rows need
`shadow` or above.

### D6 — Explicit caller `model`, route-line pins, agents that pin on purpose

- **Caller `model`.** Kept when it is a rung of the window. Above the ceiling it is clamped to the ceiling's rung;
  below the floor, or not on the preset, it is lifted to the floor's rung; on a resume it never goes below what the
  kernel decided (`placeCallerModel`, `dispatch.ts:1043-1071`). The row records it as `kept:caller-model`,
  `clamp:caller-model:ceiling` or `lift:caller-model:floor`. A route-line `tier=` wins over the caller's model
  (`PIN_OVER_CALLER_REASON`, `:1282`, applied as at `:2198-2202`). The protocol never asks the orchestrator to set
  `model` (ADR 0005, "Tiers as agents only"); the range is the owner's policy, so a caller cannot leave it.
- **`pin`** keeps the static default (`kept:pinned`).
- **Agents that pin a model on purpose** are not listed (D1). To fix one tier and get its variant on every call, use
  `floor == ceiling` (the `db-migrator` example in D2). There is no "respect the agent's own model" flag: the host
  adds a second path (E2: the variant is kept only with the v2 `#variant` syntax), and an off-preset model has no capability rank to place in a window.

### D7 — Resumes

- **A resume that names the custom agent** (`sessionID`) is routed again:
  - it keeps the facts of the original dispatch, and the floor is at least the child's running rung (the
    registry's model and tier, else the session's model; a model off every ladder is lifted to the window ceiling,
    `kernel.ts:690-697`);
  - the kernel never switches it (A30);
  - a model is **always** sent, at or above the running rung. That the host keeps a custom child's model on a resume
    without a per-call model was not observed (S13 covered fresh dispatches only, S7 always sent a model), so nothing
    relies on it.
- **Raise after a FAIL.** A verification FAIL of a custom child records a raise to the next tier of its window for
  this parent's next resume, consumed once, 30-minute TTL, nothing recorded at the ceiling (`roleEscalationAfterFail`,
  `dispatch.ts:1002-1011`, `:992-995`). `escalationOf` (`:974-981`) learns custom ranges as well as role specs. The
  after-hook condition at `src/index.ts:4167` becomes "role producer or custom producer", and the hint is
  `roleEscalationHint` (`:958-971`: resume the same child, set neither `model` nor `tier=`). `returnContract` stays
  role-only (`src/index.ts:4040`, `:4053`), because custom agents do not follow the `DONE:`/`NEED MORE:` contract. An
  `unverifiable` verdict raises nothing.
- **A resume that names another agent** than the one the child runs is moved by the host (`switchAgent`,
  `dispatch.ts:1553-1554`). If the named agent is opted in, the custom path applies, with the running-rung floor.
  Otherwise the existing paths apply unchanged.
- **Held results.** A held child cannot be resumed before its verdict (ADR 0007 D3); unchanged.

### D8 — Precedence with `subagentTiers`, `routing.roles` and the router's `agents` block

- **`subagentTiers` for the same name.** Both entries are allowed:
  - On v2 `customAgents` decides the per-call model. `subagentTiers` keeps writing the agent record and stays the
    fallback: its `tierModel` fills the model only when the custom path left the call untouched (a delegate's
    dispatch, an unavailable agent view or catalog, D11), as today (`v2-hooks.ts:3847`).
  - The custom path ignores `tierModel` as a pick; it is not the orchestrator's choice (`RouteCall.tierModel`,
    `dispatch.ts:254-255`).
  - On v1, `subagentTiers` works exactly as before.
  - One notice per name when the `subagentTiers` tier lies outside the window ("its fallback runs outside the
    range").
  - Fallback order on v2: custom routing → `subagentTiers` per-call model → the agent's own model (E2) →
    the parent's model (E3).
- **`routing.roles`** (ADR 0005 D12). An opted-in agent listed there is excluded from the tier engine's candidates
  with reason `custom-agent` (`roleAgentExclusion`, `ladders.ts:238-247`) and a config notice. An `enforce` switch of
  a tier dispatch could otherwise hand it a model outside its range. Keys never collide (E12).
- **Router `agents` and shipped roles** are rejected (D2). In roles mode the role path runs first anyway
  (`dispatch.ts:2499-2501`).

### D9 — Verification, grader and evidence

- **The gate is unchanged** and agent-agnostic (E6). Deterministic checks run in the session directory as for any
  non-role dispatch.
- **Grader.** The producer tier is the agent name (`src/index.ts:3936-3939`). It is off the grader ladder, ranks
  highest (`checker.ts:252-255`) and is clamped to the top tier, raised by `minGraderTier` if set (`:257-268`,
  `:450-453`). The grader is therefore at or above every rung of every window. It runs in a fresh session (`:222-225`)
  and the independence check fails closed (`:480-489`). Producer ≠ grader and grader ≥ producer hold without change.
- **Evidence weighting.** Custom dispatches follow the **role** rule, not the host rule (E11):
  - a deterministic verdict weighs 1, and a false refusal is a failure (ADR 0005 D4);
  - an LLM grader's verdict moves the store by 0.5 only when the grader is independent (tier ≥ the producer's
    registered tier, another model), and otherwise records nothing.
  - Implementation: `ingest.ts:801` and `:831` test `origin === "role" || record.agentKind === "custom"`; `graderSignalOf`
    already reads `record.tier` (`:697`), which D4 step 9 now registers.
  - Reason: `enforce` reads this store, and a top-tier producer graded by the same top-tier model would otherwise
    feed self-assessment into the evidence gate at full weight (ADR 0006 RH2, L9).

### D10 — Telemetry and cost accounting

- **Decision row** (engine other than `static`): the existing `DecisionRow` (`src/routing/outcomes/types.ts:602-657`)
  with:
  - `tier` (`:649`), `boundsReasons` (`:637`) and a new optional `agentKind: "custom"` (D10a); `role` absent (`:633`), so
    role × tier statistics never count these rows;
  - `chosen` = the static-default rung, `best` and `switched` as for role rows (`dispatch.ts:2234-2235`, `:2259`), and
    `capability`;
  - `reason` = `<code>; custom @<agent> on <tier> in <floor>..<ceiling> [notes; own=<ref|none>]`, where `own` is the
    agent's record model and variant (E2), so a reader can see what the agent would have run on.
  - The row is written only at `commit`, so a call the hook chain rejects writes none (`dispatch.ts:2562-2570`).
- **D10a — `agentKind`, not a boolean.** The row and the dispatch record get an optional
  `agentKind: "tier" | "role" | "custom"` instead of a `custom: true` flag. Only `"custom"` is written in this ADR;
  tier and role rows keep their current shape (absent means today's inference from `role`), so no existing row,
  reader or golden changes. One discriminant can later replace the `role`-presence test without another flag.
- **Outcome store and costs.** The key is `class|host:<agent>|provider/model#variant` (E12), so evidence is per
  agent × model and never shared with a tier or another agent. Step cost and tokens from `session.step.ended` are
  ingested for the registered child under that key, with unpriced models stored as `null` (ADR 0005 D6, D15).
- **Timings.** `noteDecision` (`dispatch.ts:2532-2544`) gets a custom branch: `tier` and `model` are the routed ones,
  `role` stays undefined. Timing rows (`v2-hooks.ts:3951-3955`) then name tier and model instead of `unknown`. The
  background policy is unchanged (`roleRouted: false`).
- **Statistics.** `routing:stats` gains one line, custom-agent dispatches by agent × tier, with the verdict pass rate
  and the enforced-switch count; resumes and pins keep their own lines (ADR 0005 D18). `/router` lists the
  `customAgents` entries with their resolved windows and notices.

### D11 — Failure, delegates and the depth guard

- **Fail open.** Any failure of the custom path leaves the call untouched with one warning, as the tier path does
  (`dispatch.ts:2509`, `:2521`). Failures include the session read, the agent view, the catalog, the classifier, no
  placeable rung and a kernel error. The call then runs on the D8 fallback chain, which is today's behaviour. The role
  path fails closed (`:2025-2028`, `:2476-2477`) because it grants authority. This path grants none, so a refusal would
  block work and protect nothing.
- **Fail open, but visibly.** A log warning alone is too quiet for a dispatch that runs outside the owner's range.
  Each fallback is also counted per agent and reason in process memory, and `/router` lists, per opted-in agent, the
  number of dispatches that fell back since start, the last reason and when it happened. The notice is not repeated
  per dispatch; the count is what shows a recurring failure.
- **Delegates.** A dispatch from a child session is untouched (`:2516`): a delegate never pins or steers (ADR 0005).
- **Depth guard.** The depth guard of ADR 0004 runs in the legacy hook after `route()`
  (`src/compat/v2-hooks.ts:3858-3863`; refusal text `src/router/depth-guard.ts:33`). It is unchanged and the router
  never raises depth. A refused call ends with `onCallFinished` (`v2-hooks.ts:3937-3939`) and writes no row. A custom
  agent that holds `subagent` keeps it (D3), and its own dispatches are delegate dispatches.

### D12 — Variants (S13)

- The variant always comes from the window's rung and travels inside `model#variant`. It is checked against the live
  catalog: a missing variant gives the bare model when its capability rank reaches the floor, else the next present
  rung, else the call is untouched (`placeInCatalog`, `dispatch.ts:1286-1323`; D11).
- The agent entry's `variant` is never read for routing. The host record carries the variant only when the agent uses the
  v2 `model#variant` syntax (E2).
- `customAgents` has no `model` or `variant` keys (D2). A bare rung is stored by the host as `#default` and keyed as
  `default` (ADR 0005 A9).

## Scope: MVP and deferred

**MVP:**

- D1–D12: config with validation and notices; v1 inert with one notice; the `route()` branch in every engine mode;
  caller model and pin placement; resume floor and the raise after a FAIL; `subagentTiers` and `routing.roles`
  precedence; role-rule grader weighting; rows, keys, timings, one stats line and the `/router` listing.

**Deferred (explicitly not in the MVP):**

- **No authority floor.** There is no `authorityFloor` for custom agents. The router cannot know a host-defined
  agent's effective authority: its policy is not enforced under an allow-all parent (E5). The configured `floor` is
  the authority-aware knob, and the docs recommend a floor at or above the second tier for agents that edit.
- **Delegate dispatches** of custom agents, at depth ≥ 2 where `maxDelegationDepth` allows them.
- **Host built-ins** (`explore`, and `general` in tiers mode) and router `agents` entries (`agents.<name>.tierRange`
  in place of `tier`).
- **A project-layer, narrow-only `customAgents`** (raise the floor only).
- **Exploration** (`routing.exploration`) for custom dispatches.
- **Cheaper grading** (the grader at the routed tier + 1 when that is another model).
- **Per-agent duration estimates** (a timing label for the agent).
- **Protocol text** telling the orchestrator which agents are range-routed. No protocol change in the MVP, so the
  goldens stay byte-identical.

## Alternatives rejected

- **Auto-discover every subagent.** It would replace models that authors pinned on purpose, without consent, and
  enroll agents nobody reviewed. Opt-in by name is the owner's decision.
- **One copy of the agent per tier.** It grows the orchestrator's agent list on every turn, the copies drift, and
  nothing records which copy worked (ADR 0005, "Tiers as agents only"). E1 makes copies unnecessary.
- **Extend `subagentTiers` to a range** (`"x": "fast..heavy"`). `subagentTiers` rewrites the agent record, runs on v1
  as well (feature freeze), and is a string map that cannot grow fields. A new v2-only key keeps v1 untouched.
- **`routing.customAgents`.** Any `routing` block flips `variantSteps` to `auto` and turns on the cost doctor (D2).
- **Make custom agents roles** (`roleAgents` for user agents). Roles are shipped-only so that configuration cannot
  widen authority (ADR 0006 D2, R7). Their binding, grant and catalog narrowing assume router-registered agents whose
  policy the router enforces (E5), which host-defined agents are not.
- **Route only in `enforce`** (tier-path semantics). Nothing would move without evidence, and users on `static`, the
  default, would get nothing (E7).
- **Use the agent's own model as the default for unclassified tasks.** It would add a second path (E2), and a model
  off the preset has no capability rank. Revisit with `shadow` data (resolved question 2).
- **An authority floor from the agent's own permissions.** It would be fiction under an allow-all parent (E5).
- **Fail closed.** It protects no authority (D3) and would block work that runs fine today (D11).

## Consequences

**Positive**

- One definition per specialization: the agent's prompt, permissions, skills and MCP servers stay as written, and the
  model follows the task inside an owner-set range. No copies, and the orchestrator's agent list does not grow.
- It works without a `routing` block (class-based, no learning). With `shadow` or above every dispatch is auditable,
  and evidence is kept per agent × model, so `enforce` can learn which rung each agent needs.
- Configuration-only and hot-reloaded; removing an entry is the kill switch.
- v1, tiers dispatches, role dispatches and the protocol text are unchanged: `test/golden/` and `npm run smoke:v1`
  stay green by construction.

**Costs and risks**

- **The opt-in overrides the author's model** on every routed dispatch; the agent's own model is only the fallback
  (D8).
- **No authority floor.** An edit-capable agent with the default full range can run edits on the cheapest model
  whenever its task classifies as `search`, `recon`, `mechanical` or `other` (the floor). The model is cheap, but the
  authority is the agent's own: the `fast` tier being read-only does not apply here. This is mitigated only by the
  configured `floor` and by documentation.
- **Classifier quality bounds selection quality.** The rules classifier is crude on long briefs (ADR 0005
  Consequences; ADR 0006 E3). The range bounds the damage, and `[route tier=…]` pins.
- **Presets with tiers not named `fast`/`medium`/`heavy`** map every class tier off the ladder, so every task goes to
  the floor (`ladders.ts:606-607`). The bundled presets are not affected (`docs/CONFIG_REFERENCE.md:1104`).
- **Grading cost.** LLM grading of a custom dispatch uses the top tier, as today (E10), even when the producer ran on
  the cheapest tier.
- **Extra work per opted-in dispatch.** One session read, a cached agent list, a cached catalog and one
  classification, also in `static`, where today these agents cost nothing. A configured classifier backend receives
  their task text (bounded and scrubbed, global-only, ADR 0005 D14), in `static` too.
- **Resumes after a restart.** A resume of a child dispatched before the opt-in, or after a restart, may be lifted to
  the ceiling (off-ladder, fail toward quality).
- **Fail-open runs off-range.** A failure runs the fallback model; the `/router` counts of D11 are the trace.
- **Shipped role names cannot be opted in**, even in tiers mode, where a user agent named `reviewer` may exist.
- **Docs.** A new `CONFIG_REFERENCE.md` section, a `ROUTING_ENGINE.md` paragraph and a `CHANGELOG.md` `[Unreleased]`
  entry; the docs-drift pins of `test/unit/docs-drift.test.ts` must cover the new key.

## Test plan

Gates: `npm run typecheck`; `npm test`; `npm run smoke:v1` (OpenCode 1.x first on `PATH`); `test/golden/` unchanged.

- **Config** (`test/unit/config.routing.test.ts` or a new `test/unit/custom-agents.config.test.ts`):
  - defaults: `{}` gives the whole order, a missing bound gives its end;
  - every D2 rejection, one notice each; a tier the active preset lacks makes the entry inert, re-checked after a
    preset switch;
  - `floor > ceiling`; `model` and `variant` keys; the project layer stripped with a notice;
  - v1: `configuredV2OnlyKeys` names `customAgents`, exactly one notice per process, and no argument changes
    (`test/integration/v1-roles-fallback.test.ts` pattern).
- **Ladder and kernel** (`test/unit/roles.kernel.test.ts` pattern):
  - `buildRoleLadder` with `origin: "host"` gives `host:<agent>` keys;
  - range-only bounds: floor sources and pin lift/clamp, no `floor:authority` reason;
  - `roleAgentExclusion` returns `custom-agent`.
- **Dispatch** (new `test/integration/custom-agents-dispatch.test.ts`, on the `routing-dispatch.test.ts` harness):
  - **Engine modes:** in every mode `args.model` is the expected rung for a `search` and a `design` prompt.
    `static`: no row, `outcomes: false`, and no host call for an agent that is not opted in (spies on
    `ctx.session.get` and `ctx.agent.list`). `shadow`/`advise`: a row with `agentKind: "custom"`, `tier`, `boundsReasons`
    and the would-switch. `enforce`: a switch inside the window only with evidence, and never on a resume.
  - **Caller model:** inside the window, above the ceiling, below the floor, off the preset; a pin over the caller.
  - **Catalog:** a variant missing from the catalog falls back to the bare model, or to the next rung, or the call is
    left untouched.
  - **Resumes:** never below the running rung; off-ladder lifts to the ceiling. FAIL → the raise is consumed once by
    the same parent and the hint is the role hint; `unverifiable` raises nothing; `returnContract` is absent.
  - **Fail open and exclusions:** a delegate's dispatch is untouched; a missing or `primary` name is untouched with a
    notice once; a failing agent view or catalog is untouched with a warning.
  - **`subagentTiers` precedence:** a routed call is not overwritten by `tierModel`; an untouched call still gets it;
    a fallback outside the window gives a notice.
  - **Depth guard:** a refused dispatch writes no row and registers nothing.
- **Ingestion** (`test/unit/roles.evidence.test.ts` pattern): a custom child's grader verdict weighs 0.5 from an
  independent grader and 0 from a same-model grader; a deterministic verdict weighs 1; a false refusal is a failure;
  step cost lands on the `host:<agent>` key.
- **Stats:** the custom line, and role × tier lines unaffected.
- **Real host** (gated smoke, new `test/smoke/custom-agents.smoke.test.ts`, OpenCode ≥ 2.4.5, on the S13 harness):
  - an agent registered with its own model and an opted-in range;
  - the wire model and effort equal the routed rung for a cheap-class and a dear-class prompt, on Anthropic and
    OpenAI Responses;
  - a resume keeps history and stays at or above the running rung;
  - the agent's catalog is unchanged (same tools as an unrouted dispatch of the same agent).
  - Also pin what the host does on a custom-agent resume **without** a per-call model (resolved question 6).

## Delivery

Two pull requests, each with its own tests, docs and `CHANGELOG.md` entry:

1. **Slice 1, routing.** D1–D6, D8, D11 and D12: the `customAgents` key with validation, the project-layer strip and
   the v1 notice; the custom branch of `route()` in every engine mode; caller model and pin placement; the resume
   floor of D7 (without the raise after a FAIL); `subagentTiers` and `routing.roles` precedence; fail-open with the
   `/router` counts; the decision row with `agentKind: "custom"`. This alone answers #168.
2. **Slice 2, assurance and reporting.** The raise after a FAIL and its hint (D7), the role-rule grader weighting (D9)
   and the `routing:stats` line (D10).

The user guide explains the feature with the use cases of #168 (an SEO agent with its own MCP servers, a reviewer
agent with its own code-quality tooling): the agent owns its tools, the router owns its model.

## Resolved questions (owner, 2026-12-07)

1. **Default `floor`: the cheapest tier of the active preset.** No implicit authority floor (E5). `/router` flags an
   opted-in agent that holds `edit` or `write` in its host record and has no configured `floor`, and the user guide
   recommends `floor: "medium"` (or the preset's second tier) for agents that edit.
2. **Unclassified tasks** (`other`, or a class tier off the ladder) **go to the floor**, as in D4 step 6. Using the
   agent's own model would add a second path (E2). Revisit with `shadow` data.
3. **Cheaper grading: deferred** to its own issue, together with role dispatches, which have the same cost today
   (`src/verify/plan-task.ts:220-222`). One grader rule for both.
4. **Host built-ins** (`explore`, `general`): **deferred**; they interact with roles mode's alias and replacement.
5. **Narrow-only project layer: deferred** until a team asks for it.
6. **Resume without a per-call model: measured** by the real-host smoke of slice 1. The MVP always sends a model, so
   the answer only affects the fallback chain; it does not block this ADR.
7. **Delegate dispatches: deferred.**
8. **Variant loss (E2): not a defect (#273).** The first S13 run used the v1 `variant` key; v2 takes the variant in
   `model: provider/model#variant`, and `subagentTiers` already writes it that way on v2 (`modelRef`,
   `src/compat/v2-hooks.ts`). Nothing to report upstream.
9. **Row field: `agentKind: "custom"`** (D10a).
