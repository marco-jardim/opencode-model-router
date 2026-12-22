# Cost-aware routing engine (#74)

The routing engine decides, for every dispatch, which **agent**, **model and variant**, and which **retry path** is expected to cost the least for a given kind of work, and it learns that from verified outcomes instead of from prose. It sits on top of the tiered router: with no `routing` block in your configuration the plugin behaves exactly as `2.2.0` did.

> **Requires OpenCode v2.** The engine, the ladder's variant and session steps, telemetry ingestion and the cost doctor run on OpenCode v2 only. On v1 the `routing` block is parsed and validated, `routing.engine` is forced to `static`, and the only effect of the feature is an opt-in text line (see [OpenCode v1](#opencode-v1)).
>
> **Decision record:** [`adr/0005-cost-aware-routing-engine.md`](./adr/0005-cost-aware-routing-engine.md). **Every key and default:** [`CONFIG_REFERENCE.md`](./CONFIG_REFERENCE.md#routing--cost-aware-routing-engine-74). **Plan and QA reports:** [`plans/cost-aware-routing-engine-plan.md`](./plans/cost-aware-routing-engine-plan.md), [`qa/cost-aware-routing/`](./qa/cost-aware-routing/).
>
> Decision ids (`D1`…`D18`) and amendment ids (`A1`…`A30`) in this page refer to the plan, §1.5; the ADR lists them all.

## Contents

- [Concepts](#concepts)
- [The four modes](#the-four-modes)
- [Turning it on](#turning-it-on)
- [How one dispatch is routed](#how-one-dispatch-is-routed)
- [The expected-cost formula](#the-expected-cost-formula)
- [Cost units and zero-cost models](#cost-units-and-zero-cost-models)
- [When `enforce` switches a dispatch](#when-enforce-switches-a-dispatch)
- [The classifier and its backends](#the-classifier-and-its-backends)
- [Privacy](#privacy)
- [Roles and native agents](#roles-and-native-agents)
- [Roles mode (#84)](#roles-mode-84)
- [The session-aware ladder](#the-session-aware-ladder)
- [Outcomes, the decision log and statistics](#outcomes-the-decision-log-and-statistics)
- [The cost doctor](#the-cost-doctor)
- [OpenCode v1](#opencode-v1)
- [Known limits and experimental parts](#known-limits-and-experimental-parts)
- [Where things live](#where-things-live)

## Concepts

| Term | Meaning |
|---|---|
| **Task facts** | What the engine knows about one dispatch, decided in code: `class` (`search`, `recon`, `mechanical`, `implement`, `debug`, `design`, `review`, `other`), `risk` (`low`, `medium`, `high`), `scope` (`single`, `multi`, `repo`), `needs` (any of `shell`, `web`, `edit`, `network`, `external_dir`), a `confidence` in `[0, 1]` and a `source` (`rules`, a route line, a plan, a backend). |
| **Candidate** | One thing a dispatch could be sent to: a router tier (`@fast`, `@medium`, `@heavy`) at one of its rungs, or a native/user agent listed under [`routing.roles`](#roles-and-native-agents). |
| **Rung** | One `(model, variant, costRatio)` of a tier's ladder. Without `candidates` a tier has one rung, its own. See [Tier `candidates`](./CONFIG_REFERENCE.md#tier-candidates). |
| **Key** | `(class × agent × model#variant)`: the unit the scoreboard keeps. |
| **Outcome** | A verification verdict (`pass`, `fail`, `unverifiable`) or a suspected false refusal for a key. False-refusal detection requires zero observed tool calls **and** a recognized hand-back prefix (`ESCALATE:`, `NEED MORE:`, `NEED CONTEXT:`, `SCOPE GROWTH:`, `BLOCKED:`) **and** capability/access/refusal wording; zero calls alone are not a refusal. |
| **Posterior** | A Beta distribution over "this key passes verification for this class", built from a prior (below) and the key's outcomes. Only verified outcomes feed it (D4). `unverifiable` verdicts change nothing; a false refusal counts as a failure. Each outcome weighs one observation, except for a **role dispatch** ([Roles mode](#roles-mode-84)) checked by an LLM grader: an independent grader (tier ≥ the producer's, another model) adds 0.5, and a grader that is not independent (or not known to be) adds nothing at all. A false refusal after such a 0.5 pass takes back only that 0.5 and adds one failure; after a 0.5 failure it tops the failure up to one. |
| **Decision** | The engine's answer for one dispatch: `chosen` (what the orchestrator picked), `best` (the cheapest eligible candidate by expected cost), whether it would switch, why. |
| **Pin** | `[route … pin]`: the tier is mandated by a plan or by policy; the engine never switches a pinned dispatch. |

**Priors (D7).** A candidate that ranks the same as the class's static tier starts at `Beta(4, 1)` (mean 0.80); each rank above adds 0.05 (cap 0.95), each rank below subtracts 0.25 (floor 0.30); the strength is always 5 pseudo-observations. The static tier of a class comes from the shipped taxonomy: `search`, `recon`, `mechanical` → `fast`; `implement`, `review`, `debug` → `medium`; `design` → `heavy`; `other` has none (the orchestrator's choice stands). Old outcomes decay with a half-life (`routing.outcomes.halfLifeDays`, 14) and one posterior holds at most `routing.outcomes.maxEffectiveSamples` (50) effective samples.

**Capability shift of the prior (OpenCode v2).** Within a rank, a rung's built-in capability score (the Artificial
Analysis Intelligence Index v5.0.2 table of the Anthropic models, `src/router/cost-table.ts`) moves its prior by up to
half a rank. The kernel places a rung at the offset `x = (rank − classRank) + δ − δ_ref`, with
`δ = clamp((score − baseScore) / 17, −0.5, +0.5)`, where `baseScore` is the score of its tier's own rung and 17
points stand for one rank (the bundled Sonnet `high` 41 → Opus `xhigh` 58 gap). `δ_ref` is 0 while the reference is the
class's static tier, and the pick's own `δ` when there is no class rank to centre on (or the class is not trusted, so
the pick is the reference). The prior is the D7 curve read at `x` without rounding (`priorForOffset`): at an integer it
is the table above, between integers it interpolates (+0.05 per rank above, −0.25 per rank below, between the same
floor and cap). A rung without a score, a tier without a base score, OpenCode v1 and an unset host have `δ = 0`, so their
prior is the integer-offset one above; so does a tier's own rung, which is its own base. A tier with a single rung is
not excluded as such: the own-model rung of a role agent is scored against the base of its tier and can have
`δ ≠ 0`. When the reference is the pick (`δ_ref` is the pick's own `δ`), the pick itself sits at `x = 0` whatever its
`δ`, and the other rungs move relative to it. Evidence still replaces the prior as outcomes accumulate.

## The four modes

`routing.engine` is the one switch. The modes are product features, not stages: all four are complete. Raise them one step at a time. A change is config-only and is picked up by the normal hot reload (no restart).

| Mode | Decides | Records | Orchestrator sees | Changes a dispatch |
|---|---|---|---|---|
| `static` (default) | nothing | nothing | the shipped protocol and `R:` line, byte for byte | never |
| `shadow` | every dispatch | a decision row per dispatch, verdicts and refusals into the store | unchanged (a `[route …]` line is parsed and stripped) | never |
| `advise` | every dispatch | as `shadow` | the generated `R:` line, a paragraph about the route line, and a stable one-line `Route hint` when the engine would move a dispatch | never: the orchestrator decides |
| `enforce` | every dispatch | as `shadow` | the generated `R:` line and route-line paragraph, **no hint** (the engine already routes) | yes, under [the rules below](#when-enforce-switches-a-dispatch) |

Facts worth knowing:

- **`static` is not "no `routing` block".** Any `routing` block, even `{ "engine": "static" }` or `{}`, turns variant steps on for v2 (`enforcement.escalate.variantSteps` then defaults to `auto`). Write `"variantSteps": "none"` to keep the `2.2.0` ladder under a `routing` block.
- **`switched` in a `shadow` or `advise` row means "would switch".** The row is written with `switched: true` when the kernel would have switched in `enforce`; nothing was changed. Only `enforce` rows with `switched: true` changed a dispatch.
- **Only root sessions are routed.** A dispatch made by a child is neither parsed, stripped nor logged.
- **The protocol never asks the orchestrator to set `model`.** The engine sets `model` itself in the tool hook, as `subagentTiers` already does.
- **Cost of routing.** A non-static dispatch costs one `ctx.session.get`, a cached agent list (5 s) and a cached model catalog, about 0.5 ms on top of `loadConfig`. The first dispatch of a process may wait up to 2 s for the catalog and 500 ms for the on-disk store, once; after that the engine runs on whatever it has (unpriced models fall back to ratio units, an empty store to priors).

## Turning it on

Put the block in the **global** override file, `~/.config/opencode/opencode-model-router.overrides.jsonc` (the one place a classifier or an outcomes path may be set, see [Privacy](#privacy)):

<!-- engine-example: shadow -->
```jsonc
{ "routing": { "engine": "shadow" } }
```

Let it collect a period of data, read it with [`/router stats`](#outcomes-the-decision-log-and-statistics), then move to `advise`, then to `enforce`:

<!-- engine-example: enforce -->
```jsonc
{
  "routing": {
    "engine": "enforce",
    "profile": "balanced",
    "margin": 0.2,
    "minClassConfidence": 0.7
  }
}
```

`/router` (the bare status view) prints the **applied** engine and the build of the running code, `router: engine=<mode> build=<version>+<sha7>` (the package version and the first 7 digits of the plugin checkout's git sha, read once when the code loads; `unknown` for a checkout with no readable `.git`; a restart refreshes it, so it is the proof that a code update is live), then one `router: config notice: …` line per finding of the last config load, then the [cost doctor](#the-cost-doctor) section. With the engine live (anything but `static`) the same view ends the cost doctor section with a `Decision log:` note: a ladder-attempt row's `confidence` is the delegation's class confidence, while a dispatch row's is the class confidence scaled by the winner's evidence (`n/(n+5)`). After changing the mode, run `/router` to confirm the new one is live. A code update needs a host restart; a config change does not.

**Kill switch.** Set `routing.engine` back to `static`. It takes effect on the next hot reload and stops all decisions, recording and `R:`-line changes. The outcome files stay where they are.

## How one dispatch is routed

For a `subagent` call on v2 with `engine != static`, the tool hook does this before the host runs the call:

1. **Parse and strip** the optional first-line `[route …]` directive (also `CAP:` and `VERIFY:` are handled as before).
2. **Classify** into task facts: rules first, then the route line's typed fields, then, only when the class confidence is below `routing.minClassConfidence` and a backend is configured, the model backend, then `unknown`.
3. **Build the candidates**: **every router tier on the escalate ladder** (`enforcement.escalate.ladder`, default `fast → medium → heavy`; each tier contributes its rungs on the tier's own model), plus the agents of `routing.roles[class]`. Not only the tier the orchestrator picked: the pick is one of the candidates, and the others are what it is compared with. A **router tier** whose agent is hidden, primary or not permitted for the parent is excluded when the ladder is built (reason `agent-unavailable`; the cost doctor reports it as `tier-agent-unavailable`); a tier the host's agent list does not mention at all is not excluded, but its permissions are unknown, so it covers no `needs`. A `routing.roles` agent that is absent, hidden, primary or not permitted is excluded the same way, and a role agent whose evaluated permissions do not cover `needs` is excluded there too (an excluded candidate is not priced; the reason is kept for the log). Every remaining router tier and role agent is **priced**; one that is below `enforcement.escalate.floorTier`, whose permissions do not cover `needs` (a router tier is checked here, not at build time), or that would be a move down on a high-risk dispatch with no detection **stays priced** (it appears in the row's `costs`) **but cannot be `best`**.
4. **Price every candidate** with the [expected-cost formula](#the-expected-cost-formula) from the store's posteriors and measured costs.
5. **Decide**: `best` is the cheapest eligible candidate; the decision is `kept` or `switched`.
6. **Act by mode**: `shadow` and `advise` only log; `enforce` rewrites `event.input.agent` and `event.input.model` when the rules below allow it. The row is written either way.

A dispatch that **resumes** an existing child (`task_id`/`sessionID`) is never switched by the engine in any mode (A30). Its decision is still logged with `switched: false` and a reason starting `kept:resume`. In `enforce`, a resume never moves a child away from where it runs because of the router: if the resume names the orchestrator's original pick of a child the router moved (a floor lift or an evidence switch) and the child runs another agent, the arguments are rewritten to the running agent and model (reason `kept:resume:running`), because the host would otherwise switch the child back. **The rewrite has two preconditions (A34):** the running agent must still be startable by the parent and its evaluated permissions must cover the resume's own `needs` (a search child moved to read-only `explore` and resumed with `needs=shell,edit` is not sent to `explore`), and on high-risk work without detection the running agent must not be below the named pick's capability rank (nor its model on a lower variant: D9 never-down). When either fails, the resume is sent as named (lifted to `floorTier` in `enforce` when it would fall below it), with the reason `kept:resume:named:needs` or `kept:resume:named:never-down`. If the orchestrator names a different agent on purpose, that is honoured, with the floor lift applied (never below the floor): **that is the one case where a resume is switched, and it is policy, not the engine**: in `enforce` such a row has `switched: true` and a reason starting `lift:floor` (counted on the `Floor lifts` line, outside the enforced-switch counts). A child the registry does not know (swept, or a restart) or one that belongs to another orchestrator is left as the orchestrator named it, and a **pinned** resume is never rewritten: it is sent as named, the host moves the child to the named agent, and the row says so with its own prefix, `kept:resume:pinned` (it used to claim the resume was sent to the running agent). `shadow` and `advise` leave the arguments alone and say in the row what `enforce` would do.

### The route line

The orchestrator (or `/annotate-plan`) may describe the work in one line:

```text
[route class=implement risk=medium scope=multi needs=edit,shell d=deterministic pin]
```

- It is recognised **only as the first non-empty line** of the dispatch prompt (A22). A `[route …]` anywhere else is plain text. On a conflict the first line's `pin` is kept. A line longer than 500 characters is not recognised as a route line.
- Keys: `class`, `risk`, `scope`, `needs` (comma list), `d` (`deterministic`, `grader` or `none`: how deeply the result will be verified) and the bare flag `pin`. Every key is optional; an unknown value is ignored field by field.
- `d` is a **claim, capped by the prompt (A34)**: the dispatch is decided with the **weaker** of the line's `d` and what the prompt's own `[acceptance]` block makes the verifier run (machine checks → `deterministic`, `criteria:` only → `grader`, no block → `none`). `d` is the one field that could weaken a safety rule (never-down holds only for `d == none`), so a `d=deterministic` over a prompt without checks is decided as `none`. The per-turn hint applies the same rule; the row logs both (`detection`).
- The line is **stripped** before the subagent sees it (also in `shadow`; in `static` it passes through untouched). This applies to **`subagent` dispatches only**. A `delegate` task reaches its producer with the line **intact**, because on OpenCode 2.0.22 `execute.before` does not fire for the runner's own `subagent` calls; the runner still reads its facts from that line (`classifyDelegation`, rules only: the class, risk, scope, needs, `d` and `pin` the line names), so a `[route …]` line on a `delegate` task shapes the facts of the runner's decision rows and registry but is also visible to the producer.
- `pin` means "do not switch this one" (D13). The plan convention is a pin on every `[tier:heavy]` step and on every QA review.
- Inside constraint sections ("MUST NOT DO"), negated prohibitions ("never force-push") do not raise `risk` (A22).

### The generated `R:` line and the hint

In `advise` and `enforce` the taxonomy line of the delegation protocol is replaced by a generated one: the shipped line (`buildTaskTaxonomy`), plus an optional ` | by class: c→@agent` suffix. **A class moves only when the winning agent has at least 5 effective outcomes for that class** (see [When `enforce` switches](#when-enforce-switches-a-dispatch) for what "effective" means), so with no evidence the line is the shipped one byte for byte (D2, a tested property). The line is memoized for 60 s per config, agent and permission set, so evidence that arrives inside the window shows up at most a minute later. **Only `advise` emits the hint**; `enforce` already routes and emits none. The hint classifies the latest user message with the rules classifier only (a hint never costs a model call), and appears only when the kernel would switch. Its one line names only the class and destination: `Route hint: for <class> work like this turn, prefer @<agent> (<description>).` It contains no live numbers, previous pick or decision reason. On OpenCode v2 the hint is delivered in the per-turn router state, a message appended after the conversation and never persisted, so it no longer changes the system prompt and does not touch the cached history; on v1 it remains the last system part. With the same class and destination, new outcomes and turns leave its text byte-identical.

### `/annotate-plan`

`/annotate-plan` keeps what it always did (tag a plan's steps with `[tier:X]` and add `[acceptance]` blocks). **With a live engine on v2** (`shadow`, `advise` or `enforce`; `static` and v1 add nothing) it also does the part a model should not guess, and hands the model the exact lines to write as an extra message part:

- It splits the plan into steps (top-level list items; headings are never steps; a following `[acceptance]` block belongs to its step; a plan with no list falls back to `Step`/`Task`/`Phase`/`Stage`/`Milestone` headings), **fence-aware**: nothing inside a fenced block (``` or `~~~`, nested or not) starts a step, is a tag or receives a route line.
- It classifies every step in **one batched call**: rules per step, then the configured backend, rules again for any step the backend fails. The message part ends with a `Classification:` line (`backend=…`, backend outcomes, latency, the first error), which is also how a classifier credential or connectivity problem shows up.
- It computes the start tier per step from the engine and emits `[tier:X]` at the **start** of the step (only when the step has none) and a `[route class=… risk=… d=…]` line directly below it. **Every step whose final tag is `[tier:heavy]` is pinned** (tagged, QA, or engine-chosen; A26), and the message reports how many it pinned. An existing `[tier:X]` or `[route …]` is authoritative; the only edit to an existing line is ` pin` appended to an existing route line.
- **A step that starts with a code block is skipped and reported.** A list item whose content opens a fence (`1. ```bash`) cannot take a tag after its marker (it would corrupt the fence opener) or a route line below it (it would sit inside the code). The command says "step at line N starts with a code block: add nothing to it here" and gives the tier and route line for a by-hand edit. Such steps are not counted as pinned.
- **The command never writes the file.** The additions are an edit script for the model; the annotation is additive, nothing is removed or reordered.

## The expected-cost formula

For candidate `k`, where `next(k)` is the next attempt the cascade makes when the attempt on `k` fails (a retry, a variant step, then the next tier; after the last attempt the successor is "give up"):

```text
C(k) = c_k + tax_k + (1 − p_k) · [ d · C(next(k)) + (1 − d) · U ]
```

| Symbol | Meaning |
|---|---|
| `c_k` | Cost of one attempt on `k`, in the decision's [unit](#cost-units-and-zero-cost-models). |
| `tax_k` | What the orchestrator pays to re-read the child's final message: the mean final-message tokens of this class on `k` × 4 remaining turns × the orchestrator's cache-read price. **0 until measured**; never invented. |
| `p_k` | Posterior probability that an attempt on `k` passes verification (see [Concepts](#concepts)). |
| `d` | Probability that a wrong result is **caught** (so the cascade continues): `routing.detection.deterministic` (0.95) when a deterministic `[acceptance]` check is present, `grader` (0.7) when an LLM grader is scheduled, `none` (0.3) otherwise. |
| `U` | Cost of giving up or shipping a wrong result, by `routing.profile` and the task's risk, in units where `fast = 1`: `frugal` {low 3, medium 8, high 20}, `balanced` {5, 15, 40}, `safe` {10, 30, 100}. |

For the router tiers `next(k)` is **not** a fixed chain of tiers: the kernel prices each tier by **simulating the runner** (`buildEscalatePolicy` and the ladder functions: retries, variant steps, `maxTotalAttempts`, the cost ceiling and skipped covered tiers) and evaluating the formula over the attempts the runner would actually make, each attempt with the posterior of the rung it runs on. A native agent's cascade is its own model, then the owning tier's rungs, then the next router tier.

### Worked example

Every assumption is stated, and the figures are the output of the real kernel (`buildLadder` and `decide`), pinned by `test/unit/docs-drift.test.ts`:

- **Policy:** the default escalate policy: ladder `fast → medium → heavy`, `maxAttemptsPerTier: 1` (**one retry** in the same tier before escalating), `maxTotalAttempts: 4`, cost ceiling 4× the first attempt; no model catalog, so no variant steps.
- **Candidates:** `roles: {}`, so only the three router tiers: `fast` = `claude-haiku-5-5#low` (`costRatio` 1), `medium` = `claude-sonnet-5-5#medium` (5), `heavy` = `claude-opus-5-5#xhigh` (20). Tiers are priced by `costRatio` (no USD), no measured tax. The example states these ratios explicitly; a tier that omits `costRatio` on OpenCode v2 is priced from the [built-in Anthropic cost table](./CONFIG_REFERENCE.md#built-in-anthropic-cost-table-opencode-v2) instead (Haiku low 0.4, Sonnet medium 2.3, Opus xhigh 17.8, from Artificial Analysis Intelligence Index v5.0.2 cost per task at list price, 2026-12-16; the bundled `anthropic` preset, on 5.6 models the table does not cover, is 1 / 5 / 20), which changes the figures below.
- **The task:** class `implement` (static tier `medium`), risk `medium`, `balanced` profile (`U = 15`), a grader-checked dispatch (`d = 0.7`), class confidence 1. The orchestrator picked `@medium`.

The attempts the runner makes when every attempt fails and the failure is caught. The cost ceiling ends the `fast` and `medium` cascades; `heavy`'s ends at the top of the ladder after its retry:

| Start | Attempts | The cascade ends because |
|---|---|---|
| `fast` | `fast`, `fast` (the retry), `medium` | the cost ceiling: 1 + 1 + 5 = 7 > 4 × 1 |
| `medium` | `medium`, `medium`, `heavy` | the cost ceiling: 5 + 5 + 20 = 30 > 4 × 5 |
| `heavy` | `heavy`, `heavy` | the top of the ladder, after its retry (20 + 20 = 40 is within 4 × 20) |

With **priors only** (`fast` one rank below the class's static tier: `p = 0.55`; `medium` `p = 0.80`; `heavy` one rank above: `p = 0.85`), evaluated from the last attempt backwards:

```text
heavy:  last attempt   20 + 0.15 · 15                        = 22.250
        first          20 + 0.15 · [0.7 · 22.250 + 0.3 · 15] = 23.011       C(heavy)  = 23.011
medium: third (heavy)  22.250
        second          5 + 0.20 · [0.7 · 22.250 + 0.3 · 15] =  9.015
        first           5 + 0.20 · [0.7 ·  9.015 + 0.3 · 15] =  7.162       C(medium) =  7.162
fast:   third (medium)  5 + 0.20 · 15                        =  8.000
        second          1 + 0.45 · [0.7 ·  8.000 + 0.3 · 15] =  5.545
        first           1 + 0.45 · [0.7 ·  5.545 + 0.3 · 15] =  4.772       C(fast)   =  4.772
```

The margin threshold is `0.8 · C(medium) = 0.8 · 7.162 = 5.730`. `@fast` (4.772) is below it, but **priors alone never move a dispatch down** (A24, A27): `@fast` has no outcomes yet, so it is not eligible as `best`. The decision is `kept` with reason `evidence`, and the cheapest unevidenced option, `@fast`, is written to the row's `trace.argmin`.

After `@fast` has been tried on this class and 10 of 12 attempts passed verification, its posterior is `Beta(2.75 + 10, 2.25 + 2)` = `Beta(12.75, 4.25)`, `p = 0.75`. Only `fast`'s cascade changes:

```text
fast:   third (medium)  8.000
        second          1 + 0.25 · [0.7 ·  8.000 + 0.3 · 15] =  3.525
        first           1 + 0.25 · [0.7 ·  3.525 + 0.3 · 15] =  2.742       C(fast)   =  2.742
```

`2.742 < 5.730`, and the candidate now has at least 5 effective outcomes, so, if the class confidence, permissions and floor allow it, `enforce` sends this dispatch to `@fast`. In `advise` the orchestrator is told so in a `Route hint`; in `shadow` the row records `switched: true` and nothing else happens.

## Cost units and zero-cost models

**One unit per decision (D5).** All candidates of one decision are compared in the same unit: **USD** only if every candidate is USD-comparable, that is, has at least 3 measured attempts, or is priced in the catalog and has a token profile (its own or its class's) to price; otherwise **`costRatio` units for all of them**. The two are never mixed. `U` in USD is scaled by the USD price of one `costRatio` unit (the cheapest candidate's); if that cannot be computed, the decision falls back to ratio units. `tax` is 0 in ratio units, since there is no exchange rate between the two.

**Unpriced is not free (D6, A1).** A model is *unpriced* when its catalog `cost` is empty or every field of every price entry (all tiers) is 0. A step whose reported cost is `0` for an unpriced model is stored as **unknown** (`null`), not as zero; its tokens are still stored. A positive reported cost for an unpriced model is kept (a host measurement), and a priced model's `0` stays `0`. An unpriced candidate without 3 measured attempts has no USD estimate, so a decision containing one runs in ratio units. When this was measured (the owner's 2.5.0 `anthropic` and `hybrid-2` presets) every tier model was unpriced in the live catalog, so decisions and estimated savings were in `costRatio` units; any unpriced tier model gives the same result.

**Context-tiered prices (A10).** A catalog price list may hold entries keyed by context size; the entry is picked by the request's input size.

**Subscription providers (D6).** `opencode`, `opencode-go` and `github-copilot` report catalog prices that are relative weights, not what is billed (the Copilot billed amount is not used by the host). The engine uses them as weights only, and the cost doctor says so (`subscription-pricing`).

## When `enforce` switches a dispatch

`enforce` replaces the orchestrator's choice only if **all** of these hold (D9, A16, A23, A24, A27):

1. `C(best) < (1 − margin) · C(chosen)`: **strictly** less. Exactly at the boundary the choice is kept, and `best == chosen` is never a switch. `margin` is `0.2` by default (`[0, 0.9]`).
2. The task facts' confidence is at least `routing.minClassConfidence` (0.7). Below it, the engine does not read the store for that dispatch at all.
3. The candidate agent's **evaluated** permissions cover `needs` (never inferred from the agent id; `grants` count unconditional allows only, so an agent with `bash: ask` never covers `shell`), and the parent is allowed to start it.
4. The candidate is not below `enforcement.escalate.floorTier`.
5. **Evidence gate.** A candidate is eligible as `best` only if it has at least **5 effective outcomes on its own key** (`class × agent × model#variant`), or ranks strictly above the orchestrator's pick. *Effective* means the recorded verdicts and false refusals after decay: each outcome loses weight with a half-life of `routing.outcomes.halfLifeDays` (14), and one key holds at most `routing.outcomes.maxEffectiveSamples` (50). Five outcomes recorded weeks ago can therefore count for fewer than 5, and outcomes on other keys (another class, another model or variant) do not count. On a role key ([Roles mode](#roles-mode-84)) an independent grader's verdict counts 0.5, so a role key checked only by graders needs about twice as many verdicts (10 fresh ones) to pass the gate, and verdicts of graders that are not independent never count. The gate filters the candidate set *before* the argmin (A27). The unfiltered argmin is logged in the row's `trace.argmin` when it differs from `best`. Priors alone never move a dispatch down or sideways.
6. **Never down on high risk without detection:** a dispatch with `risk == high` and `d == none` (detection none) is never moved to a lower rank, judged per rank (kernel `neverDown`). The rank it is compared against is the pick's **capability rank** (A34): the highest rank of any preset rung on the pick's model (its exact `model#variant` first, else any rung on that model), never below its rank as a candidate. A role agent's candidate rank stays capped at the class's owning tier (A25), but that cap does not apply when the agent is the pick, so `@general` on the parent's `opus#xhigh` counts as heavy and is not moved to the medium tier. Under the same rule a candidate on the pick's own model at the same rank with a lower-effort variant (for example the heavy tier's `opus#high` against an `opus#xhigh` pick) is excluded too. `d` here is the weaker of the route line's claim and the prompt's `[acceptance]` block (see [The route line](#the-route-line)). The "strictly above the pick" exemption of rule 5 is measured against the same capability rank.
   On OpenCode v2 a candidate at the pick's rank is also excluded when both rungs have a built-in capability score and
   the candidate's is lower (a weaker model at the same rank, not only a lower variant of the pick's model). The exemption
   of rule 5 stays rank-only: a higher score at the same rank still needs evidence. A lower-scored rung of the same
   tier is therefore a target of exploration (opt-in) and of a role resume's `rungAbove` test. Without scores (v1, an
   unscored rung) the rule is the one above.
7. The prompt does not carry `pin`, and the dispatch is not a resume.

Otherwise the orchestrator's choice stands and the row records `kept` with the reason.

**Floor lifts.** Independently of the engine's cost decision, in `enforce` a native `subagent` dispatch below `enforcement.escalate.floorTier` is lifted to the floor tier's base rung (today only the `delegate` tool honoured the floor). The lift happens only if the parent may start that agent and its evaluated permissions cover the task's needs; otherwise it is skipped. Two more conditions: **a pinned dispatch (`[route … pin]`) is never lifted** (the lift sits behind the `enforce && not pinned` branch, and only runs when the engine did not switch the dispatch itself; a pinned resume is likewise left as named), and **the lift needs the host's agent list**: the floor tier's agent must be found in it (and be permitted, not primary and not hidden), so when the list is unavailable the dispatch is not lifted. A lifted row has `switched: true` and a reason starting `lift:floor`. That is **policy, not an engine decision on evidence**: `routing:stats` counts lifts on their own `Floor lifts` line and leaves them out of the enforced-switch, failed and verified counts, and the dogfood rule that picks the final mode (D17: "no switched dispatch ended in a `fail` verdict") does not count them.

## The classifier and its backends

The classifier is never an agent (D3): it never registers with the host, never appears in the protocol and never creates a session. It runs in this order, and a later stage only runs when the earlier one is unsure:

1. **Rules (always).** A local, deterministic classifier: the `taskPatterns` keywords of your configuration, shape gates (length, multi-step and enumeration markers, path counts), high-risk terms (security, credentials, destructive operations, migrations, releases, money), the class's implied needs (`mechanical`/`implement` → `edit`; `debug` → `edit`, `shell`), and a `cwd` check for `external_dir`. It is free and measured in microseconds.
2. **The route line**, when present, overrides the fields it names.
3. **A model backend**, only if `routing.classifier.backend` is not `rules` **and** the class confidence is still below `routing.minClassConfidence`. A backend's label replaces the rules' class only if it is one of the classes the rules matched (or the rules matched none); otherwise the rules class stands, and a backend's confidence is capped below `minClassConfidence` unless it agrees with the rules (A19).
4. **`unknown`.** The engine then keeps the orchestrator's choice and records nothing for learning.

The classifier's confidence only decides whether the *class* is trusted (D4). It never enters `p_k`, which comes from verified outcomes only. Every backend call is bounded by `timeoutMs`, never retried, and a failure or timeout yields `unknown`; a backend can never block or fail a dispatch. `backend != rules` without `model` is a validation error: the classifier model is never picked for you.

| Backend | Where the state goes | `model` | Also required | Notes |
|---|---|---|---|---|
| `rules` (default) | nowhere | not used | nothing | |
| `host` | the provider of the model you name, through the host's `generate` call with **your** credentials | `provider/model[#variant]` | nothing | **Experimental**, see [Known limits](#known-limits-and-experimental-parts). |
| `openai-compatible` | `<baseUrl>/chat/completions` | the model id on that server (the part after `provider/`) | `baseUrl` (the `/v1` root) | `apiKeyEnv` optional: no key, no `Authorization` header (local servers). `samples: 3` takes a majority vote and uses the agreement as confidence. A `json_schema` `response_format` is tried first and dropped for later calls if the server rejects it. |
| `typesafe` | `<baseUrl>/v1/systemone` (TypeSafe "choice" questions) | sent as the request's `model` | `baseUrl` (required at load); `apiKeyEnv` (checked at call time: without it the backend disables itself and logs why) | There is no built-in URL: a missing `baseUrl` disables the backend with a logged reason. TypeSafe returns a calibrated confidence, so `samples` is ignored. |

`apiKeyEnv` names an environment variable; the key itself is never stored in the config, and it is read at each call, so setting the variable later enables the backend without a reload.

### Examples

**Ollama on this machine** (nothing leaves it):

<!-- engine-example: ollama -->
```jsonc
{
  "routing": {
    "engine": "advise",
    "classifier": {
      "backend": "openai-compatible",
      "model": "ollama/qwen3:4b",
      "baseUrl": "http://localhost:11434/v1",
      "timeoutMs": 3000
    }
  }
}
```

**OpenCode Go.** Two ways. Through the host, with the credentials OpenCode already holds for that provider (the `host` backend, experimental):

<!-- engine-example: opencode-go-host -->
```jsonc
{
  "routing": {
    "engine": "advise",
    "classifier": { "backend": "host", "model": "opencode-go/deepseek-v4.1-flash", "timeoutMs": 10000 }
  }
}
```

Or directly, since OpenCode Go serves an OpenAI-compatible API (the endpoint is the one in OpenCode's Go documentation; confirm the model id for your subscription; not exercised live in this release's QA):

<!-- engine-example: opencode-go-http -->
```jsonc
{
  "routing": {
    "engine": "advise",
    "classifier": {
      "backend": "openai-compatible",
      "model": "opencode-go/deepseek-v4.1-flash",
      "baseUrl": "https://opencode.ai/zen/go/v1",
      "apiKeyEnv": "OPENCODE_API_KEY"
    }
  }
}
```

**TypeSafe.** The vendor's documented host is `https://api.typesafe.ai`; the plugin never assumes it, you set it:

<!-- engine-example: typesafe -->
```jsonc
{
  "routing": {
    "engine": "advise",
    "classifier": {
      "backend": "typesafe",
      "model": "typesafe/default",
      "baseUrl": "https://api.typesafe.ai",
      "apiKeyEnv": "TYPESAFE_API_KEY"
    }
  }
}
```

The TypeSafe model name above is a placeholder for whatever model your TypeSafe account exposes. The idea of letting an external classifier see the agents and the work and decide came from issue #73; here it is an optional, bounded, off-the-critical-path backend, and the rules result is always computed first.

**Per preset.** `routing.classifier.presets.<name>` overrides `backend` and `model` while that preset is active (matched like `/preset`: exact, then case-insensitive). A key that matches no preset is accepted but noticed.

## Privacy

What a classifier backend may send off your machine is bounded by D14, and by trust rules about who may configure it.

- **The state.** A model backend receives: the dispatch `description`, the first `[acceptance]` block (whole or omitted, never cut), and the head of the prompt, at most `routing.classifier.maxStateChars` characters in total (default 2000, range 200–20000). `[route …]`, `CAP:` and `VERIFY:` lines are removed. **Never** file contents, the orchestrator's system prompt or session history. Fenced code blocks, and indented code blocks, are replaced by a placeholder rather than sent.
- **Secrets are scrubbed first** (environment-style names, quoted JSON keys, "password is …", URL credentials, PEM blocks, common token shapes, long high-entropy runs), before anything is bounded. A raw answer and any logged reason pass through the same scrubber.
- **Credential policy gate (by design, D14).** A dispatch **never reaches a backend** when its text, the description plus the first 20 000 characters of the prompt, matches any of these:
  - a **credential word**, as a whole word and case-insensitively: `password(s)`, `passwd`, `passphrase(s)`, `secret(s)`, `credential(s)`, `api key(s)`, `access key(s)`, `private key(s)`, `ssh key(s)`, `signing key(s)` (the space, `_` or `-` may separate the two words), **`token(s)`**, `bearer`, `authorization`, `oauth`. `tokenizer` is not a hit; "the token budget" is;
  - an **env-style name**: `…_TOKEN`, `…_SECRET`, `…_PASSWORD`, `…_PASSWD`, `…_API_KEY`, `…_ACCESS_KEY`, `…_PRIVATE_KEY`, `…_CREDENTIAL(S)`, or any upper-case name ending in `_KEY` (`OPENAI_KEY`), with or without a value;
  - a reference to a **`.env` file**;
  - a **PEM header** (`-----BEGIN … PRIVATE KEY`, `-----BEGIN … CERTIFICATE`);
  - anything the **scrubber would redact** by shape (a named assignment, "password is …", URL credentials, `Authorization:` headers, `curl -u`, `mysql -p…`, provider token shapes). A redaction that is only the scrubber's **entropy guess**, such as a long hex run (a commit hash) or another long random-looking identifier, does **not** skip the backend: the text is redacted and the redacted state is still sent.

  The dispatch is then classified by rules only, no backend call is made, and the row's `trace.backendSkipped` is `"credentials"`. This is a policy, not a defect: it errs on the side of not sending, so a task that merely **mentions** a token or a key is not sent to a model backend either. If many of your dispatches mention these words, expect `trace.backendSkipped` on their rows and rules-only classes for them.
- **Known limits of the scrubber** (accepted, QA-1.2-34/35/36): lowercase and camelCase key names are not redacted by shape (a credential *word* around them still trips the gate); the redaction of guessed secrets does not skip the backend; a 32+ character secret made only of letters is not redacted by the entropy rule (a credential word near it is). Do not send task text that holds secrets to a backend you do not control, and prefer a local backend (Ollama) for `enforce`.
- **Option order is shuffled** per call, options always include `other`/`unknown`, and a disagreement between two orders lowers the confidence to 0. Instructions and option descriptions are English.
- **Transport.** An API key is never sent over plain `http:` to a non-loopback host; `baseUrl` must be `http(s)` without embedded credentials; the effective host is logged once at creation.
- **Who may configure it (A18).** `routing.classifier.{backend, model, baseUrl, apiKeyEnv, presets}` and `routing.outcomes.path` are honoured only from the bundled `tiers.json` and the **global** override file. In a project-local override (`<repo>/.opencode/opencode-model-router.overrides.jsonc`) they are dropped with a one-time warning, so cloning a repository cannot point your task text at someone else's server.
- **Project budgets (A35).** A project may only tighten `routing.classifier.maxStateChars`, `routing.classifier.samples` and `routing.classifier.timeoutMs`: the effective value is `min(lower-layer value or default, project value)`. Widening attempts are clamped with an A18 notice. `routing.engine`, `routing.profile` and `routing.margin` remain project-configurable because they choose among the user's configured tiers and D9 never-down guards hold in every mode.
- **What `host` adds.** The `host` backend calls the host's `generate` with an explicit model, under your credentials, with the prompt the plugin renders. Whether the host prepends anything of its own to that request was not verified (QA-1.2-17); the D14 bound above covers what the plugin sends, not what the host might add.
- **The files the engine writes** (below) hold typed facts, keys, reason codes and counts, not the task text.

## Roles and native agents

`routing.roles` maps a class to an ordered list of agent ids that become candidates **in addition to** the router tiers (which are always in every ladder). On OpenCode v2 the default is:

```jsonc
{ "search": ["explore"], "implement": ["general"], "debug": ["general"], "review": ["general"] }
```

- `roles: {}` disables native candidates. A `roles` you write replaces the default as a whole (no per-class merge, also across override layers).
- A native or user agent is a candidate with, as rungs, **its own configured model first** (from the host's agent list; for example the owner's `agent.explore.model = anthropic/claude-haiku-4-5`), then the rungs of the router tier that owns the class in the static taxonomy, applied by a per-call `model` override. An agent without a configured model gets an own-model rung on the parent's model.
- A candidate must be `mode != primary`, not `hidden`, and permitted for the parent. The permission filter reads the agent's **evaluated** permissions against the task's `needs`: with the host's native permissions `explore` is read-only (`glob`, `grep`, `read`, `subagent`, `webfetch`, `websearch`) and is excluded when `needs` contains `shell` or `edit`; `general` has the full set. The host re-checks permissions after the hook rewrites `agent` (`Subagent denied: …`), so the filter runs before any swap.
- The built-in agents `build`, `plan`, `title`, `summary` and `compaction` cannot be subagents; naming one is accepted and noticed, and the engine skips it.
- **No nested delegation, ever.** The plugin never raises the host's `subagent_depth`; the delegation depth guard stays as it is.
- Priors for a native agent come from the rank it inherits: the role it is listed under, or the matching rung's rank when its own model equals a preset rung (the lower of the two).

## Roles mode (#84)

With `routing.delegation: "roles"` on OpenCode v2 the orchestrator dispatches **role agents** (`explorer`, `researcher`, `runner`, `implementer`, `reviewer`, `architect`, `general`) and the router picks the tier of each dispatch. The roles themselves (authority, budgets, work roots, the authority ladder, `router_run`) are described in [`ROLES.md`](./ROLES.md); this section is the engine side. Tier dispatches (a tier agent named explicitly) are routed exactly as above, and `routing.roles` (native agents as candidates) does not apply to a role dispatch.

- **One tier order.** `roleTierOrder(cfg)` is the active preset's tier order (`costRatio` order, adjusted by built-in capability score on OpenCode v2 without ever inverting `fast`/`medium`/`heavy`; else listing order), restricted to tiers that have a rung. Role tier ranges, `tierBounds` and the role ladder all use it, so the window and the ladder cannot disagree on tier names.
- **The window.** `tierBounds` gives `[floor, ceiling]`: the role's range raised to the authority floor (grant × effective detection × risk × scope, [the table](./ROLES.md#tier-floor)), `escalate.floorTier`, the running rung on a resume and a raise recorded after a verification FAIL. A route-line `tier=` pin is honoured inside the window, lifted to the floor (`lift:authority`, `lift:floor`) or clamped to the ceiling (`clamp:ceiling`).
- **The role ladder** (`buildRoleLadder`). The candidates are, for every tier of the window in tier order and then rung order, the rungs on that tier's own model, each run by the role agent (origin `role`, outcome key `class|role:<agent>|provider/model#variant`) at the tier's rank; a `model#variant` already listed on a lower tier is kept once. The static default is the class's taxonomy tier clamped into the window (`default:clamp:floor` / `default:clamp:ceiling`; no class tier → the floor). `roleEscalatePolicy` models the raise path the runtime takes: after a verification FAIL the router raises the child to the next tier of the window on its next resume, one tier per FAIL (no retry on the same tier, no variant step, no effort bump, no cost ceiling), so the policy is the window's tiers with the window floor as `floorTier`, `maxAttemptsPerTier` 0 and one attempt per tier of the window. A role dispatch never escalates above its ceiling or starts below its floor; the role ladder's simulated paths (`simulate.ts`) use the same policy, so they price exactly that raise path.
- **Classification of a role dispatch.** The classifier runs with the dispatch's own work root as its `cwd`: the validated `root=` of the route line, or on a resume of an exactly bound child its bound root, else the session directory (so an absolute path inside the work root is no `external_dir`). A resume is decided on the facts of the dispatch it resumes (class, confidence and needs; risk and scope the max of both, raise-only). For a **dynamic** role (`implementer`, `general`) a route-line `needs=` replaces the needs the text implies: the listed needs plus the route class's implied needs (`network` ⇒ `shell`) are the dispatch's needs, whether or not the text names them (the route line's needs are merged into the facts first, `applyRouteLine`, and the text's other needs are then dropped), always inside the role max. Without `needs=`, `class=` keeps the needs the text itself names plus the route class's implied needs, so the class it replaced takes its implied needs with it. Fixed roles and dispatches without a route line are unchanged.
- **`trace.needTerms`.** A role dispatch's decision row lists why each need could be there, before any narrowing, as `<need>:<term>` entries. A term is never free task text. A needs-table term is named by the rule `term` of `trace.riskSources` follows, decided once from each term's pattern (#194, #200): a term whose pattern has a gap or a separator (`\s`, a negated class such as `[^\n]`, a blank, an unescaped `.`, `*`, `+` or `{m,n}`; for example `run the tests` or `remote … push`) logs its id in the needs table (`term-<n>`, counted within that need's terms), never what it matched, also when the prompt joins the words with hyphens: "remote acme internal push" and `remote-acme-push` are both `network:term-5`. A single-token term logs the matched vocabulary word (lower-cased; one word of letters and hyphens, at most 40 characters; an open term only its literal stem), else its id. The other terms are `url` for a URL, `path` for an absolute path outside the `cwd`, `implied-by-<need>`, `route-line`, `class=<class>` (the implied needs of the rules' class and of the final class) and `resumed-dispatch`. Rows written before #200 keep the words they logged; they are not rewritten.
- **`trace.riskSources`.** A role dispatch's decision row records `base` (the rules class's base risk), `rules` (the vocabulary/needs/scope estimate), `routeLine` (the explicit `risk=` claim, or `null`), `facts` (the classifier's merged risk, including any accepted backend raise), optional `resumedDispatch` (the inherited risk), and `effective` (the risk actually used, identical to `facts.risk` on the row). The merge is raise-only; every proposal equal to `effective` is a joint winner, not a tie-break. Thus a high `routeLine` with lower `rules` is orchestrator-only high, lower/absent `routeLine` with high `rules` is router-only high, and both high records both. Optional `term` is the first high-risk vocabulary hit under the classifier's section/negation rules: a single lower-cased word of at most 40 characters (an open term such as `deploy\w*` is named by its stem, `deploy`, never by the rest of the prompt's word), else `term-<n>` in the high-risk table (case-sensitive credential terms follow the ordinary terms). Commands and other multiword matches use the table id, never arguments, credential names or surrounding prompt text; so does every term that can span words, also when the prompt joins them with hyphens (`npm-acme-internal-publish`). Observability only: no change to facts, routing, bounds or reasons. Older rows omit the field and remain readable.
- **`decideRole`.** The base is the pinned rung or the static default; on a resume it is raised to the running rung (`resume:running`), or, when the running model is not a candidate, to the first rung at its capability rank (`resume:off-ladder`) or the window ceiling when that rank is unknown (`resume:off-ladder:lift`) — never below the running rung. Then the tier-mode kernel runs with that base as the orchestrator's pick and the window floor as `floorRank`: the A27 evidence gate and the A34 never-down rule apply unchanged. `enforce` applies the kernel's switch, except on a resume (`kept:resume`, logged only); `shadow` and `advise` log it; `static` dispatches the base and writes no row. An empty window refuses the dispatch (`window:no-candidates`); there is no fallback to the tier ladder. The dispatched rung is always inside `[floor, ceiling]` (I2), and the router always sets the per-call `model`: an explicit caller `model` is kept only when it lies inside the window and the dispatch is not pinned.
- **Exploration** (`routing.exploration.rate`, global only, default `0`, at most `0.2`). Only under `enforce`, only when the effective detection is `deterministic`, never on a pinned, resumed or high-risk dispatch. The targets are the candidates at or above the floor and strictly below the static default. Two draws `u, v` are seeded by the decision id: `u < rate` dispatches target `⌊v · |targets|⌋` (reason `explore`, `switched` false). The row records `explore` and `propensity` = P(dispatch) under this ε-greedy mixture, `(1 − rate) · [dispatch = exploit] + rate / |targets| · [dispatch ∈ targets]` (1 when no draw was possible). It is the one documented exception to D9 "never down".
- **Rows.** A role dispatch's own decision row (not under `static`) carries the role extension `role`, `tier`, `grant`, `detection`, `boundsReasons`, `explore` and `propensity`, plus the child's current `binding` on a resume. Bindings and outcome signals are written later as **annotation rows** that share the dispatch's `decisionID` and are never counted as dispatches: `note:binding:<kind>` (field `binding`) when a child binds, and `note:signal:<kind>:<pass|fail|none>` (field `signal`) for each signal. `/router stats` breaks dispatches down by role and tier.

## The session-aware ladder

The ladder is what happens **after** a failed verification of a `delegate` dispatch (the `delegate` tool is opt-in, `experimental.verifiedDelegateTool`). The escalation ladder itself (retry, then escalate, within `maxTotalAttempts` and the cost ceiling) **always runs**, with or without a `routing` block, on v1 and on v2: that is the `2.2.0` ladder, unchanged. What a `routing` block adds on OpenCode v2 is **variant steps and session resume**: they are on only when `enforcement.escalate.variantSteps` resolves to `auto`, which is its default with a `routing` block and `none` without one (A15); on v1 it is always `none`.

**Order of decisions** (the `2.2.0` code order, which the golden tests pin): accept → give up on `unverifiable` → max total attempts → cost ceiling → **variant step** → retry within the tier → escalate.

- **Variant steps before model steps (D10).** A failed attempt first retries on the **same model's next variant** (catalog order, validated against the model's `variants`), on the same child session, with the ladder's forcing message, before the ladder pays for a bigger model. A variant step does **not** consume `maxAttemptsPerTier` but **does** count toward `maxTotalAttempts` and the cost ceiling. A child without a variant counts as `default` and sends no effort; the ladder never emits a variant the model lacks (A9).
- **Where the ladder comes from.** Explicit `candidates` of the tier, else the catalog's variants of the tier's model. A catalog ladder is capped at `enforcement.escalate.effortBumpMax` (default `xhigh`) **independently of `effortBump`**, so with the default the live `claude-haiku-4-5` ladder loses `max`; explicit `candidates` are not capped. Set `effortBumpMax: "max"` or list `max` in `candidates` to use it.
- **Budget reserve (A17, A17a).** When variant steps are on, a variant step or a plain retry is taken only if `maxTotalAttempts − totalAttempts − 1 ≥ H`, `H` being the number of ladder tiers above the current one; otherwise the ladder escalates. The reserve applies only when variant steps are enabled for the session. Every action carries the `costRatio` of the rung it runs and the runner charges that, not the tier's base ratio.
- **No repeats.** The ladder records the highest rung run per model and never re-runs a `(model, variant)` that already failed in the same ladder. An escalation into a tier whose base is already covered enters at the first rung above the one reached, or skips the tier when none exists. A same-model tier is skipped only when it has no variant above the reached one.
- **A tier with both `variant` and `effort`/`thinking`/`reasoning` (A20)** stays on the effort-bump path only (an empty variant ladder), so effort is never delivered twice. The cost doctor reports it (`variant-effort`) and suggests dropping `effort` and listing `candidates`. On the bundled `anthropic` preset **every** tier carries `effort` (`fast` `medium`, `medium` `high`, `heavy` `xhigh`), so that preset has **no variant steps and no cross-tier resume** until you drop `effort` and list `candidates`. On `hybrid` the Anthropic `fast` and `heavy` tiers carry `effort` and the OpenAI `medium` tier does not, so only its `medium` tier has variant steps. **When a tier's `effort` differs from its `variant`,** the request runs the `effort` (the agent's effort option wins over the stored variant, measured in probe H7b), while the outcome keys, decision rows and `routing:stats` name the `variant`; what the tier learns is then filed under a rung that is not what runs. The cost doctor reports it as `variant-effort` while variant steps are on (the default whenever a `routing` block exists; its fix, dropping `effort` and listing `candidates`, removes the mismatch too) and as `effort-variant-mismatch` when they are off (`variantSteps: "none"`): one warning per tier either way. On the bundled presets `effort` and `variant` agree.
- **`variantSteps: "none"`** disables variant steps **and** session resume: every attempt is a fresh child, exactly as in `2.2.0`.

**Resume or start fresh (D11, A5, A29).** A retry or escalation **resumes** the child session (`sessionID`, plus `model`, plus `agent` when the role changes; history is kept) when

```text
lastStepTokens + estimatedTokens(next prompt) < routing.sessionReuse.maxContextFraction × inputBudget(next model)
```

with `inputBudget(m) = limit.input ?? (limit.context − limit.output)` of the **next** model, the estimate being characters / 4 of the forcing message plus the dispatch prompt, and `lastStepTokens` the **largest** step token count seen in the current execution (conservative: it only causes more fresh starts). Otherwise a fresh session starts exactly as before. Both numbers are logged. Host auto-compaction runs but does not guarantee the next prompt fits.

A resume is also refused, and a fresh child started, for these reasons:

| Reason | Meaning |
|---|---|
| `unknown-tokens` | The child's last-step context is not known (no step event, or the child's execution end was not seen within the 1 s the runner waits for it). |
| `invalid-variant` | The target variant is not in the live catalog (checked before the call). The attempt runs on a fresh child, charged at the tier's ratio, with the effort override when the variant names an effort level. |
| `bare-model-after-variant` | An escalation would send a bare `provider/model` to a child whose stored variant was set by an earlier step. **Measured on 2.0.22 (Phase 3.2):** the host does **not** keep the old variant: it stores `#default`, and on a same-model resume the top level keeps the old effort while the model's default effort travels in-band (sonnet after `#low`: in-band `high`; opus: none; OpenAI luna after `#high`: in-band `medium`). The guard stays as a safety choice: that was seen at the host-to-provider boundary only, and provider acceptance of in-band effort is unverified. |
| `effort-path` | An escalation across a tier that configures `effort`/`thinking`/`reasoning`. **Measured on 2.0.22 (Phase 3.2):** after an agent switch on a resumed child, on a **same-model** switch the previous agent's effort stays at the top level and the target's goes in-band, and the target's takes effect **only if the provider honours in-band effort**; on a model change the top level carries the target's effort. The guard stays: provider acceptance of in-band effort is unverified, so the least trusted path still starts fresh. |
| child gone / not a child of this session / host started another child | The runner rejects the resume and starts a **fresh child for the same attempt**, without charging an extra failed attempt. The registry is installed early, but the resume decision row is enqueued only when matching progress or the completed result confirms the child's identity; a stray resume leaves no phantom `resume: true` row. |
| a refused resume | The host rejected the resume (for example a permission re-check on an agent switch); the attempt fails and the ladder continues. |

A resume needs a `routing` block (A15), a model catalog, and the child's execution end (waited for at most 1 s). The routine resume/fresh decisions are logged only with `MODEL_ROUTER_TRAJECTORY_DEBUG=1`; the unusual ones (a refusal, an invalid variant) always are. The catalog is cached; a hung catalog call is not repeated.

**Effort delivery depends on the provider route (A7).** What the host **sends** was measured on OpenCode 2.0.22 in Phase 3.2 ([probe H7 and scenario 7](./qa/cost-aware-routing/phase-3.2.md)), against scripted providers:

- **Anthropic Messages route** (`claude-sonnet-5-5`, `claude-opus-5-5`): a same-model variant change on a resumed child travels **in-band** as `{"role":"system","output_config":{"effort": …}}` and the top-level effort is unchanged (the host's stated intent is cache preservation; not measured). A bare start sends no effort; a resume at `#high` sends `high` in-band. `claude-haiku-4-5` variants map to `thinking.budget_tokens` at the top level.
- **OpenAI Responses route** (`gpt-6-luna`, `gpt-6-sol`): a same-model variant step arrives in-band as `{"type":"configuration_update","reasoning":{"effort": …}}` with the top-level `reasoning.effort` unchanged; a model **and** variant change sets the top-level `reasoning.effort`; a bare model after a variant sends the model's **default** effort (the host stores `#default`, it does not keep the old variant).

**What is proven is host emission only.** Whether api.openai.com or api.anthropic.com honour the in-band effort is **unverified**. The smoke tests assert what the host sends to a scripted provider; they cannot show what a real provider did with it. Treat "the variant step really raised the effort" as unproven until a real-provider check.

## Outcomes, the decision log and statistics

Everything is written under one directory, `routing.outcomes.path` (global override only), by default the directory that already holds the `*.scorecard.log` files, `<os tmpdir>/opencode-model-router-trajectory`.

| File | Content |
|---|---|
| `outcomes.json` | The scoreboard: per key, the Beta counts, measured USD/tokens, false refusals, variant-step successes. Written atomically (temp file and rename), at most every 30 s, flushed on `session.idle` and `session.deleted`, never on a dispatch's hot path. An unparseable file is moved aside as `outcomes.corrupt.<time>-<pid>.json` (the newest 3 are kept) and the store starts clean. |
| `decisions.jsonl` | Append-only, one JSON row per line; rotated at about 5 MiB (3 generations kept, `decisions.<time>-<pid>.jsonl`). A batch or concurrent processes may exceed the cap; the live size is checked again immediately before rotation. |
| `timings.jsonl` | Append-only, one `dispatch-timing` row per finished or abandoned child dispatch. See [Timing logs](#timing-logs-and-the-duration-estimator). |
| `turns.jsonl` | Append-only, one `orchestrator-turn` row per turn of a root session. See [Timing logs](#timing-logs-and-the-duration-estimator). |
| `advisor-notice.<hash>.json` and `.lock` | The cost doctor's notice state, one pair per project. See [The cost doctor](#the-cost-doctor). |

**Decision rows** (`kind: "decision"`): `v`, `ts`, `sessionID` (the orchestrator), `decisionID`, `mode`, `childSessionID` (null for a fresh dispatch decided before the child exists), `facts` (`class`, `risk`, `scope`, `needs`, `confidence`, `source`), `chosen` and `best` (each `{ key, agent, origin, model, variant }`), `switched`, `pinned`, `unit` (`usd` or `ratio`), `costs` (`C(k)` per candidate key), `confidence` (the class confidence × n/(n+5) of the winner: reported, not decisive), `reason`, `step` (`dispatch`, `variant`, `retry`, `escalate`), `resume`, and `trace`: how many route lines the prompt carried (`routeLines`: `count`, `conflict`, `edgeOnly`), what the backend did (`backend`: `status`, `latencyMs`, `label`, `rejected`, `disagrees`), `backendSkipped` (`"credentials"`), and the A27 `argmin` (the cheapest option the evidence gate held back). Role dispatch traces additionally carry `needTerms` and `riskSources` (the risk proposals and effective winner(s), with an optional bounded vocabulary label; see [Roles mode](#roles-mode-84)). Routed dispatch rows also carry (A34) `detection`, `{ effective, claimed? }`: the depth the kernel used (the weaker of the route line's `d` and the prompt's `[acceptance]` block), plus the route line's claim only when it differs; and `capability`, `{ pick, dispatched }`: the pick's capability rank and the capability rank of what the host was handed after the legacy hook (`null` = unknown). Rows written before A34 do not have these fields and are still read. A ladder attempt's row carries the delegation's class confidence.

**When the row is written (QA-G-A2).** A routed dispatch's row is written when the adapter commits the final input, i.e. after the legacy hook chain has let the call through. A call that the chain rejects writes no row. **Known limit:** if the host then fails a fresh dispatch (the call ends without a child), its row stays; no retraction row is written.

**Reasons.** A decision row's `reason` starts with the kernel's reason code **once** (the kernel's own leading `kept: ` or `switched: ` is dropped, so a row no longer reads `switched: switched: …`), then its text with the compared costs: `switched`, `kept:best-is-chosen`, `kept:margin`, `kept:evidence`, `kept:pinned`, `kept:class-confidence`, `kept:no-candidates`, `kept:chosen-not-candidate`, `kept:invalid-config` or `kept:unresolved` (the dispatched agent resolves to no model, so nothing could be priced and nothing is registered; the row's choice key is `unknown/unknown`). Six more prefixes mark **policy**, not an engine decision, and keep the kernel's own decision after `engine decision:`: `lift:floor` (a floor lift, a fresh dispatch or a resume), `kept:resume` (a resume, never switched), `kept:resume:running` (a resume rewritten to the agent the child runs), `kept:resume:pinned` (a pinned resume sent as named), `kept:resume:named:needs` and `kept:resume:named:never-down` (A34: the rewrite to the running agent was refused because that agent cannot cover the resume's needs or is no longer startable, or because it would go below the pick's capability on high-risk work without detection, so the resume is sent as named; when it is also floor-lifted the row starts `lift:floor` and keeps this reason after `engine decision:`). Every `kept:resume…` row is a resume row for the statistics (outside every routing metric); `routing:stats` reads `kept:evidence` and `lift:floor` by prefix and resumes by the `resume` flag.
**Verdict rows** (`kind: "verdict"`) and **refusal rows** (`kind: "refusal"`) reference the decision and the key. A refusal that follows a `pass` of the same attempt turns it into a failure in both the store and the statistics; the refusal row then carries `overrides: "pass"`.

**What the store covers: trusted classes only (QA-2.1-10).** Verdict rows, refusal rows and the store itself are written only for dispatches whose class confidence reached `routing.minClassConfidence` and whose class is not `unknown`. A below-threshold dispatch still has its decision row. So `routing:stats` shows **more dispatches than verdicts by design**, and the verdict and false-refusal rates describe trusted classes only (the output says so in a footnote). Read `Dispatches` against `Pass + Fail + Unverifiable` before judging agreement or savings: with the rules classifier a share of dispatches (long briefs, ambiguous wording) sits below the threshold. **Role dispatches have fewer verdict rows still:** a role dispatch checked by an LLM grader that is not independent of it (tier below the producer's, the same model, or unknown) writes no verdict row and no signal row, and moves no store evidence; an independent grader's verdict is a verdict row (store weight 0.5) plus a `grader` signal row, never a `verdict` signal row. The other signal rows of a role dispatch (`run`, `incomplete`, `redispatch`, `budget`, `authority`) are routing statistics only: `routing:stats` reads them, and they never move the outcome store the kernel reads.

**Deferred verification is invisible to the rates.** The verdicts of deferred verification (`VERIFY:deferred`, `finishDeferred`) and of `router_verify` replays are not recorded, so a deferred dispatch has a decision row and no verdict row. Only synchronous verifications feed the scoreboard.

### Timing logs and the duration estimator

Two more append-only logs sit next to `decisions.jsonl` in the same directory. They are written on OpenCode v2 whatever `routing.engine` is (`static` included), once the router wires the recorder (Phase 2.1); the recorder needs no store, no flusher and no decision log. Until it is wired, the files stay empty or absent. Neither log holds prompt, output or tool text; every field is a counter, a timestamp or a label: a single token of 1 to 256 printable non-whitespace ASCII characters (`/^[!-~]{1,256}$/`, so `anthropic/claude-sonnet-5-5#low` passes and free text cannot). In a timing row an invalid role, class, scope, tier or model is written as `unknown` instead of losing the row; the ids (`callID`, session ids) stay strict. The writer refuses (one warning per log) any row the reader would not accept again, including a negative or non-finite time, and the reader skips such lines. Both rotate like `decisions.jsonl`: at about 5 MiB, 3 generations kept, named `timings.<time>-<pid>.jsonl` and `turns.<time>-<pid>.jsonl`. Appends to one file are serialized within the process and a rotation never renames over an existing generation. A write failure is logged once per kind and the rows are dropped, never retried; rows written by a newer schema (`v` above 1) are skipped on read.

**One recorder per directory.** `acquireTimingRecorder({ dir, now })` hands every plugin instance of a process the same recorder for a directory (reference-counted; `release()` once). They share the open dispatches, the root turns and the event-id dedupe, so an event delivered to two instances is counted once. An end event id is consumed only when it closed an open dispatch; step and prompt ids only for a tracked root session. The caller observes rows with the `onRow` option and feeds the estimator with `durationSeamsFor(sideLogs, now)`.

**Keys.** An open dispatch is keyed by its `callID`, known when the dispatch starts; `bindChild(callID, childSessionID)` attaches the child session once the host's result names it (the last call wins), and the host's end events find the dispatch through the child. `cancelStart(callID)` drops a rejected call without a row and `setBackground(callID, flag)` sets the flag once the host acknowledged it. A second start for a child that still has an open dispatch leaves the older one open; a `bindChild` confirmed by the host's result closes every older open call of the same child as `unknown` at the new start, and an outcome closes the oldest open call of the child. An outcome or a capacity signal for a child with no open call is remembered for 10 minutes (at most 200 of each) and applied at the bind when its time is not before the start. A start that never got a child writes no row. `classifyCapacity({ type, status })` maps a provider error to `rate-limit` (`provider.rate-limit`; unknown type with status 429), `overload` (`provider.internal` with status 529; unknown type with 529) or `usage-limit` (`provider.quota`), else `null`.

**`timings.jsonl`** (`kind: "dispatch-timing"`): one row per child dispatch that finished or was abandoned.

| Field | Meaning |
|---|---|
| `v`, `ts` | Row version (1) and the time the row was written. |
| `parentSessionID`, `childSessionID`, `callID` | The orchestrator, the child and the tool call that started it. |
| `role`, `class`, `scope`, `tier`, `model` | What was dispatched: the role agent (or agent) id, the task class and scope, the tier and the model. |
| `background` | Whether the dispatch ran in the background. |
| `startedAt`, `endedAt`, `durationMs` | Epoch milliseconds; `durationMs = endedAt − startedAt`, never negative: an end before the start (clock skew) is clamped to 0 and the row is written as `unknown`. |
| `outcome` | `succeeded`, `failed`, `interrupted` or `unknown`. A start still open after 6 hours is closed as `unknown` by the sweep. A forward clock jump of more than 6 hours (a suspended machine) therefore closes every running dispatch as `unknown`; no estimate uses those rows. |
| `capacity` | `null`, or the last provider capacity signal seen while the dispatch was open: `rate-limit`, `overload` or `usage-limit`. |

**`turns.jsonl`** (`kind: "orchestrator-turn"`): one row per turn of a root session that had at least one step. A turn is one run of the orchestrator: it ends when that run ends (the root session's `session.execution.*` event; under background-first dispatch the kickoff and each wake-up are runs that no prompt starts, so each writes its own row, whatever dispatch is still open), at the next prompt of that session, or when the sweep finds it idle: the sweep writes only turns without a step for 30 minutes (`turnIdleMs`), so a turn still receiving steps is never split; shutdown (`flush()`, `dispose()`, the last `release()`) writes every open turn. Fields: `v`, `ts`, `sessionID`, `turn`, `steps`, and the token counters summed over the turn's steps, `input`, `cacheRead` and `cacheWrite`. `turn` is 1-based **per process**: a restart numbers from 1 again. Only root sessions are aggregated; every step and prompt refreshes the recency of its root session.

**The duration estimator** answers "how long does a dispatch of this role, class and scope usually take?" from `timings.jsonl`, with `p50` and `p90`, the sample count and where the answer came from:

- **Fallback.** Exact `(role, class, scope)` first, then `(role, class)`, then `role`, then a fixed prior of 480000 ms (`p50 = p90`, 0 samples, source `prior`). A level answers `p50` only with **at least 5 samples**; with fewer, the next coarser level is tried.
- **`p90` needs a tail.** `p90` comes from a level only with **at least 10 samples**; otherwise it comes from the next coarser level that has 10, else from the prior (and is never reported below `p50`). `p50` keeps the 5-sample rule, so a thin level can report its own `p50` next to a coarser `p90`.
- **Which rows count.** Only rows with `outcome: "succeeded"`. A row slowed by a provider capacity signal (`capacity` not `null`) is excluded: a rate limit or an overload says nothing about how long the work takes. A row that ended more than a day after the estimator's clock is ignored (a clock jump wrote it).
- **Window.** The newest 50 rows of a key, and only those that ended within the last 30 days.
- **Percentiles** are nearest rank: the value at position `ceil(p × n)` of the sorted durations.

A row seen twice (from the file and live) counts once. An unreadable file leaves the estimator on the prior; it never fails a dispatch.

### `/router stats` and `npm run routing:stats`

The statistics report includes **D17 mode (use the DF4→DF5 enforce-period window)**: `n/a (0 enforced switches)` when no dispatch was switched under enforce; otherwise `enforce` with zero failed enforced switches, or `advise` with any failed enforced switch. At DF5, run `routing:stats` with the enforce period's `--since` / `--until` boundaries; this line is a recommendation from that window, not an automatic config change or proof that unverified dispatches passed. Failures of shadow/advise would-switches, pinned dispatches, resumes and policy floor lifts do not decide D17.

**The script does not read the router config.** When `routing.outcomes.path` is set, pass `--dir <routing.outcomes.path>` explicitly (for example `node scripts/routing-stats.ts --dir "D:\\routing-outcomes"`); otherwise it reads the default temp trajectory directory, not your configured store.

Both print the same table for a time window. On OpenCode v2, when the directory holds timing or turn rows, they also produce the same text for the same store and window (the sections below); on v1 `/router stats` prints the base report only, byte for byte as before. `/router stats [--since <ISO>] [--until <ISO>] [--json] [--dir <path>]` flushes the live store first, then renders; `npm run routing:stats -- --since <ISO>` (PowerShell swallows a bare `--`: write `npm run routing:stats '--' --since <ISO>`) reads the files. The script is plain Node with type stripping (**Node 22.18 / 23.6 or newer**; the plugin itself runs on Node 22 and later), is a repository tool and is **not part of the npm package**; `/router stats` is the in-session equivalent. `--dir` means what `routing.outcomes.path` means.

| Line | Meaning |
|---|---|
| `Dispatches` | Decision rows of the `dispatch` step in the window: routed `subagent` dispatches (resumes and floor lifts included) plus the `delegate` runner's first attempts. Ladder retries and escalations are in the resume-vs-fresh table instead. |
| `Routed dispatches` | `Dispatches` minus `Delegate first attempts`: the denominator of the resume line. |
| `Delegate first attempts` | First attempts of the `delegate` tool's runner, recorded without an engine pick (`best` is null). Counted on their own line, outside agreement. |
| `Floor lifts` | `lift:floor` rows: policy, not engine decisions. |
| `Pinned` | Rows with `pinned: true` (their `best` is still computed). |
| `Agreement` | `best == chosen` over non-pinned routed rows that have a `best`. |
| `Switched` | Rows with `switched: true` over non-pinned routed rows, how many of them were `enforce` rows, and how many of those ended in a `fail` verdict or a false refusal. Floor lifts excluded. In `shadow`/`advise` this is the would-switch count. |
| `Estimated savings` | `Σ C(chosen) − C(best)` over non-pinned routed rows, in the decision unit (`ratio` or USD). Not a measurement. |
| `Variant steps` | Variant steps taken and their pass rate. |
| `Orchestrator resumes` | `task_id`/`sessionID` dispatches. A resume is never switched, so it is **outside every routing metric** (agreement, switched, savings, per-class and per-key dispatch counts, the evidence gate) and reported only here; its verdict still counts for the key the child ran on. |
| `Kept for lack of evidence` | Fresh routed dispatches whose decision was `kept` for reason `evidence` (A27). |
| `High-risk d=none rows that ran below the pick's capability rank` | The D9 never-down audit (A34): routed dispatch rows (fresh and resumed) with `risk == high` and `detection.effective == none` whose `capability.dispatched < capability.pick`, out of those that record both ranks. **Expected 0.** `n/a` when no row in the window records `detection` and `capability` (rows written before A34). |

Below the table: **By class**, **By key** (dispatches, attempts, pass/fail/unverifiable, pass rate, false refusals and refusal rate, USD per attempt over the key's lifetime; **these are raw lifetime counts of the window's rows and the store, not the decayed effective counts of the evidence gate**, so a key can show 5 attempts and still be below the gate), **Gated by evidence (`trace.argmin`)** and **Resume vs fresh** (`variant`, `retry`, `escalate` rows). The `trace.argmin` table counts every row in which a cheaper candidate without evidence existed, **including rows where the chosen dispatch was best anyway**, so it is not the same quantity as `Kept for lack of evidence`. The script prints notes (no outcome data, skipped lines, a rotated log) on stderr; `/router stats` appends them after the table.

`/router stats` itself exists on v1 and v2; only the two sections below are new, and only v2 renders them (v1 prints the base report byte for byte as before). They come from the [timing logs](#timing-logs-and-the-duration-estimator); `scripts/routing-stats.ts` renders them whenever the store holds rows of that kind in the window, and leaves them out otherwise:

- **Dispatch durations**: a table with one line per role (`Role`, `p50`, `p90`, `n`; seconds), over the timing rows of the window. It uses the estimator's own rules (succeeded rows without a capacity signal, nearest rank) at the role level, but without the 50-row, 30-day and 10-sample-`p90` limits: the window is the one you pass with `--since` / `--until`, and each role shows its own percentiles however few the samples.
- **Orchestrator cache-read share**: one line, `Orchestrator cache-read share: p50 …%, p10 …% over N turns`: the p50 and the p10, over the turns of the window, of `cacheRead / (input + cacheRead + cacheWrite)` per turn (nearest rank; turns with no tokens are left out). A low p10 means some turns re-read little of the cached prefix.

With `--json` (v2 and the script) the same data is the keys `durations` (an array of `{ role, p50, p90, n }`, durations in **milliseconds**) and `cacheShare` (`{ p50, p10, turns }`, shares between **0 and 1**). Each key is absent when the window holds no rows of its kind. The side logs also count as outcome data: a directory with only `timings.jsonl` or `turns.jsonl` does not print `no outcome data`, and their unreadable or newer-schema lines are reported on stderr like the decision log's (`skipped N unreadable timing-log line(s)`, `skipped N timing-log row(s) written by a newer version`; `turn-log` for the other file). The usage text of `--help` is shared with v1 and does not list these keys.

## The cost doctor

The cost doctor looks for money and reliability problems **outside** the routing decision that you can fix. It is part of the bare `/router` view (the `Cost doctor` section; on v2 with a `routing` block `/router` asks the host for its agent list and model catalog, waiting up to 3 s each) and sends at most one short notice.

**Findings.** Each carries a severity (`warning`: costs reliability or silently disables something; `saving`: a concrete way to spend less; `info`: explains a number), the file the fix belongs to and, where safe, a JSON snippet: `fix (opencode.json)` for the host's own configuration, `fix (opencode-model-router.overrides.jsonc)` for this plugin's.

| Id | Severity | Fires when |
|---|---|---|
| `title-model-unset` | saving | All of these hold: the host's agent list and the model catalog are known; the `title` agent has no model (`agents.title.model` unset); **the session's model is known** (the last root-session turn's provider; before the first turn the check is skipped); the host finds no small model of that provider (the host picks the title model as `agents.title.model`, else a small model of the session's provider, else the session's own model); a priced, title-eligible model exists in the catalog; and **when the session's own model is priced, that candidate is cheaper than it** (when the session's own model is unpriced the finding still fires, without a price comparison). The suggestion is the cheapest priced model the host would accept, from your catalog. There is no `summary` finding: no consumer of a `summary` model was found in the host. |
| `model-not-in-catalog` | warning | A rung's model, or a tier's, is not in the live catalog, **or is there but not usable**: its `enabled` is not true or its status is `deprecated`. |
| `no-tool-support` | warning | A rung's model does not support tool calls. |
| `variant-not-offered` | warning | A configured variant is not offered by the model. |
| `effort-not-offered` | info | A tier's `effort` is not among the catalog's variant ids. |
| `variant-effort` | warning | A tier has `variant` together with `effort`/`thinking`/`reasoning` (A20): its variant ladder is empty. Fires only when `variantSteps` resolves to `auto` (a `routing` block and no explicit `none`): with variant steps off the finding does not apply. |
| `effort-variant-mismatch` | warning | A tier sets `variant` **and a different** `effort`: the request runs the `effort` (the agent's effort option wins over the stored variant, measured on 2.0.22 in Phase 3.2, [H7b](./qa/cost-aware-routing/phase-3.2.md)), while the outcome keys, decision rows and `routing:stats` name the `variant`, so what the tier learns is filed under a rung that is not what runs. Fires only while `routing.engine` is not `static` **and variant steps are off** (`variantSteps` resolves to `none`); with variant steps on (the default whenever a `routing` block exists), `variant-effort` fires for the same tier instead, and its fix (drop `effort`, list `candidates`) removes the mismatch too (one warning per tier, QA-3.2-R2-1). The snippet sets `variant` to the effort when the catalog offers it. The shipped presets do not have this shape. A configuration-shape finding: listed for an unmodified bundled tier, never announced. |
| `rejected-candidates` | warning | Candidate variants are ignored: not offered by the catalog, unranked, or not above the previous rung. |
| `foreign-candidates` | info | Candidate rungs on other models, which variant steps never walk (the engine prices them as dispatch options only). |
| `covered-tier` | info | A tier is skipped on escalation because an earlier tier on the same model already covers its base. |
| `variant-ladder-budget` | info | A tier has at least `maxTotalAttempts − 1` variant steps: a failing delegation can spend its whole budget on that tier's variants (the reserve still keeps an escalation reachable). |
| `attempts-without-variants` | info | `maxAttemptsPerTier` is 1 (its default) and variant steps resolve to `none`: a failed verification re-runs the same rung once in a fresh child, then escalates to the next, more expensive tier; variant steps would retry a higher variant on the same session first, **on tiers without `effort`/`thinking`/`reasoning`** (A33: the one retry comes first, the ladder does not escalate straight away). It is **not reported when every tier on the ladder sets effort** (the bundled `anthropic` preset), because variant steps would change nothing there (A20). Needs an `enforcement.escalate` block. |
| `unpriced-model` | info | A model in a ladder is unpriced (D6). |
| `subscription-pricing` | info | A model's provider is a subscription provider; catalog prices are relative weights. |
| `dominated-rung` | info | OpenCode v2 only: a rung of the active preset costs more than another rung without a higher capability score (built-in Artificial Analysis scores and price table, so both are external data). Reported once per rung, against the cheapest rung that dominates it. Rungs without a score (other providers, or any rung off v2) are never compared. A configuration-shape finding: listed, never announced. |
| `capability-evidence` | info | OpenCode v2 only: for one task class, a rung with a LOWER built-in capability score passed more first-attempt verifications than a higher-scored rung of the active preset: both rungs have at least 20 first-attempt verdicts (a refusal counts as a failure) in the last 7 days, the gap is 0.10 or more and the one-sided two-proportion z is 1.64 or more. Evidence, not a verdict: the work routed to each rung differs. Silent without statistics, off v2, for unscored rungs and below those thresholds. |
| `native-role-unmatched-rung` | info | A role agent's own model matches no preset rung, so it is priced at the owning tier's first rung (live engine only). |
| `tier-agent-unavailable` | warning | A router tier's agent is absent, hidden or primary; the engine is then inert for it. |
| `classifier-model-missing` | warning | `classifier.model` of a `host` backend is not in the catalog. |
| `role-separation` | warning | Roles mode: an `agents` entry named like a shipped role breaks the separation rule (I4); it is dropped and the shipped role stays. |
| `roles-on-legacy-host` | info | `routing.delegation: roles` on OpenCode v1, where it does nothing. |
| `role-budget-low` | warning | Roles mode: a role ran out of budget in at least 20% of its dispatches (5+ dispatches). |
| `role-range-clamped` | info | Roles mode: a role's tier range or budget was placed on the preset's tiers or clamped. |
| `role-binding-unknown` | warning | Roles mode on v2: **fresh** child sessions that could not be bound to a role dispatch (`binding: unknown`, `resume: false`) in the last 7 days; resumed rows do not warn. |
| `role-child-stale-resume` | info | Roles mode on v2: resumed unknown-binding rows in the last 7 days (pending), or stale resumes refused by this process (cleaned, process-lifetime count). Suggests `{"routing":{"orphans":{"resume":"refuse"}}}` only when the setting is `"allow"`; otherwise no snippet. Never produces a cost-doctor notice. |
| `native-explore-aliased` | info | Roles mode: the host's native `explore` is aliased to the `explorer` role. |
| `roles-none-enabled` | info | Roles mode on v2 with no enabled role: the orchestrator gets the tier protocol. |
| `role-usage-share` | info | Roles mode: share of role dispatches versus dispatches that named a tier directly. |

Suggestions come from the live catalog only and never from hard-coded model ids ("cheapest" means lowest `input + output` price among priced models). A check that cannot know (no catalog, no agent list) says nothing.

**The notice.**

- **Inert without a `routing` block**; a block as small as `routing: {}` activates it. `routing.advisor.enabled: false` turns the doctor off; `routing.advisor.notify: false` keeps the `/router` section and never notifies.
- Only `warning` and `saving` findings can notify, and the seven configuration-shape findings (`variant-effort`, `effort-variant-mismatch`, `rejected-candidates`, `foreign-candidates`, `covered-tier`, `variant-ladder-budget`, `effort-not-offered`) are quiet on an **unmodified bundled tier**, which is the shipped preset, not yours. Findings about your environment (`model-not-in-catalog`, `no-tool-support`, `variant-not-offered`, `tier-agent-unavailable`) always notify.
- A notice is sent when a finding the user was not told about appears, or as a reminder after 7 days; a set that only shrank is not news. The check runs at most once per `routing.advisor.noticeIntervalHours` (default 24; never more often than hourly).
- **Delivery.** The notice is a **synthetic transcript entry** (`ctx.session.synthetic`, description `Model router cost doctor`, `resume: false`, so it does not start a turn), handed over from the `chat.message` hook for the root session. It is **not** part of the user's message. It arrives one user turn late: the check runs in the background after the first orchestrator turn. A failure to deliver is logged and the notice is lost (the state already says "delivered"). Where the host has no such call (v1, which has no doctor anyway) a notice is a log line.
- **State and throttle, per project.** In `advise` and `enforce` the state is persisted with a lock in the outcomes directory: `advisor-notice.<sha256(project dir)[0:12]>.json` and `advisor-notice.<…>.lock`, so a pending notice for one project is never delivered into another. A notice left by a previous process is delivered at the message after **this** process's own check confirmed the same findings (else it is dropped). A lock is stale after 30 s of file time and is taken over by one process only. In `static` and `shadow` the notice is logged with a **memory-only** throttle and **no file is written**. The older single-file names `advisor-notice.json` and `advisor-notice.lock` are obsolete, are never read and may be deleted by hand.

## OpenCode v1

OpenCode v1 is unchanged in every mode (D1). With no `routing` block nothing differs from `2.2.0`, byte for byte (the v1 goldens pin it). With a `routing` block on v1:

- the block is parsed and validated; `routing.engine` is coerced to `static` with one log line per process, `[model-router] routing.engine ignored on OpenCode v1`; `variantSteps` is ignored; nothing is recorded; there is no cost doctor. `/router stats` (listed only when the config has a `routing` block) still runs on v1, but there is no live store to flush: it reads only what an earlier v2 run left in the outcomes directory, and prints nothing new from v1 itself.
- **One opt-in effect (A28): the roles line.** When you set `routing.roles` explicitly on v1 and name at least one agent that is a subagent, not hidden and available, the static `R:` line gets a ` | by class: c→@agent` suffix listing those agents as destinations for their classes. It is prose only: no model override, no engine. The agent list comes from the host's `client.app.agents()`, cached for 60 s and fetched only when `roles` is set; on a failure the line stays the shipped one. The first turn after start has no roles line (the list is fetched in the background); it appears from the second turn. `roles: {}` means "no roles": nothing is fetched and nothing changes.
- `/annotate-plan` adds nothing for the engine on v1 (and none under `static`): `[route …]` lines are emitted only where the engine will strip and honour them.

## Known limits and experimental parts

- **Project static opt-out (QA-G-R2-1):** a project's `engine: static` opt-out depends on the host delivering each tool call once to that project's plugin instance, as measured on 2.0.22/2.0.24. The receiving live instance acts; directory ownership does not suppress it. Process-wide call claims prevent duplicate live routing, but cannot enforce a static project's opt-out on a host that also delivers its call to another live location.

- **The advise hint can still affect the prompt cache.** For a given class and unchanged agent description, the hint changes only when the recommended destination changes (including gaining or losing a recommendation), not when live outcome numbers change. A different class also changes its class label. It is absent in `enforce`. The cache-read share remains unmeasured; DF5 must compare the orchestrator's cache-read share with the hint on against the `shadow` baseline (QA-2.2-10 / QA-G-A1).
- **Credential-skip diagnostics are coarse.** `backendSkipped: "credentials"` records that the backend was skipped, but does not identify which credential-detection signal fired.
- **`delegate` producers have no false-refusal detection.** `onFalseRefusal` is wired only on the native-subagent result path, not the runner's `delegate` producers; zero-call capability hand-backs there do not feed refusal outcomes.

- **Hard exits can lose buffered data.** Up to ≈30 s of queued decision/verdict/refusal rows plus an unsaved snapshot can be lost on a hard exit. Graceful `dispose()` flushes; persistence errors or a busy snapshot lock can still prevent that final best-effort save.

- **Cross-process snapshots use a bounded file lock.** `outcomes.json.lock` covers the read/merge/write/rename transaction; a busy lock leaves the snapshot pending for the next flush, without blocking dispatch. Like the advisor lock, a lock older than 30 s by mtime is reclaimed. A process suspended for more than that lease (or competing stale-lock recovery) can still race; this is not a distributed/fenced lock. Foreign EWMA deltas past the sample cap remain approximate.

- **The `host` classifier backend is EXPERIMENTAL.** The plan's live check at checkpoint DF3 asked for `source: "host"` on **both** steps of a batched `/annotate-plan` sample. That was not observed. What was observed live is that the backend **was consulted**: the probe's decision row shows backend status `ok`, a latency of 1688 ms and the label `other`, with no `backendSkipped`, so the host's `generate` call, the model resolution and the credentials worked end to end for that call. A backend answer that only confirms `other` does not change the rules' facts (a backend label replaces the rules' class only when it is one of the classes the rules matched, A19), so the run proves the transport, not that the backend improves a classification. Until a live run shows `source: "host"` where the backend changed or confirmed a rules class, treat the backend as experimental and prefer `rules` or a local `openai-compatible` backend. Unknowns recorded by the QA review that no live run has settled: whether the host prepends instructions to the request, whether the one-label answer always comes back as plain text, and whether an abandoned call is cancelled by the abort signal. The HTTP backends have not been run against a real service; they are covered by unit tests against fake transports.
- **Effort delivery is proven at the host's edge only** (A7, see [the ladder](#the-session-aware-ladder)). Phase 3.2 measured what OpenCode 2.0.22 sends on the Anthropic Messages and the OpenAI Responses routes, against scripted providers. Whether the providers honour the in-band effort is unverified, which is why both fresh-start guards stay.
- **The rules classifier is conservative, not clever.** In the dogfood run, long QA and review briefs leaned to `design`, and a file-listing task was labelled `review` at confidence 0.5, below the 0.7 threshold, so no outcome was recorded for it. Check the share of below-threshold dispatches before trusting agreement numbers.
- **Not recorded:** deferred verification and `router_verify` verdicts (see above).
- **A decision row is not retracted when the host fails the dispatch** (QA-G-A2). The row is written once the hook chain lets the call through; a fresh dispatch the host then fails keeps its row.
- **The never-down audit needs the row reader to keep `detection` and `capability`.** The writer has logged both fields since A34. As of this release the log reader (`parseLogLine` in `outcomes/persist.ts`) rebuilds each row from the fields it knows and drops new ones, so `routing:stats` read from disk prints the audit line as `n/a` until the reader copies them. The counting itself is tested on in-memory rows.
- **Fresh-child registration is a heuristic** on the host's `session.created` event (parent, agent, title, then the oldest waiting dispatch); `execute.after` corrects a wrong claim, but steps already recorded keep their key. Waiting dispatches are claimable for 120 s.
- **No exploration in tiers mode.** For tier dispatches the engine only learns from what gets dispatched. It does not try cheaper rungs on purpose; an unevidenced cheaper candidate gets its first outcomes only when the orchestrator (or a floor, or an upward switch) puts work there. Exploration exists only for role dispatches in roles mode, off by default ([Roles mode](#roles-mode-84)).
- **The numbers of a run are evidence of behaviour, not a benchmark.** The release's own dogfood measured the plan's workload (implementation- and QA-heavy, with pinned heavy dispatches).

## Where things live

| Part | Code |
|---|---|
| Config surface, defaults, `resolveRouting` | `src/router/config.ts` |
| Classifier: rules, route line, scrubber, backends | `src/routing/classify/` |
| Outcome store, cost accounting, persistence, statistics | `src/routing/outcomes/` (`scripts/routing-stats.ts`) |
| Decision kernel, ladders, the `R:` line, plan annotation | `src/routing/engine/` |
| Hook wiring: dispatch decision, hint, runtime | `src/routing/wire/`, `src/compat/v2-hooks.ts` |
| Cost doctor | `src/routing/advisor/` |
| `/router stats`, `/annotate-plan`, the v1 roles line | `src/routing/commands/` |
| Variant ladder and resume planning | `src/escalate/ladder.ts`, `variants.ts`, `resume.ts` |

The v2 adapter passes the plugin these host hooks through the legacy plugin context built in `src/v2.ts` (alongside the older `routerChildRunner`, the delegate runner's host client): `routerCatalog` (the host's model catalog for the dispatching location, read for prices, variants and limits), `routerAgents` (the host's agent list for that location), `routerGenerate` (the host's `generate` call, present only when the host has one; the `host` classifier backend uses it), `routerSynthetic` (the call that writes a synthetic transcript entry; the cost doctor's notice uses it), `routerOnIngest` (hands the plugin's single telemetry ingest back to the adapter, so the event loop feeds the instance that also receives the verdicts) and `routerHost` (`"v2"`, which is how the plugin knows which host it runs on). A host without them gets log lines or no feature, never an error.
