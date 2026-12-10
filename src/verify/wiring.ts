/**
 * The impure corner of Layer 2.
 *
 * Together with tree.ts this owns verification I/O. The gate, the DoD schema, the
 * deterministic checks and the grader protocol all take their side effects as
 * injected deps. This module is where those deps are actually built out of a
 * child_process, a filesystem and an opencode client, so the impurity lives in
 * one named place instead of spread through the plugin factory.
 *
 * Config is read through a getter rather than captured. `cfg` in index.ts is a
 * `let` that is reassigned whenever a command reloads it, so a snapshot taken
 * at construction would leave the grader pinned to the models and enforcement
 * settings that were active when the plugin loaded, and `/preset` would
 * silently stop applying to graded work.
 */
import { createHash } from "node:crypto";
import type { ChildSessionRunner } from "../compat/child-session";
import { completionIdentity, observeV2, type ServiceIdentity, type V2Observations } from "../compat/v2-observations";
import { serviceObservation, type ServiceObservation } from "../executor/observations";
import { access, readdir, readFile as fsReadFile, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createBatchCoordinator, type BatchCoordinatorOptions, type BatchPlanner } from "./batch";
import {
  createDeadline,
  createDirectTestsPassHook,
  createMutexRegistry,
  createScopeOpener,
  DEFAULT_ALLOWLIST,
  isCommandAllowed,
  RECHECK_MIN_REMAINING_MS,
  resolveRepoCommand,
  type OwnedDeadline,
} from "./deterministic";
import { parseVerifyDirectives, type VerifyDirectives } from "./directives";
import {
  ABANDONED_REASON,
  ABSENT_DIGEST as PENDING_ABSENT_DIGEST,
  buildDeferredFooter,
  DISPOSED_REASON,
  buildLineageCaveat,
  createBackgroundQueue,
  createPendingRegistry,
  driftedPaths,
  EXPIRED_HANDLE_TEXT,
  MAX_HANDLES_PER_CALL,
  MAX_STORED_CHANGED_FILES,
  neutralizeDirectives,
  normalizeHandle,
  sanitizeDescription,
  unattributedRisk,
  UNKNOWN_HANDLE_TEXT,
  VERIFYING_ELSEWHERE_TEXT,
  VERIFYING_GRACE_MS,
  type BackgroundOutcome,
  type BackgroundQueue,
  type BackgroundQueueOptions,
  type FileDigests,
  type PendingEntry,
  type PendingRegistry,
  type PendingRegistryOptions,
  type SettledVerification,
  type VerificationResult,
} from "./pending";
import { assessRisk, FULL_SCOPE_PLAN, type FullScopePlan, type RiskAssessment } from "./risk";
import { getActiveTiers } from "../router/protocol";
import { createHealthResolver, type HealthResolver } from "../router/health";
import { resolveBaseDir } from "./paths";
import { DEFAULT_IDLE_TTL_MS } from "../router/idle-sweep";
import { gitExecutable, hardeningArgs, workRootGuards } from "../router/git-tools";
import {
  buildAcceptedSuffix,
  buildForcingNote,
  canonicalPath,
  isUnattributedWriter,
  tierModel,
  toolLabel,
  type ChangedFile,
  type createChangedFileStore,
  type DispatchCaptureDeps,
  type TreeSnapshot,
} from "./dispatch";
import { runArgv, runShell } from "./exec";
import { fileMtimeMs, listIgnoredModules, snapshotTree } from "./tree";
import {
  admissionFromData,
  crossLinkAliases,
  dependencyTargets,
  discoverConsumers,
  linkedTargets,
  planPerimeter,
  type ConsumerDiscovery,
  type DependencyTargets,
} from "./perimeter";
import { PERIMETER_MAX } from "./perimeter";
import { defaultExternalLinks, pinTarget, type LinkPin } from "./pin";
import { depthBelow, gitTopOf, perimeterKey } from "./git-top";
import type { DispatchPerimeter, PerimeterEntry } from "./dispatch";
import { AFTER_RESTART_WINDOW, branchSwitched, branchSwitchReason, branchUnconfirmedReason, treeMove, treeMoveReason } from "./branch";
import { readHead, readHeadState, readReflogWindow, type HeadState, type ReflogEntry } from "./head";
import { captureReference, DEFAULT_CAPTURE_TIMEOUT_MS, gcStaleReferences, keepReferences, nodeReferenceFs, REF_DIR_PATTERN, serializedReferenceLinks, type DispatchReference } from "./reference";
import { HEAD_LOST_REASON, PERIMETER_LOST_REASON, type PendingRecord } from "./pending";
import type { PluginLogger } from "../router/logger";
import { REFERENCE_NONE } from "./baseline";
import { scrubText } from "../guard/scrub";
import { displaySafe } from "../routing/roles/read-set";
import type { DoD } from "./dod";
import type { ArgvSeam, CheckPlacement, Deadline, ExecOptions, ExecResult as SeamResult, ExecSeam, ProcessJournal, ReferenceState, TestsPassHook, Verdict } from "./types";
import { planScopedRun, planStaticScoping, type ChangedPath, type RunnerFs, type StaticScoping, type StaticScopingInput, type TestSearchSeam } from "./runner";
import {
  DEFAULT_GATE_BUDGET_MS,
  graderTimeoutMs,
  RouterTimeoutError,
  withTimeout,
} from "./timeout";
import { resolveCandidates, resolveRolesRouting, resolveVerifyBudget, type RouterConfig, type VerifyBudget } from "../router/config";
import { accept, gateResult, PERIMETER_UNPLANNED, perimeterChangeReasons, unverifiableGateResult, type GateDeps, type GateResult, type PerimeterObservation, type PerimeterRoot } from "./gate";
// The grader request shape is owned by checker.ts, which builds it. Re-exported
// here because this module is where it is consumed, and because keeping a
// second local copy is exactly how `cwd` got dropped: the checker set it, the
// wiring's narrower structural type silently discarded it, and the grader ran
// against the router's directory while claiming to check the producer's.
import type { GraderRequest } from "./checker";
import { isIncompleteVerdict } from "./checker";
import type { BudgetSnapshot } from "../guard/enforce";
export type { GraderRequest };

/**
 * Upper bound on the disposal memo. Far above the number of child sessions any
 * one delegation can have in flight, and small enough that the memo can never
 * become a meaningful retention for a long-lived plugin instance.
 */
export const DISPOSED_MEMO_MAX = 512;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Join the text parts of an opencode prompt response. Tolerant of a missing or
 * malformed body by design: every call site is fail-closed, and an empty string
 * reads downstream as "the grader said nothing", which is not a pass.
 */
export function extractAssistantText(res: any): string {
  const parts: any[] = res?.data?.parts ?? [];
  return parts
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

function isValidHttpStatus(status: unknown): status is number {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
}

function graderPromptResponseError(res: unknown): Error | undefined {
  if (typeof res !== "object" || res === null) return undefined;
  const envelope = res as {
    error?: unknown;
    data?: { info?: { error?: unknown } };
    response?: { status?: unknown };
  };
  const error = envelope.data?.info?.error ?? envelope.error;
  const responseStatus = envelope.response?.status;
  const validStatus = isValidHttpStatus(responseStatus);
  const malformedStatus = responseStatus !== undefined && !validStatus;
  const httpStatus = validStatus && responseStatus >= 400
    ? responseStatus : undefined;
  if (error == null && httpStatus === undefined && !malformedStatus) return undefined;
  const detail = typeof error === "object" && error !== null ? error as {
    data?: { statusCode?: unknown };
  } : undefined;
  const nestedStatus = detail?.data?.statusCode;
  const status = httpStatus ?? (isValidHttpStatus(nestedStatus) ? nestedStatus : undefined);
  return new Error(`grader prompt failed${status === undefined ? "" : ` (${status})`}: SDK error`);
}

/** P0 (deterministic.ts header, T2): what a gate needs from its dispatch. */
export interface PreparedVerification {
  /** v2 diagnostics only; never contributes to the verdict. */
  service?: ServiceObservation;
  /** Plan-task identity for v2 grader-dispatch failure logs, including when observations are off. */
  graderDispatchLabel?: string;
  /**
   * Recovery-R1-m2 (#190): buildGateDeps links each grader dispatch to the gate's deadline (`dispatchGrader`'s `cancel`), so
   * a cut or timed-out gate also cancels a grader still starting. Plan-task gates opt in; v2 host runner only (the v1
   * `client.session` path ignores it).
   */
  cancelGradersWithDeadline?: true;
  /**
   * The producer's changed files: the tool-observed paths of every attempt judged against this
   * dispatch (QA-2.1-1), the paths the current snapshot added since dispatch, and the paths dirty
   * or untracked at dispatch whose content digest changed or which left the listing (QA-2.1-2);
   * each with the snapshot's status letters and rename source when the snapshot lists it.
   */
  changedFiles: ChangedFile[];
  changeBaseline: "available" | "unavailable";
  /** Settled: the dispatch reference, or why there is none. */
  reference: ReferenceState;
  /** The current tree snapshot (materialize's drift check); undefined when unavailable. */
  snapshot: TreeSnapshot | undefined;
  /**
   * QA-3.1-2: other dispatches in the same git tree that were live during this dispatch's window
   * (the change set holds their edits too). Absent or 0: none.
   */
  concurrentDispatches?: number;
  /** QA-3.1-3: the tool whose call discarded the dispatch snapshot, which left the change set unavailable. */
  contaminatedBy?: string;
  /**
   * QA-2.1-11 (phase 2.1, v2 only): the producer's session. Its own tree leases are still held while its gate runs, so the
   * gate's lease wait leaves them out. Absent or "": none known.
   */
  producerSessionID?: string;
  /**
   * I7 (P0.2, S9/S12): the gate's unverifiable reason when the working tree switched branch (branch.ts); absent: no switch
   * seen. The artefact builders hand it to the gate (Artefact.branchSwitch), which then refuses on either verifier.
   */
  branchSwitch?: string;
  /** The cheap head state read at the gate (observeChange); absent when it was not read. The deferred finish registers it. */
  head?: HeadState;
  /**
   * I5 (P0.3, S1/S3/S10): tools the producer lineage ran whose writes the router cannot observe (store.delta); the artefact
   * builders hand them to the gate (Artefact.unattributedWriters). Absent or empty: none.
   */
  unattributedWriters?: string[];
  /**
   * Cross-repo P1.8 (I4, I8): the perimeter P observed at the gate (observeChange); the artefact builders hand it to the gate
   * (Artefact.perimeter). Absent: the dispatch has no perimeter.
   */
  perimeter?: PerimeterObservation;
  /**
   * Cross-repo P3a (D23 as amended 2026-10-12, QA C1): when the dispatch began (DispatchStart.dispatchedAt; for a deferred
   * verification, the entry's original dispatchedAt, never the router_verify time). buildGateDeps hands it to the gate
   * (DeterministicDeps.dispatchStartedAt): only W's ignored modules modified since are cross-link inputs. Absent: none are.
   */
  dispatchStartedAt?: number;
  /**
   * #189 R2-pre-2 (v2 plan tasks only): the attempt's process journal. With it, buildGateDeps records every root its check
   * seams spawn (ExecOptions.onSpawn/onSettle), so a restart can end the trees a dead server left running. Absent (v1,
   * dispatches): the seams are the plain ones.
   */
  processJournal?: ProcessJournal;
}

/** #189 R2-pre-2: the spawn hooks of `opts`, forwarded only when set (the plain seams pass nothing new). */
function spawnHooksOf(opts: ExecOptions | undefined): Pick<ExecOptions, "onSpawn" | "onExit" | "onSettle"> {
  return {
    ...(opts?.onSpawn === undefined ? {} : { onSpawn: opts.onSpawn }),
    ...(opts?.onExit === undefined ? {} : { onExit: opts.onExit }),
    ...(opts?.onSettle === undefined ? {} : { onSettle: opts.onSettle }),
  };
}

/**
 * #189 R2-pre-2: `opts` with spawn hooks that record each root in `journal` under `command` (text its command line
 * contains), after any hooks `opts` already carries. A throwing hook never stops the other.
 */
export function journaledOptions(opts: ExecOptions | undefined, journal: ProcessJournal, command: string): ExecOptions {
  const outer = spawnHooksOf(opts);
  return {
    ...opts,
    onSpawn: (root) => {
      try { outer.onSpawn?.(root); } catch { /* the journal still records the root */ }
      journal.spawned(root, command);
    },
    onExit: (root, exitedAtMs) => {
      try { outer.onExit?.(root, exitedAtMs); } catch { /* the journal still records the exit */ }
      journal.exited(root, exitedAtMs);
    },
    onSettle: (root) => {
      try { outer.onSettle?.(root); } catch { /* the journal still drops the root */ }
      journal.settled(root);
    },
  };
}

/**
 * QA-3.1-2: appended to a rejection that lists introduced failures when other delegations were live in
 * the same working tree during the dispatch: the tree delta is not partitioned between them.
 */
export function concurrentDispatchesCaveat(count: number): string {
  return `other delegations ran in this working tree concurrently (${count}); introduced failures may come from their edits`;
}

/** QA-3.1-3: an unverifiable verdict whose change baseline a tool call discarded names that tool. */
export function contaminatedBaselineCaveat(tool: string): string {
  return `the dispatch-time change baseline was discarded: tool "${toolLabel(tool)}" ran in an overlapping directory before it resolved`;
}

/**
 * QA-3.1-2 / QA-3.1-3: router caveats from the dispatch's own context, on a gate result. A fail that
 * lists introduced failures gains concurrentDispatchesCaveat when other dispatches overlapped it; an
 * unverifiable verdict gains contaminatedBaselineCaveat (reasons and caveats) when a tool call
 * discarded its change baseline. The outcome and `accepted` never change. Pure; the text goes through
 * neutralizeDirectives like all router text.
 */
export function applyDispatchCaveats(
  res: GateResult,
  ctx: { readonly concurrentDispatches?: number; readonly contaminatedBy?: string },
): GateResult {
  const verdict = res.verdict;
  if (verdict.skipped === true) return res;
  const outcome = verdict.outcome ?? (verdict.pass ? "pass" : "fail");
  const concurrent = ctx.concurrentDispatches ?? 0;
  if (outcome === "fail" && concurrent > 0 && (verdict.failures?.introduced.length ?? 0) > 0) {
    return { ...res, verdict: { ...verdict, reasons: [...verdict.reasons, neutralizeDirectives(concurrentDispatchesCaveat(concurrent))] } };
  }
  if (outcome === "unverifiable" && ctx.contaminatedBy !== undefined) {
    const caveat = neutralizeDirectives(contaminatedBaselineCaveat(ctx.contaminatedBy));
    return { ...res, verdict: { ...verdict, reasons: [...verdict.reasons, caveat], caveats: [...(verdict.caveats ?? []), caveat] } };
  }
  return res;
}

/**
 * QA-3.1-3: single flight for the dispatch-time snapshot and capture. Each dispatch spawns 7 git
 * processes for its snapshot and 8 for its capture; 20 parallel dispatches spawned 300, and on
 * Windows each then took 130-560 ms instead of ~60 ms (p50 2.9 s per dispatch).
 *
 * Requests with one key share one run, but a run is only ever shared by requests made BEFORE it
 * started: a request that arrives while a run is in flight waits for the next run, which starts when
 * the current one settled and serves every request that arrived meanwhile. A shared result is so
 * always taken after each sharer's request began, as its own run would have been. A request's signal
 * ends only its own wait (undefined); a started run is aborted once every sharer has left, and a
 * queued run nobody waits for any more never starts. The returned function never rejects.
 *
 * QA-3.1-24: a started run whose last sharer left is also detached from its lane, so a run that
 * ignores its abort (snapshotTree's lstat/readlink/realpath take no signal) cannot hold every later
 * request with its key. Known limit: a request that arrives just after a run started waits for that
 * run and then its own, while its timeout counts from its own request; when one snapshot or capture
 * takes longer than half of the caller's timeout (baselineTimeoutMs, default 15 s), such an early
 * arrival can time out before its own run ends. That fails closed: no change baseline, reference
 * none, verdict unverifiable.
 */
export function createSharedFlight<T>(): (
  key: string,
  run: (signal: AbortSignal) => Promise<T | undefined>,
  signal: AbortSignal,
) => Promise<T | undefined> {
  interface Flight {
    readonly controller: AbortController;
    readonly result: Promise<T | undefined>;
    readonly start: () => void;
    sharers: number;
    started: boolean;
  }
  interface Lane {
    running?: Flight;
    next?: Flight;
  }
  const lanes = new Map<string, Lane>();
  const makeFlight = (run: (signal: AbortSignal) => Promise<T | undefined>): Flight => {
    const controller = new AbortController();
    let settle = (_value: T | undefined): void => undefined;
    const result = new Promise<T | undefined>(ok => {
      settle = ok;
    });
    const flight: Flight = {
      controller,
      result,
      // Synchronous: the run's own start-up (the first git spawn) happens inside the call that
      // starts it, so a VERIFY_WAIT counted from the dispatch's start covers it (ab81633).
      start: () => {
        flight.started = true;
        let running: Promise<T | undefined>;
        try {
          running = run(controller.signal);
        } catch {
          running = Promise.resolve(undefined);
        }
        running.then(settle, () => settle(undefined));
      },
      sharers: 0,
      started: false,
    };
    return flight;
  };
  // The lane's running flight is done with (settled, or detached by its last sharer): start the
  // queued one, or retire an idle lane.
  const advance = (key: string, lane: Lane): void => {
    lane.running = undefined;
    const next = lane.next;
    lane.next = undefined;
    if (next !== undefined) launch(key, lane, next);
    else if (lanes.get(key) === lane) lanes.delete(key);
  };
  const launch = (key: string, lane: Lane, flight: Flight): void => {
    lane.running = flight;
    flight.start();
    void flight.result.then(() => {
      // QA-3.1-24: a flight its last sharer detached no longer owns the lane.
      if (lane.running === flight) advance(key, lane);
    });
  };
  return (key, run, signal) => {
    if (signal.aborted) return Promise.resolve(undefined);
    let lane = lanes.get(key);
    if (lane === undefined) {
      lane = {};
      lanes.set(key, lane);
    }
    let flight: Flight;
    if (lane.next !== undefined) flight = lane.next;
    else if (lane.running !== undefined) flight = lane.next = makeFlight(run);
    else {
      flight = makeFlight(run);
      launch(key, lane, flight);
    }
    flight.sharers += 1;
    const owner = lane;
    return new Promise<T | undefined>(settle => {
      const onAbort = (): void => {
        flight.sharers -= 1;
        if (flight.sharers === 0) {
          // Nobody waits for it any more: stop a started run; never start a queued one.
          if (flight.started) {
            flight.controller.abort();
            // QA-3.1-24: a run that ignores its abort must not hold the lane until it settles.
            // Detach it, so the queued run (whose sharers all asked after it started) goes now.
            if (owner.running === flight) advance(key, owner);
          } else if (owner.next === flight) owner.next = undefined;
        }
        settle(undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void flight.result.then(value => {
        signal.removeEventListener("abort", onAbort);
        settle(value);
      });
    });
  };
}

/**
 * QA-2.1-11: the start-up reference GC runs this long after plugin start, so the start itself never
 * holds the project directory with a git child process.
 */
export const REFERENCE_GC_START_DELAY_MS = 45_000;
/** How long the gate-time tree snapshot may take (bounded further by a gate deadline). */
export const GRADE_SNAPSHOT_TIMEOUT_MS = 10_000;
/** T3: each git test search, bounded further by a gate deadline. */
export const TEST_SEARCH_TIMEOUT_MS = 10_000;
/** QA-2.1-12: the `git diff <dispatch head> HEAD` of a gate whose HEAD moved, bounded further by a gate deadline. */
export const COMMIT_DIFF_TIMEOUT_MS = 10_000;
/**
 * QA-2.2-21: the effective batch window is at most gateBudgetMs / this. config.ts accepts any
 * batchWindowMs up to the timer limit, and a window close to the gate budget would spend most of
 * it waiting (batch.ts W3 still keeps each member's recheck reserve).
 */
export const BATCH_WINDOW_BUDGET_DIVISOR = 10;

/** QA-2.2-21: batchWindowMs, capped at a tenth of the gate budget; <= 0 disables batching. */
export function effectiveBatchWindowMs(budget: Pick<VerifyBudget, "batchWindowMs" | "gateBudgetMs">): number {
  return Math.min(budget.batchWindowMs, Math.floor(budget.gateBudgetMs / BATCH_WINDOW_BUDGET_DIVISOR));
}

// -----------------------------------------------------------------------------------------------
// 2.4.2 deferred verification (plan Phase 2.4, sections 1.5-14..17; pending.ts R3, R10, R11)
// -----------------------------------------------------------------------------------------------

/**
 * phase-2.4.md gather item 11: the bound on a deferred finish (tree snapshot, commit diff, static
 * scoping). On expiry the change set is "unavailable" and the risk is unattributedRisk(), never [].
 */
export const DEFERRED_FINISH_MS = 2_000;
/** Upper bound on remembered native `task` dispatch starts (before hook -> after hook). */
export const DISPATCH_STARTS_MAX = 1_024;
/** Drift digests read at most this many bytes in total (tree.ts MAX_DIGEST_BYTES); beyond it: no digests. */
export const DRIFT_DIGEST_MAX_BYTES = 64 * 1024 * 1024;
/** Static scoping could not finish inside DEFERRED_FINISH_MS: counted as impossible (conservative). */
export const STATIC_SCOPING_UNFINISHED_REASON = "static scoping did not finish within the deferred-finish bound";
/** Section 1.4 pendingTtlMs default, used when the config cannot be read at plugin start. */
export const DEFAULT_PENDING_TTL_MS = 3_600_000;

/**
 * QA-2.1-27: the resolved `enforcement.verify.pendingTtlMs` at plugin start, as the pending registry reads it
 * (`createVerificationWiring`); the section 1.4 default when the config cannot be read. The v2 pending journal
 * compacts and reloads with it. Never throws.
 */
export function resolvePendingTtlMs(config: RouterConfig): number {
  try {
    return resolveVerifyBudget(config).pendingTtlMs;
  } catch (err) {
    void err; // plugin start never fails on config: the default bound, as the pending registry falls back
    return DEFAULT_PENDING_TTL_MS;
  }
}
/**
 * QA-2.4-9: the capture wait when the config cannot be read: section 1.4's captureWaitMs default
 * (5000 ms), clamped to the default baselineTimeoutMs (DEFAULT_CAPTURE_TIMEOUT_MS), as config.ts does.
 */
export const FALLBACK_CAPTURE_WAIT_MS = Math.min(5_000, DEFAULT_CAPTURE_TIMEOUT_MS);

/** What the orchestrator asked for at dispatch (directives.ts, parsed from its own prompt only). */
export interface DispatchStart {
  readonly directives: VerifyDirectives;
  /**
   * Clock value when the dispatch started (pending.ts R3 dispatchedAt, R11 lineage). Cross-repo P3a (D23 as amended 2026-10-12,
   * QA C1): also the gate's `DeterministicDeps.dispatchStartedAt`, the `since` of W's ignored-module listing, on the synchronous
   * and the deferred path alike (the deferred entry keeps this value, never the router_verify time).
   */
  readonly dispatchedAt: number;
}

/** What a deferred producer's return hands to finishDeferred (pending.ts R3). */
export interface DeferredFinishInput {
  readonly dispatchID: string;
  /** The session that called `task` / `delegate`; never the producer. */
  readonly orchestratorSessionID: string;
  readonly producerSessionID: string;
  /** As received; canonicalised here (canonicalTier, 1.6 handoff item 8). */
  readonly producerTier: string;
  readonly description: string;
  readonly cwd: string | undefined;
  readonly dod: DoD;
  readonly dispatchedAt: number;
  /**
   * #84 P2.1 (handoff 24, R7): the producer's guard budget state captured when its task returned (enforce.ts captureBudget with
   * sessions.ts readCapReached). A later `router_verify` judges THIS snapshot, never the live state at verification time. Absent:
   * the gate reads it live, as before.
   */
  readonly budget?: BudgetSnapshot;
  /**
   * #84 P3.3 DF2-F1 (fix-1 review nit): the role dispatch's verification root (the gate's `Delegation.workRoot`). `router_verify`
   * hands it to its gate, which then re-checks the stored cwd's containment and gives the role's hints. Absent (tier dispatches):
   * the gate runs as before (I1).
   */
  readonly workRoot?: string;
  /**
   * Phase 2.1.4.b (v2 only): the change set captured at child end by `captureDelta`. A background completion
   * registers THIS set, not the tree as it stands when the completion processor finally runs. Absent: the
   * foreground path, which reads the store at return time as before.
   */
  readonly delta?: import("./dispatch").DispatchDelta;
  /**
   * Cross-repo I2 (P2.3): where the change capture observes a role dispatch (its work root W). Absent: `cwd`, as before.
   * Only the observation uses it; the registration keeps `cwd`, the base the checks run in (F5).
   */
  readonly captureRoot?: string;
  /**
   * Cross-repo P2e: the DoD's per-check placements (index-aligned with `dod.checks`), as the dispatch resolved them. Only the
   * static scoping plan and the no-change shortcut read them. Absent: every check runs at `cwd` and in its default scope.
   */
  readonly placements?: readonly (CheckPlacement | undefined)[];
  /** Cross-repo P2e: the dispatch runs the full scope (the whole suite), so an empty change set still spawns the suite. */
  readonly fullScope?: boolean;
}

/** Upper bound on the reload wait before the start-time reference GC scans (phase 2.1 section 2.4). */
export const REFERENCE_RELOAD_WAIT_MS = 10_000;

/** Phase 2.1.5: the live wirings of this process; each can abort its background-queue run (QA-2.4-5 path). */
const liveWirings = new Set<{ preempt(): Promise<void> }>();

/**
 * Aborts the in-flight background-queue verification run of every live wiring and resolves once each has
 * settled. Held required runs are not touched: a parent waits on them. Never rejects.
 */
export async function preemptBackgroundVerification(): Promise<void> {
  await Promise.all([...liveWirings].map(w => w.preempt().then(() => undefined, () => undefined)));
}

/** Deferred budget snapshots kept for `router_verify` (by handle; oldest dropped first, like the pending registry's bound). */
export const MAX_DEFERRED_BUDGETS = 1000;

/**
 * What finishDeferred decided. `deferred: false` means the delegation is NOT deferred and the
 * caller runs today's required gate on it (QA-2.4-4, QA-2.4-10): the dispatch record is left in the
 * store for that gate. Deferred or background verification is never weaker than that gate.
 */
export type DeferredFinish =
  | {
      readonly deferred: true;
      /** The section 1.5-16 footer, naming the handle. */
      readonly footer: string;
      readonly handle: string;
      readonly risk: RiskAssessment;
    }
  | {
      readonly deferred: false;
      /**
       * "unregistered": the registry refused the entry (registry-full, handle-collision,
       * invalid-input); "no-change": an attributed empty change set of a testsPass-only DoD, which
       * the required gate passes with no process (section 1.5-6; QA-G-1: any other DoD is deferred
       * with the empty set instead, noChangeGateSpawnsNothing); "error": the finish itself failed;
       * "branch-switched" (I7, P0.2): the working tree switched branch during the dispatch, so no handle is issued that could
       * verify the other branch later; the required gate refuses it at once (its observeChange sees the same switch);
       * "cross-repo" (P1.8, P2e.5 X7): the dispatch's perimeter, observed at return, cannot be frozen for a later handle: a
       * repository of it changed while an unattributable writer ran (I4), or a linked repository could not be observed within
       * the deferral bound; the required gate verifies it at once.
       */
      readonly reason: "unregistered" | "no-change" | "error" | "branch-switched" | "cross-repo";
      readonly detail: string;
    };

/** What R11 lineage needs from a required gate's dispatch. */
export interface LineageContext {
  readonly orchestratorSessionID: string;
  /** Git top-level of the gate-time snapshot (TreeSnapshot.root); undefined -> no lineage either way. */
  readonly root: string | undefined;
  readonly dispatchID: string;
  readonly dispatchedAt: number;
  /** When the producer returned: the landedAt of a rejection recorded now. */
  readonly returnedAt: number;
  readonly strictUnverifiable: boolean | undefined;
}

/** 1.6 handoff item 8: the canonical tier id is lowercase and trimmed. */
export function canonicalTier(tier: string): string {
  return tier.trim().toLowerCase();
}

/**
 * The text directives are parsed from: the orchestrator-authored `prompt` argument, or its
 * `description` when the prompt is blank (the prompt-repair hook copies it in that case). Never a
 * tool result or a subagent's text (directives.ts SECURITY).
 */
export function dispatchDirectiveText(prompt: string | undefined, description: string | undefined): string {
  return prompt !== undefined && prompt.trim() !== "" ? prompt : (description ?? "");
}

/** A DoD whose deferral section 1.5-14/16 governs: it carries a testsPass check. */
export function hasTestsPass(dod: DoD): boolean {
  return dod.checks.some(c => c.kind === "testsPass");
}

/**
 * QA-G-1: whether the required gate passes an attributed empty change set of this DoD with no
 * process and no grader: every check is testsPass (its "no changed files" pass, section 1.5-6) and
 * there is no criterion. Only such a delegation takes finishDeferred's "no-change" answer
 * (QA-2.4-10); any other deferred DoD is registered with the empty change set instead, so its
 * build, lint, run, file and criteria checks run on router_verify, never synchronously.
 *
 * Cross-repo P2e (F13): a full scope runs the whole suite even with no changed file
 * (deterministic.ts), so the gate spawns it: false when `fullScope` is set and the DoD has a
 * testsPass or lintClean check, or when such a check's placement has `scope === "full"`. Without
 * `opts`: as before.
 */
export function noChangeGateSpawnsNothing(
  dod: DoD,
  opts?: { readonly placements?: readonly (CheckPlacement | undefined)[] | undefined; readonly fullScope?: boolean | undefined },
): boolean {
  const scoped = (kind: DoD["checks"][number]["kind"]): boolean => kind === "testsPass" || kind === "lintClean";
  if (opts?.fullScope === true && dod.checks.some(c => scoped(c.kind))) return false;
  if (opts?.placements !== undefined && dod.checks.some((c, i) => scoped(c.kind) && opts.placements?.[i]?.scope === "full")) return false;
  return dod.checks.length > 0 && dod.checks.every(c => c.kind === "testsPass") && dod.criteria.length === 0;
}

/**
 * pending.ts R3 `digests`: sha256 hex of each path's bytes, ABSENT_DIGEST for a missing path.
 * fs reads only. Undefined (no drift claim either way) when a path is not a regular file or cannot
 * be read, or when the set exceeds MAX_STORED_CHANGED_FILES paths or DRIFT_DIGEST_MAX_BYTES bytes.
 * Never rejects. 2.4.3 computes the "after" side with the same function.
 */
export async function digestFiles(paths: readonly string[]): Promise<FileDigests | undefined> {
  if (paths.length > MAX_STORED_CHANGED_FILES) return undefined;
  const out = new Map<string, string>();
  let total = 0;
  for (const path of paths) {
    try {
      const info = await stat(path);
      if (!info.isFile()) return undefined;
      total += info.size;
      if (total > DRIFT_DIGEST_MAX_BYTES) return undefined;
      out.set(path, createHash("sha256").update(await fsReadFile(path)).digest("hex"));
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") {
        out.set(path, PENDING_ABSENT_DIGEST);
        continue;
      }
      return undefined;
    }
  }
  return out;
}

// -----------------------------------------------------------------------------------------------
// 2.4.3a router_verify (plan section 1.5-18; pending.ts R2, R4, R6, R8, R9, R11)
// -----------------------------------------------------------------------------------------------

/** What one router_verify call asks for (index.ts builds it with parseRouterVerifyArgs). */
export type VerifyTarget =
  | { readonly kind: "handles"; readonly handles: readonly unknown[] }
  | { readonly kind: "pending" };

/** One line of a router_verify report, in the order the handles were named. */
export type HandleReport =
  | {
      readonly kind: "verdict";
      readonly handle: string;
      readonly description: string;
      readonly producerTier: string;
      /** "run": judged by this call; "joined": another call's run; "cached": settled earlier, nothing ran. */
      readonly via: "run" | "joined" | "cached";
      readonly result: SettledVerification;
    }
  /** Malformed, never issued, or issued to another session (R6): nothing distinguishes them. */
  | { readonly kind: "unknown"; readonly input: string }
  | { readonly kind: "expired"; readonly handle: string }
  /** Joined another call's run, which outlived this call's deadline (R8). */
  | { readonly kind: "elsewhere"; readonly handle: string; readonly description: string }
  /**
   * QA-2.1-9 (phase 2.1): a held background result; its own gate posts the verdict to the session, so nothing ran here.
   * No `description` for a handle that is reserved but not yet registered (the child is still running): nothing is stored yet.
   */
  | { readonly kind: "held"; readonly handle: string; readonly description?: string }
  /** The call carried no session id, so no handle can be resolved (R6). `input` is the handle, or "pending: true". */
  | { readonly kind: "no-session"; readonly input: string };

export interface VerifyReport {
  readonly items: readonly HandleReport[];
  /** Distinct handles beyond MAX_HANDLES_PER_CALL: reported, never run (R2). */
  readonly excess: number;
  readonly text: string;
}

export const ROUTER_VERIFY_ARGS_TEXT =
  "[router] router_verify: pass exactly one of `handles` (a non-empty list of vrf_ handles) or `pending: true`; nothing was run.";
export const ROUTER_VERIFY_NO_PENDING_TEXT = "[router] router_verify: no unverified delegations in this session; nothing was run.";
/** R6: handles and the pending list are scoped by the calling session; a call without one can resolve nothing. */
export const NO_SESSION_TEXT =
  "no session: this call carries no session id, so no handle can be resolved; nothing was run, and retrying will not change the answer";
export const ROUTER_VERIFY_NO_RETRY_TEXT = "[router] Nothing was retried or escalated; whether to re-dispatch is your call.";
/** Section 1.5-18. The run always uses the current tree. */
export const DRIFT_NOTICE = "tree drifted since delegation; verdict reflects current state";
/** No per-file proof either way (no stored or current digests): a pass is never kept then. */
export const DRIFT_UNCHECKED_NOTICE = "drift since delegation could not be checked; verdict reflects current state";
/**
 * Cross-repo P2e.4a (S11, OD-P2e-1 = UNVERIFIED): the caveat of a frozen link target that router_verify found changed, or could
 * not observe again, since the producer returned. A would-be pass then is unverifiable; a fail stays a fail with the caveat.
 */
export const LINK_DRIFT_CAVEAT = {
  changed: (name: string, root: string): string =>
    `the linked repository ${linkCaveatText(name)} at ${linkCaveatText(root)} changed since the producer returned; the checks ran against its new state`,
  unobserved: (name: string, root: string): string =>
    `the linked repository ${linkCaveatText(name)} at ${linkCaveatText(root)} could not be observed again since the producer returned`,
} as const;
/** Cross-repo P3 QA-1 M5: the longest repository text (a link's name or root) a router line quotes; past it, cut with "…". */
export const LINK_CAVEAT_TEXT_MAX = 256;
/**
 * Cross-repo P3 QA-1 M5: repository text (a link's name or root, read from a manifest or the file system) as a router line
 * quotes it: capped at LINK_CAVEAT_TEXT_MAX characters (never splitting a surrogate pair), then escaped.
 */
function linkCaveatText(text: string): string {
  let shown = text;
  if (shown.length > LINK_CAVEAT_TEXT_MAX) {
    let end = LINK_CAVEAT_TEXT_MAX - 1;
    const last = shown.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    shown = `${shown.slice(0, end)}…`;
  }
  return displaySafe(shown);
}
export const ROUTER_VERIFY_CANCELLED_REASON = "router_verify was cancelled before a verdict";
export const ROUTER_VERIFY_RELEASED_REASON = "the delegation's verification data was released";
/** QA-2.1-9: the line of a held background result named to router_verify (refused; its gate posts the verdict). */
export const HELD_RESULT_TEXT =
  "held background result: its own verification gate posts the verdict to this session when it settles; nothing was run.";
/** Drifted paths named per handle; the rest are counted. */
export const DRIFT_MAX_PATHS = 10;

/**
 * index.ts `router_verify` args. The SDK's arg root is an object shape (phase-2.4.md gather item
 * 1), so "exactly one of handles / pending" is checked here: both, neither, `pending` other than
 * true, and `handles` that is not a non-empty array are errors. Pure; never throws.
 */
export function parseRouterVerifyArgs(args: unknown): VerifyTarget | { readonly error: string } {
  const a = args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const hasHandles = a.handles !== undefined && a.handles !== null;
  const hasPending = a.pending !== undefined && a.pending !== null;
  if (hasHandles === hasPending) return { error: ROUTER_VERIFY_ARGS_TEXT };
  if (hasPending) return a.pending === true ? { kind: "pending" } : { error: ROUTER_VERIFY_ARGS_TEXT };
  if (!Array.isArray(a.handles) || a.handles.length === 0) return { error: ROUTER_VERIFY_ARGS_TEXT };
  return { kind: "handles", handles: a.handles };
}

/** A literal phrase inside a RegExp source. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * pending.ts R4: reasons that say nothing about the producer's work (slot busy, the deadline or an
 * abort, a timeout, an executor or coordinator error). Matched on 2.1/2.2's stable phrases
 * (deterministic.ts u6, u7, u13, u14, u16; batch.ts BATCH_REASONS; baseline.ts
 * REFERENCE_NONE.gateBudget) and this module's own. REFERENCE_NONE.failed ("failed or timed out" at
 * dispatch) is deliberately not matched: that reference cannot be recaptured, so it is terminal.
 *
 * QA-2.4-14: only where the ROUTER writes it: at the start of a reason, after at most one check-kind
 * word ("testsPass: ", "testsPass "). Producer-controlled text (failing test ids, "file > title")
 * only ever follows a router phrase ("introduced failures: ", "; observed failures: "), so a test
 * titled "verification slot busy" can never make a terminal verdict retryable.
 */
const TRANSIENT_REASON = new RegExp(
  "^(?:[A-Za-z]+:? )?(?:" +
    [
      "gate budget exhausted", // u7, u14 (deadline cut)
      "verification slot busy", // u14
      "timed out after \\d+ ?ms", // u13: "testsPass timed out after <n>ms: <command>"
      "check errored", // u16: "testsPass check errored: <reason>"
      "cannot attribute failures: the reference rerun timed out after \\d+ ?ms", // u6
      `(?:no reference: pre-existing failures cannot be told apart \\()?${escapeRegExp(REFERENCE_NONE.gateBudget)}`,
      "verification gate timed out after \\d+ ?ms",
      "verification coordinator (?:disposed|failed)",
      "verification batch (?:failed|ended without an outcome|produced no outcome)",
      "verification unavailable:",
      escapeRegExp(ABANDONED_REASON),
      escapeRegExp(DISPOSED_REASON),
      "router_verify was cancelled",
      // branch.ts branchUnconfirmedReason: the head state could not be read at router_verify; reading it again can settle it.
      // Not the "when the dispatch started" variant, nor a "switched"/"checked out or reset" reason: those are terminal.
      "cannot confirm the branch of [^\\r\\n]*?: the working tree could not be read at router_verify",
    ].join("|") +
    ")",
  "i",
);

/**
 * pending.ts R4 `retryable`: only an unverifiable (or skipped) verdict can be retryable, and only
 * when the call was cut (deadline, abort) or a reason is transient. A pass or a fail is a verdict on
 * the work and always terminal. Misclassification is never a false pass either way: a retryable
 * entry is re-run later, a terminal unverifiable is replayed.
 */
export function isRetryableVerdict(verdict: Verdict, cut: boolean): boolean {
  if (verdict.skipped === true) return true;
  const outcome = verdict.outcome ?? (verdict.pass ? "pass" : "fail");
  if (outcome !== "unverifiable") return false;
  if (cut) return true;
  return [...verdict.reasons, ...(verdict.caveats ?? [])].some(r => TRANSIENT_REASON.test(r));
}

function formatPaths(paths: readonly string[], base: string): string {
  const shown = paths.slice(0, DRIFT_MAX_PATHS).map(p => {
    const rel = relative(base, p);
    return sanitizeDescription(rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : p);
  });
  const rest = paths.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} (+${rest} more)` : shown.join(", ");
}

function indent(text: string): string {
  return text.split("\n").map(line => `  ${line}`).join("\n");
}

/**
 * Section 1.5-18 / R9: one block per handle, in call order. A judged handle carries the required
 * gate's own wording: buildAcceptedSuffix when accepted, buildForcingNote (with the next tier on a
 * fail) plus ROUTER_VERIFY_NO_RETRY_TEXT when not. A retryable result is "not judged" and the
 * delegation stays unverified. Pure.
 */
export function formatVerifyReport(
  items: readonly HandleReport[],
  excess: number,
  strictUnverifiable: boolean,
  cwdOf: (handle: string) => string | undefined = () => undefined,
): string {
  const blocks: string[] = [];
  for (const item of items) {
    if (item.kind === "unknown") {
      blocks.push(`- ${sanitizeDescription(item.input)} \u00b7 ${UNKNOWN_HANDLE_TEXT}`);
      continue;
    }
    if (item.kind === "expired") {
      blocks.push(`- ${item.handle} \u00b7 ${EXPIRED_HANDLE_TEXT}`);
      continue;
    }
    if (item.kind === "elsewhere") {
      blocks.push(`- ${item.handle} \u00b7 ${item.description} \u00b7 ${VERIFYING_ELSEWHERE_TEXT}`);
      continue;
    }
    if (item.kind === "no-session") {
      blocks.push(`- ${sanitizeDescription(item.input)} \u00b7 ${NO_SESSION_TEXT}`);
      continue;
    }
    if (item.kind === "held") {
      blocks.push(`- ${item.handle} \u00b7 ${item.description !== undefined ? `${item.description} \u00b7 ` : ""}${HELD_RESULT_TEXT}`);
      continue;
    }
    const { result } = item;
    const verdict = result.verdict;
    const via = item.via === "joined" ? " (joined a run already in progress)" : item.via === "cached" ? " (cached verdict; nothing was run)" : "";
    if (result.retryable) {
      const why = scrubText([...new Set([...(verdict.caveats ?? []), ...verdict.reasons])].join("; ") || "no verdict");
      blocks.push(
        `- ${item.handle} \u00b7 ${item.description} \u00b7 not judged${via}: ${why}\n` +
        "  [router] The delegation is still unverified; call `router_verify` again for a verdict.",
      );
      continue;
    }
    const judged = gateResult(verdict, "explicit", strictUnverifiable);
    const outcome = judged.verdict.outcome ?? "fail";
    const lines = [`- ${item.handle} \u00b7 ${item.description} \u00b7 ${outcome}${via}`];
    const base = cwdOf(item.handle) ?? "";
    if (result.driftedPaths !== undefined && result.driftedPaths.length > 0) {
      lines.push(indent(`[router] ${DRIFT_NOTICE} (changed after the producer returned: ${formatPaths(result.driftedPaths, base)})`));
    } else if ((verdict.caveats ?? []).includes(DRIFT_UNCHECKED_NOTICE)) {
      lines.push(indent(`[router] ${DRIFT_UNCHECKED_NOTICE}`));
    }
    if (judged.accepted) {
      // QA-DF1-30 (QA-3.1-21): a skipped check reads `⚠ UNVERIFIED`, never verified (a held trivial skip is stored as a pass).
      lines.push(indent(buildAcceptedSuffix(verdict.method, verdict.skipped === true ? undefined : judged.verdict.outcome, judged.verdict.caveats, verdict.notes).trim()));
    } else {
      lines.push(indent(scrubText(buildForcingNote(verdict.reasons, { producerTier: item.producerTier, nextTier: result.nextTier ?? null, incomplete: isIncompleteVerdict(verdict) }))));
      lines.push(indent(ROUTER_VERIFY_NO_RETRY_TEXT));
    }
    blocks.push(lines.join("\n"));
  }
  if (excess > 0) {
    blocks.push(`- ${excess} more handle(s) not run: at most ${MAX_HANDLES_PER_CALL} per call; call \`router_verify\` again with the rest.`);
  }
  // QA-2.4-6 (R9): reasons, caveats and notes quote producer-controlled text (failing test ids).
  // An orchestrator that quotes this report before its own `VERIFY:` must not change its mode.
  return neutralizeDirectives(
    [`[router] router_verify: one verdict per handle (${items.length}${excess > 0 ? ` of ${items.length + excess}` : ""}).`, ...blocks].join("\n"),
  );
}

