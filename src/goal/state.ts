// src/goal/state.ts
//
// P2 router goal mode (`/router-goal`): the goal's state and its transitions. Pure: no I/O, no clock; every transition
// that needs the time takes `now`. The store (store.ts) persists it, the loop (loop.ts) drives it.

/** Rounds a goal may run before it is blocked. A constant, not config. */
export const MAX_ROUNDS = 30;
/** Consecutive stalled rounds before a goal is blocked. A constant, not config. */
export const MAX_STALLS = 3;
/** Active time (paused time does not count) before a goal is blocked: 2 h. A constant, not config. */
export const MAX_ACTIVE_MS = 2 * 60 * 60 * 1000;
/** Tokens (input + output + reasoning, cache excluded) the goal's root session may use before the goal is blocked. A constant, not config. */
export const MAX_GOAL_TOKENS = 2_000_000;

/** The most characters a failure signature keeps (it is also the status line's text). */
const SIG_CHARS = 300;

export type GoalStatus = "active" | "paused" | "complete" | "blocked";
export type GateOutcome = "pass" | "fail" | "unavailable";

/** The hard gate of the last round: its outcome and failure signature ({@link failureSig}, "" on a pass). */
export interface GoalGate {
  readonly outcome: GateOutcome;
  readonly sig: string;
}

/** The soft gate (grader) of the last round; absent when the round's hard gate failed. */
export interface GoalGrader {
  /** `provider/model` of the grader. */
  readonly model: string;
  /** The grader's tier, for the status line. */
  readonly tier?: string;
  readonly done: boolean;
  /** What is missing ({@link failureSig}), "" when done. */
  readonly sig: string;
}

export interface GoalState {
  readonly v: 1;
  readonly objective: string;
  readonly status: GoalStatus;
  /** Why the goal is paused or blocked. */
  readonly reason?: string;
  readonly rounds: number;
  /** Consecutive stalled rounds. */
  readonly stalls: number;
  /** Tokens (input + output + reasoning) the root session used while the goal was active: the sum of its `session.step.ended` events. */
  readonly tokens: number;
  /** The cost in USD of those steps, as the host reports it (a model with no catalog price reports 0). */
  readonly cost: number;
  /** The boot (process) that owns an active goal; another boot's active goal loads paused (store.ts). */
  readonly boot: string;
  readonly startedAt: number;
  /** Set only while active: when the current active interval began. */
  readonly activeSince?: number;
  /** Active time of the closed intervals. */
  readonly activeMs: number;
  readonly baseRef: string;
  readonly lastGate?: GoalGate;
  readonly lastGrader?: GoalGrader;
  /** The changed-file digest of the last round (stall detection). */
  readonly lastDigest?: string;
}

const STATUSES: ReadonlySet<string> = new Set<GoalStatus>(["active", "paused", "complete", "blocked"]);
const OUTCOMES: ReadonlySet<string> = new Set<GateOutcome>(["pass", "fail", "unavailable"]);

/** A failure signature: the texts as one whitespace-normalized line, at most {@link SIG_CHARS} characters. */
export function failureSig(texts: readonly string[]): string {
  return texts
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter((text) => text !== "")
    .join("; ")
    .slice(0, SIG_CHARS);
}

/** Active time so far: the closed intervals plus the open one while active. */
export function activeElapsed(state: GoalState, now: number): number {
  const open = state.status === "active" && state.activeSince !== undefined ? Math.max(0, now - state.activeSince) : 0;
  return state.activeMs + open;
}

const minutes = (ms: number): number => Math.floor(ms / 60_000);

/** The cap the goal has reached, as a reason; null when none. */
export function capReason(state: GoalState, now: number): string | null {
  if (state.rounds >= MAX_ROUNDS) return `round cap reached (${state.rounds}/${MAX_ROUNDS} rounds)`;
  if (state.stalls >= MAX_STALLS) {
    return `stalled: ${state.stalls} rounds in a row without progress (same failure, or no file changes)`;
  }
  const elapsed = activeElapsed(state, now);
  if (elapsed >= MAX_ACTIVE_MS) return `time cap reached (${minutes(elapsed)}m/${minutes(MAX_ACTIVE_MS)}m active)`;
  if (state.tokens >= MAX_GOAL_TOKENS) return `token cap reached (${state.tokens}/${MAX_GOAL_TOKENS} tokens)`;
  return null;
}

const isAmount = (value: number): boolean => Number.isFinite(value) && value >= 0;

/**
 * Adds one step's usage to an active goal (any other state is returned as it is: a paused goal's session is not working on
 * the goal). A negative or non-finite amount counts as 0. The cap is checked by {@link capReason}, at the next round.
 */
export function addUsage(state: GoalState, tokens: number, cost: number): GoalState {
  if (state.status !== "active") return state;
  return { ...state, tokens: state.tokens + (isAmount(tokens) ? Math.floor(tokens) : 0), cost: state.cost + (isAmount(cost) ? cost : 0) };
}

/** Closes the open active interval (counted only when `now` is known) and drops `activeSince`. */
function stopClock(state: GoalState, now?: number): GoalState {
  const { activeSince, ...rest } = state;
  const open = state.status === "active" && activeSince !== undefined && now !== undefined ? Math.max(0, now - activeSince) : 0;
  return { ...rest, activeMs: state.activeMs + open };
}

export function start(objective: string, baseRef: string, boot: string, now: number): GoalState {
  return { v: 1, objective, status: "active", rounds: 0, stalls: 0, tokens: 0, cost: 0, boot, startedAt: now, activeSince: now, activeMs: 0, baseRef };
}

/**
 * Pauses the goal. With `now`, the open active interval is counted; without it (a restart: the previous process's end is
 * unknown) it is dropped. Either way the clock stops.
 */
