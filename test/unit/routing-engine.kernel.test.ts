import { afterEach, describe, it, expect } from "vitest";
import {
  DEFAULT_REMAINING_TURNS,
  GIVE_UP_COST,
  MIN_EVIDENCE_TO_SWITCH_DOWN,
  candidateKey,
  capabilityRank,
  coversNeeds,
  decide,
  giveUpCost,
  hasMinEvidence,
  lowerEffortOnSameModel,
} from "../../src/routing/engine/kernel";
import { buildLadder, resolveChosen } from "../../src/routing/engine/ladders";
import { ANTHROPIC_CAPABILITY_TABLE, CAPABILITY_SCORE_PER_RANK } from "../../src/router/cost-table";
import { resolveRouting, setConfigBuildHost } from "../../src/router/config";
import type { RouterConfig, TierConfig } from "../../src/router/config";
import type {
  Candidate,
  ChosenDispatch,
  DecisionInput,
  EngineStoreView,
  HostAgentInfo,
  KernelRouting,
  Ladder,
} from "../../src/routing/engine/types";
import type { Need, TaskFacts } from "../../src/routing/classify/types";
import { createOutcomeStore } from "../../src/routing/outcomes/store";
import { emptyCostStats } from "../../src/routing/outcomes/cost";
import { makeKey } from "../../src/routing/outcomes/types";
import type {
  BetaPrior,
  CostStats,
  ModelPricing,
  OutcomeKey,
  Posterior,
  TokenMeans,
} from "../../src/routing/outcomes/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ALL_NEEDS: readonly Need[] = ["shell", "web", "edit", "network", "external_dir"];
const READ_ONLY: readonly Need[] = ["web"];
const PRICED: ModelPricing = [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }];
const UNPRICED: ModelPricing = [];

function rung(
  id: string,
  model: string,
  variant: string | null,
  costRatio: number,
  rank: number,
  extra: Partial<Candidate> = {},
): Candidate {
  return {
    agent: { origin: "router", id },
    model,
    variant,
    costRatio,
    rank,
    tier: id,
    source: "tier",
    grants: ALL_NEEDS,
    ...extra,
  };
}

const FAST = rung("fast", "anthropic/claude-sonnet-5-5", "low", 1, 0);
const MEDIUM = rung("medium", "anthropic/claude-sonnet-5-5", "medium", 5, 1);
const HEAVY = rung("heavy", "anthropic/claude-opus-5-5", "xhigh", 20, 2);

/** fast → medium → heavy → give up (the shipped anthropic ladder). */
function routerLadder(cands: readonly Candidate[] = [FAST, MEDIUM, HEAVY], classRank: number | null = 1): Ladder {
  return {
    candidates: cands,
    next: cands.map((_, k) => (k + 1 < cands.length ? k + 1 : null)),
    classRank,
    excluded: [],
  };
}

function facts(over: Partial<TaskFacts> = {}): TaskFacts {
  return {
    class: "implement",
    risk: "high",
    scope: "single",
    needs: [],
    confidence: 0.9,
    source: "route-line",
    ...over,
  };
}

/** `safe` + `high` → U = 100; detection values chosen so d = 1 (deterministic) and d = 0.5 (grader). */
const ROUTING: KernelRouting = {
  profile: "safe",
  margin: 0.2,
  minClassConfidence: 0.7,
  detection: { deterministic: 1, grader: 0.5, none: 0.3 },
};

function chosenOf(c: Candidate): ChosenDispatch {
  return { agent: c.agent, model: c.model, variant: c.variant };
}

function keyOf(c: Candidate, cls = "implement"): OutcomeKey {
  return candidateKey(cls, c);
}

interface FakeStoreSpec {
  /** Posterior mean per key; absent → the prior's mean. */
  readonly p?: Readonly<Record<string, number>>;
  /** Effective evidence per key; absent → 0. */
  readonly n?: Readonly<Record<string, number>>;
  readonly cost?: Readonly<Record<string, CostStats>>;
  readonly profile?: TokenMeans | null;
}

interface FakeStore extends EngineStoreView {
  readonly calls: { posterior: number; cost: number; profile: number };
  readonly priors: Map<string, BetaPrior>;
}

function fakeStore(spec: FakeStoreSpec = {}): FakeStore {
  const calls = { posterior: 0, cost: 0, profile: 0 };
  const priors = new Map<string, BetaPrior>();
  return {
    calls,
    priors,
    posterior(key: OutcomeKey, prior?: BetaPrior): Posterior {
      calls.posterior += 1;
      const pr = prior ?? { alpha: 4, beta: 1 };
      priors.set(key, pr);
      const mean = spec.p?.[key] ?? pr.alpha / (pr.alpha + pr.beta);
      return { alpha: pr.alpha, beta: pr.beta, mean, n: spec.n?.[key] ?? 0, prior: pr };
    },
    cost(key: OutcomeKey): CostStats {
      calls.cost += 1;
      return spec.cost?.[key] ?? emptyCostStats();
    },
    classTokenProfile(): TokenMeans | null {
      calls.profile += 1;
      return spec.profile ?? null;
    },
  };
}

/** p = (0.6, 0.9, 0.95) for (fast, medium, heavy) — the worked example of the design discussion. */
function workedStore(): FakeStore {
  // 10 recorded outcomes per key: enough evidence for a down switch (A24).
  const n = { [keyOf(FAST)]: 10, [keyOf(MEDIUM)]: 10, [keyOf(HEAVY)]: 10 };
  return fakeStore({ p: { [keyOf(FAST)]: 0.6, [keyOf(MEDIUM)]: 0.9, [keyOf(HEAVY)]: 0.95 }, n });
}

function input(over: Partial<DecisionInput> = {}): DecisionInput {
  return {
    facts: facts(),
    chosen: chosenOf(HEAVY),
    ladder: routerLadder(),
    detection: "deterministic",
    pin: false,
    routing: ROUTING,
    store: workedStore(),
    ...over,
  };
}

