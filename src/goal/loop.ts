// src/goal/loop.ts
//
// P2 router goal mode (`/router-goal`): the idle loop. Each time a root session with an active goal goes idle, one round
// runs: caps, then the hard gate (`verify`), then — only after a hard pass — the soft gate (an independent grader model).
// A failing round posts a continuation that resumes the session; a finished, blocked or paused goal posts a notice that
// does not. Everything the loop touches is an injected port: this module registers nothing with the host.

import { scrubText } from "../guard/scrub";
import { oneLineReason } from "../routing/roles/authority";
import { buildGraderPrompt, parseGraderReply, type GraderPick } from "./grader";
import {
  MAX_ACTIVE_MS,
  MAX_GOAL_TOKENS,
  MAX_ROUNDS,
  MAX_STALLS,
  activeElapsed,
  addUsage,
  block,
  capReason,
  failureSig,
  pause,
  resume,
  roundResult,
  start,
  type GoalState,
  type GoalStatus,
} from "./state";
import { errorText, type GoalLogger, type GoalStore } from "./store";

type MaybePromise<T> = T | Promise<T>;

/** The hard gate's result for the changes since the goal's base ref. */
export interface GoalVerifyResult {
  readonly outcome: "pass" | "fail" | "unavailable";
  readonly reasons: readonly string[];
  readonly changedPaths: readonly string[];
  /** A digest of the changed files' content: unchanged between rounds means no progress. */
  readonly changedDigest: string;
}

export interface GoalSyntheticOptions {
  /** true: the message resumes the session (a continuation); false: a notice only. */
  readonly resume: boolean;
  readonly metadata: Record<string, unknown>;
}

export interface GoalLoopPorts<B = unknown> {
  readonly store: GoalStore;
  /** Posts a synthetic message into the session. */
  synthetic(sessionID: string, text: string, options: GoalSyntheticOptions): MaybePromise<void>;
  /** The hard gate. Honours `signal`. */
  verify(input: { readonly sessionID: string; readonly baseRef: string; readonly signal: AbortSignal }): Promise<GoalVerifyResult>;
  /** One completion from `model` (`provider/model`). Honours `signal`. */
  generateText(input: { readonly model: string; readonly prompt: string; readonly signal: AbortSignal }): Promise<string>;
  /** The independent grader for the session (grader.ts `pickGrader`), or null when there is none. */
  graderModel(sessionID: string): MaybePromise<GraderPick | null>;
  /** The git ref a new goal measures its changes against, or null when there is none. */
  baseRef(sessionID: string): MaybePromise<string | null>;
  isRoot(sessionID: string): MaybePromise<boolean>;
  /** The host's built-in /goal is active on the session. */
  foreignGoal(sessionID: string): MaybePromise<boolean>;
  /** The idle event's background work includes the session's own. */
  hasOwnBackground(background: B): boolean;
  /** An executor plan of the session is still live. */
  hasLivePlan(sessionID: string): MaybePromise<boolean>;
  /** The session's last assistant reply, or null. */
  lastReply(sessionID: string): MaybePromise<string | null>;
  readonly clock: () => number;
  readonly logger: GoalLogger;
}

export interface GoalCommandResult {
  readonly text: string;
  /** A prompt to submit to the session (start, resume). */
  readonly prompt?: string;
}

/** One finished step of a session (`session.step.ended`): what it used. */
export interface GoalUsage {
  readonly sessionID: string;
  /** The host event's id: the same event reaches every live location's plugin instance, and counts once. */
  readonly eventID?: string;
  /** input + output + reasoning tokens (cache excluded). */
  readonly tokens: number;
  /** USD, as the host reports it. */
  readonly cost: number;
}

