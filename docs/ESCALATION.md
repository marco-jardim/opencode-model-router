# Layer 3: Quality escalation ladder

Wraps the authoritative `delegate` tool with a retry → escalate → honest give-up loop, bounded by attempt count and a cost ceiling.

> **Scope**: applies to the `delegate` tool (Option ii) only. The Option (i) verify-dispatch around the built-in `task` tool is advisory-grade and cannot retry a finished task call; it appends a forcing note but does not escalate.

## Loop per delegation

```
produce (current tier)
  → verify (Layer-2 gate)
  → recordAttempt (cost += tier.costRatio)
  → nextAction  →  accept | retry | escalate | give_up
                           ↓ on retry / escalate
               inject previous failure reasons into next producer prompt
               as "[router escalation] ..."
```

## `nextAction` decision order

Pure, provably terminating. Evaluated in order; first match wins.

| # | condition | action |
|---|-----------|--------|
| 1 | `verdict.pass === true` | **ACCEPT** |
| 2 | `totalAttempts >= maxTotalAttempts` | **GIVE_UP** ("max total attempts") |
| 3 | `cumulativeCost > firstAttemptCost × costMultiple` | **GIVE_UP** ("cost ceiling exceeded") |
| 4 | `attemptsThisTier < maxAttemptsPerTier` | **RETRY** same tier |
| 5 | higher tier exists in ladder | **ESCALATE** |
| 6 | — | **GIVE_UP** ("no higher tier") |

Give-up checks (2, 3) precede retry/escalate, guaranteeing termination. ACCEPT is returned **only** when `pass === true`; a FAIL is never silently accepted.

## Honest give-up

```
[router status: unmet] ... after N attempt(s) across M escalation(s)
(final tier <tier>; <reason>)
```

Returns the scrubbed best producer text and scrubbed failure reasons. Never a fake pass.

## Policy defaults (`buildEscalatePolicy`)

| field | default |
|-------|---------|
| `ladder` | `["fast","medium","heavy"]` |
| `floorTier` | `null` |
| `maxAttemptsPerTier` | `1` |
| `maxTotalAttempts` | `4` |
| `costCeiling.multiple` | `4` |

`floorTier` pins the minimum starting tier, skipping cheap rungs for predictably-hard tasks.

## Cost ceiling worked example

```
ceiling = firstAttemptCostUnits × costCeiling.multiple
```

Bundled Anthropic cost ratios on OpenCode v2: `fast=1 / medium=4.8 / heavy=17.8` (Haiku medium states 1; Sonnet high and
Opus xhigh come from the [built-in Anthropic cost table](./CONFIG_REFERENCE.md#built-in-anthropic-cost-table-opencode-v2),
Artificial Analysis Intelligence Index v5.0.2 cost per task at list price, 2026-12-16). On OpenCode v1 they stay
`fast=1 / medium=5 / heavy=20`.

The runner adds each attempt's `costRatio` to the cumulative cost, and before the next attempt gives up when the
cumulative cost is **above** the ceiling (`maxTotalAttempts` is checked first). Starting at `fast` with `multiple: 4` →
ceiling `= 1 × 4 = 4`:

```
attempt 1  fast    cumulative 1     (≤ 4, continue)
attempt 2  fast    cumulative 2     (≤ 4, continue)   ← retry same tier
attempt 3  medium  cumulative 6.8   (> 4, STOP)       ← escalates once, then give_up   (v1: 7)
```

Effective shape: **[fast ×2, medium ×1] → give-up**. `heavy` is never reached from a `fast` start at `multiple: 4`.

Starting at `medium` (ceiling `= 4.8 × 4 = 19.2`; v1 `5 × 4 = 20`): `medium` 4.8, `medium` 9.6, `heavy` 27.4
(> 19.2, STOP; v1 30 > 20), so `heavy` runs once and the ladder gives up on cost, on both hosts. The bundled `hybrid`
preset's `heavy` (Opus high) is 10.2 on v2: from a `medium` start (5) the ceiling is 20 and the run is `medium` 5,
`medium` 10, `heavy` 20.2, which is just above 20, so it also gives up on cost after one `heavy` attempt, as on v1
(`heavy` 20, cumulative 30).

To reach `heavy` twice on the `anthropic` preset: raise `costCeiling.multiple`, or set `floorTier: "medium"` and size
the multiple so the ceiling covers `medium → heavy`: `multiple: 6` does on both hosts (v2: `firstAttemptCostUnits = 4.8`,
ceiling `28.8` covers 4.8 + 4.8 + 17.8 = 27.4; v1: `5`, ceiling `30` covers 5 + 5 + 20).

See [ENFORCEMENT_PRESETS.md](./ENFORCEMENT_PRESETS.md) for per-mode configurations that pair `floorTier` and `multiple`.

## Safety net

An independent hard iteration cap derived from `ladder.length × maxAttemptsPerTier` sits beside the policy. Even a misconfigured policy cannot loop forever.

## Composition with provider failover

Provider `fallback` is **advisory only** — a text chain injected into the orchestrator's system prompt (`buildFallbackInstructions`). There is no runtime provider-switching code; it is orthogonal to this runtime ladder.

| event | outcome |
|-------|---------|
| Transport / API error during a producer attempt | Caught → empty artefact → counts as **one** failed ladder attempt. No provider swap. No double-counted attempt. |
| Verification FAIL | Quality escalation ladder (runtime). |

Precedence: API error ⇒ (advisory) provider failover; verification FAIL ⇒ (runtime) quality escalation.

## Layer-1 guard coverage

Escalated re-dispatches run in fresh plugin-created producer sessions that are registered so Layer-1 still guards them.