function measured(meanUSD: number, extra: Partial<CostStats> = {}): CostStats {
  return { ...emptyCostStats(), measuredUSD: { mean: meanUSD, n: 3 }, ...extra };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

describe("kernel constants", () => {
  it("D8 give-up table per profile and risk", () => {
    expect(GIVE_UP_COST).toEqual({
      frugal: { low: 3, medium: 8, high: 20 },
      balanced: { low: 5, medium: 15, high: 40 },
      safe: { low: 10, medium: 30, high: 100 },
    });
    expect(giveUpCost("safe", "high")).toBe(100);
    expect(giveUpCost("balanced", "low")).toBe(5);
    expect(giveUpCost("nope" as never, "high")).toBe(40);
    expect(giveUpCost("frugal", "nope" as never)).toBe(8);
    expect(DEFAULT_REMAINING_TURNS).toBe(4);
  });

  it("candidate keys use the 1.3 outcome key format", () => {
    expect(keyOf(MEDIUM)).toBe(makeKey("implement", { origin: "router", id: "medium" }, "anthropic", "claude-sonnet-5-5", "medium"));
    const host: Candidate = rung("explore", "anthropic/claude-haiku-4-5", null, 1, 0, { agent: { origin: "host", id: "explore" } });
    expect(candidateKey("search", host)).toBe("search|host:explore|anthropic/claude-haiku-4-5#default");
    // A `#variant` in the model ref is split off when the variant field is empty.
    expect(candidateKey("search", { agent: host.agent, model: "anthropic/claude-haiku-4-5#high", variant: null })).toBe(
      "search|host:explore|anthropic/claude-haiku-4-5#high",
    );
    // A ref without a provider is stored under `unknown`, never thrown on.
    expect(candidateKey("search", { agent: host.agent, model: "bare", variant: null })).toBe("search|host:explore|unknown/bare#default");
  });

  it("A11 coverage: unknown permissions cover no need; no need is always covered", () => {
    expect(coversNeeds(null, [])).toBe(true);
    expect(coversNeeds(null, ["edit"])).toBe(false);
    expect(coversNeeds(READ_ONLY, ["web"])).toBe(true);
    expect(coversNeeds(READ_ONLY, ["web", "shell"])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// D8 worked examples
// ---------------------------------------------------------------------------

describe("D8 worked examples: p = (0.6, 0.9, 0.95), U = 100", () => {
  it("d = 1 → fast", () => {
    const d = decide(input({ detection: "deterministic" }));
    // C(heavy) = 20 + 0.05·100 = 25; C(medium) = 5 + 0.1·25 = 7.5; C(fast) = 1 + 0.4·7.5 = 4.
    expect(d.unit).toBe("ratio");
    expect(d.costs[keyOf(HEAVY)]).toBeCloseTo(25, 10);
    expect(d.costs[keyOf(MEDIUM)]).toBeCloseTo(7.5, 10);
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(4, 10);
    expect(d.best?.key).toBe(keyOf(FAST));
    expect(d.best).toEqual({
      key: keyOf(FAST),
      agent: "fast",
      origin: "router",
      model: "anthropic/claude-sonnet-5-5",
      variant: "low",
    });
    expect(d.target).toBe(FAST);
    expect(d.switched).toBe(true);
    expect(d.reasonCode).toBe("switched");
    expect(d.reason).toContain("C(best)=4");
  });

  it("d = 0.5 → medium", () => {
    const d = decide(input({ detection: "grader", chosen: chosenOf(FAST) }));
    // C(heavy) = 20 + 0.05·100 = 25
    // C(medium) = 5 + 0.1·(0.5·25 + 0.5·100) = 11.25
    // C(fast) = 1 + 0.4·(0.5·11.25 + 0.5·100) = 23.25
    expect(d.costs[keyOf(HEAVY)]).toBeCloseTo(25, 10);
    expect(d.costs[keyOf(MEDIUM)]).toBeCloseTo(11.25, 10);
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(23.25, 10);
    expect(d.best?.key).toBe(keyOf(MEDIUM));
    expect(d.switched).toBe(true); // 11.25 < 0.8 · 23.25
    expect(d.chosen.key).toBe(keyOf(FAST));
  });

  it("terminal give-up: a lone rung costs c + (1 − p)·U whatever d is", () => {
    const ladder = routerLadder([FAST]);
    for (const detection of ["deterministic", "grader", "none"] as const) {
      const d = decide(input({ ladder, chosen: chosenOf(FAST), detection }));
      expect(d.costs[keyOf(FAST)]).toBeCloseTo(1 + 0.4 * 100, 10);
    }
  });

  it("an out-of-range, self or cyclic successor is a give-up, never an infinite escalation", () => {
    const self: Ladder = { ...routerLadder([FAST]), next: [0] };
    expect(decide(input({ ladder: self, chosen: chosenOf(FAST) })).costs[keyOf(FAST)]).toBeCloseTo(41, 10);
    const outOfRange: Ladder = { ...routerLadder([FAST]), next: [7] };
    expect(decide(input({ ladder: outOfRange, chosen: chosenOf(FAST) })).costs[keyOf(FAST)]).toBeCloseTo(41, 10);
    const fractional: Ladder = { ...routerLadder([FAST, MEDIUM]), next: [0.5, null] };
    expect(decide(input({ ladder: fractional, chosen: chosenOf(FAST) })).costs[keyOf(FAST)]).toBeCloseTo(41, 10);
    const cycle: Ladder = { ...routerLadder([FAST, MEDIUM]), next: [1, 0] };
    const d = decide(input({ ladder: cycle, chosen: chosenOf(FAST) }));
    // fast → medium → (back edge = give up): C(medium) = 5 + 0.1·100 = 15; C(fast) = 1 + 0.4·15 = 7.
    expect(d.costs[keyOf(MEDIUM)]).toBeCloseTo(15, 10);
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(7, 10);
    const shortNext: Ladder = { ...routerLadder([FAST, MEDIUM]), next: [1] };
    expect(decide(input({ ladder: shortNext, chosen: chosenOf(FAST) })).costs[keyOf(MEDIUM)]).toBeCloseTo(15, 10);
  });

  it("D7 priors without a store: rank offsets against the class's static tier", () => {
    // implement → static medium (classRank 1): fast −1 → 0.55, medium 0 → 0.80, heavy +1 → 0.85.
    // balanced/medium U = 15, grader d = 0.7.
    const routing: KernelRouting = { ...ROUTING, profile: "balanced", detection: { deterministic: 0.95, grader: 0.7, none: 0.3 } };
    const d = decide(input({ store: null, routing, facts: facts({ risk: "medium" }), detection: "grader", chosen: chosenOf(MEDIUM) }));
    expect(d.costs[keyOf(HEAVY)]).toBeCloseTo(20 + 0.15 * 15, 10);
    expect(d.costs[keyOf(MEDIUM)]).toBeCloseTo(9.015, 10);
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(5.864725, 10);
    // A27: fast is a rank down with no recorded outcomes, so it is the argmin but cannot be `best`.
    expect(d.argmin?.key).toBe(keyOf(FAST));
    expect(d.best?.key).toBe(keyOf(MEDIUM));
    expect(d.unit).toBe("ratio");
    expect(d.confidence).toBe(0); // priors only
  });

  it("passes the D7 prior of each candidate's rank offset to the store", () => {
    const store = fakeStore();
    decide(input({ store }));
    expect(store.priors.get(keyOf(FAST))).toEqual({ alpha: 2.75, beta: 2.25 });
    expect(store.priors.get(keyOf(MEDIUM))).toEqual({ alpha: 4, beta: 1 });
    expect(store.priors.get(keyOf(HEAVY))).toEqual({ alpha: 4.25, beta: 0.75 });
    // Without a static tier the priors are centred on the chosen rung (heavy).
    const centred = fakeStore();
    decide(input({ store: centred, ladder: routerLadder(undefined, null) }));
    expect(centred.priors.get(keyOf(HEAVY))).toEqual({ alpha: 4, beta: 1 });
    expect(centred.priors.get(keyOf(FAST))).toEqual({ alpha: 1.5, beta: 3.5 });
  });

  it("reads real posteriors from the 1.3 store", () => {
    const store = createOutcomeStore({ now: () => 1_000 });
    const key = keyOf(FAST, "search");
    for (let i = 0; i < 10; i++) store.recordVerdict(key, "pass", { attemptID: `a${i}`, step: "dispatch" });
    const routing: KernelRouting = { ...ROUTING, profile: "balanced" };
    const d = decide(input({
      store,
      routing,
      facts: facts({ class: "search", risk: "low" }),
      ladder: routerLadder([FAST], 0),
      chosen: chosenOf(FAST),
    }));
    // Beta(4, 1) + 10 passes → mean 14/15; C = 1 + (1/15)·5.
    expect(d.costs[key]).toBeCloseTo(1 + 5 / 15, 10);
    expect(d.confidence).toBe(Math.round(0.9 * (10 / 15) * 100) / 100);
  });
});

// ---------------------------------------------------------------------------
// D9 margin rule (A16), pin, never-down, gates
// ---------------------------------------------------------------------------

/** Two independent single-rung chains with p = 1, so C(k) = c_k exactly. */
function pairLadder(cheap: number, dear: number): { ladder: Ladder; a: Candidate; b: Candidate; store: FakeStore } {
  const a = rung("fast", "openai/gpt-6-luna-fast", "medium", cheap, 1);
  const b = rung("medium", "anthropic/claude-sonnet-5-5", "xhigh", dear, 1);
  return {
    a,
    b,
    ladder: { candidates: [a, b], next: [null, null], classRank: 1, excluded: [] },
    store: fakeStore({ p: { [keyOf(a)]: 1, [keyOf(b)]: 1 }, n: { [keyOf(a)]: 10, [keyOf(b)]: 10 } }),
  };
}

describe("D9 margin rule (A16)", () => {
  it("exactly at the boundary the choice is kept (strict <)", () => {
    const { ladder, b, store } = pairLadder(4, 8);
    const d = decide(input({ ladder, store, chosen: chosenOf(b), routing: { ...ROUTING, margin: 0.5 } }));
    expect(d.costs).toEqual({ [keyOf(ladder.candidates[0]!)]: 4, [keyOf(b)]: 8 });
    expect(d.best?.key).toBe(keyOf(ladder.candidates[0]!));
    expect(d.switched).toBe(false);
    expect(d.reasonCode).toBe("kept:margin");
    expect(d.reason).toContain("is not <");
  });

  it("strictly inside the margin it switches", () => {
    const { ladder, b, store } = pairLadder(4, 8);
    const d = decide(input({ ladder, store, chosen: chosenOf(b), routing: { ...ROUTING, margin: 0.25 } }));
    expect(d.switched).toBe(true);
    expect(d.reasonCode).toBe("switched");
  });

  it("best == chosen is never a switch, even with margin 0", () => {
    const { ladder, a, store } = pairLadder(4, 8);
    const d = decide(input({ ladder, store, chosen: chosenOf(a), routing: { ...ROUTING, margin: 0 } }));
    expect(d.best?.key).toBe(keyOf(a));
    expect(d.switched).toBe(false);
    expect(d.reasonCode).toBe("kept:best-is-chosen");
  });

  it("a tie keeps the chosen dispatch as best", () => {
    const { ladder, b, store } = pairLadder(8, 8);
    const d = decide(input({ ladder, store, chosen: chosenOf(b), routing: { ...ROUTING, margin: 0 } }));
    expect(d.best?.key).toBe(keyOf(b));
    expect(d.reasonCode).toBe("kept:best-is-chosen");
  });

  it("an unusable margin or minClassConfidence never switches", () => {
    const { ladder, b, store } = pairLadder(1, 8);
    for (const routing of [
      { ...ROUTING, margin: Number.NaN },
      { ...ROUTING, margin: 1 },
      { ...ROUTING, margin: -0.1 },
    ]) {
      const d = decide(input({ ladder, store, chosen: chosenOf(b), routing }));
      expect(d.switched).toBe(false);
      expect(d.reasonCode).toBe("kept:invalid-config");
    }
    const noMin = decide(input({ ladder, store, chosen: chosenOf(b), routing: { ...ROUTING, minClassConfidence: Number.NaN } }));
    expect(noMin.switched).toBe(false);
    expect(noMin.reasonCode).toBe("kept:invalid-config");
  });
});

describe("A24 evidence gate: a down switch needs ≥ 5 recorded outcomes on best's key (QA-1.4-6)", () => {
  const BALANCED: KernelRouting = { profile: "balanced", margin: 0.2, minClassConfidence: 0.7, detection: { deterministic: 0.95, grader: 0.7, none: 0.3 } };
  const mediumFacts = (): TaskFacts => facts({ risk: "medium" });

  function priorsOnly(store: DecisionInput["store"]) {
    return decide(input({ store, routing: BALANCED, facts: mediumFacts(), detection: "deterministic", chosen: chosenOf(MEDIUM) }));
  }

  it("implement + deterministic with an empty store: the priors would switch, the gate keeps (kept:evidence)", () => {
    const d = priorsOnly(createOutcomeStore({ now: () => 1_000 }));
    // C(fast) ≈ 5.35 < 0.8 · C(medium) ≈ 7.5, fast is a rank down with no data.
    expect(d.argmin?.key).toBe(keyOf(FAST)); // the unfiltered argmin (A27)
    expect(d.best?.key).toBe(keyOf(MEDIUM)); // `best` is drawn after the evidence filter
    expect(d.ineligible[keyOf(FAST)]).toBe("evidence");
    expect(d.costs[keyOf(FAST)]).toBeLessThan(0.8 * d.costs[keyOf(MEDIUM)]!);
    expect(d.switched).toBe(false);
    expect(d.reasonCode).toBe("kept:evidence");
    expect(d.reason).toContain("5 recorded outcomes");
    expect(d.target).toBe(MEDIUM); // best is still computed
    // The same without a store at all: priors alone never move a dispatch down.
    expect(priorsOnly(null).reasonCode).toBe("kept:evidence");
  });

  it("with 5 recorded outcomes on best's key the same decision switches; with 4 it is kept", () => {
    const record = (count: number) => {
      const store = createOutcomeStore({ now: () => 1_000 });
      for (let i = 0; i < count; i++) store.recordVerdict(keyOf(FAST), "pass", { attemptID: `p${i}`, step: "dispatch" });
      return store;
    };
    const five = priorsOnly(record(5));
    expect(five.reasonCode).toBe("switched");
    expect(five.switched).toBe(true);
    const four = priorsOnly(record(4));
    expect(four.reasonCode).toBe("kept:evidence");
    expect(four.argmin?.key).toBe(keyOf(FAST));
    expect(four.best?.key).toBe(keyOf(MEDIUM));
  });

  it("outcomes on OTHER keys do not count: the evidence must be on best's own key", () => {
    const store = createOutcomeStore({ now: () => 1_000 });
    for (let i = 0; i < 20; i++) store.recordVerdict(keyOf(MEDIUM), "fail", { attemptID: `m${i}`, step: "dispatch" });
    const d = priorsOnly(store);
    // fast is the argmin, but it has no outcomes of its own; heavy (ranked above) is eligible yet does not clear the margin.
    expect(d.argmin?.key).toBe(keyOf(FAST));
    expect(d.ineligible[keyOf(FAST)]).toBe("evidence");
    expect(d.switched).toBe(false);
    expect(d.reasonCode).toBe("kept:margin");
  });

  it("a switch up is not gated, with or without data", () => {
    const store = fakeStore({ p: { [keyOf(FAST)]: 0.6, [keyOf(MEDIUM)]: 0.9, [keyOf(HEAVY)]: 0.95 } }); // n = 0 everywhere
    const d = decide(input({ detection: "grader", chosen: chosenOf(FAST), store }));
    expect(d.best?.key).toBe(keyOf(MEDIUM));
    expect(d.switched).toBe(true);
    expect(d.reasonCode).toBe("switched");
  });

  it("a lower rank counts as down even when the attempt is dearer", () => {
    const low = rung("fast", "openai/gpt-6-luna-fast", "medium", 9, 0);
    const high = rung("medium", "anthropic/claude-sonnet-5-5", "xhigh", 8, 1);
    const ladder: Ladder = { candidates: [low, high], next: [null, null], classRank: 1, excluded: [] };
    const store = (n: number) => fakeStore({ p: { [keyOf(low)]: 1, [keyOf(high)]: 0.2 }, n: { [keyOf(low)]: n, [keyOf(high)]: 10 } });
    const gated = decide(input({ ladder, store: store(0), chosen: chosenOf(high), facts: mediumFacts() }));
    expect(gated.argmin?.key).toBe(keyOf(low));
    expect(gated.best?.key).toBe(keyOf(high));
    expect(gated.reasonCode).toBe("kept:evidence");
    expect(decide(input({ ladder, store: store(6), chosen: chosenOf(high), facts: mediumFacts() })).reasonCode).toBe("switched");
  });

  it("QA-1.4-15: a sideways switch at an equal rank is gated exactly like a down switch", () => {
    // a and b share rank 1 AND the same price: only the posterior differs. Equal rank is not a strictly higher rank.
    const { ladder, a, b } = pairLadder(8, 8);
    const store = (n: number) => fakeStore({ p: { [keyOf(a)]: 0.99, [keyOf(b)]: 0.5 }, n: { [keyOf(a)]: n, [keyOf(b)]: 10 } });
    const gated = decide(input({ ladder, store: store(0), chosen: chosenOf(b) }));
    expect(gated.argmin?.key).toBe(keyOf(a));
    expect(gated.best?.key).toBe(keyOf(b));
    expect(gated.reasonCode).toBe("kept:evidence");
    expect(gated.switched).toBe(false);
    expect(decide(input({ ladder, store: store(4), chosen: chosenOf(b) })).reasonCode).toBe("kept:evidence");
    expect(decide(input({ ladder, store: store(5), chosen: chosenOf(b) })).reasonCode).toBe("switched");
  });

  it("QA-1.4-15: only a strictly higher rank is ungated, however the prices compare", () => {
    // The pick is the rank-0 rung; the winner is dearer to attempt but ranked above it: ungated.
    const low = rung("fast", "openai/gpt-6-luna-fast", "medium", 1, 0);
    const high = rung("medium", "anthropic/claude-sonnet-5-5", "xhigh", 3, 1);
    const ladder: Ladder = { candidates: [low, high], next: [null, null], classRank: 1, excluded: [] };
    const store = fakeStore({ p: { [keyOf(low)]: 0.1, [keyOf(high)]: 1 } }); // no recorded outcomes anywhere
    const up = decide(input({ ladder, store, chosen: chosenOf(low), facts: mediumFacts() }));
    expect(up.best?.key).toBe(keyOf(high));
    expect(up.reasonCode).toBe("switched");
    // The same pair the other way round is a switch down: gated.
    const down = decide(input({ ladder, store: fakeStore({ p: { [keyOf(low)]: 1, [keyOf(high)]: 0.1 } }), chosen: chosenOf(high), facts: mediumFacts() }));
    expect(down.argmin?.key).toBe(keyOf(low));
    expect(down.best?.key).toBe(keyOf(high));
    expect(down.reasonCode).toBe("kept:evidence");
  });
  it("margin is checked first: a best that does not clear the margin reports kept:margin, not kept:evidence", () => {
    const { ladder, b } = pairLadder(7, 8);
    const store = fakeStore({ p: { [keyOf(ladder.candidates[0]!)]: 1, [keyOf(b)]: 1 } });
    expect(decide(input({ ladder, store, chosen: chosenOf(b) })).reasonCode).toBe("kept:margin");
  });

  describe("A27 (QA-2.2-4): the evidence filter applies BEFORE the argmin", () => {
    // implement/high, no detection, balanced-like numbers of the shipped ROUTING (safe, U = 100).
    const GENERAL = rung("general", "anthropic/claude-sonnet-5-5", "medium", 5, 1, {
      agent: { origin: "host", id: "general" },
      source: "role-tier-rung",
      tier: "medium",
    });
    const ladder = routerLadder([GENERAL, MEDIUM, HEAVY]);
    const run = (spec: FakeStoreSpec, over: Partial<DecisionInput> = {}) =>
      decide(input({ ladder, chosen: chosenOf(MEDIUM), detection: "none", store: fakeStore(spec), ...over }));
    const mediumFailing = { [keyOf(MEDIUM)]: 0.2 };

    it("an unevidenced sideways argmin no longer blocks an ungated upward switch: heavy wins", () => {
      const d = run({ p: { ...mediumFailing, [keyOf(GENERAL)]: 0.99, [keyOf(HEAVY)]: 0.95 }, n: { [keyOf(MEDIUM)]: 20 } });
      expect(d.argmin?.key).toBe(keyOf(GENERAL)); // the cheapest option ...
      expect(d.ineligible[keyOf(GENERAL)]).toBe("evidence"); // ... has no outcomes and is not ranked above the pick
      expect(d.best?.key).toBe(keyOf(HEAVY));
      expect(d.switched).toBe(true);
      expect(d.reasonCode).toBe("switched");
      expect(d.target).toBe(HEAVY);
    });

    it("when no eligible candidate is cheaper the pick is kept, and the reason names the gated argmin", () => {
      const d = run({ p: { [keyOf(MEDIUM)]: 0.9, [keyOf(GENERAL)]: 0.99, [keyOf(HEAVY)]: 0.95 }, n: { [keyOf(MEDIUM)]: 20 } });
      expect(d.argmin?.key).toBe(keyOf(GENERAL));
      expect(d.best?.key).toBe(keyOf(MEDIUM));
      expect(d.switched).toBe(false);
      expect(d.reasonCode).toBe("kept:evidence");
      expect(d.reason).toContain(keyOf(GENERAL));
    });

    it("with evidence on it, the cheapest eligible candidate wins", () => {
      const d = run({
        p: { ...mediumFailing, [keyOf(GENERAL)]: 0.99, [keyOf(HEAVY)]: 0.95 },
        n: { [keyOf(MEDIUM)]: 20, [keyOf(GENERAL)]: 5 },
      });
      expect(d.argmin?.key).toBe(keyOf(GENERAL));
      expect(d.best?.key).toBe(keyOf(GENERAL));
      expect(d.ineligible[keyOf(GENERAL)]).toBeUndefined();
      expect(d.reasonCode).toBe("switched");
      // 4 outcomes are not enough
      const four = run({ p: { ...mediumFailing, [keyOf(GENERAL)]: 0.99, [keyOf(HEAVY)]: 0.95 }, n: { [keyOf(MEDIUM)]: 20, [keyOf(GENERAL)]: 4 } });
      expect(four.best?.key).toBe(keyOf(HEAVY));
    });

    it("a higher rank is ungated but still has to be cheaper: among the eligible the cheapest wins", () => {
      const d = run({ p: { [keyOf(MEDIUM)]: 0.97, [keyOf(HEAVY)]: 0.99, [keyOf(GENERAL)]: 0.5 }, n: { [keyOf(MEDIUM)]: 20 } });
      expect(d.best?.key).toBe(keyOf(MEDIUM)); // heavy costs more than the healthy pick
      expect(d.reasonCode).not.toBe("switched");
    });

    it("argmin equals best when nothing was filtered, and the row can always log it", () => {
      const d = run({ p: { ...mediumFailing, [keyOf(HEAVY)]: 0.95 }, n: { [keyOf(MEDIUM)]: 20, [keyOf(GENERAL)]: 10 } }, {});
      expect(d.argmin?.key).toBe(d.best?.key);
      expect(decide(input({ ladder: { candidates: [], next: [], classRank: 1, excluded: [] } })).argmin).toBeNull();
    });

    it("the filters keep their reasons: needs, floor and never-down still win over evidence", () => {
      const noShell = rung("general", "anthropic/claude-sonnet-5-5", "medium", 5, 1, { agent: { origin: "host", id: "general" }, source: "role-tier-rung", tier: "medium", grants: READ_ONLY });
      const d = decide(input({
        ladder: routerLadder([noShell, MEDIUM, HEAVY]), chosen: chosenOf(MEDIUM), detection: "none", facts: facts({ needs: ["shell"] }),
        store: fakeStore({ p: { [keyOf(noShell)]: 0.99, ...mediumFailing } }),
      }));
      expect(d.ineligible[keyOf(noShell)]).toBe("needs");
      // QA-2.2-R2-5: floor and never-down also keep their own reasons for a candidate that has no evidence either
      const lower = rung("general", "anthropic/claude-sonnet-5-5", "low", 1, 0, { agent: { origin: "host", id: "general" }, source: "role-tier-rung", tier: "fast" });
      const lowerLadder = routerLadder([lower, MEDIUM, HEAVY]);
      const cheap = fakeStore({ p: { [keyOf(lower)]: 0.99, ...mediumFailing } });
      const floor = decide(input({ ladder: lowerLadder, chosen: chosenOf(MEDIUM), detection: "deterministic", facts: facts({ risk: "medium" }), store: cheap, floorRank: 1 }));
      expect(floor.ineligible[keyOf(lower)]).toBe("floor");
      const neverDown = decide(input({ ladder: lowerLadder, chosen: chosenOf(MEDIUM), detection: "none", facts: facts({ risk: "high" }), store: cheap }));
      expect(neverDown.ineligible[keyOf(lower)]).toBe("never-down");
      // without either filter the same candidate is only held back by the missing evidence
      const plain = decide(input({ ladder: lowerLadder, chosen: chosenOf(MEDIUM), detection: "deterministic", facts: facts({ risk: "medium" }), store: cheap }));
      expect(plain.ineligible[keyOf(lower)]).toBe("evidence");
    });

    it("QA-2.2-R2-4: a gated cheapest option that does not clear the margin is named in the kept:margin reason as C(cheapest)", () => {
      const d = run({ p: { [keyOf(MEDIUM)]: 0.9, [keyOf(GENERAL)]: 0.92, [keyOf(HEAVY)]: 0.95 }, n: { [keyOf(MEDIUM)]: 20 } });
      expect(d.argmin?.key).toBe(keyOf(GENERAL));
      expect(d.best?.key).toBe(keyOf(MEDIUM));
      expect(d.reasonCode).toBe("kept:margin");
      expect(d.reason).toContain("C(cheapest)=");
      expect(d.reason).toContain(keyOf(GENERAL));
      expect(d.reason).toContain("gated by evidence");
      expect(d.reason).not.toContain("C(best)=");
      // the ordinary margin reason keeps C(best)
      const { ladder: pair, a, b } = pairLadder(7, 8);
      const plain = decide(input({ ladder: pair, store: fakeStore({ p: { [keyOf(a)]: 1, [keyOf(b)]: 1 }, n: { [keyOf(a)]: 10, [keyOf(b)]: 10 } }), chosen: chosenOf(b) }));
      expect(plain.best?.key).toBe(keyOf(a)); // evidence on both: nothing was gated
      expect(plain.reasonCode).toBe("kept:margin");
      expect(plain.reason).toContain("C(best)=");
    });
  });
  it("hasMinEvidence: the strength of a prior, with only float jitter forgiven", () => {
    expect(MIN_EVIDENCE_TO_SWITCH_DOWN).toBe(5);
    expect(hasMinEvidence(5)).toBe(true);
    expect(hasMinEvidence(4.9999999)).toBe(true);
    expect(hasMinEvidence(4.99)).toBe(false);
    expect(hasMinEvidence(0)).toBe(false);
    expect(hasMinEvidence(Number.NaN)).toBe(false);
  });
});
describe("D9 / D13 pin", () => {
  it("pin → kept, pinned: true, best still computed", () => {
    const d = decide(input({ pin: true }));
    expect(d.pinned).toBe(true);
    expect(d.switched).toBe(false);
    expect(d.reasonCode).toBe("kept:pinned");
    expect(d.best?.key).toBe(keyOf(FAST));
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(4, 10);
    expect(d.chosen.key).toBe(keyOf(HEAVY));
  });

  it("an unpinned dispatch reports pinned: false", () => {
    expect(decide(input()).pinned).toBe(false);
  });
});

describe("D9 never down a rank when risk == high and d == none", () => {
  const store = (): FakeStore =>
    fakeStore({
      p: { [keyOf(FAST)]: 0.99, [keyOf(MEDIUM)]: 0.9, [keyOf(HEAVY)]: 0.95 },
      n: { [keyOf(FAST)]: 10, [keyOf(MEDIUM)]: 10, [keyOf(HEAVY)]: 10 },
    });

  it("keeps the chosen rank; lower ranks are ineligible", () => {
    const d = decide(input({ store: store(), detection: "none", chosen: chosenOf(MEDIUM) }));
    // C(fast) = 1 + 0.01·(0.3·12.75 + 0.7·100) ≈ 1.74 < C(medium) = 12.75, but fast is a rank down.
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(1 + 0.01 * (0.3 * 12.75 + 70), 10);
    expect(d.costs[keyOf(MEDIUM)]).toBeCloseTo(12.75, 10);
    expect(d.ineligible[keyOf(FAST)]).toBe("never-down");
    expect(d.best?.key).toBe(keyOf(MEDIUM));
    expect(d.switched).toBe(false);
  });

  it("moving up stays allowed, and detection lifts the rule", () => {
    const up = decide(input({ store: store(), detection: "none", chosen: chosenOf(FAST), ladder: routerLadder([FAST, MEDIUM, HEAVY]) }));
    expect(up.ineligible).toEqual({});
    const graded = decide(input({ store: store(), detection: "grader", chosen: chosenOf(MEDIUM) }));
    expect(graded.best?.key).toBe(keyOf(FAST));
    expect(graded.switched).toBe(true);
    const lowRisk = decide(input({ store: store(), detection: "none", chosen: chosenOf(MEDIUM), facts: facts({ risk: "medium" }) }));
    expect(lowRisk.ineligible[keyOf(FAST)]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// A34 (QA-G-B1/B6): never-down compares against the pick's CAPABILITY rank, and a lower variant of its model is down too
// ---------------------------------------------------------------------------

describe("A34: never-down uses the pick's capability rank (QA-G-B1) and excludes a lower variant of its model (QA-G-B6)", () => {
  const SONNET = "anthropic/claude-sonnet-5-5";
  const OPUS = "anthropic/claude-opus-5-5";
  const tierOf = (model: string, variant: string, costRatio: number, extra: Partial<TierConfig> = {}): TierConfig => ({ model, variant, costRatio, ...extra });
  const cfgOf = (tiers: Record<string, TierConfig>): RouterConfig => ({ activePreset: "p", presets: { p: tiers }, rules: [], defaultTier: "medium" });
  const plain = cfgOf({ fast: tierOf(SONNET, "low", 1), medium: tierOf(SONNET, "medium", 5), heavy: tierOf(OPUS, "xhigh", 20) });
  const routerAgents: HostAgentInfo[] = ["fast", "medium", "heavy"].map((id) => ({ id, mode: "subagent", hidden: false, permitted: true, grants: ALL_NEEDS }));
  const general: HostAgentInfo = { id: "general", mode: "subagent", hidden: false, permitted: true, grants: ["shell", "web", "edit", "network"] };
  const routing: KernelRouting = { profile: "balanced", margin: 0.2, minClassConfidence: 0.7, detection: { deterministic: 0.95, grader: 0.7, none: 0.3 } };
  const key = (agent: string, origin: "router" | "host", model: string, variant: string, cls = "implement"): OutcomeKey =>
    candidateKey(cls, { agent: { origin, id: agent }, model, variant });
  /** `[pass, fail]` per key, recorded in a real store. */
  const seeded = (evidence: Record<string, readonly [number, number]>) => {
    const store = createOutcomeStore({ now: () => 1_000 });
    for (const [k, [pass, fail]] of Object.entries(evidence)) {
      for (let i = 0; i < pass; i++) store.recordVerdict(k as OutcomeKey, "pass", { attemptID: `${k}:p${i}`, step: "dispatch" });
      for (let i = 0; i < fail; i++) store.recordVerdict(k as OutcomeKey, "fail", { attemptID: `${k}:f${i}`, step: "dispatch" });
    }
    return store;
  };
  /** The probe P1 composition: the real ladder, the real pick resolution, the real kernel. */
  const run = (cfg: RouterConfig, agents: readonly HostAgentInfo[], pick: string, f: TaskFacts, store: EngineStoreView, parentModel: string, detection: DecisionInput["detection"] = "none") => {
    const r = resolveRouting({ ...cfg, routing: { engine: "enforce" } }, "v2");
    const ladder = buildLadder({ cfg, routing: r, facts: f, agents, parentModel });
    const chosen = resolveChosen({ cfg, agents, agent: pick, parentModel })!;
    return decide({ facts: f, chosen, ladder, detection, pin: false, routing, store, floorRank: null });
  };
  const highImplement = facts({ class: "implement", risk: "high" });

  it("R2-5: off-preset general@haiku needs evidence even above the fast candidate rank", () => {
    const haiku = "anthropic/claude-haiku-4-5";
    const agents = [...routerAgents, { ...general, model: haiku }];
    const target = key("general", "host", haiku, "default");
    const cold = run(plain, agents, "fast", highImplement, seeded({}), haiku);
    expect(cold.ineligible[target]).toBe("evidence");
    const warm = run(plain, agents, "fast", highImplement, seeded({ [target]: [20, 0] }), haiku);
    expect(warm.ineligible[target]).toBeUndefined();
  });

  it("R2-9: capability and same-model effort comparisons ignore provider/model case", () => {
    expect(capabilityRank(routerLadder(), { model: OPUS.toUpperCase(), variant: "xhigh" }, null)).toBe(2);
    expect(lowerEffortOnSameModel({ model: OPUS.toUpperCase(), variant: "high" }, { model: OPUS, variant: "xhigh" })).toBe(true);
  });

  it("P1 A1: @general on the parent's opus#xhigh (candidate rank capped at medium) is heavy-capable: medium is never-down → kept", () => {
    const store = seeded({
      [key("medium", "router", SONNET, "medium")]: [20, 0],
      [key("general", "host", SONNET, "medium")]: [20, 0],
      [key("general", "host", OPUS, "xhigh")]: [2, 3],
    });
    const d = run(plain, [...routerAgents, general], "general", highImplement, store, `${OPUS}#xhigh`);
    expect(d.chosen.key).toBe(key("general", "host", OPUS, "xhigh"));
    expect(d.pickRank).toBe(2); // the heavy rung of its model, not the capped candidate rank 1
    expect(d.ineligible[key("medium", "router", SONNET, "medium")]).toBe("never-down");
    expect(d.ineligible[key("general", "host", SONNET, "medium")]).toBe("never-down");
    expect(d.switched).toBe(false);
    expect(d.reasonCode.startsWith("kept:")).toBe(true);
    // Control: with detection the same evidence does move it (never-down is what holds it, nothing else).
    const detected = run(plain, [...routerAgents, general], "general", highImplement, store, `${OPUS}#xhigh`, "deterministic");
    expect(detected.switched).toBe(true);
  });

  it("P1 A2: @general on the parent's opus without a variant takes the model-only capability (heavy) → kept", () => {
    const store = seeded({
      [key("medium", "router", SONNET, "medium")]: [20, 0],
      [key("general", "host", SONNET, "medium")]: [20, 0],
      [key("general", "host", OPUS, "default")]: [2, 3],
    });
    const d = run(plain, [...routerAgents, general], "general", highImplement, store, OPUS);
    expect(d.chosen.key).toBe(key("general", "host", OPUS, "default"));
    expect(d.pickRank).toBe(2);
    expect(d.ineligible[key("medium", "router", SONNET, "medium")]).toBe("never-down");
    expect(d.switched).toBe(false);
    expect(d.reasonCode.startsWith("kept:")).toBe(true);
  });

  it("P1 B: @heavy on opus#xhigh, the heavy tier's opus#high rung with evidence is a lower variant at the same rank → never-down, kept", () => {
    const cfg = cfgOf({
      fast: tierOf(SONNET, "low", 1),
      medium: tierOf(SONNET, "medium", 5),
      heavy: tierOf(OPUS, "xhigh", 20, { candidates: [{ variant: "high", costRatio: 12 }, { variant: "xhigh", costRatio: 20 }] }),
    });
    const lower = key("heavy", "router", OPUS, "high", "design");
    const d = run(cfg, routerAgents, "heavy", facts({ class: "design", risk: "high" }), seeded({ [lower]: [20, 0] }), `${OPUS}#xhigh`);
    expect(d.ineligible[lower]).toBe("never-down");
    expect(d.switched).toBe(false);
    expect(d.best?.variant).toBe("xhigh");
    // Without never-down (detection), the evidence-backed lower variant still wins: the exclusion is B6, not the margin.
    const detected = run(cfg, routerAgents, "heavy", facts({ class: "design", risk: "high" }), seeded({ [lower]: [20, 0] }), `${OPUS}#xhigh`, "deterministic");
    expect(detected.best?.key).toBe(lower);
  });

  it("A24/A27: a heavy rung is not 'strictly higher' than a heavy-capable pick, so it needs evidence to be best", () => {
    const d = run(plain, [...routerAgents, general], "general", facts({ class: "implement", risk: "medium" }), seeded({}), `${OPUS}#xhigh`, "deterministic");
    expect(d.pickRank).toBe(2);
    expect(d.ineligible[key("heavy", "router", OPUS, "xhigh")]).toBe("evidence");
  });

  it("capabilityRank: exact model#variant first, else the model's highest rung, never below the candidate rank, null when unknown", () => {
    const ladder = buildLadder({ cfg: plain, routing: { roles: {} }, facts: { class: "implement", needs: [] }, agents: routerAgents });
    expect(capabilityRank(ladder, { model: SONNET, variant: "low" }, null)).toBe(0); // exact: fast, not medium's rank
    expect(capabilityRank(ladder, { model: SONNET, variant: "medium" }, null)).toBe(1);
    expect(capabilityRank(ladder, { model: SONNET, variant: "high" }, null)).toBe(1); // no exact rung: the model's highest
    expect(capabilityRank(ladder, { model: `${OPUS}#xhigh`, variant: null }, null)).toBe(2); // a #variant suffix is split off
    expect(capabilityRank(ladder, { model: OPUS, variant: null }, 1)).toBe(2);
    expect(capabilityRank(ladder, { model: SONNET, variant: "low" }, 1)).toBe(1); // never below the candidate rank
    expect(capabilityRank(ladder, { model: "anthropic/claude-haiku-4-5", variant: null }, null)).toBeNull();
    expect(capabilityRank(ladder, { model: "anthropic/claude-haiku-4-5", variant: null }, 1)).toBe(1);
    // A hand-built ladder without `presetRungs`: its router rungs stand in.
    expect(capabilityRank(routerLadder(), { model: OPUS, variant: null }, null)).toBe(2);
  });

  it("lowerEffortOnSameModel: lower on the effort scale, same model only; an unplaceable variant counts as lower", () => {
    expect(lowerEffortOnSameModel({ model: OPUS, variant: "high" }, { model: OPUS, variant: "xhigh" })).toBe(true);
    expect(lowerEffortOnSameModel({ model: OPUS, variant: "xhigh" }, { model: OPUS, variant: "high" })).toBe(false);
    expect(lowerEffortOnSameModel({ model: OPUS, variant: null }, { model: OPUS, variant: "high" })).toBe(true); // default sits below high
    expect(lowerEffortOnSameModel({ model: OPUS, variant: "high" }, { model: OPUS, variant: null })).toBe(false);
    expect(lowerEffortOnSameModel({ model: OPUS, variant: "xhigh" }, { model: OPUS, variant: "xhigh" })).toBe(false);
    expect(lowerEffortOnSameModel({ model: SONNET, variant: "low" }, { model: OPUS, variant: "xhigh" })).toBe(false); // another model: rank decides
    expect(lowerEffortOnSameModel({ model: OPUS, variant: "turbo" }, { model: OPUS, variant: "high" })).toBe(true);
  });
});

describe("D9 gates: class confidence, needs, floor, chosen outside the ladder", () => {
  it("class confidence below minClassConfidence: kept, and the store is never read", () => {
    const store = workedStore();
    const d = decide(input({ store, facts: facts({ confidence: 0.5 }) }));
    expect(d.switched).toBe(false);
    expect(d.reasonCode).toBe("kept:class-confidence");
    expect(store.calls).toEqual({ posterior: 0, cost: 0, profile: 0 });
    expect(d.unit).toBe("ratio");
    expect(d.best).not.toBeNull();
    expect(d.confidence).toBe(0);
  });

  it("A11: a candidate whose evaluated permissions miss a need is never best", () => {
    const explore = rung("explore", "anthropic/claude-haiku-4-5", null, 1, 0, {
      agent: { origin: "host", id: "explore" },
      source: "role-own-model",
      tier: "fast",
      grants: READ_ONLY,
    });
    const ladder = routerLadder([explore, MEDIUM]);
    const store = fakeStore({ p: { [keyOf(explore)]: 0.99 }, n: { [keyOf(explore)]: 10 } });
    const d = decide(input({ ladder, store, chosen: chosenOf(MEDIUM), detection: "deterministic", facts: facts({ needs: ["shell"] }) }));
    expect(d.ineligible[keyOf(explore)]).toBe("needs");
    expect(d.best?.key).toBe(keyOf(MEDIUM));
    const noNeeds = decide(input({ ladder, store, chosen: chosenOf(MEDIUM), detection: "deterministic" }));
    expect(noNeeds.best?.key).toBe(keyOf(explore));
    expect(noNeeds.target?.agent).toEqual({ origin: "host", id: "explore" });
    const unknownPerms = routerLadder([{ ...explore, grants: null }, MEDIUM]);
    const d2 = decide(input({ ladder: unknownPerms, store, chosen: chosenOf(MEDIUM), facts: facts({ needs: ["edit"] }) }));
    expect(d2.ineligible[keyOf(explore)]).toBe("needs");
  });

  it("floorTier: candidates below the floor rank are never best", () => {
    const d = decide(input({ floorRank: 1 }));
    expect(d.ineligible[keyOf(FAST)]).toBe("floor");
    expect(d.best?.key).toBe(keyOf(MEDIUM));
    expect(d.switched).toBe(true);
  });

  it("a chosen dispatch outside the ladder is kept, best still computed", () => {
    const d = decide(input({ chosen: { agent: { origin: "host", id: "general" }, model: "anthropic/claude-sonnet-5-5", variant: null } }));
    expect(d.reasonCode).toBe("kept:chosen-not-candidate");
    expect(d.switched).toBe(false);
    expect(d.chosen).toEqual({
      key: "implement|host:general|anthropic/claude-sonnet-5-5#default",
      agent: "general",
      origin: "host",
      model: "anthropic/claude-sonnet-5-5",
      variant: "default",
    });
    expect(d.best?.key).toBe(keyOf(FAST));
  });

  it("an empty ladder is kept with a reason", () => {
    const d = decide(input({ ladder: { candidates: [], next: [], classRank: null, excluded: [] } }));
    expect(d).toMatchObject({ best: null, switched: false, reasonCode: "kept:no-candidates", unit: "ratio", costs: {}, target: null });
  });

  it("a candidate with an unusable costRatio is ineligible and a give-up as a successor", () => {
    const broken = { ...MEDIUM, costRatio: Number.NaN };
    const d = decide(input({ ladder: routerLadder([FAST, broken, HEAVY]), chosen: chosenOf(FAST) }));
    expect(d.costs[keyOf(MEDIUM)]).toBeUndefined();
    expect(d.ineligible[keyOf(MEDIUM)]).toBe("invalid-cost");
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(1 + 0.4 * 100, 10);
    const onlyBroken = decide(input({ ladder: routerLadder([broken]), chosen: chosenOf(MEDIUM) }));
    expect(onlyBroken.best).toBeNull();
    expect(onlyBroken.reasonCode).toBe("kept:no-candidates");
  });

  it("duplicate keys are priced once (first rung wins)", () => {
    const d = decide(input({ ladder: { ...routerLadder([FAST, FAST, HEAVY]), next: [2, 2, null] }, chosen: chosenOf(HEAVY) }));
    expect(Object.keys(d.costs)).toEqual([keyOf(FAST), keyOf(HEAVY)]);
  });
});

// ---------------------------------------------------------------------------
// D5 unit rule, tax, confidence
// ---------------------------------------------------------------------------

describe("D5 unit rule and the tax term", () => {
  const priced = (c: Candidate): Candidate => ({ ...c, pricing: PRICED });
  const F = priced(FAST);
  const M = priced(MEDIUM);
  const H = priced(HEAVY);
  const p = { [keyOf(F)]: 0.6, [keyOf(M)]: 0.9, [keyOf(H)]: 0.95 };

  it("compares in USD when every candidate is USD-comparable; U is scaled by USD per ratio unit", () => {
    const store = fakeStore({ p, cost: { [keyOf(F)]: measured(0.01), [keyOf(M)]: measured(0.05), [keyOf(H)]: measured(0.2) } });
    const d = decide(input({ ladder: routerLadder([F, M, H]), store }));
    // USD per ratio unit = 0.01 / 1 → U = 1. Same shape as the ratio example, divided by 100.
    expect(d.unit).toBe("usd");
    expect(d.costs[keyOf(H)]).toBeCloseTo(0.25, 12);
    expect(d.costs[keyOf(M)]).toBeCloseTo(0.075, 12);
    expect(d.costs[keyOf(F)]).toBeCloseTo(0.04, 12);
  });

  it("switches to ratio units for every candidate when one is unpriced and unmeasured (never mixed)", () => {
    const unpricedHeavy = { ...HEAVY, pricing: UNPRICED };
    const store = fakeStore({ p, cost: { [keyOf(F)]: measured(0.01), [keyOf(M)]: measured(0.05) } });
    const d = decide(input({ ladder: routerLadder([F, M, unpricedHeavy]), store }));
    expect(d.unit).toBe("ratio");
    expect(d.costs[keyOf(H)]).toBeCloseTo(25, 10);
    expect(d.costs[keyOf(M)]).toBeCloseTo(7.5, 10);
    expect(d.costs[keyOf(F)]).toBeCloseTo(4, 10);
  });

  it("A1: candidates without catalog pricing compare in ratio units", () => {
    const d = decide(input());
    expect(d.unit).toBe("ratio");
  });

  it("falls back to ratio when the USD scale cannot be derived", () => {
    const store = fakeStore({ p, cost: { [keyOf(F)]: measured(0), [keyOf(M)]: measured(0.05), [keyOf(H)]: measured(0.2) } });
    expect(decide(input({ ladder: routerLadder([F, M, H]), store })).unit).toBe("ratio");
    const invalidRatios = routerLadder([{ ...F, costRatio: 0 }, { ...M, costRatio: Number.NaN }]);
    const store2 = fakeStore({ p, cost: { [keyOf(F)]: measured(0.01), [keyOf(M)]: measured(0.05) } });
    expect(decide(input({ ladder: invalidRatios, store: store2, chosen: chosenOf(F) })).unit).toBe("ratio");
  });

  it("tax is 0 until measured, and added in USD once the final message was measured", () => {
    const orchestrator = { pricing: PRICED, contextTokens: 10_000 };
    const base = { [keyOf(F)]: measured(0.01), [keyOf(M)]: measured(0.05), [keyOf(H)]: measured(0.2) };
    const unmeasured = decide(input({ ladder: routerLadder([F, M, H]), store: fakeStore({ p, cost: base }), orchestrator }));
    expect(unmeasured.costs[keyOf(H)]).toBeCloseTo(0.25, 12);

    const withFinal = {
      ...base,
      [keyOf(H)]: measured(0.2, { finalMessageTokens: { mean: 1000, n: 2 } }),
    };
    const taxed = decide(input({ ladder: routerLadder([F, M, H]), store: fakeStore({ p, cost: withFinal }), orchestrator }));
    // 1000 tokens · 4 turns · $0.3 / 1e6 = 0.0012
    expect(taxed.costs[keyOf(H)]).toBeCloseTo(0.2512, 12);
    const twoTurns = decide(input({ ladder: routerLadder([F, M, H]), store: fakeStore({ p, cost: withFinal }), orchestrator, remainingTurns: 2 }));
    expect(twoTurns.costs[keyOf(H)]).toBeCloseTo(0.2506, 12);
    const noOrchestrator = decide(input({ ladder: routerLadder([F, M, H]), store: fakeStore({ p, cost: withFinal }) }));
    expect(noOrchestrator.costs[keyOf(H)]).toBeCloseTo(0.25, 12);
    const badTurns = decide(input({ ladder: routerLadder([F, M, H]), store: fakeStore({ p, cost: withFinal }), orchestrator, remainingTurns: Number.NaN }));
    expect(badTurns.costs[keyOf(H)]).toBeCloseTo(0.2512, 12);
  });

  it("tax is always 0 in ratio units, even when measured", () => {
    const store = fakeStore({ p: { [keyOf(FAST)]: 0.6, [keyOf(MEDIUM)]: 0.9, [keyOf(HEAVY)]: 0.95 }, cost: {
      [keyOf(HEAVY)]: { ...emptyCostStats(), finalMessageTokens: { mean: 1000, n: 5 } },
    } });
    const d = decide(input({ store, orchestrator: { pricing: PRICED, contextTokens: 0 } }));
    expect(d.unit).toBe("ratio");
    expect(d.costs[keyOf(HEAVY)]).toBeCloseTo(25, 10);
  });

  it("uses the class token profile to make priced candidates USD-comparable", () => {
    const profile: TokenMeans = { n: 4, input: 10_000, output: 1_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    const store = fakeStore({ p, profile });
    const d = decide(input({ ladder: routerLadder([F, M, H]), store }));
    expect(d.unit).toBe("usd");
    // Every rung shares the profile and the price: c = 0.03 + 0.015 = 0.045 each, U = 100 · 0.045.
    expect(d.costs[keyOf(H)]).toBeCloseTo(0.045 + 0.05 * 4.5, 12);
  });

  it("decision confidence weighs the class confidence by best's evidence", () => {
    const store = fakeStore({ p: { [keyOf(FAST)]: 0.6, [keyOf(MEDIUM)]: 0.9, [keyOf(HEAVY)]: 0.95 }, n: { [keyOf(FAST)]: 5 } });
    expect(decide(input({ store })).confidence).toBe(0.45);
  });

  it("a non-finite posterior falls back to the prior; non-finite detection counts as d = 0", () => {
    const store = fakeStore({ p: { [keyOf(FAST)]: Number.NaN }, n: { [keyOf(FAST)]: Number.NaN } });
    const lone = routerLadder([FAST], 0);
    const d = decide(input({ store, ladder: lone, chosen: chosenOf(FAST) }));
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(1 + 0.2 * 100, 10);
    expect(d.confidence).toBe(0);
    const noD = decide(input({ routing: { ...ROUTING, detection: { deterministic: Number.NaN, grader: 0.5, none: 0.3 } } }));
    // d = 0: C(fast) = 1 + 0.4·100.
    expect(noD.costs[keyOf(FAST)]).toBeCloseTo(41, 10);
  });
});

// ---------------------------------------------------------------------------
// Purity: memoisation per call, frozen inputs/outputs, property, speed
// ---------------------------------------------------------------------------

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

describe("A25 simulated runner paths (QA-1.4-2)", () => {
  // The runner's own cascade from each rung (ladders.ts simulates it): retry, retry, escalate...
  const pathLadder = (paths: Ladder["paths"], over: Partial<Ladder> = {}): Ladder => ({ ...routerLadder(), paths, ...over });
  const cascade: Ladder["paths"] = [[0, 0, 1], [1, 1, 2], [2, 2]];

  it("prices the attempts the runner makes, retries included (d = 1, U = 100)", () => {
    const d = decide(input({ ladder: pathLadder(cascade), detection: "deterministic" }));
    // fast: m = 5 + 0.1·100 = 15; f₂ = 1 + 0.4·15 = 7; f₁ = 1 + 0.4·7 = 3.8
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(3.8, 10);
    // medium: h = 20 + 0.05·100 = 25; m₂ = 5 + 0.1·25 = 7.5; m₁ = 5 + 0.1·7.5 = 5.75
    expect(d.costs[keyOf(MEDIUM)]).toBeCloseTo(5.75, 10);
    // heavy: h₂ = 25; h₁ = 20 + 0.05·25 = 21.25
    expect(d.costs[keyOf(HEAVY)]).toBeCloseTo(21.25, 10);
    expect(d.best?.key).toBe(keyOf(FAST));
  });

  it("detection d = 0.5: each attempt keeps (1 − p)·[d·next + (1 − d)·U]", () => {
    const d = decide(input({ ladder: pathLadder(cascade), detection: "grader", chosen: chosenOf(FAST) }));
    // fast: m = 5 + 0.1·(0.5·100 + 50) = 15; f₂ = 1 + 0.4·(0.5·15 + 50) = 24; f₁ = 1 + 0.4·(0.5·24 + 50) = 25.8
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(25.8, 10);
    // medium: h = 25; m₂ = 5 + 0.1·(0.5·25 + 50) = 11.25; m₁ = 5 + 0.1·(0.5·11.25 + 50) = 10.5625
    expect(d.costs[keyOf(MEDIUM)]).toBeCloseTo(10.5625, 10);
    // heavy: h₂ = 25; h₁ = 20 + 0.05·(0.5·25 + 50) = 23.125
    expect(d.costs[keyOf(HEAVY)]).toBeCloseTo(23.125, 10);
  });

  it("a path replaces the rung's `next` pointer; rungs without a path still use `next`", () => {
    const ladder: Ladder = { ...routerLadder(), paths: [[0], null, undefined as unknown as null] };
    const d = decide(input({ ladder, detection: "deterministic" }));
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(1 + 0.4 * 100, 10); // fast: a lone attempt, give up (its `next` is ignored)
    expect(d.costs[keyOf(MEDIUM)]).toBeCloseTo(7.5, 10); // no path: the static chain medium → heavy
    expect(d.costs[keyOf(HEAVY)]).toBeCloseTo(25, 10);
  });

  it("a rung only the runner reaches is priced from its own key, listed in no `costs` and never best or chosen", () => {
    const stepped = rung("fast", "anthropic/claude-sonnet-5-5", "medium", 1, 0);
    const store = fakeStore({ p: { [keyOf(FAST)]: 0.6, [keyOf(MEDIUM)]: 0.9, [keyOf(HEAVY)]: 0.95, [keyOf(stepped)]: 0.99 }, n: { [keyOf(FAST)]: 10, [keyOf(stepped)]: 10 } });
    const ladder = pathLadder([[0, 3, 1], null, null], { reachable: [stepped] });
    const d = decide(input({ ladder, store, detection: "deterministic" }));
    // fast → fast#medium (reachable, p = 0.99) → medium: m = 5 + 0.1·100 = 15; s = 1 + 0.01·15; f = 1 + 0.4·s
    expect(d.costs[keyOf(FAST)]).toBeCloseTo(1 + 0.4 * (1 + 0.01 * 15), 10);
    expect(Object.keys(d.costs)).not.toContain(keyOf(stepped));
    expect(d.ineligible[keyOf(stepped)]).toBeUndefined();
    expect(d.best?.key).not.toBe(keyOf(stepped));
    // Dispatching the reachable-only rung itself is not a candidate dispatch.
    const onStepped = decide(input({ ladder, store, chosen: chosenOf(stepped), detection: "deterministic" }));
    expect(onStepped.reasonCode).toBe("kept:chosen-not-candidate");
    expect(store.priors.get(keyOf(stepped))).toEqual({ alpha: 2.75, beta: 2.25 }); // rank 0 vs class rank 1
  });

  it("the path stops before an unusable or out-of-range attempt; an unusable first attempt makes the rung invalid", () => {
    const broken = { ...MEDIUM, costRatio: Number.NaN };
    const cut = decide(input({ ladder: { ...routerLadder([FAST, broken, HEAVY]), paths: [[0, 1, 2], null, null] }, chosen: chosenOf(FAST), detection: "deterministic" }));
    expect(cut.costs[keyOf(FAST)]).toBeCloseTo(1 + 0.4 * 100, 10);
    const outOfRange = decide(input({ ladder: pathLadder([[0, 99, 1], null, null]), chosen: chosenOf(FAST), detection: "deterministic" }));
    expect(outOfRange.costs[keyOf(FAST)]).toBeCloseTo(1 + 0.4 * 100, 10);
    const first = decide(input({ ladder: { ...routerLadder([FAST, broken, HEAVY]), paths: [null, [1, 2], null] }, chosen: chosenOf(FAST) }));
    expect(first.costs[keyOf(MEDIUM)]).toBeUndefined();
    expect(first.ineligible[keyOf(MEDIUM)]).toBe("invalid-cost");
  });

  it("QA-1.4-17: a pick below the floor says so; it is priced as the floor path only when its path starts elsewhere", () => {
    const lifted = decide(input({ ladder: pathLadder([[1, 1, 2], [1, 1, 2], [2, 2]]), chosen: chosenOf(FAST), floorRank: 1, detection: "deterministic" }));
    expect(lifted.costs[keyOf(FAST)]).toBeCloseTo(lifted.costs[keyOf(MEDIUM)]!, 12);
    expect(lifted.reason).toContain("below floorTier (rank 0 < 1)");
    expect(lifted.reason).toContain("floor path the runner starts on");
    const asDispatched = decide(input({ ladder: routerLadder(), chosen: chosenOf(FAST), floorRank: 1, detection: "deterministic" }));
    expect(asDispatched.reason).toContain("priced as dispatched");
    expect(decide(input({ ladder: routerLadder(), chosen: chosenOf(MEDIUM), floorRank: 1 })).reason).not.toContain("floor");
    expect(decide(input({ ladder: routerLadder(), chosen: chosenOf(FAST) })).reason).not.toContain("floor");
  });
  it("paths price in USD like candidates: one unit for the whole decision, reachable rungs included", () => {
    const F = { ...FAST, pricing: PRICED };
    const M = { ...MEDIUM, pricing: PRICED };
    const H = { ...HEAVY, pricing: PRICED };
    const stepped = rung("fast", "anthropic/claude-sonnet-5-5", "medium", 1, 0, { pricing: PRICED });
    const p = { [keyOf(F)]: 0.6, [keyOf(M)]: 0.9, [keyOf(H)]: 0.95, [keyOf(stepped)]: 0.9 };
    const usd = { [keyOf(F)]: measured(0.01), [keyOf(M)]: measured(0.05), [keyOf(H)]: measured(0.2), [keyOf(stepped)]: measured(0.02) };
    const ladder: Ladder = { ...routerLadder([F, M, H]), reachable: [stepped], paths: [[0, 3, 1], null, null] };
    const d = decide(input({ ladder, store: fakeStore({ p, cost: usd }) }));
    expect(d.unit).toBe("usd");
    // USD per ratio unit = 0.01 / 1 → U = 1; fast → stepped → medium: m = 0.05 + 0.1·1; s = 0.02 + 0.1·m (d = 1 on deterministic detection)
    const m = 0.05 + 0.1 * 1;
    const s = 0.02 + 0.1 * m;
    expect(d.costs[keyOf(F)]).toBeCloseTo(0.01 + 0.4 * s, 12);
    // One unpriced reachable rung forces ratio units for everything (never mixed).
    const unpriced = { ...stepped, pricing: UNPRICED };
    const mixed = decide(input({ ladder: { ...ladder, reachable: [unpriced] }, store: fakeStore({ p, cost: { ...usd, [keyOf(unpriced)]: emptyCostStats() } }) }));
    expect(mixed.unit).toBe("ratio");
  });
  it("QA-1.4-12: a 20 000-rung chain neither overflows the stack nor takes long", () => {
    const count = 20_000;
    const cands = Array.from({ length: count }, (_, i) => rung("fast", `prov/model-${i}`, null, 1 + (i % 7), 0));
    const ladder: Ladder = { candidates: cands, next: cands.map((_, i) => (i + 1 < count ? i + 1 : null)), classRank: 0, excluded: [] };
    const t0 = performance.now();
    const d = decide(input({ ladder, store: null, chosen: chosenOf(cands[0]!), facts: facts({ risk: "low" }), detection: "deterministic" }));
    const elapsed = performance.now() - t0;
    expect(Object.keys(d.costs)).toHaveLength(count);
    expect(Object.values(d.costs).every(Number.isFinite)).toBe(true);
    expect(elapsed).toBeLessThan(2000);
    // And one 20 000-attempt path.
    const long = decide(input({ ladder: { ...routerLadder([FAST]), paths: [Array.from({ length: count }, () => 0)] }, chosen: chosenOf(FAST), detection: "deterministic" }));
    expect(Number.isFinite(long.costs[keyOf(FAST)]!)).toBe(true);
  });
});
describe("purity", () => {
  it("memoisation does not leak across calls on the same ladder object", () => {
    const ladder = deepFreeze(routerLadder());
    const first = decide(input({ ladder, detection: "deterministic" }));
    const second = decide(input({ ladder, detection: "grader", chosen: chosenOf(FAST) }));
    const third = decide(input({ ladder, detection: "deterministic", store: fakeStore({ p: { [keyOf(FAST)]: 0.1 } }) }));
    const again = decide(input({ ladder, detection: "deterministic" }));
    expect(first.costs[keyOf(FAST)]).toBeCloseTo(4, 10);
    expect(second.costs[keyOf(FAST)]).toBeCloseTo(23.25, 10);
    expect(third.costs[keyOf(FAST)]).not.toBeCloseTo(4, 3);
    expect(again.costs).toEqual(first.costs);
  });

  it("returns frozen decisions and never mutates its input", () => {
    // The store view is a live object (it counts calls); everything else is frozen deep.
    const i = Object.freeze({
      ...input(),
      facts: deepFreeze(facts({ needs: ["edit"] })),
      chosen: deepFreeze(chosenOf(HEAVY)),
      ladder: deepFreeze(routerLadder()),
      routing: deepFreeze({ ...ROUTING, detection: { ...ROUTING.detection } }),
    });
    const d = decide(i);
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.costs)).toBe(true);
    expect(Object.isFrozen(d.ineligible)).toBe(true);
    expect(Object.isFrozen(d.chosen)).toBe(true);
  });

  it("property: random graphs (cycles included) give finite costs ≥ c_k and best is the eligible argmin", () => {
    let seed = 42;
    const rand = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let trial = 0; trial < 300; trial++) {
      const n = 1 + Math.floor(rand() * 12);
      const cands: Candidate[] = [];
      const p: Record<string, number> = {};
      for (let k = 0; k < n; k++) {
        const c = rung(`t${k}`, `prov/m${k}`, rand() < 0.5 ? null : "high", 0.5 + rand() * 30, Math.floor(rand() * 3));
        cands.push(c);
        p[keyOf(c)] = rand();
      }
      const next = cands.map(() => (rand() < 0.25 ? null : Math.floor(rand() * n)));
      const ladder: Ladder = { candidates: cands, next, classRank: 1, excluded: [] };
      const chosen = cands[Math.floor(rand() * n)]!;
      const detection = (["deterministic", "grader", "none"] as const)[Math.floor(rand() * 3)]!;
      const d = decide(input({ ladder, store: fakeStore({ p }), chosen: chosenOf(chosen), detection }));
      for (const c of cands) {
        const cost = d.costs[keyOf(c)]!;
        expect(Number.isFinite(cost)).toBe(true);
        expect(cost).toBeGreaterThanOrEqual(c.costRatio - 1e-9);
      }
      const eligible = cands.filter((c) => keyOf(c) === keyOf(chosen) || d.ineligible[keyOf(c)] === undefined);
      const min = Math.min(...eligible.map((c) => d.costs[keyOf(c)]!));
      expect(d.costs[d.best!.key]).toBe(min);
      if (d.switched) expect(d.costs[d.best!.key]!).toBeLessThan((1 - ROUTING.margin) * d.costs[keyOf(chosen)]!);
    }
  });

  it("decides 12 candidates targeting <2 ms (median; CI ceiling <50 ms)", () => {
    const cands: Candidate[] = [];
    const tiers = ["fast", "medium", "heavy"] as const;
    const variants = ["low", "medium", "high", "xhigh"] as const;
    for (const [rank, tier] of tiers.entries()) {
      for (const [i, v] of variants.entries()) cands.push(rung(tier, `anthropic/model-${tier}`, v, (rank * 4 + i + 1) * 1.5, rank));
    }
    const store = createOutcomeStore({ now: () => 0 });
    for (const [i, c] of cands.entries()) {
      store.recordVerdict(keyOf(c), i % 3 === 0 ? "fail" : "pass", { attemptID: `x${i}`, step: "dispatch" });
    }
    const ladder = routerLadder(cands);
    const args = input({ ladder, store, chosen: chosenOf(cands[11]!) });
    for (let i = 0; i < 50; i++) decide(args); // warm-up
    const runs = 200;
    const times: number[] = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      decide(args);
      times.push(performance.now() - t0);
    }
    times.sort((x, y) => x - y);
    // Target: <2 ms; 25x margin for coverage instrumentation and shared runners.
    expect(times[Math.floor(runs / 2)]!).toBeLessThan(50);
  });
});

// ---------------------------------------------------------------------------
// Capability scores (OpenCode v2): the prior shift and the same-rank never-down
// ---------------------------------------------------------------------------

describe("capability scores in the kernel (v2): prior shift and same-rank never-down", () => {
  const SONNET = "anthropic/claude-sonnet-5-5";
  const HAIKU = "anthropic/claude-haiku-5-5";
  const FABLE = "anthropic/claude-fable-5-5";
  const OPUS = "anthropic/claude-opus-5-5";
  const scored = (id: string, model: string, variant: string, costRatio: number, rank: number, capabilityScore?: number): Candidate =>
    rung(id, model, variant, costRatio, rank, capabilityScore === undefined ? {} : { capabilityScore });

  afterEach(() => setConfigBuildHost(undefined));

  it("D is the bundled medium -> heavy gap: sonnet#high 41 to opus#xhigh 58", () => {
    expect(CAPABILITY_SCORE_PER_RANK).toBe(17);
    expect(ANTHROPIC_CAPABILITY_TABLE.opus.xhigh - ANTHROPIC_CAPABILITY_TABLE.sonnet.high).toBe(CAPABILITY_SCORE_PER_RANK);
  });

  describe("prior of a rung = priorForOffset(rank - ref + shift - shiftRef), shift = clamp((score - baseScore) / 17, +-0.5)", () => {
    const R0 = scored("fast", SONNET, "low", 1, 0, 26);
    const R1 = scored("medium", SONNET, "medium", 5, 1, 31);
    const R1h = scored("medium", SONNET, "high", 8, 1, 41); // +10/17 = 0.588 -> clamped to +0.5
    const R1m = scored("medium", SONNET, "mid", 6, 1, 36); // +5/17 = 0.29411764705882354
    const R1x = scored("medium", HAIKU, "high", 4, 1, 19); // -12/17 = -0.706 -> clamped to -0.5
    const R2 = scored("heavy", OPUS, "xhigh", 20, 2, 58);
    const cands = [R0, R1, R1h, R1m, R1x, R2];
    const ladderOf = (over: Partial<Ladder> = {}): Ladder => ({ ...routerLadder(cands, 1), baseScores: [26, 31, 58], ...over });
    const priorsOf = (ladder: Ladder, chosen: Candidate, f: TaskFacts = facts()): Map<string, BetaPrior> => {
      const store = fakeStore();
      decide(input({ ladder, chosen: chosenOf(chosen), store, facts: f }));
      return store.priors;
    };
    const expectPrior = (priors: Map<string, BetaPrior>, c: Candidate, alpha: number): void => {
      const prior = priors.get(keyOf(c))!;
      expect(prior.alpha, keyOf(c)).toBeCloseTo(alpha, 12);
      expect(prior.beta, keyOf(c)).toBeCloseTo(5 - alpha, 12);
    };

    it("the class rank is the reference: ranks give the D7 means, scores move a rung by up to half a rank", () => {
      const priors = priorsOf(ladderOf(), R2);
      expectPrior(priors, R0, 2.75); // x = -1: 0.55
      expectPrior(priors, R1, 4); // x = 0: 0.80
      expectPrior(priors, R1h, 4.125); // x = +0.5: 80 + 2.5 = 82.5 hundredths
      expectPrior(priors, R1m, 4.073529411764706); // x = 5/17: 80 + 5 * 5/17 = 81.470588...
      expectPrior(priors, R1x, 3.375); // x = -0.5: 80 - 12.5 = 67.5 hundredths
      expectPrior(priors, R2, 4.25); // x = +1: 0.85
    });

    it("a pick with a shifted score does not move the prior while the class rank is the reference", () => {
      expect(priorsOf(ladderOf(), R1h).get(keyOf(R1))).toEqual({ alpha: 4, beta: 1 });
    });

    it("no class rank: the pick is the reference, and its own shift cancels (x = rank - ref + shift - shiftRef)", () => {
      const priors = priorsOf(ladderOf({ classRank: null }), R1h);
      expectPrior(priors, R1h, 4); // 0 + 0.5 - 0.5
      expectPrior(priors, R1, 3.375); // 0 + 0 - 0.5 = -0.5
      expectPrior(priors, R1m, 3.742647058823529); // 0.29411764705882354 - 0.5 = -0.20588235294117646
      expectPrior(priors, R2, 4.125); // +1 + 0 - 0.5 = +0.5
      expectPrior(priors, R0, 2.125); // -1 + 0 - 0.5 = -1.5: 80 - 37.5 = 42.5 hundredths
    });

    it("without scores, or without a base score for the rank, every shift is 0 (integer offsets as before)", () => {
      const noBase = priorsOf({ ...routerLadder(cands, 1) }, R2);
      expect(noBase.get(keyOf(R1h))).toEqual({ alpha: 4, beta: 1 });
      expect(noBase.get(keyOf(R1x))).toEqual({ alpha: 4, beta: 1 });
      expect(noBase.get(keyOf(R0))).toEqual({ alpha: 2.75, beta: 2.25 });
      const gap = priorsOf(ladderOf({ baseScores: [26, undefined, 58] }), R2);
      expect(gap.get(keyOf(R1h))).toEqual({ alpha: 4, beta: 1 });
      const unscored = [R0, scored("medium", SONNET, "high", 8, 1), R2];
      const mixed = priorsOf({ ...routerLadder(unscored, 1), baseScores: [26, 31, 58] }, R2);
      expect(mixed.get(keyOf(unscored[1]!))).toEqual({ alpha: 4, beta: 1 });
    });

    it("v2 end to end: a tier with sonnet medium / high / xhigh rungs gets the priors of the formula", () => {
      setConfigBuildHost("v2");
      const tierOf = (model: string, variant: string, costRatio: number, extra: Partial<TierConfig> = {}): TierConfig => ({ model, variant, costRatio, ...extra });
      const cfg: RouterConfig = {
        activePreset: "p",
        presets: {
          p: {
            fast: tierOf(SONNET, "low", 1),
            medium: tierOf(SONNET, "medium", 5, {
              candidates: [{ variant: "medium" }, { variant: "high", costRatio: 8 }, { variant: "xhigh", costRatio: 12 }],
            }),
            heavy: tierOf(OPUS, "xhigh", 20),
          },
        },
        rules: [],
        defaultTier: "medium",
      };
      const agents: HostAgentInfo[] = ["fast", "medium", "heavy"].map((id) => ({ id, mode: "subagent", hidden: false, permitted: true, grants: ALL_NEEDS }));
      const ladder = buildLadder({ cfg, routing: { roles: {} }, facts: { class: "implement", needs: [] }, agents });
      expect(ladder.baseScores).toEqual([26, 31, 58]);
      expect(ladder.classRank).toBe(1);
      const byVariant = (tierId: string, variant: string): Candidate => ladder.candidates.find((c) => c.tier === tierId && c.variant === variant)!;
      const store = fakeStore();
      decide(input({ ladder, chosen: chosenOf(byVariant("medium", "medium")), store }));
      expectPrior(store.priors, byVariant("fast", "low"), 2.75);
      expectPrior(store.priors, byVariant("medium", "medium"), 4);
      expectPrior(store.priors, byVariant("medium", "high"), 4.125); // 41 - 31 = 10: +0.588 -> +0.5
      expectPrior(store.priors, byVariant("medium", "xhigh"), 4.125); // 50 - 31 = 19: +1.12 -> +0.5
      expectPrior(store.priors, byVariant("heavy", "xhigh"), 4.25);
      // The same config on v1: no scores, every prior is an integer-offset D7 prior.
      setConfigBuildHost("v1");
      const plain = buildLadder({ cfg, routing: { roles: {} }, facts: { class: "implement", needs: [] }, agents });
      expect("baseScores" in plain).toBe(false);
      const plainStore = fakeStore();
      decide(input({ ladder: plain, chosen: chosenOf(plain.candidates.find((c) => c.tier === "medium" && c.variant === "medium")!), store: plainStore }));
      expect(plainStore.priors.get(keyOf(plain.candidates.find((c) => c.tier === "medium" && c.variant === "high")!))).toEqual({ alpha: 4, beta: 1 });
    });
  });

  describe("never-down by score at the same rank (risk high, detection none)", () => {
    const PICK = scored("medium", SONNET, "high", 8, 1, 41);
    const LOWER = scored("alt", HAIKU, "high", 2, 1, 30); // same rank, lower score
    const HIGHER = scored("up", FABLE, "high", 3, 1, 62); // same rank, higher score
    const EQUAL = scored("same", OPUS, "high", 3, 1, 41); // same rank, equal score
    const BLANK = scored("blank", "openai/gpt-5", "high", 3, 1); // same rank, no score
    const evidenced = (c: Candidate): [string, number] => [keyOf(c), 10];
    const run = (over: Partial<DecisionInput> = {}, cands: readonly Candidate[] = [PICK, LOWER, HIGHER, EQUAL, BLANK]) =>
      decide(input({
        ladder: routerLadder(cands, 1),
        chosen: chosenOf(PICK),
        detection: "none",
        store: fakeStore({
          p: Object.fromEntries(cands.map((c) => [keyOf(c), c === PICK ? 0.5 : 0.99])),
          n: Object.fromEntries(cands.map(evidenced)),
        }),
        ...over,
      }));

    it("a same-rank rung with a lower score is never-down; higher, equal and unscored rungs are not", () => {
      const d = run();
      expect(d.pickRank).toBe(1);
      expect(d.ineligible[keyOf(LOWER)]).toBe("never-down");
      for (const c of [HIGHER, EQUAL, BLANK]) expect(d.ineligible[keyOf(c)], keyOf(c)).toBeUndefined();
      expect(d.best?.key).not.toBe(keyOf(LOWER));
      // LOWER is the cheapest candidate: without the rule it would win.
      expect(run({ detection: "deterministic" }).best?.key).toBe(keyOf(LOWER));
    });

    it("the rule needs high risk and no detection, like the rank rule", () => {
      expect(run({ detection: "grader" }).ineligible[keyOf(LOWER)]).toBeUndefined();
      expect(run({ detection: "deterministic" }).ineligible[keyOf(LOWER)]).toBeUndefined();
      expect(run({ facts: facts({ risk: "medium" }) }).ineligible[keyOf(LOWER)]).toBeUndefined();
    });

    it("an unscored pick, or an unscored candidate, is not compared", () => {
      const plainPick = scored("medium", SONNET, "high", 8, 1);
      const d = run({ chosen: chosenOf(plainPick) }, [plainPick, LOWER, HIGHER]);
      expect(d.ineligible[keyOf(LOWER)]).toBeUndefined();
      expect(run().ineligible[keyOf(BLANK)]).toBeUndefined();
    });

    it("a lower rank stays never-down whatever the scores", () => {
      const below = scored("fast", SONNET, "low", 1, 0, 90);
      const d = run({}, [PICK, below]);
      expect(d.ineligible[keyOf(below)]).toBe("never-down");
    });

    it("the A27 evidence exemption stays rank-only: a higher score at the same rank still needs evidence", () => {
      const store = fakeStore({
        p: { [keyOf(PICK)]: 0.5, [keyOf(HIGHER)]: 0.99 },
        n: { [keyOf(PICK)]: 10, [keyOf(HIGHER)]: 0 },
      });
      const d = run({ store, facts: facts({ risk: "medium" }) }, [PICK, HIGHER]);
      expect(d.ineligible[keyOf(HIGHER)]).toBe("evidence");
      expect(d.reasonCode).toBe("kept:evidence");
      // One rank higher it is ungated, as before.
      const above = scored("heavy", OPUS, "xhigh", 3, 2, 58);
      const up = run({ store: fakeStore({ p: { [keyOf(PICK)]: 0.5, [keyOf(above)]: 0.99 } }) }, [PICK, above]);
      expect(up.ineligible[keyOf(above)]).toBeUndefined();
    });
  });
});