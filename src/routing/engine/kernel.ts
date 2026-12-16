/**
 * Decision kernel (M4) — expected cost of the whole cascade per candidate and the margin rule.
 *
 * Design: `docs/qa/cost-aware-routing/phase-1.4.md` → "Design (1.4.1)" §2.
 * Plan #74 §1.5: D5 (unit rule), D7 (rank priors), D8 (cascade cost), D9 (margin rule, amended by
 * A16: strict `<`, boundary kept, `best == chosen` never a switch), D13 (`pin`); amendments A1 (every
 * live candidate compares in `costRatio` units today) and A11 (permissions come from the caller).
 *
 * D8, for candidate k with successor next(k) on its ladder (terminal successor = give up at cost U):
 *
 *     C(k) = c_k + tax_k + (1 − p_k) · [ d · C(next(k)) + (1 − d) · U ]
 *
 *  - c_k   attempt cost in the decision unit: `costRatio` (ratio) or `expectedAttemptUSD` (usd);
 *  - tax_k orchestrator re-read cost of k's final message (`taxUSD`); 0 until measured, always 0 in
 *          ratio units (there is no USD→ratio exchange rate, so it is never invented);
 *  - p_k   Beta posterior mean of the key, prior `priorForOffset(rank(k) − rank(static tier) + shift(k) − shift(ref))`, where
 *          `shift` is the rung's capability score distance from its tier's own rung in ranks (±½ at most; 0 off v2);
 *  - d     `routing.detection[detection]`;
 *  - U     `GIVE_UP_COST[profile][risk]` (fast = 1), times the USD value of one ratio unit in usd.
 *
 * What "k fails and the failure is detected" leads to (A25): for a rung with a simulated runner path
 * (`Ladder.paths`, built by `ladders.ts` from `nextAction`/`advance` of the 1.5 runner) the same recurrence
 * runs over the attempts the runner really makes — retries, variant steps, covered-tier skips, the
 * `maxTotalAttempts` and the cost ceiling included — and ends in `U`. Rungs without a path (role chains,
 * hand-built ladders) use the static `next` pointer; a chain that reaches a router rung continues with that
 * rung's path as if it were a fresh dispatch (the runner state of the chain is not carried over).
 *
 * Caveat of the USD unit (QA-1.4-14): `U` is a ratio-unit constant, converted to USD with the price of ONE
 * ratio unit measured on the cheapest-ratio candidate (D8 "fast = 1"). That candidate's USD estimate is the
 * only anchor, so a noisy or stale estimate for it rescales `U` for the whole decision; when it cannot be
 * derived the decision falls back to ratio units for every candidate instead of mixing units (D5).
 *
 * Pure: no I/O, no clock, no module state. The only reads are the injected store view's
 * `posterior`/`cost`/`classTokenProfile`. Memoisation lives in arrays local to one `decide` call.
 * Every runtime import is a pure module (`outcomes/beta`, `outcomes/cost`, `outcomes/types`, `escalate/variants`, `router/cost-table`).
 */

import type { RoutingProfile } from "../../router/config";
import { variantPosition } from "../../escalate/variants";
import type { Need, Risk } from "../classify/types";
import { CAPABILITY_SCORE_PER_RANK } from "../../router/cost-table";
import { PRIOR_STRENGTH, priorForOffset } from "../outcomes/beta";
import { compareUnit, expectedAttemptUSD, isUnpriced, taxUSD } from "../outcomes/cost";
import type {
  AgentRef,
  CostStats,
  CostUnit,
  MeanStat,
  OutcomeKey,
  RouteChoice,
  TokenMeans,
  UnitCandidate,
} from "../outcomes/types";
import { makeKey, normalizeVariant, splitModelRef } from "../outcomes/types";
import { effectiveFactsOf } from "../roles/policy";
import type {
  Candidate,
  ChosenDispatch,
  Decision,
  DecisionInput,
  DecisionReasonCode,
  IneligibleReason,
  Ladder,
  RoleDecision,
  RoleDecisionInput,
} from "./types";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** D8 give-up cost `U = profile[risk]`, in cost units where fast = 1. */
export const GIVE_UP_COST: Readonly<Record<RoutingProfile, Readonly<Record<Risk, number>>>> = Object.freeze({
  frugal: Object.freeze({ low: 3, medium: 8, high: 20 }),
  balanced: Object.freeze({ low: 5, medium: 15, high: 40 }),
  safe: Object.freeze({ low: 10, medium: 30, high: 100 }),
});

/** D8 `remainingTurnsEstimate`. */
export const DEFAULT_REMAINING_TURNS = 4;

/**
 * A24 (QA-1.4-6, amended by QA-1.4-15): only a switch to a STRICTLY HIGHER rank is ungated. Every other
 * switch — down, sideways at an equal rank (a role agent on a rung of the pick's own tier, a lower variant of
 * the same model) — needs at least this much recorded evidence on the candidate's own key: the strength of a
 * D7 prior, so priors alone never move a dispatch down or sideways. (The name predates the amendment.)
 */
export const MIN_EVIDENCE_TO_SWITCH_DOWN: number = PRIOR_STRENGTH;