export function pause(state: GoalState, reason: string, now?: number): GoalState {
  return { ...stopClock(state, now), status: "paused", reason };
}

/** Blocks the goal (a cap, or another goal owns the session); the clock stops. */
export function block(state: GoalState, reason: string, now: number): GoalState {
  return { ...stopClock(state, now), status: "blocked", reason };
}

/**
 * Makes the goal active again from `now`. A blocked or complete goal starts a new budget (rounds, stalls, time, tokens and
 * cost back to zero): resuming is the user's consent to go on, and a goal resumed at its cap would only block again.
 */
export function resume(state: GoalState, now: number): GoalState {
  const { reason: _reason, ...rest } = stopClock(state, now);
  const fresh = state.status === "blocked" || state.status === "complete";
  return { ...rest, status: "active", activeSince: now, ...(fresh ? { rounds: 0, stalls: 0, activeMs: 0, tokens: 0, cost: 0 } : {}) };
}

/** Clears the goal: there is no state afterwards. */
export function clear(): null {
  return null;
}

/** The failure signature of a state's last round: the hard gate's, else the grader's; null when it did not fail. */
function lastFailure(state: GoalState): string | null {
  if (state.lastGate?.outcome === "fail") return `gate:${state.lastGate.sig}`;
  if (state.lastGate?.outcome === "pass" && state.lastGrader !== undefined && !state.lastGrader.done) {
    return `grader:${state.lastGrader.sig}`;
  }
  return null;
}

/**
 * Records one round of an active goal (a non-active state is returned unchanged). The round counts and its active time is
 * folded. A hard pass the grader calls done completes the goal. Otherwise the round is a stall when its failure signature
 * equals the previous round's, or its changed-file digest is unchanged; a progressing round resets the stall count. A cap
 * reached ({@link capReason}) blocks the goal.
 */
export function roundResult(
  state: GoalState,
  gate: GoalGate,
  grader: GoalGrader | undefined,
  changedDigest: string,
  now: number,
): GoalState {
  if (state.status !== "active") return state;
  const { lastGrader: _previousGrader, reason: _reason, ...base } = state;
  const open = state.activeSince !== undefined ? Math.max(0, now - state.activeSince) : 0;
  const recorded: GoalState = {
    ...base,
    rounds: state.rounds + 1,
    activeMs: state.activeMs + open,
    activeSince: now,
    lastGate: gate,
    ...(grader !== undefined ? { lastGrader: grader } : {}),
    lastDigest: changedDigest,
  };
  if (gate.outcome === "pass" && grader?.done === true) {
    const { activeSince: _since, ...done } = recorded;
    return { ...done, status: "complete" };
  }
  const failure = lastFailure(recorded);
  const stall = (failure !== null && failure === lastFailure(state)) || state.lastDigest === changedDigest;
  const next: GoalState = { ...recorded, stalls: stall ? state.stalls + 1 : 0 };
  const cap = capReason(next, now);
  return cap === null ? next : block(next, cap, now);
}

// ---------------------------------------------------------------------------
// Validation of a stored state
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isOptionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";
/** A commit id: 40 (SHA-1) or 64 (SHA-256) hex characters. A stored base ref is passed to git, so nothing else is accepted. */
export const BASE_REF_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const isStatus = (value: unknown): value is GoalStatus => typeof value === "string" && STATUSES.has(value);
const isOutcome = (value: unknown): value is GateOutcome => typeof value === "string" && OUTCOMES.has(value);

function parseGate(value: unknown): GoalGate | null {
  if (!isRecord(value)) return null;
  const { outcome, sig } = value;
  return isOutcome(outcome) && typeof sig === "string" ? { outcome, sig } : null;
}

function parseGrader(value: unknown): GoalGrader | null {
  if (!isRecord(value)) return null;
  const { model, tier, done, sig } = value;
  if (typeof model !== "string" || !isOptionalString(tier) || typeof done !== "boolean" || typeof sig !== "string") return null;
  return { model, ...(tier !== undefined ? { tier } : {}), done, sig };
}

/** A stored value as a {@link GoalState}, or null when it is not one (only known fields are kept). */
export function parseGoalState(value: unknown): GoalState | null {
  if (!isRecord(value)) return null;
  const { v, objective, status, reason, rounds, stalls, tokens = 0, cost = 0, boot, startedAt, activeSince, activeMs, baseRef, lastGate, lastGrader, lastDigest } = value;
  if (v !== 1 || typeof objective !== "string" || !isStatus(status)) return null;
  if (typeof boot !== "string" || typeof baseRef !== "string" || !BASE_REF_RE.test(baseRef) || !isOptionalString(reason) || !isOptionalString(lastDigest)) return null;
  if (!isCount(rounds) || !isCount(stalls) || !isTime(startedAt) || !isTime(activeMs)) return null;
  // A state stored before the token budget existed has no totals: they start at zero.
  if (!isCount(tokens) || !isTime(cost)) return null;
  if (activeSince !== undefined && !isTime(activeSince)) return null;
  const gate = lastGate === undefined ? undefined : parseGate(lastGate);
  const grader = lastGrader === undefined ? undefined : parseGrader(lastGrader);
  if (gate === null || grader === null) return null;
  return {
    v: 1,
    objective,
    status,
    ...(reason !== undefined ? { reason } : {}),
    rounds,
    stalls,
    tokens,
    cost,
    boot,
    startedAt,
    ...(activeSince !== undefined ? { activeSince } : {}),
    activeMs,
    baseRef,
    ...(gate !== undefined ? { lastGate: gate } : {}),
    ...(grader !== undefined ? { lastGrader: grader } : {}),
    ...(lastDigest !== undefined ? { lastDigest } : {}),
  };
}