/**
 * 2.4.5 (pending.ts R14): a background run's report as queue outcomes. Only this run's own verdict
 * ("run") is "judged"; a verdict another router_verify call produced or had cached, and a run that
 * call still owns ("elsewhere"), are "reported" (that caller has or gets it); unknown and expired
 * handles are "gone". Pure.
 */
export function backgroundOutcomes(items: readonly HandleReport[]): BackgroundOutcome[] {
  return items.map((item): BackgroundOutcome => {
    if (item.kind === "verdict") {
      return item.via === "run"
        ? { kind: "judged", handle: item.handle, description: item.description, result: item.result }
        : { kind: "reported", handle: item.handle };
    }
    if (item.kind === "elsewhere" || item.kind === "held") return { kind: "reported", handle: item.handle };
    return { kind: "gone", handle: item.kind === "unknown" || item.kind === "no-session" ? item.input : item.handle };
  });
}

/** QA-2.1-11: how often a lease wait that ignores the producer's own holder probes the tree again. */
const LEASE_WAIT_POLL_MS = 100;

/**
 * #191 (v2 only): whether a gate's check waits for the lease gate. A lease gate scoped to held results (`"held"`,
 * `routing.background.mode: "off"`) is waited for by the gate of a background finish only, so a foreground check keeps the
 * timing and result it had without one; unscoped, by every check. Pure.
 */
export function leaseWaitApplies(scope: "held" | undefined, backgroundFinish: boolean): boolean {
  return scope !== "held" || backgroundFinish;
}

/**
 * QA-2.1-11 (phase 2.1, v2 only): waits until no holder of `tree` other than the sessions in `exclude` edits it, or `deadlineMs`
 * passes. The producer's own leases stay until its completion is processed, after this gate, so waiting for them only delays
 * its own check. `waitTreeFree` waits for every other holder: with no excluded holder in the tree it is called as is (event
 * driven); otherwise it is used as a probe (deadline 0) and polled. Returns the holders that remain, excluded ones left out.
 */
