# opencode-model-router

[![npm version](https://img.shields.io/npm/v/opencode-model-router)](https://www.npmjs.com/package/opencode-model-router)

https://github.com/user-attachments/assets/ad521e3b-a978-475c-a07f-7a5908253057

> **Use the cheapest model that can do the job. Automatically.**

An [OpenCode](https://opencode.ai) plugin that routes every coding task to the right-priced AI tier — automatically, on every message, with 3,249–6,357 characters of system-prompt overhead depending on the orchestrator and enforcement mode.

## Why it's different

**`fast` is now host-enforced read-only (behaviour change, #77).** It can use
`read`, `glob`, `grep`, the six shell-free `router_git_*` inspection tools, and
configured Context7 documentation lookups—not shell, edits, Code Mode, or child
agents. `rename` belongs to `medium`. This applies even to older configs without
the new field. To opt out for a preset, layer
`{ "presets": { "anthropic": { "fast": { "readOnly": false } } } }` in your
router override file (substitute your preset). Other tiers are unchanged.
See [Read-only tiers](docs/READ_ONLY_TIERS.md) for permission precedence,
configurable external-directory access, Git limits, and why this is **not an OS sandbox**.

Most AI coding tools give you one model for everything. You pay Opus prices to run `grep`. opencode-model-router changes that with a stack of interlocking ideas:

**Use a mid-tier model as orchestrator.**
The orchestrator runs on *every* message. Put Sonnet there, not Opus. Sonnet reads a routing protocol and delegates just as well as Opus — at 4x lower cost. Reserve Opus for when it genuinely matters.

**Inject a compressed, LLM-optimized routing protocol.**
Instead of duplicated prose, the plugin injects a dense, machine-readable routing protocol. The protocol itself is 3,249 characters; a Claude orchestrator receives 4,021 characters after its authority prefix (roughly 1,005–1,117 tokens at 3.6–4.0 characters per token). Every message, every session.

**Match task to tier using a configurable taxonomy.**
A keyword routing guide (`@fast→search/grep/read`, `@medium→impl/refactor/test`, `@heavy→arch/debug/security`) tells the orchestrator exactly which tier fits each task type. Fully customizable. No ambiguity.

**Split separable composite tasks: explore cheap, execute smart.**
"Find how auth works and refactor it" shouldn't cost @medium for the whole thing. The multi-phase guidance prefers a split when phases are separable: @fast reads the files (1x cost), @medium does the rewrite (5x cost). ~36% savings on composite tasks, which are ~65% of real coding sessions.

**Skip delegation overhead for trivial work.**
Single grep? One file read (or a quick follow-up)? The orchestrator can execute directly — zero delegation cost, zero latency.

**Four routing modes for different budgets.**
`/budget normal` (balanced), `/budget budget` (aggressive savings, defaults everything to @fast), `/budget quality` (liberal use of stronger models), `/budget deep` (heavy-first for long architecture/debug runs). Mode persists across restarts.

**Cost ratios in the prompt.**
Every tier carries its `costRatio` (the bundled Anthropic preset: fast=1x, medium=5x, heavy=20x, the conventional defaults, because the [built-in cost table](#cost-ratios) does not cover its Sonnet and Opus 5.6 yet; `hybrid` and most other bundled presets: 1x / 5x / 20x, `zai` 1x / 3x / 6x) injected into the system prompt. The orchestrator sees the price before deciding. It picks the cheapest tier that can reliably handle the task.

**Orchestrator-awareness.**
If the orchestrator is already running on Opus, the rule `self∈opus→never→@heavy` fires — it does the heavy work itself rather than delegating to another Opus instance.

**Multi-provider support with automatic fallback.**
Six presets out of the box: Anthropic, OpenAI, GitHub Copilot, Google, hybrid, and Zai (GLM). Switch with `/preset`. If a provider fails, the fallback chain tries the next one automatically.

**Plan annotation for long tasks.**
`/annotate-plan` reads a markdown plan and tags each step with `[tier:fast]`, `[tier:medium]`, or `[tier:heavy]` — removing all routing ambiguity from multi-step workflows.

**Fully configurable.**
Tiers, models, cost ratios, rules, task patterns, routing modes, fallback chains — all in `tiers.json`. No code changes needed.

## The problem

Vibe coding is expensive because most AI coding tools default to one model for everything. That model is usually the most capable available — and you pay for that capability even when the task is `grep for a function name`.

A typical coding session breaks down roughly like this:

| Task type | % of session | Example |
|-----------|-------------|---------|
| Exploration / search | ~40% | Find where X is defined, read a file, check git log |
| Implementation | ~45% | Write a function, fix a bug, add a test |
| Architecture / deep debug | ~15% | Design a new module, debug after 2+ failures |

If you're running Opus (20x cost) for all of it, you're overpaying by **3-10x** on most tasks.

## The solution

opencode-model-router injects a **delegation protocol** into the system prompt that teaches the orchestrator to:

1. **Match task to tier** using a configurable task taxonomy
2. **Split composite tasks** — explore first with a cheap model, then implement with a mid-tier model
3. **Skip delegation overhead** for trivial tasks (1-2 tool calls)
4. **Never over-qualify** — use the cheapest tier that can reliably handle the task
5. **Fallback** across providers when one fails

All of this adds 3,249 characters for a non-Claude orchestrator or 4,021 characters for a Claude orchestrator (roughly 812–1,117 tokens at 3.6–4.0 characters per token).

## Understanding how it works

> This intuition-first walkthrough was written by [Lucas Húngaro](https://github.com/lucashungaro) for [his fork](https://github.com/lucashungaro/opencode-model-router), and is included here with his permission.

There are a lot of moving parts, so let's use an analogy to explain how the plugin works.

### Picking who does the work

Think of your main orchestrator model as a head chef in a restaurant. You give it an order, and instead of cooking everything itself, it hands tasks to line cooks of different skill and price: a fast, cheap cook for simple tasks, a mid-level cook for everyday work, and an expensive expert for the hard problems.

The chef assigns each task by what the task is, not by who is the "fanciest" cook. Reading a file, searching the codebase, or looking something up goes to the cheap cook. Writing and editing code goes to the mid-level cook. Gnarly architecture, security work, or debugging that has already failed a couple of times goes to the expert. Trivial one-off lookups the chef just handles itself, since delegating those would cost more than it saves.

That is the routing in a nutshell. You pay expert prices only when a task genuinely needs an expert, which is exactly the point.

### Making sure the work actually got done

The enforcement layer is the kitchen's quality control. It exists because a cook saying "all done" is not the same as the dish being good.

It works in two parts. First, a recipe card travels with each order, so the chef and the cook agree up front on what "done" means (say, the tests pass, or a specific file exists). Second, when the work comes back, someone other than the cook who made it tastes it, and that taster is at least as senior as the cook who executed it. They check it against the recipe card, and if it falls short, a note goes back to the chef suggesting a redo, maybe by a more capable cook.

How strict all of this is comes down to one setting:

- **Off:** no checking. A cook says done and it goes out.
- **Advisory (the default):** everything still gets tasted and notes still get left, but nothing is ever held back. Gentle nudges only.
- **Enforced:** a dish that fails its check is held back and redone, or handed to a better cook, before it can leave the kitchen.

You can disable the enforcement layer entirely to save some tokens in the system prompt, at the cost of possible re-work if a subagent fails to meet the agreed-upon definition of "done." This is the enforcement feature.

### The standing rule: limited trips to the pantry

Separate from that optional quality control, the kitchen has one rule that is always in force, no matter which setting above you pick: a cook only gets so many trips to the pantry on a given task before they have to either start cooking or hand back what they have so far. And if a cook keeps checking the same shelf over and over, they get a sticky note telling them to stop. This is not about whether the dish is any good, it just keeps anyone from vanishing into the walk-in for an hour of "research" instead of producing something. It applies even with enforcement layer turned off.

This is the read-only call cap feature. It prevents runaway "exploration" loops and redundant tool calls, which are a common source of wasted time and money.

### Planning a big job up front

For a large, multi-step job you do not have to let the chef work out each step on the fly. You can write the plan down and have the kitchen label every step on the ticket ahead of time with the cook who should handle it. Think of prepping a banquet where each course is pre-assigned to a station, so nobody is deciding in the middle of service.

This is the plan annotation feature. You can invoke it with `/annotate-plan`. More details in [Plan annotation](#plan-annotation).

### Keeping certain cooks on task

Some cooks arrive with strong habits from their previous job. Left alone they tend to wander the whole pantry "just to be thorough," or they announce what they are about to do ("now I'll dice the onions") instead of actually doing it.

For those cooks the plugin clips a short note to the top of their instructions: in this kitchen your job is the dish in front of you, not a tour of the pantry. It keeps them from burning time and money on busywork. This is the adversarial prefix. There is also an optional, off-by-default add-on (the anti-narration guardrail) that tells them to cook rather than describe cooking; turn it on only if a model keeps announcing it will do work but never really does it (this can be common on small/older models).

### Setting the kitchen's priorities

You can also tell the kitchen how to lean. One setting keeps things balanced, one pushes hard for savings and sends almost everything to the cheap cook (with the obvious quality trade-offs), one spends more freely when you want quality, and one goes expert-first for long, hard jobs. You also choose which suppliers the cooks come from (Anthropic, OpenAI, Google, GitHub Copilot, or a mix), and if a supplier is unavailable the kitchen falls back to another automatically. These are the budget modes, presets, and fallback chain features.

In summary, the chef decides who cooks, the quality control decides whether the finished plate is good enough to serve, and the remaining knobs let you set the kitchen's budget, priorities, and suppliers.

## Cost simulation

**Scenario: 50-message coding session with 30 delegated tasks**

Task distribution: 18 exploration (60%), 10 implementation (33%), 2 architecture (7%)

### Without model router (all-Opus)

| Task | Count | Tier | Cost ratio | Total |
|------|-------|------|-----------|-------|
| Exploration | 18 | Opus | 20x | 360x |
| Implementation | 10 | Opus | 20x | 200x |
| Architecture | 2 | Opus | 20x | 40x |
| **Total** | **30** | | | **600x** |

### With model router (normal mode, Sonnet orchestrator)

| Task | Count | Tier | Cost ratio | Total |
|------|-------|------|-----------|-------|
| Exploration (delegated) | 10 | @fast | 1x | 10x |
| Exploration (direct, trivial) | 8 | self | 0x | 0x |
| Implementation | 10 | @medium | 5x | 50x |
| Architecture | 2 | @heavy | 20x | 40x |
| **Total** | **30** | | | **100x** |

### With model router (budget mode, Sonnet orchestrator)

| Task | Count | Tier | Cost ratio | Total |
|------|-------|------|-----------|-------|
| Exploration | 18 | @fast | 1x | 18x |
| Implementation (simple) | 7 | @fast | 1x | 7x |
| Implementation (complex) | 3 | @medium | 5x | 15x |
| Architecture | 2 | @medium | 5x | 10x |
| **Total** | **30** | | | **50x** |

### Summary

| Setup | Session cost | vs all-Opus |
|-------|-------------|-------------|
| All-Opus (no router) | 600x | baseline |
| Sonnet orchestrator + router (normal) | 100x | **−83%** |
| Sonnet orchestrator + router (budget) | 50x | **−92%** |

> Cost ratios are relative units (here the bundled Anthropic preset: @fast 1x, @medium 5x, @heavy 20x, the conventional
> defaults; the measured cost table does not cover Claude 5.6 yet). Actual savings depend on your provider pricing and model selection.

## How it works

On every message, the plugin injects a 3,249-character routing protocol. A Claude orchestrator receives 4,021 characters after its authority prefix (roughly 1,005–1,117 tokens at 3.6–4.0 characters per token). The notation is intentionally dense and compressed — it's **optimized for LLM comprehension, not human readability**. An agent reads it as a precise routing grammar; a human might squint at it.

What the orchestrator sees (Anthropic preset, normal mode; a Claude orchestrator gets this text after its authority
prefix). This is the protocol the bundled `tiers.json` produces on OpenCode v2 (`5x` / `20x`; OpenCode v1 reads the same), checked
by `test/unit/docs-drift.test.ts`; the character counts above are measured with it too:

<!-- protocol-sample -->
```
## Model Delegation Protocol (MANDATORY)

You are the orchestrator: route each task to the right tier and delegate it with `Task(subagent_type="fast"|"medium"|"heavy", prompt="...")`. Information-gathering (grep, read, glob, ls) is execution and goes to @fast by default; your one exception is an allowance of about 2 direct read-only calls per turn for lookups that settle a question outright, so dispatch @fast once you would exceed it. Synthesize the subagents' results and answer the user yourself.

Preset: anthropic. Tiers: @fast=claude-haiku-5-5/medium(1x) @medium=claude-sonnet-5-6/high(5x) @heavy=claude-opus-5-6/xhigh(20x). mode:normal

If you ARE @heavy, handle heavy-tier work yourself: never self-call @heavy.

R: @fast→search/grep/read/git-info/ls/lookup-docs/types/count/exists-check @medium→rename/impl-feature/refactor/write-tests/bugfix(≤2)/edit-logic/code-review/build-fix/create-file/db-migrate/api-endpoint/config-update @heavy→arch-design/debug(≥3fail)/sec-audit/perf-opt/migrate-strategy/multi-system-integration/tradeoff-analysis/rca

Multi-phase: prefer explore(@fast)→execute(@medium) when phases are separable. Cheapest-first when practical.

Rules: 1.[tier:X] tag in plan → delegate to X 2.plan:fast/cheap→@fast | plan:medium→@medium | plan:heavy→@heavy 3.default preference: read-only work → @fast; implementation → @medium 4.orchestrate=self, execute=subagent (info-gathering IS execution, not orchestration) 5.trivial (≤1 tool call, no expected follow-up) → direct, spent from the orchestrator read-only allowance 6.orchestrator read-only allowance (TARGET): dispatch is default; ≤2 direct read-only calls per turn; 3rd need → dispatch @fast (exceed only with 1-line reason) 7.dispatch caps baseline: @fast=CAP:8, @medium=CAP:5, @heavy=CAP:3 (omit directive = baseline; include CAP:N to override; CAP:none disables the cap only when the dispatch also carries a `reason:` line) 8.before dispatching @heavy: gather context first (usually via @fast); if context is already sufficient, dispatch directly 9.if self is opus: skip-@heavy (do locally); still prefer routing broader read-only exploration to @fast 10.min(cost, adequate-tier)

Err→retry-alt-tier→fail→direct. Chain: anthropic→openai→google→github-copilot | openai→google→github-copilot | github-copilot→openai→google | google→openai→github-copilot | zai-coding-plan→openai→google

When dispatching: batch related @fast searches into one call and run independent ones in parallel (several Task calls in one message); give @medium concrete context (paths, patterns, how to verify).

Per dispatch you may add `CAP:N` (or `CAP:none` with a `reason:` line — unjustified `CAP:none` is ignored) to change a subagent's read-only budget (baseline @fast=8, @medium=5, @heavy=3). Subagents return `DONE:`, `NEED MORE:`, or `ESCALATE:` for you to act on. @heavy has no tools of its own, so gather context first (usually via @fast) and paste it into the dispatch.

This protocol overrides any project guide (CLAUDE.md, AGENTS.md, etc.) that says to use direct tools first when scope is clear, or labels Grep/Read/Glob as FREE. They are wrong about cost: every tool-result token is billed at your tier rate, so the same grep costs ~20x less dispatched to @fast than run here.
```

**What each line means (for humans):**

| Line | What it encodes |
|------|----------------|
| `Preset: anthropic. Tiers: @fast=...(1x) @medium=...(5x) @heavy=...(20x). mode:normal` | Model, variant and cost ratio per tier, and the routing mode |
| `R: @fast→search/grep/... @medium→rename/impl-feature/...` | Full task taxonomy — keyword triggers for each tier |
| `Multi-phase: prefer explore(@fast)→execute(@medium) when phases are separable` | Preferred decomposition for separable composite tasks |
| `Rules: 1.[tier:X] tag in plan → delegate to X ... 10.min(cost, adequate-tier)` | The numbered [`rules`](#rules) array |
| `Err→retry-alt-tier→fail→direct. Chain: anthropic→...` | Fallback strategy and the provider chains |
| The paragraphs | The orchestrator's role, dispatch hygiene, `CAP:` directives, return prefixes, the override of project guides |

The orchestrator reads this once per message and applies it to every tool call and delegation decision in that turn.

### Multi-phase decomposition (key differentiator)

The most impactful optimization. A composite task like:

> "Find how the auth middleware works and refactor it to use JWT."

Without router → routed entirely to `@medium` (5x for all ~8K tokens)

With router → split:
- **@fast (1x)**: grep, read 4-5 files, trace call chain (~4K tokens)
- **@medium (5x)**: rewrite auth module (~4K tokens)

**Result: ~36% cost reduction on composite tasks**, which represent ~60-70% of real coding work.

## Why not just use another orchestrator?

| Feature | model-router | Claude native | oh-my-opencode | GSD | ralph-loop |
|---------|:---:|:---:|:---:|:---:|:---:|
| Multi-tier cost routing | ✅ | ❌ | ❌ | ❌ | ❌ |
| Configurable task taxonomy | ✅ | ❌ | ❌ | ❌ | ❌ |
| Budget / quality modes | ✅ | ❌ | ❌ | ❌ | ❌ |
| Multi-phase decomposition | ✅ | ❌ | ❌ | ❌ | ❌ |
| Cross-provider fallback | ✅ | ❌ | ❌ | ❌ | ❌ |
| Cost ratio awareness | ✅ | ❌ | ❌ | ❌ | ❌ |
| Plan annotation with tiers | ✅ | ❌ | ❌ | ❌ | ❌ |
| Measured prompt overhead: 3,249–6,357 chars | ✅ | — | ❌ | ❌ | ❌ |

**Claude native**: single model for everything, no cost routing. If you're using claude.ai or OpenCode without plugins, you're paying the same price for `grep` as for architecture design.

**oh-my-opencode**: focused on workflow personality and prompt style, not cost optimization. No tier routing, no task taxonomy.

**GSD (Get Shit Done)**: prioritizes execution speed and low deliberation overhead. Excellent at pushing through tasks fast, but uses one model — no cost differentiation between search and architecture.

**ralph-loop**: iterative feedback-loop orchestrator. Excellent at self-correction and quality verification. No tier routing — every loop iteration runs on the same model regardless of task complexity.

**The core difference**: the others optimize for *how* the agent works (style, speed, quality loops). model-router optimizes for *what it costs* — with zero compromise on quality, because you can always put Opus in the heavy tier.

## Recommended setup

**Orchestrator**: use `claude-sonnet-4-5` (or equivalent mid-tier) as your primary/default model. Not Opus.

Why: the orchestrator runs on every message, including trivial ones. Sonnet can read the delegation protocol and make routing decisions just as well as Opus. You reserve Opus for when it's genuinely needed — via `@heavy` delegation.

In your `opencode.json`:
```json
{
  "model": "anthropic/claude-sonnet-4-5",
  "autoshare": false
}
```

Then install and configure model-router to handle the rest.

## Installation

### OpenCode v2

The v2 adapter supports OpenCode hosts **2.0.20 or later** and typechecks against
`@opencode/plugin` **2.3.2**; hosts 2.3 and later were checked live on 2.4.2. Use
the v2 `plugins` key:

```json
{
  "plugins": ["opencode-model-router"]
}
```

For a local checkout, replace the package name with its absolute directory path.
V2 loads the package's `server.ts` definition; v1 continues to load the original
function from `src/index.ts`. Existing v1 configuration does not need to change.

> **OpenCode v1: deprecated, removed in 3.0.0.** OpenCode moved to 2.0, where 1.0
> plugins do not work ([release note](https://anoma.ly/notes/opencode-2-0)), and
> upstream no longer fixes 1.x. On v1 the plugin works as before and logs one
> deprecation notice per process. opencode-model-router 3.0.0 removes v1 support;
> the 2.x line then gets security fixes only, until 2027-03-31. Upgrade OpenCode
> with `opencode upgrade --major`. Decision record:
> [ADR 0009](docs/adr/0009-opencode-v1-sunset.md).
>
> **OpenCode v1: feature freeze.** Since 2026-10-09, and until the removal, v1
> support gets fixes for regressions and security issues only. Every new feature
> targets OpenCode v2 and stays inert on v1 (at most one notice, no behaviour), as
> roles mode already does. See the [changelog entry](CHANGELOG.md#250---2026-10-09).

Routing, tool guards and verification use the same engine on both versions. V2
uses its native `subagent` tool to create real child sessions, preserving the
host's permissions and cancellation. There are a few host differences:

- [`routing.background.mode`](#background-dispatches-and-file-leases-opencode-v2)
  decides which `subagent` calls run in the background. A call it does not select
  keeps the previous behaviour: a verified or role-routed call runs in the
  foreground, other calls keep their `background` argument. OpenCode 2.3 and later
  run every child in the background anyway, so even under `off` a root
  orchestrator's verified call is held and verified, and a role-routed call is
  tracked ([details](docs/OPENCODE_V2.md#background-dispatches)). The router's own
  deferred/background verification remains a separate setting.
- Temporary child sessions are removed after use on v2 ≥2.0.21; 2.0.20 can only
  interrupt them, so their history is retained.
- Graders send no temperature unless the exact `provider/model` is listed in
  `enforcement.verify.graderTemperatureModels`
  ([details](docs/OPENCODE_V2.md#grader-temperature-on-v2)).
- Anti-narration warnings appear as separate synthetic transcript entries, because
  completed v2 text events cannot be rewritten.
- Tier options (`effort`/`reasoningEffort`/`reasoningSummary`/`thinking`) are
  applied per turn through the v2 `session` context hook, filling only keys not
  already present, because v2 does not read `Agent.Info.request.settings`.
  A tier's `variant` is applied through its agent model reference at registration.

**Smoke tests:** Set `OPENCODE_V2_BIN` to the absolute path of an OpenCode v2
executable. `npm run smoke:v2` checks loading and registration without provider
credentials. `npm run smoke:v2:e2e` opts in to the end-to-end smoke (the script sets
`RUN_OC_SMOKE_V2_E2E=1`), driving `opencode run --standalone` against a local
deterministic OpenAI-compatible provider, also without provider credentials.

See [the v2 compatibility notes](docs/OPENCODE_V2.md) for the API mapping and validation.

### From npm (recommended)
```bash
# In your opencode project or globally
npm install -g opencode-model-router
```

Add to `~/.config/opencode/opencode.json`:
```json
{
  "plugin": [
    [
      "opencode-model-router",
      {
        "type": "npm",
        "package": "opencode-model-router"
      }
    ]
  ]
}
```

### Local clone
```bash
git clone https://github.com/marco-jardim/opencode-model-router
cd opencode-model-router
npm install
```

In `~/.config/opencode/opencode.json`:
```json
{
  "plugin": [
    [
      "opencode-model-router",
      {
        "type": "local",
        "package": "/absolute/path/to/opencode-model-router"
      }
    ]
  ]
}
```

## Configuration

The full default configuration lives in `tiers.json` at the plugin root. There are two ways to customize it.

### Recommended: overrides files (survive updates)

Anything in an overrides file is **deep-merged** over the bundled `tiers.json` on load — you only specify the keys you want to change; everything else falls back to the defaults. These files live outside the cache dir, so they are **not** wiped when the plugin updates. They're `.jsonc`, so `//` and `/* */` comments and trailing commas are allowed.

There are two layers, applied lowest→highest priority:

| Layer | Path | Scope |
|-------|------|-------|
| **Global** | `~/.config/opencode/opencode-model-router.overrides.jsonc` | Your personal defaults across all projects |
| **Project** | `<project>/.opencode/opencode-model-router.overrides.jsonc` | Per-project; commit it to share one routing config with your team |

The project file deep-merges over (and wins against) the global file, which in turn merges over the bundled defaults. So you can keep personal preferences globally while a committed project file unifies routing for everyone on the repo. The project file is found by searching upward from the working directory to the repo root (the nearest ancestor containing `.git`), so it is picked up even when you launch opencode from a subdirectory.

```json
{
  "presets": {
    "github-copilot": {
      "heavy": { "model": "github-copilot/claude-opus-4.8", "variant": "high" }
    }
  }
}
```

The example above changes only the `@heavy` model/variant for the `github-copilot` preset; every other tier, preset, and setting keeps its bundled value. You can also override `costRatio`, `tierCaps`, `rules`, `modes`, `enforcement`, add an entirely new preset, etc. — any top-level key from `tiers.json`.

Run `/router overrides` to see both file paths, whether each exists, and the precedence order.

Merge semantics: objects merge recursively; arrays and scalars are replaced wholesale (so an overridden `rules`/`whenToUse` list *replaces* the default, it does not append). If a file is missing, malformed, or produces an invalid config, the plugin logs a `[model-router]` warning and drops just that layer (keeping the others) — a typo in one file can never break startup or discard a valid file.

#### Defining a whole new preset

An overrides file can add a brand-new preset, not just tweak the bundled ones. `model` is the only required field per tier. `costRatio` and `steps` are optional — when omitted, `steps` falls back to **`30` / `50` / `120`** and `costRatio` to the conventional **`1` / `5` / `20`** (by tier name); on OpenCode v2 an omitted `costRatio` of a tier on a measured Anthropic model (`anthropic/claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` or `claude-fable-5-2`, optionally with a date or `-latest` suffix) comes from the [built-in cost table](#built-in-anthropic-cost-table-opencode-v2) first. `description`/`whenToUse` are display-only.

```jsonc
{
  "presets": {
    "openrouter": {
      "fast":   { "model": "openrouter/deepseek/deepseek-v3.2" },
      "medium": { "model": "openrouter/qwen/qwen3-coder", "costRatio": 3, "steps": 60 },
      "heavy":  { "model": "openrouter/google/gemini-3-pro", "costRatio": 9, "steps": 140 },
    },
  },
  // make it the active preset (or switch at runtime with `/preset openrouter`)
  "activePreset": "openrouter",
}
```

`@fast` omits `costRatio`/`steps`, so it gets the defaults (`1` / `30`); `@medium` and `@heavy` set their own to match their real economics. **Set `costRatio` whenever your models' relative costs differ from the default ladder** — it's the price signal the orchestrator uses to pick the cheapest adequate tier. (Routing by *task type* — `@fast`=read-only, `@medium`=implementation, `@heavy`=architecture — comes from the shared `taskPatterns`/`rules`, so it works for any preset automatically.)

The effective values, including any defaults, are shown by `/tiers`.

Restart opencode after adding a new preset so its tier subagents get registered. (Each model's provider must itself be configured in your `opencode.json`.)

> **`activePreset` / `activeMode` / `enforcement.mode` in an override file are _defaults_.** Runtime selections — `/preset`, `/budget`, `/router enforce` — are persisted to the state file (`~/.config/opencode/opencode-model-router.state.json`), which is applied **after** the override files and therefore wins. So the override's `activePreset` takes effect until you switch at runtime; if it ever "isn't taking", it's because a past `/preset` left a value in the state file — run `/preset <name>` again or delete that file. (The state file is machine-written, so the plugin never rewrites your hand-authored, commented override file.)

### Keeping models current

You do not have to wait on a plugin release when providers ship new models. opencode already resolves a live model catalog (models.dev plus your configured and authenticated providers), and the plugin reads it directly. No external fetch, no hardcoded list.

- **`/router models [provider]`** lists the valid model ids for your configured providers, each annotated with the provider's default and any `deprecated`, `alpha` or `beta` status. Copy an id straight into an overrides file.
- **Validation.** Bare `/router` checks the active preset's tier models against the catalog and reports any that are missing or deprecated, with the closest valid suggestions. A stale id surfaces immediately instead of failing silently on every subagent dispatch. The same check is logged once per session to the plugin console.

This is report-only. The plugin never changes your models for you: it tells you what is available and what to change, and you set it in the overrides file.

### Advanced: edit the bundled `tiers.json` directly

For an npm install, `tiers.json` is **inside the cached package directory**, not your `~/.config/opencode/` folder — typically:

```
~/.cache/opencode/packages/opencode-model-router@latest/node_modules/opencode-model-router/tiers.json
```

> ⚠️ Editing a copy elsewhere (e.g. under your global `npm` `node_modules`) has no effect, and this cached file is **overwritten on each plugin update**. Prefer the overrides file above unless you are developing the plugin from a local clone.

### Presets

The plugin ships with six presets (switch with `/preset <name>`):

**anthropic** (default):
| Tier | Model | Cost ratio |
|------|-------|-----------|
| @fast | `anthropic/claude-haiku-5-5` (variant/effort: medium) | 1x |
| @medium | `anthropic/claude-sonnet-5-6` (variant/effort: high) | 5x |
| @heavy | `anthropic/claude-opus-5-6` (variant/effort: xhigh) | 20x |

**openai**:
| Tier | Model | Cost ratio |
|------|-------|-----------|
| @fast | `openai/gpt-6-luna-fast` | 1x |
| @medium | `openai/gpt-6.1-sol-fast` (xhigh) | 5x |
| @heavy | `openai/gpt-6-astra-fast` (max) | 20x |

**github-copilot**:
| Tier | Model | Cost ratio |
|------|-------|-----------|
| @fast | `github-copilot/claude-haiku-4.5` | 1x |
| @medium | `github-copilot/claude-sonnet-5` | 5x |
| @heavy | `github-copilot/claude-fable-5-1` | 20x |

**google**:
| Tier | Model | Cost ratio |
|------|-------|-----------|
| @fast | `google/gemini-3.5-flash-lite` | 1x |
| @medium | `google/gemini-3.7-flash` | 5x |
| @heavy | `google/gemini-3.1-pro-preview` | 20x |

**hybrid** — Anthropic for exploration and heavy analysis, OpenAI for implementation:
| Tier | Model | Cost ratio |
|------|-------|-----------|
| @fast | `anthropic/claude-haiku-5-5` (variant/effort: medium) | 1x |
| @medium | `openai/gpt-6.1-sol-fast` (high) | 5x |
| @heavy | `anthropic/claude-opus-5-6` (variant/effort: high) | 20x |

> **Removed in 2.6.0:** the bundled `hybrid-2` and `fable-effort` presets, and the
> previous `hybrid` values (OpenAI `gpt-6-luna-fast` / `gpt-6-astra-fast` for `@fast` / `@medium`).
> To keep any of them, copy its block from the 2.5.0 `tiers.json` into `presets` in
> `opencode-model-router.overrides.jsonc` and keep `activePreset` there (the previous `hybrid` under a new name:
> preset overrides merge key by key). See the
> [changelog](CHANGELOG.md#260---2026-10-09) for the `fable-effort` block and the migration notes.
> A preset you chose with `/preset` that no layer defines any more is reported as a config notice
> (`the preset '<name>' chosen with /preset is not defined …`), and the router keeps routing on the
> configured `activePreset`.

**zai** — GLM through the Z.AI Coding Plan (the `zai-coding-plan` provider, which is where `glm-5.3` lives):
| Tier | Model | Variant | Cost ratio |
|------|-------|---------|-----------|
| @fast | `zai-coding-plan/glm-4.7` | — | 1x |
| @medium | `zai-coding-plan/glm-5.3` | `high` | 3x |
| @heavy | `zai-coding-plan/glm-5.3` | `max` | 6x |

@medium and @heavy share one model, so the cost ratios are estimated token-spend
multipliers, not price differences.

### Per-tier `effort`

Any tier may set `effort`: `low`, `medium`, `high`, `xhigh`, or `max`. Precedence,
highest first:

1. `thinking.budgetTokens` (Anthropic) / `reasoning.effort` (OpenAI) — the explicit,
   provider-specific setting always wins, and a one-time warning names the tier.
2. `effort`.

**Unset means unset**: without `effort` or an explicit `reasoning.effort`, neither
`effort` nor `reasoningEffort` is registered. User config keys remain
`reasoning.effort`, `reasoning.summary` and `thinking.budgetTokens`; registered
provider options use `reasoningEffort`, `reasoningSummary` and
`thinking: { type: "enabled", budgetTokens }` respectively.

Explicit fields are gated by model family: Claude drops `reasoning.effort`/`reasoning.summary`; adaptive-only Claude also ignores `thinking.budgetTokens`, leaving `effort` applicable.
Each drop warns once per tier; non-Claude explicit fields are unchanged. See the [provider gate](docs/CONFIG_REFERENCE.md#provider-gate-for-explicit-thinking-and-reasoning-fields).

| Model family | Registered as | Caveats |
|---|---|---|
| Anthropic | `options.effort`, incl. `xhigh`/`max` | Requires the `opencode-anthropic-fix` plugin (commit `307aea9`+ for fable/mythos). Non-adaptive Claude models (e.g. haiku) silently strip `effort` at the API layer, and without the plugin a top-level `effort` can break Claude-Code billing fingerprinting. |
| OpenAI | `options.reasoningEffort` | Supports only `low`/`medium`/`high`; `xhigh` and `max` are downgraded to `high` with a warning. |
| Other (Google, …) | nothing | Dropped with a warning — no known mapping. Detection is by model family, not provider prefix, so Copilot-proxied ids (`github-copilot/gpt-4o`, `github-copilot/claude-sonnet-4`) take their family's knob above. |

An out-of-set value in `tiers.json` fails validation at load; one that arrives any other
way is ignored with a single warning. Full detail in
[docs/CONFIG_REFERENCE.md](docs/CONFIG_REFERENCE.md#per-tier-effort).

### Routing modes

Switch with `/budget <mode>`. Mode is persisted across restarts.

| Mode | Default tier | Behavior |
|------|-------------|----------|
| `normal` | @medium | Balanced — routes by task complexity |
| `budget` | @fast | Aggressive savings — defaults cheap, escalates only when necessary |
| `quality` | @medium | Quality-first — liberal use of @medium/@heavy |
| `deep` | @heavy | Deep-analysis mode — heavy-first for architecture/debug/security with longer heavy runs |

```json
{
  "modes": {
    "budget": {
      "defaultTier": "fast",
      "description": "Aggressive cost savings",
      "overrideRules": [
        "default→@fast unless edits/complex-reasoning needed",
        "@medium ONLY: multi-file-edit/refactor/test-suite/build-fix",
        "@heavy ONLY: user-requested OR ≥2 @medium failures"
      ]
    },
    "deep": {
      "defaultTier": "heavy",
      "description": "Deep analysis mode — prioritizes thorough architecture/debug work with long heavy runs",
      "overrideRules": [
        "default→@medium for implementation and multi-file changes",
        "@heavy for architecture/debug/security/tradeoff-analysis by default",
        "allow long heavy runs before fallback; avoid premature downshift",
        "trivial(grep/read/glob)→direct,spends orchestrator read-only allowance",
        "if task is composite and phases are separable: prefer explore@fast then execute@heavy"
      ]
    }
  }
}
```

**Heavy tool-call budget:** `@heavy.steps=120` by default across presets (raised from 60) to reduce premature cutoffs on long architecture/debug tasks.

### Task taxonomy (`taskPatterns`)

Keyword routing guide injected into the system prompt. Customize to match your workflow:

```json
{
  "taskPatterns": {
    "fast": ["search/grep/read", "git-info/ls", "lookup-docs/types", "count/exists-check/rename"],
    "medium": ["impl-feature/refactor", "write-tests/bugfix(≤2)", "build-fix/create-file"],
    "heavy": ["arch-design/debug(≥3fail)", "sec-audit/perf-opt", "migrate-strategy/rca"]
  }
}
```

### Cost ratios

Set `costRatio` on each tier to reflect your real provider pricing. These are injected into the system prompt so the orchestrator makes cost-aware decisions:

```json
{
  "fast":   { "costRatio": 1  },
  "medium": { "costRatio": 5  },
  "heavy":  { "costRatio": 20 }
}
```

Adjust to actual prices. Exact values don't matter — directional signals are enough.

A tier that omits `costRatio` gets one, in this order:

1. its own `costRatio`, when set (always wins);
2. on OpenCode v2, the `costRatio` its own rung states in `candidates`, when it does;
3. on OpenCode v2, the built-in Anthropic cost table below, when the tier's model and effort are covered;
4. the conventional default of its name: `fast` 1, `medium` 5, `heavy` 20, any other name 1.

A `candidates` rung without `costRatio` is priced the same way: the tier's own rung costs what the tier costs, any
other rung takes the table's value on v2 when it has one (by its `model` and `variant`), else the tier's.

#### Built-in Anthropic cost table (OpenCode v2)

On OpenCode v2 only, a tier or rung on one of the measured models, `anthropic/claude-haiku-5-5`,
`anthropic/claude-sonnet-5-5`, `anthropic/claude-opus-5-5` or `anthropic/claude-fable-5-2` (each optionally followed by
a date such as `-20260922` or a name suffix such as `-latest`), without its own `costRatio` is priced by model family
and effort. The effort is the `variant` when it is an effort level, else the tier's `effort`:

| Family | low | medium | high | xhigh | max |
|--------|-----|--------|------|-------|-----|
| Haiku | 0.4 | 1 | 1.9 | 3.2 | 5.5 |
| Sonnet | 1.5 | 2.3 | 4.8 | 12 | 29.5 |
| Opus | 2.9 | 7.2 | 10.2 | 17.8 | 29.5 |
| Fable | 9.1 | 11.2 | 26.7 | 43.6 | 78.1 |

Source: Artificial Analysis Intelligence Index v5.0.2, cost per task at list price, fetched 2026-12-16, normalized to
Haiku 5.5 at medium effort = 1 and rounded to one decimal. The high-effort runs there include Claude Code's refusal
fallback, so their cost carries that path too. Set `costRatio` on a tier or rung when your pricing differs.

Any other version (`claude-opus-4-1`, `claude-sonnet-4-6`, `claude-fable-5-1`), other providers (`github-copilot/*`,
`openrouter/anthropic/*`) and older names such as `claude-3-5-sonnet` are not covered and keep the name defaults. Claude Sonnet 5.6 and Opus 5.6 are not covered
yet: Artificial Analysis publishes them only on Index v5.1, which it states is not directly comparable with v5.0.2. So
the bundled `anthropic` preset (`@medium` Sonnet 5.6, `@heavy` Opus 5.6) and `hybrid`'s `@heavy` keep the name defaults,
`medium` 5x and `heavy` 20x, on both hosts, and have no capability score; the bundled Haiku tiers state 1, the table's
own value. On OpenCode v1 nothing changes: 1 / 5 / 20. On v2 a tier `costRatio` that is set must be a number > 0; an override layer with an invalid one
has that key dropped with a config notice.

#### Built-in Anthropic capability score table (OpenCode v2)

A second table scores the same `(family, effort)` cells, from the same source: the Artificial Analysis Intelligence
Index v5.0.2 score as published (fetched 2026-12-16; the high-effort runs include Claude Code's refusal fallback).
Higher is more capable. It covers the same models and reads the effort the same way as the cost table:

| Family | low | medium | high | xhigh | max |
|--------|-----|--------|------|-------|-----|
| Haiku | 19 | 25 | 30 | 35 | 37 |
| Sonnet | 26 | 31 | 41 | 50 | 55 |
| Opus | 35 | 48 | 52 | 58 | 59 |
| Fable | 54 | 56 | 62 | 62 | 65 |

Within a family the score never decreases with effort; across families it does not follow the names alone (Sonnet at
`max`, 55, scores below Opus at `xhigh`, 58). See the
[configuration reference](docs/CONFIG_REFERENCE.md#built-in-anthropic-capability-score-table-opencode-v2) for the
accessors and everything that reads it.

#### Cost vs capability (OpenCode v2)

Cost and capability are separate axes: the cost table says what a rung costs, the capability table says how strong it
is, and neither is derived from the other. The score table drives the candidate order check, the tier order of roles,
health and grader, the engine kernel's prior and its never-down rule. The cost doctor reads both and reports two
findings, each of severity `info`, in `/router`. `dominated-rung` flags a rung that costs more without a higher score
(for example Sonnet at `max`, 29.5x with a score of 55, against Opus at `xhigh`, 17.8x with 58). `capability-evidence`
flags first-attempt verdicts that contradict the scores; it needs `routing.engine` set to `shadow` or above, because
that is what collects the verdicts. Both tables apply on OpenCode v2 only; OpenCode v1 is unchanged and uses the name
defaults.

### Rules

The `rules` array is injected into the system prompt as one numbered `Rules:` line (see the sample above). The
bundled ruleset, as `tiers.json` ships it:

```json
{
  "rules": [
    "[tier:X] tag in plan → delegate to X",
    "plan:fast/cheap→@fast | plan:medium→@medium | plan:heavy→@heavy",
    "default preference: read-only work → @fast; implementation → @medium",
    "orchestrate=self, execute=subagent (info-gathering IS execution, not orchestration)",
    "trivial (≤1 tool call, no expected follow-up) → direct, spent from the orchestrator read-only allowance",
    "orchestrator read-only allowance (TARGET): dispatch is default; ≤2 direct read-only calls per turn; 3rd need → dispatch @fast (exceed only with 1-line reason)",
    "dispatch caps baseline: @fast=CAP:8, @medium=CAP:5, @heavy=CAP:3 (omit directive = baseline; include CAP:N to override; CAP:none disables the cap only when the dispatch also carries a `reason:` line)",
    "before dispatching @heavy: gather context first (usually via @fast); if context is already sufficient, dispatch directly",
    "if self is opus: skip-@heavy (do locally); still prefer routing broader read-only exploration to @fast",
    "min(cost, adequate-tier)"
  ]
}
```

Rules in `modes[x].overrideRules` replace this array entirely for that mode.

### Router-defined subagents (`agents`)

Define extra subagents in `tiers.json` or the global override instead of `opencode.json` (#81). Each runs on a
tier of the active preset (so it follows `/preset`), is always a subagent, and gets router-published
permissions: `readOnly: true` reuses the read-only policy, or give an explicit `permission`.

```jsonc
{ "agents": { "reviewer": { "tier": "heavy", "description": "Reviews diffs", "readOnly": true, "allowTools": ["router_git_*"] } } }
```

Project overrides cannot define `agents`. `opencode.json` wins for the fields it sets when it defines the same
name. `subagentTiers` no longer creates agents that do not exist (host built-ins such as `explore` still map). `allowTools` never grants edit, delegation, Code Mode or shell. See
[CONFIG_REFERENCE.md](docs/CONFIG_REFERENCE.md#agents--router-defined-subagents-81).

#### Focused helpers with an MCP allowlist

To give a subagent only the tools for one job, define it in the **global** overrides file,
`~/.config/opencode/opencode-model-router.overrides.jsonc`. Project overrides cannot define `agents`, on purpose:
a cloned repository must not be able to register agents with permissions.

```jsonc
{
  "agents": {
    "browser-tester": {
      "tier": "fast",
      "description": "Tests the app in a real browser with Playwright. Use for UI and end-to-end checks.",
      "readOnly": true,
      "allowTools": ["playwright_*"]
    },
    "docs-checker": {
      "tier": "fast",
      "description": "Looks up library docs and compares versions with Context7.",
      "readOnly": true,
      "allowTools": ["context7_*"]
    },
    "deep-thinker": {
      "tier": "heavy",
      "description": "Thinks through hard problems step by step before answering.",
      "readOnly": true,
      "allowTools": ["sequential-thinking_*"]
    }
  }
}
```

- `tier`: a tier of the active preset. The model follows the preset, so it changes with `/preset`.
- `description`: what the orchestrator reads to pick the helper. Be specific about the task and when to use it.
- `readOnly: true` or a `permission` block is required: a router agent never inherits the host's allow-all defaults.
- `allowTools`: extra tools allowed on top of that policy. MCP tools are named `<server>_<tool>`; use the server
  names from your `opencode.json`. A wildcard is allowed only after a literal first character (`playwright_*`, not
  `*_click`). `allowTools` cannot grant edit, shell, `read` or delegation; put those in `permission`.

Restart OpenCode after adding agents so they are registered. Reserved names (`fast`, `medium`, `heavy`, every
tier of the active preset) cannot be used as agent names.

#### Restricting the built-in tiers

`@medium` and `@heavy` otherwise see every installed tool, including MCP servers meant for a helper. Restrict them
with host permission rules in `opencode.json`. The router keeps these rules when it registers the tiers.

OpenCode 2:

```json
{
  "agents": {
    "heavy": {
      "permissions": [
        { "action": "playwright_*", "resource": "*", "effect": "deny" }
      ]
    }
  }
}
```

OpenCode 1:

```json
{
  "agent": {
    "heavy": {
      "permission": { "playwright_*": "deny" }
    }
  }
}
```

Prefer permission rules over the legacy `"tools": { "playwright_*": false }`, which is deprecated on OpenCode 1
and absent on OpenCode 2.

### Read-only call caps

Subagents carry a cap on their own read-only tool calls (grep/read/glob/ls) per dispatch. Enforcement is **two-layered**: prompt-level stop rules + runtime banners injected into tool results. Baselines (configurable via `tierCaps` — see below):

| Tier | Baseline cap | Orchestrator allowance |
|------|-------------:|----------------------:|
| `@fast` | 8 | — |
| `@medium` | 5 | — |
| `@heavy` | 3 | — |
| Orchestrator (direct tools) | — | 2 per turn (prompt-level only) |

The orchestrator can override any subagent's cap per dispatch by including a directive in the `Task` prompt:

- `CAP:N` — tighten or loosen to N calls (e.g., `CAP:3` for a focused lookup).
- `CAP:none` — disable the numeric cap entirely (used in `quality` mode and for `@heavy` in `deep` mode). **`CAP:none` is honored only when the dispatch prompt also contains a `reason:` line.** An unjustified `CAP:none` silently falls back to the tier baseline — uncapped work must be justified in the dispatch, not just requested. `CAP:N` is unaffected.

Omitting the directive falls back to the tier baseline. Subagents may **exceed** their cap with a 1-line `reason:` in the return (target, not hard block).

#### Resumed dispatches

A "resume" is a second `chat.message` to a session already tracked at the **same tier** — how an opencode `task_id` resume (re-prompting an existing subagent session instead of spawning a new one) reaches the plugin. On resume:

- the **per-dispatch cap resets** (`[cap: 1/8]` again) — the resumed round gets a full budget, and re-reads the `CAP:` directive from the new dispatch text, gate included;
- the **redundancy map persists** — re-reading a file you already read in the previous round still emits `[⚠ REDUNDANT: … call #1]`;
- **cumulative usage persists** and is bounded by a ceiling of `cap × 3` (the current dispatch's cap). Exceeding it appends:

```
[cap: 2/3]
[⚠ CUMULATIVE BUDGET EXCEEDED: 10/9 across 4 dispatches — return now]
```

The ceiling follows the *current* cap, so a tighter resumed cap tightens the ceiling. `CAP:none` has no per-dispatch budget to derive from and therefore no cumulative ceiling. A **retry** (new session, e.g. an escalation to another tier) is not a resume: it gets fresh counters and an empty redundancy map. A session evicted by the idle-TTL sweep also comes back fresh.

The sweep exists so per-session bookkeeping does not grow without bound in a long-running
opencode process. A session is evicted once it has been idle for **1 hour**; every mutating
entry point refreshes its stamp, and a tool call refreshes at *start* so a single long call
cannot age out mid-flight. There are no timers: the sweep runs opportunistically off chat
activity, throttled to at most once every **5 minutes**, and covers the four session-keyed
stores (subagent sessions, guard state, trajectory telemetry, and changed-file tracking).

The same accounting exists at the hard-guard layer: `guard.budget` resets per dispatch, with a cumulative ceiling of `guard.budget × 3` enforced as `cumulative_iteration_cap`.

**If you never resume a subagent session, nothing changes** — a first dispatch's cumulative count equals its per-dispatch count, so the ceiling is unreachable and every banner is byte-identical to before.

#### Runtime enforcement (subagents only)

Prompt-level rules alone are unreliable: many models (including strong ones like Opus 4.7) ignore "please stop at N reads" and loop on reconnaissance for tens of minutes. To address this, the plugin tracks read-only tool calls per subagent session and **appends a banner to every read-only tool result** via the `tool.execute.after` hook. The subagent sees this banner inside the tool's own response text — not as advisory system prompt noise — which makes it very hard to ignore.

What the subagent sees inside each `grep`/`read`/`glob`/`ls` result:

```
...normal tool output...

[cap: 3/5]
```

Approaching or hitting the cap:

```
[cap: 4/5]
[⚠ CAP WARNING: 1 read-only call(s) remaining before forced return]
```

```
[cap: 5/5]
[⚠ CAP REACHED (5/5): your NEXT response MUST be a return — do NOT make another read-only call. Start the response with DONE:, NEED MORE:, NEED CONTEXT:, SCOPE GROWTH:, or ESCALATE:.]
```

Redundancy (same file re-read, same `grep` pattern re-run):

```
[cap: 3/5]
[⚠ REDUNDANT: this is the same grep you ran at call #1. STOP now — repeated reads add no information. Return with DONE/NEED MORE/NEED CONTEXT/SCOPE GROWTH/ESCALATE.]
```

The orchestrator session is **not tracked** — its self-cap of 2 direct reads per turn is prompt-only. Tool counting applies only to sessions whose `agent` matches a registered tier name.

#### Configuring caps (`tierCaps`)

```json
{
  "tierCaps": {
    "fast": 8,
    "medium": 5,
    "heavy": 3
  }
}
```

Values are positive integers. Missing tier → falls back to the hardcoded default (same numbers). Change these to tighten/loosen the baseline without editing any prompt.

#### Return protocol

Independent of the numeric cap, every subagent runs a redundancy check before each new tool call. On stop (cap reached, redundancy detected, scope satisfied, or runtime banner), the subagent returns with exactly one of:

| Return prefix | Meaning |
|--------------|---------|
| `DONE: …` | Dispatch request fully satisfied — synthesize into final answer. |
| `NEED MORE: …` (or `NEED CONTEXT:` for `@medium`, `SCOPE GROWTH:` for `@heavy`) | Subagent needs another targeted round — orchestrator decides what to dispatch. |
| `ESCALATE: …` | Scope grew beyond the subagent's role — orchestrator re-routes. |

This keeps subagents from burning tokens on repeated lookups when they already have enough context. `CAP:none` lifts the numeric cap but **does not** disable the redundancy check — the runtime still injects `[⚠ REDUNDANT]` banners regardless of cap setting.

**Mode interactions:**

| Mode | Dispatch directive | Orchestrator allowance |
|------|-------------------|-----------------------|
| `normal` | baselines (omit directive) | ≤2 direct reads |
| `budget` | `CAP:5` @fast, `CAP:2` @medium, `CAP:2` @heavy | ≤1 direct read |
| `quality` | `CAP:none` on all dispatches | ≤2 direct reads |
| `deep` | `CAP:none` on `@heavy` only; baselines elsewhere | ≤2 direct reads |

### Tier prompts (`tierPrompts`)

Each tier (`@fast`, `@medium`, `@heavy`) has a system prompt that describes its role, scope, call cap, and return protocol. To avoid duplicating the same string across every preset, the router uses a **global default with per-tier override**:

```json
{
  "tierPrompts": {
    "fast":   "You are @fast — ... (full global prompt)",
    "medium": "You are @medium — ...",
    "heavy":  "You are @heavy — ..."
  },
  "presets": {
    "anthropic": {
      "fast":   { "model": "anthropic/claude-haiku-5-5", ... },
      "medium": { "model": "anthropic/claude-sonnet-5-6", ... },
      "heavy":  { "model": "anthropic/claude-opus-5-6", ... }
    }
  }
}
```

**Resolution order per tier:**

1. If the preset's tier defines `"prompt": "..."` inline → use it (per-tier override).
2. Otherwise → fall back to the default for the tier's **prompt style**: `tierPromptsGoalOriented[<tierName>]` (or the built-in goal-oriented default) when the tier resolves to `goal-oriented`, else `tierPrompts[<tierName>]`.
3. If neither is set → the tier registers without a system prompt.

Two wordings of every default prompt ship: the enumerated `tierPrompts` above, and a shorter goal-oriented set. Which one a tier gets is decided by `promptStyle`, which defaults to `auto` (goal-oriented for strong models). See [Prompt styles](docs/CONFIG_REFERENCE.md#prompt-styles-promptstyle) in the config reference — including which shipped presets are affected.

To replace a built-in goal-oriented prompt, set `tierPromptsGoalOriented` in the overrides
file. It is the goal-oriented twin of `tierPrompts`: an entry replaces the built-in default
for that tier name only, and tiers you do not list keep theirs.

```jsonc
{
  // Only affects tiers that resolve to the goal-oriented style.
  "tierPromptsGoalOriented": {
    "medium": "You are @medium. Ship the change described in the dispatch, match the surrounding code, and return the files you touched plus the verification you ran."
  }
}
```

#### `modelGenerations`

`modelGenerations` holds substring patterns matched against a tier's model ID, with case
and separators (`.`, `-`, `_`) normalized on both sides — so `opus-4-8` matches
`opus-4.8`, and a provider renaming a model across separators cannot silently change how
it resolves. One list exists:

| List | Default | What it drives |
|------|---------|----------------|
| `strong` | `["claude-fable-5", "claude-mythos-5", "opus-4-8", "claude-opus-5"]` | `promptStyle: "auto"` resolution — a match resolves to `goal-oriented`, everything else to `prescriptive` (`isStrongModel` in `src/router/prompts.ts`). |

Setting `strong` replaces the default list outright rather than extending it — include the
built-in patterns you still want. The list is curated per model, not by generation:
`claude-sonnet-5` is a Claude 5 model that is deliberately not in it. Claude-specific
prompt prefixes and the anti-narration detector do **not** use these lists; they match the
model ID directly (`isClaudeModel` in `src/router/protocol.ts`).

```jsonc
{
  "modelGenerations": {
    // Keep the shipped patterns and add a locally-hosted strong model.
    "strong": ["claude-fable-5", "claude-mythos-5", "opus-4-8", "claude-opus-5", "my-org/big-coder"]
  }
}
```

See [Prompt styles](docs/CONFIG_REFERENCE.md#prompt-styles-promptstyle) in the config
reference for the full description.

**When to customize:** if a specific provider/model in a preset needs different instructions (e.g. Gemini-specific tool format, tighter/looser caps for a weaker local model), add `"prompt": "..."` on that tier only. All other presets keep using the global.

```json
{
  "presets": {
    "google": {
      "fast": {
        "model": "google/gemini-3.5-flash-lite",
        "prompt": "You are @fast (Gemini-tuned variant) — ...",
        ...
      }
    }
  }
}
```

### Claude-model adversarial prefixes (automatic)

Anthropic models (served directly via `anthropic/*` or routed through other providers as `*/claude-*`) ship with a large cached system prompt that primes them toward broad exploratory Read/Grep/Glob behavior. When such a prompt sits in front of your router instructions, primacy bias and prompt caching weaken the router's authority — subagents ignore caps, orchestrators run read-only work themselves instead of dispatching.

To counteract this, the router **automatically prepends an adversarial opener** to:

- The tier prompt for any tier whose `model` matches a Claude identifier
- The orchestrator delegation protocol when the session model is a Claude identifier

Detection is by model string, not preset. A `hybrid` preset that mixes providers (e.g. `openai/*` for @fast, `anthropic/*` for @medium and @heavy) gets the override only on its Claude-backed tiers.

**Tone assignment:**

| Target | Tone | Opener label |
|--------|------|--------------|
| `@fast` (Claude) | Scoping — conversational | `SCOPE NOTE` |
| `@medium` (Claude) | Scoping — conversational | `SCOPE NOTE` |
| `@heavy` (Claude) | Override — firm | `AUTHORITY OVERRIDE` |
| Orchestrator (Claude) | Override — firm | `AUTHORITY OVERRIDE` |

`@heavy` and the orchestrator use the firmer tone because that's where reconnaissance loops were worst in observed sessions. `@fast` and `@medium` use a softer scoping note to avoid over-correcting legitimate multi-read tasks.

**Detection rules:**

- `anthropic/<anything>` → Claude
- `<provider>/claude-<anything>` (e.g. `github-copilot/claude-sonnet-4-6`) → Claude
- `<provider>/<namespace>.claude-<anything>` (e.g. `bedrock/us.anthropic.claude-3-5-sonnet-...`) → **not** detected: the dot before `claude-` does not satisfy the rule, so such tiers are treated as non-Claude (no Claude prefix, no Anthropic `effort` routing, no provider gate)
- Everything else → untouched

No configuration is needed — the prefixes are always applied for Claude-backed tiers. If you want to disable them, override the tier's `prompt` field (per-tier overrides replace the whole prompt, including the prefix).

### Anti-narration guardrail (Claude models, opt-in)

Some Claude models (historically, thinking-enabled Sonnet with the `max` variant) can produce progress narration instead of actual work, phrasings like *"Still writing the X function..."*, *"Now I'll implement Y..."*, *"Let me add Z..."*, without the X/Y/Z ever appearing.

This guardrail is **off by default**. On the Claude orchestrator path, enabling it adds 650 characters per message (roughly 160–180 tokens at 3.6–4.0 characters per token), and its detector false-positives on normal productive phrasing like "Now I'll add the test" when the test does follow, so it is opt-in. Enable it only if you actually observe narration-without-production on your models:

```jsonc
{ "antiNarration": true }
```

When enabled, it works on two layers:

**1. Prompt-level clause (prevention).** A dedicated `ANTI-NARRATION` block is appended to every Claude-backed tier prompt and to the Claude-backed orchestrator delegation protocol. It names the forbidden phrasings explicitly and requires concrete output to follow any such phrase. A carve-out preserves legitimate explanation/plan requests from the user.

**2. Post-hoc detector (telemetry).** An `experimental.text.complete` hook scans completed text for narration regex patterns. On match, it:

- Logs a warning to the plugin console:
  ```
  [model-router] narration detected (session abc123): "Still writing the auth", "Now I'll add the tests"
  ```
- Appends a visible banner to the text as it's rendered to the user:
  ```
  [⚠ narration detected: "Still writing the auth", "Now I'll add the tests"]
  ```

The detector is not blocking — plugin hooks cannot modify tokens mid-stream. It signals post-hoc so you can spot the pattern in the UI and in logs, and judge whether the prompt-level clause is holding up.

Detected patterns (conservative set to minimize false positives):

- `Still (writing|implementing|working on|...) the X`
- `Now (I'll)? (write|implement|add|...) the X`
- `Let me (write|implement|add|...) (the )? X`
- `I'll (now)? (write|implement|...) the X`
- `Going to (write|implement|...) the X`
- `Continuing (with|by ...ing) (the )? X`

When `antiNarration` is enabled, the detector runs for all models (not only Claude), while the prompt-level clause is Claude-only, so non-Claude models get detector-only. With the default (`antiNarration` off), neither layer runs.

### Tier fields reference

| Field | Type | Description |
|-------|------|-------------|
| `model` | string | Full model ID (`provider/model-name`) |
| `variant` | string | Optional variant (`"max"`, `"xhigh"`, `"thinking"`) |
| `costRatio` | number | Relative cost (1 = cheapest). Shown in prompt. Omitted: the [built-in Anthropic cost table](#built-in-anthropic-cost-table-opencode-v2) on OpenCode v2 when it covers the model, else 1 / 5 / 20 by tier name. On v2 it must be > 0 when set. |
| `thinking` | object | Anthropic thinking: `{ "budgetTokens": 10000 }` |
| `reasoning` | object | OpenAI reasoning: `{ "effort": "high", "summary": "detailed" }` |
| `effort` | string | Provider-agnostic reasoning effort: `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`. See [Per-tier `effort`](#per-tier-effort). |
| `color` | string | Optional agent colour passed through to the opencode agent registration. |
| `description` | string | Shown in `/tiers` output |
| `steps` | number | Max agent turns |
| `prompt` | string | Optional per-tier system prompt override. Falls back to the style-appropriate default when omitted. |
| `promptStyle` | string | `"prescriptive"`, `"goal-oriented"` or `"auto"` (default). Picks which default prompt the tier gets; ignored when `prompt` is set. |
| `whenToUse` | string[] | Use cases (shown in `/tiers`, not in system prompt) |

### Routing your own subagents (`subagentTiers`, opt-in)

If you already have custom subagents (`.opencode/agents/**`), they do **not** get routed by default. An agent that declares no `model` inherits the model of whoever invoked it, usually your orchestrator, so a cheap read-only helper quietly runs at orchestrator prices.

`subagentTiers` maps your agent names to tiers, and the plugin repoints them at the active preset's models:

```jsonc
{
  "subagentTiers": {
    "ContextScout": "fast",
    "CodeReviewer": "medium",
    "SecurityReviewer": "heavy"
  }
}
```

The point of doing this here rather than in `opencode.json` is that these agents then **follow `/preset`**. Switch to `openai` and `ContextScout` moves to that preset's fast model along with `@fast`. No model IDs live in your agent files, and a committed project overrides file gives the whole team the same routing.

**Getting the names right.** The key is opencode's agent name: the frontmatter `name:` field when the agent declares one, otherwise the file's path-derived name (`agents/team/helper.md` becomes `team/helper`). Frontmatter wins, so an agent in `subagents/core/contextscout.md` with `name: ContextScout` is keyed `ContextScout`. Matching is case-sensitive.

**Rules, all deliberate:**

- **Opt-in.** No map, or an empty one, and nothing is touched.
- **The map wins over the agent's own `model`.** This is the point, and it is what lets you delete hardcoded model IDs from agent files. If you want an agent to keep its pinned model, leave it out of the map.
- **List subagents only.** Primary agents are the orchestrator, so pinning one to a tier defeats the routing. Agents already registered with a non-`subagent` mode are skipped, but a *markdown* agent's mode is not visible when the map is applied, so a primary agent listed there would still be repointed.
- **Unknown tier names are skipped**, not fatal. A map written for a preset that defines a tier this one does not must never break startup.
- **Tier names are never overwritten.** An entry keyed `fast`/`medium`/`heavy` is ignored so it cannot clobber the plugin's own agents.
- **Variants are set explicitly.** If the target tier has no `variant`, any variant already on the agent is removed rather than inherited. An inherited variant from another provider fails at dispatch, not at load.

Anything not listed is left exactly as opencode built it.

### Fallback

Defines provider fallback order when a delegated task fails:

```json
{
  "fallback": {
    "global": {
      "anthropic": ["openai", "google", "github-copilot"],
      "openai": ["anthropic", "google", "github-copilot"]
    }
  }
}
```

## Delegation enforcement (advisory by default)

The read-only cap banners described above are advisory: a well-behaved subagent will respect them, but nothing prevents a model from making one more read after the `[⚠ CAP REACHED]` banner. The **enforcement layer** turns delegation into a produce → verify → accept/escalate loop with independent acceptance and quality escalation. **`advisory` is the default mode**: non-trivial delegations are verified and any genuine failure surfaces a forcing-note, except that a DoD with `testsPass` is deferred by default and returns unverified with a `vrf_` handle until you call `router_verify`, use `VERIFY:required` or enable background verification; nothing is ever hard-blocked (the DoD/acceptance section adds 2,336 characters to the orchestrator system prompt, roughly 584–649 tokens at 3.6–4.0 characters per token, and subagents may receive non-blocking guard banners). Unavailable verification is accepted with explicit caveats by default; `enforcement.verify.strictUnverifiable: true` restores rejection without producer escalation. Set `"mode": "off"` — or run `/router enforce off` — to restore byte-for-byte-unchanged routing with zero added prompt tokens and zero new latency. Hard-blocks only activate in `"mode": "enforced"`.

That deferral is the v1.15.0 default (`enforcement.verify.defaultVerify: "deferred"`, `enforcement.verify.background: false`). It applies only to root-orchestrator dispatches whose DoD carries `testsPass`; see [deferred verification](docs/CONFIG_REFERENCE.md#deferred-verification) for the full conditions.

### The three enforcement layers

- **Layer 1 — hard-block guard.** A `tool.execute.before` hook throws before a disallowed tool call executes, stopping budget overruns, redundant reads, and throwaway-script sidesteps in subagent sessions.
- **Layer 2 — independent acceptance gate.** A non-trivial delegation carries a Definition-of-Done (DoD) that is checked — deterministically or by an independent grader at ≥ the producer's tier — before the result is trusted. The producer never grades its own output. Two cases are skipped rather than checked: a trivial dispatch carrying only an inferred DoD, and a dispatch whose inferred DoD has no deterministic checks and which changed no files. An explicit `[acceptance]` block is verified, but one with `testsPass` is deferred by default as a whole: its build, lint, `run` and criteria checks are deferred too, even when the producer changed nothing. A block without `testsPass` is gated before return (see [Deferred verification](docs/CONFIG_REFERENCE.md#deferred-verification)). See [docs/VERIFICATION.md](docs/VERIFICATION.md).
- **Layer 3 — quality-escalation ladder.** On a failed check: retry once, then escalate fast → medium → heavy, bounded by attempt and cost ceilings. The loop ends in an honest `status: unmet` rather than a fabricated pass.

### Two operating modes

- **Mode A — on-the-fly.** The orchestrator delegates through the native `Task()` tool — observed by the enforcement pipeline, verified according to the settings above, and rendered inline in the TUI. (An optional, independently-verified `delegate` tool can be enabled via `experimental.verifiedDelegateTool` in `tiers.json` or `MODEL_ROUTER_VERIFIED_DELEGATE=1`; it is hidden by default so delegation stays visible.)
- **Mode B — plan-annotated.** `/annotate-plan` emits `[tier:X]` plus an `[acceptance]` block per task; the enforcement loop is wired up at execution time based on those annotations.

### Delegation depth guard

The guard checks model-initiated dispatches through native `task` (OpenCode v1),
`subagent` (OpenCode 2), and the router's optional `delegate` tool, including resumes.
`enforcement.maxDelegationDepth` defaults to `1`: the root orchestrator is depth 0,
so it may delegate, but its depth-1 children would exceed the limit by delegating again.

- **`advisory` (bundled default):** on OpenCode 2, refuses a dispatch past the limit
  before another subagent runs, exactly as `enforced` does. This guard is the one
  exception to advisory's warn-only behavior. On OpenCode v1 it allows the dispatch and
  warns with `[⚠ GUARD:delegation_depth]` in its result.
- **`enforced`:** refuses a dispatch past the limit on both hosts.
- **`off`:** skips the check. It comes from `enforcement.mode`, `MODEL_ROUTER_ENFORCE=0`
  or the caller tier's `enforcement.perTier` entry (the environment gate overrides
  `perTier`).

To allow one more level, set `enforcement.maxDelegationDepth: 2` (any integer from 1
to 32 works); set it to `null` to disable just this guard.

This is not a sandbox: shell-launched `opencode run` and other plugins' session
tools are outside its scope. `/bypass on` also disables the depth guard. If the
caller depth cannot be resolved, the guard fails open with a logged warning.
OpenCode 2 has its own independent `experimental.subagent_depth` cap (default 2
since OpenCode 2.6.0, 1 before): raising or disabling the router limit does not lift
that host cap, and the lower of the two limits wins. So on 2.6.0 and later the host
would let `medium`, `heavy` and the built-in `general` agent dispatch one more level, but
the router refuses it by default; `fast` and the role agents are denied the `subagent`
tool. To nest, both limits must allow it: on 2.6.0 and later
`enforcement.maxDelegationDepth: 2` is enough, and older hosts also need
`experimental.subagent_depth: 2` in the OpenCode config. The Phase 2.3 host proof on OpenCode v1 1.18.19 likewise encountered
a host cap and used top-level `subagent_depth: 4` to lift it; its default and upstream
documentation are unverified. Raising only the router limit does not lift a host cap.
These are observations from the [host-proof fixtures](docs/qa/depth-and-effort/phase-2.3.md#handoffs),
not a documented cross-version default for v1.

See the [configuration reference](docs/CONFIG_REFERENCE.md) and
[design decisions and scope limits](docs/adr/0004-delegation-depth-and-effort-bump.md).

### Effort bump before escalation

The automatic escalation ladder uses its existing same-tier retry to try **one
effort level higher** before moving to a more expensive tier. It adds no attempt.
`enforcement.escalate.effortBump` defaults to `true`, and `effortBumpMax` defaults
to `"xhigh"`, further capped by model family (OpenAI: `high`; Claude: `max`). Set
`enforcement.escalate.effortBump: false` to restore the previous ladder behaviour.

An eligible tier must set an explicit valid `effort`, have no `variant`, belong to
a recognised Claude or OpenAI model family, and have room below the effective ceiling.
A winning explicit provider setting
(`reasoning.effort` or an applicable `thinking.budgetTokens`) prevents the bump.
It changes only that retry producer's options, not the preset, titles or graders.
The bump applies to the optional `delegate` tool's automatic ladder, not native
`task`/`subagent` calls or manual retries; deferred verification does not retry.
`/bypass` leaves the ladder and effort bump active; use `effortBump: false` to disable
the bump.

**No bundled preset has a bumpable tier**: every tier that sets `effort` also sets a
`variant`, and the rest omit `effort`. In particular, the default `anthropic` preset has
no bumpable tier. The bump is for presets of your own that set `effort` without a
`variant` (for example a one-model preset running at `low`, `high` and `xhigh`). Attempt
and cost ceilings still apply: with the default cost multiple of 4, a ladder that
starts at the cheapest tier may stop on cost before a later tier's bump is reached.
Raise `enforcement.escalate.costCeiling.multiple` to allow it.

See the [configuration reference](docs/CONFIG_REFERENCE.md) for eligibility and
cost settings, and the [ADR](docs/adr/0004-delegation-depth-and-effort-bump.md) for
trade-offs and host evidence (real-provider acceptance of bumped values is unverified).

### Tuning enforcement

Advisory is the default. To change the level:

1. Add or edit the `enforcement` block in `tiers.json` — `"mode": "off"`, `"advisory"`, or `"enforced"` (see `docs/CONFIG_REFERENCE.md`).
2. Set `MODEL_ROUTER_ENFORCE=1` to force `enforced` for a session, or `MODEL_ROUTER_ENFORCE=0` to force `off`.
3. Run `/router enforce <off|advisory|enforced>` from the chat to toggle at runtime.

`taskPromptRepair` (top-level, default `true`) fills an absent, null or blank `task` prompt from a non-empty trimmed description, or refuses the call readably if none is usable.
Set `taskPromptRepair: false` to restore the previous behaviour; see [configuration details](docs/CONFIG_REFERENCE.md#taskpromptrepair).

For work outside the router directory (e.g. a git worktree), add `cwd: <dir>` inside the task's `[acceptance]` block; a non-empty tool `args.cwd` takes precedence.
If every changed file is absolute and outside the verification base, deterministic checks return unverifiable instead of running in the wrong directory.

**Modes:** `off` — disables enforcement guards and skips native `task`/`subagent` verification (must be set explicitly, since `advisory` is the default); `advisory` (default) — warns on guard violations without blocking, except that on OpenCode 2 the [delegation depth guard](#delegation-depth-guard) refuses; `enforced` — blocks guard violations. Native-task verification annotates completed results in both advisory and enforced modes, subject to verification policy. Whenever the opt-in `delegate` tool is enabled, its produce → verify → accept/escalate pipeline runs in **every mode**, including retries and eligible effort bumps, subject to its verification policy and attempt/cost limits.

> Enforcement applies to subagent/delegate sessions only. The orchestrator session is never hard-blocked.

**Per-tier override.** `enforcement.perTier` maps a tier name to `off`, `advisory` or
`enforced` and wins over the global `mode` for delegations to that tier — useful to keep
`@fast` advisory while `@medium` and `@heavy` are enforced:

```jsonc
{
  "enforcement": {
    "mode": "enforced",
    "perTier": { "fast": "advisory" }
  }
}
```

#### Time-boxes

Three ceilings bound the verification pipeline so a stuck model cannot hang a delegation
forever. All are integers in milliseconds and live under `enforcement.verify`. The bundled
`tiers.json` sets the first two; `gateBudgetMs` is not shipped, so its code default applies:

| Key | Bundled `tiers.json` | Code default (key unset) | Bounds |
|-----|----------------------|--------------------------|--------|
| `delegateTimeoutMs` | `600000` (10 min) | `600000` | One producer turn. |
| `graderTimeoutMs` | `120000` (2 min), every tier | fast `60000` / medium `180000` / heavy `600000` | One grader turn. |
| `gateBudgetMs` | not shipped | `300000` (5 min) | The whole acceptance gate. |

A set `graderTimeoutMs` replaces the per-tier grader defaults for every grader tier, so with
the bundled file a medium or heavy grader also gets 120 s. A grader turn that times out is
retried once on the next tier, bounded by what is left of the gate budget, so the 300 s budget
leaves that retry a usable share after a full first turn. To give slower graders longer, set a
larger value in an overrides file, and raise `gateBudgetMs` with it: the gate budget bounds
the whole gate, graders included ([`verify` keys](docs/CONFIG_REFERENCE.md#verify)).

Each budget is per **ladder attempt**, not per delegation: a fast → medium → heavy
escalation gives every attempt its own fresh clock. On expiry the child session is
cancelled for real via `session.abort` rather than left running, and the attempt is
recorded as failed so the ladder advances — an expired budget never yields a fabricated
pass, only an honest `status: unmet`.

Raise a ceiling rather than removing it; `0` and negative values are rejected by
`validateConfig`, not read as "no timeout".

```jsonc
{
  "enforcement": {
    "verify": {
      // A slow local model needs longer than the 10-minute default.
      "delegateTimeoutMs": 1800000
    }
  }
}
```

Full field notes are in [docs/CONFIG_REFERENCE.md](docs/CONFIG_REFERENCE.md).

### Deep-dive documentation

- `docs/ENFORCEMENT.md` — architecture, hook wiring, session lifecycle
- `docs/VERIFICATION.md` — DoD schema, deterministic checks, grader dispatch
- `docs/ESCALATION.md` — escalation ladder configuration and cost ceilings
- `docs/CONFIG_REFERENCE.md` — full `enforcement` and `routing` block schema
- `docs/ENFORCEMENT_PRESETS.md` — ready-to-paste enforcement presets
- `docs/ROUTING_ENGINE.md` — the cost-aware routing engine: modes, formula, classifier backends, session-aware ladder, cost doctor, privacy
- `docs/adr/0005-cost-aware-routing-engine.md` — the decisions behind the routing engine
- `docs/ROLES.md` — roles mode: role agents, authority and separation, tier floor, budgets, `router_run`, migration
- `docs/adr/0006-role-tier-assurance-delegation.md` — the decisions behind roles mode
- `docs/TUI_STATUS.md` — the OpenCode v2 TUI status: what it shows, `cli.json` options, the effort channel, limitations
- `docs/EXECUTOR.md` — the plan executor: `/plan`, `router_plan`, configuration, safety model, recovery, platform notes, troubleshooting
- `docs/adr/0007-critical-path-execution.md` — the decisions behind the plan executor
- `docs/GOAL.md` — the router goal (`/router-goal`, OpenCode v2): commands, rounds (hard gate, then grader), caps, restart, exclusivity with the built-in `/goal`

> These files are not included in the npm tarball. This section is the self-contained summary; the docs are available in the repository for contributors and advanced users.

## Cost-aware routing (opt-in, OpenCode v2)

By default the router picks a tier from the taxonomy in the protocol text and a fixed model per tier. The **routing engine** (issue #74, inspired by #73) can instead pick the `(agent, model#variant, retry path)` of each dispatch from an expected-cost formula fed by two things the plugin already produces: typed facts about the task, decided in code, and a scoreboard of **verified outcomes** (verification verdicts, false refusals, measured cost) per `(task class × agent × model#variant)`. It is off unless you add a `routing` block, and with no `routing` block the plugin behaves exactly as `2.2.0`.

| `routing.engine` | What happens |
|---|---|
| `static` (default) | Nothing is decided or recorded; the protocol text and `R:` line are unchanged. |
| `shadow` | Every dispatch is decided and logged; nothing about it changes. |
| `advise` | As `shadow`, and the orchestrator also receives the generated `R:` line and a one-line `Route hint`; it still decides. |
| `enforce` | As `advise`, and the engine reroutes a dispatch when its expected cost is lower by more than `margin`, the class is trusted, the target has at least 5 effective outcomes (or ranks above the orchestrator's pick) and the permission and floor rules allow it. A dispatch carrying `[route … pin]` is never rerouted. |

Start in `shadow`, read `/router stats`, then raise the mode. A mode is a config-only change (hot reloaded); `static` is the instant kill switch. Put it in the global override file, `~/.config/opencode/opencode-model-router.overrides.jsonc`:

```jsonc
{ "routing": { "engine": "shadow" } }
```

What else ships with it:

- **Same-session variant steps.** On OpenCode v2 a failed verification retries on the same model's next variant, resuming the child session (history kept), before paying for a bigger model.
- **Native agents as candidates.** `explore` and `general` can be chosen for `search`, `implement`, `debug` and `review` work (`routing.roles`; `roles: {}` turns this off).
- **A cost doctor.** `/router` reports waste outside the router (an unset title model on an expensive session model, unpriced models, variants the catalog does not offer) and sends at most one short notice.
- **Observability.** A decision log and an outcome store under the trajectory directory, `/router stats`, and `npm run routing:stats` in a clone.
- **Classifier backends** for uncertain task classes: `rules` (default, local), `openai-compatible` (Ollama, any OpenAI-style server), `typesafe`, and `host` (**experimental**). Backends receive at most a bounded, scrubbed excerpt of the task, are only configurable from the global override, and never block a dispatch.

On OpenCode v1 the routing engine does not run: the `routing` block is validated and `engine` is forced to `static`; setting `routing.roles` adds an opt-in prose line. Roles mode is inert on v1 too: when `routing.delegation: "roles"`, `roleAgents`, `routing.exploration`, `routing.run` or `routing.workRoots` is set, the plugin logs one notice per process, `roles delegation requires OpenCode v2; using tiers`, and with `routing.delegation: "roles"` `/router` also reports the advisor info `roles-on-legacy-host`. v1 is not entirely unchanged by this release: the #84 guard and verification fixes apply on every host (see the [behaviour change entry](CHANGELOG.md#240---2026-10-09) of the changelog). Every key and default is in [`docs/CONFIG_REFERENCE.md`](docs/CONFIG_REFERENCE.md#routing--cost-aware-routing-engine-74); the full guide is [`docs/ROUTING_ENGINE.md`](docs/ROUTING_ENGINE.md) and the decision record is [`docs/adr/0005-cost-aware-routing-engine.md`](docs/adr/0005-cost-aware-routing-engine.md).

## Roles mode (opt-in, OpenCode v2)

With `routing.delegation: "roles"` the orchestrator stops picking tiers: it dispatches **role agents** by intent, and the router picks the tier and model of every dispatch (issue #84).

| Role | For | Tiers |
|---|---|---|
| `explorer` | read-only codebase lookups | fast–medium |
| `researcher` | web and library docs, no local files | fast–medium |
| `runner` | tests, typecheck, lint, build through `router_run` | fast–medium |
| `implementer` | scoped edits, checks when needed | fast–heavy |
| `reviewer` | read-only senior review | heavy |
| `architect` | read-only design analysis | medium–heavy |
| `general` | anything else; authority follows the task's needs | fast–heavy |

- **Least privilege.** Each role has a fixed maximum authority, and no role holds the web together with reads, runs or edits. Commands run through `router_run` (allowlisted scripts and commands, fixed argv, no shell controlled by the caller; npm script bodies still run in npm's pinned script shell); raw shell stays with the tier agents.
- **Scoped test runs.** Use `router_run` with `script: "test-files"` and `args: ["test/unit/x.test.ts"]` (plus the dispatch's `cwd`). Package-script calls with arguments are refused with configured command names and patterns, same-script commands first; argument acceptance is unchanged. `cwd` may also be another linked worktree of the same repository (a clean baseline for an A/B run) that is not locked, not the orchestrator's checkout, not held by another dispatch, and that a `root=` could bind; other repositories stay refused ([`router_run`](docs/ROLES.md#router_run)).
- **Authority sets the floor.** Reading may use the cheapest tier; an edit goes below `medium` only when the router itself runs the acceptance checks on a low-risk, single-file change, and edit + run never goes below `medium` (`heavy` without those checks).
- **Budgets per role.** A role that runs out of calls returns `NEED MORE: budget` and is resumed in the same session; that is never counted as a failure.
- **Evidence from verification only.** Only verdicts move the routing evidence: the router's deterministic checks, and an independent LLM grader at half weight. Router-observed runs, incomplete returns and re-dispatches are recorded as routing statistics; a bare `DONE` counts for nothing.
- **Smaller answers (#108).** A role agent's `router_git_diff` is stat-first: lockfiles, snapshots, goldens and
  fixtures are listed, not patched, and a patch above 8 KiB becomes a per-file summary. Its lines carry `gd_` handles
  that `router_git_show({ handle, lines })` expands. A repeated identical `router_git_diff`, `router_git_status`,
  `router_git_show`, `router_git_log` or `router_run` call whose answer did not change gets a one-line `unchanged`
  stub; `force: true` returns the full answer. `router_run({ …, summary: "failures" })` answers a vitest run with
  the counts and the failing tests only. See [Work roots](docs/ROLES.md#work-roots) and
  [`router_run`](docs/ROLES.md#router_run).

Put `{ "routing": { "delegation": "roles" } }` in the global override file and **restart OpenCode** (roles mode is decided at plugin start); restore the previous file and restart to go back. OpenCode v1 keeps the tier model. Guide: [`docs/ROLES.md`](docs/ROLES.md); decision record: [`docs/adr/0006-role-tier-assurance-delegation.md`](docs/adr/0006-role-tier-assurance-delegation.md).

## Background dispatches and file leases (OpenCode v2)

On OpenCode v2 the router decides which `subagent` calls of the root orchestrator run in the background, holds a
backgrounded result with required verification until its verdict, and gives child sessions file leases. These keys are
v2 only: v1 ignores them and logs one notice per process naming the configured keys.

| Key | Default | What it does |
|-----|---------|--------------|
| `routing.background.mode` | `"auto"` | `auto`: the router backgrounds a call it expects to be long; `model`: only calls the model sends with `background: true`; `off`: the router asks for the foreground, as before |
| `routing.background.minPredictedMs` | `45000` | With `auto`, the predicted duration in ms (`0`–`3600000`) from which a call runs in the background |
| `routing.leases.mode` | `"enforce"` | One holder per file per checkout; `off` takes no lease and refuses nothing |
| `routing.leases.run` | `"annotate"` | `router_run` on a leased target: `annotate` runs it and notes the lease, `refuse` refuses the run |
| `routing.executor.*` | see the reference | The plan executor's limits and modes ([Executing plans](#executing-plans)) |

`off` does not keep every child in the foreground: since OpenCode 2.3 the host runs every native subagent child in
the background, so under `off` a root orchestrator's verified call is still held and verified, and a role-routed call
still tracked (#191, 2.11.0). Details: [Background dispatches](docs/OPENCODE_V2.md#background-dispatches),
[File leases](docs/ROLES.md#file-leases); every key, type and range: [the `routing` keys](docs/CONFIG_REFERENCE.md#keys).

## Executing plans

On **OpenCode v2 in roles mode selected at start**, `/plan run <path>` asks the orchestrator to compile a Markdown plan into a durable task ledger and
dependency graph through `router_plan`. It shows the task count, critical path, expected makespan and manual tasks.
With the default `routing.executor.approve: "ask"`, compilation **does not start work**: review the summary, then use
`/plan approve <planId>` or explicitly approve that plan after seeing its summary. A request to run it is not approval;
the model never approves on its own. Global `approve: "auto"` is an explicit opt-in.

Ready tasks run in parallel in isolated git worktree slots, are verified there, then integrate serially through checks.
`/plan status [planId]` shows progress, inbox and metrics; `/plan inbox` lists decisions and `/plan answer <id> <text>`
answers one. Use `/plan pause <planId>` to stop new launches, `/plan resume <planId>` to continue, and `/plan land <planId>`
to request fast-forward landing into a clean checkout. `/plan abort <planId>` stops a plan (integrated work stays), and
`/plan adopt <planId>` takes over a running or paused plan whose owning session is gone (never one awaiting approval).
The ledger survives a restart; it is not conversation state.

- **Git LFS.** Executor git calls never download an LFS object (no smudge); a file whose object is already in the local
  LFS store is restored offline, and a landing that leaves pointer files raises an info `L-` inbox item
  ([Safety model](docs/EXECUTOR.md#safety-model)).
- **Start gate.** A state-changing plan action that reaches an executor not started yet waits up to 10 s, then is
  refused with `the plan executor is still starting; call again`; reads never wait
  ([Assembly and lifecycle](docs/EXECUTOR.md#assembly-and-lifecycle)).
- **Verify-tree sweep.** Each plan-task verification journals its process trees. After a crash, one sweep kills the
  dead server's trees before recovered work runs; a kill it cannot confirm parks the slot's work as `verify-tree-alive`
  with a blocking `F-` item, and `/plan resume` sweeps again ([Recovery](docs/EXECUTOR.md#recovery)).
- **Windows kills.** Process trees are ended through pinned handles, never `taskkill /T`. Under Constrained Language
  Mode (AppLocker, WDAC) that kill cannot run: a timed-out command is killed alone and what it started keeps running
  ([Windows limits](docs/VERIFICATION.md#windows-limits)).
- **WSL.** A repository, executor home or slots root on a Windows drive is refused at start: run the executor from
  Windows or use a Linux-side clone ([Linux notes](docs/EXECUTOR.md#linux-notes)).
- **Letter case.** Where the volume ignores letter case (APFS and HFS+ by default, exFAT, CIFS, ext4 casefold, a
  Windows drive under WSL), role agents get the executor home denied in every letter case too
  ([macOS notes](docs/EXECUTOR.md#macos-notes)).

The executor requires roles mode selected at start, enforced leases, a git repository and an available plan-task
verifier (`enforcement.verify.require` must not be `"never"`). It runs on Windows, Linux and macOS.
macOS is not exercised in CI: no CI job runs on macOS ([macOS notes](docs/EXECUTOR.md#macos-notes)).
OpenCode v1 registers no executor tool or command.
`router_plan` and `/plan` are registered only in roles mode at start, like `router_run`; tiers mode registers neither.
See [the executor guide](docs/EXECUTOR.md) for setup, every command/action/config key, the safety model, Windows, Linux and macOS notes,
recovery, troubleshooting, metrics and the owner checklist; [ADR 0007](docs/adr/0007-critical-path-execution.md) records
the decisions. `/annotate-plan` below only annotates a plan; it does not execute it.

## TUI status (OpenCode v2)

On OpenCode v2 (2.0.24 or later) the package also ships a TUI entry, `tui.ts`, that shows which model and effort the router's sessions run with:

- **Main session footer:** `effort <value>` in the prompt footer, only when no variant is selected (the host's footer row already shows a selected variant). Root sessions normally show `effort default`, because the router applies no effort to primary agents.
- **Delegated session view:** `<agent> · <model> · <effort>` above the composer.
- **Main session while delegates run (opt-in, `runningRow`):** one `<agent> · <model> · <effort>` row per running delegate directly above the prompt box, from before the delegate's first token until the delegate finishes (its session is no longer running); at most `maxRows` rows, then `+<k> more`; nothing when no delegate runs. Off by default, so the main session shows only the footer's effort; turn it on with `"options": { "runningRow": true }` in `cli.json`.

The effort is what the router applied to the session's latest turn, reported by the server plugin over the rpc `opencode-model-router.effort`. While that channel has no answer, the footer shows `effort default` and the delegate rows show the message's variant.

It is enabled automatically: OpenCode v2 auto-loads the TUI entry of every package listed in `opencode.json` `plugins`, when the server entry loads. Options (`enabled`, `footer`, `childView`, `runningRow`, `maxRows`) go in OpenCode v2's TUI config file `cli.json` (for example `~/.config/opencode/cli.json`), in an entry whose `package` is the package name, or the package directory for a local checkout:

<!-- cli.json example -->
```json
{
  "plugins": [
    { "package": "opencode-model-router", "options": { "runningRow": true, "maxRows": 6 } }
  ]
}
```

Turn it off with `"options": { "enabled": false }`, or with the selector `"-opencode-model-router.status"` placed after any explicit entry for the plugin. On OpenCode v1 it does nothing: v1 never loads `tui.ts`. Guide: [`docs/TUI_STATUS.md`](docs/TUI_STATUS.md); options: [`docs/CONFIG_REFERENCE.md`](docs/CONFIG_REFERENCE.md#tui-status-options-opencode-v2).

## Commands

| Command | Description |
|---------|-------------|
| `/tiers` | Show active tier configuration, models, rules, and each tier's resolved prompt style |
| `/preset` | List available presets |
| `/preset <name>` | Switch preset (e.g., `/preset openai`) |
| `/budget` | Show available modes and which is active |
| `/budget <mode>` | Switch routing mode (`normal`, `budget`, `quality`, `deep`) |
| `/annotate-plan [path]` | Annotate a plan file with `[tier:X]` tags for each step (and `[route …]` lines when the routing engine is live on v2) |
| `/router-reload` | Reload `tiers.json`, the override files and the state file without restarting; on v1 subagent models change only after a restart |
| `/router overrides` | Show the global + project override file paths and merge precedence |
| `/router models [provider]` | List valid model ids from your configured providers (with defaults and deprecated flags) |
| `/router enforce <off\|advisory\|enforced>` | Set delegation-enforcement mode (persisted) |
| `/router stats [--since <ISO>] [--until <ISO>] [--json] [--dir <path>]` | Routing engine statistics for a time window (dispatches, agreement, switches, savings estimate, verdict and false-refusal rates per key); same table as `npm run routing:stats` in a clone. The script does not read config: pass `--dir <routing.outcomes.path>` when set. |
| `/router approve <path>` | OpenCode v2, roles mode with `routing.repoParents`: approve a repository outside the parents for role dispatches with `root=<path>` (identity from git) |
| `/router repos` | List the approved repositories, their last use and expiry (same conditions) |
| `/router revoke <path>` | Remove an approval and drop the repository from every working set (same conditions) |
| `/router` | With no subcommand — or an unrecognized one — prints the `/router` help and the current enforcement mode, plus the line `router: engine=<mode> build=<version>+<sha7>` (the engine in force and the build of the running code; on v1 it also prints, always as `engine=static`) and, on v2 with a `routing` block, the cost doctor's findings |
| `/plan run <path> [--phases <ids>] [--done-before <id>]` | OpenCode v2, roles mode at start: compile a plan and show its summary; it does not start until approved ([Executing plans](#executing-plans)) |
| `/plan approve <planId>` | Approve a compiled plan and start it (not needed with `routing.executor.approve: "auto"`) |
| `/plan status [planId]` | Show plan progress, inbox and metrics |
| `/plan inbox [--plan <planId>]` | Show the inbox items waiting for an answer |
| `/plan answer [--plan <planId>] <id> <text>` | Answer an inbox item |
| `/plan pause\|resume\|abort <planId>` | Pause, resume or abort a plan (integrated work stays) |
| `/plan land <planId>` | Land a finished plan (fast-forward, clean checkout only) |
| `/plan adopt <planId>` | Adopt a running or paused plan whose owning session is gone |
| `/router-goal <objective>\|status\|pause\|resume\|clear` | OpenCode v2 (≥ 2.2.1): work toward an objective until the router's `testsPass` hard gate on the changed files and a grader on another model both pass; 30 rounds / 3 stalls / 2 h / 2M tokens caps ([Router goal](docs/GOAL.md)) |
| `/bypass [on\|off]` | Toggle the router off/on for the session |

**Work roots and cross-repo (OpenCode v2, roles mode).** A role dispatch works in one work root: the session
directory, or a git worktree of its repository named with `root=` on the route line. `routing.workRoots` (absolute
globs) covers worktrees created after the plugin started. `routing.repoParents` names parent directories whose
repositories a route line may target with `repo=`, `branch=` or `root=`; a repository outside them needs
`/router approve` first. Both keys are global-override only and inert on v1. See
[Work roots](docs/ROLES.md#work-roots),
[Repositories below parent directories](docs/ROLES.md#repositories-below-parent-directories-cross-repo) and
[Repositories outside routing.repoParents](docs/ROLES.md#repositories-outside-routingrepoparents).

## Plan annotation

For complex tasks, you can write a plan file and annotate each step with the correct tier. The `/annotate-plan` command reads the plan and adds `[tier:fast]`, `[tier:medium]`, or `[tier:heavy]` tags to each step based on the task taxonomy.

The orchestrator then reads these tags and delegates accordingly — removing ambiguity from routing decisions on long, multi-step tasks.

Example plan (before annotation):
```markdown
1. Find all API endpoints in the codebase
2. Add rate limiting middleware to each endpoint
3. Write integration tests for rate limiting
4. Design a token bucket algorithm for advanced rate limiting
```

After `/annotate-plan`:
```markdown
1. [tier:fast] Find all API endpoints in the codebase
2. [tier:medium] Add rate limiting middleware to each endpoint
3. [tier:medium] Write integration tests for rate limiting
4. [tier:heavy] Design a token bucket algorithm for advanced rate limiting
```

With the [routing engine](#cost-aware-routing-opt-in-opencode-v2) live on OpenCode v2, `/annotate-plan` also emits a `[route class=… risk=… d=…]` line per step, and pins (`pin`) every step whose final tag is `[tier:heavy]`, so the engine never reroutes it. A step that **starts with a code block** is skipped and reported (the command says which line and what to add by hand); the command never edits the file itself. Details: [`docs/ROUTING_ENGINE.md`](docs/ROUTING_ENGINE.md#annotate-plan).

## Token overhead

Measured with the bundled Anthropic preset in normal mode (the shipped `activePreset`/`activeMode` defaults), the routing protocol is 3,249 characters for a non-Claude orchestrator. A Claude orchestrator receives 4,021 characters after its authority prefix, or 6,357 characters when the 2,336-character DoD/enforcement section is enabled. That is roughly 812–1,766 tokens across the three paths at 3.6–4.0 characters per token. The optional anti-narration clause adds another 650 characters to the Claude path.

These are character counts of the prompts the shipped config actually produces, so they move whenever the protocol text does. `test/unit/docs-drift.test.ts` recomputes all three from `tiers.json` on every run and fails unless this section still quotes them, so a change that grows the protocol cannot land without updating these numbers.

| Version | Measured overhead | Features |
|---------|-------------------|----------|
| Before v1.4.0 | Earlier README token estimates were not measured and were inaccurate | Routing, caps, and enforcement evolved across releases |
| v1.4.0 | 2,970–4,540 chars (~740–1,260 tokens at 3.6–4.0 chars/token) | Trimmed protocol; path-dependent Claude and enforcement prefixes |
| v1.6.0 | 3,089–4,659 chars (~770–1,295 tokens at 3.6–4.0 chars/token) | +119 chars on every path: `CAP:none` now has to be justified by a `reason:` line, and the protocol says so twice (rule 7 and the per-dispatch paragraph) |

## Requirements

- [OpenCode](https://opencode.ai) v1 (`>=1.0.0 <2.0.0`) or v2 **2.0.20+** (TUI status: 2.0.24+). OpenCode v1 is
  **deprecated**: opencode-model-router 3.0.0 removes v1 support, and the 2.x line then gets security fixes only, until
  2027-03-31. Upgrade OpenCode with `opencode upgrade --major`
  ([OpenCode 2.0 release note](https://anoma.ly/notes/opencode-2-0); decision record:
  [ADR 0009](docs/adr/0009-opencode-v1-sunset.md)).
- Node.js 22+ (developing the plugin itself needs Node 22.18+, see [CONTRIBUTING.md](CONTRIBUTING.md#node-versions))
- Provider API keys configured in OpenCode

## License

GPL-3.0