export interface GoalLoop<B = unknown> {
  onIdle(input: { readonly sessionID: string; readonly background: B }): Promise<void>;
  onEvent(event: { readonly type: string; readonly sessionID: string }): Promise<void>;
  /**
   * Adds a step's usage to the session's active goal (any other state, or no goal, counts nothing). The cap is not
   * enforced here: the next round blocks the goal and says why.
   */
  onUsage(usage: GoalUsage): Promise<void>;
  command(sessionID: string, args: string): Promise<GoalCommandResult>;
  /**
   * The plugin is unloading: aborts every round in flight and turns the loop off for good (idle, events and commands do
   * nothing). Goal state is left as it is: the next copy of the plugin in this process continues an active goal.
   */
  dispose(): void;
  /**
   * Posts every end notice still waiting for its run's end, now (the plugin is unloading and the pending notices live only in
   * memory). Call it before `dispose`, which drops what is left. The caller bounds how long it waits.
   */
  flushNotices(): Promise<void>;
}

/** The answer of a command to a loop that was disposed. */
const DISPOSED_TEXT = "Router goal: this copy of the plugin was unloaded; use the reloaded one.";

/** The reason a goal is blocked while the host's built-in /goal owns the session. */
export const FOREIGN_GOAL_REASON = "built-in /goal is active; `/goal clear`, then `/router-goal resume`";

const NO_GOAL = "No router goal. Start one: /router-goal <objective>";
/** The most hard-gate reasons a continuation lists. */
const CONTINUATION_REASONS_MAX = 20;

const NEXT: Readonly<Record<GoalStatus, string>> = {
  active: "/router-goal pause | clear",
  paused: "/router-goal resume | clear",
  blocked: "/router-goal resume | clear",
  complete: "/router-goal clear, or /router-goal <objective> for a new goal",
};

const minutes = (ms: number): number => Math.floor(ms / 60_000);
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
/** `950`, `12.3k`, `2000k`. */
const tokenText = (tokens: number): string => (tokens < 1000 ? String(tokens) : `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`);

/**
 * How long an end notice waits for the terminal `session.execution.*` event of its session before it is posted anyway. The event
 * follows the idle hook within milliseconds on OpenCode 2.4.6; this only keeps the notice from being lost on a host that never
 * sends it. A notice posted late goes to an idle session (no turn), or steers into whatever the session is running by then.
 */
export const GOAL_NOTICE_FALLBACK_MS = 15_000;

/** The most usage event ids remembered for the de-duplication (process scope, like the outcome ingest's). */
const USAGE_SEEN_CAP = 2000;
const countedUsage = new Set<string>();
/** True the first time an event id is seen in this process. */
function firstUsage(eventID: string): boolean {
  if (countedUsage.has(eventID)) return false;
  countedUsage.add(eventID);
  while (countedUsage.size > USAGE_SEEN_CAP) countedUsage.delete(countedUsage.values().next().value!);
  return true;
}

export function goalStatusText(state: GoalState | null, now: number): string {
  if (state === null) return NO_GOAL;
  const lines = [
    `Router goal [${state.status}] round ${state.rounds}/${MAX_ROUNDS} · stalls ${state.stalls}/${MAX_STALLS} · ` +
      `${minutes(activeElapsed(state, now))}m/${minutes(MAX_ACTIVE_MS)}m`,
    `Usage: ${tokenText(state.tokens)}/${tokenText(MAX_GOAL_TOKENS)} tokens · $${state.cost.toFixed(4)}`,
    `Objective: ${oneLine(state.objective)}`,
  ];
  if (state.reason !== undefined) lines.push(`Reason: ${state.reason}`);
  const gate = state.lastGate;
  lines.push(gate === undefined ? "Hard gate: not run yet" : `Hard gate: ${gate.outcome}${gate.sig === "" ? "" : `: ${gate.sig}`}`);
  const grader = state.lastGrader;
  if (grader !== undefined) {
    const tier = grader.tier === undefined ? "" : ` (${grader.tier})`;
    lines.push(`Grader ${grader.model}${tier}: ${grader.done ? "done" : `not done: ${grader.sig}`}`);
  }
  lines.push(`Next: ${NEXT[state.status]}`);
  return lines.join("\n");
}

const roundLabel = (state: GoalState): string => `[router goal · round ${state.rounds}/${MAX_ROUNDS}]`;