/** Decay and floating point make "five outcomes recorded a moment ago" 4.9999999…; this absorbs only that. */
const EVIDENCE_EPSILON = 1e-6;

/** Whether `n` effective outcomes (a posterior's `n`) reach {@link MIN_EVIDENCE_TO_SWITCH_DOWN}. */
export function hasMinEvidence(n: number): boolean {
  return Number.isFinite(n) && n + EVIDENCE_EPSILON >= MIN_EVIDENCE_TO_SWITCH_DOWN;
}

const EMPTY_MEAN: MeanStat = Object.freeze({ mean: 0, n: 0 });

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isFiniteNumber(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

function clamp01(x: unknown): number {
  return isFiniteNumber(x) ? Math.min(1, Math.max(0, x)) : 0;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/** Compact number for reason texts (≤ 4 decimals, no trailing zeros). */
function fmt(x: number): string {
  return Number.isFinite(x) ? String(Number(x.toFixed(4))) : String(x);
}

function ownValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** D8 `U` for a profile and a risk (balanced/medium semantics for an unknown value). */
export function giveUpCost(profile: RoutingProfile, risk: Risk): number {
  const table = ownValue(GIVE_UP_COST, profile) ?? GIVE_UP_COST.balanced;
  return ownValue(table, risk) ?? table.medium;
}

interface ModelParts {
  /** "" when the ref has no `provider/` prefix (makeKey stores `unknown`). */
  readonly provider: string;
  readonly model: string;
  readonly variant: string | null;
}

function modelParts(model: string, variant: string | null): ModelParts {
  const ref = splitModelRef(model);
  if (ref === null) return { provider: "", model, variant };
  return { provider: ref.provider, model: ref.model, variant: variant ?? ref.variant };
}

function keyOf(cls: string, agent: AgentRef, parts: ModelParts): OutcomeKey {
  return makeKey(cls, agent, parts.provider, parts.model, parts.variant);
}

function routeChoice(key: OutcomeKey, agent: AgentRef, parts: ModelParts): RouteChoice {
  return Object.freeze({
    key,
    agent: agent.id,
    origin: agent.origin,
    model: parts.provider === "" ? parts.model : `${parts.provider}/${parts.model}`,
    variant: normalizeVariant(parts.variant),
  });
}

/**
 * Outcome key of a candidate (or the chosen dispatch) for class `cls` — the one key format the
 * kernel, the store and the decision log share (`class|origin:agent|provider/model#variant`).
 */
export function candidateKey(
  cls: string,
  candidate: { readonly agent: AgentRef; readonly model: string; readonly variant: string | null },
): OutcomeKey {
  return keyOf(cls, candidate.agent, modelParts(candidate.model, candidate.variant));
}

/** A11: the evaluated permissions cover every need; unknown permissions (`null`) cover none. */
export function coversNeeds(grants: readonly Need[] | null, needs: readonly Need[]): boolean {
  return needs.every((need) => grants !== null && grants.includes(need));
}

/** `provider/model` of a dispatch (a `#variant` suffix split off) and its normalized variant (`default` when none). */
function canonicalRung(dispatch: { readonly model: string; readonly variant: string | null }): { readonly model: string; readonly variant: string } {
  const parts = modelParts(dispatch.model, dispatch.variant);
  return { model: (parts.provider === "" ? parts.model : `${parts.provider}/${parts.model}`).toLowerCase(), variant: normalizeVariant(parts.variant) };
}

/**
 * A34 (QA-G-B1): the CAPABILITY rank of a dispatch — what the model it runs on is worth on the escalate ladder, whatever agent
 * runs it. The highest rank of a preset rung with its exact `model#variant`; when no rung has that variant, the highest rank of
 * any preset rung on its model; never less than `candidateRank` (its rank as a candidate, when it is one). `null` when no preset
 * rung is on its model and it has no candidate rank.
 *
 * Why: a role agent's candidate rank is capped at the class's owning tier (A25). That cap is right for a CANDIDATE (an agent on
 * the heavy model serving a medium class is priced as a medium option), but the pick is the status quo that D9 "never down"
 * protects: `@general` on the parent's `opus#xhigh` is heavy-capable, and moving it to the medium tier on high-risk work without
 * detection is a move down. The table is `ladder.presetRungs`; a hand-built ladder without one uses its router rungs.
 */
export function capabilityRank(
  ladder: Pick<Ladder, "presetRungs" | "candidates" | "reachable">,
  dispatch: { readonly model: string; readonly variant: string | null },
  candidateRank: number | null,
): number | null {
  return capabilityRankLookup(ladder)(dispatch, candidateRank);
}

/** Index once per decision: evidence checks must stay linear on long ladders. */
function capabilityRankLookup(ladder: Pick<Ladder, "presetRungs" | "candidates" | "reachable">) {
  const table = ladder.presetRungs
    ?? [...ladder.candidates, ...(ladder.reachable ?? [])].filter((rung) => rung.agent.origin === "router");
  const models = new Map<string, number>();
  const exact = new Map<string, Map<string, number>>();
  for (const rung of table) {
    if (!isFiniteNumber(rung.rank)) continue;
    const own = canonicalRung(rung);
    models.set(own.model, Math.max(models.get(own.model) ?? -Infinity, rung.rank));
    let variants = exact.get(own.model);
    if (variants === undefined) { variants = new Map(); exact.set(own.model, variants); }
    variants.set(own.variant, Math.max(variants.get(own.variant) ?? -Infinity, rung.rank));
  }
  return (dispatch: { readonly model: string; readonly variant: string | null }, candidateRank: number | null): number | null => {
    const target = canonicalRung(dispatch);
    const preset = exact.get(target.model)?.get(target.variant) ?? models.get(target.model) ?? null;
    const floor = isFiniteNumber(candidateRank) ? candidateRank : null;
    if (preset === null) return floor;
    return floor === null ? preset : Math.max(preset, floor);
  };
}

/**
 * A34 (QA-G-B6): `candidate` runs the pick's own model on a variant that is NOT placed at or above the pick's on the effort scale
 * every variant ladder follows (`escalate/variants`: ladders rise strictly in effort, `default` sits just below `high`) — a lower
 * effort at an equal rank. A variant that cannot be placed (an unranked id) is not known to be at or above, so it counts as lower:
 * under D9 "never down" the unknown side is the conservative one. The same model#variant is never lower.
 */
export function lowerEffortOnSameModel(
  candidate: { readonly model: string; readonly variant: string | null },
  pick: { readonly model: string; readonly variant: string | null },
): boolean {
  const c = canonicalRung(candidate);
  const p = canonicalRung(pick);
  if (c.model !== p.model || c.variant === p.variant) return false;
  const cPos = variantPosition(c.variant);
  const pPos = variantPosition(p.variant);
  return cPos === null || pPos === null || cPos < pPos;
}

/** The most a capability score moves a rung within its rank, in ranks (either way). */
const MAX_CAPABILITY_SHIFT = 0.5;

/**
 * How far a rung sits above (+) or below (−) its tier's own rung, in ranks: `(score − baseScore(rank)) / D`, clamped to ±½,
 * with `D` = {@link CAPABILITY_SCORE_PER_RANK}. 0 when the rung or the tier's own rung has no score (always off OpenCode v2).
 */
function capabilityShift(candidate: Pick<Candidate, "rank" | "capabilityScore">, baseScores: Ladder["baseScores"]): number {
  const score = candidate.capabilityScore;
  const base = baseScores?.[candidate.rank];
  if (!isFiniteNumber(score) || !isFiniteNumber(base)) return 0;
  return Math.min(MAX_CAPABILITY_SHIFT, Math.max(-MAX_CAPABILITY_SHIFT, (score - base) / CAPABILITY_SCORE_PER_RANK));
}

/** Both rungs are scored and `candidate`'s score is strictly below `pick`'s: a lower rung at the same rank. */
function scoredBelow(candidate: Pick<Candidate, "capabilityScore">, pick: Pick<Candidate, "capabilityScore">): boolean {
  const a = candidate.capabilityScore;
  const b = pick.capabilityScore;
  return isFiniteNumber(a) && isFiniteNumber(b) && a < b;
}

/** D5 `tokenSamples`: the key's own token samples, else the class-pooled profile's (1.3, C1). */
function tokenSamples(stats: CostStats | null, profile: TokenMeans | null): number {
  if (stats !== null && stats.tokens.n >= 1) return stats.tokens.n;
  return profile?.n ?? 0;
}

// ---------------------------------------------------------------------------
// The kernel
// ---------------------------------------------------------------------------

/**
 * Decide one dispatch: `C(k)` for every candidate, `best` = argmin over the orchestrator's pick and
 * the eligible candidates, and whether `enforce` would switch (D9 as amended by A16).
 *
 * Switch iff ALL hold: not pinned; the pick is a priced candidate; `best` is another candidate;
 * `facts.confidence ≥ minClassConfidence`; `C(best) < (1 − margin) · C(chosen)` (strict).
 * Eligibility of a candidate as `best` (the pick itself is always eligible — it is the status quo):
 * its permissions cover `facts.needs` (A11), it is not below `floorRank`, and when `risk == high &&
 * detection == none` (D9 "never down", A34) it is neither below the pick's CAPABILITY rank
 * ({@link capabilityRank}, not the pick's capped candidate rank) nor the pick's own model on a lower-effort
 * variant ({@link lowerEffortOnSameModel}) nor, on v2, a same-rank rung with a lower capability score than the pick's. The A24/A27 "strictly higher rank" exemption from the evidence
 * gate is measured against the same capability rank.
 *
 * Class trust (1.2 → 1.4 handoff): below `minClassConfidence` the store is not read at all — no
 * posterior or cost is taken under an untrusted class; priors are then centred on the pick's rank.
 *
 * Never throws for well-typed input; non-finite numbers degrade to the conservative side
 * (an unusable successor is a give-up, an unusable candidate is ineligible, a bad margin never switches).
 */
export function decide(input: DecisionInput): Decision {
  const { facts, ladder, routing } = input;
  const cls = facts.class;
  const cands = ladder.candidates;
  const n = cands.length;
  const pinned = input.pin === true;

  const chosenParts = modelParts(input.chosen.model, input.chosen.variant);
  const chosenKey = keyOf(cls, input.chosen.agent, chosenParts);
  const chosen = routeChoice(chosenKey, input.chosen.agent, chosenParts);

  const classConfidence = clamp01(facts.confidence);
  const minConfidence = routing.minClassConfidence;
  const margin = routing.margin;
  const trusted = isFiniteNumber(minConfidence) && classConfidence >= minConfidence;
  const store = trusted ? input.store : null;

  if (n === 0) {
    return freezeDecision({
      chosen,
      best: null,
      argmin: null,
      switched: false,
      pinned,
      confidence: 0,
      reasonCode: "kept:no-candidates",
      reason: "kept: no candidate survived the ladder filters",
      costs: {},
      unit: "ratio",
      ineligible: {},
      target: null,
      pickRank: null,
    });
  }

  // `all` = the dispatchable candidates, then the rungs only the 1.5 runner reaches (A25): the second kind is
  // priced like the first (it can sit on a simulated path) but is never `best`.
  const all: readonly Candidate[] = ladder.reachable === undefined || ladder.reachable.length === 0
    ? cands
    : [...cands, ...ladder.reachable];
  const total = all.length;
  const parts = all.map((c) => modelParts(c.model, c.variant));
  const keys = all.map((c, k) => keyOf(cls, c.agent, parts[k]!));
  let chosenIndex = -1;
  for (let k = 0; k < n; k++) {
    if (keys[k] === chosenKey) {
      chosenIndex = k;
      break;
    }
  }
  const chosenRank = chosenIndex >= 0 ? cands[chosenIndex]!.rank : null;
  // A34 (QA-G-B1): what the pick is worth, not its capped candidate rank: never-down and the A24/A27 test compare against this.
  const rankOf = capabilityRankLookup(ladder);
  const pickRank = chosenRank === null ? null : rankOf(input.chosen, chosenRank);

  // --- p_k: D7 prior by rank offset + evidence (store reads only for a trusted class) ------------
  const referenceRank = trusted
    ? (ladder.classRank ?? chosenRank ?? 0)
    : (chosenRank ?? ladder.classRank ?? 0);
  // Capability shift (OpenCode v2, scored rungs only): a rung's score moves its offset by up to half a rank, relative to the
  // reference's own shift when the reference is the pick (the class rank is a tier, shift 0). No score → integer offsets, as before.
  const referenceIsPick = chosenRank !== null && !(trusted && ladder.classRank !== null);
  const referenceShift = referenceIsPick ? capabilityShift(cands[chosenIndex]!, ladder.baseScores) : 0;
  const p = new Float64Array(total);
  const evidence = new Float64Array(total);
  for (let k = 0; k < total; k++) {
    const candidate = all[k]!;
    const prior = priorForOffset(candidate.rank - referenceRank + capabilityShift(candidate, ladder.baseScores) - referenceShift);
    const priorMean = prior.alpha / (prior.alpha + prior.beta);
    if (store === null) {
      p[k] = priorMean;
      continue;
    }
    const post = store.posterior(keys[k]!, prior);
    p[k] = isFiniteNumber(post.mean) ? clamp01(post.mean) : priorMean;
    evidence[k] = isFiniteNumber(post.n) && post.n > 0 ? post.n : 0;
  }

  // --- unit (D5) and c_k ------------------------------------------------------------------------
  const stats: (CostStats | null)[] = all.map((_, k) => (store === null ? null : store.cost(keys[k]!)));
  const classProfile = store === null ? null : store.classTokenProfile(cls);
  let unit: CostUnit = "ratio";
  let usd: readonly number[] | null = null;
  let usdPerRatioUnit = 1;
  if (store !== null) {
    const unitCandidates: UnitCandidate[] = all.map((c, k) => ({
      key: keys[k]!,
      priced: !isUnpriced(c.pricing),
      measuredUSD: stats[k]?.measuredUSD ?? EMPTY_MEAN,
      tokenSamples: tokenSamples(stats[k] ?? null, classProfile),
    }));
    if (compareUnit(unitCandidates) === "usd") {
      const estimates = all.map((c, k) => expectedAttemptUSD(stats[k]!, c.pricing, classProfile));
      const scale = usdScale(all, estimates);
      if (scale !== null && estimates.every((v) => isFiniteNumber(v) && v >= 0)) {
        unit = "usd";
        usd = estimates as number[];
        usdPerRatioUnit = scale;
      }
    }
  }

  const c = new Float64Array(total);
  const usable = new Uint8Array(total);
  for (let k = 0; k < total; k++) {
    const value = usd !== null ? usd[k]! : all[k]!.costRatio;
    const ok = usd !== null ? isFiniteNumber(value) && value >= 0 : isFiniteNumber(value) && value > 0;
    c[k] = ok ? value : 0;
    usable[k] = ok ? 1 : 0;
  }

  // --- tax_k (D8): measured USD only; 0 in ratio units and until measured ------------------------
  const tax = new Float64Array(total);
  const orchestrator = input.orchestrator ?? null;
  if (unit === "usd" && orchestrator !== null) {
    const turns = isFiniteNumber(input.remainingTurns) && input.remainingTurns >= 0
      ? input.remainingTurns
      : DEFAULT_REMAINING_TURNS;
    for (let k = 0; k < total; k++) {
      const s = stats[k];
      if (s === null || s === undefined) continue;
      const t = taxUSD(s.finalMessageTokens, turns, orchestrator.pricing, orchestrator.contextTokens);
      tax[k] = isFiniteNumber(t) && t > 0 ? t : 0;
    }
  }

  // --- d and U ----------------------------------------------------------------------------------
  const d = clamp01(ownValue(routing.detection as Readonly<Record<string, number>>, input.detection));
  const U = giveUpCost(routing.profile, facts.risk) * usdPerRatioUnit;

  // --- simulated runner paths (A25): the usable prefix of each candidate's attempt list --------------
  const pathCache: (readonly number[] | null)[] = new Array<readonly number[] | null>(n).fill(null);
  for (let k = 0; k < n; k++) {
    const raw = ladder.paths?.[k];
    if (!Array.isArray(raw)) continue;
    const prefix: number[] = [];
    for (const a of raw as readonly unknown[]) {
      if (typeof a !== "number" || !Number.isInteger(a) || a < 0 || a >= total || usable[a] !== 1) break;
      prefix.push(a);
    }
    if (prefix.length > 0) pathCache[k] = prefix;
    else usable[k] = 0; // its first attempt cannot be priced
  }

  // --- C(k): D8 recursion, evaluated iteratively and memoised per call --------------------------------
  //   C(k) = c_k + tax_k + (1 − p_k)·[d·C(next(k)) + (1 − d)·U]        (static `next` chain)
  // A candidate with a simulated path a_1…a_m (a_1 = k) is the same recurrence over the attempts the runner
  // makes (retries and variant steps included), ending in `U` after a_m. Iteration, not recursion: a chain of
  // thousands of rungs must not be able to exhaust the stack (QA-1.4-12).
  const memo = new Float64Array(n);
  const visit = new Uint8Array(n); // 0 = new, 1 = on the current chain, 2 = done
  const next = ladder.next;
  const attemptValue = (a: number, after: number): number =>
    c[a]! + tax[a]! + (1 - p[a]!) * (d * after + (1 - d) * U);
  const cascade = (start: number): number => {
    if (visit[start] === 2) return memo[start]!;
    const stack: number[] = [];
    let tail = U;
    let k = start;
    for (;;) {
      if (visit[k] === 2) {
        tail = memo[k]!;
        break;
      }
      if (visit[k] === 1) {
        tail = U; // defensive: a cycle is a give-up, never an infinite escalation
        break;
      }
      const path = pathCache[k];
      if (path !== null && path !== undefined) {
        let value = U;
        for (let i = path.length - 1; i >= 0; i--) value = attemptValue(path[i]!, value);
        memo[k] = value;
        visit[k] = 2;
        tail = value;
        break;
      }
      visit[k] = 1;
      stack.push(k);
      const j = next[k];
      if (typeof j === "number" && Number.isInteger(j) && j >= 0 && j < n && usable[j] === 1) {
        k = j;
        continue;
      }
      tail = U; // no, out-of-range or unusable successor: give up
      break;
    }
    for (let i = stack.length - 1; i >= 0; i--) {
      const node = stack[i]!;
      tail = attemptValue(node, tail);
      memo[node] = tail;
      visit[node] = 2;
    }
    return memo[start]!;
  };

  const C = new Float64Array(n).fill(Number.NaN);
  const costs: Record<string, number> = {};
  for (let k = 0; k < n; k++) {
    if (usable[k] !== 1) continue;
    const value = cascade(k);
    C[k] = value;
    if (isFiniteNumber(value) && !Object.prototype.hasOwnProperty.call(costs, keys[k]!)) costs[keys[k]!] = value;
  }
  // --- best: argmin over the pick and the eligible candidates ------------------------------------
  const chosenPriced = chosenIndex >= 0 && usable[chosenIndex] === 1 && isFiniteNumber(C[chosenIndex]);
  const floorRank = isFiniteNumber(input.floorRank) ? input.floorRank : null;
  const neverDown = facts.risk === "high" && input.detection === "none";
  const ineligible: Record<string, IneligibleReason> = {};
  let best = chosenPriced ? chosenIndex : -1;
  // A27: `argmin` is what the old single-argmin-then-gate rule would have picked; `best` is drawn only from the candidates
  // that survive the evidence filter as well (evidence, or a strictly higher rank than the pick).
  let argmin = best;
  for (let k = 0; k < n; k++) {
    if (k === chosenIndex || keys[k] === chosenKey) continue;
    const cand = cands[k]!;
    let why: IneligibleReason | null = null;
    if (usable[k] !== 1 || !isFiniteNumber(C[k])) why = "invalid-cost";
    else if (!coversNeeds(cand.grants, facts.needs)) why = "needs";
    else if (floorRank !== null && cand.rank < floorRank) why = "floor";
    else if (
      neverDown && pickRank !== null
      && (cand.rank < pickRank
        || (cand.rank === pickRank && (lowerEffortOnSameModel(cand, input.chosen) || scoredBelow(cand, cands[chosenIndex]!))))
    ) {
      // A34: below the pick's capability rank, the pick's model on a lower variant at its rank (QA-G-B1/B6), or (v2) a rung
      // at the pick's rank with a lower capability score.
      why = "never-down";
    }
    if (why !== null) {
      if (!Object.prototype.hasOwnProperty.call(ineligible, keys[k]!)) ineligible[keys[k]!] = why;
      continue;
    }
    // Strict: ties keep the pick (considered first), then the earlier rung.
    if (argmin < 0 || C[k]! < C[argmin]!) argmin = k;
    const presetRank = rankOf(cand, null);
    if (!(pickRank !== null && cand.rank > pickRank && presetRank !== null && presetRank > pickRank) && !hasMinEvidence(evidence[k]!)) {
      if (!Object.prototype.hasOwnProperty.call(ineligible, keys[k]!)) ineligible[keys[k]!] = "evidence";
      continue;
    }
    if (best < 0 || C[k]! < C[best]!) best = k;
  }

  const bestIndex = best >= 0 ? best : null;
  const argminIndex = argmin >= 0 ? argmin : null;
  const argminChoice = argminIndex === null ? null : routeChoice(keys[argminIndex]!, cands[argminIndex]!.agent, parts[argminIndex]!);
  const bestChoice = bestIndex === null ? null : routeChoice(keys[bestIndex]!, cands[bestIndex]!.agent, parts[bestIndex]!);
  const bestCost = bestIndex === null ? Number.NaN : C[bestIndex]!;
  const chosenCost = chosenPriced ? C[chosenIndex]! : Number.NaN;

  // --- D9 (A16), A27 ------------------------------------------------------------------------------
  // `gated`: the evidence filter removed a cheaper candidate, so `best` fell back to the pick. The margin, class-confidence
  // and config checks then judge that cheaper candidate (the one the old argmin-then-gate rule would have judged), so the
  // reason codes keep their precedence; only the last step differs (`kept:evidence` instead of a switch).
  const gated = bestIndex !== null && bestIndex === chosenIndex && argminIndex !== null && argminIndex !== chosenIndex;
  const decidingIndex = gated ? argminIndex : bestIndex;
  const decidingCost = decidingIndex === null ? Number.NaN : C[decidingIndex]!;
  const marginValid = isFiniteNumber(margin) && margin >= 0 && margin < 1;
  const threshold = marginValid ? (1 - margin) * chosenCost : Number.NaN;
  let reasonCode: DecisionReasonCode;
  let reason: string;
  if (bestIndex === null) {
    reasonCode = "kept:no-candidates";
    reason = "kept: no candidate could be priced";
  } else if (pinned) {
    reasonCode = "kept:pinned";
    reason = `kept: pinned dispatch (best ${bestChoice!.key} at ${fmt(bestCost)} ${unit})`;
  } else if (!chosenPriced) {
    reasonCode = "kept:chosen-not-candidate";
    reason = `kept: the chosen ${chosenKey} is not a priced candidate`;
  } else if (bestIndex === chosenIndex && !gated) {
    reasonCode = "kept:best-is-chosen";
    reason = `kept: the chosen dispatch is the cheapest (${fmt(chosenCost)} ${unit})`;
  } else if (!marginValid || !isFiniteNumber(minConfidence)) {
    reasonCode = "kept:invalid-config";
    reason = "kept: routing.margin or routing.minClassConfidence is not a usable number";
  } else if (classConfidence < minConfidence) {
    reasonCode = "kept:class-confidence";
    reason = `kept: class confidence ${fmt(classConfidence)} < minClassConfidence ${fmt(minConfidence)}`;
  } else if (!(decidingCost < threshold)) {
    reasonCode = "kept:margin";
    // R2-4: when the evidence filter left `best` at the pick, the cost compared is the cheapest option's (the gated one), and the reason says so.
    reason = gated
      ? `kept: C(cheapest)=${fmt(decidingCost)} (${argminChoice!.key}, gated by evidence) is not < (1 − ${fmt(margin)})·C(chosen)=${fmt(threshold)} ${unit}`
      : `kept: C(best)=${fmt(decidingCost)} is not < (1 − ${fmt(margin)})·C(chosen)=${fmt(threshold)} ${unit}`;
  } else if (gated) {
    reasonCode = "kept:evidence";
    reason = `kept: the cheapest option ${argminChoice!.key} (${fmt(decidingCost)} ${unit}, rank ${cands[argminIndex!]!.rank}, the pick is rank ${pickRank ?? cands[chosenIndex]!.rank}) needs ≥ ${MIN_EVIDENCE_TO_SWITCH_DOWN} recorded outcomes, it has ${fmt(evidence[argminIndex!]!)}; the chosen dispatch is the cheapest eligible (${fmt(chosenCost)} ${unit})`;
  } else {
    reasonCode = "switched";
    reason = `switched: C(best)=${fmt(bestCost)} < (1 − ${fmt(margin)})·C(chosen)=${fmt(threshold)} ${unit}`;
  }
  // QA-1.4-17: a pick below `floorTier` is not what the runner would start on; say so, and say what was priced.
  if (floorRank !== null && chosenRank !== null && chosenRank < floorRank) {
    const lifted = chosenIndex >= 0 && pathCache[chosenIndex] !== null && pathCache[chosenIndex]![0] !== chosenIndex;
    reason += ` [the pick is below floorTier (rank ${chosenRank} < ${floorRank}); ${lifted
      ? "its cost is that of the floor path the runner starts on"
      : "it is priced as dispatched"}]`;
  }

  const bestEvidence = bestIndex === null ? 0 : evidence[bestIndex]!;
  const confidence = bestIndex === null
    ? 0
    : round2(classConfidence * (bestEvidence / (bestEvidence + PRIOR_STRENGTH)));

  return freezeDecision({
    chosen,
    best: bestChoice,
    argmin: argminChoice,
    switched: reasonCode === "switched",
    pinned,
    confidence,
    reasonCode,
    reason,
    costs,
    unit,
    ineligible,
    target: bestIndex === null ? null : cands[bestIndex]!,
    pickRank,
  });
}

/**
 * USD value of one `costRatio` unit (D8 "U in cost units where fast = 1", expressed in USD): the
 * USD estimate of the cheapest-ratio candidate divided by its ratio. `null` when it cannot be
 * derived (the decision then falls back to ratio units for every candidate — never mixed).
 */
function usdScale(cands: readonly Candidate[], estimates: readonly (number | null)[]): number | null {
  let ref = -1;
  for (let k = 0; k < cands.length; k++) {
    const r = cands[k]!.costRatio;
    if (!isFiniteNumber(r) || r <= 0) continue;
    if (ref < 0 || r < cands[ref]!.costRatio) ref = k;
  }
  if (ref < 0) return null;
  const e = estimates[ref];
  if (!isFiniteNumber(e) || e <= 0) return null;
  const scale = e / cands[ref]!.costRatio;
  return isFiniteNumber(scale) && scale > 0 ? scale : null;
}

function freezeDecision(d: Decision): Decision {
  Object.freeze(d.costs);
  Object.freeze(d.ineligible);
  return Object.freeze(d);
}

// ---------------------------------------------------------------------------
// Role dispatches (role-tier-assurance plan §2.1, §2.3, P1.2 T1.2.3/T1.2.4)
// ---------------------------------------------------------------------------

/** Upper bound of `routing.exploration.rate` (plan PLAN-14: off by default, at most one dispatch in five). */
export const MAX_EXPLORATION_RATE = 0.2;

/** The exploration rate actually used: finite values clamped to `[0, MAX_EXPLORATION_RATE]`, anything else 0 (off). */
export function explorationRate(rate: unknown): number {
  return isFiniteNumber(rate) && rate > 0 ? Math.min(rate, MAX_EXPLORATION_RATE) : 0;
}

/**
 * Deterministic draws in [0, 1) seeded by a string (FNV-1a 32-bit → mulberry32). Pure: the same seed yields the same
 * sequence, so a decision row can be replayed from its `decisionID`.
 */
function seededDraws(seed: string): () => number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let s = h >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `a` sits strictly above `b` on the escalate ladder: a higher rank, or at the same rank `b`'s own model on a higher-effort
 * variant, or (v2) a rung with a higher capability score (both scored).
 */
function rungAbove(a: Candidate, b: Candidate): boolean {
  return a.rank > b.rank || (a.rank === b.rank && (lowerEffortOnSameModel(b, a) || scoredBelow(b, a)));
}

/** First candidate of the first window tier at or above `rank` that has one, else of the highest tier that has one. */
function roleCandidateAt(ladder: RoleDecisionInput["ladder"], rank: number): number | null {
  for (const t of ladder.tiers) if (t.rank >= rank && t.first !== null) return t.first;
  for (let i = ladder.tiers.length - 1; i >= 0; i--) if (ladder.tiers[i]!.first !== null) return ladder.tiers[i]!.first;
  return null;
}

/**
 * Decide one ROLE dispatch (T1.2.3, T1.2.4) on a `ladders.buildRoleLadder` graph. Tier-mode {@link decide} is untouched;
 * this runs it with the role's pick and adds the role rules:
 *
 * 0. facts = `effectiveFactsOf(input.classified)` (raise-only risk/scope, QA-P12-1-1); `detection` is EFFECTIVE (branded).
 * 1. base = the pinned tier's rung when the window has a pin, else the static default (class tier clamped into
 *    `[floor, ceiling]`); on a resume, raised to the running rung when that rung is a candidate above it
 *    (`resume:running`), else to the first rung at the running model's capability rank (`resume:off-ladder`) or, when
 *    that rank is unknown, to the window ceiling (`resume:off-ladder:lift`). Never below the running rung.
 * 2. `decide` with `chosen` = base, `pin` = pinned, `floorRank` = the window floor: A27 (evidence gate) and A34
 *    (never-down against the capability rank) apply exactly as in tier mode; every candidate is inside the window.
 * 3. `enforce` applies the kernel's switch, except on a resume (A30: `kept:resume`, the decision is only logged).
 * 4. Exploration (T1.2.4, `enforce` only): with rate `r = explorationRate(exploration.rate)` > 0, never when pinned,
 *    resumed, `facts.risk == high` or `detection != deterministic`; targets = the candidates at or above the floor and
 *    strictly below the static default. Draw `u, v` from the `decisionID` seed: `u < r` → dispatch target
 *    `⌊v·|targets|⌋` (reason `explore`, `switched` false). This is the one documented exception to D9 "never down".
 *    `propensity` = P(dispatch) under this ε-greedy mixture: `(1 − r)·[dispatch = exploit] + r/|targets|·[dispatch ∈ targets]`,
 *    1 when no draw was possible.
 *
 * I2: `dispatch` is always a candidate, so always inside `[floor, ceiling]`. An empty ladder → `dispatch` null
 * (`window:no-candidates`): P2.1 refuses the role dispatch and never falls back to `buildEscalatePolicy`/`buildLadder`
 * (QA-P12-1-5).
 */
export function decideRole(input: RoleDecisionInput): RoleDecision {
  const { ladder } = input;
  const facts = effectiveFactsOf(input.classified);
  const cands = ladder.candidates;
  const reasons: string[] = [...ladder.reasons];
  const pinned = ladder.pinnedIndex !== null;
  let base = ladder.pinnedIndex ?? ladder.staticDefault;

  const resume = input.resume ?? null;
  if (resume !== null && base !== null) {
    const running = canonicalRung(resume);
    const at = cands.findIndex((c) => {
      const own = canonicalRung(c);
      return own.model === running.model && own.variant === running.variant;
    });
    if (at >= 0) {
      if (rungAbove(cands[at]!, cands[base]!)) {
        base = at;
        reasons.push("resume:running");
      }
    } else {
      // QA-P12-1-3: a running model that is not a candidate is still never moved below: raise to the first rung at its
      // capability rank (preset table); an unknown rank fails closed to the window ceiling.
      const rank = capabilityRank(ladder, resume, null);
      const lifted = rank === null ? roleCandidateAt(ladder, ladder.ceilingRank ?? Infinity) : roleCandidateAt(ladder, rank);
      if (lifted !== null && cands[lifted]!.rank > cands[base]!.rank) base = lifted;
      reasons.push(rank === null ? "resume:off-ladder:lift" : "resume:off-ladder");
    }
  }

  const chosen: ChosenDispatch = base === null
    ? { agent: { origin: "role", id: ladder.role }, model: "", variant: null }
    : { agent: cands[base]!.agent, model: cands[base]!.model, variant: cands[base]!.variant };
  const decision = decide({
    facts,
    chosen,
    ladder,
    detection: input.detection,
    pin: pinned,
    routing: input.routing,
    store: input.store,
    floorRank: ladder.floorRank,
    orchestrator: input.orchestrator ?? null,
    ...(input.remainingTurns !== undefined ? { remainingTurns: input.remainingTurns } : {}),
  });
  if (base === null) {
    return Object.freeze({ decision, base: null, dispatch: null, switched: false, explore: false, propensity: 1, reasons: Object.freeze(reasons) });
  }

  const enforce = input.engine === "enforce";
  const resumed = resume !== null;
  if (resumed && decision.switched) reasons.push("kept:resume");
  const switched = enforce && !resumed && decision.switched && decision.target !== null;
  const exploit = switched ? cands.indexOf(decision.target!) : base;

  // --- exploration (T1.2.4) --------------------------------------------------------------------------------
  const rate = enforce ? explorationRate(input.exploration?.rate) : 0;
  const targets: number[] = [];
  const def = ladder.staticDefault;
  const floorRank = ladder.floorRank;
  const eligible = rate > 0 && !pinned && !resumed && facts.risk !== "high" && input.detection === "deterministic";
  if (eligible && def !== null && floorRank !== null) {
    for (let k = 0; k < cands.length; k++) {
      if (cands[k]!.rank >= floorRank && rungAbove(cands[def]!, cands[k]!)) targets.push(k);
    }
  }
  let dispatch = exploit;
  let explore = false;
  let propensity = 1;
  if (targets.length > 0) {
    const draw = seededDraws(input.exploration!.decisionID);
    const u = draw();
    const v = draw();
    if (u < rate) {
      explore = true;
      dispatch = targets[Math.min(targets.length - 1, Math.floor(v * targets.length))]!;
      reasons.push("explore");
    }
    propensity = (dispatch === exploit ? 1 - rate : 0) + (targets.includes(dispatch) ? rate / targets.length : 0);
  }

  return Object.freeze({
    decision,
    base: cands[base]!,
    dispatch: cands[dispatch]!,
    switched: switched && !explore,
    explore,
    propensity,
    reasons: Object.freeze(reasons),
  });
}