export async function waitTreeFreeExcept(
  gate: Pick<import("../compat/background").LeaseGuard, "waitTreeFree">,
  tree: string,
  owner: { producer: string },
  exclude: ReadonlySet<string>,
  deadlineMs: number,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<{ waitedMs: number; holders: string[] }> {
  const started = now();
  for (;;) {
    const probe = await gate.waitTreeFree(tree, owner, 0, signal);
    const holders = probe.holders.filter(h => !exclude.has(h));
    const left = deadlineMs - (now() - started);
    if (holders.length === 0 || left <= 0 || signal.aborted) return { waitedMs: now() - started, holders };
    if (holders.length === probe.holders.length) {
      const wait = await gate.waitTreeFree(tree, owner, left, signal);
      return { waitedMs: now() - started, holders: wait.holders.filter(h => !exclude.has(h)) };
    }
    await new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      timer = setTimeout(done, Math.min(LEASE_WAIT_POLL_MS, left));
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

/** A never-rejecting wait for `promise` that ends with `fallback()` once `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, fallback: () => T): Promise<T> {
  if (signal.aborted) return Promise.resolve(fallback());
  return new Promise<T>(settle => {
    const onAbort = (): void => settle(fallback());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        settle(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        settle(fallback());
      },
    );
  });
}

function unverifiableVerdict(reason: string): Verdict {
  return { pass: false, outcome: "unverifiable", method: "none", reasons: [reason], caveats: [reason] };
}

/** Drift of one delegation's files since its producer returned (pending.ts R3 digests). */
type DriftCheck = { readonly kind: "none" } | { readonly kind: "drifted"; readonly paths: readonly string[] } | { readonly kind: "unchecked" };

/** A full object name (SHA-1 or SHA-256); anything else (e.g. an unborn HEAD) is an unknown head. */
const OBJECT_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * QA-2.1-12: parses `git diff --name-status -z -M` into absolute paths under `root`: one status
 * token, then one path, or two (source, destination) for a rename or copy. Undefined when malformed.
 */
export function parseNameStatusZ(out: string, root: string): ChangedFile[] | undefined {
  const tokens = out.split("\0");
  if (tokens[tokens.length - 1] === "") tokens.pop();
  const files: ChangedFile[] = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++];
    if (!/^[A-Z][0-9]*$/.test(status)) return undefined;
    const letter = status[0];
    if (letter === "R" || letter === "C") {
      const source = tokens[i++];
      const dest = tokens[i++];
      if (!source || !dest) return undefined;
      files.push({ path: resolve(root, dest), status: letter, previousPath: resolve(root, source) });
    } else {
      const path = tokens[i++];
      if (!path) return undefined;
      files.push({ path: resolve(root, path), status: letter });
    }
  }
  return files;
}
/** P5: the per-check timeout (DeterministicDeps.timeoutMs default). */
const CHECK_TIMEOUT_MS = 120_000;

export interface VerificationWiring {
  /**
   * Starts the dispatch's background work: the tree snapshot and, only for a DoD with an
   * allowlisted testsPass check and failureRecheck on, a git-only reference capture bounded by
   * baselineTimeoutMs. Resolves when both settled; never rejects. No test command runs (G6).
   */
  beginVerification(store: ReturnType<typeof createChangedFileStore>, id: string, cwd: string | undefined, dod: DoD): Promise<void>;
  /**
   * 2.1.5b: beginVerification, awaited for at most `waitMs` (2.4.2a: the dispatch's VERIFY_WAIT;
   * default captureWaitMs). The capture keeps running (up to baselineTimeoutMs) in the store after
   * a timeout; a timeout or error only means "no reference yet" and is logged. Never rejects.
   */
  beginVerificationBounded(
    store: ReturnType<typeof createChangedFileStore>,
    id: string,
    cwd: string | undefined,
    dod: DoD,
    waitMs?: number,
  ): Promise<void>;
  /**
   * 2.4.2a: parseVerifyDirectives over `text` with the config defaults (defaultVerify,
   * captureWaitMs, baselineTimeoutMs). `text` MUST be the orchestrator's own prompt
   * (dispatchDirectiveText). Unknown values are logged. Never throws: when the config cannot be
   * read, the mode is "required" (today's gate) and the wait FALLBACK_CAPTURE_WAIT_MS (QA-2.4-9).
   */
  resolveDirectives(text: string): VerifyDirectives;
  /**
   * 2.4.2a: resolveDirectives, then beginVerificationBounded for at most the directives' waitMs
   * (section 1.5-14: VERIFY_WAIT, 0 allowed), counted from this call, so the directive read and
   * the capture's synchronous start-up are inside it. `remember` keeps the start for takeDispatch
   * (the native `task` after hook). Never rejects.
   */
  startDispatch(
    store: ReturnType<typeof createChangedFileStore>,
    id: string,
    cwd: string | undefined,
    dod: DoD,
    text: string,
    remember: boolean,
  ): Promise<DispatchStart>;
  /**
   * 2.4.2b: the start remembered by startDispatch, forgotten on read. When none is remembered (the
   * before hook did not run, or the entry was swept), `text` is parsed again (same orchestrator
   * prompt) and dispatchedAt is now: a later dispatchedAt can only widen R11 lineage (fewer
   * passes), never narrow it.
   */
  takeDispatch(id: string, text: string): DispatchStart;
  /**
   * 2.4.2a: whether this delegation defers (section 1.5-16): mode "deferred", a testsPass check
   * in the DoD, and verification not disabled (`require: "never"`). Everything else is gated
   * exactly as before 2.4.
   * QA-2.4-10: only what the required gate would actually judge defers. `trivial` is the gate's own
   * input (the native path's dispatch-time classification; delegate passes none): the gate skips a
   * trivial dispatch whose DoD was inferred (gate.ts), so that one is not deferred and takes the
   * required path, with the same outcome. (An attributed empty change set of a testsPass-only DoD
   * is the other case; finishDeferred answers "no-change" for it. QA-G-1: a DoD with any other
   * check or a criterion stays deferred with that empty set.)
   */
  isDeferred(dod: DoD, directives: VerifyDirectives, trivial?: boolean): boolean;
  /** Phase 2.1: the directives a dispatch text resolves to, without starting or consuming a dispatch. */
  directivesFor(text: string): VerifyDirectives;
  /**
   * 2.4.2a: the deferred finish. No gate, no test command, no slot: a tree snapshot and the commit
   * diff (git only, as prepareVerification) under DEFERRED_FINISH_MS, the static scoping plan
   * (runner.ts: no spawn), the risk (pending.ts R10), the drift digests (fs reads, awaited inside
   * the same bound so the baseline predates the result, QA-2.4-8),
   * `pending.register`, and the section 1.5-16 footer. The dispatch's reference promise is
   * registered un-awaited, and the dispatch record is cleared only after it settles (clearing it
   * earlier would abort the capture). Never rejects. QA-2.4-4: when the registry refuses the entry
   * or the finish fails, the result is `deferred: false` and the caller runs the required gate on
   * the dispatch (whose record is then left in the store); there is no footer without a handle.
   */
  finishDeferred(store: ReturnType<typeof createChangedFileStore>, input: DeferredFinishInput): Promise<DeferredFinish>;
  /**
   * 2.4.2b/c, pending.ts R11 on a required gate's result:
   * - outcome "fail" with proven-introduced ids -> pending.recordRejection (label
   *   "dispatch <id>", landedAt = returnedAt); the result is returned unchanged;
   * - otherwise, proven pre-existing ids that an earlier rejection of the same session and root
   *   introduced (findLineage) -> the verdict becomes unverifiable with buildLineageCaveat; it
   *   stays accepted unless strictUnverifiable. It never creates a pass or a fail.
   * A verdict without `failures` (checker verdicts, a timed-out gate) and an unknown root are
   * returned unchanged and record nothing.
   */
  applyLineage(res: GateResult, ctx: LineageContext): GateResult;
  /**
   * 2.4.3a, section 1.5-18: router_verify for `sessionID` (the calling orchestrator; "" = none, so
   * every handle and `pending` is answered "no session"). Never rejects; never retries or escalates.
   * - Handles are normalized, deduped and capped at MAX_HANDLES_PER_CALL; `pending` is listOpen, so
   *   runs already in flight are joined (R8). Lookups are scoped by session (R6).
   * - ONE Deadline of gateBudgetMs per call, created before any preparation (section 1.5-13) and
   *   shared by every claimed handle, so their testsPass requests meet in one S5 window.
   * - Each claimed handle runs the required gate's path: its stored changed files, its stored
   *   reference (awaited under the deadline), a fresh tree snapshot, buildGateDeps + accept under
   *   withTimeout(deadline.remaining()). All preparations finish before any gate starts.
   * - R11 lineage can only turn a pass into unverifiable; drift (stored vs current digests) or
   *   unprovable drift never lets a pass stand (DRIFT_NOTICE / DRIFT_UNCHECKED_NOTICE).
   * - QA-2.4-1: judged in two phases. Every gate of the call returns, every terminal fail with
   *   proven-introduced ids is recorded in the R11 ledger, and only then are lineage, drift and the
   *   next tier applied to every result, so the handle order and the gates' finishing order never
   *   decide a verdict. A background run is one such call.
   * - claim.settle runs in a `finally`; a transient unverifiable (isRetryableVerdict) returns the
   *   entry to unverified. A fail carries buildForcingNote with the next tier, and nothing else.
   * `signal` (the tool call's abort) aborts the deadline. `background` (2.4.5, the background
   * queue's own runs only) runs the gates at low priority whatever `lowPriority` says; any other
   * call marks the handles it reported, so no late notice repeats a verdict the caller received.
   */
  verifyHandles(
    sessionID: string,
    target: VerifyTarget,
    options?: { readonly signal?: AbortSignal; readonly background?: boolean },
  ): Promise<VerifyReport>;
  /** 2.4.1: the plugin instance's pending registry (sweep, forgetSession, dispose are wired in index.ts). */
  pending: PendingRegistry;
  /**
   * 2.4.5 (pending.ts R14): the background queue, constructed only when `background` is true at
   * plugin start; undefined otherwise, and nothing then refers to one. The deferred finish feeds
   * it; index.ts reads its late notices in the system transform and forgets a deleted session.
   */
  background: BackgroundQueue | undefined;
  /**
   * 2.1.5b: the crash GC of stale reference dirs, fire-and-forget. QA-2.1-11: it runs `delayMs`
   * (default REFERENCE_GC_START_DELAY_MS) after the call, on an unref'd timer, so plugin start
   * never spawns a git process in the project directory (a process's cwd holds the directory on
   * Windows: EBUSY for whoever removes it). Returns a cancel function for plugin dispose: it
   * clears a pending timer and aborts the git calls of a GC in flight. Never throws.
   */
  startReferenceGc(delayMs?: number): () => void;
  /**
   * P0: the snapshot, the changed files and the settled reference, each bounded by `deadline` when given.
   * Cross-repo P3a (D23 as amended 2026-10-12, QA C1): `dispatchStartedAt` is the dispatch's start (DispatchStart.dispatchedAt),
   * carried as PreparedVerification.dispatchStartedAt; absent: W's ignored modules are never cross-link inputs.
   */
  prepareVerification(
    store: ReturnType<typeof createChangedFileStore>,
    id: string,
    childID: string,
    cwd?: string,
    deadline?: Deadline,
    dispatchStartedAt?: number,
    /** QA-SYNC1-3: the journaled dispatch-time head of a held entry restored after a restart (the store lost its own). */
    restoredHead?: HeadState,
    /** V2 completion diagnostics only; the caller supplies the parent rather than inferring it from the dispatch key. */
    parentSessionID?: string,
    /** V2 diagnostics only: lazily supply a non-dispatch source and its retained call id. */
    captureObservation?: () => { source: string; callID: string },
    serviceIdentity?: () => ServiceIdentity,
  ): Promise<PreparedVerification>;
  /** Session ids currently running a grader prompt, so hooks can skip them. */
  graderSessions: Set<string>;
  /** Stop a plugin-created child; v1 deletes it, a host runner owns v2 cleanup. Never throws. */
  disposeChildSession(sid: string): Promise<void>;
  /** Run one grader turn, parented to the caller's session when given. `model`: the model it was dispatched on (null = host default). */
  dispatchGrader(
    req: GraderRequest,
    parentSessionID?: string,
    inFlight?: Set<string>,
  ): Promise<{ sessionID: string; text: string; model?: string | null }>;
  /**
   * Deps for the acceptance gate; graders are parented to parentSessionID.
   *
   * `inFlight`, when supplied, receives the id of every grader session this
   * gate invocation currently has open, and loses it again the moment that
   * grader finishes. A caller enforcing a gate budget aborts THAT set — never
   * the wiring-global one, which belongs to every concurrent delegation at
   * once.
   *
   * `prepared` supplies the testsPass inputs (changed files, reference, current tree); without it
   * the changed files are "unavailable" and the reference is the untracked default. `deadline`
   * bounds every testsPass step (T3); without it each testsPass check owns one of gateBudgetMs.
   */
  buildGateDeps(parentSessionID?: string, inFlight?: Set<string>, prepared?: PreparedVerification, deadline?: Deadline, forceLowPriority?: boolean, creatorSessionID?: string | null, serviceIdentity?: () => ServiceIdentity, backgroundFinish?: boolean): GateDeps;
  /**
   * 2.2.3: the idle-TTL sweep's hook into the plugin's one S5 batch coordinator (batch.ts B11):
   * evicts windows with no live member and batches whose seam hung past BATCH_STALE_GRACE_MS.
   * Returns the number evicted. Never throws.
   */
  sweepVerification(): number;
  /**
   * 2.2.3: plugin dispose. Settles pending batched requests, kills running batches and awaits
   * their scope closes (batch.ts B11). Idempotent; never rejects.
   */
  disposeVerification(): Promise<void>;
  /**
   * #161 (OpenCode v2 plugin dispose): aborts what dispatches still capture in the background (the change snapshot, head
   * read and reference of each, the snapshots of its perimeter and link pins, which outlive the capture wait) and waits,
   * at most DISPATCH_CAPTURE_STOP_MS, until their processes are gone: a process's cwd holds its directory on Windows (EBUSY
   * for whoever removes it). A capture started later is aborted before it spawns. Idempotent; never rejects.
   */
  stopDispatchCaptures(): Promise<void>;
}

/** #161: how long `stopDispatchCaptures` waits for the processes it ended (the tree kill's own bound, TREE_KILL_TIMEOUT_MS). */
export const DISPATCH_CAPTURE_STOP_MS = 5_000;

/** How a bounded wait ended (awaitBounded). */
export type BoundedOutcome = { kind: "settled" } | { kind: "timeout" } | { kind: "error"; error: unknown };

/**
 * Wait for `promise` for at most `ms`. Never rejects; clears its timer; the timer is unref'd so a
 * pending wait never keeps the process alive. The promise itself keeps running after a timeout.
 */
export function awaitBounded(promise: Promise<unknown>, ms: number): Promise<BoundedOutcome> {
  return new Promise<BoundedOutcome>(resolveOutcome => {
    let done = false;
    const finish = (outcome: BoundedOutcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveOutcome(outcome);
    };
    const timer = setTimeout(() => finish({ kind: "timeout" }), Math.max(0, ms));
    timer.unref?.();
    promise.then(() => finish({ kind: "settled" }), (error: unknown) => finish({ kind: "error", error }));
  });
}

/** Logging for the dispatch-time wait and the start-up GC. `debug` is optional (PluginLogger has none). */
export type WiringLogger = Pick<PluginLogger, "warn"> & { debug?: (message: string, extra?: Record<string, unknown>) => void };

function splitZ(out: string): string[] {
  return out.split("\0").filter(s => s.length > 0);
}

function errorText(err: unknown): string {
  return scrubText(err instanceof Error ? err.message : String(err));
}

export function createVerificationWiring(deps: {
  observations?: V2Observations;
  client: any;
  childRunner?: ChildSessionRunner;
  /** Test seam: the grader's health resolver (production builds one from `client.provider.list`). */
  healthResolver?: (cfg: RouterConfig) => HealthResolver | undefined;
  /** Project root; relative paths in checks resolve against it. */
  directory: string;
  getConfig: () => RouterConfig;
  /** Default: console.warn, no debug output. */
  logger?: WiringLogger;
  /** Record each grader's creator before its first prompt, independently of its backend parent. */
  onChildSessionCreated?: (sid: string, creatorSid: string | null) => void;
  /** Test seams of the S5 batch coordinator (clock, timers, platform, maximum window size). */
  batch?: Omit<BatchCoordinatorOptions, "logger">;
  /** Test seams of the pending registry (clock, random source). */
  pending?: Pick<PendingRegistryOptions, "now" | "random" | "onVerdict" | "persist">;
  /**
   * Phase 2.1, v2 only: the records of pending.jsonl, loaded by the caller. They are folded into the registry
   * and their reference dirs are kept (keepReferences) before the start-time reference GC scans.
   */
  pendingRestore?: Promise<readonly PendingRecord[]>;
  /**
   * Phase 2.1.5: the lease guard's wait (v2 only; absent on v1 and when `routing.leases.mode` is "off").
   * Plugin verification runs in a tree wait for its holders first.
   */
  leaseGate?: Pick<import("../compat/background").LeaseGuard, "waitTreeFree">;
  /**
   * #191 (v2 only): read per gate. `"held"` (`routing.background.mode: "off"`): only a background finish (`buildGateDeps`
   * `backgroundFinish`) waits for `leaseGate`; absent: every check does (`leaseWaitApplies`).
   */
  leaseGateScope?: () => "held" | undefined;
  /** Test seams of the 2.4.5 background queue; used only when `background` is true. */
  background?: Pick<BackgroundQueueOptions, "now" | "timers" | "settleMs" | "retryBaseMs" | "maxAttempts" | "platform">;
  /**
   * Test seam: the bound on one deferred finish (`finishDeferred`), in ms. Default: DEFERRED_FINISH_MS. A test that runs
   * real git processes while the whole suite runs in parallel passes a larger bound, so that a slow spawn cannot turn the
   * change set "unavailable" and change the verdict under test. Production never sets it.
   */
  deferredFinishMs?: number;
}): VerificationWiring {
  const { client, directory, getConfig } = deps;
  const logger: WiringLogger = deps.logger ?? { warn: (message, extra) => console.warn(message, extra ?? "") };
  const graderSessions = new Set<string>();
  /** Child sessions already torn down; see disposeChildSession. */
  const disposed = new Set<string>();
  const mutex = createMutexRegistry();
  /**
   * 2.2.3: one S5 batch coordinator per plugin instance (batch.ts D6). Each gate hands it its own
   * runtime, so a config reload reaches the next window without a new coordinator.
   */
  const coordinator = createBatchCoordinator({ ...deps.batch, logger });
  /**
   * 2.4.1/2.4.2a: one pending registry per plugin instance. Its TTL and abandonment bound are read
   * from the config at plugin start (a reload applies after a restart; the registry holds no timer).
   */
  let pendingBudget: Pick<VerifyBudget, "pendingTtlMs" | "gateBudgetMs" | "background">;
  try {
    pendingBudget = resolveVerifyBudget(getConfig());
  } catch (err) {
    // Plugin start never fails on config: the section 1.4 defaults (background off).
    logger.debug?.("[verify] pending registry uses default bounds: config unreadable", { error: errorText(err) });
    pendingBudget = { pendingTtlMs: DEFAULT_PENDING_TTL_MS, gateBudgetMs: DEFAULT_GATE_BUDGET_MS, background: false };
  }
  const pending = createPendingRegistry({
    ttlMs: pendingBudget.pendingTtlMs,
    maxVerifyingMs: pendingBudget.gateBudgetMs + VERIFYING_GRACE_MS,
    ...deps.pending,
    onEvict: (entry, cause) => logger.debug?.("[verify] pending delegation evicted", { handle: entry.handle, cause }),
  });
  const pendingNow = deps.pending?.now ?? Date.now;
  /** Phase 2.1 (v2 only): resolves once pending.jsonl is folded in and its reference dirs are kept; never rejects. */
  const restoreDone: Promise<void> | undefined = deps.pendingRestore === undefined ? undefined : deps.pendingRestore.then(
    records => {
      const dirs = new Set<string>();
      for (const record of records) {
        if (record.kind !== "ref") continue;
        for (const link of Object.keys(serializedReferenceLinks(record.reference))) {
          // The link lives inside the materialized dir: walk up to the omr-ref-<pid>-<hex> segment.
          let at = link.length;
          while (at > 0) {
            const cut = Math.max(link.lastIndexOf("/", at - 1), link.lastIndexOf("\\", at - 1));
            const name = link.slice(cut + 1, at);
            if (REF_DIR_PATTERN.test(name)) {
              dirs.add(link.slice(0, at));
              break;
            }
            if (cut <= 0) break;
            at = cut;
          }
        }
      }
      keepReferences(dirs, { logger });
      const report = pending.restore(records, { now: pendingNow() });
      logger.debug?.("[verify] pending.jsonl restored", { ...report });
    },
  ).catch((err: unknown) => {
    logger.warn("[verify] pending.jsonl could not be restored", { error: errorText(err) });
  });
  /**
   * 2.4.5: assigned once verifyHandles exists, and only when `background` is true at plugin start
   * (pending.ts R14). With background off this stays undefined: no queue, no timer, no run.
   */
  let background: BackgroundQueue | undefined;
  const liveWiring = { preempt: async (): Promise<void> => { await background?.preempt(); } };
  liveWirings.add(liveWiring);
  /** QA-2.4-5: foreground testsPass requests in flight (the background queue's `busy`). */
  const foreground = { tests: 0 };
  /** 2.4.2b: native `task` dispatch starts, before hook -> after hook (bounded FIFO, swept). */
  const dispatchStarts = new Map<string, DispatchStart>();
  /**
   * pending.ts R10: the settled value of each dispatch reference promise, recorded when it settles,
   * so a deferred finish can tell "already captured at return" without awaiting (0 ms). Keyed by
   * the promise object (the store returns the same one), so it holds nothing once the store drops it.
   */
  const settledReferences = new WeakMap<Promise<ReferenceState>, ReferenceState>();
  /**
   * QA-3.1-8: VerifyBudget.lowPriority for the tree snapshots; the section 1.4 default (true) when
   * the config cannot be read, so a snapshot never fails over it.
   */
  const configuredLowPriority = (): boolean => {
    try {
      return resolveVerifyBudget(getConfig()).lowPriority;
    } catch {
      return true;
    }
  };
  /** QA-3.1-3: dispatches starting together share their snapshot and capture (createSharedFlight). */
  const sharedSnapshots = createSharedFlight<TreeSnapshot>();
  const sharedCaptures = createSharedFlight<DispatchReference>();
  /** The gate-time snapshot of observeChange, shared the same way (keyed by priority, cwd and digest paths). */
  const sharedGateSnapshots = createSharedFlight<TreeSnapshot>();
  /**
   * #161: the dispatch captures' stop (`stopDispatchCaptures`) and their work in flight: each capture run until it settled,
   * and each git process execGit spawned for one until it closed (`exits`: execGit rejects an abort before git exits).
   */
  const captureStop = new AbortController();
  const captureWork = new Set<Promise<void>>();
  const stoppable = (signal: AbortSignal): AbortSignal => AbortSignal.any([signal, captureStop.signal]);
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    const settled = Promise.resolve(work).then(() => undefined, () => undefined);
    captureWork.add(settled);
    void settled.then(() => captureWork.delete(settled));
    return work;
  };

  const abs = (p: string): string => (isAbsolute(p) ? p : join(directory, p));

  // QA-1.2-13: lowPriority and env reach the process; no per-call maxBuffer (QA-1.5-25).
  // #189 R2-pre-2: the spawn hooks reach it too (set only by a plan-task gate's journaled seams, see buildGateDeps).
  const execSeam: ExecSeam = (command: string, opts?: ExecOptions): Promise<ExecResult> =>
    runShell(command, {
      cwd: opts?.cwd ?? directory,
      timeoutMs: opts?.timeoutMs ?? CHECK_TIMEOUT_MS,
      signal: opts?.signal,
      lowPriority: opts?.lowPriority,
      env: opts?.env,
      ...(opts?.service === undefined ? {} : { service: opts.service }),
      ...spawnHooksOf(opts),
    });

  const argvSeam: ArgvSeam = (file, args, opts) =>
    runArgv(file, args, {
      cwd: opts?.cwd ?? directory,
      timeoutMs: opts?.timeoutMs ?? CHECK_TIMEOUT_MS,
      signal: opts?.signal,
      lowPriority: opts?.lowPriority,
      env: opts?.env,
      ...(opts?.service === undefined ? {} : { service: opts.service }),
      ...spawnHooksOf(opts),
    });

  // T9 1.3: PlannerFs + unlink over fs.promises. realpath is the native one; fileExists accepts
  // directories (access does).
  const fsSeam: RunnerFs = {
    async fileExists(p: string): Promise<boolean> {
      try {
        await access(abs(p));
        return true;
      } catch {
        return false;
      }
    },
    async readFile(p: string): Promise<string> {
      return await fsReadFile(abs(p), "utf-8");
    },
    realpath: p => realpath(abs(p)),
    async stat(p) {
      const s = await stat(abs(p), { bigint: true });
      return { isFile: s.isFile(), size: s.size, dev: s.dev, ino: s.ino };
    },
    readdir: p => readdir(abs(p)),
    async unlink(p) {
      try {
        await unlink(abs(p));
      } catch (err) {
        // Already gone resolves (RunnerFs contract); anything else is the caller's to report.
        if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
      }
    },
  };

  /**
   * QA-2.1-12: the files of the commits made since the dispatch snapshot. A shell edit to a file
   * clean at dispatch, then committed, is invisible to `git status`. Undefined when HEAD did not
   * move (nothing is spawned) or either snapshot is missing (delta is unavailable then anyway).
   * "unavailable" when HEAD moved and the diff failed, timed out, or could not run, or when either
   * head is unknown (e.g. an unborn repository at dispatch).
   */
  const committedSinceDispatch = async (
    before: TreeSnapshot | undefined,
    now: TreeSnapshot | undefined,
    deadline: Deadline | undefined,
  ): Promise<ChangedFile[] | "unavailable" | undefined> => {
    if (!before || !now || before.head === now.head) return undefined;
    const root = now.root;
    if (!root || !OBJECT_NAME.test(before.head) || !OBJECT_NAME.test(now.head)) return "unavailable";
    const timeoutMs = deadline ? deadline.bound(COMMIT_DIFF_TIMEOUT_MS) : COMMIT_DIFF_TIMEOUT_MS;
    if (timeoutMs <= 0 || deadline?.signal.aborted) return "unavailable";
    try {
      // #141 (#77 G4): git by absolute path from outside the work root, never looked up in it; hardeningArgs() carries
      // --no-optional-locks. A refused or missing executable throws here: "unavailable", as a failed spawn.
      const r = await argvSeam(gitExecutable(workRootGuards(root)), [...hardeningArgs(), "-C", root, "diff", "--name-status", "-z", "-M", before.head, "HEAD"], {
        cwd: root,
        timeoutMs,
        lowPriority: resolveVerifyBudget(getConfig()).lowPriority,
        ...(deadline ? { signal: deadline.signal } : {}),
      });
      if (r.timedOut === true || r.code !== 0) return "unavailable";
      return parseNameStatusZ(r.stdout, root) ?? "unavailable";
    } catch {
      return "unavailable"; // The diff could not run: never the same as "no commit touched a file".
    }
  };

  /**
   * T9 1.3: the planners' git searches through the argv seam; no shell, no optional locks. #141: git by absolute path from
   * outside the work root (`gitExecutable(workRootGuards(root))`) with `hardeningArgs()`, as the router's git tools.
   */
  const testSearch = (budget: VerifyBudget, deadline: Deadline | undefined): TestSearchSeam => {
    const git = async (root: string, args: readonly string[]): Promise<SeamResult | undefined> => {
      const timeoutMs = deadline ? deadline.bound(TEST_SEARCH_TIMEOUT_MS) : TEST_SEARCH_TIMEOUT_MS;
      if (timeoutMs <= 0 || deadline?.signal.aborted) return undefined;
      try {
        const r = await argvSeam(gitExecutable(workRootGuards(root)), [...hardeningArgs(), "-C", root, ...args], {
          cwd: root,
          timeoutMs,
          lowPriority: budget.lowPriority,
          ...(deadline ? { signal: deadline.signal } : {}),
        });
        return r.timedOut === true ? undefined : r;
      } catch {
        return undefined; // The search could not run: never the same as "no match".
      }
    };
    return {
      async findByName(gitRoot, names) {
        // QA-G-3: a name is literal, so its glob metacharacters are bracketed ([*], [[], [\\]):
        // git on Windows reads a backslash in a pathspec as a separator, not an escape.
        const lit = (n: string) => n.replace(/[*?[\]\\]/g, c => (c === "\\" ? "[\\\\]" : `[${c}]`));
        const r = await git(gitRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...names.map(n => `:(glob)**/${lit(n)}`)]);
        return r && r.code === 0 ? splitZ(r.stdout).map(rel => resolve(gitRoot, rel)) : undefined;
      },
      async findByContent(gitRoot, needle, globs, options) {
        const word = options?.word === true ? ["-w"] : [];
        const r = await git(gitRoot, ["grep", "-l", "-z", "-F", ...word, "--untracked", "-e", needle, "--", ...globs]);
        if (!r) return undefined;
        if (r.code === 1) return [];
        return r.code === 0 ? splitZ(r.stdout).map(rel => resolve(gitRoot, rel)) : undefined;
      },
    };
  };

  // Best-effort disposal of a plugin-created child session: abort any in-flight
  // work, then delete it so it does not linger forever as a top-level session in
  // the TUI. Fail-soft by contract — never throws, so it is safe to call from a
  // finally without masking the original error.
  const disposeChildSession = async (sid: string): Promise<void> => {
    // Idempotent, not merely fail-soft. Several paths legitimately dispose the
    // same session — the per-attempt teardown in the delegate ladder and the
    // end-of-execute safety net both do, and a timeout racing a late completion
    // can too. Re-issuing abort+delete was harmless but not free, and it made
    // "disposed exactly once" unassertable, which is precisely the property the
    // time-box work has to be able to prove.
    if (disposed.has(sid)) return;
    // Bounded: the memo only has to outlive the handful of callers that can
    // race over one session (per-attempt teardown, the end-of-execute safety
    // net, a timeout beaten by a late completion), all of which happen within a
    // single delegate call. A plugin instance lives for the whole editor
    // session, so an unbounded Set would be a slow leak. Insertion order is
    // specified for Set, so dropping from the front evicts the oldest ids.
    if (disposed.size >= DISPOSED_MEMO_MAX) {
      let toDrop = disposed.size - DISPOSED_MEMO_MAX + 1;
      for (const old of disposed) {
        disposed.delete(old);
        if (--toDrop <= 0) break;
      }
    }
    disposed.add(sid);
    if (deps.childRunner) {
      try { await deps.childRunner.dispose(sid); } catch { /* best-effort cleanup */ }
      return;
    }
    try {
      await client.session.abort({ path: { id: sid } });
    } catch {
      // best-effort: the session may already have completed or been removed
    }
    try {
      await client.session.delete({ path: { id: sid } });
    } catch {
      // best-effort: cleanup must never break the run
    }
  };

  const notifyChildCreated = (sid: string, creatorSid: string | null): void => {
    try {
      deps.onChildSessionCreated?.(sid, creatorSid);
    } catch (error) {
      logger.warn("[verify] child-session hook failed", { error: errorText(error) });
    }
  };

  const dispatchGrader = async (
    req: GraderRequest,
    parentSessionID?: string,
    inFlight?: Set<string>,
    creatorSessionID: string | null = parentSessionID ?? null,
    service?: ServiceObservation,
    graderDispatchLabel?: string,
    /**
     * Recovery-R1-m2 (#190): ends the dispatch with its caller's gate (buildGateDeps passes the deadline's signal when the
     * prepared verification opts in). Already aborted: no session is created. v2 host runner only; v1 ignores it.
     */
    cancel?: AbortSignal,
  ): Promise<{ sessionID: string; text: string; model: string | null }> => {
    // #84 P3.3 fix 2: the model the grader is dispatched on travels with its answer (checker.ts GraderResult.model → the
    // verdict's `grader`), so the outcome signals can check its independence (plan §2.6). Null: the host's default model.
    const modelRef = (model: { providerID: string; modelID: string } | null): string | null =>
      model === null ? null : `${model.providerID}/${model.modelID}`;
    // The tier's ceiling (or the configured graderTimeoutMs); the checker's retry may lower it to what is left of the gate budget.
    const turnBoundMs = (cfg: RouterConfig, tier: string): number => {
      const ceiling = graderTimeoutMs(tier, cfg.enforcement?.verify?.graderTimeoutMs);
      return req.timeoutMs !== undefined && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0 ? Math.min(ceiling, req.timeoutMs) : ceiling;
    };
    // The grader goes through the host's native runner, which fires no plugin tool hook, so the
    // dispatch preflight cannot cover it. With healthCheck enabled, resolve its tier through the
    // same resolver before the single attempt; with the feature off nothing here changes a byte.
    let graderHealthResolver: HealthResolver | undefined;
    const getGraderHealthResolver = (cfg: RouterConfig): HealthResolver | undefined => {
      if (cfg.healthCheck?.enabled !== true) return undefined;
      const seam = deps.healthResolver;
      if (seam !== undefined) return seam(cfg);
      if (graderHealthResolver === undefined) {
        const providerList = (client as any)?.provider?.list;
        if (typeof providerList !== "function") return undefined;
        graderHealthResolver = createHealthResolver({
          cfg,
          listProviders: async () => {
            const listed = await providerList({ location: { directory } });
            return (listed.data ?? []).map((p: any) => {
              const settings = (p.settings ?? {}) as { baseURL?: unknown; apiKey?: unknown };
              return {
                providerId: p.id,
                baseURL: typeof settings.baseURL === "string" ? settings.baseURL : undefined,
                apiKey: typeof settings.apiKey === "string" ? settings.apiKey : undefined,
              };
            });
          },
          log: (message) => logger.warn(message),
        });
      }
      return graderHealthResolver;
    };
    if (deps.childRunner) {
      cancel?.throwIfAborted();
      const cfg = getConfig();
      let graderTier = req.tier;
      const health = getGraderHealthResolver(cfg);
      if (health !== undefined) {
        const tiers = getActiveTiers(cfg);
        const ladder = Object.keys(tiers).filter((name) => tiers[name] != null);
        const resolved = await health.resolveTier(req.tier, ladder, (tier) =>
          resolveCandidates(tier, cfg).map((rung) => rung.model),
        );
        graderTier = resolved.tier;
      }
      const controller = new AbortController();
      const model = tierModel(cfg, graderTier);
      let sid: string | undefined;
      const preparation = service?.start("service-prep", "grader-startup");
      try {
        const answer = await withTimeout(deps.childRunner.run({
          parentSessionID,
          cwd: req.cwd,
          model: model ?? undefined,
          system: req.system,
          prompt: req.prompt,
          signal: cancel === undefined ? controller.signal : AbortSignal.any([controller.signal, cancel]),
          ...(service === undefined ? {} : { service, onServiceStart: () => preparation?.end("completed") }),
          async onCreated(sessionID) {
            sid = sessionID;
            graderSessions.add(sessionID);
            inFlight?.add(sessionID);
            notifyChildCreated(sessionID, creatorSessionID);
          },
        }), turnBoundMs(cfg, graderTier), "grader prompt");
        return { sessionID: answer.sessionID, text: answer.text, model: modelRef(model) };
      } catch (error) {
        // Service results stay low-cardinality; the schema has no free-text reason field.
        try {
          const label = graderDispatchLabel === undefined ? "" : ` for ${scrubText(graderDispatchLabel).replace(/\s+/g, " ").trim().slice(0, 200)}`;
          logger.warn(`[verify] grader dispatch failed${label}: ${errorText(error).replace(/\s+/g, " ").trim().slice(0, 200)}`);
        } catch { /* Diagnostics must preserve the original dispatch error. */ }
        throw error;
      } finally {
        preparation?.end("error");
        controller.abort();
        if (sid) {
          graderSessions.delete(sid);
          inFlight?.delete(sid);
          await disposeChildSession(sid);
        }
      }
    }
    // Scope the grader session to the producer's working directory when one was
    // declared. Naming the directory in the prompt is not enough: the grader
    // has real tools, and an unscoped session resolves every read and command
    // against the router's own cwd, so it would happily report "file not found"
    // for work that exists exactly where it was asked for.
    const created: any = await client.session.create({
      body: { ...(parentSessionID ? { parentID: parentSessionID } : {}) },
      ...(req.cwd ? { query: { directory: req.cwd } } : {}),
    });
    const sid: string | undefined = created?.data?.id;
    if (!sid) return { sessionID: "", text: "", model: null };
    graderSessions.add(sid);
    inFlight?.add(sid);
    notifyChildCreated(sid, creatorSessionID);
    try {
      const cfg = getConfig();
      const tiered = tierModel(cfg, req.tier);
      const model = tiered ?? undefined;
      // Time-boxed for the same reason as the producer prompt, but with a
      // sharper edge: a grader that never answers must not be able to hold the
      // gate open. The RouterTimeoutError is deliberately allowed to propagate
      // to runChecker, which returns unverifiable with the timeout reason.
      // The gate decides acceptance using strictUnverifiable; no producer
      // escalation is warranted when the grader itself could not finish.
      //
      // No abort is issued here: the finally below already calls
      // disposeChildSession, which aborts before it deletes, so a second abort
      // on this path would be a redundant round trip that cancels nothing extra.
      // (The gate-budget path in index.ts does issue a raw abort, deliberately:
      // it fires while this call is still suspended, before the finally has had
      // a chance to run at all.)
      const res: any = await withTimeout(
        client.session.prompt({
          path: { id: sid },
          body: {
            ...(model ? { model } : {}),
            system: req.system,
            parts: [{ type: "text", text: req.prompt }],
          },
        }),
        turnBoundMs(cfg, req.tier),
        "grader prompt",
      );
      const responseError = graderPromptResponseError(res);
      if (responseError) throw responseError;
      return { sessionID: sid, text: extractAssistantText(res), model: modelRef(tiered) };
    } finally {
      graderSessions.delete(sid);
      inFlight?.delete(sid);
      await disposeChildSession(sid);
    }
  };

  /** What beginDispatch captures for `dod` under the current config (T9 1.1: resolveVerifyBudget). */
  const captureDepsFor = (dod: DoD): DispatchCaptureDeps => {
    const cfg = getConfig();
    const budget = resolveVerifyBudget(cfg);
    // Only a dispatch that will be judged by testsPass captures a reference (G6: a git-only
    // capture, never a test run). Read-only fan-outs capture nothing.
    const judgedByTests = cfg.enforcement?.verify?.require !== "never" && dod.checks.some(
      c => c.kind === "testsPass" && isCommandAllowed(resolveRepoCommand(c, "testsPass", undefined), DEFAULT_ALLOWLIST),
    );
    // QA-3.1-3: one run per key serves every dispatch that asked before it started (same cwd and
    // the same priority and bound, so the same git processes).
    const flightKey = (at: string): string => `${budget.lowPriority ? "low" : "normal"}\0${budget.baselineTimeoutMs}\0${at}`;
    const base = {
      // QA-3.1-8: the snapshot's git processes run at the configured priority, as the capture's do.
      // #161: every capture below is stoppable and tracked (stopDispatchCaptures).
      snapshot: (at: string, signal: AbortSignal) => sharedSnapshots(flightKey(at),
        shared => tracked(snapshotTree(at, stoppable(shared), { lowPriority: budget.lowPriority, exits: captureWork })), signal),
      // The branch-switch baseline: independent of the snapshot, so it survives a discarded or failed one.
      // QA2 F3b: each git process gets the whole baseline budget (a loaded runner outlasts readHead's 5 s default).
      headState: (at: string, signal: AbortSignal) => tracked(readHead(at, {
        signal: stoppable(signal), timeoutMs: budget.baselineTimeoutMs, lowPriority: budget.lowPriority, exits: captureWork,
      })),
      timeoutMs: budget.baselineTimeoutMs,
    };
    if (!judgedByTests) return { ...base, uncaptured: { kind: "none", reason: REFERENCE_NONE.notRequested } };
    if (!budget.failureRecheck) return { ...base, uncaptured: { kind: "disabled" } };
    // QA-1.2-13: the capture's git processes run at the configured priority too.
    const argv: ArgvSeam = (file, args, opts) => argvSeam(file, args, { ...opts, lowPriority: budget.lowPriority });
    return {
      ...base,
      capture: (at, signal) => sharedCaptures(flightKey(at),
        shared => tracked(captureReference(at, stoppable(shared), { argv, fs: nodeReferenceFs, timeoutMs: budget.baselineTimeoutMs })), signal),
    };
  };

  const buildGateDeps = (
    parentSessionID?: string,
    inFlight?: Set<string>,
    prepared?: PreparedVerification,
    deadline?: Deadline,
    forceLowPriority = false,
    creatorSessionID: string | null = parentSessionID ?? null,
    serviceIdentity?: () => ServiceIdentity,
    // #191: the gate of a background finish (held or not); see `leaseWaitApplies`.
    backgroundFinish = false,
  ): GateDeps => {
    // A plan task's prepared verification already carries its service span; native dispatches carry none.
    const service = serviceIdentity === undefined ? prepared?.service : serviceObservation(deps.observations, serviceIdentity);
    const cfg = getConfig();
    const resolved = resolveVerifyBudget(cfg);
    // 2.4.5 (section 1.5-19): background runs are low priority whatever `lowPriority` says.
    // QA-2.4-5: and they never wait for the slot (waitMs 0): busy means back off and retry later.
    const budget: VerifyBudget = forceLowPriority ? { ...resolved, lowPriority: true, slotWaitMs: 0 } : resolved;
    // #189 R2-pre-2 (v2 plan tasks): with a process journal, every root the check seams spawn is recorded in it (the
    // shell command or the executable as the text its command line contains); without one, the plain seams.
    const journal = prepared?.processJournal;
    const gateExec: ExecSeam = journal === undefined ? execSeam : (command, opts) => execSeam(command, journaledOptions(opts, journal, command));
    const gateArgv: ArgvSeam = journal === undefined ? argvSeam : (file, args, opts) => argvSeam(file, args, journaledOptions(opts, journal, file));
    // QA-2.1-5: the recheck's git processes (GC, materialize, dispose) run at the configured
    // priority too, like the capture and the start-up GC (QA-1.2-13).
    const referenceArgv: ArgvSeam = (file, args, opts) => gateArgv(file, args, { ...opts, lowPriority: budget.lowPriority });
    // QA-2 nit: materialize pins a link target as this gate's dispatch admitted it (its pins' admission); without pins, none.
    const gatePins = prepared?.reference?.kind === "captured" ? prepared.reference.reference.pins : undefined;
    const pinNow = pinNowFor(gatePins !== undefined ? pinAdmissions.get(gatePins) : undefined);
    const openScope = createScopeOpener({
      service,
      argv: gateArgv, exec: gateExec, fs: fsSeam, budget, checkTimeoutMs: CHECK_TIMEOUT_MS,
      reference: { argv: referenceArgv, pinNow },
    });
    const currentTree = prepared?.snapshot !== undefined ? { currentTree: prepared.snapshot } : {};
    const direct = createDirectTestsPassHook({
      service,
      openScope,
      plannerFs: fsSeam,
      search: testSearch(budget, deadline),
      budget,
      ...currentTree,
      // Cross-repo P3a (D23): the linked repository's ignored modules, hardened and bounded; called only with crossLinkRoot and
      // the dispatch start (D23 as amended 2026-10-12: only the modules modified since, never a stale build output).
      listIgnored: (root, signal, since) => listIgnoredModules(root, { signal, since, lowPriority: budget.lowPriority }),
      // QA round 2 M-A: a changed source of W newer than the newest listed build output makes the request S6 build-stale.
      mtimeOf: (path) => fileMtimeMs(path),
    });
    // 2.2.3 (S5): with a batch window, concurrent testsPass checks of this plugin instance meet in
    // the coordinator; the direct hook stays behind it for "full" scope and single requests (B2).
    // The planner is the direct hook's (planScopedRun over the same PlannerFs and budget), with
    // its git searches bound to whichever deadline the coordinator plans under (B6).
    let testsPass: TestsPassHook = direct;
    const batchWindowMs = effectiveBatchWindowMs(budget);
    if (batchWindowMs > 0) {
      const plan: BatchPlanner = (input, planDeadline) => planScopedRun({
        command: input.command,
        cwd: input.cwd,
        changedFiles: input.changedFiles,
        budget: { maxWorkers: budget.maxWorkers },
        fs: fsSeam,
        search: testSearch(budget, planDeadline),
      });
      testsPass = coordinator.hook({
        direct,
        plan,
        openScope,
        batchWindowMs,
        recheckMinRemainingMs: RECHECK_MIN_REMAINING_MS,
        failureRecheck: budget.failureRecheck,
        ...currentTree,
      });
    }
    // QA-2.4-5: foreground testsPass (a required gate, router_verify) takes precedence over a
    // background run: the run in flight is preempted before this request plans or asks for the
    // slot, and no background run starts while one is active.
    if (!forceLowPriority) {
      const inner = testsPass;
      testsPass = async request => {
        foreground.tests += 1;
        try {
          void background?.preempt();
          // Phase 2.1 (v2, leases on): wait for the holders of the tree, within a quarter of the gate budget; then run
          // anyway, with the concurrent-dispatches caveat for the holders that remain. #191: a lease gate scoped to held results
          // is waited for by a background finish only.
          if (deps.leaseGate !== undefined && leaseWaitApplies(deps.leaseGateScope?.(), backgroundFinish)) {
            const leaseWait = service?.start("service-wait", "lease");
            try {
              // QA-2.1-11: the producer's own leases never delay its own check.
              const producer = prepared?.producerSessionID;
              const wait = await waitTreeFreeExcept(
                deps.leaseGate,
                prepared?.snapshot?.root ?? directory,
                { producer: parentSessionID ?? creatorSessionID ?? "router" },
                new Set(producer !== undefined && producer !== "" ? [producer] : []),
                Math.min(Math.floor(resolved.gateBudgetMs / 4), deadline?.remaining() ?? resolved.gateBudgetMs),
                deadline?.signal ?? new AbortController().signal,
              );
              if (wait.holders.length > 0 && prepared !== undefined) {
                prepared.concurrentDispatches = Math.max(prepared.concurrentDispatches ?? 0, wait.holders.length);
              }
              leaseWait?.end("completed");
            } catch (err) {
              logger.warn("[verify] lease wait failed; verifying anyway", { error: errorText(err) });
            } finally { leaseWait?.end("error"); }
          }
          return await inner(request);
        } finally {
          foreground.tests -= 1;
        }
      };
    }
    return {
      deterministic: {
        ...(service === undefined ? {} : { service }),
        exec: gateExec,
        fs: fsSeam,
        cwd: directory,
        mutex,
        argv: gateArgv,
        budget,
        openScope,
        testsPass,
        // Section 1.5-6: without a change baseline, shell edits are unattributed.
        changedFiles: prepared?.changeBaseline === "available" ? prepared.changedFiles : "unavailable",
        ...(prepared !== undefined ? { reference: prepared.reference } : {}),
        ...(deadline !== undefined ? { deadline } : {}),
        // Cross-repo P3a (D23 as amended, QA C1): the dispatch start, the `since` of W's ignored-module listing; absent: none listed.
        ...(prepared?.dispatchStartedAt !== undefined ? { dispatchStartedAt: prepared.dispatchStartedAt } : {}),
      },
      checker: {
        // Recovery-R1-m2 (#190): an opted-in gate (plan-task) cancels its graders with its deadline (cut, timeout, expiry).
        dispatchGrader: (req: GraderRequest) =>
          dispatchGrader(req, parentSessionID, inFlight, creatorSessionID, service, prepared?.graderDispatchLabel,
            prepared?.cancelGradersWithDeadline === true ? deadline?.signal : undefined),
        ladder: ["fast", "medium", "heavy"],
        minGraderTier: cfg.enforcement?.verify?.minGraderTier ?? null,
        // A timed-out grader's one retry (checker.ts) is bounded by what is left of this gate's deadline.
        ...(deadline !== undefined ? { remainingMs: () => deadline.remaining() } : {}),
      },
      require: cfg.enforcement?.verify?.require,
      strictUnverifiable: cfg.enforcement?.verify?.strictUnverifiable,
      canonicalPath,
    };
  };

  /**
   * Cross-repo P2d.3 (P2.6): the dispatch-time pins of a dispatch's admitted link targets, by dispatch id then by the seed's
   * root (`PerimeterSeed.at`). Each `pin` settles once and never rejects. QA-2 #9c: an unattributable writer that runs while a
   * pin (its root or a nested target) is still computed marks it `contaminatedBy`, and linkPinsAtGate drops it. QA-2 nit:
   * freed once the dispatch's gate took them, or with a reference that was not captured (freeLinkPins); bounded otherwise.
   */
  interface DispatchLinkPin {
    readonly pin: Promise<LinkPin>;
    pending: boolean;
    contaminatedBy?: string;
  }
  const linkPins = new Map<string, Map<string, DispatchLinkPin>>();
  const LINK_PINS_MAX = 256;
  /** QA-2 nit: per dispatch, the link roots (perimeterKey) its admission accepted; bounded, oldest out. */
  const admittedLinks = new Map<string, Set<string>>();
  /** The admitted link roots behind the pins a gate took (keyed by that pins array): pinNow admits as the dispatch did. */
  const pinAdmissions = new WeakMap<readonly LinkPin[], ReadonlySet<string>>();
  const rememberAdmittedLink = (id: string, dir: string): void => {
    let admitted = admittedLinks.get(id);
    if (admitted === undefined) {
      admitted = new Set();
      admittedLinks.set(id, admitted);
    }
    admitted.add(perimeterKey(dir));
    while (admitted.size > 1024) {
      const oldest = admitted.values().next();
      if (oldest.done === true) break;
      admitted.delete(oldest.value);
    }
  };
  /** QA-2 nit: forgets a dispatch's pins and admitted roots; the pins its gate took keep that admission for pinNow. */
  const freeLinkPins = (id: string, taken: readonly LinkPin[]): void => {
    const admitted = admittedLinks.get(id);
    if (admitted !== undefined && taken.length > 0) pinAdmissions.set(taken, admitted);
    linkPins.delete(id);
    admittedLinks.delete(id);
  };
  /**
   * QA-2 #9c: an unattributable writer (any session: its directory says nothing about where it writes) discards every pin still
   * being computed, as it discards an in-flight perimeter snapshot (dispatch.ts contaminateCaptures). M3: the store only signals
   * the writers that contaminate captures by the same predicate, so a delegating tool (task, delegate, subagent), which keeps
   * the perimeter snapshot, keeps the pins too; parallel role dispatches no longer drop each other's pins.
   */
  const contaminateLinkPins = (tool: string): void => {
    if (!isUnattributedWriter(tool)) return;
    for (const forDispatch of linkPins.values()) {
      for (const pin of forDispatch.values()) if (pin.pending) pin.contaminatedBy ??= tool;
    }
  };
  /**
   * QA-2 #9c: the store's own writer signal (store.onUnattributedWriter: observeEdit before a call, record after it, the calls
   * that contaminate an in-flight perimeter snapshot) also reaches the pins. Subscribed once per store, by the first dispatch
   * that pins a link target; the subscription is bounded by the store's own lifetime (it holds the pins map only).
   */
  const watchedStores = new WeakSet<object>();
  const watchWritersFor = (store: ReturnType<typeof createChangedFileStore>): void => {
    if (watchedStores.has(store)) return;
    watchedStores.add(store);
    store.onUnattributedWriter(tool => contaminateLinkPins(tool));
  };
  /**
   * Cross-repo P2d.3 (P2.6): the current pin of a link target at materialize time (hardened, ignored files digested), admitted
   * as the dispatch admitted it (QA-2 nit: the gate's own pins' admission, never another dispatch's). Never throws (pinTarget).
   */
  const pinNowFor = (admitted: ReadonlySet<string> | undefined) => (root: string): Promise<LinkPin> =>
    pinTarget(root, {
      snapshot: dir => {
        const controller = new AbortController();
        return withTimeout(
          snapshotTree(dir, controller.signal, { lowPriority: configuredLowPriority(), hardened: true, ignoredDigest: true }),
          GRADE_SNAPSHOT_TIMEOUT_MS,
          "link pin fingerprint",
        ).catch(() => undefined).finally(() => controller.abort());
      },
      admitted: dir => admitted?.has(perimeterKey(dir)) === true,
      externalLinks: defaultExternalLinks,
    });

  const beginVerification: VerificationWiring["beginVerification"] = async (store, id, cwd, dod) => {
    let deps: DispatchCaptureDeps;
    try {
      deps = captureDepsFor(dod);
    } catch (err) {
      // Never blocks or fails the dispatch: snapshot only (at the section 1.4 default low priority,
      // QA-3.1-8), and no reference.
      deps = {
        snapshot: (at, signal) => tracked(snapshotTree(at, stoppable(signal), { lowPriority: true, exits: captureWork })),
        headState: (at, signal) => tracked(readHead(at, { signal: stoppable(signal), lowPriority: true, exits: captureWork })),
        timeoutMs: DEFAULT_CAPTURE_TIMEOUT_MS,
        uncaptured: { kind: "none", reason: `${REFERENCE_NONE.failed} (${errorText(err)})` },
      };
    }
    const at = resolve(directory, cwd || ".");
    // Cross-repo P1.8 (I13): a role dispatch's perimeter is fixed now; every other dispatch plans none (I9). QA-1 F9: a ladder
    // retry keeps the dispatch's perimeter (beginDispatch keeps the original), so it is not planned again.
    let perimeter: DispatchPerimeter | undefined;
    if (store.perimeterOf(id) === undefined) {
      try {
        const plannedPerimeter = planPerimeter(id, at, () => {
          const routing = resolveRolesRouting(getConfig(), "v2");
          return { parents: routing.repoParents, depth: routing.repoDepth, exclude: routing.repoExclude };
        });
        perimeter = plannedPerimeter;
        // P3 QA-1 m4 (SD-P3c-4): a forward bound cut W's declared edges; logged, the cut targets are not in P.
        if (plannedPerimeter?.edgesIncomplete === true || (plannedPerimeter?.unadmittedMore ?? 0) > 0) {
          logger.warn("[verify] dispatch perimeter: declared dependency edges were cut by a bound", {
            id,
            incomplete: plannedPerimeter?.edgesIncomplete === true,
            unadmittedMore: plannedPerimeter?.unadmittedMore ?? 0,
          });
        }
      } catch (err) {
        logger.warn("[verify] dispatch perimeter could not be planned", { id, error: errorText(err) });
        // QA-1 F10: fail closed. A placeholder root that is never observed: a dispatch whose producer ran an unattributable
        // writer is unverifiable (I4), since a write in another repository cannot be ruled out.
        perimeter = { roots: [{ at, name: PERIMETER_UNPLANNED, fixed: "unobserved" }] };
      }
    }
    const lowPriority = configuredLowPriority();
    // Cross-repo P2d.3 (P2.6): an admitted link target is pinned at dispatch (bounded by the capture timeout; the nested targets
    // are snapshotted hardened, one level deep, by pinTarget). QA-2 #4: the perimeter snapshot stays the plain hardened one; the
    // pin takes its own snapshots (ignored files digested), started once that snapshot settled, and neither dispatch start nor
    // the perimeter entry waits for it.
    const perimeterRootSnapshot = (root: string, signal: AbortSignal): Promise<TreeSnapshot | undefined> => {
      const plain = tracked(snapshotTree(root, stoppable(signal), { lowPriority, hardened: true, exits: captureWork }));
      const seed = perimeter?.roots.find(candidate => candidate.at === root);
      // QA-1 #9a: a working-set root that is also a link target of W (`linked`) is pinned too. Cross-repo P3c.3 (F3): a declared
      // dependency edge's root (origin "edge", or a working-set root marked `edged`) is observed but never pinned.
      if (seed === undefined || (seed.origin !== "link" && seed.linked !== true) || seed.fixed !== undefined) return plain;
      watchWritersFor(store);
      const seedAdmit = seed.admit ?? ((): boolean => false);
      // The roots the dispatch's admission accepted: the materialize-time pin (pinNow) is admitted by the same set.
      const admit = (dir: string): boolean => {
        const admitted = seedAdmit(dir);
        if (admitted) rememberAdmittedLink(id, dir);
        return admitted;
      };
      const pinSnapshot = async (dir: string): Promise<TreeSnapshot | undefined> => {
        const controller = new AbortController();
        try {
          return await withTimeout(
            tracked(snapshotTree(dir, stoppable(controller.signal), { lowPriority, hardened: true, ignoredDigest: true, exits: captureWork })),
            deps.timeoutMs,
            "link pin fingerprint",
          );
        } catch {
          return undefined;
        } finally {
          controller.abort();
        }
      };
      const entry: DispatchLinkPin = {
        pending: true,
        pin: plain.then(() => undefined, () => undefined)
          .then(() => withTimeout(
            pinTarget(root, { snapshot: pinSnapshot, admitted: admit, externalLinks: defaultExternalLinks }),
            deps.timeoutMs,
            "link pin",
          ))
          .catch((): LinkPin => ({ kind: "unpinnable", root, why: "not-observed" }))
          .finally(() => {
            entry.pending = false;
          }),
      };
      let forDispatch = linkPins.get(id);
      if (forDispatch === undefined) {
        forDispatch = new Map();
        linkPins.set(id, forDispatch);
        // Bounded: a dispatch whose gate never ran is evicted by newer ones (oldest first), with its admitted roots.
        while (linkPins.size > LINK_PINS_MAX) {
          const oldest = linkPins.keys().next();
          if (oldest.done === true) break;
          linkPins.delete(oldest.value);
          admittedLinks.delete(oldest.value);
        }
      }
      forDispatch.set(root, entry);
      return plain;
    };
    const begun = store.beginDispatch(id, at, perimeter === undefined ? deps : {
      ...deps,
      perimeter,
      // QA-1 F4 (I11): git runs hardened in a repository other than W.
      perimeterSnapshot: perimeterRootSnapshot,
    });
    // pending.ts R10: remember the reference's settled value (the store hands out one promise).
    const reference = store.reference(id);
    if (!settledReferences.has(reference)) void reference.then(state => settledReferences.set(reference, state));
    await begun;
  };

  /**
   * Cross-repo P2d.3 (P2.6): the dispatch's link pins that are ready within the gate deadline. A pin whose root's dispatch
   * snapshot was discarded (contaminated), a fixed root and a pin not ready in time are omitted. Never throws.
   */
  const linkPinsAtGate = async (
    store: ReturnType<typeof createChangedFileStore>,
    id: string,
    deadline: Deadline | undefined,
  ): Promise<LinkPin[]> => {
    const forDispatch = linkPins.get(id);
    const planned = store.perimeterOf(id);
    if (forDispatch === undefined || planned === undefined) return [];
    const ready = await Promise.all([...forDispatch].map(async ([root, pinned]): Promise<LinkPin | undefined> => {
      const entry = planned.entries.get(root);
      if (entry === undefined || entry.seed.fixed !== undefined || entry.contaminatedBy !== undefined) return undefined;
      const ms = deadline ? deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS) : GRADE_SNAPSHOT_TIMEOUT_MS;
      if (ms <= 0 || deadline?.signal.aborted === true) return undefined;
      try {
        const pin = await withTimeout(pinned.pin, ms, "link pin");
        // QA-2 #9c: an unattributable writer ran while it (or a nested target's snapshot) was computed: dropped.
        return pinned.contaminatedBy === undefined ? pin : undefined;
      } catch {
        return undefined;
      }
    }));
    return ready.filter((pin): pin is LinkPin => pin !== undefined);
  };

  /** The two snapshots of each extra root of a perimeter (perimeterSnapshotsAtGate); `fixed` roots have neither. */
  type PerimeterSnapshots = readonly { entry: PerimeterEntry; before: TreeSnapshot | undefined; now: TreeSnapshot | undefined }[];

  /**
   * Cross-repo P1.8 (I4, I13): each extra root of the dispatch's perimeter snapshotted again, hardened (QA-1 F4) and bounded by
   * `deadline`, next to its dispatch snapshot. QA-1 F9: the roots are snapshotted concurrently with each other, and the caller
   * starts this before W's own gate snapshot so both run at once. A fixed root (never observed) is not snapshotted. Undefined
   * when the dispatch has no perimeter.
   */
  const perimeterSnapshotsAtGate = async (
    store: ReturnType<typeof createChangedFileStore>,
    id: string,
    deadline: Deadline | undefined,
  ): Promise<{ name?: string; snapshots: PerimeterSnapshots; admission?: DispatchPerimeter["admission"] } | undefined> => {
    const planned = store.perimeterOf(id);
    if (planned === undefined || planned.entries.size === 0) return undefined;
    const bound = (): number => (deadline ? deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS) : GRADE_SNAPSHOT_TIMEOUT_MS);
    const lowPriority = configuredLowPriority();
    const snapshots = await Promise.all([...planned.entries.values()].map(async entry => {
      if (entry.seed.fixed !== undefined) return { entry, before: undefined, now: undefined };
      const before = withTimeout(entry.snapshot, Math.max(1, bound()), "perimeter fingerprint").catch(() => undefined);
      const now = (async (): Promise<TreeSnapshot | undefined> => {
        const ms = bound();
        if (ms <= 0 || deadline?.signal.aborted === true) return undefined;
        const controller = new AbortController();
        const onAbort = (): void => controller.abort();
        deadline?.signal.addEventListener("abort", onAbort, { once: true });
        try {
          return await withTimeout(snapshotTree(entry.seed.at, controller.signal, { lowPriority, hardened: true }), ms, "perimeter fingerprint");
        } catch {
          return undefined;
        } finally {
          deadline?.signal.removeEventListener("abort", onAbort);
          controller.abort();
        }
      })();
      return { entry, before: await before, now: await now };
    }));
    return {
      ...(planned.name !== undefined ? { name: planned.name } : {}),
      snapshots,
      // P3c.4 (SD-P3c-9): the dispatch's admission, for the perimeter frozen at return (perimeterAtReturn).
      ...(planned.admission !== undefined ? { admission: planned.admission } : {}),
    };
  };

  /**
   * Cross-repo P1.8 (I4, I8): each extra root of the dispatch's perimeter compared with its dispatch snapshot: "changed" when
   * the fingerprint, HEAD or top level differs, "unobserved" when either snapshot is unavailable (fail closed), a fixed root with
   * its own status. QA-1 F4: a root whose git top level is not admitted at the gate is reported unobserved, never dropped (I12).
   * Roots are de-duplicated by top level, W's own excluded. Undefined when the dispatch has no perimeter or none remains.
   * Cross-repo P2b.3 (D6): the working-set roots (never W, never a link target) whose `node_modules` link into W are its
   * consumers (perimeter.ts discoverConsumers: fs only, bounded, never throws).
   */
  const perimeterAtGate = async (
    planned: { name?: string; snapshots: PerimeterSnapshots; admission?: { readonly parents: readonly string[] } } | undefined,
    snapshot: TreeSnapshot | undefined,
    base: string,
    deadline?: Deadline,
    // Cross-repo P2e.5 (return mode): `discover: false` skips consumer discovery (router_verify discovers over the frozen
    // working set instead); nothing else differs.
    options: { readonly discover?: boolean } = {},
  ): Promise<PerimeterObservation | undefined> => {
    if (planned === undefined) return undefined;
    const key = (at: string): string => {
      const normalized = resolve(at).replace(/\\/g, "/");
      return process.platform === "win32" ? normalized.toLowerCase() : normalized;
    };
    const wRoot = snapshot?.root ?? base;
    const rank = { unchanged: 0, unadmitted: 1, unobserved: 2, changed: 3 } as const;
    const roots = new Map<string, PerimeterRoot>();
    const workingSet = new Map<string, { root: string; name?: string }>();
    for (const { entry, before, now } of planned.snapshots) {
      const fixed = entry.seed.fixed;
      const known = fixed === undefined ? now?.root ?? before?.root : undefined;
      const refused = known !== undefined && entry.seed.admit !== undefined && !entry.seed.admit(known);
      const root = known !== undefined && !refused ? known : entry.seed.at;
      // W's own repository is W's snapshot (a fixed placeholder may stand at W's path: it is kept).
      if (fixed === undefined && key(root) === key(wRoot)) continue;
      if (entry.seed.origin === "working-set" && !workingSet.has(key(root))) {
        workingSet.set(key(root), { root, ...(entry.seed.name !== undefined ? { name: entry.seed.name } : {}) });
      }
      const status: PerimeterRoot["status"] = fixed ?? (refused || before === undefined || now === undefined
        ? "unobserved"
        : before.fingerprint !== now.fingerprint || before.head !== now.head || before.root !== now.root ? "changed" : "unchanged");
      // Only an admitted, observed root is described by its git state.
      const shown = fixed !== undefined || refused ? undefined : now ?? before;
      const next: PerimeterRoot = {
        root,
        name: entry.seed.name ?? basename(root),
        status,
        ...(typeof shown?.branch === "string" ? { branch: shown.branch } : {}),
        ...(shown?.head ? { head: shown.head } : {}),
        ...(entry.seed.sameRepository === true ? { sameRepository: true } : {}),
      };
      const previous = roots.get(key(root));
      if (previous === undefined || rank[next.status] > rank[previous.status]) roots.set(key(root), next);
    }
    if (roots.size === 0) return undefined;
    // QA-1 #13: the discovery is bounded by the gate deadline (and the grade snapshot bound); the roots it has not finished
    // then are incomplete. QA-1 #2: so is a root whose scan stopped on its entry bound without finding a consumer.
    const discover = async (): Promise<ConsumerDiscovery> => {
      const candidates = [...workingSet.values()];
      const controller = new AbortController();
      const ms = deadline ? deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS) : GRADE_SNAPSHOT_TIMEOUT_MS;
      const onAbort = (): void => controller.abort();
      if (ms <= 0 || deadline?.signal.aborted === true) controller.abort();
      deadline?.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(onAbort, Math.max(0, ms));
      try {
        // P3 QA-1 m5: both spellings of each parent, so an edge spelled through a junction-spelled parent is matched.
        const parents = planned.admission?.parents;
        return await discoverConsumers(wRoot, candidates, { signal: controller.signal, ...(parents !== undefined ? { parents } : {}) });
      } catch {
        return { consumers: [], incomplete: candidates }; // Never expected (it never throws): fail closed.
      } finally {
        clearTimeout(timer);
        deadline?.signal.removeEventListener("abort", onAbort);
      }
    };
    const { consumers, incomplete } = workingSet.size === 0 || options.discover === false
      ? { consumers: [], incomplete: [] }
      : await discover();
    return {
      w: {
        root: wRoot,
        name: planned.name ?? basename(wRoot),
        ...(typeof snapshot?.branch === "string" ? { branch: snapshot.branch } : {}),
        ...(snapshot?.head ? { head: snapshot.head } : {}),
      },
      roots: [...roots.values()],
      ...(consumers.length > 0 ? { consumers } : {}),
      ...(incomplete.length > 0 ? { consumersIncomplete: incomplete } : {}),
    };
  };

  /** Cross-repo P2e.5: what a deferred entry freezes of its dispatch's perimeter (pending.ts DeferredPerimeter, without the pins). */
  type FrozenPerimeter = NonNullable<PendingEntry["perimeter"]>;

  /**
   * Cross-repo P3c.6 (D26): the dependency targets the producer added to W during the dispatch, frozen at return. W's targets
   * are read again from `linkBase` through the union (`dependencyTargets`, fs only) with the dispatch's frozen admission; each
   * admitted one that no root in `covering` holds (the perimeter's roots), and that is not W's own repository (`own`: W's
   * directory and top level, as planPerimeter skips them), is snapshotted, hardened, within what remains of `deadline` (the
   * deferral bound), and frozen as a link. `unobserved`: one could not be observed in time, or its top level is no longer
   * admitted (X7: not deferred). An unadmitted target (no parent or worktree holds it, no git top level, a top the admission
   * refuses, or an unadmitted edge) is not snapshotted: it is returned in `unadmitted` (P3 QA-1 M4), frozen as covering only so
   * that router_verify does not name it new. Never a perimeter seed: P stays fixed at dispatch for writer attribution (I4, I13).
   * `targets`: what W depends on at return, so that a dispatch-time dependency the producer removed is frozen as such (P3 QA-1
   * M3); every target's path, an unadmitted one's included (P3 QA-2 F-2: a spelling the admission refuses still declares the
   * dependency), and absent when the read was cut (`incomplete`, or unadmitted targets past the names bound). More new targets than `room` (P3 QA-1 m2: PERIMETER_MAX) are not snapshotted: `unobserved`. Never throws.
   */
  const dependenciesAddedAtReturn = async (
    linkBase: string,
    admission: NonNullable<DispatchPerimeter["admission"]>,
    covering: readonly string[],
    own: readonly string[],
    deadline: Deadline,
    // P3 QA-1 m2: how many new targets P may still take (PERIMETER_MAX, W and the dispatch's observed roots counted); past it
    // none is snapshotted and `unobserved` is set (fail closed: verified at once).
    room = Number.POSITIVE_INFINITY,
  ): Promise<{
    links: FrozenPerimeter["links"];
    unobserved: boolean;
    /**
     * P3 QA-1 M3: what W depends on at return (every target's path, an unadmitted one's included: P3 QA-2 F-2). Absent: not
     * read, cut by a bound, or unadmitted targets past the names bound.
     */
    targets?: readonly string[];
    /** P3 QA-1 M4: the new targets not admitted, as router_verify names them (covering only, never seeds: I13). */
    unadmitted?: readonly string[];
  }> => {
    const read = ((): { context: ReturnType<typeof admissionFromData>; dependencies: DependencyTargets } | undefined => {
      try {
        const context = admissionFromData(admission);
        return { context, dependencies: dependencyTargets(linkBase, context) };
      } catch {
        return undefined; // Never expected (it skips what it cannot read).
      }
    })();
    // Fail closed: W's dependencies at return are unknown, so a new one cannot be ruled out (not deferred).
    if (read === undefined) return { links: [], unobserved: true };
    const { context, dependencies } = read;
    // P3 QA-2 F-2: every target, an unadmitted one included (its path: a spelling into a dispatch-time dependency still declares it).
    const targets = dependencies.targets.map(target => target.at);
    // Held by a perimeter root, or W's own repository (inside W, or W inside it): W's snapshot covers it.
    const covered = (at: string): boolean =>
      covering.some(root => depthBelow(at, root) >= 0) || own.some(dir => depthBelow(at, dir) >= 0 || depthBelow(dir, at) >= 0);
    // The admitted top level of each new target, once per repository.
    const added = new Map<string, string>();
    // P3 QA-1 M4: a new target not admitted, by the path router_verify reads it at (its text for an unadmitted edge).
    const unadmitted = new Map<string, string>();
    for (const target of dependencies.targets) {
      if (covered(target.at)) continue;
      // An unadmitted edge target is text only: never observed (I11).
      if ("fixed" in target) {
        unadmitted.set(perimeterKey(target.at), target.at);
        continue;
      }
      let top: string | undefined;
      if (target.origin === "edge") {
        top = target.at; // Already its admitted top level (resolveEdgeTarget).
      } else {
        // A package link target, admitted as at dispatch (SD-P3c-9, F8): its top level found without git below its parent (or
        // above its working-set worktree), then admitted by the frozen admission.
        const parent = context.parentOf(target.at);
        const worktree = context.worktreeOf(target.at);
        if (parent === undefined && worktree === undefined) {
          unadmitted.set(perimeterKey(target.at), target.at);
          continue;
        }
        top = gitTopOf(target.at, worktree !== undefined ? dirname(worktree.worktree) : parent);
        if (top === undefined || !context.admitTop(top)) {
          unadmitted.set(perimeterKey(target.at), target.at);
          continue;
        }
      }
      if (covered(top) || added.has(perimeterKey(top))) continue;
      added.set(perimeterKey(top), top);
    }
    // M3: only a complete read rules a dependency out (an unread manifest could still declare it: none is frozen as removed). P3
    // QA-2 F-2: nor one whose unadmitted targets the bound cut (one of them could lie in a dispatch-time dependency).
    const atReturn = {
      ...(dependencies.incomplete || dependencies.unadmittedMore > 0 ? {} : { targets }),
      ...(unadmitted.size > 0 ? { unadmitted: [...unadmitted.values()] } : {}),
    };
    if (added.size === 0) return { links: [], unobserved: false, ...atReturn };
    // P3 QA-1 m2: more new targets than P may take: none is snapshotted (not deferred, X7).
    if (added.size > room) return { links: [], unobserved: true, ...atReturn };
    const lowPriority = configuredLowPriority();
    const observed = await Promise.all([...added.values()].map(async top => ({ top, now: await hardenedSnapshotFor(top, deadline, lowPriority) })));
    const links: FrozenPerimeter["links"][number][] = [];
    let unobserved = false;
    for (const { top, now } of observed) {
      // As a seed at return: no snapshot in time, or a top level the admission refuses, is not observed (X7).
      if (now === undefined || now.root === undefined || !context.admitTop(now.root)) {
        unobserved = true;
        continue;
      }
      links.push({
        at: top,
        root: now.root,
        name: basename(now.root),
        head: now.head,
        fingerprint: now.fingerprint,
        admit: context.admitTop,
      });
    }
    return { links, unobserved, ...atReturn };
  };

  /**
   * Cross-repo P2e.5 (X4, X5): the perimeter frozen when a deferred producer returns. The observation is perimeterAtGate's in
   * return mode (no consumer discovery inside the deferral bound: router_verify discovers over the frozen working set). Next to
   * it: the working-set roots (origin "working-set", never W), and the link targets (origin "link" or `linked`, never fixed)
   * with the top level, head and fingerprint of their return-time snapshot and their admission. `linkUnobserved`: a link root
   * whose status is "unobserved" (no snapshot at either end, or a top it does not admit): X7, not deferred. Undefined when the
   * dispatch has no perimeter or none of it remains beyond W.
   * Cross-repo P3c.6 (D26): W's dependency targets are read again at return through the union (`dependencyTargets`) with the
   * frozen admission; an admitted target the producer added during the dispatch (a `node_modules` link, a declared edge) and
   * no seed covers is snapshotted (hardened) within the remaining deferral bound and frozen with the links, so router_verify
   * (S11) compares it with its return-time state; one not observed in time sets `linkUnobserved` (verified at once, X7). It is
   * never a perimeter seed: P stays fixed at dispatch for writer attribution (I4, I13). An unadmitted new target is not
   * snapshotted.
   */
  const perimeterAtReturn = async (
    planned: { name?: string; snapshots: PerimeterSnapshots; admission?: DispatchPerimeter["admission"] } | undefined,
    snapshot: TreeSnapshot | undefined,
    base: string,
    // P3c.6 (D26): the deferral bound, what remains of it bounds the snapshots of the dependencies added during the dispatch.
    // Absent: none is read (as before P3c.6).
    deadline?: Deadline,
  ): Promise<{
    observation: PerimeterObservation;
    workingSet: FrozenPerimeter["workingSet"];
    links: FrozenPerimeter["links"];
    linkUnobserved: boolean;
    /** P3c.4 (SD-P3c-9): the dispatch's admission (planPerimeter), frozen with the perimeter. Absent: none recorded. */
    admission?: DispatchPerimeter["admission"];
    /** P3 QA-1 M4: the unadmitted dependency targets the producer added during the dispatch (covering only). Absent: none. */
    unadmitted?: readonly string[];
  } | undefined> => {
    const observation = await perimeterAtGate(planned, snapshot, base, undefined, { discover: false });
    if (planned === undefined || observation === undefined) return undefined;
    const wKey = perimeterKey(observation.w.root);
    const workingSet = new Map<string, FrozenPerimeter["workingSet"][number]>();
    const links = new Map<string, FrozenPerimeter["links"][number]>();
    let linkUnobserved = false;
    let unadmitted: readonly string[] = [];
    for (const { entry, before, now } of planned.snapshots) {
      const seed = entry.seed;
      const fixed = seed.fixed;
      // As perimeterAtGate names the root: its known top level when admitted, else where it was planned (a fixed root: there).
      const known = fixed === undefined ? now?.root ?? before?.root : undefined;
      const refused = known !== undefined && seed.admit !== undefined && !seed.admit(known);
      const root = known !== undefined && !refused ? known : seed.at;
      const key = perimeterKey(root);
      // W's own repository is W's snapshot (a fixed placeholder at W's path is kept, as perimeterAtGate keeps it).
      if (fixed === undefined && key === wKey) continue;
      // P2e QA-1 #1: a working-set root past the cap (fixed) is still a consumer candidate, as perimeterAtGate scans it.
      if (seed.origin === "working-set" && !workingSet.has(key)) {
        workingSet.set(key, { root, ...(seed.name !== undefined ? { name: seed.name } : {}) });
      }
      // P3c.4 (SD-P3c-2, S11): a dependency of W, a package link target or a declared edge's repository (origin "link" or
      // "edge", or a working-set root `linked` or `edged`), is frozen and observed again at router_verify, where W's
      // dependency targets are read through the same union (`dependencyTargets`, F1).
      const isDependency = seed.origin === "link" || seed.linked === true || seed.origin === "edge" || seed.edged === true;
      if (fixed !== undefined) {
        // P2e QA-1 #1: a dependency past the cap was never observed: not deferred (X7). An unadmitted one is never observed.
        if (fixed === "unobserved" && isDependency) linkUnobserved = true;
        continue;
      }
      if (!isDependency) continue;
      if (refused || before === undefined || now === undefined || now.root === undefined) {
        linkUnobserved = true;
        continue;
      }
      if (!links.has(key)) {
        links.set(key, {
          at: seed.at,
          root,
          name: seed.name ?? basename(root),
          head: now.head,
          fingerprint: now.fingerprint,
          ...(seed.admit !== undefined ? { admit: seed.admit } : {}),
        });
      }
    }
    // P3c.6 (D26): a dependency target the producer added during the dispatch, frozen with the links so that router_verify (S11)
    // compares it with its state at return; never a seed (I13: P stays the dispatch's for writer attribution, I4). Not read when
    // the dispatch is verified at once anyway, without a frozen admission (an entry planned before P3c.4), or without a bound.
    // The same read freezes which dispatch-time dependencies W no longer declares (M3) and the unadmitted new targets (M4).
    if (!linkUnobserved && planned.admission !== undefined && deadline !== undefined) {
      // What covers a target at router_verify: the roots frozen here (the perimeter's, fixed ones where they were planned).
      const covering = [
        ...observation.roots.map(root => root.root),
        ...planned.snapshots.map(({ entry }) => entry.seed.at),
        ...[...links.values()].map(link => link.root),
      ];
      // P3 QA-1 m2: P holds at most PERIMETER_MAX snapshotted roots, W and the dispatch's observed roots included.
      const observedSeeds = planned.snapshots.filter(({ entry }) => entry.seed.fixed === undefined).length;
      const room = Math.max(0, PERIMETER_MAX - 1 - observedSeeds);
      const added = await dependenciesAddedAtReturn(base, planned.admission, covering, [base, observation.w.root], deadline, room);
      if (added.unobserved) linkUnobserved = true;
      // P3 QA-1 M3: a dispatch-time dependency W no longer declares at return (the producer removed or retargeted it) is not an
      // input of the change: frozen as removed, router_verify skips it (no "no longer links", no re-observation).
      const atReturn = added.targets;
      if (atReturn !== undefined) {
        for (const [key, link] of links) {
          if (!atReturn.some(target => depthBelow(target, link.root) >= 0)) links.set(key, { ...link, removedAtReturn: true });
        }
      }
      for (const link of added.links) {
        const key = perimeterKey(link.root);
        if (key !== wKey && !links.has(key)) links.set(key, link);
      }
      if (added.unadmitted !== undefined) unadmitted = added.unadmitted;
    }
    return {
      observation,
      workingSet: [...workingSet.values()],
      links: [...links.values()],
      linkUnobserved,
      ...(planned.admission !== undefined ? { admission: planned.admission } : {}),
      ...(unadmitted.length > 0 ? { unadmitted } : {}),
    };
  };

  /**
   * The producer's change since the dispatch: the gate-time snapshot (bounded by `deadline`), the
   * commits since the dispatch head, and the store's delta. Shared by prepareVerification and the
   * deferred finish, so both attribute exactly the same files.
   */
  const observeChange = async (
    store: ReturnType<typeof createChangedFileStore>,
    id: string,
    childID: string,
    cwd: string | undefined,
    deadline: Deadline | undefined,
    observePerimeter = true,
    // QA-SYNC1-3: a restored held entry's journaled dispatch-time head stands in for the store's (gone after a restart).
    restoredHead?: HeadState,
  ): Promise<Omit<PreparedVerification, "reference">> => {
    const base = resolve(directory, cwd || ".");
    // QA-1 F9: the perimeter's gate snapshots start now, concurrently with W's own (never rejects).
    const perimeterSnapshots = observePerimeter
      ? perimeterSnapshotsAtGate(store, id, deadline).catch(() => undefined)
      : Promise.resolve(undefined);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    deadline?.signal.addEventListener("abort", onAbort, { once: true });
    let snapshot: TreeSnapshot | undefined;
    try {
      const bound = deadline ? deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS) : GRADE_SNAPSHOT_TIMEOUT_MS;
      // QA-2.1-2: digest exactly the paths the dispatch snapshot digested (<= MAX_DIGEST_FILES),
      // so delta can tell which already-dirty file a shell edit changed.
      const digests = store.baselineSnapshot(id)?.digests;
      // QA-3.1-8: at the configured priority, like every other verification process.
      const lowPriority = configuredLowPriority();
      const options = digests === undefined
        ? { lowPriority }
        : { lowPriority, digestPaths: digests === "unavailable" ? [] : [...digests.keys()] };
      // QA-3.1-3 at the finish: parallel finishes share one gate-time snapshot per key, and a run
      // only serves finishes that asked before it started (createSharedFlight), so each still sees
      // the tree as it was after its own producer returned. Unshared, 20 parallel deferred finishes
      // spawned 140 git processes and hit DEFERRED_FINISH_MS on a 4-core Windows runner.
      const digestKey = options.digestPaths === undefined
        ? "all"
        : createHash("sha256").update([...options.digestPaths].sort().join("\0")).digest("hex");
      const key = `${lowPriority ? "low" : "normal"}\0${base}\0${digestKey}`;
      snapshot = bound > 0 && !controller.signal.aborted
        ? await withTimeout(
          sharedGateSnapshots(key, shared => snapshotTree(base, shared, options), controller.signal),
          bound,
          "grade fingerprint",
        )
        : undefined;
    } catch {
      snapshot = undefined; // Explicit unavailable disclaimer, never a raw tree.
    } finally {
      deadline?.signal.removeEventListener("abort", onAbort);
      controller.abort();
    }
    const before = store.baselineSnapshot(id);
    // I7 (P0.2, S9): did the tree switch branch since the dispatch? Decided from the cheap head state, before the commit diff:
    // a diff across branches would be the other branch's net change, verified as the producer's, and must never reach the store.
    let headSwitch: string | undefined;
    let headRead = false;
    let gateHead: HeadState | undefined;
    const liveHead = store.baselineHead(id);
    const baselineHead = liveHead ?? (restoredHead !== undefined ? Promise.resolve<HeadState>(restoredHead) : undefined);
    // QA-SYNC1-17: a head restored from the journal spans the dispatch and the restart; the live wording stays unchanged.
    const switchWindow = liveHead === undefined && restoredHead !== undefined ? AFTER_RESTART_WINDOW : "during the dispatch";
    if (baselineHead !== undefined) {
      const bound = deadline ? deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS) : GRADE_SNAPSHOT_TIMEOUT_MS;
      if (bound > 0 && deadline?.signal.aborted !== true) {
        const signalOpt = deadline ? { signal: deadline.signal } : {};
        const startRead = await withTimeout(baselineHead, bound, "dispatch head").catch(() => undefined);
        // QA2 F3: "none" = no repository or an unborn HEAD at dispatch (e.g. the producer ran git init or made the first
        // commit): there was no branch to switch from. Unknown (a failed or late read): the dispatch snapshot's head and branch
        // stand in when it recorded them (no root or reflog then: the name rule decides).
        const startHead: HeadState | "none" | undefined = startRead === "none" || startRead !== undefined
          ? startRead
          : before !== undefined && before.branch !== undefined
            ? { root: before.root ?? base, head: before.head, branch: before.branch }
            : undefined;
        const nowHead = await withTimeout(
          readHeadState(base, { ...signalOpt, timeoutMs: bound, lowPriority: configuredLowPriority() }),
          bound,
          "gate head",
        ).catch(() => undefined);
        if (nowHead !== undefined) {
          headRead = true;
          gateHead = nowHead;
          if (startHead === "none") {
            // No branch existed at dispatch: nothing to compare.
          } else if (startHead === undefined) {
            // The dispatch-time head is unknown (an unreadable or late read, and no snapshot head): fail closed.
            headSwitch = `cannot confirm the branch of ${nowHead.root}: the working tree could not be read when the dispatch started, so the checks could verify another branch. Re-dispatch, or send a fresh [acceptance] block.`;
          } else {
            let window: ReflogEntry[] | undefined;
            if (startHead.reflog !== undefined && nowHead.reflog !== undefined && nowHead.reflog >= startHead.reflog) {
              window = await readReflogWindow(nowHead.root, nowHead.reflog - startHead.reflog, {
                ...signalOpt, timeoutMs: bound, lowPriority: configuredLowPriority(),
              });
            }
            // The reflog grew but its entries cannot be read: a checkout or reset cannot be ruled out (fail closed).
            const unreadWindow = window === undefined && startHead.reflog !== undefined && nowHead.reflog !== undefined
              && nowHead.reflog > startHead.reflog;
            const move = unreadWindow
              ? { kind: "rewritten" as const, detail: "the reflog entries could not be read" }
              : treeMove(startHead, nowHead, window);
            if (move !== undefined) headSwitch = treeMoveReason(nowHead.root, startHead, nowHead, move, switchWindow);
          }
        }
      }
    }
    // Head state unavailable at the gate (or no head reader for this dispatch): the snapshot comparison, when both exist.
    const snapshotSwitch = !headRead && before !== undefined && snapshot !== undefined && branchSwitched(before, snapshot)
      ? branchSwitchReason(snapshot.root ?? base, before, snapshot, "during the dispatch")
      : undefined;
    const branchSwitch = headSwitch ?? snapshotSwitch;
    // B8: on a switch the commit diff is not run; "unavailable" keeps the whole change set unavailable (the gate refuses anyway).
    const committed = branchSwitch !== undefined ? "unavailable" as const : await committedSinceDispatch(before, snapshot, deadline);
    const contaminatedBy = store.snapshotContaminatedBy(id);
    const perimeter = await perimeterAtGate(await perimeterSnapshots, snapshot, base, deadline);
    return {
      ...store.delta(id, childID, snapshot, base, committed),
      snapshot,
      concurrentDispatches: store.concurrentDispatches(id, snapshot?.root),
      ...(contaminatedBy !== undefined ? { contaminatedBy } : {}),
      ...(childID !== "" ? { producerSessionID: childID } : {}),
      ...(branchSwitch !== undefined ? { branchSwitch } : {}),
      ...(gateHead !== undefined ? { head: gateHead } : {}),
      ...(perimeter !== undefined ? { perimeter } : {}),
    };
  };

  /**
   * beginVerificationBounded, with the wait counted from `startedAt` (a Date.now() value): the
   * dispatch waits at most `waitMs` from its start, not `waitMs` after the capture's synchronous
   * start-up returned. That start-up (config, the snapshot's first git spawn) is the dispatch's
   * time too, and under load it is not negligible (CI round 1, 3.1.2.f: 20 parallel dispatches on
   * a 4-core runner held their before hooks up to 104 ms past VERIFY_WAIT). Date.now rather than
   * performance.now, so fake clocks drive it together with the timer.
   */
  const boundedCaptureWait = async (
    store: ReturnType<typeof createChangedFileStore>,
    id: string,
    cwd: string | undefined,
    dod: DoD,
    waitOverrideMs: number | undefined,
    startedAt: number,
  ): Promise<void> => {
    let waitMs: number;
    let begun: Promise<void>;
    try {
      waitMs = waitOverrideMs ?? resolveVerifyBudget(getConfig()).captureWaitMs;
      begun = beginVerification(store, id, cwd, dod);
    } catch (err) {
      logger.warn("[verify] dispatch reference capture could not start", { id, error: errorText(err) });
      return;
    }
    // A clock stepped backwards never lengthens the wait past waitMs.
    const remaining = Math.min(waitMs, Math.max(0, waitMs - (Date.now() - startedAt)));
    const outcome = await awaitBounded(begun, remaining);
    if (outcome.kind === "timeout") {
      logger.debug?.("[verify] dispatch reference not ready; proceeding without waiting further", { id, waitMs });
    } else if (outcome.kind === "error") {
      logger.warn("[verify] dispatch reference capture failed; proceeding without a reference", { id, error: errorText(outcome.error) });
    }
  };

  const beginVerificationBounded: VerificationWiring["beginVerificationBounded"] = (store, id, cwd, dod, waitOverrideMs) =>
    boundedCaptureWait(store, id, cwd, dod, waitOverrideMs, Date.now());

  const resolveDirectives = (text: string): VerifyDirectives => {
    try {
      const budget = resolveVerifyBudget(getConfig());
      return parseVerifyDirectives(
        text,
        { defaultVerify: budget.defaultVerify, captureWaitMs: budget.captureWaitMs, baselineTimeoutMs: budget.baselineTimeoutMs },
        message => logger.warn(message),
      );
    } catch (err) {
      // No config, no deferral: today's synchronous gate. QA-2.4-9: with the section 1.4 default
      // capture wait (clamped to the default baselineTimeoutMs), as 2.1 waited: a producer started
      // before its capture resolves contaminates it, and pre-existing failures could no longer be
      // told apart.
      logger.warn("[verify] dispatch directives could not be resolved; verifying synchronously", { error: errorText(err) });
      return { mode: "required", waitMs: FALLBACK_CAPTURE_WAIT_MS, modeSource: "default", waitSource: "default" };
    }
  };

  /**
   * Section 1.5-17 "scoping impossible", decided with no process (runner.ts:11): planStaticScoping
   * for each testsPass check, with the command and cwd the gate would use. The first S6 result wins;
   * a command outside the allowlist is S6 too (the gate reports it unverifiable). Bounded by the
   * deferred-finish deadline; an unfinished plan counts as impossible (raises the risk, never lowers it).
   *
   * Cross-repo P2e: with `placements` (index-aligned with `dod.checks`), each testsPass check is planned at its placement's
   * cwd; a placement with `scope === "full"` is not planned (it runs in full); a foreign placement is S6
   * (attribution-unavailable), unless it is a cross-link plan (Y6, below). A check without a placement, or no placements at
   * all: the base dir, as before.
   *
   * P2e QA-1 #6: with `fullScope` (OD-P2e-2) no testsPass check is planned as affected (each runs in full); when every testsPass
   * check runs in full, the result is the neutral FULL_SCOPE plan, never the unfinished S6 one.
   *
   * Cross-repo P3a (Y6): a foreign testsPass with an explicit scope=affected is planned as the gate runs it (deterministic.ts):
   * at its placement's cwd, with `crossLinkRoot` = W's root (`changeRoot`, else the base dir, as the gate falls back) and the
   * consumer link spellings of it (perimeter.ts crossLinkAliases), the changed paths made absolute against that root (F7).
   * A scopable cross-link plan then raises no S6; a runner the link does not reach (jest, pytest, another vitest major) still
   * does. Any other foreign placement stays S6 (attribution-unavailable).
   */
  const staticScoping = async (
    dod: DoD,
    cwd: string | undefined,
    changedFiles: readonly ChangedPath[],
    deadline: Deadline,
    placements?: readonly (CheckPlacement | undefined)[],
    fullScope?: boolean,
    changeRoot?: string,
  ): Promise<StaticScoping | FullScopePlan> => {
    const unfinished: StaticScoping = { unverifiable: true, code: "search-failed", reason: STATIC_SCOPING_UNFINISHED_REASON };
    const budget = resolveVerifyBudget(getConfig());
    const base = resolveBaseDir(cwd, directory);
    // Y6: W's root as the gate takes it (gate.ts: artefact.changeRoot ?? effectiveBaseDir), and (F7) the changed paths absolute
    // against it, computed once and only for a cross-link plan.
    const linkRoot = changeRoot ?? base;
    let absoluteChanged: readonly ChangedPath[] | undefined;
    const linkChangedFiles = (): readonly ChangedPath[] => (absoluteChanged ??= changedFiles.map(file => ({
      ...file,
      path: isAbsolute(file.path) ? file.path : resolve(linkRoot, file.path),
      ...(file.previousPath !== undefined
        ? { previousPath: isAbsolute(file.previousPath) ? file.previousPath : resolve(linkRoot, file.previousPath) }
        : {}),
    })));
    const plans: StaticScoping[] = [];
    let ranFull = false;
    for (const [index, check] of dod.checks.entries()) {
      if (check.kind !== "testsPass") continue;
      const command = resolveRepoCommand(check, "testsPass", undefined);
      if (!isCommandAllowed(command, DEFAULT_ALLOWLIST)) {
        plans.push({ unverifiable: true, code: "unsupported-command", reason: `command not allowlisted: ${scrubText(command)}` });
        continue;
      }
      const placement = placements?.[index];
      if (fullScope === true || placement?.scope === "full") {
        ranFull = true;
        continue;
      }
      // Y6: only an explicit scope=affected crosses the link (deterministic.ts runDeterministic); any other foreign check is S6.
      const crossLink = placement?.foreign === true && placement.scope === "affected";
      if (placement?.foreign === true && !crossLink) {
        plans.push({
          unverifiable: true,
          code: "attribution-unavailable",
          reason: "the check runs in another repository, whose changes are not attributed to this dispatch",
        });
        continue;
      }
      const at = placement?.cwd ?? base;
      const ms = deadline.remaining();
      if (ms <= 0) {
        plans.push(unfinished);
        continue;
      }
      try {
        const input: StaticScopingInput = crossLink
          ? {
            command,
            cwd: at,
            changedFiles: linkChangedFiles(),
            budget: { maxWorkers: budget.maxWorkers },
            fs: fsSeam,
            crossLinkRoot: linkRoot,
            // Fail-soft, as the gate's alias provider (deterministic.ts crossLinkTarget): an error gives no aliases.
            ...(() => {
              try {
                return { crossLinkAliases: crossLinkAliases(at, linkRoot) };
              } catch {
                return {};
              }
            })(),
          }
          : { command, cwd: at, changedFiles, budget: { maxWorkers: budget.maxWorkers }, fs: fsSeam };
        plans.push(await withTimeout(planStaticScoping(input), ms, "static scoping"));
      } catch {
        plans.push(unfinished);
      }
    }
    // P2e QA-1 #6: every testsPass check runs in full: the neutral plan (never the unfinished S6 one).
    if (plans.length === 0 && ranFull) return FULL_SCOPE_PLAN;
    return plans.find(p => "unverifiable" in p) ?? plans[0] ?? unfinished;
  };

  /** #84 P2.1 (handoff 24): deferred budget snapshots by handle, read by `router_verify` (bounded, oldest out). */
  const deferredBudgets = new Map<string, BudgetSnapshot>();
  /** #84 P3.3 DF2-F1: the work roots of deferred role dispatches by handle, read by `router_verify` (same bound as the budgets). */
  const deferredWorkRoots = new Map<string, string>();
  const finishDeferred: VerificationWiring["finishDeferred"] = async (store, input) => {
    const producerTier = canonicalTier(input.producerTier);
    // The live reference promise (no signal: never awaited here). Its settled value at this moment
    // is the R10 `reference` input; a capture still in flight counts as absent.
    const reference = store.reference(input.dispatchID);
    const referenceCaptured = settledReferences.get(reference)?.kind === "captured";
    const deadline = createDeadline(deps.deferredFinishMs ?? DEFERRED_FINISH_MS);
    let risk: RiskAssessment = unattributedRisk();
    let deferred = false;
    try {
      // Cross-repo P2e.5 (X4): a dispatch with a perimeter has it observed in return mode, its snapshots started now so they run
      // concurrently with W's own (never rejects; bounded by the same DEFERRED_FINISH_MS deadline). Without one: nothing extra.
      const changeCwd = input.captureRoot ?? input.cwd;
      const perimeterSnapshots = store.perimeterOf(input.dispatchID) !== undefined
        ? perimeterSnapshotsAtGate(store, input.dispatchID, deadline).catch(() => undefined)
        : undefined;
      observeV2(deps.observations, () => ({ family: "completion-effect", effect: "change-set-capture", source: "deferred-change",
        ...completionIdentity(input.orchestratorSessionID, input.dispatchID, input.producerSessionID) }));
      const observed = await observeChange(store, input.dispatchID, input.producerSessionID, changeCwd, deadline, false);
      // Phase 2.1.4.b / QA-2.1-7: the set frozen at child end holds only the child's tool-observed paths, a subset of the
      // observed change set (which also holds the tree delta, shell edits and commits), so it never replaces it. A delta whose
      // dispatch snapshot a foreign write contaminated makes the change set unavailable, as the foreground gate treats it.
      const delta = input.delta;
      const change = delta === undefined || delta.files !== "unavailable" ? observed : {
        ...observed,
        changeBaseline: "unavailable" as const,
        changedFiles: [],
        ...(delta.contaminatedBy !== undefined ? { contaminatedBy: delta.contaminatedBy } : {}),
      };
      // I7 (P0.2): a branch switch during the dispatch is never deferred: a handle could verify the other branch later. The
      // caller's required gate refuses it now (its own observeChange sees the switch). Before the no-change shortcut below.
      if (change.branchSwitch !== undefined) return { deferred: false, reason: "branch-switched", detail: change.branchSwitch };
      // Cross-repo P2e.5 (X5, X7): the perimeter as it was at return is frozen for router_verify, unless it cannot be: I4 already
      // holds (a root changed while an unattributable writer ran), or a link target was not observed. The caller's required
      // gate then verifies the dispatch now. Before the no-change shortcut below.
      let frozen: Awaited<ReturnType<typeof perimeterAtReturn>>;
      if (perimeterSnapshots !== undefined) {
        const base = resolve(directory, changeCwd || ".");
        // P3c.6 (D26): a dependency added during the dispatch is snapshotted within what remains of this deadline.
        frozen = await perimeterAtReturn(await perimeterSnapshots, change.snapshot, base, deadline);
        const writers = change.unattributedWriters ?? [];
        if (frozen !== undefined && perimeterChangeReasons({ perimeter: frozen.observation, unattributedWriters: [...writers] }, base).length > 0) {
          return {
            deferred: false,
            reason: "cross-repo",
            detail: "a repository of the perimeter changed during the dispatch while an unattributable writer ran; verified synchronously",
          };
        }
        if (frozen?.linkUnobserved === true) {
          return { deferred: false, reason: "cross-repo", detail: "a linked repository could not be observed within the deferral bound; verified synchronously" };
        }
      }
      // P2e.5 (X3): the frozen pins settle only once the registration succeeded (below); never rejects.
      let settlePins: (pins: readonly LinkPin[]) => void = () => undefined;
      const frozenPins = frozen !== undefined
        ? new Promise<readonly LinkPin[]>(settle => {
          settlePins = settle;
        })
        : undefined;
      // QA-2.4-10: an attributed empty change set is passed by the required gate with no process
      // (section 1.5-6): nothing to defer. The caller runs that gate, with the same outcome.
      // QA-G-1: only for a testsPass-only DoD. Any other check (build, lint, run, fileExists,
      // schemaMatch) or a criterion would be run or graded by that gate synchronously, so such a
      // DoD stays deferred as a whole, with the attributed empty change set (risk low).
      if (
        change.changeBaseline === "available" && change.changedFiles.length === 0 && !deadline.signal.aborted &&
        noChangeGateSpawnsNothing(input.dod, { placements: input.placements, fullScope: input.fullScope })
      ) {
        return { deferred: false, reason: "no-change", detail: "the producer changed no file" };
      }
      let changedFiles: ChangedPath[] | "unavailable" = "unavailable";
      let digests: Promise<FileDigests | undefined> | undefined;
      // Section 1.5-6 / QA-1.6-14: without a change baseline the set is unknown, never [].
      if (change.changeBaseline === "available" && !deadline.signal.aborted) {
        const paths: ChangedPath[] = change.changedFiles.map(f => ({
          path: f.path,
          status: f.status,
          ...(f.previousPath !== undefined ? { previousPath: f.previousPath } : {}),
        }));
        changedFiles = paths;
        // Y6: W's root (the snapshot's git top) is the cross-link root of a foreign scope=affected testsPass.
        const scopingPlan = await staticScoping(
          input.dod, input.cwd, paths, deadline, input.placements, input.fullScope, change.snapshot?.root,
        );
        risk = assessRisk({ changedFiles: paths, reference: referenceCaptured, producerTier, scopingPlan, root: change.snapshot?.root });
        // QA-2.4-8: the drift baseline is taken BEFORE the result is released (fs reads only, under
        // the same DEFERRED_FINISH_MS bound). An edit that lands right after the return is then
        // drift, never part of the baseline. Not taken in time: no digests, so drift is
        // "unchecked" and a later pass is downgraded.
        const taken = await untilAborted(digestFiles(paths.map(p => p.path)), deadline.signal, () => undefined);
        if (taken !== undefined) digests = Promise.resolve(taken);
      }
      observeV2(deps.observations, () => ({ family: "completion-effect", effect: "deferred-register", source: "pending-register",
        ...completionIdentity(input.orchestratorSessionID, input.dispatchID, input.producerSessionID) }));
      const reg = pending.register({
        orchestratorSessionID: input.orchestratorSessionID,
        dispatchID: input.dispatchID,
        producerSessionID: input.producerSessionID,
        producerTier,
        description: input.description,
        cwd: resolveBaseDir(input.cwd, directory),
        root: change.snapshot?.root,
        // I7 (P0.2, S12): the checkout the producer returned on; router_verify refuses a tree on another branch by then.
        // B4/B12: from the cheap head state the gate read (root and reflog count too); the snapshot's only without one.
        ...(change.head !== undefined
          ? {
            returnedTree: {
              root: change.head.root,
              head: change.head.head,
              branch: change.head.branch,
              ...(change.head.reflog !== undefined ? { reflog: change.head.reflog } : {}),
            },
          }
          : change.snapshot !== undefined
            ? { returnedTree: { head: change.snapshot.head, branch: change.snapshot.branch } }
            : {}),
        dispatchedAt: input.dispatchedAt,
        dod: input.dod,
        reference,
        changedFiles,
        risk,
        ...(digests !== undefined ? { digests } : {}),
        // QA-3.1-2 / QA-3.1-3: the window ends here (the change set is fixed now); router_verify
        // adds the caveats to its verdict.
        ...(change.concurrentDispatches !== undefined && change.concurrentDispatches > 0 ? { concurrentDispatches: change.concurrentDispatches } : {}),
        ...(change.contaminatedBy !== undefined ? { contaminatedBy: change.contaminatedBy } : {}),
        // I5 (P0.3): router_verify's gate adds the caveat to a pass on an empty change set.
        ...(change.unattributedWriters !== undefined && change.unattributedWriters.length > 0 ? { unattributedWriters: change.unattributedWriters } : {}),
        // Cross-repo P2e.5: the perimeter frozen at return (router_verify gates with it) and the dispatch's placements.
        ...(frozen !== undefined && frozenPins !== undefined
          ? {
            perimeter: {
              observation: frozen.observation,
              // The W directory the dispatch's planPerimeter read <W>/node_modules from (the cwd observeChange ran at, as `base` below; beginDispatch planned with the same captureRootOf).
              linkBase: resolve(directory, changeCwd || "."),
              workingSet: frozen.workingSet,
              links: frozen.links,
              pins: frozenPins,
              // P3c.4 (SD-P3c-9): the admission the dispatch's planPerimeter read W's links and edges with; router_verify reads
              // W's dependency targets again through it (the registry freezes a copy).
              ...(frozen.admission !== undefined ? { admission: frozen.admission } : {}),
              ...(frozen.unadmitted !== undefined ? { unadmittedAtReturn: frozen.unadmitted } : {}),
            },
          }
          : {}),
        ...(input.placements !== undefined ? { placements: input.placements } : {}),
      });
      if (!reg.ok) {
        // P2e.5 (X3): nothing reads it; the dispatch's own pins are left untouched for the required gate.
        settlePins([]);
        // QA-2.4-4: never a delegation without a verdict path: the caller runs the required gate.
        logger.warn("[verify] deferred delegation not registered; verifying synchronously", { code: reg.code, detail: reg.detail });
        return { deferred: false, reason: "unregistered", detail: `${reg.code}: ${reg.detail}` };
      }
      if (frozen !== undefined) {
        // P2e.5 (X3): the dispatch's link pins are taken now, before store.clear (below), then freed; the entry keeps the SAME
        // array (pinNow admission is keyed by its identity). Never rejects: a failure is [].
        const dispatchID = input.dispatchID;
        void linkPinsAtGate(store, dispatchID, undefined).then(
          pins => {
            freeLinkPins(dispatchID, pins);
            settlePins(pins);
          },
          () => {
            freeLinkPins(dispatchID, []);
            settlePins([]);
          },
        );
      } else if (perimeterSnapshots !== undefined) {
        // A perimeter with nothing to freeze beyond W: no gate takes this dispatch's pins any more.
        freeLinkPins(input.dispatchID, []);
      }
      deferred = true;
      // #84 P2.1 (handoff 24, R7): the budget captured at return travels with the handle to `router_verify`.
      if (input.budget !== undefined) {
        deferredBudgets.delete(reg.handle);
        deferredBudgets.set(reg.handle, input.budget);
        while (deferredBudgets.size > MAX_DEFERRED_BUDGETS) deferredBudgets.delete(deferredBudgets.keys().next().value as string);
      }
      if (input.workRoot !== undefined) {
        deferredWorkRoots.delete(reg.handle);
        deferredWorkRoots.set(reg.handle, input.workRoot);
        while (deferredWorkRoots.size > MAX_DEFERRED_BUDGETS) deferredWorkRoots.delete(deferredWorkRoots.keys().next().value as string);
      }
      // 2.4.5 (pending.ts R14): queued, never awaited: the queue's own timer starts the run later.
      // An unattributed change set is not queued (nothing could run; it stays listed instead).
      if (background !== undefined && changedFiles !== "unavailable") {
        try {
          observeV2(deps.observations, () => ({ family: "completion-effect", effect: "verification-enqueue", source: "deferred-background", handle: reg.handle,
            ...completionIdentity(input.orchestratorSessionID, input.dispatchID, input.producerSessionID) }));
          background.enqueue({ sessionID: input.orchestratorSessionID, handle: reg.handle, files: changedFiles.map(p => p.path) });
        } catch (err) {
          // The handle is registered: the delegation stays unverified and listed, as without background.
          logger.warn("[verify] deferred delegation not queued for background verification", { handle: reg.handle, error: errorText(err) });
        }
      }
      return { deferred: true, footer: buildDeferredFooter({ handle: reg.handle, risk }), handle: reg.handle, risk };
    } catch (err) {
      // QA-2.4-4: as for a refused registration, the required gate runs instead.
      logger.warn("[verify] deferred finish failed; verifying synchronously", { error: errorText(err) });
      return { deferred: false, reason: "error", detail: errorText(err) };
    } finally {
      deadline.dispose();
      // A deferred dispatch's record goes once the finish has read it (delta) AND its reference
      // settled: clearing it earlier aborts an in-flight capture (dispatch.ts evict) and ends its
      // contamination tracking (section 1.5-14). A dispatch that is not deferred keeps it for the
      // required gate, which clears it as before.
      if (deferred) void reference.then(() => store.clear(input.dispatchID));
    }
  };

  /**
   * R11, the downgrade half: proven pre-existing ids that an earlier rejection of the same session
   * and root introduced turn a non-fail verdict into unverifiable with buildLineageCaveat. It never
   * creates a pass or a fail. Shared by applyLineage and verifyHandles.
   */
  const lineageDowngrade = (
    res: GateResult,
    ctx: Pick<LineageContext, "orchestratorSessionID" | "root" | "dispatchedAt" | "strictUnverifiable">,
  ): GateResult => {
    const failures = res.verdict.failures;
    if (failures === undefined || ctx.root === undefined || ctx.orchestratorSessionID === "") return res;
    const outcome = res.verdict.outcome ?? (res.verdict.pass ? "pass" : "fail");
    if (outcome === "fail" || failures.preexisting.length === 0) return res;
    const match = pending.findLineage({
      orchestratorSessionID: ctx.orchestratorSessionID,
      root: ctx.root,
      dispatchedAt: ctx.dispatchedAt,
      preexisting: failures.preexisting,
    });
    if (match === undefined) return res;
    const caveat = buildLineageCaveat(match);
    return gateResult(
      { ...res.verdict, pass: false, outcome: "unverifiable", caveats: [...(res.verdict.caveats ?? []), caveat] },
      res.dodSource,
      ctx.strictUnverifiable ?? false,
    );
  };

  const applyLineage: VerificationWiring["applyLineage"] = (res, ctx) => {
    const failures = res.verdict.failures;
    if (failures === undefined || ctx.root === undefined || ctx.orchestratorSessionID === "") return res;
    const outcome = res.verdict.outcome ?? (res.verdict.pass ? "pass" : "fail");
    if (outcome === "fail") {
      if (failures.introduced.length > 0) {
        pending.recordRejection({
          orchestratorSessionID: ctx.orchestratorSessionID,
          root: ctx.root,
          label: `dispatch ${ctx.dispatchID}`,
          landedAt: ctx.returnedAt,
          introduced: failures.introduced,
        });
      }
      return res;
    }
    return lineageDowngrade(res, ctx);
  };

  /** 2.4.3a: the current tree for one call, once per cwd (the materialize same-repository guard, P0). */
  const snapshotFor = async (cwd: string, deadline: Deadline, lowPriority: boolean): Promise<TreeSnapshot | undefined> => {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    deadline.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const bound = deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS);
      if (bound <= 0 || controller.signal.aborted) return undefined;
      // No digests: the drift check digests the producer's files itself (checkDrift).
      return await withTimeout(snapshotTree(cwd, controller.signal, { digestPaths: [], lowPriority }), bound, "router_verify fingerprint");
    } catch {
      return undefined; // No current tree: materialize skips its same-repository guard, as without a snapshot.
    } finally {
      deadline.signal.removeEventListener("abort", onAbort);
      controller.abort();
    }
  };

  /**
   * Cross-repo P2e.4a (S11): a frozen link target observed again at router_verify, hardened as the perimeter snapshots it
   * (perimeterSnapshotsAtGate), bounded by the claim deadline. Undefined when it cannot be taken in time. Never throws.
   */
  const hardenedSnapshotFor = async (at: string, deadline: Deadline, lowPriority: boolean): Promise<TreeSnapshot | undefined> => {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    deadline.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const bound = deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS);
      if (bound <= 0 || controller.signal.aborted) return undefined;
      return await withTimeout(snapshotTree(at, controller.signal, { lowPriority, hardened: true }), bound, "router_verify link fingerprint");
    } catch {
      return undefined;
    } finally {
      deadline.signal.removeEventListener("abort", onAbort);
      controller.abort();
    }
  };

  /**
   * Cross-repo P2e.4b: the first frozen check placement whose cwd no longer resolves to the same repository since the producer
   * returned: its real path is not its (canonical) cwd any more (a junction swapped under it, or gone), or its git top level is
   * not the frozen `top`. The reason names it ("nothing ran"); undefined when every placement still resolves as it did.
   */
  const placementDriftOf = async (entry: PendingEntry): Promise<{ readonly kind: "drift" | "unchecked"; readonly reason: string } | undefined> => {
    const placements = entry.placements;
    if (placements === undefined) return undefined;
    // Per placement: "same", "drift", or the code of a transient error (P2e QA-1 #5b: EPERM, EBUSY, EACCES…: not a drift).
    const states = await Promise.all(placements.map(async (placement): Promise<string> => {
      if (placement === undefined) return "same";
      let real: string;
      try {
        real = await realpath(placement.cwd);
      } catch (err) {
        const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : "unknown";
        // The directory is gone (or a file now stands in its path): it no longer resolves.
        return code === "ENOENT" || code === "ENOTDIR" ? "drift" : code;
      }
      if (perimeterKey(real) !== perimeterKey(placement.cwd)) return "drift";
      const top = gitTopOf(placement.cwd);
      const moved = top === undefined || placement.top === undefined
        ? top !== placement.top
        : perimeterKey(top) !== perimeterKey(placement.top);
      return moved ? "drift" : "same";
    }));
    const label = (index: number): string =>
      `check ${index + 1} (${entry.dod?.checks?.[index]?.kind ?? "check"}) cwd=${placements[index]?.cwd ?? ""}`;
    const drifted = states.indexOf("drift");
    if (drifted >= 0) {
      return { kind: "drift", reason: `${label(drifted)} no longer resolves to the same repository since the producer returned; nothing ran` };
    }
    const unchecked = states.findIndex(state => state !== "same");
    if (unchecked < 0) return undefined;
    return {
      kind: "unchecked",
      reason: `${label(unchecked)} could not be checked since the producer returned (${states[unchecked]}); nothing ran`,
    };
  };

  /**
   * 2.4.3a, section 1.5-18: the producer's files now against their digests right after it returned.
   * "unchecked" whenever either side is missing (no change set, no stored digests, a digest that
   * could not be taken, or the deadline): never a claim of "no drift" without proof.
   */
  const checkDrift = async (entry: PendingEntry, deadline: Deadline): Promise<DriftCheck> => {
    if (entry.changedFiles === "unavailable" || entry.digests === undefined) return { kind: "unchecked" };
    const before = await untilAborted(entry.digests, deadline.signal, () => undefined);
    if (before === undefined) return { kind: "unchecked" };
    const after = await untilAborted(digestFiles([...before.keys()]), deadline.signal, () => undefined);
    if (after === undefined) return { kind: "unchecked" };
    const paths = driftedPaths(before, after);
    return paths.length > 0 ? { kind: "drifted", paths } : { kind: "none" };
  };

  interface ClaimPreparation {
    readonly prepared: PreparedVerification;
    readonly drift: DriftCheck;
    /** R11 root: the registered one, else the current tree's. */
    readonly root: string | undefined;
    /**
     * Cross-repo P2e.4a (S11): the frozen link targets that changed, or could not be observed again, since the producer
     * returned. Absent: no frozen perimeter, or every link is as it was at return.
     */
    readonly linkDrift?: readonly { readonly name: string; readonly root: string; readonly why: "changed" | "unobserved" }[];
    /**
     * Cross-repo P2e.4b: the first frozen check placement whose cwd no longer resolves to the same repository (the gate then
     * runs nothing). Absent: no placements, or all still resolve as at return.
     */
    readonly placementDrift?: string;
    /**
     * P2e QA-1 #5b: the first frozen check placement whose cwd could not be checked now (a transient filesystem error, not a
     * missing directory): nothing runs, and the handle stays open (retryable). Absent: every placement could be checked.
     */
    readonly placementUnchecked?: string;
  }

  /** One claimed entry after its gate: a final result, or the raw gate result still to be judged. */
  type ClaimGate =
    | { readonly kind: "final"; readonly result: VerificationResult }
    | { readonly kind: "gate"; readonly res: GateResult; readonly retryable: boolean; readonly strict: boolean };

  /**
   * Cross-repo P3c.4 (SD-P3c-8): W's dependency targets (`dependencyTargets`) read at one router_verify call, keyed by W's
   * comparison key and the frozen admission it was read with: the call's entries of one W read them once.
   */
  type DependencyMemo = Map<string, DependencyTargets | undefined>;

  /** 2.4.3a P0 from the pending entry: stored change set and reference, current tree, drift. */
  const prepareClaim = async (
    entry: PendingEntry,
    deadline: Deadline,
    snapshots: Map<string, Promise<TreeSnapshot | undefined>>,
    lowPriority: boolean,
    dependencies: DependencyMemo = new Map(),
  ): Promise<ClaimPreparation> => {
    let snapshot = snapshots.get(entry.cwd);
    if (snapshot === undefined) {
      snapshot = snapshotFor(entry.cwd, deadline, lowPriority);
      snapshots.set(entry.cwd, snapshot);
    }
    const atReturn = entry.returnedTree;
    // B4: the branch check reads the cheap head state, not the full tree snapshot (slow, and unavailable for large dirty
    // trees and submodules). Read in parallel with the rest, bounded by the deadline.
    const readNowHead = async (): Promise<HeadState | undefined> => {
      if (atReturn === undefined) return undefined;
      const bound = deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS);
      if (bound <= 0 || deadline.signal.aborted) return undefined;
      return withTimeout(
        readHeadState(entry.cwd, { signal: deadline.signal, timeoutMs: bound, lowPriority }),
        bound,
        "router_verify head",
      ).catch(() => undefined);
    };
    const [reference, drift, tree, nowHead, placementDrift] = await Promise.all([
      // The same bound as the store's reference(id, signal): a capture still pending at the deadline
      // is "no reference (gate budget)".
      untilAborted<ReferenceState>(entry.reference, deadline.signal, () => ({ kind: "none", reason: REFERENCE_NONE.gateBudget })),
      checkDrift(entry, deadline),
      snapshot,
      readNowHead(),
      // Cross-repo P2e.4b: no placements, no work (resolves undefined at once).
      placementDriftOf(entry),
    ]);
    const changed = entry.changedFiles;
    const root = entry.root ?? tree?.root;
    // I7 (P0.2, S12): the tree must still be on the checkout the producer returned on. A branch recorded at return with no
    // current head state to compare is refused too ("cannot confirm": retryable); nothing recorded: no check.
    let branchSwitch: string | undefined;
    if (atReturn !== undefined) {
      if (nowHead === undefined) {
        if (atReturn.branch !== undefined) branchSwitch = branchUnconfirmedReason(atReturn.root ?? root ?? entry.cwd);
      } else if (atReturn.branch === undefined) {
        // Registered without a branch (an unknown one): any HEAD move is a switch (branch.ts branchSwitched).
        if (branchSwitched(atReturn, nowHead)) {
          branchSwitch = branchSwitchReason(nowHead.root, atReturn, nowHead, "since the producer returned");
        }
      } else {
        const before: HeadState = {
          root: atReturn.root ?? nowHead.root,
          head: atReturn.head,
          branch: atReturn.branch,
          ...(atReturn.reflog !== undefined ? { reflog: atReturn.reflog } : {}),
        };
        let window: ReflogEntry[] | undefined;
        const comparable = before.reflog !== undefined && nowHead.reflog !== undefined && nowHead.reflog >= before.reflog;
        if (comparable) {
          const bound = deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS);
          window = bound > 0 && !deadline.signal.aborted
            ? await withTimeout(
              readReflogWindow(nowHead.root, (nowHead.reflog ?? 0) - (before.reflog ?? 0), {
                signal: deadline.signal, timeoutMs: bound, lowPriority,
              }),
              bound,
              "router_verify reflog",
            ).catch(() => undefined)
            : undefined;
        }
        // The reflog grew but its entries cannot be read: a checkout or reset cannot be ruled out (fail closed).
        const unreadWindow = window === undefined && before.reflog !== undefined && nowHead.reflog !== undefined
          && nowHead.reflog > before.reflog;
        const move = unreadWindow
          ? { kind: "rewritten" as const, detail: "the reflog entries could not be read" }
          : treeMove(before, nowHead, window);
        if (move !== undefined) branchSwitch = treeMoveReason(nowHead.root, before, nowHead, move, "since the producer returned");
      }
    }
    // Cross-repo P2e.3: a frozen perimeter (registered at return) is judged as it was then (I4, I8: its roots' statuses are
    // never re-snapshotted); the consumers (D6) are discovered now over its frozen working set, bounded by the claim deadline.
    let perimeter: PerimeterObservation | undefined;
    let gateReference: ReferenceState = reference;
    let linkDrift: ClaimPreparation["linkDrift"];
    const frozen = entry.perimeter;
    if (frozen !== undefined) {
      const discoverFrozen = async (): Promise<ConsumerDiscovery> => {
        const candidates = [...frozen.workingSet];
        if (candidates.length === 0) return { consumers: [], incomplete: [] };
        const controller = new AbortController();
        const ms = deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS);
        const onAbort = (): void => controller.abort();
        if (ms <= 0 || deadline.signal.aborted) controller.abort();
        deadline.signal.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(onAbort, Math.max(0, ms));
        try {
          const parents = frozen.admission?.parents;
          return await discoverConsumers(frozen.observation.w.root, candidates, { signal: controller.signal, ...(parents !== undefined ? { parents } : {}) });
        } catch {
          return { consumers: [], incomplete: candidates }; // Never expected (it never throws): fail closed.
        } finally {
          clearTimeout(timer);
          deadline.signal.removeEventListener("abort", onAbort);
        }
      };
      const awaitPins = async (): Promise<readonly LinkPin[]> => {
        const bound = deadline.bound(GRADE_SNAPSHOT_TIMEOUT_MS);
        if (bound <= 0 || deadline.signal.aborted) return [];
        return withTimeout(frozen.pins, bound, "router_verify link pins").catch(() => []);
      };
      // Cross-repo P2e.4a (S11): each frozen link target observed again (one hardened snapshot per root per call, shared by
      // the call's entries through `snapshots`). Working-set roots are not: the I4 window ended at return.
      type FrozenLink = NonNullable<PendingEntry["perimeter"]>["links"][number];
      type Drift = { readonly name: string; readonly root: string; readonly why: "changed" | "unobserved" };
      // `real`: where link.at resolves now (fs only); `targets`: what W depends on now, its package link targets and its admitted
      // declared edges' top levels (P3c.4, SD-P3c-1: `dependencyTargets`, fs only, no git run); `every`: those and its unadmitted
      // edge targets' paths (P3 QA-2 F-2).
      const observeLink = async (
        link: FrozenLink,
        real: string | undefined,
        targets: readonly string[],
        every: readonly string[],
      ): Promise<Drift | undefined> => {
        const name = link.name ?? basename(link.root);
        // P3 QA-1 M3: a dependency the producer removed (or retargeted) during the dispatch is not an input of the change: skipped
        // entirely while W still does not depend on it; W depending on it again since the return is a new dependency: "changed".
        // P3 QA-2 F-2: an unadmitted spelling into it still declares it (frozen removed only when no target of any kind lay in it).
        if (link.removedAtReturn === true) {
          return every.some(target => depthBelow(target, link.root) >= 0) ? { name, root: link.root, why: "changed" } : undefined;
        }
        // P2e QA-1 #4 (I12): no git where the link no longer resolves inside its frozen root, or where its admission refuses.
        if (real === undefined || depthBelow(real, link.root) < 0 || link.admit?.(link.root) === false) {
          return { name, root: link.root, why: "unobserved" };
        }
        // P2e QA-1 #2: W no longer links into it (retargeted or removed): the checks ran against another link target.
        if (!targets.some(target => depthBelow(target, link.root) >= 0)) return { name, root: link.root, why: "changed" };
        const key = `link\0${perimeterKey(link.at)}`;
        let pending = snapshots.get(key);
        if (pending === undefined) {
          pending = hardenedSnapshotFor(link.at, deadline, lowPriority);
          snapshots.set(key, pending);
        }
        const now = await pending;
        const top = now?.root;
        if (now === undefined) return { name, root: link.root, why: "unobserved" };
        if (top !== undefined && link.admit !== undefined && !link.admit(top)) return { name, root: link.root, why: "unobserved" };
        if (top === undefined || perimeterKey(top) !== perimeterKey(link.root) || now.fingerprint !== link.fingerprint || now.head !== link.head) {
          return { name, root: link.root, why: "changed" };
        }
        return undefined;
      };
      const observeLinks = async (): Promise<Drift[]> => {
        const reals = await Promise.all(frozen.links.map(link => realpath(link.at).catch(() => undefined)));
        // The W directory planPerimeter read links from at dispatch (it can be a subfolder of the git top level); an entry
        // registered without one falls back to the snapshot root.
        const wRoot = frozen.linkBase ?? frozen.observation.w.root;
        // P3c.4 (SD-P3c-1, F1): W's dependency targets now, the union of its package links and its declared edges, read through
        // the admission frozen at dispatch (SD-P3c-9) and once per W for this call's entries (SD-P3c-8). An entry registered
        // without a frozen admission reads W's package links only, as before P3c.
        const admission = frozen.admission;
        const context = admission !== undefined ? admissionFromData(admission) : undefined;
        const memoKey = `${perimeterKey(wRoot)}\0${admission !== undefined ? JSON.stringify(admission) : ""}`;
        if (!dependencies.has(memoKey)) {
          let read: DependencyTargets | undefined;
          try {
            read = context !== undefined
              ? dependencyTargets(wRoot, context)
              : { targets: linkedTargets(wRoot).map(at => ({ origin: "link" as const, at })), unadmittedMore: 0, incomplete: false };
          } catch {
            read = undefined; // Never expected (both skip what they cannot read): every frozen dependency is then "changed".
          }
          dependencies.set(memoKey, read);
        }
        const current = dependencies.get(memoKey)?.targets ?? [];
        // What W still depends on: its link targets (admitted or not, as before) and its admitted edges' top levels. An
        // unadmitted edge target is text only (never observed): it only names a new dependency below.
        const targets = current.filter(target => !("fixed" in target)).map(target => target.at);
        // P3 QA-2 F-2: a link removed at return is judged against every target, unadmitted ones included (as frozen at return).
        const every = current.map(target => target.at);
        const drifts = await Promise.all(frozen.links.map((link, index) => observeLink(link, reals[index], targets, every)));
        // P2e QA-1 #2: a dependency target of W now that none of the perimeter frozen at return covers (its links and edges'
        // roots, frozen at return, and its observed roots) is new: "changed". W's own repository is W's snapshot, as at
        // dispatch (planPerimeter); W's dependencies are read from `wRoot` (the dispatch's W), never from the snapshot root
        // (which is the git top level).
        // P3 QA-1 M3: a link removed at return covers nothing (observeLink names it when W depends on it again).
        const covering = [
          ...frozen.links.filter(link => link.removedAtReturn !== true).map(link => link.root),
          ...reals.filter((real, index): real is string => real !== undefined && frozen.links[index]?.removedAtReturn !== true),
          ...frozen.observation.roots.map(root => root.root),
        ];
        // P3 QA-1 M4: an unadmitted target the producer added during the dispatch covers itself, as a dispatch-time one does
        // through its unadmitted root. P3 QA-2 F-3: itself only (same key), and only while it is still unadmitted: an admitted
        // target at or below it is a new dependency ("changed").
        const unadmittedAtReturn = new Set((frozen.unadmittedAtReturn ?? []).map(at => perimeterKey(at)));
        // Not admitted now, as dependenciesAddedAtReturn judged it at return: an unadmitted edge, or a link target outside every
        // parent and worktree, without a git top level, or whose top level the frozen admission refuses.
        const unadmittedNow = (target: DependencyTargets["targets"][number]): boolean => {
          if ("fixed" in target) return true;
          if (target.origin === "edge" || context === undefined) return false;
          const parent = context.parentOf(target.at);
          const worktree = context.worktreeOf(target.at);
          if (parent === undefined && worktree === undefined) return true;
          const top = gitTopOf(target.at, worktree !== undefined ? dirname(worktree.worktree) : parent);
          return top === undefined || !context.admitTop(top);
        };
        // A new link target is named by its top level, found without git: below its parent (or above its working-set worktree)
        // as at dispatch (SD-P3c-9, F8). Outside every parent and worktree, it is named by its text: nothing runs there (I11).
        // Without a frozen admission: its top level, as before P3c.
        const linkTop = (target: string): string => {
          if (context === undefined) return gitTopOf(target) ?? target;
          const parent = context.parentOf(target);
          const worktree = context.worktreeOf(target);
          if (parent === undefined && worktree === undefined) return target;
          return gitTopOf(target, worktree !== undefined ? dirname(worktree.worktree) : parent) ?? target;
        };
        const fresh = new Map<string, Drift>();
        for (const target of current) {
          if (covering.some(root => depthBelow(target.at, root) >= 0)) continue;
          if (unadmittedAtReturn.has(perimeterKey(target.at)) && unadmittedNow(target)) continue;
          // An edge target is already its top level (admitted, found below its parent by `resolveEdgeTarget`) or text (not
          // admitted: named from its text, with no filesystem call, I11).
          const top = target.origin === "edge" ? target.at : linkTop(target.at);
          if (depthBelow(top, wRoot) >= 0 || depthBelow(wRoot, top) >= 0) continue;
          const name = "fixed" in target ? target.name : basename(top);
          if (!fresh.has(perimeterKey(top))) fresh.set(perimeterKey(top), { name, root: top, why: "changed" });
        }
        return [...drifts.filter((drift): drift is Drift => drift !== undefined), ...fresh.values()];
      };
      const [found, pins, drifted] = await Promise.all([discoverFrozen(), awaitPins(), observeLinks()]);
      if (drifted.length > 0) linkDrift = drifted;
      // P3 QA-2 F-3 (I8): an unadmitted dependency the producer added during the dispatch is named as a dispatch-time one is, a
      // root "unadmitted" (`<name> (not admitted)` in the verified-scope line, never refused), once per root already named.
      const named = new Set([frozen.observation.w.root, ...frozen.observation.roots.map(root => root.root)].map(at => perimeterKey(at)));
      const unadmittedRoots: PerimeterObservation["roots"][number][] = [];
      for (const at of frozen.unadmittedAtReturn ?? []) {
        if (named.has(perimeterKey(at))) continue;
        named.add(perimeterKey(at));
        unadmittedRoots.push({ root: at, name: basename(at), status: "unadmitted" });
      }
      perimeter = {
        ...frozen.observation,
        ...(unadmittedRoots.length > 0 ? { roots: [...frozen.observation.roots, ...unadmittedRoots] } : {}),
        ...(found.consumers.length > 0 ? { consumers: found.consumers } : {}),
        ...(found.incomplete.length > 0 ? { consumersIncomplete: found.incomplete } : {}),
      };
      if (reference.kind === "captured" && pins.length > 0) {
        // pinNow admits as the dispatch admitted, keyed by this pins array (buildGateDeps). P2e QA-1 #3: the deferred finish
        // registered the dispatch's own admission for it (freeLinkPins: nested link targets included); it is kept. Only without
        // one (an entry registered directly) the frozen links' roots stand in.
        if (!pinAdmissions.has(pins)) {
          const admitted = new Set<string>();
          for (const link of frozen.links) {
            if (link.admit === undefined || link.admit(link.root)) admitted.add(perimeterKey(link.root));
          }
          pinAdmissions.set(pins, admitted);
        }
        gateReference = { ...reference, reference: { ...reference.reference, pins } };
      }
    }
    return {
      prepared: {
        changedFiles: changed === "unavailable"
          ? []
          : changed.map(c => ({ path: c.path, status: c.status ?? "", ...(c.previousPath !== undefined ? { previousPath: c.previousPath } : {}) })),
        // Section 1.5-6: an unattributed change set stays unattributed (never []).
        changeBaseline: changed === "unavailable" ? "unavailable" : "available",
        reference: gateReference,
        snapshot: tree,
        // QA-2.1-11: the producer's own retained leases never delay its own check.
        ...(entry.producerSessionID !== "" ? { producerSessionID: entry.producerSessionID } : {}),
        ...(branchSwitch !== undefined ? { branchSwitch } : {}),
        ...(entry.unattributedWriters !== undefined ? { unattributedWriters: [...entry.unattributedWriters] } : {}),
        ...(perimeter !== undefined ? { perimeter } : {}),
        // Cross-repo P3a (D23 as amended, QA C1): the ORIGINAL dispatch start (the entry's), never the router_verify time.
        ...(Number.isFinite(entry.dispatchedAt) ? { dispatchStartedAt: entry.dispatchedAt } : {}),
      },
      drift,
      root,
      ...(linkDrift !== undefined ? { linkDrift } : {}),
      ...(placementDrift?.kind === "drift" ? { placementDrift: placementDrift.reason } : {}),
      ...(placementDrift?.kind === "unchecked" ? { placementUnchecked: placementDrift.reason } : {}),
    };
  };

  /**
   * 2.4.3a: the required gate on one claimed entry (index.ts's sequence: buildGateDeps, accept
   * under withTimeout(deadline.remaining()), unverifiableGateResult on a reject). A timeout aborts
   * the shared deadline (every member is out of budget at that instant anyway) and this gate's
   * graders; any other error leaves the other handles running. Returns either a final result
   * (nothing was judged) or the raw gate result that judgeVerdict finishes once EVERY gate of the
   * call has returned (QA-2.4-1).
   */
  const runClaimGate = async (
    entry: PendingEntry,
    prep: ClaimPreparation,
    deadline: OwnedDeadline,
    cfg: RouterConfig,
    callSignal: AbortSignal | undefined,
    lowPriority: boolean,
  ): Promise<ClaimGate> => {
    const dod = entry.dod;
    // A claimed entry is never released (release happens on a terminal settle only).
    if (dod === undefined) return { kind: "final", result: { verdict: unverifiableVerdict(ROUTER_VERIFY_RELEASED_REASON), retryable: false } };
    // A restored entry whose registration had a perimeter (never journaled) cannot be judged as registered: never a pass.
    if (entry.perimeterLost === true) return { kind: "final", result: { verdict: unverifiableVerdict(PERIMETER_LOST_REASON), retryable: false } };
    // QA-SYNC1-3: a restored held entry whose gate checked the dispatch-time head (not journaled) cannot confirm its branch.
    if (entry.headLost === true) return { kind: "final", result: { verdict: unverifiableVerdict(HEAD_LOST_REASON), retryable: false } };
    // Cross-repo P2e.4b: a placed check whose cwd no longer resolves to the same repository would run elsewhere: nothing runs.
    if (prep.placementDrift !== undefined) return { kind: "final", result: { verdict: unverifiableVerdict(prep.placementDrift), retryable: false } };
    // P2e QA-1 #5b: a placement that could not be checked now: nothing runs; another router_verify may check it.
    if (prep.placementUnchecked !== undefined) {
      return { kind: "final", result: { verdict: unverifiableVerdict(prep.placementUnchecked), retryable: true } };
    }
    const strict = cfg.enforcement?.verify?.strictUnverifiable ?? false;
    const inFlight = new Set<string>();
    const completedFailures: string[] = [];
    const gateDeps = buildGateDeps(entry.orchestratorSessionID, inFlight, prep.prepared, deadline, lowPriority);
    gateDeps.deterministic.onFailure = reason => completedFailures.push(reason);
    const artefact = {
      changedFiles: prep.prepared.changedFiles,
      changeBaseline: prep.prepared.changeBaseline,
      ...(prep.root !== undefined ? { changeRoot: prep.root } : {}),
      ...(prep.prepared.branchSwitch !== undefined ? { branchSwitch: prep.prepared.branchSwitch } : {}),
      ...(prep.prepared.unattributedWriters !== undefined && prep.prepared.unattributedWriters.length > 0
        ? { unattributedWriters: prep.prepared.unattributedWriters } : {}),
      ...(prep.prepared.perimeter !== undefined ? { perimeter: prep.prepared.perimeter } : {}),
      // Not stored (R3): a testsPass DoD is deterministic, and no deterministic check reads it.
      finalReturnText: "",
      declaredOutputs: dod.deliverable ? [dod.deliverable] : [],
      producerSessionID: entry.producerSessionID,
      producerTier: entry.producerTier,
      // #84 P2.1 (handoff 24, R7): the snapshot captured when the task returned; absent → read live, as before.
      ...(deferredBudgets.has(entry.handle) ? { budget: deferredBudgets.get(entry.handle) as BudgetSnapshot } : {}),
    };
    let res: GateResult;
    let timedOut = false;
    // #84 P3.3 DF2-F1: a deferred role dispatch is judged in its work root, as its synchronous gate would be.
    const workRoot = deferredWorkRoots.get(entry.handle);
    try {
      res = await withTimeout(
        accept({
          dod, trivial: false, mode: "modeA", cwd: entry.cwd,
          ...(workRoot !== undefined ? { workRoot } : {}),
          // Cross-repo P2e.4b: the placements frozen at return (each still resolves as it did: prepareClaim).
          ...(entry.placements !== undefined ? { checkPlacements: entry.placements } : {}),
        }, artefact, gateDeps),
        deadline.remaining(),
        "verification gate",
      );
    } catch (error) {
      timedOut = error instanceof RouterTimeoutError;
      if (timedOut) {
        deadline.abort("verification gate timed out");
        for (const gsid of inFlight) {
          try {
            await client.session.abort({ path: { id: gsid } });
          } catch (abortError) {
            logger.debug?.("[verify] router_verify could not abort a grader", { error: errorText(abortError) });
          }
        }
      }
      res = unverifiableGateResult(
        timedOut ? `verification gate timed out after ${deadline.budgetMs}ms` : `verification unavailable: ${errorText(error)}`,
        dod.source,
        strict,
        completedFailures,
      );
    }
    // verify.require "never" answers skipped: nothing was judged, so the entry stays unverified.
    if (res.verdict.skipped === true) return { kind: "final", result: { verdict: res.verdict, retryable: true } };
    // Decided on the gate's own verdict, before any router caveat (lineage, drift) is added.
    const retryable = isRetryableVerdict(res.verdict, timedOut || deadline.signal.aborted || callSignal?.aborted === true);
    return { kind: "gate", res, retryable, strict };
  };

  /** QA-2.4-1: the proven-introduced ids of a terminal gate fail (what a required gate records). */
  const introducedOf = (gate: ClaimGate): readonly string[] => {
    if (gate.kind !== "gate" || gate.retryable) return [];
    const outcome = gate.res.verdict.outcome ?? (gate.res.verdict.pass ? "pass" : "fail");
    return outcome === "fail" ? (gate.res.verdict.failures?.introduced ?? []) : [];
  };

  /**
   * 2.4.3a: one claimed entry's verdict from its raw gate result: R11 lineage, then the drift rule,
   * then the next tier. Runs only after every rejection of the call is in the ledger (QA-2.4-1).
   */
  const judgeVerdict = (entry: PendingEntry, prep: ClaimPreparation, gate: ClaimGate, cfg: RouterConfig): VerificationResult => {
    if (gate.kind === "final") return gate.result;
    const { strict } = gate;
    let retryable = gate.retryable;
    // QA-3.1-2 / QA-3.1-3: the dispatch's own context, recorded when the producer returned.
    const res = applyDispatchCaveats(
      lineageDowngrade(gate.res, { orchestratorSessionID: entry.orchestratorSessionID, root: prep.root, dispatchedAt: entry.dispatchedAt, strictUnverifiable: strict }),
      entry,
    );
    let verdict = res.verdict;
    if (prep.drift.kind !== "none") {
      // Section 1.5-18 and the owner's rule: a verdict on a tree that is not (provably) the
      // producer's never passes; it is unverifiable with the notice. A fail stays a fail.
      const notice = prep.drift.kind === "drifted" ? DRIFT_NOTICE : DRIFT_UNCHECKED_NOTICE;
      const outcome = verdict.outcome ?? (verdict.pass ? "pass" : "fail");
      verdict = gateResult(
        {
          ...verdict,
          ...(outcome === "pass" ? { pass: false, outcome: "unverifiable" as const } : {}),
          caveats: [...(verdict.caveats ?? []), notice],
        },
        res.dodSource,
        strict,
      ).verdict;
    }
    if (prep.linkDrift !== undefined && prep.linkDrift.length > 0) {
      // Cross-repo P2e.4a (S11, OD-P2e-1): a linked repository not as it was at return never lets a pass stand; it is
      // unverifiable with one caveat per link. A fail stays a fail and carries the caveats too. They are reasons as well, so the
      // report (formatVerifyReport: a verdict not accepted shows its reasons) names them.
      const caveats = prep.linkDrift.map(link => LINK_DRIFT_CAVEAT[link.why](link.name, link.root));
      const outcome = verdict.outcome ?? (verdict.pass ? "pass" : "fail");
      // P2e QA-1 #5a: a would-be pass held back only by links that could not be observed (a snapshot not in time, a link that
      // cannot be resolved now) is transient: retryable, so the handle stays open for another router_verify. A changed link
      // is certain: final. A fail stays final.
      if (outcome === "pass" && prep.linkDrift.every(link => link.why === "unobserved")) retryable = true;
      verdict = gateResult(
        {
          ...verdict,
          ...(outcome === "pass" ? { pass: false, outcome: "unverifiable" as const } : {}),
          reasons: [...verdict.reasons, ...caveats],
          caveats: [...(verdict.caveats ?? []), ...caveats],
        },
        res.dodSource,
        strict,
      ).verdict;
    }
    const judged = gateResult(verdict, res.dodSource, strict);
    const outcome = judged.verdict.outcome;
    let nextTier: string | undefined;
    if (!judged.accepted && outcome === "fail") {
      // index.ts's rule for the native path: the ladder's next tier after the producer's.
      const ladder = cfg.enforcement?.escalate?.ladder ?? ["fast", "medium", "heavy"];
      const li = ladder.findIndex(t => canonicalTier(t) === entry.producerTier);
      if (li >= 0 && li < ladder.length - 1) nextTier = ladder[li + 1];
    }
    const introduced = outcome === "fail" ? judged.verdict.failures?.introduced : undefined;
    return {
      verdict: judged.verdict,
      retryable,
      ...(introduced !== undefined && introduced.length > 0 ? { introduced } : {}),
      ...(prep.drift.kind === "drifted" ? { driftedPaths: prep.drift.paths } : {}),
      ...(nextTier !== undefined ? { nextTier } : {}),
    };
  };

  const verifyHandles: VerificationWiring["verifyHandles"] = async (sessionID, target, options = {}) => {
    let deadline: OwnedDeadline | undefined;
    const callSignal = options.signal;
    const onCallAbort = (): void => deadline?.abort(ROUTER_VERIFY_CANCELLED_REASON);
    try {
      // 1. Targets: normalized, deduped, capped (R2). `pending` = listOpen, so in-flight runs join.
      let targets: Array<{ readonly input: string; readonly handle: string | undefined }> = [];
      if (target.kind === "pending") {
        // QA-2.4-3: listPending adds the background verdicts not yet replayed (a cached replay, no run).
        // R6: without a session there is nothing to list; "no unverified delegations in this session" would read as "not yet".
        if (sessionID === "") {
          const item: HandleReport = { kind: "no-session", input: "pending: true" };
          return { items: [item], excess: 0, text: formatVerifyReport([item], 0, false) };
        }
        targets = pending.listPending(sessionID, { verifying: true }).map(e => ({ input: e.handle, handle: e.handle }));
        if (targets.length === 0) return { items: [], excess: 0, text: ROUTER_VERIFY_NO_PENDING_TEXT };
      } else {
        const seen = new Set<string>();
        for (const raw of target.handles) {
          const input = typeof raw === "string" ? raw : "(not a string)";
          const handle = typeof raw === "string" ? normalizeHandle(raw) : undefined;
          const key = handle ?? `raw:${input}`;
          if (seen.has(key)) continue;
          seen.add(key);
          targets.push({ input, handle });
        }
      }
      // Without a session every handle gets the same terminal answer, so there is no "rest" to call again with.
      const excess = sessionID === "" ? 0 : Math.max(0, targets.length - MAX_HANDLES_PER_CALL);
      targets = targets.slice(0, MAX_HANDLES_PER_CALL);

      // 2. The call's one deadline (section 1.5-13), before any preparation.
      const cfg = getConfig();
      const budget = resolveVerifyBudget(cfg);
      const strict = cfg.enforcement?.verify?.strictUnverifiable ?? false;
      deadline = createDeadline(budget.gateBudgetMs);
      const owned = deadline;
      if (callSignal?.aborted === true) owned.abort(ROUTER_VERIFY_CANCELLED_REASON);
      else callSignal?.addEventListener("abort", onCallAbort, { once: true });

      // QA-2.4-5: router_verify is foreground work. A background run in flight is preempted, and
      // its claims settle (retryable) before this call claims, so no handle joins a run that is
      // being aborted. The wait is bounded by this call's deadline.
      if (options.background !== true && background !== undefined && targets.length > 0 && sessionID !== "") {
        await untilAborted(background.preempt(), owned.signal, () => undefined);
      }

      // 3. Claims (R8: synchronous, so two calls for one handle make one "claimed").
      type Claimed = Extract<ReturnType<PendingRegistry["markVerifying"]>, { kind: "claimed" }>;
      const claims: Claimed[] = [];
      const slots: Array<HandleReport | Promise<HandleReport> | { readonly claim: number }> = [];
      const cwds = new Map<string, string>();
      try {
        for (const t of targets) {
          if (sessionID === "") {
            slots.push({ kind: "no-session", input: t.handle ?? t.input });
            continue;
          }
          if (t.handle === undefined) {
            slots.push({ kind: "unknown", input: t.input });
            continue;
          }
          // QA-2.1-9 (phase 2.1, v2 only): a held entry is verified by its background gate, which posts the verdict to the
          // parent. While it is "held", router_verify refuses it (never a second run, never a second post). QA-2.1-31: the live
          // gate claims and settles the entry in one step when it ends, so a live held entry is never joined; only a gate
          // re-run after a restart claims first (state "verifying"), and the claim below joins that run. A settled entry
          // reports the cached verdict. A held entry starts in state "held" (pending.ts); "verified" is its verdict.
          const looked = pending.get(sessionID, t.handle);
          if (looked.kind === "found" && looked.entry.hold !== undefined && looked.entry.state !== "verifying" && looked.entry.state !== "verified") {
            slots.push({ kind: "held", handle: looked.entry.handle, description: looked.entry.description });
            continue;
          }
          // A handle reserved at the background ack is shown to the orchestrator every turn but registered only when the child
          // finishes: until then it is held, not unknown. Only the session it was reserved for may see that (R6): another
          // session's reservation stays unknown. The verdict is replayed through the entry once it is registered and settled.
          if (looked.kind === "unknown" && pending.reservedBy(t.handle) === sessionID) {
            slots.push({ kind: "held", handle: t.handle });
            continue;
          }
          const c = pending.markVerifying(sessionID, t.handle);
          if (c.kind === "unknown") slots.push({ kind: "unknown", input: t.handle });
          else if (c.kind === "expired") slots.push({ kind: "expired", handle: c.handle });
          else if (c.kind === "settled") {
            slots.push({ kind: "verdict", handle: c.entry.handle, description: c.entry.description, producerTier: c.entry.producerTier, via: "cached", result: c.result });
          } else if (c.kind === "joined") {
            const entry = c.entry;
            cwds.set(entry.handle, entry.cwd);
            slots.push(
              untilAborted<SettledVerification | undefined>(c.run, owned.signal, () => undefined).then((settled): HandleReport =>
                settled === undefined
                  ? { kind: "elsewhere", handle: entry.handle, description: entry.description }
                  : { kind: "verdict", handle: entry.handle, description: entry.description, producerTier: entry.producerTier, via: "joined", result: settled },
              ),
            );
          } else {
            cwds.set(c.entry.handle, c.entry.cwd);
            slots.push({ claim: claims.length });
            claims.push(c);
          }
        }
      } catch (error) {
        // Never leave a claim verifying until the reaper: settle what was claimed, retryable.
        for (const c of claims) {
          observeV2(deps.observations, () => ({ family: "completion-effect", effect: "verification-settle", source: "claim-error", handle: c.entry.handle,
            ...completionIdentity(c.entry.orchestratorSessionID, c.entry.dispatchID, c.entry.producerSessionID) }));
          c.settle({ verdict: unverifiableVerdict(`verification unavailable: ${errorText(error)}`), retryable: true });
        }
        throw error;
      }

      // 4. Every preparation first, then every gate at once: the testsPass requests share the
      //    deadline and reach the S5 coordinator together (one window, one batch).
      const snapshots = new Map<string, Promise<TreeSnapshot | undefined>>();
      // P3c.4 (SD-P3c-8): W's dependency targets, read once per W for this call's entries.
      const dependencies: DependencyMemo = new Map();
      // QA-3.1-8: the current-tree snapshot at the configured priority; a background run's always low.
      const preparations = claims.map(c => prepareClaim(c.entry, owned, snapshots, budget.lowPriority || options.background === true, dependencies));
      const allPrepared = Promise.allSettled(preparations);
      const gates = claims.map(async (c, i): Promise<{ readonly prep: ClaimPreparation | undefined; readonly gate: ClaimGate }> => {
        let prep: ClaimPreparation | undefined;
        try {
          prep = await preparations[i];
          await allPrepared;
          return { prep, gate: await runClaimGate(c.entry, prep, owned, cfg, callSignal, options.background === true) };
        } catch (error) {
          return { prep, gate: { kind: "final", result: { verdict: unverifiableVerdict(`verification unavailable: ${errorText(error)}`), retryable: true } } };
        }
      });
      // 5. QA-2.4-1: judged in two phases. A verdict of this call must see every rejection of this
      //    call, as it would across two calls or two required gates: (a) every gate returns;
      //    (b) every terminal fail with proven-introduced ids goes into the R11 ledger; (c) lineage,
      //    drift and the next tier are applied to every result; (d) every claim settles.
      const judged = (async (): Promise<void> => {
        const results: VerificationResult[] = claims.map(() => ({ verdict: unverifiableVerdict("verification unavailable: no verdict"), retryable: true }));
        try {
          const outcomes = await Promise.all(gates);
          outcomes.forEach(({ prep, gate }, i) => {
            const introduced = introducedOf(gate);
            const root = prep?.root;
            if (introduced.length === 0 || root === undefined) return;
            const entry = claims[i].entry;
            pending.recordRejection({ orchestratorSessionID: entry.orchestratorSessionID, root, label: entry.handle, landedAt: entry.createdAt, introduced });
          });
          outcomes.forEach(({ prep, gate }, i) => {
            if (prep !== undefined) results[i] = judgeVerdict(claims[i].entry, prep, gate, cfg);
            else if (gate.kind === "final") results[i] = gate.result;
            // QA-2.4-3: a background verdict that did not pass stays listed until it is replayed.
            if (options.background === true) results[i] = { ...results[i], background: true };
          });
        } catch (error) {
          for (let i = 0; i < results.length; i += 1) {
            results[i] = { verdict: unverifiableVerdict(`verification unavailable: ${errorText(error)}`), retryable: true };
          }
        } finally {
          // R4: single use, in a finally; false only when the claim was reaped or disposed.
          claims.forEach((c, i) => {
            observeV2(deps.observations, () => ({ family: "completion-effect", effect: "verification-settle", source: "verify-handles", handle: c.entry.handle,
              ...completionIdentity(c.entry.orchestratorSessionID, c.entry.dispatchID, c.entry.producerSessionID) }));
            if (!c.settle(results[i])) logger.debug?.("[verify] router_verify settled a claim that was already reaped", { handle: c.entry.handle });
          });
        }
      })();
      const runs = claims.map(async (c): Promise<HandleReport> => {
        await judged;
        const settled = await c.run;
        return { kind: "verdict", handle: c.entry.handle, description: c.entry.description, producerTier: c.entry.producerTier, via: "run", result: settled };
      });

      const items = await Promise.all(slots.map(s => ("claim" in s ? runs[s.claim] : s)));
      // 2.4.5: this caller receives these verdicts, so no late notice repeats them (R14), and a
      // background verdict among them leaves the pending list (QA-2.4-3). QA-2.4-17: only a
      // terminal verdict counts; a retryable "not judged" leaves a later background verdict to notice.
      if (options.background !== true) {
        const reported = items.flatMap(i => (i.kind === "verdict" && !i.result.retryable ? [i.handle] : []));
        background?.markReported(reported);
        pending.markReplayed(sessionID, reported);
      }
      return { items, excess, text: formatVerifyReport(items, excess, strict, h => cwds.get(h)) };
    } catch (error) {
      logger.warn("[verify] router_verify failed", { error: errorText(error) });
      return { items: [], excess: 0, text: `[router] router_verify failed; nothing was verified: ${errorText(error)}` };
    } finally {
      callSignal?.removeEventListener("abort", onCallAbort);
      deadline?.dispose();
    }
  };

  // 2.4.5 (section 1.5-19, pending.ts R14): only when `background` is true at plugin start. A run is
  // this instance's own verifyHandles, so it claims, gates, batches and settles exactly as
  // router_verify does, at low priority.
  if (pendingBudget.background) {
    background = createBackgroundQueue({
      ...deps.background,
      ttlMs: pendingBudget.pendingTtlMs,
      verify: async (sessionID, handles, signal) =>
        backgroundOutcomes((await verifyHandles(sessionID, { kind: "handles", handles }, { signal, background: true })).items),
      onError: error => logger.warn("[verify] background verification run failed", { error: errorText(error) }),
      // QA-2.4-5: no background run starts while foreground testsPass verification is active.
      busy: () => foreground.tests > 0,
    });
  }

  return {
    beginVerification,
    resolveDirectives,
    async startDispatch(store, id, cwd, dod, text, remember) {
      // VERIFY_WAIT counts from here, the dispatch's start (see boundedCaptureWait).
      const startedAt = Date.now();
      const start: DispatchStart = { directives: resolveDirectives(text), dispatchedAt: pendingNow() };
      if (remember) {
        dispatchStarts.delete(id);
        dispatchStarts.set(id, start);
        while (dispatchStarts.size > DISPATCH_STARTS_MAX) {
          const oldest = dispatchStarts.keys().next();
          if (oldest.done === true) break;
          dispatchStarts.delete(oldest.value);
        }
      }
      await boundedCaptureWait(store, id, cwd, dod, start.directives.waitMs, startedAt);
      return start;
    },
    takeDispatch(id, text) {
      const start = dispatchStarts.get(id);
      if (start !== undefined) {
        dispatchStarts.delete(id);
        return start;
      }
      return { directives: resolveDirectives(text), dispatchedAt: pendingNow() };
    },
    directivesFor(text) {
      return resolveDirectives(text);
    },
    isDeferred(dod, directives, trivial = false) {
      if (directives.mode !== "deferred" || !hasTestsPass(dod)) return false;
      // QA-2.4-10: gate.ts skips exactly this case ("trivial dispatch; verification skipped").
      if (trivial && dod.source === "inferred") return false;
      try {
        return getConfig().enforcement?.verify?.require !== "never";
      } catch {
        return false;
      }
    },
    finishDeferred,
    applyLineage,
    verifyHandles,
    pending,
    background,
    beginVerificationBounded,
    startReferenceGc(delayMs = REFERENCE_GC_START_DELAY_MS, reloaded?: Promise<unknown>) {
      if (!directory) {
        logger.debug?.("[verify] reference GC skipped: plugin root unknown");
        return () => undefined;
      }
      const stop = new AbortController();
      const run = (): void => {
        if (stop.signal.aborted) return;
        try {
          const budget = resolveVerifyBudget(getConfig());
          // Low priority (QA-1.2-13), and every git call dies with the plugin (dispose).
          const argv: ArgvSeam = (file, args, opts) => argvSeam(file, args, {
            ...opts,
            lowPriority: budget.lowPriority,
            signal: opts?.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal,
          });
          // v2: pending.jsonl is reloaded (keepReferences) before the scan, bounded so a stuck reload never blocks GC.
          const reloadedOrRestored = reloaded ?? restoreDone;
          const reloadWait: Promise<unknown> = reloadedOrRestored === undefined
            ? Promise.resolve()
            : Promise.race([
                reloadedOrRestored.then(() => undefined, () => undefined),
                new Promise<void>(resolve => {
                  const t = setTimeout(resolve, REFERENCE_RELOAD_WAIT_MS);
                  t.unref?.();
                }),
              ]);
          reloadWait.then(() => (stop.signal.aborted
            ? { removed: [], kept: [], failed: [] }
            : gcStaleReferences(directory, { argv, fs: nodeReferenceFs, logger }))).then(
            report => {
              if (report.removed.length > 0) logger.debug?.("[verify] reference GC removed stale dirs", { removed: report.removed.length });
            },
            (err: unknown) => logger.warn("[verify] reference GC failed", { error: errorText(err) }),
          );
        } catch (err) {
          logger.warn("[verify] reference GC failed", { error: errorText(err) });
        }
      };
      const timer = setTimeout(run, Math.max(0, delayMs));
      timer.unref?.();
      return () => {
        clearTimeout(timer);
        stop.abort();
      };
    },
    async prepareVerification(store, id, childID, cwd, deadline, dispatchStartedAt, restoredHead, parentSessionID, captureObservation, serviceIdentity) {
      const service = serviceIdentity === undefined ? undefined : serviceObservation(deps.observations, serviceIdentity);
      const preparation = service?.start("service-prep", "change-capture");
      try {
        if (parentSessionID !== undefined) observeV2(deps.observations, () => ({ family: "completion-effect", effect: "change-set-capture", source: "required-change",
          ...completionIdentity(parentSessionID, id, childID || null), ...captureObservation?.() }));
        const change = await observeChange(store, id, childID, cwd, deadline, undefined, restoredHead);
        const captured = await store.reference(id, deadline?.signal);
        // Cross-repo P2d.3 (P2.6): the pins of the admitted link targets travel with a captured reference (required gate only).
        const pins = captured.kind === "captured" ? await linkPinsAtGate(store, id, deadline) : [];
        // QA-2 nit: the gate took the dispatch's pins (or its reference was discarded): free them.
        freeLinkPins(id, pins);
        const reference: ReferenceState = pins.length > 0 && captured.kind === "captured"
          ? { kind: "captured", reference: { ...captured.reference, pins } }
          : captured;
        // Cross-repo P3a (D23 as amended, QA C1): the dispatch start the caller holds (DispatchStart.dispatchedAt), the `since` of
        // W's ignored-module listing. Unknown: none listed (toward zero selection, never toward a stale build output).
        preparation?.end("completed");
        return {
          ...change,
          ...(service === undefined ? {} : { service }),
          reference,
          ...(dispatchStartedAt !== undefined && Number.isFinite(dispatchStartedAt) ? { dispatchStartedAt } : {}),
        };
      } finally { preparation?.end("error"); }
    },
    graderSessions,
    disposeChildSession,
    dispatchGrader,
    buildGateDeps,
    sweepVerification: () => {
      // Native task starts whose after hook never came (the call was cancelled), past the idle TTL.
      const at = pendingNow();
      let evicted = 0;
      for (const [id, start] of [...dispatchStarts]) {
        if (at - start.dispatchedAt >= DEFAULT_IDLE_TTL_MS) {
          dispatchStarts.delete(id);
          evicted += 1;
        }
      }
      // 2.4.5: undelivered late notices past pendingTtlMs; also the queue's idle trigger.
      return evicted + coordinator.sweep() + (background?.sweep() ?? 0);
    },
    disposeVerification: () => {
      dispatchStarts.clear();
      deferredBudgets.clear();
      deferredWorkRoots.clear();
      // 2.4.5: abort the background run first, so nothing re-queues while the coordinator stops.
      background?.dispose();
      liveWirings.delete(liveWiring);
      return coordinator.dispose();
    },
    async stopDispatchCaptures() {
      // Synchronous: every capture's git sees the abort (killGitTree) before the set is read, and none spawns after it.
      captureStop.abort();
      await awaitBounded(Promise.all([...captureWork]), DISPATCH_CAPTURE_STOP_MS);
    },
  };
}