function gateContinuation(state: GoalState, reasons: readonly string[]): string {
  const listed = reasons.slice(0, CONTINUATION_REASONS_MAX).map((reason) => `- ${oneLineReason(scrubText(reason))}`);
  const more = reasons.length - listed.length;
  if (more > 0) listed.push(`- (${more} more)`);
  return [
    `${roundLabel(state)} The hard gate failed. Fix this, then continue toward the objective:`,
    ...(listed.length > 0 ? listed : ["- (no reason given)"]),
    "",
    `Objective: ${state.objective}`,
  ].join("\n");
}

function graderContinuation(state: GoalState, grader: GraderPick, missing: string): string {
  return [
    `${roundLabel(state)} The hard gate passed, but the independent grader (${grader.model}) finds the objective not met yet.`,
    `Missing: ${missing}`,
    "",
    `Objective: ${state.objective}`,
  ].join("\n");
}

function endNotice(state: GoalState): string {
  const reason = state.reason ?? "no reason recorded";
  switch (state.status) {
    case "complete":
      return `Router goal complete after ${state.rounds} round${state.rounds === 1 ? "" : "s"}: ${oneLine(state.objective)}`;
    case "blocked":
      return `Router goal blocked: ${reason}. Next: ${NEXT.blocked}`;
    case "paused":
      return `Router goal paused: ${reason}. Next: ${NEXT.paused}`;
    case "active":
      return `Router goal active: ${oneLine(state.objective)}`;
  }
}

function startPrompt(state: GoalState): string {
  return [
    "Work toward this objective until it is fully achieved:",
    "",
    state.objective,
    "",
    "Each time you stop, the router checks the work: first the project's hard gate, then an independent grader. It posts what is still missing.",
  ].join("\n");
}

function resumePrompt(state: GoalState): string {
  return [`Continue working toward the router goal's objective until it is fully achieved:`, "", state.objective].join("\n");
}

/** A round's identity: what it started from, and the epoch a user write (pause, clear, …) moves on. */
interface Round {
  readonly sessionID: string;
  readonly signal: AbortSignal;
  readonly epoch: number;
  readonly from: GoalState;
}

export function createGoalLoop<B = unknown>(ports: GoalLoopPorts<B>): GoalLoop<B> {
  const { store, logger } = ports;
  /** One AbortController per session with a round in flight, with the epoch the round started in. */
  const inFlight = new Map<string, { readonly controller: AbortController; readonly epoch: number }>();
  /** Set by `dispose`: no round is live afterwards and no entry point does anything. */
  let disposed = false;
  /**
   * Moves on each user write (pause, clear, start, interrupt, delete). Pause and clear are unguarded writes: a round whose
   * epoch moved saves and posts nothing, so it never overwrites them.
   */
  const epochs = new Map<string, number>();
  const epochOf = (sessionID: string): number => epochs.get(sessionID) ?? 0;
  const supersede = (sessionID: string): void => {
    epochs.set(sessionID, epochOf(sessionID) + 1);
  };
  const live = (round: Round): boolean => !disposed && !round.signal.aborted && epochOf(round.sessionID) === round.epoch;

  /**
   * An end notice (complete, blocked, paused) waiting for its run to end. OpenCode 2.4.6 steers an entry posted with `resume: false`
   * while the `experimental.idle` hook runs into the run, where it becomes one more model turn (the model answers the notice); posted
   * to an idle session it starts nothing. So the end state is stored inside the hook, and the notice is posted when the session's
   * terminal `session.execution.*` event arrives (or, failing that, after {@link GOAL_NOTICE_FALLBACK_MS}).
   */
  interface PendingNotice {
    readonly text: string;
    readonly state: GoalState;
    readonly timer: ReturnType<typeof setTimeout>;
  }
  const pendingNotices = new Map<string, PendingNotice>();
  /** Sessions this copy deferred a notice for (bounded): only their terminal events are traced. */
  const noticeSessions = new Set<string>();
  /** Names this copy in the notice trace: the host may run several copies of the plugin, each with its own loop. */
  const copy = Math.random().toString(36).slice(2, 8);
  /**
   * The notice's trace, one info line per step (defer, terminal event, release with its outcome, drop). It exists because the
   * notice depends on host events the unit tests only model: a missing notice must be explainable from the host's log.
   */
  const trace = (message: string): void => {
    logger.info?.(`router goal notice [copy ${copy}, ${new Date(ports.clock()).toISOString()}]: ${message}`);
  };

  function dropNotice(sessionID: string, why?: string): void {
    const pending = pendingNotices.get(sessionID);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    pendingNotices.delete(sessionID);
    if (why !== undefined) trace(`dropped for session ${sessionID} (${pending.state.status}): ${why}`);
  }

  /** Posts the session's pending end notice, once, if the stored goal is still the one the notice describes. `via` names what released it. */
  async function releaseNotice(sessionID: string, via: string): Promise<void> {
    const pending = pendingNotices.get(sessionID);
    if (pending === undefined) return;
    dropNotice(sessionID);
    if (disposed) return trace(`not posted for session ${sessionID} (${via}): the plugin copy was disposed`);
    const current = await exclusive(sessionID, () => store.load(sessionID));
    // A restart, resume, clear or deleted session in between: the notice is stale.
    const expected = pending.state;
    if (disposed || current === null || current.status !== expected.status || current.startedAt !== expected.startedAt || current.rounds !== expected.rounds) {
      const stored = current === null ? "no goal" : `${current.status}, round ${current.rounds}, started ${current.startedAt}`;
      return trace(`stale for session ${sessionID} (${via}): stored ${stored}; the notice described ${expected.status}, round ${expected.rounds}, started ${expected.startedAt}`);
    }
    trace(`posting for session ${sessionID} (${via})`);
    await post(sessionID, pending.text, pending.state, false);
    trace(`posted for session ${sessionID} (${via})`);
  }

  function deferNotice(sessionID: string, text: string, state: GoalState): void {
    dropNotice(sessionID);
    const timer = setTimeout(() => {
      releaseNotice(sessionID, `the ${GOAL_NOTICE_FALLBACK_MS} ms fallback`).catch((error: unknown) => {
        logger.warn(`router goal: posting the end notice to session ${sessionID} failed: ${errorText(error)}`);
      });
    }, GOAL_NOTICE_FALLBACK_MS);
    timer.unref?.();
    pendingNotices.set(sessionID, { text, state, timer });
    noticeSessions.add(sessionID);
    while (noticeSessions.size > 100) noticeSessions.delete(noticeSessions.values().next().value!);
    trace(`deferred for session ${sessionID} (${state.status}, round ${state.rounds}): posted at the run's end or after ${GOAL_NOTICE_FALLBACK_MS} ms`);
  }

  /**
   * Every read-modify-write of a session's stored goal (a usage step, a round's save, a command, an interrupt) runs one at a
   * time, in call order: a usage write must never overwrite a pause that landed between its read and its write.
   */
  const tails = new Map<string, Promise<void>>();
  function exclusive<T>(sessionID: string, work: () => Promise<T>): Promise<T> {
    const result = (tails.get(sessionID) ?? Promise.resolve()).then(work);
    const tail = result.then(() => undefined, () => undefined);
    tails.set(sessionID, tail);
    void tail.then(() => {
      if (tails.get(sessionID) === tail) tails.delete(sessionID);
    });
    return result;
  }

  function abortRound(sessionID: string, why: string): void {
    const round = inFlight.get(sessionID);
    if (round === undefined) return;
    inFlight.delete(sessionID);
    round.controller.abort(new Error(`router goal: round aborted (${why})`));
  }

  async function post(sessionID: string, text: string, state: GoalState, resumeSession: boolean): Promise<void> {
    const metadata = resumeSession ? { omrGoal: { round: state.rounds } } : { omrGoal: { round: state.rounds, status: state.status } };
    try {
      await ports.synthetic(sessionID, text, { resume: resumeSession, metadata });
    } catch (error) {
      logger.warn(`router goal: could not post to session ${sessionID}: ${errorText(error)}`);
    }
  }

  /** The stored goal is still the one the round started from: active, same goal, no round recorded since. */
  const unchanged = (current: GoalState | null, from: GoalState): current is GoalState =>
    current !== null && current.status === "active" && current.startedAt === from.startedAt && current.objective === from.objective &&
    current.rounds === from.rounds;

  /**
   * Persists `next`, re-reads it, then posts — unless a pause, clear or interrupt happened during the gates (the epoch moved,
   * the round was aborted, or the stored goal is no longer the one the round started from).
   */
  async function settle(round: Round, next: GoalState, text: string, resumeSession: boolean): Promise<void> {
    if (!live(round)) return;
    const written = await exclusive(round.sessionID, async (): Promise<GoalState | null> => {
      const current = await store.load(round.sessionID);
      if (!live(round) || !unchanged(current, round.from)) return null;
      // The usage counted while the round ran is the stored one, not the one the round started from.
      const merged: GoalState = { ...next, tokens: current.tokens, cost: current.cost };
      await store.save(round.sessionID, merged);
      const saved = await store.load(round.sessionID);
      if (!live(round) || saved === null || saved.status !== merged.status || saved.rounds !== merged.rounds || saved.startedAt !== merged.startedAt) {
        return null;
      }
      return merged;
    });
    if (written === null) return;
    // A continuation resumes the session, so it is posted at once. A notice must not: it waits for the end of the run.
    if (resumeSession) await post(round.sessionID, text, written, true);
    else deferNotice(round.sessionID, text, written);
  }

  async function stop(round: Round, next: GoalState): Promise<void> {
    await settle(round, next, endNotice(next), false);
  }

  async function runRound(sessionID: string, signal: AbortSignal, epoch: number): Promise<void> {
    if (!(await ports.isRoot(sessionID))) return;
    const state = await store.load(sessionID);
    if (state === null || state.status !== "active") return;
    if (await ports.hasLivePlan(sessionID)) return;
    const round: Round = { sessionID, signal, epoch, from: state };
    if (!live(round)) return;

    const cap = capReason(state, ports.clock());
    if (cap !== null) return stop(round, block(state, cap, ports.clock()));
    if (await ports.foreignGoal(sessionID)) return stop(round, block(state, FOREIGN_GOAL_REASON, ports.clock()));
    if (!live(round)) return;

    // Hard gate.
    let gate: GoalVerifyResult;
    try {
      gate = await ports.verify({ sessionID, baseRef: state.baseRef, signal });
    } catch (error) {
      if (!live(round)) return;
      gate = { outcome: "unavailable", reasons: [`the hard gate threw: ${errorText(error)}`], changedPaths: [], changedDigest: "" };
    }
    if (!live(round)) return;
    if (gate.outcome === "unavailable") {
      return stop(round, pause(state, `hard gate unavailable: ${failureSig(gate.reasons) || "no reason given"}`, ports.clock()));
    }
    if (gate.outcome === "fail") {
      const next = roundResult(state, { outcome: "fail", sig: failureSig(gate.reasons) }, undefined, gate.changedDigest, ports.clock());
      if (next.status !== "active") return stop(round, next);
      return settle(round, next, gateContinuation(next, gate.reasons), true);
    }

    // Soft gate: only after a hard pass.
    const grader = await ports.graderModel(sessionID);
    if (grader === null) return stop(round, pause(state, "no independent grader model is available", ports.clock()));
    const prompt = buildGraderPrompt({
      objective: state.objective,
      lastReply: (await ports.lastReply(sessionID)) ?? "",
      gateSummary: gate.reasons.length > 0 ? `pass: ${failureSig(gate.reasons)}` : "pass",
      changedPaths: gate.changedPaths,
    });
    if (!live(round)) return;
    let reply: string;
    try {
      reply = await ports.generateText({ model: grader.model, prompt, signal });
    } catch (error) {
      if (!live(round)) return;
      return stop(round, pause(state, `grader ${grader.model} failed: ${errorText(error)}`, ports.clock()));
    }
    if (!live(round)) return;
    const verdict = parseGraderReply(reply);
    const next = roundResult(
      state,
      { outcome: "pass", sig: "" },
      { model: grader.model, tier: grader.tier, done: verdict.done, sig: verdict.done ? "" : failureSig([verdict.missing]) },
      gate.changedDigest,
      ports.clock(),
    );
    if (next.status !== "active") return stop(round, next);
    return settle(round, next, graderContinuation(next, grader, verdict.missing), true);
  }

  async function startGoal(sessionID: string, objective: string): Promise<GoalCommandResult> {
    if (!(await ports.isRoot(sessionID))) {
      return { text: "Router goal refused: /router-goal runs in a root session only, not in a child session." };
    }
    // The host's built-in /goal drives this session: a start would only be blocked at its first round. Nothing is touched.
    if (await ports.foreignGoal(sessionID)) return { text: `Router goal refused: ${FOREIGN_GOAL_REASON}` };
    const grader = await ports.graderModel(sessionID);
    if (grader === null) {
      return {
        text:
          "Router goal refused: no independent grader. Every configured tier model is this session's own model (or the " +
          "session's model is unknown), and a goal is never graded by the model that works on it.",
      };
    }
    const baseRef = await ports.baseRef(sessionID);
    if (baseRef === null) {
      return { text: "Router goal refused: no git base ref to measure the goal's changes against." };
    }
    abortRound(sessionID, "a new goal started");
    supersede(sessionID);
    dropNotice(sessionID, "a new goal started");
    const now = ports.clock();
    const next = start(objective, baseRef, store.bootId, now);
    const previous = await exclusive(sessionID, async () => {
      const loaded = await store.load(sessionID);
      await store.save(sessionID, next);
      return loaded;
    });
    const replaced = previous === null ? "" : " (it replaces the previous goal)";
    const below = grader.belowTop ? "; below the top tier, which runs this session's own model" : "";
    return {
      text: `Router goal started${replaced}. Grader: ${grader.model} (${grader.tier}${below}).\n${goalStatusText(next, now)}`,
      prompt: startPrompt(next),
    };
  }

  async function pauseGoal(sessionID: string): Promise<GoalCommandResult> {
    // The round in flight is over: left running, it would make the next idle (after a resume) skip its round.
    abortRound(sessionID, "paused");
    supersede(sessionID);
    return exclusive(sessionID, async () => {
      const state = await store.load(sessionID);
      const now = ports.clock();
      if (state === null) return { text: NO_GOAL };
      if (state.status !== "active") return { text: `Router goal is not active; nothing to pause.\n${goalStatusText(state, now)}` };
      const next = pause(state, "paused by /router-goal pause", now);
      await store.save(sessionID, next);
      return { text: `Router goal paused.\n${goalStatusText(next, now)}` };
    });
  }

  async function clearGoal(sessionID: string): Promise<GoalCommandResult> {
    abortRound(sessionID, "cleared");
    supersede(sessionID);
    dropNotice(sessionID, "the goal was cleared");
    await exclusive(sessionID, () => store.remove(sessionID));
    return { text: "Router goal cleared." };
  }

  async function resumeGoal(sessionID: string): Promise<GoalCommandResult> {
    dropNotice(sessionID, "the goal was resumed");
    return exclusive(sessionID, async () => {
      const state = await store.load(sessionID);
      if (state === null) return { text: NO_GOAL };
      const now = ports.clock();
      const next = resume(state, now);
      await store.save(sessionID, next);
      return { text: `Router goal resumed.\n${goalStatusText(next, now)}`, prompt: resumePrompt(next) };
    });
  }

  return {
    async onIdle({ sessionID, background }) {
      if (disposed) return;
      const running = inFlight.get(sessionID);
      if (running !== undefined) {
        if (running.epoch === epochOf(sessionID)) return;
        // A round of a superseded goal state (a user write moved the epoch): it will post nothing, and must not hold this idle.
        abortRound(sessionID, "superseded");
      }
      const controller = new AbortController();
      const epoch = epochOf(sessionID);
      try {
        if (ports.hasOwnBackground(background)) return;
        inFlight.set(sessionID, { controller, epoch });
        await runRound(sessionID, controller.signal, epoch);
      } catch (error) {
        logger.warn(`router goal: the round of session ${sessionID} failed: ${errorText(error)}`);
      } finally {
        if (inFlight.get(sessionID)?.controller === controller) inFlight.delete(sessionID);
      }
    },

    async onEvent({ type, sessionID }) {
      if (disposed) return;
      try {
        if (type === "session.execution.interrupted") {
          abortRound(sessionID, "interrupted");
          supersede(sessionID);
          await exclusive(sessionID, async () => {
            const state = await store.load(sessionID);
            if (state !== null && state.status === "active") await store.save(sessionID, pause(state, "interrupted", ports.clock()));
          });
          if (noticeSessions.has(sessionID)) trace(`${type} for session ${sessionID}; notice pending: ${pendingNotices.has(sessionID)}`);
          await releaseNotice(sessionID, type);
        } else if (type === "session.deleted") {
          abortRound(sessionID, "session deleted");
          supersede(sessionID);
          dropNotice(sessionID, "the session was deleted");
          await exclusive(sessionID, () => store.remove(sessionID));
          epochs.delete(sessionID);
        } else if (type === "session.execution.succeeded" || type === "session.execution.failed") {
          // The run that ran the round ended: the session is idle, so the end notice starts no turn.
          if (noticeSessions.has(sessionID)) trace(`${type} for session ${sessionID}; notice pending: ${pendingNotices.has(sessionID)}`);
          await releaseNotice(sessionID, type);
        }
      } catch (error) {
        logger.warn(`router goal: handling ${type} for session ${sessionID} failed: ${errorText(error)}`);
      }
    },

    async onUsage({ sessionID, eventID, tokens, cost }) {
      if (disposed) return;
      if (eventID !== undefined && !firstUsage(eventID)) return;
      try {
        await exclusive(sessionID, async () => {
          if (disposed) return;
          const state = await store.load(sessionID);
          if (state === null || state.status !== "active") return;
          await store.save(sessionID, addUsage(state, tokens, cost));
        });
      } catch (error) {
        logger.warn(`router goal: counting usage for session ${sessionID} failed: ${errorText(error)}`);
      }
    },

    async command(sessionID, args) {
      if (disposed) return { text: DISPOSED_TEXT };
      const text = args.trim();
      const word = text.toLowerCase();
      const verb = word === "" ? "status" : ["status", "pause", "clear", "resume"].includes(word) ? word : "start";
      try {
        if (word === "" || word === "status") return { text: goalStatusText(await store.load(sessionID), ports.clock()) };
        if (word === "pause") return await pauseGoal(sessionID);
        if (word === "clear") return await clearGoal(sessionID);
        if (word === "resume") return await resumeGoal(sessionID);
        return await startGoal(sessionID, text);
      } catch (error) {
        logger.warn(`router goal: /router-goal ${verb} failed for session ${sessionID}: ${errorText(error)}`);
        return { text: `Router goal: the command failed: ${errorText(error)}` };
      }
    },

    async flushNotices() {
      if (disposed) return;
      for (const sessionID of [...pendingNotices.keys()]) {
        try {
          await releaseNotice(sessionID, "the plugin is unloading");
        } catch (error) {
          logger.warn(`router goal: posting the end notice to session ${sessionID} at unload failed: ${errorText(error)}`);
        }
      }
    },

    dispose() {
      disposed = true;
      for (const sessionID of [...inFlight.keys()]) abortRound(sessionID, "the plugin was unloaded");
      for (const sessionID of [...pendingNotices.keys()]) dropNotice(sessionID, "the plugin copy was disposed");
    },
  };
}
