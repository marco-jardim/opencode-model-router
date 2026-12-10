// Tests for src/executor/runtime.ts (plan task 3.1.8, runtime half; memo phase-3.1.md section 8).
// Real LedgerStore in a temp dir (removed after the runtime closed it), the real Scheduler, CapacityController and expand;
// typed doubles for IntegrationQueue, UnattendedPolicy, QaLoop, SlotPool, TaskLauncher, SlotVerifier, GitRunner,
// HostSessions, LeaseRegistryPort and RouteResolver. All time comes from TestClock: nothing here reads the wall clock
// or waits on a real timer (the `until` poll only yields to the event loop while the real ledger files are written).
// Handles of the launcher double stay pending until a test settles them, so tests poll `until(...)` instead of
// runtime.settled() while a child is alive; `settled()` is used once every handle is done.
// Ledger invariants the Q/P doubles respect: git ids are 40 hex, parked/done/integrated hold no slot, verified+ hold
// slot and branch, an open attempt exists only in dispatched/running (types.ts taskInvariantViolations).
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkV2ObservationStream, createV2Observations, type ObservationRecord, type V2Observations } from "../../src/compat/v2-observations";
import { createCapacityController } from "../../src/executor/capacity.js";
import { phaseIntegrated } from "../../src/executor/integrate/queue.js";
import { taskBranchName, type GitOps, type StatusEntry } from "../../src/executor/git.js";
import { ADOPT_TAKEOVER_REASON, createLedgerStore, createNodeFileSystem } from "../../src/executor/ledger.js";
import { planDir } from "../../src/executor/paths.js";
import { RECOVER_TAKEOVER_REASON } from "../../src/executor/recovery.js";
import {
  COLLECT_RETRY_BASE_MS,
  COLLECT_RETRY_MAX_MS,
  commitTaskInSlot,
  createExecutorRuntime,
  createLeaseService,
  createWaker,
  type ExecutorRuntimeHandle,
  type LeaseRegistryPort,
  type PlanCollaborators,
  type RuntimeDeps,
} from "../../src/executor/runtime.js";
import { createScheduler } from "../../src/executor/schedule.js";
import { createSlotPool, defaultSlotsDir, UNKNOWN_PLAN_GC_AGE_MS } from "../../src/executor/slots/pool.js";
import { executeRouterPlan } from "../../src/executor/tool.js";
import { detectManagers, type Provisioner } from "../../src/executor/slots/provision.js";
import {
  ExecutorError,
  leaseHolderID,
  QA_UNPARSABLE_CONTEXT_PREFIX,
  countsTowardMaxAttempts,
  formatInboxId,
  isFindingsReport,
  nextInboxNumber,
  type AbortRequest,
  type Attempt,
  type IntegrationEntry,
  type IntegrationStep,
  type ChildEnd,
  type Clock,
  type Edge,
  type ExecutorConfig,
  type ExecutorEvent,
  type ExecutorEventInput,
  type FindingsReport,
  type GateState,
  type GitRunner,
  type HostSessionContext,
  type HostSessionEvent,
  type HostSessions,
  type InboxItem,
  type IntegrationListener,
  type IntegrationQueue,
  type LaunchConfirmation,
  type LaunchGate,
  type LaunchHandle,
  type LaunchHooks,
  type LaunchRequest,
  type LeaseService,
  type LedgerStore,
  type LedgerV1,
  type LedgerWriter,
  type MetricPayload,
  type PhaseId,
  type PlanCompiler,
  type ProcOpts,
  type ProcessResult,
  type QaLoop,
  type RecoveryService,
  type ResumeReport,
  type RetainedContextInfo,
  type RouteResolver,
  type SlotLease,
  type SlotPool,
  type SlotRecord,
  type SlotVerifier,
  type TaskId,
  type TaskLauncher,
  type TaskNode,
  type TaskState,
  type TransitionTrigger,
  type UnattendedPolicy,
  type Verdict,
  type Waker,
} from "../../src/executor/types.js";
import { PLAN_ID, T0, buildDraft, holderOf, taskNode } from "../fixtures/cpx/ledger/builders.js";
import { FakeProc } from "../fixtures/cpx/ledger/fakes.js";
import { makeHarness as makeCompilerHarness, planPathOf } from "../fixtures/cpx/plans/harness.js";
import { removeDirWhenReleased } from "../helpers/remove-dir.js";
import { ownerCheckQueue, type OwnerCheckQueue } from "../helpers/owner-check-queue.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA = "c".repeat(40);
const SHA2 = "d".repeat(40);
const SLOT_ROOT = "C:/omr-rt";
const ORCH = "ses-0";
const PROVIDER = "prov";
const REPO = "C:/repo";
const QA_OK_TEXT = JSON.stringify({ findings: [] });

// ---------------------------------------------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------------------------------------------

/** Manual clock: time moves only with `advance`; due timers run in order, each at its own due time. */
class TestClock implements Clock {
  private ms = Date.parse(T0);
  private nextId = 1;
  private rand = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  readonly randoms: string[] = [];

  now(): number {
    return this.ms;
  }
  iso(ms?: number): string {
    return new Date(ms ?? this.ms).toISOString();
  }
  setTimer(ms: number, fn: () => void): { readonly id: number } {
    const id = this.nextId++;
    this.timers.set(id, { at: this.ms + Math.max(0, ms), fn });
    return { id };
  }
  clearTimer(h: { readonly id: number }): void {
    this.timers.delete(h.id);
  }
  randomHex(bytes: number): string {
    this.rand += 1;
    const v = (0xabc000 + this.rand).toString(16).padStart(bytes * 2, "0");
    this.randoms.push(v);
    return v;
  }
  /** Moves time forward, firing every timer that falls due on the way, earliest first. */
  advance(ms: number): void {
    const target = this.ms + ms;
    for (;;) {
      let pick: number | null = null;
      let pickAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at <= target && t.at < pickAt) {
          pick = id;
          pickAt = t.at;
        }
      }
      if (pick === null) break;
      const t = this.timers.get(pick);
      this.timers.delete(pick);
      if (t === undefined) break;
      this.ms = Math.max(this.ms, t.at);
      t.fn();
    }
    this.ms = target;
  }
  pendingTimers(): number {
    return this.timers.size;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

/** Ordered call log shared by the doubles: `"<seam>.<method>:<arg> [snapshot]"`. */
type CallLog = string[];
type Snap = () => string;

function need<T>(v: T | null | undefined, what: string): T {
  if (v === null || v === undefined) throw new Error(`missing ${what}`);
  return v;
}

function deferred<T>(): { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void } {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve: (v) => resolve(v), reject: (e) => reject(e) };
}

async function pause(ms: number): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, ms));
}

/** Polls (yielding to the event loop, never advancing the fake clock) until `pred` holds. */
async function until(pred: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 2400; i++) {
    if (await pred()) return;
    await pause(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const slotPathOf = (slot: string): string => `${SLOT_ROOT}/slots/${slot}`;

const tr = (taskId: TaskId, from: TaskState, to: TaskState, trigger: TransitionTrigger, detail: string | null = null): ExecutorEventInput => ({
  type: "task-transition",
  taskId,
  from,
  to,
  trigger,
  detail,
});

function task(id: TaskId, patch: Partial<TaskNode> = {}): TaskNode {
  return taskNode(id, {
    route: { line: "", role: "implementer", tier: "fast", pin: false },
    footprint: { writes: [`src/${id}.ts`], reads: [], confidence: "explicit", sources: ["path"] },
    ...patch,
  });
}

const edge = (from: TaskId, to: TaskId): Edge => ({ from, to, kind: "structural", confidence: "high", evidence: "test" });

interface PlanOpts {
  edges?: Edge[];
  config?: Partial<ExecutorConfig>;
  gate?: GateState;
}

function planOf(tasks: TaskNode[], o: PlanOpts = {}): LedgerV1 {
  const d = buildDraft(0);
  d.config = { ...d.config, wakeDebounceMs: 1000, capacityCooldownMs: 10_000, ...(o.config ?? {}) };
  d.integration = { ...d.integration, head: SHA };
  d.repo = { ...d.repo, toplevel: REPO };
  d.sharedContext = "shared notes";
  for (const t of tasks) d.tasks[t.id] = t;
  d.edges = o.edges ?? [];
  const ph = d.phases[0];
  if (ph !== undefined && o.gate !== undefined) ph.gate = o.gate;
  return d;
}

const GATE_CONTEXT: RetainedContextInfo = {
  sessionID: ORCH,
  callID: "call-1",
  messageID: "msg-1",
  agent: "orchestrator",
  capturedAt: T0,
  bootID: "0123456789abcdef",
  epoch: 1,
};
const OK_GATE: LaunchGate = { ok: true, context: GATE_CONTEXT, ageMs: 0 };
const DISPOSED_GATE: LaunchGate = { ok: false, reason: "disposed", wake: null };
const staleGate = (stateKey: string): LaunchGate => ({
  ok: false,
  reason: "context-stale",
  wake: { reason: "stale-context", stateKey },
});

// ---------------------------------------------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------------------------------------------

/** SlotPool: a task that already holds a slot gets the same slot back. */
class SlotPoolDouble implements SlotPool {
  readonly byOwner = new Map<string, SlotLease>();
  readonly records = new Map<string, SlotRecord>();
  readonly released: string[] = [];
  readonly resets: Array<{ slot: string; commit: string }> = [];
  /** Runs inside `acquire`, after the slot is chosen (used to plant a lease race). */
  onAcquire: (() => void) | null = null;
  private n = 0;
  constructor(private readonly log: CallLog) {}
  async acquire(planId: string, owner: string, baseCommit: string): Promise<SlotLease> {
    const have = this.byOwner.get(owner);
    if (have !== undefined) return have;
    this.n += 1;
    const slot = `slot-${this.n}`;
    const lease: SlotLease = { slot, path: slotPathOf(slot), planId, owner, commit: baseCommit };
    this.byOwner.set(owner, lease);
    this.records.set(slot, {
      schema: 1,
      slot,
      path: lease.path,
      kind: "task",
      planId,
      repoKey: "repo-key",
      state: "leased",
      owner,
      commit: baseCommit,
      managers: [],
      manifests: {},
      createdAt: T0,
      updatedAt: T0,
    });
    this.log.push(`slots.acquire:${owner}`);
    this.onAcquire?.();
    return lease;
  }
  async acquireSpecial(): Promise<SlotLease> {
    throw new Error("acquireSpecial is not used by the runtime");
  }
  async reset(slot: string, commit: string): Promise<void> {
    this.resets.push({ slot, commit });
    this.log.push(`slots.reset:${slot}`);
  }
  async noteCommit(): Promise<void> {}
  async cleanForChecks(slot: string): Promise<{ drifted: boolean }> {
    this.log.push(`slots.cleanForChecks:${slot}`);
    return { drifted: false };
  }
  async release(slot: string): Promise<void> {
    this.released.push(slot);
    this.log.push(`slots.release:${slot}`);
    for (const [owner, l] of this.byOwner) if (l.slot === slot) this.byOwner.delete(owner);
    const rec = this.records.get(slot);
    if (rec?.state === "leased") this.records.set(slot, { ...rec, state: "ready", owner: null });
  }
  async get(slot: string): Promise<SlotRecord | null> {
    return this.records.get(slot) ?? null;
  }
  async list(): Promise<SlotRecord[]> {
    return [...this.records.values()];
  }
  /** The predicate the runtime handed to the last `gc` call. */
  gcPredicate: Parameters<SlotPool["gc"]>[0] | null = null;
  async gc(isDone?: Parameters<SlotPool["gc"]>[0]): Promise<{ removed: string[]; reported: string[] }> {
    this.gcPredicate = isDone ?? null;
    return { removed: [], reported: [] };
  }
}

/** LeaseRegistryPort: all-or-nothing acquire, re-entrant per taskRef; a foreign holder can be planted. */
class RegistryDouble implements LeaseRegistryPort {
  readonly held = new Map<string, { holderID: string; taskRef: string | null }>();
  readonly acquires: Array<{ taskRef: string; tree: string; writes: string[] }> = [];
  readonly releases: string[] = [];
  constructor(private readonly log: CallLog) {}
  plant(path: string, holderID: string, taskRef: string | null): void {
    this.held.set(path, { holderID, taskRef });
  }
  heldBy(taskRef: string): string[] {
    return [...this.held].filter(([, h]) => h.taskRef === taskRef).map(([p]) => p);
  }
  acquireWrite(
    holder: { holderID: string; tree: string; isChild: true; taskRef: string; scope: "until-integrated" },
    writes: readonly string[],
  ): ReturnType<LeaseRegistryPort["acquireWrite"]> {
    const blockers: Array<{ holderID: string; taskRef: string | null }> = [];
    for (const w of writes) {
      const h = this.held.get(w);
      if (h !== undefined && h.taskRef !== holder.taskRef) blockers.push({ ...h });
    }
    if (blockers.length > 0) return { ok: false, reason: "held", holders: blockers };
    for (const w of writes) this.held.set(w, { holderID: holder.holderID, taskRef: holder.taskRef });
    this.acquires.push({ taskRef: holder.taskRef, tree: holder.tree, writes: [...writes] });
    this.log.push(`leases.acquire:${holder.taskRef}`);
    return { ok: true };
  }
  releaseTask(taskRef: string): void {
    this.releases.push(taskRef);
    this.log.push(`leases.release:${taskRef}`);
    for (const [p, h] of [...this.held]) if (h.taskRef === taskRef) this.held.delete(p);
  }
  holderOf(path: string): { holderID: string; taskRef: string | null } | null {
    return this.held.get(path) ?? null;
  }
}

/** IntegrationQueue: records calls; Q's results are played by the test (see qIntegrate / qConflict). */
class QueueDouble implements IntegrationQueue {
  readonly enqueued: TaskId[][] = [];
  readonly checked: string[] = [];
  landed = 0;
  aborted = 0;
  disposed = 0;
  constructor(
    private readonly log: CallLog,
    private readonly snap: Snap,
  ) {}
  enqueue(ids: readonly TaskId[]): void {
    this.enqueued.push([...ids]);
    this.log.push(`queue.enqueue:${ids.join(",")}`);
  }
  async resume(): Promise<ResumeReport> {
    return { completed: [], rolledBack: [], halted: false, entries: [] };
  }
  async checkPhase(phaseId: string): Promise<void> {
    this.checked.push(phaseId);
  }
  async land(): Promise<{ landed: boolean; inbox: InboxItem | null }> {
    this.landed += 1;
    return { landed: true, inbox: null };
  }
  async abort(): Promise<void> {
    this.aborted += 1;
    this.log.push(`queue.abort ${this.snap()}`);
  }
  queued(): readonly TaskId[] {
    return this.enqueued.flat();
  }
  async dispose(): Promise<void> {
    this.disposed += 1;
  }
}

/** UnattendedPolicy over the real writer: park journals the P rows (attempt closed, slot freed, leases released). */
class PolicyDouble implements UnattendedPolicy {
  readonly raised: Array<Omit<InboxItem, "id" | "createdAt" | "answer"> & { answer?: string }> = [];
  readonly parks: Array<{ taskId: TaskId; cause: string; text: string }> = [];
  readonly counted: Array<{ phaseId: PhaseId; n: number; outcome: Attempt["outcome"]; verdict: Attempt["verdict"] }> = [];
  unblocks = 0;
  constructor(
    private readonly writer: LedgerWriter,
    private readonly leases: LeaseService,
    private readonly slots: SlotPoolDouble,
    private readonly clock: Clock,
  ) {}
  private async add(i: Omit<InboxItem, "id" | "createdAt" | "answer"> & { answer?: string }): Promise<InboxItem> {
    const out: { item: InboxItem | null } = { item: null };
    await this.writer.append((l) => {
      const item: InboxItem = {
        kind: i.kind,
        severity: i.severity,
        taskId: i.taskId,
        text: i.text,
        options: i.options,
        answer: i.answer ?? null,
        id: formatInboxId(i.kind, nextInboxNumber(l)),
        createdAt: this.clock.iso(),
      };
      out.item = item;
      return [{ type: "inbox-added", item }];
    });
    return need(out.item, "inbox item");
  }
  async raise(i: Omit<InboxItem, "id" | "createdAt" | "answer"> & { answer?: string }): Promise<InboxItem> {
    this.raised.push(i);
    return this.add(i);
  }
  async park(taskId: TaskId, cause: "escalate" | "ambiguity" | "qa-unparsable" | "exhausted", text: string): Promise<InboxItem> {
    this.parks.push({ taskId, cause, text });
    const before = need(this.writer.ledger.tasks[taskId], `task ${taskId}`);
    const slot = before.slot;
    await this.writer.append((cur) => {
      const c = cur.tasks[taskId];
      if (c === undefined) return [];
      const a = c.attempts[c.attempts.length - 1];
      const ev: ExecutorEventInput[] = [];
      if (c.state === "running" && a !== undefined && a.outcome === null) {
        ev.push({ type: "attempt-ended", taskId, n: a.n, outcome: "interrupted", endedAt: this.clock.iso(), detail: cause });
        ev.push({ type: "attempt-context", taskId, n: a.n, context: text });
      }
      ev.push(tr(taskId, c.state, "parked", cause, cause));
      ev.push({ type: "task-slot", taskId, slot: null, branch: null });
      const ph = c.phase === null ? undefined : cur.phases.find((p) => p.id === c.phase);
      if (c.kind === "qa" && ph !== undefined && ph.gate === "qa-running") {
        ev.push({ type: "gate-changed", phaseId: ph.id, from: "qa-running", to: "awaiting-qa", trigger: "qa-requeued", qaRound: ph.qaRound });
      }
      return ev;
    });
    this.leases.releaseTask(taskId);
    if (slot !== null) await this.slots.release(slot);
    return this.add({ kind: cause === "exhausted" ? "failure" : "question", severity: "blocking", taskId, text, options: [] });
  }
  async answer(_inboxId?: string, _text?: string): Promise<{ resumed: TaskId | null }> {
    return { resumed: null };
  }
  async unblock(): Promise<TaskId[]> {
    this.unblocks += 1;
    return [];
  }
  async recordAttempt(phaseId: PhaseId, a: Attempt): Promise<{ tripped: boolean }> {
    this.counted.push({ phaseId, n: a.n, outcome: a.outcome, verdict: a.verdict });
    return { tripped: false };
  }
}

/** QaLoop: parse accepts a bare findings JSON document; results are recorded. */
class QaDouble implements QaLoop {
  readonly results: Array<{ taskId: TaskId; report: FindingsReport }> = [];
  readonly awaiting: PhaseId[] = [];
  parse(text: string): { ok: true; report: FindingsReport } | { ok: false; error: string } {
    try {
      const v: unknown = JSON.parse(text);
      return isFindingsReport(v) ? { ok: true, report: v } : { ok: false, error: "does not match the findings schema" };
    } catch {
      return { ok: false, error: "not JSON" };
    }
  }
  async onQaResult(taskId: TaskId, report: FindingsReport): Promise<"passed" | "next-round" | "cap-reached"> {
    this.results.push({ taskId, report });
    return "passed";
  }
  async onAwaitingQa(phaseId: PhaseId): Promise<void> {
    this.awaiting.push(phaseId);
  }
  async onCapAnswer(): Promise<"passed" | "next-round"> {
    return "passed";
  }
}

/** GitRunner: answers the commands the runtime and expand issue; `dirty(cwd)` decides `status --porcelain`. */
class GitDouble implements GitRunner {
  readonly calls: Array<{ args: readonly string[]; cwd: string }> = [];
  dirty: (cwd: string) => boolean = () => true;
  failOn: { verb: string; stderr: string } | null = null;
  /** Every ref `for-each-ref` lists, whatever prefix was asked for. */
  refs: string[] = [];
  private commits = 0;
  async run(args: readonly string[], o: ProcOpts): Promise<ProcessResult> {
    this.calls.push({ args: [...args], cwd: o.cwd });
    const verb = args[0] ?? "";
    const ok = (stdout = ""): ProcessResult => ({ code: 0, signal: null, stdout, stderr: "", truncated: false, durationMs: 0 });
    if (this.failOn !== null && this.failOn.verb === verb) return { ...ok(), code: 1, stderr: this.failOn.stderr };
    if (verb === "for-each-ref") return ok(this.refs.join("\n"));
    if (verb === "worktree") return ok(`worktree ${REPO}\nHEAD ${SHA}\nbranch refs/heads/main\n`);
    if (verb === "config") return { ...ok(), code: 1 };
    if (verb === "status") return ok(this.dirty(o.cwd) ? " M src/a.ts\n" : "");
    if (verb === "rev-parse") {
      this.commits += 1;
      return ok(`${this.commits.toString(16).padStart(40, "e")}\n`);
    }
    return ok();
  }
}

/** HostSessions: `synthetic` can be made to throw N times; delivered messages are recorded by state key. */
class HostsDouble implements HostSessions {
  readonly attempted: string[] = [];
  readonly delivered: Array<Parameters<HostSessions["synthetic"]>[0]> = [];
  failures = 0;
  readonly contexts = new Map<string, HostSessionContext>();
  async get(sessionID: string): Promise<{ id: string; parentID: string | null } | null> {
    return { id: sessionID, parentID: null };
  }
  async context(sessionID: string): Promise<HostSessionContext> {
    return this.contexts.get(sessionID) ?? { messages: [] };
  }
  async activity(): Promise<"active" | "inactive" | "unknown"> {
    return "inactive";
  }
  async interrupt(): Promise<void> {}
  async synthetic(i: Parameters<HostSessions["synthetic"]>[0]): Promise<void> {
    this.attempted.push(String(i.metadata.stateKey));
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("host unavailable");
    }
    this.delivered.push(i);
  }
  async move(): Promise<void> {}
  /** Listeners subscribed through `onEvent` (the runtime subscribes in `start`, QA-3.1-1). */
  readonly listeners = new Set<(e: HostSessionEvent) => void>();
  onEvent(listener: (e: HostSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  /** Delivers a host session event to every subscriber, as the host's event stream does. */
  emit(e: HostSessionEvent): void {
    for (const l of [...this.listeners]) l(e);
  }
  keys(): string[] {
    return this.delivered.map((d) => String(d.metadata.stateKey));
  }
}

/** SlotVerifier: verdicts are consumed in order; an empty queue means pass. */
class VerifierDouble implements SlotVerifier {
  readonly calls: string[] = [];
  readonly queue: Array<{ verdict: Verdict; findings: string }> = [];
  async verify(t: TaskNode, _slot: SlotLease, attempt: Attempt): Promise<{ verdict: Verdict; findings: string; ref: string }> {
    this.calls.push(`${t.id}#${attempt.n}`);
    const v = this.queue.shift() ?? { verdict: "pass" as const, findings: "" };
    return { verdict: v.verdict, findings: v.findings, ref: `ref-${t.id}-${attempt.n}` };
  }
}

const routes: RouteResolver = {
  route: (t) => ({
    agent: t.route.role,
    model: { providerID: PROVIDER, modelID: "model-1", variant: null },
    provider: PROVIDER,
    heavy: false,
  }),
};

/** One launch of the launcher double; the test drives its confirmation and its end. */
class RunDouble {
  childSessionID: string | null = null;
  settled = false;
  readonly cancelReasons: string[] = [];
  readonly confirmation = deferred<LaunchConfirmation>();
  readonly completion = deferred<ChildEnd>();
  /** The runtime's hooks, wrapped so the run knows whether the child hook was entered (as launch.ts `hookEntered`). */
  readonly hooks: LaunchHooks;
  private hookEntered = false;
  constructor(
    readonly req: LaunchRequest,
    hooks: LaunchHooks,
    /** The ledger already held `req.nonce` as the open attempt's nonce when `launch` was called. */
    readonly durableNonce: boolean,
    private readonly clock: Clock,
  ) {
    this.hooks = {
      onLateChild: (child) => hooks.onLateChild(child),
      onChildCreated: async (child) => {
        this.hookEntered = true;
        await hooks.onChildCreated(child);
        this.childSessionID = child;
      },
    };
  }
  /** The child session appears: the hook journals it (dispatched -> running), then the launch is confirmed. */
  async child(sessionID: string): Promise<void> {
    this.childSessionID = sessionID;
    await this.hooks.onChildCreated(sessionID);
    this.confirm({ kind: "confirmed", childSessionID: sessionID, latencyMs: 1 });
  }
  /**
   * Settles the confirmation. A `timeout` before the child hook was entered also settles the completion as
   * `lost/unconfirmed`, as the real launcher does (launch.ts confirm timer): a child that shows up later (L12) can then
   * only end through host events.
   */
  confirm(c: LaunchConfirmation): void {
    this.confirmation.resolve(c);
    if (c.kind === "unconfirmed" && c.reason === "timeout" && !this.hookEntered && !this.settled) {
      this.end({ kind: "lost", childSessionID: null, reason: "unconfirmed", endedAt: this.clock.iso() });
    }
  }
  end(e: ChildEnd): void {
    this.settled = true;
    this.completion.resolve(e);
  }
  complete(text: string): void {
    this.end({ kind: "completed", childSessionID: this.childSessionID ?? "ses-unknown", text, endedAt: this.clock.iso() });
  }
}

class LauncherDouble implements TaskLauncher {
  gateValue: LaunchGate = OK_GATE;
  /** When set, the next `launch` throws it (one shot). */
  launchFailure: Error | null = null;
  /** Set by `releaseAll`. */
  closed = false;
  readonly runs: RunDouble[] = [];
  disposed = 0;
  constructor(
    private readonly log: CallLog,
    private readonly clock: Clock,
    private readonly ledgerOf: () => Readonly<LedgerV1> | null,
    private readonly snap: Snap,
  ) {}
  gate(): LaunchGate {
    return this.gateValue;
  }
  launch(req: LaunchRequest, hooks: LaunchHooks): LaunchHandle {
    if (this.closed) {
      // Teardown already ran `releaseAll`: a launch that raced it is settled at once so dispose never waits for it.
      const late = new RunDouble(req, hooks, false, this.clock);
      this.runs.push(late);
      late.confirm({ kind: "confirmed", childSessionID: "ses-none", latencyMs: 0 });
      late.end({ kind: "interrupted", childSessionID: null, reason: "dispose", endedAt: this.clock.iso() });
      return {
        taskId: req.taskId,
        attempt: req.attempt,
        nonce: req.nonce,
        context: req.context,
        contextAgeMs: 0,
        startedAt: this.clock.iso(),
        confirmation: late.confirmation.promise,
        completion: late.completion.promise,
      };
    }
    if (this.launchFailure !== null) {
      const failure = this.launchFailure;
      this.launchFailure = null;
      throw failure;
    }
    const t = this.ledgerOf()?.tasks[req.taskId];
    const a = t?.attempts[t.attempts.length - 1];
    const durable = a !== undefined && a.n === req.attempt && a.nonce === req.nonce && a.outcome === null;
    this.log.push(`launcher.launch:${req.taskId}#${req.attempt} nonceDurable=${String(durable)}`);
    const run = new RunDouble(req, hooks, durable, this.clock);
    this.runs.push(run);
    return {
      taskId: req.taskId,
      attempt: req.attempt,
      nonce: req.nonce,
      context: req.context,
      contextAgeMs: 0,
      startedAt: this.clock.iso(),
      confirmation: run.confirmation.promise,
      completion: run.completion.promise,
    };
  }
  async cancel(taskId: TaskId, attempt: number, reason: "abort" | "blocked" | "superseded" | "dispose"): Promise<void> {
    const run = this.runOf(taskId, attempt);
    this.log.push(`launcher.cancel:${taskId}#${attempt}:${reason} ${this.snap()}`);
    if (run === undefined) return;
    run.cancelReasons.push(reason);
    run.end({ kind: "interrupted", childSessionID: run.childSessionID, reason, endedAt: this.clock.iso() });
    run.confirm({ kind: "unconfirmed", reason: "superseded", error: null });
  }
  inFlight(): ReadonlyArray<{ taskId: TaskId; attempt: number; childSessionID: string | null; startedAt: string }> {
    return this.runs
      .filter((r) => !r.settled)
      .map((r) => ({ taskId: r.req.taskId, attempt: r.req.attempt, childSessionID: r.childSessionID, startedAt: T0 }));
  }
  /**
   * When set, `dispose` aborts every owned child as the real launcher does (QA-3.1-25): each unsettled run ends
   * `interrupted/dispose`, AFTER the runtime marked its plans disposed. Off by default: most tests keep the child alive.
   */
  abortOnDispose = false;
  async dispose(): Promise<void> {
    this.disposed += 1;
    if (!this.abortOnDispose) return;
    for (const r of this.runs) {
      if (r.settled) continue;
      r.end({ kind: "interrupted", childSessionID: r.childSessionID, reason: "dispose", endedAt: this.clock.iso() });
    }
  }
  runOf(taskId: TaskId, attempt: number): RunDouble | undefined {
    return this.runs.find((r) => r.req.taskId === taskId && r.req.attempt === attempt);
  }
  /**
   * Settles every handle without journaling anything (used at test end, after the gate is closed): every confirmation
   * (a run a test ended without confirming would otherwise keep `dispose` waiting) and every completion still open.
   * Later launches settle at once (`closed`).
   */
  releaseAll(): void {
    this.closed = true;
    for (const r of this.runs) {
      r.confirm({ kind: "confirmed", childSessionID: r.childSessionID ?? "ses-none", latencyMs: 0 });
      if (r.settled) continue;
      r.end({ kind: "interrupted", childSessionID: r.childSessionID, reason: "dispose", endedAt: this.clock.iso() });
    }
  }
}

class CompilerDouble implements PlanCompiler {
  readonly compiled: string[] = [];
  readonly compileOpts: Array<Record<string, unknown>> = [];
  /** When set, `compile` also answers a residue request with this prompt. */
  residuePrompt: string | null = null;
  /** The draft `mergeResidue` returns (null: it throws like the real compiler on a bad answer). */
  merged: LedgerV1 | null = null;
  readonly residueTexts: string[] = [];
  /** What `addTasks` returns (null: it throws like the real compiler on a cycle). */
  added: { tasks: TaskNode[]; edges: Edge[]; reopened: TaskId[] } | null = null;
  readonly addTexts: string[] = [];
  constructor(private readonly draft: LedgerV1) {}
  async compile(planPath: string, opts: { orchestratorSessionID: string }): ReturnType<PlanCompiler["compile"]> {
    this.compiled.push(planPath);
    this.compileOpts.push({ ...opts });
    const draft: LedgerV1 = JSON.parse(JSON.stringify(this.draft)) as LedgerV1;
    draft.orchestrator = { sessionID: opts.orchestratorSessionID, boundAt: T0 };
    return {
      ...(this.residuePrompt === null ? {} : { residueRequest: { prompt: this.residuePrompt, schema: {}, taskIds: [] } }),
      draft,
      summary: {
        tasks: Object.keys(draft.tasks).length,
        phases: draft.phases.length,
        edges: draft.edges.length,
        workMs: 0,
        criticalPathMs: 0,
        width: 1,
        expectedMakespanMs: 0,
        manual: [],
        warnings: [],
      },
    };
  }
  mergeResidue(_draft: LedgerV1, responseText: string): ReturnType<PlanCompiler["mergeResidue"]> {
    this.residueTexts.push(responseText);
    if (this.merged === null) throw new ExecutorError("E_RESIDUE", "answer does not match the schema");
    return {
      draft: this.merged,
      summary: {
        tasks: Object.keys(this.merged.tasks).length,
        phases: this.merged.phases.length,
        edges: this.merged.edges.length,
        workMs: 0,
        criticalPathMs: 0,
        width: 1,
        expectedMakespanMs: 0,
        manual: [],
        warnings: ["merged"],
      },
    };
  }
  addTasks(_ledger: LedgerV1, text: string): ReturnType<PlanCompiler["addTasks"]> {
    this.addTexts.push(text);
    if (this.added === null) throw new ExecutorError("E_CYCLE", "cycle");
    return this.added;
  }
  validate(): Array<{ code: string; message: string; taskIds: TaskId[] }> {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------------------------

interface PlanParts {
  writer: LedgerWriter;
  leases: LeaseService;
  waker: Waker;
  listener: IntegrationListener;
  queue: QueueDouble;
  policy: PolicyDouble;
  qa: QaDouble;
}

interface Harness {
  root: string;
  clock: TestClock;
  log: CallLog;
  logs: string[];
  store: LedgerStore;
  slots: SlotPoolDouble;
  registry: RegistryDouble;
  launcher: LauncherDouble;
  verifier: VerifierDouble;
  git: GitDouble;
  hosts: HostsDouble;
  pins: string[];
  unpins: string[];
  compiler: CompilerDouble;
  deps: RuntimeDeps;
  runtime: ExecutorRuntimeHandle;
  parts(): PlanParts;
  ledger(): Readonly<LedgerV1>;
  task(id: TaskId): TaskNode;
  state(id: TaskId): TaskState;
  begin(): Promise<void>;
  runOf(id: TaskId, n: number): Promise<RunDouble>;
  /** Waits for the launch, creates the child session (dispatched -> running) and returns the run. */
  running(id: TaskId, n: number, sessionID: string): Promise<RunDouble>;
  settled(): Promise<void>;
  /**
   * #193: the work every event so far started has ended (ticks, pipelines, the processing of an end or a confirmation that
   * came, metric appends), while children stay alive and launches unconfirmed (`runtime.drained`). The macrotask turn first
   * lets the reactions to a promise the test just settled run and track their work. A negative assertion after it holds.
   */
  quiet(): Promise<void>;
  events(): Promise<ExecutorEvent[]>;
  metrics(): Promise<MetricPayload[]>;
  counters(): Promise<Array<{ key: string; labels: Record<string, string> }>>;
  restart(): Promise<void>;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.close();
    await removeDirWhenReleased(h.root, { deadlineMs: 20_000 });
  }
}, 60_000);

async function mk(draft: LedgerV1, observations?: V2Observations): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "omr-rt-unit-"));
  const clock = new TestClock();
  const proc = new FakeProc(100, "host-a");
  const log: CallLog = [];
  const logs: string[] = [];
  const st: { parts: PlanParts | null } = { parts: null };
  const snap: Snap = () => {
    const l = st.parts?.writer.ledger;
    return l === undefined ? "none" : `${l.status}:${Object.values(l.tasks).map((t) => `${t.id}=${t.state}`).join(",")}`;
  };
  const store = createLedgerStore({
    observations,
    home: join(root, "omr-executor"),
    clock,
    proc,
    warn: (m: string) => {
      logs.push(`store-warn: ${m}`);
    },
    heartbeatMs: 3_600_000,
    staleMs: 7_200_000,
    snapshotEvery: 200,
  });
  const slots = new SlotPoolDouble(log);
  const registry = new RegistryDouble(log);
  const git = new GitDouble();
  const hosts = new HostsDouble();
  const verifier = new VerifierDouble();
  const launcher = new LauncherDouble(log, clock, () => st.parts?.writer.ledger ?? null, snap);
  const pins: string[] = [];
  const unpins: string[] = [];
  const compiler = new CompilerDouble(draft);
  const deps: RuntimeDeps = {
    observations,
    store,
    compiler,
    slots,
    scheduler: createScheduler(),
    launcher,
    routes,
    verifier,
    git,
    hosts,
    clock,
    leaseRegistry: registry,
    recovery: null,
    holder: (sessionID) => holderOf(sessionID, proc.pid, proc.hostname, clock.iso()),
    capacity: (o) => createCapacityController(o),
    collaborators: (i) => {
      const queue = new QueueDouble(log, snap);
      const policy = new PolicyDouble(i.writer, i.leases, slots, clock);
      const qa = new QaDouble();
      st.parts = { writer: i.writer, leases: i.leases, waker: i.waker, listener: i.listener, queue, policy, qa };
      const c: PlanCollaborators = { queue, policy, qa };
      return c;
    },
    pinOrchestrator: (sessionID) => {
      pins.push(sessionID);
      return () => {
        unpins.push(sessionID);
      };
    },
    log: (level, msg, detail) => {
      logs.push(`${level}: ${msg}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
    },
    config: () => draft.config,
    // QA-4.2-23: the binding port is required; this harness never adopts through recovery, so it only records.
    bindings: { bind: () => undefined, evict: () => undefined },
    // QA-4.2 NEW-1: the process toplevel is required; every plan of this harness is of this repository.
    toplevel: REPO,
  };
  let closed = false;
  const h: Harness = {
    root,
    clock,
    log,
    logs,
    store,
    slots,
    registry,
    launcher,
    verifier,
    git,
    hosts,
    pins,
    unpins,
    compiler,
    deps,
    runtime: createExecutorRuntime(deps),
    parts: () => need(st.parts, "plan collaborators"),
    ledger: () => need(st.parts, "plan collaborators").writer.ledger,
    task: (id) => need(h.ledger().tasks[id], `task ${id}`),
    state: (id) => h.task(id).state,
    async begin() {
      await h.runtime.compile({ path: `${REPO}/PLAN.md`, sessionID: ORCH });
    },
    async runOf(id, n) {
      await until(() => launcher.runOf(id, n) !== undefined, `launch of ${id}#${n}`);
      return need(launcher.runOf(id, n), `run ${id}#${n}`);
    },
    async running(id, n, sessionID) {
      const run = await h.runOf(id, n);
      await run.child(sessionID);
      return run;
    },
    async settled() {
      await h.runtime.settled();
    },
    async quiet() {
      await new Promise<void>((r) => setImmediate(r));
      if (h.runtime.drained === undefined) throw new Error("the runtime has no drained() seam");
      await h.runtime.drained();
    },
    async events() {
      return (await store.exportPlan(PLAN_ID)).events;
    },
    async metrics() {
      return (await h.events()).flatMap((e) => (e.type === "metric" ? [e.metric] : []));
    },
    async counters() {
      return (await h.metrics()).flatMap((m) => (m.name === "counter" ? [{ key: m.key, labels: m.labels }] : []));
    },
    async restart() {
      await h.runtime.dispose();
      h.runtime = createExecutorRuntime(deps);
      await h.runtime.start();
    },
    async close() {
      if (closed) return;
      closed = true;
      launcher.gateValue = DISPOSED_GATE;
      launcher.releaseAll();
      try {
        await h.runtime.dispose();
      } catch (e) {
        logs.push(`close failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  };
  harnesses.push(h);
  return h;
}

/** Q rows 5 + 30 for a verified task: dequeued, then fast-forwarded (slot cleared); Q's own release of leases/slot is separate. */
async function qIntegrate(h: Harness, id: TaskId): Promise<void> {
  await h.parts().writer.append((l) => {
    const t = l.tasks[id];
    if (t === undefined) return [];
    return [
      tr(id, "verified", "integrating", "dequeued"),
      { type: "task-integrated", taskId: id, from: l.integration.head, to: SHA2 },
      tr(id, "integrating", "integrated", "fast-forwarded"),
      { type: "integration-head", head: SHA2 },
      { type: "task-slot", taskId: id, slot: null, branch: t.branch },
    ];
  });
  h.parts().listener.onIntegrated(id);
}

/** Q row 19 + conflict: the rebase conflicts; the attempt context carries the conflict text. */
async function qConflict(h: Harness, id: TaskId, context: string): Promise<void> {
  await h.parts().writer.append((l) => {
    const t = l.tasks[id];
    if (t === undefined) return [];
    return [
      tr(id, "verified", "integrating", "dequeued"),
      { type: "attempt-context", taskId: id, n: t.attempts.length, context },
      tr(id, "integrating", "conflict", "rebase-conflict"),
    ];
  });
  h.parts().listener.onConflict(id);
}

/**
 * Waits for the end of the PASS path of M38: `writer.ledger` shows `verified` as soon as the main journal line is applied,
 * but `appendIf` resolves only after the history copy of `attempt-verdict` (ledger.ts flushHistory), and then the runtime
 * still awaits `countAttempt` before `queue.enqueue` (runtime.ts commitAndVerify). Polling the queue double's log is the
 * observable end of that step.
 */
/** #221: a plan's real integration queue, behind its QueueDouble until `arm` (which runs the real queue's resume). */
type ArmedQueue = OwnerCheckQueue & { arm(): Promise<void> };

/** #221: each attachment forwards its queue calls to the QueueDouble, then (once armed) to the real queue. */
function armableQueues(h: Harness): ArmedQueue[] {
  const made: ArmedQueue[] = [];
  const collaborators = h.deps.collaborators;
  h.deps.collaborators = (i) => {
    const c = collaborators(i);
    const real = ownerCheckQueue(i, h.slots, h.clock);
    let armed = false;
    const pick = (): IntegrationQueue => (armed ? real.queue : c.queue);
    const queue: IntegrationQueue = {
      enqueue: (ids) => pick().enqueue(ids),
      resume: () => pick().resume(),
      checkPhase: (id) => pick().checkPhase(id),
      land: () => pick().land(),
      abort: () => pick().abort(),
      queued: () => pick().queued(),
      dispose: async () => {
        await real.queue.dispose();
        await c.queue.dispose();
      },
    };
    made.push({
      ...real,
      arm: async () => {
        await real.queue.resume();
        armed = true;
      },
    });
    return { ...c, queue };
  };
  return made;
}

async function untilEnqueued(h: Harness, id: TaskId): Promise<void> {
  await until(() => h.state(id) === "verified", `${id} verified`);
  await until(() => h.parts().queue.enqueued.some((ids) => ids.includes(id)), `${id} enqueued`);
}

/** Runs the first attempt of `id` through child, completion, commit and verification to `verified` and the enqueue. */
async function toVerified(h: Harness, id: TaskId): Promise<RunDouble> {
  const run = await h.running(id, 1, "ses-c1");
  run.complete("Done. Implemented it.");
  await untilEnqueued(h, id);
  return run;
}

const at = (log: CallLog, prefix: string): number => log.findIndex((l) => l.startsWith(prefix));

function expectOrdered(log: CallLog, prefixes: string[]): void {
  const idx = prefixes.map((p) => at(log, p));
  expect(idx.every((i) => i >= 0), `missing in ${JSON.stringify(log)}: ${JSON.stringify(prefixes)}`).toBe(true);
  expect([...idx].sort((a, b) => a - b)).toEqual(idx);
}

const ERR_RATE_LIMIT = { type: "provider.rate-limit", status: 429, message: "slow down" };

describe("defensive gate recovery", () => {
  it("does not invent a QA result when a qa-running gate has no completed QA attempt", async () => {
    const h = await mk(planOf([task("QA", { kind: "qa", verify: "none", state: "done" })], { gate: "qa-running" }));
    await h.begin();
    await h.settled();
    await h.restart();
    await h.settled();
    expect(h.ledger().phases[0]?.gate).toBe("qa-running");
    expect(h.parts().qa.results).toEqual([]);
    expect(h.launcher.runs).toEqual([]);
    expect(h.state("QA")).toBe("done");
    expect(h.task("QA").attempts).toEqual([]);
  });
});

describe("verifier cleanup guards", () => {
  it("does not turn a commit interrupted by disposal into a counted task failure", async () => {
    const h = await mk(planOf([task("T1")]));
    const committing = deferred<void>();
    const commit = deferred<ProcessResult>();
    const cut = deferred<void>();
    const runGit = h.git.run.bind(h.git);
    vi.spyOn(h.git, "run").mockImplementation(async (args, opts) => {
      if (args[0] === "commit") {
        committing.resolve(undefined);
        return commit.promise;
      }
      return runGit(args, opts);
    });
    h.deps.verifier.dispose = async () => { cut.resolve(undefined); };
    await h.begin();
    const run = await h.running("T1", 1, "ses-cut-commit");
    run.complete("Implemented it.");
    await committing.promise;
    const closing = h.close();
    await cut.promise;
    commit.reject(new Error("commit interrupted during disposal"));
    await closing;
    const saved = await h.store.read(PLAN_ID);
    expect(saved.tasks["T1"]).toMatchObject({ state: "completed", attempts: [{ n: 1, outcome: "succeeded", verdict: null }] });
    expect(h.parts().policy.counted).toEqual([]);
    expect(h.verifier.calls).toEqual([]);
    expect((await h.events()).some(event => event.type === "task-transition" && event.trigger === "commit-failed")).toBe(false);
  });

  it("forgets closed unverified attempts once, tolerates cleanup failure, and keeps live verification intact", async () => {
    const h = await mk(planOf([
      task("READ", { phase: null, footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } }),
      task("WRITE"),
    ], { edges: [edge("READ", "WRITE")] }));
    const forget = vi.fn<NonNullable<RuntimeDeps["verifier"]["forget"]>>().mockImplementation(async (_plan, id) => {
      if (id === "READ") throw new Error("cleanup unavailable");
    });
    h.deps.verifier.forget = forget;
    h.git.dirty = cwd => cwd !== slotPathOf("slot-1");
    await h.begin();
    const read = await h.running("READ", 1, "ses-read");
    expect(forget).not.toHaveBeenCalled();
    read.complete("Nothing to change.");
    const write = await h.running("WRITE", 1, "ses-write");
    expect(h.state("READ")).toBe("done");
    expect(h.parts().queue.checked).toEqual([]);
    expect(forget.mock.calls.filter(([, id]) => id === "READ")).toEqual([[PLAN_ID, "READ", 1]]);
    expect(forget.mock.calls.some(([, id]) => id === "WRITE")).toBe(false);
    write.complete("Implemented the change.");
    await untilEnqueued(h, "WRITE");
    await h.settled();
    expect(h.task("WRITE").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "pass" });
    expect(h.verifier.calls).toEqual(["WRITE#1"]);
    expect(forget.mock.calls.filter(([, id]) => id === "READ")).toHaveLength(1);
    await h.close();
    expect(forget.mock.calls.filter(([, id]) => id === "READ")).toEqual([[PLAN_ID, "READ", 1]]);
    expect(forget.mock.calls.filter(([, id]) => id === "WRITE")).toEqual([[PLAN_ID, "WRITE", 1]]);
    expect(h.logs.filter(line => line.includes("verifier forget failed"))).toEqual([expect.stringContaining("cleanup unavailable")]);
  });
});

describe("runtime liveness and purge guards", () => {
  it("observes a foreign lease holder without launching until that holder releases the path", async () => {
    const rows: ObservationRecord[] = [];
    const observations = createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1")]), observations);
    h.registry.plant("src/T1.ts", "foreign-holder", "other-plan:T9");
    try {
      await h.begin();
      await h.settled();
      expect((await h.runtime.ready(PLAN_ID)).launchable).toEqual([]);
      expect(h.launcher.runs).toEqual([]);
      expect(h.task("T1").attempts).toEqual([]);
      observations.flush();
      expect(observations.counts()).toMatchObject({ dropped: 0, failed: 0 });
      expect(rows).toContainEqual(expect.objectContaining({
        family: "scheduler", action: "lease-eligibility",
        state: expect.objectContaining({ detail: { writers: ["T1"], holder: { planId: "other-plan", taskId: "T9" } } }),
      }));
      h.registry.releaseTask("other-plan:T9");
      h.runtime.onLeaseReleased();
      const run = await h.running("T1", 1, "ses-unblocked");
      expect(run.durableNonce).toBe(true);
      run.complete("Implemented after the lease was released.");
      await untilEnqueued(h, "T1");
      await h.settled();
      expect(h.registry.heldBy(`${PLAN_ID}:T1`)).toEqual(["src/T1.ts"]);
    } finally {
      await h.close();
      observations.close();
    }
  });

  it("reports only live children, not missing plans, missing tasks or tasks without attempts", async () => {
    const h = await mk(planOf([task("MAN", { kind: "manual" }), task("T1")], { edges: [edge("MAN", "T1")] }));
    const childLive = need(h.runtime.childLive, "child liveness query");
    expect(childLive(PLAN_ID, "T1")).toBe(false);
    await h.begin();
    await h.settled();
    expect(childLive(PLAN_ID, "missing-task")).toBe(false);
    expect(childLive(PLAN_ID, "MAN")).toBe(false);
    expect(childLive(PLAN_ID, "T1")).toBe(false);
    await h.runtime.done(PLAN_ID, "MAN", ORCH);
    const run = await h.running("T1", 1, "ses-live");
    expect(childLive(PLAN_ID, "T1")).toBe(true);
    run.complete("Implemented it.");
    await untilEnqueued(h, "T1");
    await h.settled();
    expect(childLive(PLAN_ID, "T1")).toBe(false);
    expect(childLive("missing-plan", "missing-task")).toBe(false);
    await h.close();
    expect(childLive(PLAN_ID, "T1")).toBe(false);
  });

  it("refuses purge when the slot pool reports unsaved work, preserving the ledger and refs", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    const remove = vi.spyOn(h.store, "remove");
    const purgeSlots = vi.fn<NonNullable<RuntimeDeps["purgeSlots"]>>().mockResolvedValue({
      removed: [], reported: ["slot-1: unsaved work remains"],
    });
    h.deps.purgeSlots = purgeSlots;
    const before = h.git.calls.length;
    await expect(h.runtime.purge(PLAN_ID, ORCH)).rejects.toMatchObject({
      code: "E_PLAN_STATE", message: expect.stringContaining("pool refused unsaved work"),
      detail: { planId: PLAN_ID, reported: ["slot-1: unsaved work remains"] },
    });
    expect(purgeSlots).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    await expect(h.store.read(PLAN_ID)).resolves.toMatchObject({ status: "aborted" });
    expect(h.git.calls.slice(before)).toEqual([]);
  });

  it.each([
    ["EBUSY", "EBUSY: resource busy or locked, rmdir", /A slot whose files are in use: close the program that holds them, then purge again/],
    ["lock mismatch", "git does not list the folder as a worktree locked by the executor for this slot; nothing was deleted",
      /A folder git does not list as locked by the executor is never deleted by it: check it for work you want to keep; .*`git worktree unlock <path>`.*`git worktree remove --force <path>`/],
    ["unmarked", "unmarked", /An unmarked entry \(a folder or a file without a slot marker\) is never deleted by the executor: check it for work you want to keep; .*`git worktree remove --force <path>`.*otherwise delete it/],
  ])("QA-5.1-28 (#187): purge keeps the ledger and refs while the gc reports a slot of the plan it could not remove (%s)", async (kind, why, wayOut) => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    const remove = vi.spyOn(h.store, "remove");
    const note = `${need(h.ledger().config.slotsDir, "the plan's slotsDir")}/slot-1: ${why}`;
    h.deps.purgeSlots = vi.fn<NonNullable<RuntimeDeps["purgeSlots"]>>().mockResolvedValue({ removed: [], reported: [note] });
    const before = h.git.calls.length;
    const refused = await h.runtime.purge(PLAN_ID, ORCH).then(() => null, (e: unknown) => e);
    expect(refused).toMatchObject({
      code: "E_PLAN_STATE", message: expect.stringContaining(note), detail: { planId: PLAN_ID, reported: [note] },
    });
    // The error gives the way out for that kind of slot only: git's commands are never offered for a slot in use.
    expect(refused).toMatchObject({ message: expect.stringMatching(/purge refused, the refs and the ledger are kept/) });
    expect(refused).toMatchObject({ message: expect.stringMatching(wayOut) });
    if (kind === "EBUSY") expect(refused).not.toMatchObject({ message: expect.stringMatching(/git worktree remove/) });
    else expect(refused).not.toMatchObject({ message: expect.stringMatching(/close the program/) });
    expect(remove).not.toHaveBeenCalled();
    await expect(h.store.read(PLAN_ID)).resolves.toMatchObject({ status: "aborted" });
    expect(h.git.calls.slice(before)).toEqual([]);
  });

  it("QA-5.1-28 (#187): purge goes on past notes about a removed slot or another plan's slots directory", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    const remove = vi.spyOn(h.store, "remove");
    const dir = need(h.ledger().config.slotsDir, "the plan's slotsDir");
    const removed = `${dir}/slot-2`;
    h.deps.purgeSlots = vi.fn<NonNullable<RuntimeDeps["purgeSlots"]>>().mockResolvedValue({
      removed: [removed],
      reported: [
        `${removed}: git pointers were invalid (gone); the worktree entry was dropped by path and lock reason`,
        `${dir}-other-plan/slot-1: EBUSY: resource busy or locked, rmdir`,
      ],
    });
    await h.runtime.purge(PLAN_ID, ORCH);
    expect(remove).toHaveBeenCalledExactlyOnceWith(PLAN_ID);
  });

  it("N-3 (#187): a park whose slot lookup fails does not release the slot on a guess (the release gate fails closed)", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const slot = need(h.task("T1").slot, "T1 slot");
    const get = vi.spyOn(h.slots, "get").mockRejectedValue(new Error("marker unreadable"));
    run.complete("ESCALATE: need a decision");
    await until(() => h.logs.some((l) => l.includes(`slot lookup of ${slot} failed; the slot is kept, not released`)), "the failed lookup");
    await h.settled();
    expect(h.state("T1")).toBe("parked");
    expect(get).toHaveBeenCalledWith(slot);
    // The policy's park released it once (the double); the runtime's own gate released nothing more.
    expect(h.slots.released).toEqual([slot]);
  });

  /** The pool's record of `slot-1`: leased to T1 unless `rec` says otherwise. */
  const slotOne = (rec: Partial<SlotRecord> = {}): SlotRecord => ({
    schema: 1, slot: "slot-1", path: slotPathOf("slot-1"), kind: "task", planId: PLAN_ID, repoKey: "repo-key", state: "leased",
    owner: `plan:${PLAN_ID}:T1`, commit: SHA, managers: [], manifests: {}, createdAt: T0, updatedAt: T0, ...rec,
  });

  /** An aborted plan (its task T1 cancelled) whose pool still has `slot-1`. */
  async function abortedWithSlot(rec: Partial<SlotRecord> = {}): Promise<Harness> {
    const draft = planOf([task("T1", { state: "cancelled" })]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    h.slots.records.set("slot-1", slotOne(rec));
    return h;
  }

  it("N-3 (#187): a manual gc's save retry does not release a held slot whose second pool lookup fails; the next gc does", async () => {
    const h = await abortedWithSlot();
    const real = h.slots.get.bind(h.slots);
    let lookups = 0;
    const get = vi.spyOn(h.slots, "get").mockImplementation(async (slot) => {
      lookups += 1;
      if (lookups > 1) throw new Error("marker unreadable");
      return real(slot);
    });
    // retryHeldSave: its own lookup finds T1's lease, T1 saves (nothing to save here), then the release gate's lookup fails.
    await h.runtime.gc();
    expect(lookups).toBeGreaterThanOrEqual(2);
    expect(h.slots.released).toEqual([]);
    expect(h.logs.some((l) => l.includes("slot lookup of slot-1 failed; the slot is kept, not released"))).toBe(true);
    get.mockRestore();
    await h.runtime.gc();
    expect(h.slots.released).toEqual(["slot-1"]);
  });

  it("the finished plan's collection runs again after a gc that left a slot of the plan behind (EBUSY), then stops", async () => {
    const h = await mk(planOf([task("M1", { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } })]));
    await h.begin();
    const dir = need(h.ledger().config.slotsDir, "the plan's slotsDir");
    const gc = vi.spyOn(h.slots, "gc")
      .mockResolvedValueOnce({ removed: [], reported: [`${dir}/slot-1: EBUSY: resource busy or locked, rmdir`] })
      .mockResolvedValue({ removed: [`${dir}/slot-1`], reported: [] });
    await h.runtime.abort(PLAN_ID, ORCH);
    await h.settled();
    expect(gc).toHaveBeenCalledTimes(1);
    h.clock.advance(COLLECT_RETRY_BASE_MS);
    await until(() => gc.mock.calls.length === 2, "the retry of the collection");
    expect(h.logs.some((l) => l.startsWith(`warn: plan ${PLAN_ID}: 1 slot(s) not collected yet; trying again`))).toBe(true);
    await h.settled();
    h.clock.advance(COLLECT_RETRY_MAX_MS);
    await h.settled();
    expect(gc).toHaveBeenCalledTimes(2); // a clean gc ends it
  });

  it("#187: a gc does not try to save a slot the pool's gc already began deleting (its marker says `removing`)", async () => {
    const h = await abortedWithSlot({ state: "retired", owner: null, removing: true });
    const get = vi.spyOn(h.slots, "get");
    await h.runtime.gc();
    expect(get).not.toHaveBeenCalledWith("slot-1");
    // The same marker without `removing` (a slot retired before its deletion began) is still saved first.
    h.slots.records.set("slot-1", slotOne({ state: "retired", owner: null }));
    await h.runtime.gc();
    expect(get).toHaveBeenCalledWith("slot-1");
  });

  it("QA-5.1-28 (#187): purge, refused while a slot is in use, purges once the gc removes the slot", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    const path = `${need(h.ledger().config.slotsDir, "the plan's slotsDir")}/slot-1`;
    h.deps.purgeSlots = vi.fn<NonNullable<RuntimeDeps["purgeSlots"]>>()
      .mockResolvedValueOnce({ removed: [], reported: [`${path}: EBUSY: resource busy or locked, rmdir`] })
      .mockResolvedValueOnce({ removed: [path], reported: [] });
    const remove = vi.spyOn(h.store, "remove");
    await expect(h.runtime.purge(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE", message: expect.stringContaining("close the program") });
    expect(remove).not.toHaveBeenCalled();
    await h.runtime.purge(PLAN_ID, ORCH);
    expect(remove).toHaveBeenCalledExactlyOnceWith(PLAN_ID);
  });

  it.each(["paused", "running"] as const)("#202: purge never collects a slot of another plan whose ledger exists (%s), however old its marker", async (status) => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    const { pool, fs, git, provisioner } = await physicalPool(h, 1);
    try {
      await h.begin();
      await h.settled();
      const other = planOf([task("T9")]);
      other.planId = "plan-other";
      other.status = status;
      await (await h.store.create(other, h.deps.holder("ses-other"))).close();
      // The other plan's clean, released slot; its marker was last written longer ago than the pool's unknown-plan age.
      const ago = UNKNOWN_PLAN_GC_AGE_MS + 86_400_000;
      const past: Clock = {
        now: () => h.clock.now() - ago,
        iso: (ms) => h.clock.iso(ms ?? h.clock.now() - ago),
        setTimer: (ms, fn) => h.clock.setTimer(ms, fn),
        clearTimer: (timer) => { h.clock.clearTimer(timer); },
        randomHex: (bytes) => h.clock.randomHex(bytes),
      };
      const root = await fs.realpath(h.root);
      const otherPool = createSlotPool({ planId: "plan-other", repoKey: "repo-key", toplevel: REPO,
        slotsDir: join(root, "physical-slots"), markersDir: join(root, "markers"), executorHome: root,
        maxParallel: 1, fs, git, clock: past, provisioner });
      await otherPool.open();
      const slot = await otherPool.acquire("plan-other", "plan:plan-other:T9", SHA);
      await otherPool.release(slot.slot);
      otherPool.close();
      const gc = vi.spyOn(pool, "gc");

      await h.runtime.purge(PLAN_ID, ORCH);

      expect(await pool.list("plan-other")).toEqual([expect.objectContaining({ slot: slot.slot, state: "ready", path: slot.path })]);
      expect(await fs.lstat(slot.path)).not.toBeNull();
      await expect(h.store.read(PLAN_ID)).rejects.toMatchObject({ code: "E_LEDGER_NOT_FOUND" });
      await expect(h.store.read("plan-other")).resolves.toMatchObject({ status });
      const finished = need(gc.mock.calls[gc.mock.calls.length - 1]?.[0], "purge gc predicate");
      expect(await finished(PLAN_ID)).toBe(true);
      expect(await finished("plan-other")).toBe(false);
      expect(await finished("plan-gone")).toBeNull();
    } finally {
      await h.close();
      pool.close();
    }
  });

  const UNSAVED_NOTE = "unsaved work prevents collection: slot has uncommitted changes; save its work before gc";

  it("#202: purge is not refused by unsaved work in a slot outside the plan's slots directory", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    const reported = [
      `${defaultSlotsDir(REPO, "plan-other")}\\slot-1: ${UNSAVED_NOTE}`,
      `C:/elsewhere/plan-other/slot-2: ${UNSAVED_NOTE}`,
    ];
    const purgeSlots = vi.fn<NonNullable<RuntimeDeps["purgeSlots"]>>().mockResolvedValue({ removed: [], reported });
    h.deps.purgeSlots = purgeSlots;
    await h.runtime.purge(PLAN_ID, ORCH);
    expect(purgeSlots).toHaveBeenCalledOnce();
    await expect(h.store.read(PLAN_ID)).rejects.toMatchObject({ code: "E_LEDGER_NOT_FOUND" });
  });

  it.each([
    ["the configured slots directory", (dir: string) => `${dir}/slot-1`],
    ["the configured slots directory (other separators and case)", (dir: string) => `${dir.replace(/\//g, "\\").toUpperCase()}\\slot-1`],
    ["the default slots directory", () => `${defaultSlotsDir(REPO, PLAN_ID)}\\slot-1`],
  ] as const)("#202: unsaved work in a slot under %s still refuses purge, next to another plan's note", async (_where, slotPath) => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    const own = `${slotPath(need(h.ledger().config.slotsDir, "slotsDir"))}: ${UNSAVED_NOTE}`;
    const reported = [`${defaultSlotsDir(REPO, "plan-other")}\\slot-1: ${UNSAVED_NOTE}`, own];
    const remove = vi.spyOn(h.store, "remove");
    h.deps.purgeSlots = vi.fn<NonNullable<RuntimeDeps["purgeSlots"]>>().mockResolvedValue({ removed: [], reported });
    await expect(h.runtime.purge(PLAN_ID, ORCH)).rejects.toMatchObject({
      code: "E_PLAN_STATE", message: expect.stringContaining("pool refused unsaved work"), detail: { planId: PLAN_ID, reported },
    });
    expect(remove).not.toHaveBeenCalled();
    await expect(h.store.read(PLAN_ID)).resolves.toMatchObject({ status: "aborted" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------------------

describe("lifecycle to integrated and done", () => {
  it.each(["required", "deferred", "none"] as const)("opens the phase gate and launches QA when the last read-only task finishes with no changes (%s), without an orchestrator turn", async (verify) => {
    const rows: ObservationRecord[] = [];
    const draft = planOf([
      task("T1"),
      task("T2", { verify, footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } }),
      task("QA", { kind: "qa", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } }),
      task("QA2", { phase: "p2", kind: "qa", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } }),
    ], { edges: [edge("T1", "T2")] });
    draft.phases.push({ ...need(draft.phases[0], "phase"), id: "p2", dependsOn: ["p1"] });
    need(draft.waves[0], "wave").phases.push("p2");
    const h = await mk(draft, createV2Observations({ write: (line) => { rows.push(JSON.parse(line)); } }));
    await h.begin();
    const phaseId = need(h.task("T2").phase, "task phase");
    // Play Q's no-suite gate reconciliation on the real ledger; all other queue-double semantics stay unchanged.
    const checked = vi.spyOn(h.parts().queue, "checkPhase").mockImplementation(async (id) => {
      const ph = h.ledger().phases.find((p) => p.id === id);
      if (ph?.gate !== "pending" || !phaseIntegrated(h.ledger(), id)) return;
      if (h.state("T2") === "done") {
        expect(h.task("T2").slot).toBeNull();
        expect(h.slots.byOwner.has(`plan:${PLAN_ID}:T2`)).toBe(false);
        expect(h.registry.heldBy(`${PLAN_ID}:T2`)).toEqual([]);
      }
      await h.parts().writer.append(() => [{
        type: "gate-changed", phaseId: id, from: "pending", to: "awaiting-qa", trigger: "phase-integrated", qaRound: ph.qaRound,
      }]);
      h.parts().listener.onGate(id, "awaiting-qa");
    });
    await toVerified(h, "T1");
    await qIntegrate(h, "T1");
    h.parts().leases.releaseTask("T1");
    await h.slots.release("slot-1");
    await h.parts().queue.checkPhase(phaseId);
    expect(h.ledger().phases.find((p) => p.id === phaseId)?.gate).toBe("pending");
    expect(h.launcher.runOf("QA", 1)).toBeUndefined();
    h.git.dirty = () => false;
    const last = await h.running("T2", 1, "ses-last");
    last.complete("DONE: nothing to change");
    await until(() => h.state("T2") === "done", "last task done");
    const qa = await h.runOf("QA", 1);
    expect((await h.events()).some((e) => e.type === "gate-changed" && e.phaseId === phaseId && e.to === "awaiting-qa")).toBe(true);
    expect(h.ledger().phases.find((p) => p.id === phaseId)?.gate).toBe("qa-running");
    expect(qa.req.attempt).toBe(1);
    await h.runOf("QA2", 1);
    expect((await h.events()).some((e) => e.type === "gate-changed" && e.phaseId === "p2" && e.to === "awaiting-qa")).toBe(true);
    expect(checked.mock.calls.map(([id]) => id)).toEqual(["p1", "p1", "p2"]);
    expect(h.hosts.delivered).toEqual([]);
    expect(rows.filter((r) => r.family === "scheduler" && r.action === "ledger")).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: expect.objectContaining({ edges: expect.arrayContaining([{ from: "T1", to: "T2" }]),
        phases: expect.arrayContaining([expect.objectContaining({ id: phaseId, gate: "awaiting-qa" })]),
        tasks: expect.arrayContaining([expect.objectContaining({ id: "T2", state: "done" })]),
      }) }),
    ]));
  });

  it("launches with a durable nonce, a slot and a lease, then commits, verifies and enqueues (to verified)", async () => {
    const h = await mk(planOf([task("T1", { route: { line: "[route needs=shell,edit]", role: "implementer", tier: "fast", pin: false } })]));
    await h.begin();
    const run = await h.runOf("T1", 1);

    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(h.state("T1")).toBe("dispatched");
    expect(run.durableNonce).toBe(true);
    expect(a1.nonce).toBe(run.req.nonce);
    expect(a1.callID).toBe("call-1");
    expect(h.clock.randoms).toContain(run.req.nonce);
    expect(run.req.context).toEqual({ bootID: GATE_CONTEXT.bootID, epoch: 1, callID: "call-1" });
    expect(run.req.workRoot).toBe(slotPathOf("slot-1"));
    expect(run.req.role).toBe("implementer");
    expect(run.req.route.agent).toBe("implementer");
    expect([...run.req.grant].sort()).toEqual(["edit", "shell"]);
    expect(run.req.prompt).toContain(run.req.nonce);
    expectOrdered(h.log, [
      "slots.acquire:plan:plan-one:T1",
      "slots.reset:slot-1",
      "leases.acquire:plan-one:T1",
      "launcher.launch:T1#1 nonceDurable=true",
    ]);
    expect(h.pins).toEqual([ORCH]);

    await run.child("ses-c1");
    expect(h.state("T1")).toBe("running");
    expect(h.task("T1").attempts[0]?.childSessionID).toBe("ses-c1");
    run.complete("Done. Implemented src/T1.ts.");
    await untilEnqueued(h, "T1");

    const t = h.task("T1");
    expect(t.slot).toBe("slot-1");
    expect(t.branch).toBe(taskBranchName(PLAN_ID, "T1"));
    expect(t.attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "pass" });
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.parts().queue.enqueued).toEqual([["T1"]]);
    expect(h.git.calls.map((c) => c.args[0])).toEqual(["worktree", "config", "status", "switch", "add", "commit", "rev-parse"]);
    expect(h.git.calls[2]?.cwd).toBe(slotPathOf("slot-1"));
    expectOrdered(h.log, ["slots.cleanForChecks:slot-1", "queue.enqueue:T1"]);
    expect(h.slots.released).toEqual([]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual(["src/T1.ts"]);
  });

  it("holds leases and the slot until Q's row 30; Rt never releases them on onIntegrated", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await toVerified(h, "T1");
    const mark = h.registry.releases.length;

    await qIntegrate(h, "T1");
    await h.settled();
    expect(h.state("T1")).toBe("integrated");
    expect(h.registry.releases.slice(mark)).toEqual([]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual(["src/T1.ts"]);
    expect(h.slots.released).toEqual([]);

    // Q's own release, after the fsync of its batch.
    h.parts().leases.releaseTask("T1");
    await h.slots.release("slot-1");
    expect(h.registry.releases.slice(mark)).toEqual(["plan-one:T1"]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it.each(["required", "deferred", "none"] as const)("a task with nothing to commit and no declared writes goes straight to done and frees its resources (%s)", async (verify) => {
    const h = await mk(planOf([task("T1", { verify, footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } })]));
    h.git.dirty = () => false;
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Nothing to change.");
    await until(() => h.state("T1") === "done", "T1 done");

    const t = h.task("T1");
    expect(t.slot).toBeNull();
    expect(t.attempts[0]).toMatchObject({ outcome: "succeeded", verdict: null });
    expect(h.parts().queue.enqueued).toEqual([]);
    expect(h.verifier.calls).toEqual([]);
    await until(() => h.slots.released.length === 1, "slot released");
    expect(h.slots.released).toEqual(["slot-1"]);
    expect(h.registry.releases.at(-1)).toBe("plan-one:T1");
    expect((await h.events()).some((e) => e.type === "task-transition" && e.to === "done" && e.trigger === "no-changes")).toBe(true);
  });

  it.each(["manual", "preflight"] as const)("reporting a %s task done checks its phase and transitive QA-only dependent phases", async (kind) => {
    const draft = planOf([
      task("M1", { kind, verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } }),
      task("Q2", { phase: "p2", kind: "qa", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } }),
      task("Q3", { phase: "p3", kind: "qa", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } }),
    ]);
    const phase = need(draft.phases[0], "phase");
    draft.phases.push({ ...phase, id: "p2", dependsOn: [phase.id] }, { ...phase, id: "p3", dependsOn: ["p2"] });
    need(draft.waves[0], "wave").phases.push("p2", "p3");
    const h = await mk(draft);
    await h.begin();
    await until(() => h.state("M1") === "ready", "manual/preflight ready");
    const checked = vi.spyOn(h.parts().queue, "checkPhase").mockImplementation(async (id) => {
      const ph = need(h.ledger().phases.find((p) => p.id === id), "phase");
      if (ph.gate !== "pending" || !phaseIntegrated(h.ledger(), id)) return;
      await h.parts().writer.append(() => [{
        type: "gate-changed", phaseId: id, from: "pending", to: "awaiting-qa", trigger: "phase-integrated", qaRound: ph.qaRound,
      }]);
      h.parts().listener.onGate(id, "awaiting-qa");
    });
    await h.runtime.done(PLAN_ID, "M1", ORCH);
    expect(checked.mock.calls.map(([id]) => id)).toEqual(["p1", "p2", "p3"]);
    await h.runOf("Q2", 1);
    await h.runOf("Q3", 1);
    expect((await h.events()).flatMap((e) => e.type === "gate-changed" && e.to === "awaiting-qa" ? [e.phaseId] : [])).toEqual(["p1", "p2", "p3"]);
  });

  it("a slot release that throws is logged as a warning and the task still ends done", async () => {
    const h = await mk(planOf([task("T1", { footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } })]));
    h.git.dirty = () => false;
    h.slots.release = async () => {
      throw new Error("release boom");
    };
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Nothing to change.");
    await until(() => h.state("T1") === "done", "T1 done");
    await until(() => h.logs.some((l) => l.startsWith("warn: slot release failed")), "slot release warning");
    expect(h.logs.find((l) => l.startsWith("warn: slot release failed"))).toContain("release boom");
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it.each(["required", "deferred", "none"] as const)("M39 amended: a writing task with no diff fails, counts, retries and parks at the attempt bound (%s)", async (verify) => {
    const h = await mk(planOf([task("T1", { verify })], { config: { maxAttempts: 2 } }));
    h.git.dirty = () => false;
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done, I think.");
    const second = await h.running("T1", 2, "ses-c2");

    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(a1.outcome).toBe("succeeded");
    expect(a1.context).toBe("no changes");
    expect(h.verifier.calls).toEqual([]);
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
    expect((await h.events()).some((e) => e.type === "task-transition" && e.trigger === "commit-failed")).toBe(true);
    expect(second.req.prompt).toContain("no changes");

    second.complete("DONE: already implemented; nothing to change.");
    await until(() => h.state("T1") === "parked", "T1 parked");
    await until(() => h.ledger().inbox.length === 1, "park inbox item");
    await h.settled();
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1, 2]);
    expect(h.parts().policy.parks).toEqual([{ taskId: "T1", cause: "exhausted", text: "no changes" }]);
    expect(h.launcher.runs).toHaveLength(2);
    expect(h.task("T1").attempts.map((a) => a.context)).toEqual(["no changes", "no changes"]);
    expect(h.task("T1").slot).toBeNull();
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
    expect(h.parts().queue.enqueued).toEqual([]);
    expect(h.verifier.calls).toEqual([]);
    const events = await h.events();
    expect(events.filter((e) => e.type === "task-transition" && e.from === "completed" && e.to === "failed" && e.trigger === "commit-failed")).toHaveLength(2);
    expect(events.some((e) => e.type === "task-transition" && e.to === "done")).toBe(false);
  });

  it("a qa task whose report parses goes to QaLoop, ends done and frees its slot", async () => {
    const qa = task("Q1", {
      kind: "qa",
      verify: "none",
      footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] },
    });
    const h = await mk(planOf([qa], { gate: "awaiting-qa" }));
    await h.begin();
    const run = await h.running("Q1", 1, "ses-q");
    expect(h.ledger().phases[0]?.gate).toBe("qa-running");
    run.complete(QA_OK_TEXT);
    await until(() => h.state("Q1") === "done", "Q1 done");
    // qaSuccess: append, then await releaseResources, then QaLoop.onQaResult: wait for the last step.
    await until(() => h.parts().qa.results.length === 1, "QaLoop.onQaResult");

    expect(h.parts().qa.results).toEqual([{ taskId: "Q1", report: { findings: [] } }]);
    expect(h.task("Q1").attempts[0]?.context).toBe(QA_OK_TEXT);
    expect(h.task("Q1").slot).toBeNull();
    await until(() => h.slots.released.length === 1, "qa slot released");
    expect(h.parts().queue.enqueued).toEqual([]);
  });

  it("unparsable qa output fails the first attempt (counted) and parks the second", async () => {
    const qa = task("Q1", {
      kind: "qa",
      verify: "none",
      footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] },
    });
    const h = await mk(planOf([qa], { gate: "awaiting-qa" }));
    await h.begin();
    const first = await h.running("Q1", 1, "ses-q1");
    first.complete("I could not produce the findings document.");
    const second = await h.running("Q1", 2, "ses-q2");
    expect(h.task("Q1").attempts[0]?.context.startsWith(QA_UNPARSABLE_CONTEXT_PREFIX)).toBe(true);
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
    second.complete("Still prose, no JSON.");
    await until(() => h.state("Q1") === "parked", "Q1 parked");

    const park = need(h.parts().policy.parks[0], "park");
    expect(park.cause).toBe("qa-unparsable");
    expect(park.text.startsWith(QA_UNPARSABLE_CONTEXT_PREFIX)).toBe(true);
    expect(h.parts().qa.results).toEqual([]);
  });
});

describe("failure, retry, conflict and commit failure", () => {
  it("a FAIL verdict with attempts left keeps slot and leases, records the findings and relaunches", async () => {
    const h = await mk(planOf([task("T1")]));
    h.verifier.queue.push({ verdict: "fail", findings: "lint failed in src/T1.ts" });
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const mark = h.registry.releases.length;
    run.complete("Done.");
    const second = await h.runOf("T1", 2);

    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(a1).toMatchObject({ outcome: "succeeded", verdict: "fail", context: "lint failed in src/T1.ts" });
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
    expect(h.parts().policy.parks).toEqual([]);
    expect(h.parts().queue.enqueued).toEqual([]);
    expect(h.registry.releases.slice(mark)).toEqual([]);
    expect(h.slots.released).toEqual([]);
    expect(second.req.attempt).toBe(2);
    expect(second.req.prompt).toContain("lint failed in src/T1.ts");
    expect(second.durableNonce).toBe(true);
    expect(second.req.nonce).not.toBe(run.req.nonce);
    expect((await h.events()).some((e) => e.type === "task-transition" && e.from === "failed" && e.to === "ready" && e.trigger === "retry")).toBe(true);
  });

  it("a FAIL verdict with attempts exhausted parks through the policy with the findings", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxAttempts: 1 } }));
    h.verifier.queue.push({ verdict: "fail", findings: "tests failed" });
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await until(() => h.state("T1") === "parked", "T1 parked");
    // PolicyDouble.park appends the park batch first and the inbox item second: wait for the second append too.
    await until(() => h.ledger().inbox.length === 1, "park inbox item");

    expect(h.parts().policy.parks).toEqual([{ taskId: "T1", cause: "exhausted", text: "tests failed" }]);
    expect(h.launcher.runs).toHaveLength(1);
    expect(h.task("T1").slot).toBeNull();
    expect(h.ledger().inbox.map((i) => ({ kind: i.kind, taskId: i.taskId }))).toEqual([{ kind: "failure", taskId: "T1" }]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it("a conflict resets the slot to the integration head, then the task is ready again with the conflict as context", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await toVerified(h, "T1");
    const resetsBefore = h.slots.resets.length;

    await qConflict(h, "T1", "CONFLICT (content): src/T1.ts");
    const second = await h.runOf("T1", 2);

    expect(h.slots.resets.slice(resetsBefore)[0]).toEqual({ slot: "slot-1", commit: SHA });
    expect(h.task("T1").attempts[0]?.context).toBe("CONFLICT (content): src/T1.ts");
    expect(h.state("T1")).toBe("dispatched");
    expect(second.req.attempt).toBe(2);
    expect(second.req.prompt).toContain("CONFLICT (content): src/T1.ts");
    const ev = await h.events();
    const back = ev.findIndex((e) => e.type === "task-transition" && e.from === "conflict" && e.to === "ready" && e.trigger === "retry");
    expect(back).toBeGreaterThan(-1);
    expect(h.registry.heldBy("plan-one:T1")).toEqual(["src/T1.ts"]);
    expect(h.slots.released).toEqual([]);
  });

  it.each([
    ["a plain git failure", "fatal: something broke"],
    ["a missing git identity", "Author identity unknown"],
  ])("commit failure (%s) fails the attempt with the git message and retries", async (_name, stderr) => {
    const h = await mk(planOf([task("T1")]));
    h.git.failOn = { verb: "commit", stderr };
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await h.runOf("T1", 2);

    expect(h.task("T1").attempts[0]?.context).toContain("git commit failed (exit 1)");
    expect(h.task("T1").attempts[0]?.context).toContain(`stderr: ${stderr}`);
    expect(h.verifier.calls).toEqual([]);
    expect(h.parts().queue.enqueued).toEqual([]);
    expect((await h.events()).some((e) => e.type === "task-transition" && e.from === "completed" && e.to === "failed" && e.trigger === "commit-failed")).toBe(true);
  });

  it("row 4b: a malformed route line fails the attempt without a launch and parks when no attempt is left", async () => {
    const h = await mk(
      planOf([task("T1", { route: { line: "task: do it", role: "implementer", tier: "fast", pin: false } })], {
        config: { maxAttempts: 1 },
      }),
    );
    await h.begin();
    await until(() => h.state("T1") === "parked", "T1 parked");

    expect(h.launcher.runs).toHaveLength(0);
    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(a1.outcome).toBe("failed");
    expect(a1.context.length).toBeGreaterThan(0);
    expect(h.parts().policy.parks[0]).toMatchObject({ taskId: "T1", cause: "exhausted", text: a1.context });
    await until(async () => (await h.counters()).some((c) => c.key === "launch-failed" && c.labels.row === "L1"), "launch-failed L1");
  });

  it("a lease race at launch releases only what the step acquired and skips the task", async () => {
    const h = await mk(planOf([task("T1")]));
    h.slots.onAcquire = () => {
      h.slots.onAcquire = null;
      h.registry.plant("src/T1.ts", "ses-foreign", null);
    };
    await h.begin();
    await until(async () => (await h.counters()).some((c) => c.key === "launch-skipped" && c.labels.reason === "lease-race"), "lease-race counter");

    expect(h.launcher.runs).toHaveLength(0);
    expect(h.state("T1")).toBe("ready");
    expect(h.slots.released).toEqual(["slot-1"]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
    expect(h.registry.holderOf("src/T1.ts")).toEqual({ holderID: "ses-foreign", taskRef: null });
  });
});

describe("wakes (D15, M32)", () => {
  const wakeEvents = async (h: Harness): Promise<Array<{ reason: string; stateKey: string }>> =>
    (await h.events()).flatMap((e) => (e.type === "wake" ? [{ reason: e.reason, stateKey: e.stateKey }] : []));
  const manual = (): TaskNode =>
    task("M1", { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } });

  it("a manual task that becomes ready wakes the orchestrator once, and not again after a restart", async () => {
    const h = await mk(planOf([manual()]));
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "manual-ready wake");

    expect(h.hosts.delivered[0]).toMatchObject({
      sessionID: ORCH,
      resume: true,
      metadata: { planId: PLAN_ID, reason: "manual-ready", stateKey: "manual-ready:M1:0" },
    });
    expect(h.runtime.manualReady(ORCH)).toEqual([{ taskId: "M1", kind: "manual" }]);
    expect(await h.runtime.ready(PLAN_ID)).toEqual({ launchable: [], manual: ["M1"] });
    h.runtime.onRouterToolCall(ORCH);
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.hosts.keys()).toEqual(["manual-ready:M1:0"]);

    await h.restart();
    await h.settled();
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.hosts.keys()).toEqual(["manual-ready:M1:0"]);
    expect(await wakeEvents(h)).toEqual([{ reason: "manual-ready", stateKey: "manual-ready:M1:0" }]);
    expect(h.runtime.manualReady(ORCH)).toEqual([{ taskId: "M1", kind: "manual" }]);

    await h.runtime.done(PLAN_ID, "M1", ORCH);
    expect(h.state("M1")).toBe("done");
    expect(h.runtime.manualReady(ORCH)).toEqual([]);
  });

  it("a stale context wakes exactly once per state key; a new key inside the debounce is retried after it", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "first stale-context wake");
    h.runtime.onRouterToolCall(ORCH);
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.hosts.keys()).toEqual(["stale-context:boot:1"]);
    expect(h.launcher.runs).toHaveLength(0);

    h.launcher.gateValue = staleGate("stale-context:boot:2");
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.hosts.keys()).toEqual(["stale-context:boot:1"]);
    expect(h.clock.pendingTimers()).toBeGreaterThan(0);
    // QA-3.1-5: a debounced wake is not an attempt and is not journaled.
    expect((await h.metrics()).some((m) => m.name === "wake" && m.stateKey === "stale-context:boot:2")).toBe(false);

    h.clock.advance(1000);
    await until(() => h.hosts.delivered.length === 2, "debounced retry");
    expect(h.hosts.keys()).toEqual(["stale-context:boot:1", "stale-context:boot:2"]);
    await h.settled();
    expect((await wakeEvents(h)).map((w) => w.stateKey)).toEqual(["stale-context:boot:1", "stale-context:boot:2"]);
  });

  it("a failed delivery is retried at least a debounce later as #2, then #3, and then stops", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    h.hosts.failures = 2;
    await h.begin();
    await until(() => h.hosts.attempted.length === 1, "first attempt");
    expect(h.hosts.attempted).toEqual(["stale-context:boot:1"]);

    h.clock.advance(1000);
    await until(() => h.hosts.attempted.length === 2, "retry #2");
    h.clock.advance(1000);
    await until(() => h.hosts.attempted.length === 3, "retry #3");
    expect(h.hosts.attempted).toEqual(["stale-context:boot:1", "stale-context:boot:1#2", "stale-context:boot:1#3"]);
    expect(h.hosts.keys()).toEqual(["stale-context:boot:1#3"]);

    h.runtime.onRouterToolCall(ORCH);
    h.clock.advance(5000);
    await h.settled();
    expect(h.hosts.attempted).toHaveLength(3);
  });

  it("three failed deliveries give up and count wake-failed", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    h.hosts.failures = 3;
    await h.begin();
    await until(() => h.hosts.attempted.length === 1, "first attempt");
    h.clock.advance(1000);
    await until(() => h.hosts.attempted.length === 2, "retry #2");
    h.clock.advance(1000);
    await until(() => h.hosts.attempted.length === 3, "retry #3");
    await until(async () => (await h.counters()).some((c) => c.key === "wake-failed" && c.labels.reason === "stale-context"), "wake-failed counter");

    h.runtime.onRouterToolCall(ORCH);
    h.clock.advance(5000);
    await h.settled();
    expect(h.hosts.attempted).toHaveLength(3);
    expect(h.hosts.delivered).toEqual([]);
  });
});

describe("launch step edges (M37)", () => {
  const counterWith = async (h: Harness, key: string, label: string, value: string): Promise<boolean> =>
    (await h.counters()).some((c) => c.key === key && c.labels[label] === value);

  it("a slot pool without a free slot skips the launch as 'slot-unavailable' and leaves the task ready", async () => {
    const h = await mk(planOf([task("T1")]));
    h.slots.acquire = async () => {
      throw new ExecutorError("E_SLOT_UNAVAILABLE", "no slot");
    };
    await h.begin();
    await until(() => counterWith(h, "launch-skipped", "reason", "slot-unavailable"), "slot-unavailable counter");
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.state("T1")).toBe("ready");
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it("any other slot error skips the launch as 'provision'", async () => {
    const h = await mk(planOf([task("T1")]));
    h.slots.acquire = async () => {
      throw new Error("disk gone");
    };
    await h.begin();
    await until(() => counterWith(h, "launch-skipped", "reason", "provision"), "provision counter");
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.state("T1")).toBe("ready");
  });

  it("a context that goes stale between the tick and the launch abandons the step and frees what it took", async () => {
    const h = await mk(planOf([task("T1")]));
    h.slots.onAcquire = () => {
      h.slots.onAcquire = null;
      h.launcher.gateValue = DISPOSED_GATE;
    };
    await h.begin();
    await until(() => h.slots.released.length === 1, "slot released by the abandoned step");
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.state("T1")).toBe("ready");
    expect(h.task("T1").attempts).toEqual([]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it("a phase paused between the tick and the dispatch batch makes row 4 write nothing; the step frees what it took", async () => {
    const h = await mk(planOf([task("T1")]));
    h.slots.onAcquire = () => {
      h.slots.onAcquire = null;
      // Queued on the writer before row 4's batch, so the batch sees the phase paused.
      void h.parts().writer.append([{ type: "phase-paused", phaseId: "p1", paused: true, reason: "test" }]);
    };
    await h.begin();
    await until(() => h.slots.released.length === 1, "slot released by the abandoned step");
    expect(h.ledger().phases[0]?.paused).toBe(true);
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.task("T1").attempts).toEqual([]);
    expect(h.state("T1")).toBe("ready");
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it("a git failure while preparing the prompt skips the launch as 'provision' and frees the fresh slot", async () => {
    const h = await mk(planOf([task("T1")]));
    h.git.failOn = { verb: "worktree", stderr: "fatal: not a git repository" };
    await h.begin();
    await until(() => h.slots.released.length === 1, "slot released");
    expect(h.slots.released).toEqual(["slot-1"]);
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.task("T1").attempts).toEqual([]);
    await until(async () => (await h.counters()).some((c) => c.key === "launch-skipped" && c.labels.reason === "provision"), "provision counter");
  });

  it("a launcher that throws E_LAUNCH_TASK (L2) fails the attempt and counts it", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.launchFailure = new ExecutorError("E_LAUNCH_TASK", "bad route");
    await h.begin();
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "failed" });
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
    expect(await counterWith(h, "launch-failed", "row", "L2")).toBe(true);
  });

  it("a launcher that throws E_NO_CONTEXT (L3) loses the attempt with 'no-context' and relaunches", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.launchFailure = new ExecutorError("E_NO_CONTEXT", "no context");
    await h.begin();
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(h.parts().policy.counted).toEqual([]);
    expect(await counterWith(h, "launch-failed", "row", "L3")).toBe(true);
  });

  it("a launcher that throws an unknown error (L4) loses the attempt as 'launch-error'", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.launchFailure = new Error("spawn failed");
    await h.begin();
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(await counterWith(h, "launch-failed", "row", "L4")).toBe(true);
  });

  it("a launcher that is disposed (E_DISPOSED) releases only the capacity token", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.launchFailure = new ExecutorError("E_DISPOSED", "disposed");
    await h.begin();
    await until(async () => (await counterWith(h, "launch-failed", "row", "L4")), "launch-failed counter");
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.state("T1")).toBe("dispatched");
  });
});

describe("confirmations and child ends (rows 11, 12, 16, 18)", () => {
  const counterWith = async (h: Harness, key: string, label: string, value: string): Promise<boolean> =>
    (await h.counters()).some((c) => c.key === key && c.labels[label] === value);

  it("a task-error confirmation fails the attempt (counted) with the launcher's message and retries", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    run.confirm({ kind: "unconfirmed", reason: "task-error", error: "unknown model" });
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "failed", context: "unknown model" });
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
    expect(await counterWith(h, "launch-failed", "row", "L8")).toBe(true);
  });

  it("a task-error confirmation without a message falls back to 'task error'", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    run.confirm({ kind: "unconfirmed", reason: "task-error", error: null });
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]?.context).toBe("task error");
  });

  it.each([
    ["superseded", "L5"],
    ["threw", "L6"],
    ["timeout", "L7"],
    ["hook-failed", "L9"],
  ] as const)("a '%s' confirmation loses the dispatched attempt uncounted (%s) and relaunches", async (reason, row) => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    run.confirm({ kind: "unconfirmed", reason, error: null });
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(h.parts().policy.counted).toEqual([]);
    expect(await counterWith(h, "launch-failed", "row", row)).toBe(true);
  });

  it("a confirmation that arrives after the child started changes nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    await run.hooks.onChildCreated("ses-c1");
    run.confirm({ kind: "unconfirmed", reason: "timeout", error: null });
    await h.quiet(); // the late confirmation was processed (the child stays alive)
    expect(h.state("T1")).toBe("running");
    expect(h.task("T1").attempts[0]?.outcome).toBeNull();
    expect(h.launcher.runs).toHaveLength(1);
  });

  it("a child that ends 'lost' while still dispatched is uncounted and relaunched (row 11)", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    run.end({ kind: "lost", childSessionID: null, reason: "restart", endedAt: h.clock.iso() });
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(h.parts().policy.counted).toEqual([]);
  });

  it("an end of kind 'capacity' returns the running task to ready, uncounted", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.end({ kind: "capacity", childSessionID: "ses-c1", error: ERR_RATE_LIMIT, endedAt: h.clock.iso() });
    await h.runOf("T1", 2);
    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(a1.outcome).toBe("capacity");
    expect(countsTowardMaxAttempts(a1)).toBe(false);
    expect(h.parts().policy.counted).toEqual([]);
  });

  it("an end of a task that is not running (here: still dispatched, 'completed') is ignored", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    run.complete("Done before the child was journaled.");
    await h.quiet(); // the end was processed (the launch stays unconfirmed)
    expect(h.state("T1")).toBe("dispatched");
    expect(h.task("T1").attempts[0]?.outcome).toBeNull();
    expect(h.verifier.calls).toEqual([]);
  });

  it.each([
    ["ESCALATE: need a decision\nplease advise", "escalate"],
    ["NEED CONTEXT: which API?", "ambiguity"],
    ["SCOPE GROWTH: this is bigger than planned", "ambiguity"],
    ["NEED MORE: something else entirely", "ambiguity"],
  ] as const)("child text %j parks the task through the policy as '%s'", async (text, cause) => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete(text);
    await until(() => h.state("T1") === "parked", "T1 parked");
    expect(h.parts().policy.parks).toEqual([{ taskId: "T1", cause, text }]);
    expect(h.verifier.calls).toEqual([]);
    expect(h.parts().queue.enqueued).toEqual([]);
  });

  it("a qa task whose unparsable output starts with a lease request is treated as a lease request, not as bad output", async () => {
    const qa = task("Q1", {
      kind: "qa",
      verify: "none",
      footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] },
    });
    const h = await mk(planOf([qa], { gate: "awaiting-qa" }));
    await h.begin();
    const run = await h.running("Q1", 1, "ses-q1");
    run.complete("NEED MORE: lease src/extra.ts\nI need to write a file.");
    await h.runOf("Q1", 2);
    expect(h.task("Q1").footprint.writes).toEqual(["src/extra.ts"]);
    expect(h.task("Q1").attempts[0]).toMatchObject({ outcome: "interrupted" });
    expect(h.parts().qa.results).toEqual([]);
  });

  it("a stale end for an attempt that is no longer open does nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const old = await h.runOf("T1", 1);
    old.confirm({ kind: "unconfirmed", reason: "timeout", error: null });
    const fresh = await h.running("T1", 2, "ses-c2");
    const before = h.task("T1").attempts.map((a) => a.outcome);
    expect(before).toEqual(["lost", null]);
    // #193: the timeout already settled attempt 1's launch completion (lost/unconfirmed), so a later `old.complete` never
    // reached the runtime. The late end arrives as the adapter delivers a host's terminal event: `onChildEnd` for the
    // closed attempt 1 while attempt 2 is open and running, so only the closed-attempt guard of `handleEnd` stops it.
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "late", endedAt: h.clock.iso() });
    await h.quiet(); // the tick the end's bookkeeping scheduled ended too (the fresh child stays alive)
    expect(h.task("T1").attempts.map((a) => a.outcome)).toEqual(before);
    expect(h.state("T1")).toBe("running");
    expect(h.verifier.calls).toEqual([]);
    expect(h.logs.filter((l) => l.startsWith("error:"))).toEqual([]);
    expect(fresh.settled).toBe(false);
  });
});

describe("verification outcomes", () => {
  it("a verifier that throws counts as 'unverifiable': the attempt fails with the error text and retries", async () => {
    const h = await mk(planOf([task("T1")]));
    h.verifier.verify = async () => {
      throw new Error("checks crashed");
    };
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "unverifiable", context: "checks crashed" });
    expect(h.parts().queue.enqueued).toEqual([]);
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
  });

  it("an 'unverifiable' verdict from the verifier is a failure like 'fail'", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxAttempts: 1 } }));
    h.verifier.queue.push({ verdict: "unverifiable", findings: "no test runner" });
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await until(() => h.state("T1") === "parked", "T1 parked");
    expect(h.parts().policy.parks).toEqual([{ taskId: "T1", cause: "exhausted", text: "no test runner" }]);
  });

  it("an attempt context that is empty parks with the 'attempts exhausted' text", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxAttempts: 1 } }));
    h.verifier.queue.push({ verdict: "fail", findings: "" });
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await until(() => h.state("T1") === "parked", "T1 parked");
    expect(h.parts().policy.parks).toEqual([{ taskId: "T1", cause: "exhausted", text: "attempts exhausted (1)" }]);
  });

  it("a git failure while inspecting the slot fails the attempt with the git message instead of throwing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    h.git.failOn = { verb: "status", stderr: "fatal: not a git repository" };
    run.complete("Done.");
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]?.context).toBe("git status failed (exit 1); stderr: fatal: not a git repository");
    expect(h.verifier.calls).toEqual([]);
  });
});

describe("integration listener (Q -> Rt)", () => {
  it("onFailed counts the last attempt and retries the task Q failed", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await toVerified(h, "T1");
    await h.parts().writer.append([tr("T1", "verified", "integrating", "dequeued"), tr("T1", "integrating", "failed", "checks-failed")]);
    h.parts().listener.onFailed("T1");
    await h.runOf("T1", 2);
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1, 1]);
    expect((await h.events()).some((e) => e.type === "task-transition" && e.from === "failed" && e.to === "ready" && e.trigger === "retry")).toBe(true);
  });

  it("onGate 'awaiting-qa' tells the QA loop; any other gate only re-ticks", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    h.parts().listener.onGate("p1", "awaiting-qa");
    await until(() => h.parts().qa.awaiting.length === 1, "onAwaitingQa");
    expect(h.parts().qa.awaiting).toEqual(["p1"]);
    h.parts().listener.onGate("p1", "qa-running");
    await h.quiet(); // the onGate step and the tick it started ended
    expect(h.parts().qa.awaiting).toEqual(["p1"]);
  });

  it("onInbox wakes the orchestrator once per inbox id", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    const item: InboxItem = {
      id: formatInboxId("question", 1),
      kind: "question",
      severity: "blocking",
      taskId: "T1",
      text: "which one?",
      options: [],
      answer: null,
      createdAt: T0,
    };
    const key = `inbox:${item.id}`;
    h.parts().listener.onInbox(item);
    await until(() => h.hosts.keys().includes(key), "inbox wake");
    h.parts().listener.onInbox(item);
    await h.quiet(); // the second onInbox step ended
    expect(h.hosts.keys().filter((k) => k === key)).toHaveLength(1);
  });

  it("a listener call after dispose is ignored", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1"); // confirmed: dispose waits for an unconfirmed launch, never for a live child
    const listener = h.parts().listener;
    await h.runtime.dispose();
    const launches = h.launcher.runs.length;
    listener.onIntegrated("T1");
    listener.onFailed("T1");
    await h.quiet(); // a step either call started would be tracked work, waited for here
    expect(h.launcher.runs).toHaveLength(launches);
  });
});

describe("restart: lease rebuild, slot lookup and capacity restore", () => {
  it("a lease that cannot be re-taken after restart is counted and raised as a blocking item", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const release = h.registry.releaseTask.bind(h.registry);
    h.registry.releaseTask = (ref: string): void => {
      release(ref);
      h.registry.plant("src/T1.ts", "ses-foreign", null);
    };
    await h.restart();
    await until(() => h.parts().policy.raised.length === 1, "lease rebuild item");
    const raised = need(h.parts().policy.raised[0], "raised item");
    expect(raised).toMatchObject({ kind: "failure", severity: "blocking", taskId: "T1" });
    // QA-4.2-26: the item also says the task is held and what ends the hold.
    expect(raised.text).toBe(
      "could not re-take the leases of T1 after restart; held by ses-foreign. " +
        "T1 is held (no adopt, commit, verify or enqueue) until its leases are free: finish or abort the holder " +
        "(or abort T1); it resumes on its own once the leases are released",
    );
    await until(async () => (await h.counters()).some((c) => c.key === "lease-rebuild-failed" && c.labels.taskId === "T1"), "lease-rebuild-failed counter");
  });

  it("after a restart the slot of a finishing child is looked up again and the task is verified", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.restart();
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "Done.", endedAt: h.clock.iso() });
    await untilEnqueued(h, "T1");
    expect(h.task("T1").slot).toBe("slot-1");
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.git.calls.some((c) => c.args[0] === "commit" && c.cwd === slotPathOf("slot-1"))).toBe(true);
  });

  it("after a restart a slot whose record is gone fails the commit step and the task is retried", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.restart();
    h.slots.records.clear();
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "Done.", endedAt: h.clock.iso() });
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", context: "slot record missing" });
    expect(h.logs.some((line) => line.includes("git commit failed"))).toBe(false);
    expect(h.verifier.calls).toEqual([]);
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
  });

  it("a slot lookup that throws on restart is logged and the task is rebuilt without a tree", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.slots.get = async () => {
      throw new Error("registry unreadable");
    };
    await h.restart();
    expect(h.logs.some((l) => l.startsWith("warn: slot lookup failed") && l.includes("registry unreadable"))).toBe(true);
    expect(h.parts().policy.raised).toEqual([]);
  });

  it("a capacity restore that fails on restart is logged and the plan still attaches", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1"); // confirmed, so the restart's dispose does not wait for the launch
    const real = h.store.exportPlan.bind(h.store);
    h.store.exportPlan = async () => {
      throw new Error("history unreadable");
    };
    await h.restart();
    expect(h.logs.some((l) => l.startsWith("warn: capacity restore failed") && l.includes("history unreadable"))).toBe(true);
    h.store.exportPlan = real;
    expect(h.runtime.planLine(ORCH)).toContain(`plan ${PLAN_ID}:`);
  });
});

describe("learned edge and lease needs (M13: rows 18b, 18b', R6)", () => {
  const needMore = (path: string): string => `NEED MORE: lease ${path}\nI must also edit it.`;

  it("18b: the holder is a plan task -> learned edge, footprint grows, the task goes back to pending and frees its slot", async () => {
    const h = await mk(planOf([task("T1"), task("T2")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const run2 = await h.running("T2", 1, "ses-c2");
    const slot2 = need(h.task("T2").slot, "T2 slot");
    run2.complete(needMore("src/T1.ts"));
    await until(() => h.state("T2") === "pending", "T2 pending");

    expect(h.ledger().edges.filter((e) => e.kind === "learned")).toEqual([
      { from: "T1", to: "T2", kind: "learned", confidence: expect.any(String) as unknown as Edge["confidence"], evidence: "NEED MORE: lease src/T1.ts" },
    ]);
    const t2 = h.task("T2");
    expect(t2.footprint.writes).toEqual(["src/T2.ts", "src/T1.ts"]);
    expect(t2.footprint.sources).toContain("learned");
    expect(t2.slot).toBeNull();
    expect(t2.attempts[0]).toMatchObject({ outcome: "interrupted", context: "NEED MORE: lease src/T1.ts" });
    await until(() => h.slots.released.includes(slot2), "T2 slot released");
    expect(h.registry.heldBy("plan-one:T2")).toEqual([]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual(["src/T1.ts"]);
    expect(h.state("T1")).toBe("running");
    await until(async () => (await h.counters()).some((c) => c.key === "learned-edge" && c.labels.result === "added"), "learned-edge added");
  });

  it("18b': the path is free -> the footprint grows and the task is relaunched with the new lease", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete(needMore("src/extra.ts"));
    const second = await h.runOf("T1", 2);

    expect(h.ledger().edges).toEqual([]);
    expect(h.task("T1").footprint.writes).toEqual(["src/T1.ts", "src/extra.ts"]);
    expect(h.task("T1").footprint.sources).toContain("learned");
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "interrupted" });
    expect(second.req.attempt).toBe(2);
    const last = need(h.registry.acquires.at(-1), "last acquire");
    expect(last).toMatchObject({ taskRef: "plan-one:T1", writes: ["src/T1.ts", "src/extra.ts"] });
    expect(h.slots.released).toEqual(["slot-1"]);
    await until(async () => (await h.counters()).some((c) => c.key === "learned-edge" && c.labels.result === "free"), "learned-edge free");
  });

  it("R6: a holder outside the plan makes the request unresolvable; the attempt fails (counted) and retries", async () => {
    const h = await mk(planOf([task("T1")]));
    h.registry.plant("src/other.ts", "ses-foreign-child", null);
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete(needMore("src/other.ts"));
    await h.runOf("T1", 2);

    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(a1.outcome).toBe("failed");
    expect(a1.context).toBe("lease-unresolvable: NEED MORE: lease src/other.ts");
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
    expect(h.ledger().edges).toEqual([]);
    expect((await h.events()).some((e) => e.type === "task-transition" && e.trigger === "lease-unresolvable")).toBe(true);
    await until(async () => (await h.counters()).some((c) => c.key === "learned-edge" && c.labels.result === "foreign"), "learned-edge foreign");
  });

  it("R6: an illegal path (absolute) is unresolvable too", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete(needMore("C:/elsewhere/file.ts"));
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]?.outcome).toBe("failed");
    expect(h.task("T1").footprint.writes).toEqual(["src/T1.ts"]);
  });

  it("R6: an edge that already exists is not added again (exists), the attempt fails", async () => {
    const h = await mk(planOf([task("T1", { state: "done" }), task("T2")], { edges: [edge("T1", "T2")] }));
    await h.begin();
    h.registry.plant("src/stale.ts", "plan:plan-one:T1", "plan-one:T1"); // after attach: rebuild releases the plan's refs
    const run = await h.running("T2", 1, "ses-c2");
    run.complete(needMore("src/stale.ts"));
    await h.runOf("T2", 2);

    expect(h.task("T2").attempts[0]?.outcome).toBe("failed");
    expect(h.ledger().edges).toHaveLength(1);
    await until(async () => (await h.counters()).some((c) => c.key === "learned-edge" && c.labels.result === "exists"), "learned-edge exists");
  });

  it("R6: an edge that would close a cycle is refused (cycle), the attempt fails", async () => {
    const h = await mk(planOf([task("T1"), task("T2")], { edges: [edge("T2", "T1")] }));
    await h.begin();
    h.registry.plant("src/stale.ts", "plan:plan-one:T1", "plan-one:T1");
    const run = await h.running("T2", 1, "ses-c2");
    run.complete(needMore("src/stale.ts"));
    await h.runOf("T2", 2);

    expect(h.task("T2").attempts[0]?.outcome).toBe("failed");
    expect(h.ledger().edges).toEqual([edge("T2", "T1")]);
    await until(async () => (await h.counters()).some((c) => c.key === "learned-edge" && c.labels.result === "cycle"), "learned-edge cycle");
  });
});

describe("dispose with a live child (3.1.8 regression)", () => {
  it("dispose returns while a confirmed child still runs: the launcher is disposed first and the child's end is never awaited", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-live");
    // `settled()` is not awaited here: it includes the wait for this live child, which ends only with the child
    await until(() => h.state("T1") === "running", "T1 running");
    expect(run.settled).toBe(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hung = new Promise<"hung">((resolve) => {
      timer = setTimeout(() => resolve("hung"), 5_000);
    });
    try {
      const outcome = await Promise.race([h.runtime.dispose().then(() => "disposed" as const), hung]);
      expect(outcome).toBe("disposed");
    } finally {
      clearTimeout(timer);
    }
    expect(h.launcher.disposed).toBe(1);
    expect(run.settled).toBe(false); // the runtime ended nothing itself: the launcher's dispose aborts the child
  });
});

describe("capacity, lost streak and abort", () => {
  it("a capacity stop is uncounted (outcome capacity, no recordAttempt); a non-plan session's retry is untouched", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const step = (sessionID: string): void =>
      h.runtime.onHostEvent({ type: "step.started", sessionID, providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    step("ses-c1");
    step("ses-other");

    // First signal of the step: it only registers; nothing is stopped yet.
    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "s1", error: ERR_RATE_LIMIT })).toEqual({ stop: false });
    h.clock.advance(11_000);
    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "s1", error: ERR_RATE_LIMIT })).toEqual({ stop: true });

    // A session that is not a plan child keeps its own retry, even past the cooldown.
    expect(h.runtime.isPlanChild("ses-c1")).toBe(true);
    expect(h.runtime.isPlanChild("ses-other")).toBe(false);
    expect(h.runtime.onRetryHook({ sessionID: "ses-other", stepKey: "o1", error: ERR_RATE_LIMIT })).toEqual({ stop: false });
    h.clock.advance(11_000);
    expect(h.runtime.onRetryHook({ sessionID: "ses-other", stepKey: "o1", error: ERR_RATE_LIMIT })).toEqual({ stop: false });

    run.end({ kind: "failed", childSessionID: "ses-c1", error: ERR_RATE_LIMIT, endedAt: h.clock.iso() });
    await h.runOf("T1", 2);

    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(a1.outcome).toBe("capacity");
    expect(countsTowardMaxAttempts(a1)).toBe(false);
    expect(h.parts().policy.counted).toEqual([]);
    expect(h.slots.released).toEqual([]);
    const ev = await h.events();
    expect(ev.some((e) => e.type === "task-transition" && e.from === "running" && e.to === "ready" && e.trigger === "capacity-stop")).toBe(true);
    expect((await h.metrics()).some((m) => m.name === "capacity" && m.provider === PROVIDER && m.change === "decrease")).toBe(true);
  });

  it("a non-capacity failure of a plan child fails the attempt (counted) and a plain retry follows", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.end({ kind: "failed", childSessionID: "ses-c1", error: { type: "provider.internal", status: 500, message: "boom" }, endedAt: h.clock.iso() });
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "failed", context: "provider.internal: boom" });
    expect(h.parts().policy.counted.map((c) => c.n)).toEqual([1]);
  });

  it("three consecutive lost children pause the plan, raise one blocking item and count nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    for (let n = 1; n <= 3; n++) {
      const run = await h.running("T1", n, `ses-c${n}`);
      run.end({ kind: "lost", childSessionID: `ses-c${n}`, reason: "unrequested-interrupt", endedAt: h.clock.iso() });
      if (n < 3) await h.runOf("T1", n + 1);
    }
    await until(() => h.ledger().status === "paused" && h.parts().policy.raised.length === 1, "plan paused with an inbox item");

    const raised = need(h.parts().policy.raised[0], "raised item");
    expect(raised).toMatchObject({ kind: "failure", severity: "blocking", taskId: "T1" });
    expect(raised.text).toContain("lost 3 consecutive attempts");
    expect(h.task("T1").attempts.map((a) => a.outcome)).toEqual(["lost", "lost", "lost"]);
    expect(h.task("T1").attempts.some(countsTowardMaxAttempts)).toBe(false);
    expect(h.launcher.runs).toHaveLength(3);
    expect(h.state("T1")).toBe("ready");
    await until(async () => (await h.counters()).some((c) => c.key === "lost-streak-pause" && c.labels.taskId === "T1"), "lost-streak-pause counter");
  });

  it("a different loss reason resets the streak", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const reasons = ["unrequested-interrupt", "unrequested-interrupt", "restart", "unrequested-interrupt", "unrequested-interrupt"] as const;
    for (let i = 0; i < reasons.length; i++) {
      const run = await h.running("T1", i + 1, `ses-c${i + 1}`);
      run.end({ kind: "lost", childSessionID: `ses-c${i + 1}`, reason: reasons[i] ?? "restart", endedAt: h.clock.iso() });
      await h.runOf("T1", i + 2);
    }
    expect(h.ledger().status).toBe("running");
    expect(h.parts().policy.raised).toEqual([]);
  });

  it("abort follows A1-8: latch, queue.abort first, one batch ending in aborted, then cancel of live children", async () => {
    const h = await mk(planOf([task("T1"), task("T2")], { edges: [edge("T1", "T2")] }));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const slot1 = need(h.task("T1").slot, "T1 slot");

    await h.runtime.abort(PLAN_ID, ORCH);
    await until(() => h.slots.released.includes(slot1), "T1 slot released after the cancel settled");

    expect(h.log.find((l) => l.startsWith("queue.abort"))).toBe("queue.abort running:T1=running,T2=pending");
    expect(h.log.find((l) => l.startsWith("launcher.cancel"))).toBe("launcher.cancel:T1#1:abort aborted:T1=cancelled,T2=cancelled");
    expectOrdered(h.log, ["queue.abort", "launcher.cancel:T1#1:abort", `slots.release:${slot1}`]);
    expect(run.cancelReasons).toEqual(["abort"]);
    expect(h.ledger().status).toBe("aborted");
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "interrupted" });
    expect(h.task("T1").slot).toBeNull();
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
    expect(h.registry.releases).toContain("plan-one:T2");

    const ev = await h.events();
    const abortedSeq = need(ev.find((e) => e.type === "status-changed" && e.to === "aborted"), "aborted event").seq;
    const cancels = ev.filter((e) => e.type === "task-transition" && e.trigger === "abort");
    expect(cancels).toHaveLength(2);
    expect(cancels.every((e) => e.seq < abortedSeq)).toBe(true);

    // The latch holds: nothing is launched or enqueued afterwards.
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.launcher.runs).toHaveLength(1);
  });
});

describe("late child adoption and the launch race (M27)", () => {
  const unconfirmed = (run: RunDouble): void => run.confirm({ kind: "unconfirmed", reason: "timeout", error: null });

  it("QA-3.1-1 (L12): a lost launch whose child shows up late is adopted and finishes through host events delivered by hosts.onEvent", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.runtime.start();
    await h.begin();
    const run = await h.runOf("T1", 1);
    h.launcher.gateValue = staleGate("stale-context:boot:1"); // the timeout marked the context stale: no relaunch
    unconfirmed(run);
    await until(() => h.state("T1") === "ready", "T1 back to ready (row 11)");
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost", endedAt: expect.any(String) as unknown as string });
    expect(h.task("T1").slot).toBe("slot-1");

    expect(await run.hooks.onLateChild("ses-late")).toBe("adopt");
    await run.hooks.onChildCreated("ses-late");
    expect(h.state("T1")).toBe("running");
    expect(h.task("T1").attempts[0]).toMatchObject({ n: 1, childSessionID: "ses-late", outcome: null, endedAt: null });
    expect((await h.events()).some((e) => e.type === "attempt-adopted" && e.taskId === "T1")).toBe(true);
    expect(h.launcher.runs).toHaveLength(1);
    // The timeout already settled the launch completion (lost/unconfirmed): only host events can end this child.
    expect(run.settled).toBe(true);
    await until(async () => (await h.counters()).some((c) => c.key === "launch-failed" && c.labels.row === "L12"), "launch-failed L12");

    h.hosts.contexts.set("ses-late", { messages: [{ role: "assistant", text: "Done after all.", outcome: null }] });
    h.hosts.emit({ type: "execution.completed", sessionID: "ses-late", at: h.clock.iso() });
    await untilEnqueued(h, "T1");
    expect(h.parts().queue.enqueued).toEqual([["T1"]]);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "pass" });
  });

  it("after a relaunch the late child of the old attempt is refused; a timed-out launch is settled, so not cancelled", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const old = await h.runOf("T1", 1);
    unconfirmed(old);
    const fresh = await h.runOf("T1", 2);

    expectOrdered(h.log, ["launcher.launch:T1#1", "launcher.launch:T1#2"]);
    expect(old.settled).toBe(true);
    expect(await old.hooks.onLateChild("ses-late")).toBe("refuse");
    await until(async () => (await h.counters()).some((c) => c.key === "launch-failed" && c.labels.row === "L11"), "launch-failed L11");
    await expect(old.hooks.onChildCreated("ses-late")).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    expect(h.state("T1")).toBe("dispatched");
    expect(h.task("T1").attempts.map((a) => a.outcome)).toEqual(["lost", null]);
    expect(h.task("T1").attempts[1]?.nonce).toBe(fresh.req.nonce);
    expect(h.task("T1").attempts[1]?.childSessionID).toBeNull();
  });
});

/** Real pool/marker transitions; only git and provisioning are doubles. No diagnostic pool queries in the runtime. */
/** `open`: false leaves the pool unopened and `h.deps.slots` as it is (the caller opens it lazily). */
async function physicalPool(h: Harness, maxParallel: number, open = true) {
  const fs = createNodeFileSystem(), heads = new Map<string, string>();
  // Windows temp roots can contain an 8.3 alias; the real pool deliberately rejects non-canonical roots.
  const root = await fs.realpath(h.root);
  const unused = async (): Promise<never> => { throw new Error("unexpected pool git operation"); };
  const git: GitOps = {
    planId: PLAN_ID, version: unused, checkRefFormat: unused, worktreeList: unused, worktreeRemove: unused,
    addAll: unused, commit: unused, rebaseOnto: unused, rebaseAbort: unused, cherryPick: unused, revert: unused,
    mergeFfOnly: unused, isAncestor: unused, tag: unused, deleteRefs: unused, branchForce: unused,
    async worktreeAdd(path, commit) { await fs.mkdir(path); heads.set(path, commit); },
    async verifySlotPointers() { return { gitdir: "unused", common: "unused" }; },
    async checkoutDetach(path, commit) { heads.set(path, commit); },
    async revParse(path, rev) { return rev === "HEAD" ? heads.get(path) ?? SHA : rev; },
    async cleanTracked() {}, async cleanForChecks() {}, async cleanPreview() { return []; },
    async trackedLinks() { return []; }, async lsFiles() { return []; }, async statusPorcelain() { return []; },
    async diffNames() { return []; },
  };
  const provisioner: Provisioner = {
    detect: async () => ({ managers: [], manifests: {}, yarnBerry: false, editable: false, python: null }),
    provision: async () => {},
  };
  const pool = createSlotPool({ planId: PLAN_ID, repoKey: "repo-key", toplevel: REPO,
    slotsDir: join(root, "physical-slots"), markersDir: join(root, "markers"), executorHome: root,
    maxParallel, fs, git, clock: h.clock, provisioner });
  if (open) {
    await pool.open();
    h.deps.slots = pool;
  }
  return { pool, fs, git, heads, provisioner };
}

describe("launch slot preparation", () => {
  it.each([false, true])("resets a reused ready slot exactly once before launch (observations=%s)", async (observed) => {
    const rows: ObservationRecord[] = [];
    const sink = observed ? createV2Observations({ write: line => { rows.push(JSON.parse(line)); } }) : undefined;
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }), sink);
    const { pool, git } = await physicalPool(h, 1);
    try {
      const ready = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:previous`, SHA2);
      await pool.release(ready.slot);
      expect(await pool.get(ready.slot)).toMatchObject({ state: "ready", commit: SHA2 });
      const checkout = vi.spyOn(git, "checkoutDetach"), clean = vi.spyOn(git, "cleanTracked");
      const pointers = vi.spyOn(git, "verifySlotPointers"), status = vi.spyOn(git, "statusPorcelain");
      await h.begin();
      const run = await h.runOf("T1", 1);

      expect(run.req.workRoot).toBe(ready.path);
      expect(checkout).toHaveBeenCalledTimes(1);
      expect(checkout).toHaveBeenCalledWith(ready.path, SHA);
      expect(clean).toHaveBeenCalledTimes(1);
      expect(pointers).toHaveBeenCalledTimes(1);
      expect(status).toHaveBeenCalledTimes(1);
      expect(await pool.get(ready.slot)).toMatchObject({ state: "leased", owner: `plan:${PLAN_ID}:T1`, commit: SHA });
      sink?.flush();
      if (observed) {
        expect(rows.filter(r => r.family === "scheduler" && r.action === "slot-reset-start")).toHaveLength(1);
        expect(rows.filter(r => r.family === "scheduler" && r.action === "slot-reset-end")).toHaveLength(1);
        expect(rows.filter(r => r.family === "scheduler" && r.action === "slot-acquire-result")).toContainEqual(expect.objectContaining({
          state: expect.objectContaining({ detail: expect.objectContaining({ taskId: "T1", mode: "reset", result: "reused" }) }),
        }));
      } else expect(rows).toEqual([]);
    } finally {
      await h.close(); sink?.close(); pool.close();
    }
  });

  it("launches a slot it just created clean at the launch base without saving or resetting it again", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }));
    const { pool, git, provisioner } = await physicalPool(h, 1);
    provisioner.detect = async () => ({ managers: ["npm"], manifests: {}, yarnBerry: false, editable: false, python: null });
    try {
      const add = vi.spyOn(git, "worktreeAdd"), checkout = vi.spyOn(git, "checkoutDetach"), clean = vi.spyOn(git, "cleanTracked");
      const provision = vi.spyOn(provisioner, "provision");
      await h.begin();
      const run = await h.runOf("T1", 1);

      expect(add).toHaveBeenCalledTimes(1);
      expect(add.mock.calls[0]?.[1]).toBe(SHA);
      expect(provision).toHaveBeenCalledTimes(1);
      expect(checkout, "the add checked out the launch base: no forced reset").not.toHaveBeenCalled();
      expect(clean).not.toHaveBeenCalled();
      expect(run.req.workRoot).toBe(add.mock.calls[0]?.[0]);
      expect(run.req.prompt).toContain(`Base commit: ${SHA}`);
      expect(await pool.get("slot-1")).toMatchObject({ state: "leased", owner: `plan:${PLAN_ID}:T1`, commit: SHA });
    } finally {
      await h.close(); pool.close();
    }
  });

  it.each(["untracked file", "moved HEAD"] as const)("still resets a slot it just created when provisioning left a %s", async (mutation) => {
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }));
    const { pool, git, heads, provisioner } = await physicalPool(h, 1);
    const dirty = new Set<string>();
    provisioner.detect = async () => ({ managers: ["npm"], manifests: {}, yarnBerry: false, editable: false, python: null });
    provisioner.provision = async (path) => {
      if (mutation === "moved HEAD") heads.set(path, "e".repeat(40));
      else dirty.add(path);
    };
    git.statusPorcelain = async (path) => dirty.has(path) ? [{ xy: "??", path: "postinstall.log", orig: null }] : [];
    git.cleanTracked = async (path) => { dirty.delete(path); };
    try {
      const add = vi.spyOn(git, "worktreeAdd"), checkout = vi.spyOn(git, "checkoutDetach"), clean = vi.spyOn(git, "cleanTracked");
      await h.begin();
      const run = await h.runOf("T1", 1);

      const path = add.mock.calls[0]?.[0];
      expect(checkout.mock.calls, "launch's forced reset restores the base").toEqual([[path, SHA]]);
      expect(clean).toHaveBeenCalledTimes(1);
      expect(heads.get(path!)).toBe(SHA);
      expect(dirty.size).toBe(0);
      expect(run.req.workRoot).toBe(path);
    } finally {
      await h.close(); pool.close();
    }
  });

  it.each([
    ["tracked file", false], ["HEAD", false], ["tracked file", true], ["HEAD", true],
  ] as const)("launches a clean requested base when drift provisioning changes %s after reset (integration advanced=%s)", async (mutation, advanceHead) => {
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }));
    const { pool, fs, git, heads, provisioner } = await physicalPool(h, 1);
    const movedHead = "e".repeat(40);
    const initialBase = advanceHead ? SHA : SHA2;
    const launchBase = advanceHead ? SHA2 : SHA;
    const filesAt = (commit: string): Record<string, string> => ({
      "requirements.txt": `example==${commit === SHA2 ? "1" : "2"}.0.0\n`,
      "tracked.txt": `checked in at ${commit}\n`,
    });
    // Model forced checkout and status from the actual on-disk tracked files, not an always-clean stub.
    const checkoutTree = async (path: string, commit: string): Promise<void> => {
      heads.set(path, commit);
      for (const [name, text] of Object.entries(filesAt(commit))) await fs.writeText(join(path, name), text);
    };
    const add = git.worktreeAdd.bind(git);
    git.worktreeAdd = async (path, commit, reason) => { await add(path, commit, reason); await checkoutTree(path, commit); };
    git.checkoutDetach = checkoutTree;
    git.lsFiles = async () => Object.keys(filesAt(SHA));
    git.statusPorcelain = async (path) => {
      const status: StatusEntry[] = [];
      for (const [name, text] of Object.entries(filesAt(await git.revParse(path, "HEAD")))) {
        if (await fs.readText(join(path, name)) !== text) status.push({ xy: " M", path: name, orig: null });
      }
      return status;
    };
    provisioner.detect = (path, tracked) => detectManagers(path, tracked, fs, { provision: "auto", python: "auto" });
    const afterProvision: Array<{ head: string; status: StatusEntry[] }> = [];
    const provision = vi.fn(async (path: string) => {
      if (await git.revParse(path, "HEAD") !== launchBase) return; // The old manifest's initial install is clean.
      if (mutation === "tracked file") await fs.writeText(join(path, "tracked.txt"), "rewritten by postinstall\n");
      else await checkoutTree(path, movedHead); // A provisioning override can itself run git.
      afterProvision.push({ head: await git.revParse(path, "HEAD"), status: await git.statusPorcelain(path) });
    });
    provisioner.provision = provision;
    const verifierBases: Array<{ commit: string; head: string; status: StatusEntry[] }> = [];
    h.deps.verifier = {
      verify: h.verifier.verify.bind(h.verifier),
      async begin(_task, slot) {
        verifierBases.push({ commit: slot.commit, head: await git.revParse(slot.path, "HEAD"), status: await git.statusPorcelain(slot.path) });
      },
    };
    try {
      const ready = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:previous`, initialBase);
      await pool.release(ready.slot);
      const checkout = vi.spyOn(git, "checkoutDetach");
      const proofs: Array<string | undefined> = [];
      if (advanceHead) {
        const acquire = pool.acquire.bind(pool);
        vi.spyOn(pool, "acquire").mockImplementation(async (...args) => {
          const lease = await acquire(...args);
          proofs.push(lease.verifiedResetBase);
          // A was fully reset with proof; B's changed manifest is first installed by launch's fallback reset.
          await h.parts().writer.append([{ type: "integration-head", head: SHA2 }]);
          return lease;
        });
      }
      await h.begin();
      const run = await h.runOf("T1", 1);

      if (advanceHead) expect(proofs).toEqual([SHA]);
      expect(provision).toHaveBeenCalledTimes(2); // The new base's real manifest digest must trigger drift provisioning.
      expect(afterProvision).toEqual([{
        head: mutation === "HEAD" ? movedHead : launchBase,
        status: mutation === "tracked file" ? [{ xy: " M", path: "tracked.txt", orig: null }] : [],
      }]);
      expect(run.req.workRoot).toBe(ready.path);
      expect(verifierBases).toEqual([{ commit: launchBase, head: launchBase, status: [] }]);
      expect(await git.statusPorcelain(run.req.workRoot)).toEqual([]);
      expect(await git.revParse(run.req.workRoot, "HEAD")).toBe(launchBase);
      expect(await fs.readText(join(run.req.workRoot, "tracked.txt"))).toBe(filesAt(launchBase)["tracked.txt"]);
      expect(run.req.prompt).toContain(`Base commit: ${launchBase}`);
      expect(checkout.mock.calls).toEqual(advanceHead
        ? [[ready.path, SHA], [ready.path, SHA2], [ready.path, SHA2]]
        : [[ready.path, SHA], [ready.path, SHA]]);
    } finally {
      await h.close(); pool.close();
    }
  });

  it("resets again to the current integration head when it moved during acquisition", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }));
    const { pool, git } = await physicalPool(h, 1);
    try {
      const ready = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:previous`, SHA);
      await pool.release(ready.slot);
      const checkout = vi.spyOn(git, "checkoutDetach");
      const acquire = pool.acquire.bind(pool);
      vi.spyOn(pool, "acquire").mockImplementation(async (...args) => {
        const lease = await acquire(...args);
        await h.parts().writer.append([{ type: "integration-head", head: SHA2 }]);
        return lease;
      });
      await h.begin();
      await h.runOf("T1", 1);

      expect(checkout.mock.calls).toEqual([[ready.path, SHA], [ready.path, SHA2]]);
      expect(await pool.get(ready.slot)).toMatchObject({ state: "leased", commit: SHA2 });
    } finally {
      await h.close(); pool.close();
    }
  });

  it("still resets a same-owner lease even when an earlier acquisition reset it to the same base", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }));
    const { pool, git } = await physicalPool(h, 1);
    try {
      const ready = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:previous`, SHA2);
      await pool.release(ready.slot);
      const held = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:T1`, SHA);
      const checkout = vi.spyOn(git, "checkoutDetach"), reset = vi.spyOn(pool, "reset");
      await h.begin();
      const run = await h.runOf("T1", 1);

      expect(run.req.workRoot).toBe(held.path);
      expect(reset.mock.calls).toEqual([[held.slot, SHA]]);
      expect(checkout.mock.calls).toEqual([[held.path, SHA]]);
    } finally {
      await h.close(); pool.close();
    }
  });
});

describe("physical slot admission", () => {
  it("preserves ready priority through reverse base lookups, FIFO provisioning and the first launch", async () => {
    const rows: ObservationRecord[] = [];
    const sink = createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
    // Distinct estimates, with the highest-priority task last in plan order.
    const h = await mk(planOf([1, 2, 3, 4].map(n => task(`T${n}`, {
      estimate: { p50: n * 100, p90: n * 200, source: "default" },
    })), { config: { maxParallel: 4 } }), sink);
    const { pool, git, provisioner } = await physicalPool(h, 4);
    const readyOrder = ["T4", "T3", "T2", "T1"];
    const lookups = readyOrder.map(() => deferred<void>());
    const releases = readyOrder.map(() => deferred<void>());
    const handoffs = readyOrder.map(() => deferred<void>());
    const resolvedLookups: string[] = [], queued: string[] = [], provisioning: string[] = [];
    const revParse = git.revParse.bind(git);
    let lookupCalls = 0;
    git.revParse = async (path, rev) => {
      if (path === REPO && rev === SHA && lookupCalls < lookups.length) {
        const n = lookupCalls++;
        await lookups[n]!.promise;
        resolvedLookups.push(readyOrder[n]!);
      }
      return revParse(path, rev);
    };
    // Hand fake git work to provisioning in worktreeAdd call order; unrelated marker fsync timing is not this race.
    const worktreeAdd = git.worktreeAdd.bind(git);
    let creationTail = Promise.resolve(), creationCalls = 0;
    git.worktreeAdd = (...args) => {
      const n = creationCalls++;
      const run = creationTail.then(() => worktreeAdd(...args));
      creationTail = run.then(() => handoffs[n]!.promise);
      return run;
    };
    // Model the machine-wide installer mutex: FIFO entry, one explicitly released install at a time.
    let provisionTail = Promise.resolve();
    provisioner.detect = async () => ({ managers: ["pip"], manifests: {}, yarnBerry: false, editable: false, python: null });
    provisioner.provision = path => {
      handoffs[queued.length]!.resolve();
      queued.push(path);
      const run = provisionTail.then(async () => {
        const n = provisioning.length;
        provisioning.push(path);
        await releases[n]!.promise;
      });
      provisionTail = run;
      return run;
    };
    try {
      const acquire = vi.spyOn(pool, "acquire");
      await h.begin();
      await until(() => lookupCalls === 4, "all priority-ordered acquisitions started their base lookups");
      sink.flush();
      expect(rows.filter(r => r.family === "scheduler" && r.action === "launch-gate")).toContainEqual(expect.objectContaining({
        state: expect.objectContaining({ detail: { ok: true, ready: readyOrder } }),
      }));
      expect(acquire.mock.calls.map(([, owner]) => owner)).toEqual(readyOrder.map(id => `plan:${PLAN_ID}:${id}`));
      // On the old code these completions queue T1's claim first: T4 gets slot-4 and the last installer turn.
      for (const lookup of [...lookups].reverse()) {
        lookup.resolve();
        await new Promise<void>(resolve => { setImmediate(resolve); });
      }
      expect(resolvedLookups).toEqual([...readyOrder].reverse()); // The top task's lookup really finished last.
      await until(() => queued.length === 4 && provisioning.length === 1, "four claims queued behind the FIFO installer");
      const topSlot = need(await pool.get("slot-1"), "highest-priority slot");
      expect(topSlot).toMatchObject({ owner: `plan:${PLAN_ID}:T4`, state: "provisioning" });
      expect((await pool.list()).map(r => r.owner)).toEqual(readyOrder.map(id => `plan:${PLAN_ID}:${id}`));
      expect(queued[0]).toBe(topSlot.path);
      expect(provisioning).toEqual([topSlot.path]);
      expect(h.launcher.runs).toEqual([]);
      releases[0]!.resolve();
      await until(() => h.launcher.runs.length === 1, "first launch after releasing only one provision");
      expect(h.launcher.runs.map(run => run.req.taskId)).toEqual(["T4"]);
      expect(h.launcher.runs[0]!.req.workRoot).toBe(topSlot.path);
    } finally {
      lookups.forEach(lookup => { lookup.resolve(); });
      releases.forEach(release => { release.resolve(); });
      handoffs.forEach(handoff => { handoff.resolve(); });
      await h.close(); sink.close(); pool.close();
    }
  });

  it("does not consume a release wake while the abandoning launch step is still in flight", async () => {
    const rows: ObservationRecord[] = [];
    const sink = createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([
      task("T1", { estimate: { p50: 100, p90: 200, source: "default" } }),
      task("T2", { estimate: { p50: 1, p90: 2, source: "default" } }),
    ], { config: { maxParallel: 2 } }), sink);
    const { pool } = await physicalPool(h, 2);
    const finishRelease = deferred<void>();
    const events = (action: string) => {
      sink.flush();
      return rows.filter(r => r.family === "scheduler" && r.action === action);
    };
    try {
      await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:integrating`, SHA);
      const free = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:previous`, SHA);
      await pool.release(free.slot);
      const acquire = vi.spyOn(pool, "acquire");
      const acquireWrite = h.registry.acquireWrite.bind(h.registry);
      vi.spyOn(h.registry, "acquireWrite").mockImplementation((holder, writes) => {
        if (holder.taskRef === `${PLAN_ID}:T1`) throw new Error("lease acquisition failed");
        return acquireWrite(holder, writes);
      });
      const release = pool.release.bind(pool);
      let notified = false;
      vi.spyOn(pool, "release").mockImplementationOnce(async slot => {
        await release(slot); // The ready marker is durable and the runtime's release listener already ran.
        notified = true;
        await finishRelease.promise; // Keep abandon()/startStep's inFlight guard alive after notification.
      });
      const before = h.clock.now();
      await h.begin();
      await until(() => notified, "abandoned slot durably released");
      const released = need(events("slot-release-complete")[0], "durable release observation");
      expect(released).toMatchObject({ state: { detail: { slot: free.slot, result: "released" } } });
      // Drain the release-driven tick while T1 still holds its step guard. It must see T2 as ready.
      await expect.poll(() => events("launch-gate").filter(r => r.seq > released.seq), { timeout: 750, interval: 10 })
        .toContainEqual(expect.objectContaining({ state: expect.objectContaining({
          inFlight: expect.arrayContaining(["T1"]), detail: { ok: true, ready: ["T2"] },
        }) }));
      await new Promise<void>(resolve => { setImmediate(resolve); });
      finishRelease.resolve();
      await until(() => events("launch-step-end").some(r => JSON.stringify(r).includes('"taskId":"T1"')), "abandoning step finished");
      // No router turn, lease callback or fake timer tick after the release-driven pass.
      await expect.poll(() => h.launcher.runOf("T2", 1), { timeout: 750, interval: 10 }).toBeDefined();
      expect(h.clock.now()).toBe(before);
      expect(h.task("T1")).toMatchObject({ state: "ready", attempts: [] });
      expect(acquire.mock.calls.map(([, owner]) => owner)).toEqual([`plan:${PLAN_ID}:T1`, `plan:${PLAN_ID}:T2`]);
    } finally {
      finishRelease.resolve();
      await h.close(); sink.close(); pool.close();
    }
  });

  it("does not let a failed launch wake itself continuously by returning its fresh slot", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }));
    const { pool } = await physicalPool(h, 1);
    try {
      const acquire = vi.spyOn(pool, "acquire");
      vi.spyOn(h.registry, "acquireWrite").mockImplementation(() => { throw new Error("lease acquisition failed"); });
      const before = h.clock.now();
      await h.begin();
      await h.settled();
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(h.launcher.runs).toEqual([]);
      expect(h.task("T1")).toMatchObject({ state: "ready", attempts: [] });
      expect(h.clock.now()).toBe(before);
      expect(await pool.get("slot-1")).toMatchObject({ state: "ready", owner: null });
    } finally {
      await h.close(); pool.close();
    }
  });

  it("admits only the highest-priority ready task when one physical slot is free, even across ticks", async () => {
    // Put the lower priority first in plan order; the real scheduler must still prefer T2.
    const h = await mk(planOf([task("T1"), task("T2", { estimate: { p50: 100, p90: 200, source: "default" } })],
      { config: { maxParallel: 2 } }));
    const { pool, git } = await physicalPool(h, 2);
    const lookup = deferred<void>();
    try {
      await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:integrating`, SHA);
      const free = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:previous`, SHA);
      await pool.release(free.slot);
      const acquire = vi.spyOn(pool, "acquire");
      const revParse = git.revParse.bind(git);
      let entered = false;
      git.revParse = async (path, rev) => {
        if (!entered && path === REPO && rev === SHA) {
          entered = true;
          await lookup.promise; // Hold the highest-priority acquisition in its base lookup.
        }
        return revParse(path, rev);
      };
      await h.begin();
      await until(() => entered, "highest-priority acquisition waiting on git");
      // QA-4.2-41: the tick the tool call schedules decides on T1 before the check: it skips it for want of a slot.
      const slotSkips = async (): Promise<number> => (await h.events()).filter((e) => e.type === "metric" && e.metric.name === "counter"
        && e.metric.key === "launch-skipped" && e.metric.labels.reason === "slot-unavailable").length;
      const skipsBefore = await slotSkips();
      h.runtime.onRouterToolCall(ORCH);
      await until(async () => (await slotSkips()) > skipsBefore, "the next tick skipping T1 for want of a slot");
      expect(acquire.mock.calls.map(([, owner]) => owner)).toEqual([`plan:${PLAN_ID}:T2`]);
      lookup.resolve();
      const run = await h.runOf("T2", 1);
      expect(run.req.workRoot).toBe(free.path);
      expect(h.launcher.runs.map(r => r.req.taskId)).toEqual(["T2"]);
      expect(h.task("T1")).toMatchObject({ state: "ready", attempts: [] });
    } finally {
      lookup.resolve();
      await h.close(); pool.close();
    }
  });

  it("does not lose a release that races the physical-slot snapshot before a waiter is recorded", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }));
    const { pool } = await physicalPool(h, 1);
    try {
      const held = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:integrating`, SHA);
      const list = pool.list.bind(pool);
      vi.spyOn(pool, "list").mockImplementationOnce(async (...args) => {
        const snapshot = await list(...args);
        await pool.release(held.slot);
        return snapshot; // The snapshot still says every slot is busy, but the release has already happened.
      });
      const before = h.clock.now();
      await h.begin();
      await expect.poll(() => h.launcher.runOf("T1", 1), { timeout: 750, interval: 10 }).toBeDefined();
      expect(h.clock.now() - before).toBe(0);
    } finally {
      await h.close(); pool.close();
    }
  });

  it("launches a slot-blocked ready task on physical release without advancing the backoff clock", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }));
    const { pool } = await physicalPool(h, 1);
    try {
      const held = await pool.acquire(PLAN_ID, `plan:${PLAN_ID}:integrating`, SHA);
      const timers = vi.spyOn(h.clock, "setTimer");
      const clearTimer = vi.spyOn(h.clock, "clearTimer");
      await h.begin();
      await h.settled();
      expect(h.launcher.runs).toEqual([]);
      expect(h.task("T1")).toMatchObject({ state: "ready", attempts: [] });
      const backoff = timers.mock.results[timers.mock.calls.findIndex(([ms]) => ms === 1000)];
      expect(backoff?.type).toBe("return");
      const before = h.clock.now();
      // No integration callback, lease notification, router turn or timer tick: only the successful physical release.
      await pool.release(held.slot);
      await expect.poll(() => h.launcher.runOf("T1", 1), { timeout: 750, interval: 10 }).toBeDefined();
      expect(h.clock.now() - before).toBe(0);
      expect(clearTimer).toHaveBeenCalledWith(backoff?.value);
      expect(h.launcher.runs).toHaveLength(1);
    } finally {
      await h.close(); pool.close();
    }
  });
});

describe("physical slot observations", () => {
  it("G8: provider-free is not slot-launchable while verifying/integrating tasks retain every slot", async () => {
    const lines: string[] = [], rows: ObservationRecord[] = [];
    const sink = createV2Observations({ write: line => { lines.push(line); rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1"), task("T2"), task("T3")], { config: { maxParallel: 2 } }), sink);
    const { pool, fs } = await physicalPool(h, 2);
    const verifying = deferred<void>(), releasing = deferred<void>();
    const verify = h.verifier.verify.bind(h.verifier);
    h.verifier.verify = async (t, slot, attempt) => {
      if (t.id === "T1") await verifying.promise;
      return verify(t, slot, attempt);
    };
    const events = (action: string) => {
      sink.flush(); // Test barrier only: production captures synchronously and drains writes later.
      return rows.filter(r => r.family === "scheduler" && r.action === action);
    };
    try {
      await h.begin();
      const first = await h.running("T1", 1, "child-1"), second = await h.running("T2", 1, "child-2");
      first.complete("Done."); second.complete("Done.");
      await until(() => h.state("T1") === "verifying", "T1 verifying with its slot retained");
      await untilEnqueued(h, "T2");
      // Q opens its history entry in the same batch as verified -> integrating (A1-3a).
      await h.parts().writer.append(l => [
        { type: "integration-step", edge: "start", step: "rebase", result: null, detail: null, failingIds: [], closes: false,
          entry: { id: `i-${l.seq + 1}`, kind: "task", phaseId: "p1", taskIds: ["T2"], slot: "slot-2",
            baseHead: l.integration.head, candidate: null } },
        tr("T2", "verified", "integrating", "dequeued"),
      ]);
      const entry = need(h.parts().writer.openIntegration().find(open => open.entry.taskIds.includes("T2")), "T2 integration entry").entry;
      h.runtime.onRouterToolCall(ORCH);
      await until(async () => (await h.counters()).some(c => c.key === "launch-skipped" && c.labels.reason === "slot-unavailable"), "slot-unavailable skip");
      expect(h.state("T3")).toBe("ready");
      expect(h.launcher.runs).toHaveLength(2);
      expect(events("capacity-release").filter(r => r.family === "scheduler" && JSON.stringify(r.state).includes('"result":"success"'))).toHaveLength(2);
      // Admission now reports the physical-slot wait without starting a doomed acquisition or reserving provider capacity.
      expect(events("slot-admission")).toContainEqual(expect.objectContaining({ state: expect.objectContaining({
        detail: { taskId: "T3", result: "unavailable", free: 0 },
      }) }));
      expect(events("slot-acquire-start").some(r => r.family === "scheduler" && JSON.stringify(r.state).includes('"taskId":"T3"'))).toBe(false);
      expect(events("capacity-reserve").some(r => r.family === "scheduler" && JSON.stringify(r.state).includes('"taskId":"T3"'))).toBe(false);
      expect(events("ledger")).toContainEqual(expect.objectContaining({ state: expect.objectContaining({ tasks: expect.arrayContaining([
        expect.objectContaining({ id: "T1", state: "verifying", slot: "slot-1" }),
        expect.objectContaining({ id: "T2", state: "integrating", slot: "slot-2" }),
        expect.objectContaining({ id: "T3", state: "ready", slot: null }),
      ]) }) }));

      // Q clears task.slot and the write lease before awaiting the actual marker release.
      await h.parts().writer.append([
        { type: "integration-step", edge: "end", entry, step: "rebase", result: "ok", detail: null, failingIds: [], closes: false },
        { type: "integration-step", edge: "start", entry: { ...entry, candidate: SHA2 }, step: "fast-forward",
          result: null, detail: null, failingIds: [], closes: false },
        { type: "integration-step", edge: "end", entry: { ...entry, candidate: SHA2 }, step: "fast-forward",
          result: "ok", detail: null, failingIds: [], closes: true },
        { type: "task-integrated", taskId: "T2", from: SHA, to: SHA2 },
        tr("T2", "integrating", "integrated", "fast-forwarded"),
        { type: "integration-head", head: SHA2 }, { type: "task-slot", taskId: "T2", slot: null, branch: h.task("T2").branch },
      ]);
      expect(h.parts().writer.openIntegration()).toEqual([]);
      h.parts().leases.releaseTask("T2");
      const fsync = fs.fsyncDir.bind(fs);
      fs.fsyncDir = async path => { await releasing.promise; await fsync(path); };
      const release = pool.release("slot-2");
      await until(() => events("slot-release-start").length === 1, "physical release started");
      expect(events("slot-release-complete")).toEqual([]);
      await expect(pool.acquire(PLAN_ID, `plan:${PLAN_ID}:T3`, SHA2)).rejects.toMatchObject({ code: "E_SLOT_UNAVAILABLE" });
      releasing.resolve(); await release;
      expect(events("slot-release-complete")).toContainEqual(expect.objectContaining({ state: expect.objectContaining({
        detail: expect.objectContaining({ slot: "slot-2", result: "released" }),
        slots: expect.arrayContaining([expect.objectContaining({ slot: "slot-2", state: "ready", taskId: null })]),
      }) }));
      await h.runOf("T3", 1);
      expect(events("slot-acquire-result")).toContainEqual(expect.objectContaining({ state: expect.objectContaining({
        detail: expect.objectContaining({ taskId: "T3", slot: "slot-2", result: "reused" }),
      }) }));
      const releaseSeq = events("slot-release-complete")[0]!.seq;
      expect(events("lease-release").some(r => r.seq < releaseSeq)).toBe(true);
      expect(events("launch").at(-1)!.seq).toBeGreaterThan(releaseSeq);
    } finally {
      verifying.resolve(); releasing.resolve();
      await h.close(); sink.close(); pool.close();
    }
    expect(checkV2ObservationStream(lines).length).toBeGreaterThan(0);
    expect(lines.join("")).not.toContain("physical-slots");
  });

  it("reports a failed physical release without announcing availability (even after the write lease is gone)", async () => {
    const rows: ObservationRecord[] = [];
    const sink = createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1", { footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } })],
      { config: { maxParallel: 1 } }), sink);
    const { pool, fs } = await physicalPool(h, 1);
    h.git.dirty = () => false;
    await h.begin();
    const run = await h.running("T1", 1, "child-1");
    fs.fsyncDir = async () => { throw new Error("private marker path: cannot flush"); };
    run.complete("Done."); await h.settled();
    sink.flush();
    expect(h.registry.releases).toContain(`${PLAN_ID}:T1`);
    expect(h.logs.some(line => line.includes("slot release failed"))).toBe(true);
    expect(rows.filter(r => r.family === "scheduler" && r.action === "slot-release-failed")).toContainEqual(expect.objectContaining({
      state: expect.objectContaining({ maxParallel: 1, detail: expect.objectContaining({ slot: "slot-1" }),
        slots: expect.arrayContaining([expect.objectContaining({ slot: "slot-1", state: "leased" })]) }),
    }));
    expect(rows.some(r => r.family === "scheduler" && r.action === "slot-release-complete")).toBe(false);
    await expect(pool.acquire(PLAN_ID, `plan:${PLAN_ID}:T2`, SHA)).rejects.toMatchObject({ code: "E_SLOT_UNAVAILABLE" });
    sink.flush();
    expect(JSON.stringify(rows)).not.toContain("private marker path");
  });

  it("keeps physical pool operations and ledger bytes identical off/on/with a throwing observer", async () => {
    const results: string[] = [];
    for (const mode of ["off", "on", "broken"] as const) {
      const rows: ObservationRecord[] = [];
      const sink = mode === "off" ? undefined : createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
      if (mode === "broken" && sink !== undefined) sink.record = () => { throw new Error("broken observer"); };
      const h = await mk(planOf([task("T1", { footprint: { writes: [], reads: [], confidence: "explicit", sources: [] } })],
        { config: { maxParallel: 1 } }), sink);
      const { pool, fs } = await physicalPool(h, 1);
      const get = vi.spyOn(pool, "get"), list = vi.spyOn(pool, "list"), writes = vi.spyOn(fs, "writeText");
      h.git.dirty = () => false;
      await h.begin();
      const run = await h.running("T1", 1, "child-1");
      run.complete("Done."); await h.settled();
      // Observation hooks must not ask the pool extra questions, perform extra I/O, consume clock randomness,
      // mutate the journal, or change the launch. Compare before the test itself asks for the final record.
      const calls = { get: [...get.mock.calls], list: [...list.mock.calls], writes: writes.mock.calls.length };
      const record = await pool.get("slot-1");
      expect(record).toMatchObject({ state: "ready", owner: null });
      const req = h.launcher.runs[0]!.req;
      results.push(JSON.stringify({ task: h.task("T1"), events: await h.events(), calls,
        record: { ...record, path: "<slot>" }, request: { ...req, workRoot: "<slot>", prompt: req.prompt.replaceAll(req.workRoot, "<slot>") } }));
      sink?.flush();
      if (mode === "on") {
        for (const action of ["slot-acquire-start", "slot-claim", "slot-acquire-result", "slot-state",
          "slot-provision-start", "slot-provision-end", "slot-release-start", "slot-release-complete"]) {
          expect(rows.some(r => r.family === "scheduler" && r.action === action), action).toBe(true);
        }
        // The slot was created clean at the launch base: launch does not reset it (reset rows: the reused-slot test).
        expect(rows.some(r => r.family === "scheduler" && r.action === "slot-reset-start"), "no reset of a proven created slot").toBe(false);
        expect(rows.filter(r => r.family === "scheduler" && r.action === "slot-acquire-result")).toContainEqual(expect.objectContaining({
          state: expect.objectContaining({ detail: { slot: "slot-1", kind: "task", taskId: "T1", mode: "create", result: "created" } }),
        }));
      } else expect(rows).toEqual([]);
      await h.close(); sink?.close(); pool.close();
    }
    expect(new Set(results).size).toBe(1);
  });
});

describe("pdf2-1 round 4 minor-3: slot observations of a restart", () => {
  it("the attach after a restart observes slot-pool-open before any other slot row", async () => {
    const rows: ObservationRecord[] = [];
    const sink = createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }), sink);
    h.launcher.gateValue = DISPOSED_GATE; // nothing launches: the restart's attach opens the pool
    await h.begin();
    await h.settled();
    expect(h.ledger().status).toBe("running");
    // As the production pools (create.ts PlanSlotPools): the plan's pool opens on its first operation.
    const { pool } = await physicalPool(h, 1, false);
    let opening: Promise<void> | null = null;
    const ready = async (): Promise<typeof pool> => {
      await (opening ??= pool.open());
      return pool;
    };
    const lazy: SlotPool = {
      acquire: async (...a) => (await ready()).acquire(...a),
      acquireSpecial: async (...a) => (await ready()).acquireSpecial(...a),
      reset: async (...a) => (await ready()).reset(...a),
      noteCommit: async (...a) => (await ready()).noteCommit(...a),
      cleanForChecks: async (...a) => (await ready()).cleanForChecks(...a),
      release: async (...a) => (await ready()).release(...a),
      get: async (...a) => (await ready()).get(...a),
      list: async (...a) => (await ready()).list(...a),
      gc: async (...a) => (await ready()).gc(...a),
    };
    h.deps.slotsFor = () => lazy;
    await h.restart();
    await h.settled();
    sink.flush();
    const slotActions = rows.flatMap(r => r.family === "scheduler" && String(r.action).startsWith("slot-") ? [String(r.action)] : []);
    // `rebuildHeldSlots` reads the markers (opening the pool) after the plan's slot observations are registered.
    expect(slotActions[0]).toBe("slot-pool-open");
    await h.close(); sink.close(); pool.close();
  });
});

describe("metrics", () => {
  it("observes a context-age commit before a closed-gate tick reports its watermark", async () => {
    const rows: ObservationRecord[] = [];
    const observations = createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1")]), observations);
    try {
      h.launcher.gateValue = DISPOSED_GATE; // Closed without a wake that could mask the metric-only commit.
      await h.begin();
      await h.settled();
      const before = h.ledger().seq;
      const metric: MetricPayload = {
        name: "context-age", taskId: "T1", attempt: 1, bootID: GATE_CONTEXT.bootID, epoch: 1,
        callID: "call-1", capturedAt: T0, ageMs: 0, result: "confirmed",
      };
      h.runtime.recordMetric(PLAN_ID, metric);
      await h.settled();
      const metricSeq = before + 1;
      expect(h.ledger().seq).toBe(metricSeq);

      h.runtime.onRouterToolCall(ORCH);
      await h.settled();
      // No non-metric batch may supply the missing graph between recordMetric and this tick.
      expect((await h.events()).filter(e => e.seq > before)).toEqual([
        expect.objectContaining({ type: "metric", seq: metricSeq, metric }),
      ]);
      expect(h.launcher.runs).toEqual([]);
      observations.flush();
      expect(rows.filter(r => r.family === "scheduler" && r.action === "ledger"
        && (r.state as Record<string, unknown>).ledgerSeq === metricSeq)).toHaveLength(1);
      expect(rows.filter(r => r.family === "scheduler" && r.action === "schedule"
        && (r.state as Record<string, unknown>).ledgerSeq === metricSeq)).toHaveLength(1);
    } finally {
      await h.close();
      observations.close();
    }

    const latestGraph = new Map<string, unknown>();
    let runtimeRows = 0;
    for (const row of rows) {
      if (row.family !== "scheduler" || row.planId !== PLAN_ID) continue;
      const state = row.state as Record<string, unknown>;
      if (row.action === "attach" || row.action === "ledger") latestGraph.set(row.stream, state.ledgerSeq);
      else if (state.ledgerSeq !== undefined) {
        expect(latestGraph.has(row.stream), `${row.action} at ${row.seq} has a preceding graph`).toBe(true);
        expect(state.ledgerSeq, `${row.action} at ${row.seq}`).toBe(latestGraph.get(row.stream));
        runtimeRows++;
      }
    }
    expect(runtimeRows).toBeGreaterThan(0);
  });

  it("observations do not change native launches or ledger bytes, including a throwing sink", async () => {
    const results: string[] = [];
    for (const mode of ["off", "on", "broken"] as const) {
      const rows: ObservationRecord[] = [];
      const observations = mode === "off" ? undefined : createV2Observations({ write: (line) => {
        if (mode === "broken") throw new Error("sink failed");
        rows.push(JSON.parse(line));
      } });
      const h = await mk(planOf([task("T1")]), observations);
      await h.begin();
      await toVerified(h, "T1");
      await h.settled();
      results.push(JSON.stringify({ requests: h.launcher.runs.map((r) => r.req), task: h.task("T1"), log: h.log }));
      observations?.flush();
      if (mode === "on") {
        const actions = rows.flatMap((r) => r.family === "scheduler" ? [r.action] : []);
        for (const action of ["attach", "ledger", "lease-eligibility", "lease-acquire", "route", "capacity-free", "capacity-reserve", "capacity-release", "launch-prepare", "launch"]) {
          expect(actions).toContain(action);
        }
        expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
        expect(JSON.stringify(rows)).not.toContain(SLOT_ROOT);
        expect(JSON.stringify(rows)).not.toContain("Done. Implemented it.");
      } else expect(rows).toEqual([]);
      await h.close();
    }
    expect(new Set(results).size).toBe(1);
  });

  it("emits every metric variant: launch, wake (sent and debounced), idle-with-ready, capacity, counter, context-age", async () => {
    const rows: ObservationRecord[] = [];
    const observations = createV2Observations({ write: (line) => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1")]), observations);
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "first wake");

    // The orchestrator goes idle while T1 is ready but the gate is closed: the idle-with-ready window opens at T0.
    h.runtime.onHostEvent({ type: "execution.completed", sessionID: ORCH, at: h.clock.iso() });
    // Synchronous raw host transition, before any tick/updateIdle can run or journal a metric.
    observations.flush();
    expect(rows.filter((r) => r.family === "scheduler" && r.action === "orchestrator").at(-1)).toMatchObject({ state: { orchIdle: true, clockMs: Date.parse(T0) } });
    await h.settled();

    // A new state key inside the debounce is not sent; the runtime re-arms a tick for the end of the window.
    h.launcher.gateValue = staleGate("stale-context:boot:2");
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    h.clock.advance(1000);
    await until(() => h.hosts.delivered.length === 2, "second wake after the debounce");
    await h.settled();

    // The context is fresh again: the launch closes the window (1000 + 4000 ms after it opened).
    h.clock.advance(4000);
    h.launcher.gateValue = OK_GATE;
    h.runtime.onRouterToolCall(ORCH);
    await h.runOf("T1", 1);

    observations.flush();
    expect(rows.find((r) => r.family === "scheduler" && r.action === "launch-gate")).toMatchObject({ state: { detail: { ok: false, ready: ["T1"] } } });
    expect(rows.find((r) => r.family === "scheduler" && r.action === "launch-prepare")).toMatchObject({ state: { clockMs: Date.parse(T0) + 5000 } });

    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "retry", sessionID: "ses-x", stepKey: "k1", source: "scheduled", error: ERR_RATE_LIMIT, at: h.clock.iso() });
    h.runtime.recordMetric(PLAN_ID, {
      name: "context-age",
      taskId: "T1",
      attempt: 1,
      bootID: GATE_CONTEXT.bootID,
      epoch: 1,
      callID: "call-1",
      capturedAt: T0,
      ageMs: 5000,
      result: "confirmed",
    });
    h.runtime.recordMetric(PLAN_ID, { name: "counter", key: "custom", value: 1, labels: { k: "v" } });

    h.launcher.gateValue = DISPOSED_GATE;
    h.launcher.releaseAll();
    await h.settled();

    const ms = await h.metrics();
    expect(new Set(ms.map((m) => m.name))).toEqual(new Set(["launch", "wake", "idle-with-ready", "capacity", "counter", "context-age"]));
    const wakes = ms.map((m) => (m.name === "wake" ? `${m.stateKey}:${m.result}` : "")).filter((s) => s !== "");
    expect(wakes[0]).toBe("stale-context:boot:1:sent");
    expect(wakes).not.toContain("stale-context:boot:2:debounced"); // QA-3.1-5: only sent/failed are journaled
    expect(wakes.at(-1)).toBe("stale-context:boot:2:sent");
    expect(wakes.filter((w) => w.endsWith(":sent"))).toHaveLength(2);
    const idle = need(ms.find((m) => m.name === "idle-with-ready"), "idle-with-ready metric");
    expect(idle).toMatchObject({ name: "idle-with-ready", fromAt: T0, ms: 5000, readyTaskIds: ["T1"] });
    expect(ms.find((m) => m.name === "launch")).toEqual({
      name: "launch",
      taskId: "T1",
      attempt: 1,
      agent: "implementer",
      model: `${PROVIDER}/model-1`,
      provider: PROVIDER,
      heavy: false,
    });
    expect(ms.find((m) => m.name === "capacity")).toMatchObject({ provider: PROVIDER, change: "decrease" });
    expect(ms.find((m) => m.name === "counter")).toMatchObject({ key: "custom", labels: { k: "v" } });
    expect(ms.find((m) => m.name === "context-age")).toMatchObject({ taskId: "T1", ageMs: 5000, result: "confirmed" });
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("Metrics: launches 1, wakes 2, idle-with-ready 5000 ms");
  });

  it.each(["off", "on", "broken"] as const)("observes idle closure at its continuation, not the host event or delayed metric append (%s)", async mode => {
    const rows: ObservationRecord[] = [];
    const sink = mode === "off" ? undefined : createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
    if (mode === "broken" && sink !== undefined) sink.record = () => { throw new Error("observer failed"); };
    const h = await mk(planOf([task("T1")], { config: { maxParallel: 1 } }), sink);
    const finishAppend = deferred<void>();
    const idleCloses = () => {
      sink?.flush();
      return rows.filter(r => r.family === "scheduler" && r.action === "idle-close");
    };
    try {
      h.launcher.gateValue = DISPOSED_GATE;
      await h.begin();
      await h.settled();
      h.runtime.onHostEvent({ type: "execution.completed", sessionID: ORCH, at: h.clock.iso() });
      await h.settled();
      const append = h.parts().writer.append.bind(h.parts().writer);
      let blocked = false, idleAppendEntered = false;
      vi.spyOn(h.parts().writer, "append").mockImplementation(async batch => {
        if (typeof batch !== "function") {
          if (batch.some(e => e.type === "metric" && e.metric.name === "idle-with-ready")) idleAppendEntered = true;
          if (batch.some(e => e.type === "metric" && e.metric.name === "counter" && e.metric.key === "idle-close-barrier")) {
            blocked = true;
            await finishAppend.promise;
          }
        }
        return append(batch);
      });
      // Hold the metric chain BEFORE closing: an observation in metric()'s append continuation would be too late.
      h.runtime.recordMetric(PLAN_ID, { name: "counter", key: "idle-close-barrier", value: 1, labels: {} });
      await until(() => blocked, "metric append barrier");
      const gate = vi.spyOn(h.launcher, "gate");
      h.clock.advance(125);
      h.runtime.onHostEvent({ type: "step.started", sessionID: ORCH, providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
      expect(idleCloses()).toEqual([]); // The host input is synchronous; the closing tick has not resumed yet.
      h.clock.advance(200);
      await until(() => gate.mock.calls.length > 0, "closing tick resumed");
      const metric = {
        name: "idle-with-ready", fromAt: T0, toAt: h.clock.iso(), ms: 325, readyTaskIds: ["T1"], free: 1,
      };
      expect(idleAppendEntered).toBe(false);
      if (mode === "on") {
        expect(idleCloses()).toHaveLength(1);
        expect(idleCloses()[0]).toMatchObject({
          family: "scheduler", action: "idle-close", planId: PLAN_ID, parentSessionID: ORCH,
          state: { clockMs: Date.parse(T0) + 325, ledgerSeq: h.ledger().seq,
            detail: { fromMs: Date.parse(T0), toMs: Date.parse(T0) + 325, ms: 325, metric } },
        });
      } else expect(idleCloses()).toEqual([]);
      h.clock.advance(400);
      finishAppend.resolve();
      await h.settled();
      expect((await h.events()).filter(e => e.type === "metric" && e.metric.name === "idle-with-ready"))
        .toEqual([expect.objectContaining({ at: h.clock.iso(), metric })]);
      expect(h.launcher.runs).toEqual([]);
      expect(idleCloses()).toHaveLength(mode === "on" ? 1 : 0);
    } finally {
      finishAppend.resolve();
      await h.close(); sink?.close();
    }
  });

  it("keeps idle-with-ready duration and its closing observation equal to the endpoints with an advancing clock", async () => {
    const rows: ObservationRecord[] = [];
    const observations = createV2Observations({ write: line => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1")]), observations);
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "first wake");

    // A millisecond can tick between two reads. Model that without moving the test timers: every now() lands one more
    // ms later, while a bare iso() keeps the timer time. Separate reads for an endpoint's ms and ISO time then
    // disagree by a different amount at each endpoint, as the run-13 smoke observed (1,060 vs 1,061 ms).
    const readNow = h.clock.now.bind(h.clock);
    let reads = 0;
    vi.spyOn(h.clock, "now").mockImplementation(() => readNow() + ++reads);
    vi.spyOn(h.clock, "iso").mockImplementation((ms) => new Date(ms ?? readNow()).toISOString());

    // Same window as the metrics test: idle orchestrator with a stale context, a debounced second wake, then a launch.
    h.runtime.onHostEvent({ type: "execution.completed", sessionID: ORCH, at: h.clock.iso() });
    await h.settled();
    h.launcher.gateValue = staleGate("stale-context:boot:2");
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    h.clock.advance(1000);
    await until(() => h.hosts.delivered.length === 2, "second wake after the debounce");
    await h.settled();
    h.clock.advance(4000);
    h.launcher.gateValue = OK_GATE;
    h.runtime.onRouterToolCall(ORCH);
    await h.runOf("T1", 1);
    h.launcher.gateValue = DISPOSED_GATE;
    h.launcher.releaseAll();
    await h.settled();

    const idle = need((await h.metrics()).find((m) => m.name === "idle-with-ready"), "idle-with-ready metric");
    expect(idle.readyTaskIds).toEqual(["T1"]);
    expect(idle.ms).toBeGreaterThan(0);
    expect(Date.parse(idle.toAt) - Date.parse(idle.fromAt)).toBe(idle.ms);
    observations.flush();
    const closes = rows.filter(r => r.family === "scheduler" && r.action === "idle-close");
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ state: { clockMs: Date.parse(idle.toAt), detail: {
      fromMs: Date.parse(idle.fromAt), toMs: Date.parse(idle.toAt), ms: idle.ms, metric: idle,
    } } });
    observations.close();
  });

  it("recordMetric for a plan that is not attached journals nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    h.runtime.recordMetric("no-such-plan", { name: "counter", key: "unknown-plan", value: 1, labels: {} });
    h.runtime.recordMetric(PLAN_ID, { name: "counter", key: "known-plan", value: 1, labels: {} });
    h.launcher.gateValue = DISPOSED_GATE;
    h.launcher.releaseAll();
    await h.settled();
    // releaseAll ends the launch as interrupted/dispose, counted as launch-failed L17 (nit 7).
    expect((await h.counters()).map((c) => c.key).filter((k) => k !== "launch-failed")).toEqual(["known-plan"]);
  });
});

describe("public surface", () => {
  it("compile attaches a running plan; another session cannot act on it (E_NOT_OWNER)", async () => {
    const h = await mk(planOf([task("M1", { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } })]));
    const r = await h.runtime.compile({ path: `${REPO}/PLAN.md`, sessionID: ORCH });
    expect(r).toMatchObject({ planId: PLAN_ID, residuePrompt: null });
    expect(r.summary.tasks).toBe(1);
    await expect(h.runtime.pause(PLAN_ID, "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    expect(h.runtime.planLine(ORCH)).toContain(`plan ${PLAN_ID}:`);
    expect(h.runtime.planLine("ses-intruder")).toBeNull();
  });

  it("resume and abort by another session are refused with E_NOT_OWNER and change nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    await expect(h.runtime.resume(PLAN_ID, "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    await expect(h.runtime.abort(PLAN_ID, "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    expect(h.ledger().status).toBe("running");
    expect(h.parts().queue.aborted).toBe(0);
  });

  it("pause stops launching; resume re-checks every phase suite (A2-1) and relaunches", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    await h.runtime.pause(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("paused");
    expect(h.runtime.planLine(ORCH)).toContain("paused");
    await expect(h.runtime.pause(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });

    await h.runtime.resume(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("running");
    expect(h.parts().queue.checked).toEqual(["p1"]);
    expect(run.req.attempt).toBe(1);
  });
});

/** LedgerWriter double for createWaker: keeps the wake keys it was given and can fail its append. */
class WakeWriter implements LedgerWriter {
  readonly planId = PLAN_ID;
  readonly ledger: Readonly<LedgerV1> = planOf([]);
  readonly keys = new Set<string>();
  failAppend = false;
  openIntegration(): never[] {
    return [];
  }
  wakeKeys(): ReadonlySet<string> {
    return this.keys;
  }
  async append(batch: Parameters<LedgerWriter["append"]>[0]): Promise<Readonly<LedgerV1>> {
    if (this.failAppend) throw new Error("disk full");
    if (typeof batch !== "function") {
      for (const e of batch) if (e.type === "wake") this.keys.add(e.stateKey);
    }
    return this.ledger;
  }
  async snapshot(): Promise<void> {}
  async close(): Promise<void> {}
}

describe("createWaker", () => {
  const mkWaker = (debounceMs: number, onMetric: (m: { result: string }) => void = () => undefined) => {
    const clock = new TestClock();
    const hosts = new HostsDouble();
    const writer = new WakeWriter();
    const waker = createWaker({
      writer,
      hosts,
      clock,
      debounceMs,
      text: (reason, key) => `wake ${reason} ${key}`,
      onMetric,
    });
    return { clock, hosts, writer, waker };
  };

  it("sends once per key, answers duplicate for a journaled key, and debounces a different key inside the window", async () => {
    const results: string[] = [];
    const w = mkWaker(1000, (m) => results.push(m.result));
    expect(await w.waker.wake("stale-context", "k1")).toBe("sent");
    expect(w.hosts.delivered[0]).toMatchObject({ sessionID: ORCH, text: "wake stale-context k1", resume: true });
    expect(await w.waker.wake("stale-context", "k1")).toBe("duplicate");
    expect(await w.waker.wake("manual-ready", "k2")).toBe("debounced");
    w.clock.advance(1000);
    expect(await w.waker.wake("manual-ready", "k2")).toBe("sent");
    expect(w.hosts.keys()).toEqual(["k1", "k2"]);
    expect(results).toEqual(["sent", "duplicate", "debounced", "sent"]);
  });

  it("a failing journal append is 'failed' and nothing is delivered; a failing delivery is 'failed' too", async () => {
    const w = mkWaker(1000);
    w.writer.failAppend = true;
    expect(await w.waker.wake("stale-context", "k1")).toBe("failed");
    expect(w.hosts.attempted).toEqual([]);
    w.writer.failAppend = false;
    w.hosts.failures = 1;
    expect(await w.waker.wake("stale-context", "k1")).toBe("failed");
    expect(w.hosts.attempted).toEqual(["k1"]);
  });

  it("a wake whose key lookup throws rejects, and the chain behind it still runs", async () => {
    const w = mkWaker(0);
    const keys = w.writer.wakeKeys.bind(w.writer);
    let fail = true;
    w.writer.wakeKeys = (): ReadonlySet<string> => {
      if (fail) {
        fail = false;
        throw new Error("keys unreadable");
      }
      return keys();
    };
    await expect(w.waker.wake("stale-context", "k1")).rejects.toThrow("keys unreadable");
    expect(await w.waker.wake("stale-context", "k1")).toBe("sent");
    expect(w.hosts.keys()).toEqual(["k1"]);
  });

  it("a throwing metric sink never breaks the wake path or the chain behind it", async () => {
    const w = mkWaker(0, () => {
      throw new Error("sink down");
    });
    expect(await w.waker.wake("stale-context", "k1")).toBe("sent");
    expect(await w.waker.wake("manual-ready", "k2")).toBe("sent");
    expect(w.hosts.keys()).toEqual(["k1", "k2"]);
  });
});

describe("plan lifecycle methods (status, ready, done, land, answer, gc, exportPlan, purge)", () => {
  const manualTask = (id: TaskId): TaskNode =>
    task(id, { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } });

  it("status renders the board: counts, phases, running tasks, manual waits, the open inbox and the metrics line", async () => {
    const h = await mk(planOf([task("T1"), manualTask("M1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await until(() => h.hosts.delivered.length === 1, "manual-ready wake"); // keeps the wake counter still while the board is read
    await until(async () => (await h.metrics()).some((m) => m.name === "wake" && m.result === "sent"), "wake metric journaled");
    await h.parts().policy.raise({ kind: "question", severity: "blocking", taskId: "T1", text: "which db?", options: [] });
    await h.parts().policy.raise({ kind: "flaky", severity: "blocking", taskId: null, text: "FYI", options: [] });

    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain(`Plan ${PLAN_ID} [running] `);
    expect(board).toMatch(/Tasks: .*running 1/);
    expect(board).toMatch(/Phase p1: gate \S+ - /);
    expect(board).toContain("Ready:");
    expect(board).toContain("  M1 manual (manual) - waiting for router_plan action=done");
    expect(board).toContain("Running: T1 attempt 1");
    expect(board).toMatch(/Inbox:\n {2}\S+ question\/blocking T1: which db\?\n {2}\S+ flaky\/blocking: FYI/);
    expect(board).toContain("Metrics: launches 1, wakes");
    expect(await h.runtime.status(null, ORCH)).toBe(board);
  });

  it("status and ready of a plan that is not attached read the stored ledger; an unknown session has no plan", async () => {
    const h = await mk(planOf([manualTask("M1")]));
    await h.begin();
    await h.runtime.dispose();

    const byId = await h.runtime.status(PLAN_ID, ORCH);
    expect(byId).toContain(`Plan ${PLAN_ID} [running] `);
    expect(byId).not.toContain("Metrics:");
    expect(await h.runtime.status(null, ORCH)).toBe(byId);
    await expect(h.runtime.status(null, "ses-nobody")).rejects.toMatchObject({ code: "E_LEDGER_NOT_FOUND" });
    expect(await h.runtime.ready(PLAN_ID)).toEqual({ launchable: [], manual: ["M1"] });
  });

  it("done refuses a task that is not a ready manual or preflight task", async () => {
    const h = await mk(planOf([task("T1"), manualTask("M1")]));
    await h.begin();
    await h.runOf("T1", 1);
    await expect(h.runtime.done(PLAN_ID, "T1", ORCH)).rejects.toMatchObject({ code: "E_INVALID_INPUT" });
    await expect(h.runtime.done(PLAN_ID, "T-missing", ORCH)).rejects.toMatchObject({ code: "E_INVALID_INPUT" });
    await expect(h.runtime.done(PLAN_ID, "M1", "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    expect(h.state("M1")).toBe("ready");
    await h.runtime.done(PLAN_ID, "M1", ORCH);
    expect(h.state("M1")).toBe("done");
  });

  it("the plan line says why launching is blocked, but not when the host is merely disposed", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "stale-context wake");
    expect(h.runtime.planLine(ORCH)).toBe(`plan ${PLAN_ID}: 0/1 done, 0 running, 1 ready (launch blocked: context-stale)`);
    h.launcher.gateValue = DISPOSED_GATE;
    expect(h.runtime.planLine(ORCH)).toBe(`plan ${PLAN_ID}: 0/1 done, 0 running, 1 ready`);
  });

  it("land runs the integration queue's land for the owner only", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await expect(h.runtime.land(PLAN_ID, "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    expect(h.parts().queue.landed).toBe(0);
    await h.runtime.land(PLAN_ID, ORCH);
    expect(h.parts().queue.landed).toBe(1);
  });

  it("answer forwards to the policy and re-ticks; another session is refused", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    const answers: string[] = [];
    h.parts().policy.answer = async (id: string, text: string) => {
      answers.push(`${id}=${text}`);
      return { resumed: null };
    };
    await expect(h.runtime.answer(PLAN_ID, "Q-1", "yes", "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    await h.runtime.answer(PLAN_ID, "Q-1", "yes", ORCH);
    expect(answers).toEqual(["Q-1=yes"]);
  });

  describe("#221: a verified task whose slot another task holds is refused by the real integration queue", () => {
    const OTHER = leaseHolderID(PLAN_ID, "T9");

    /** T1 verified on its slot (the QueueDouble took that enqueue), then another task holds that slot. */
    async function verifiedThenTaken(): Promise<{ h: Harness; slot: string; q: ArmedQueue }> {
      const h = await mk(planOf([task("T1")]));
      const queues = armableQueues(h);
      await h.begin();
      const run = await h.running("T1", 1, "ses-c1");
      run.complete("Done.");
      await until(() => h.state("T1") === "verified" && h.parts().queue.enqueued.flat().includes("T1"), "T1 verified and enqueued");
      const slot = need(h.task("T1").slot, "slot of T1");
      const rec = need(h.slots.records.get(slot), `record of ${slot}`);
      h.slots.records.set(slot, { ...rec, owner: OTHER });
      return { h, slot, q: need(queues.at(-1), "the plan's queue") };
    }

    /** One blocking item names T1 and its slot; nothing went through the slot or reached git, checks or a release. */
    async function refusedOnce(h: Harness, q: ArmedQueue, slot: string, mark: number): Promise<void> {
      const refused = (): InboxItem[] =>
        h.ledger().inbox.filter((i) => i.taskId === "T1" && i.severity === "blocking" && i.text.startsWith("Integration refused task T1:"));
      await until(() => refused().length === 1, "the queue's refusal of T1");
      expect(refused()).toHaveLength(1);
      expect(refused()[0]?.text).toContain(`its slot ${slot} is leased to ${OTHER}, not leased to T1`);
      expect(h.task("T1")).toMatchObject({ state: "verified", slot });
      expect(h.slots.records.get(slot)).toMatchObject({ state: "leased", owner: OTHER });
      expect(h.slots.released).not.toContain(slot);
      expect(h.log.slice(mark).filter((l) => /^slots\.(reset|cleanForChecks|release):/.test(l) && l.endsWith(`:${slot}`))).toEqual([]);
      expect(q.calls).toEqual([]);
      expect(q.queue.queued()).toEqual([]);
    }

    it("unpause: the answer that unpauses T1's phase enqueues it; the queue refuses it without touching the slot", async () => {
      const { h, slot, q } = await verifiedThenTaken();
      await h.parts().writer.append([{ type: "phase-paused", phaseId: "p1", paused: true, reason: "test" }]);
      await q.arm();
      h.parts().policy.answer = async () => {
        await h.parts().writer.append([{ type: "phase-paused", phaseId: "p1", paused: false, reason: "test" }]);
        return { resumed: null };
      };
      const mark = h.log.length;
      await h.runtime.answer(PLAN_ID, "Q-1", "unpause", ORCH);
      await refusedOnce(h, q, slot, mark);
    });

    it("resume: the user's resume enqueues T1; the queue refuses it without touching the slot", async () => {
      const { h, slot, q } = await verifiedThenTaken();
      await h.runtime.pause(PLAN_ID, ORCH);
      await q.arm();
      const mark = h.log.length;
      await h.runtime.resume(PLAN_ID, ORCH);
      await refusedOnce(h, q, slot, mark);
    });
  });

  it("gc's predicate refuses detached plans without save preflight, even when their stored status is terminal", async () => {
    const h = await mk(planOf([manualTask("M1")]));
    await h.begin();
    expect(await h.runtime.gc()).toEqual({ removed: [], reported: [] });
    const isDone = need(h.slots.gcPredicate, "gc predicate");
    expect(await isDone(PLAN_ID)).toBe(false);
    expect(await isDone("no-such-plan")).toBeNull();

    await h.runtime.abort(PLAN_ID, ORCH);
    expect(await isDone(PLAN_ID)).toBe(true);
    await h.runtime.dispose();
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    // This old predicate cannot authorize collection from status alone: a new gc must reopen the plan and retry
    // any durable holds first. The ledger read still distinguishes an unknown plan and propagates I/O failures.
    expect(await isDone(PLAN_ID)).toBe(false);

    h.store.read = async () => {
      throw new Error("io failure");
    };
    await expect(isDone(PLAN_ID)).rejects.toThrow("io failure");
  });

  it("gc's retained predicate protects a rebuilt hold after the attached plan becomes terminal", async () => {
    const h = await mk(planOf([manualTask("M1")]));
    await h.begin();
    const hold = await h.parts().policy.raise({
      kind: "failure", severity: "blocking", taskId: null, options: [],
      text: "the work in slot slot-1 could not be saved before its release (abort); fix the slot's git state",
    });
    h.slots.get = async () => { throw new Error("slot marker unavailable"); };
    await h.restart(); // No in-memory wip-hold state is carried into this runtime.
    expect(await h.runtime.gc()).toEqual({ removed: [], reported: [] });
    const isDone = need(h.slots.gcPredicate, "gc predicate");
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("aborted");
    expect(h.ledger().inbox).toContainEqual(hold);
    expect(await isDone(PLAN_ID)).toBe(false); // Idle and terminal, but the save still cannot run.
    expect(h.slots.released).toEqual([]);
    await expect(h.runtime.gc()).rejects.toMatchObject({ code: "E_PLAN_STATE", message: expect.stringContaining("slot-1") });
    expect(h.ledger().inbox).toEqual([hold]);
  });

  it("exportPlan returns the snapshot and the merged events as JSON", async () => {
    const h = await mk(planOf([manualTask("M1")]));
    await h.begin();
    const parsed = JSON.parse(await h.runtime.exportPlan(PLAN_ID)) as { snapshot: LedgerV1; events: ExecutorEvent[] };
    expect(parsed.snapshot.planId).toBe(PLAN_ID);
    expect(parsed.events.length).toBeGreaterThan(0);
    expect(parsed.events.map((e) => e.seq)).toEqual([...parsed.events.map((e) => e.seq)].sort((a, b) => a - b));
  });

  it("purge refuses a running plan and a foreign session; on an aborted plan it deletes its refs and the plan directory", async () => {
    const h = await mk(planOf([manualTask("M1")]));
    await h.begin();
    await expect(h.runtime.purge(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    await expect(h.runtime.purge(PLAN_ID, "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    await h.runtime.abort(PLAN_ID, ORCH);

    h.git.refs = [
      `refs/heads/omr/${PLAN_ID}/t/M1`,
      `refs/tags/omr/${PLAN_ID}/p1`,
      "refs/heads/omr/other-plan/t/X",
      "",
    ];
    await h.runtime.purge(PLAN_ID, ORCH);

    const calls = h.git.calls.filter((c) => c.args[0] === "for-each-ref" || c.args[0] === "update-ref");
    expect(calls.map((c) => c.args.join(" "))).toEqual([
      `for-each-ref --format=%(refname) refs/heads/omr/${PLAN_ID}/`,
      `update-ref -d refs/heads/omr/${PLAN_ID}/t/M1`,
      `for-each-ref --format=%(refname) refs/tags/omr/${PLAN_ID}/`,
      `update-ref -d refs/tags/omr/${PLAN_ID}/p1`,
    ]);
    expect(calls.every((c) => c.cwd === REPO)).toBe(true);
    expect(need(h.slots.gcPredicate, "gc predicate")).toBeTypeOf("function");
    expect(await need(h.slots.gcPredicate, "gc predicate")(PLAN_ID)).toBe(true);
    expect(await need(h.slots.gcPredicate, "gc predicate")("other")).toBeNull();
    await expect(h.store.read(PLAN_ID)).rejects.toMatchObject({ code: "E_LEDGER_NOT_FOUND" });
    expect(h.runtime.planLine(ORCH)).toBeNull();
  });

  it("purge keeps going when listing refs fails", async () => {
    const h = await mk(planOf([manualTask("M1")]));
    await h.begin();
    await h.runtime.abort(PLAN_ID, ORCH);
    h.git.failOn = { verb: "for-each-ref", stderr: "fatal: bad" };
    h.git.refs = [`refs/heads/omr/${PLAN_ID}/t/M1`];
    await h.runtime.purge(PLAN_ID, ORCH);
    expect(h.git.calls.some((c) => c.args[0] === "update-ref")).toBe(false);
    await expect(h.store.read(PLAN_ID)).rejects.toMatchObject({ code: "E_LEDGER_NOT_FOUND" });
  });

  it("a second abort, and a resume of a running plan, are E_PLAN_STATE", async () => {
    const h = await mk(planOf([manualTask("M1")]));
    await h.begin();
    await expect(h.runtime.resume(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    await h.runtime.abort(PLAN_ID, ORCH);
    await expect(h.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    expect(h.parts().queue.aborted).toBe(1);
  });

  it("abort goes on when the queue's abort throws, and still ends in aborted", async () => {
    const h = await mk(planOf([manualTask("M1")]));
    await h.begin();
    h.parts().queue.abort = async () => {
      throw new Error("queue down");
    };
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("aborted");
    expect(h.state("M1")).toBe("cancelled");
    expect(h.logs.some((l) => l.startsWith("error: queue abort failed") && l.includes("queue down"))).toBe(true);
  });

  it("resume re-enqueues verified tasks and logs a phase re-check that throws", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await toVerified(h, "T1");
    await h.runtime.pause(PLAN_ID, ORCH);
    h.parts().queue.checkPhase = async () => {
      throw new Error("suite crashed");
    };
    await h.runtime.resume(PLAN_ID, ORCH);
    expect(h.parts().queue.enqueued).toEqual([["T1"], ["T1"]]);
    expect(h.logs.some((l) => l.startsWith("warn: checkPhase p1 failed") && l.includes("suite crashed"))).toBe(true);
  });

  it("addTasks journals the new tasks and edges, sends a reopened task back to pending and frees its slot", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    run.confirm({ kind: "unconfirmed", reason: "timeout", error: null });
    await until(() => h.state("T1") === "ready", "T1 back to ready");
    expect(h.task("T1").slot).toBe("slot-1");

    h.compiler.added = { tasks: [task("T2", { state: "pending" })], edges: [edge("T2", "T1")], reopened: ["T1", "T-gone"] };
    await expect(h.runtime.addTasks(PLAN_ID, "more", "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    const r = await h.runtime.addTasks(PLAN_ID, "T2: do more", ORCH);

    expect(r).toEqual({ added: ["T2"], reopened: ["T1", "T-gone"] });
    expect(h.compiler.addTexts).toEqual(["T2: do more"]);
    expect(h.state("T1")).toBe("pending");
    expect(h.task("T1").slot).toBeNull();
    expect(["pending", "ready"]).toContain(h.state("T2"));
    expect(h.ledger().edges).toContainEqual(edge("T2", "T1"));
    expect(h.slots.released).toEqual(["slot-1"]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it("addTasks surfaces the compiler's refusal and writes nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    const seq = h.ledger().seq;
    await expect(h.runtime.addTasks(PLAN_ID, "bad", ORCH)).rejects.toMatchObject({ code: "E_CYCLE" });
    expect(h.ledger().seq).toBe(seq);
  });

  it("onChildEnd routes an end to the plan that owns the task and ignores unknown tasks", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.runtime.onChildEnd("T-unknown", 1, { kind: "lost", childSessionID: null, reason: "restart", endedAt: h.clock.iso() });
    expect(h.state("T1")).toBe("running");

    await h.runtime.onChildEnd("T1", 9, { kind: "lost", childSessionID: "ses-c1", reason: "restart", endedAt: h.clock.iso() });
    expect(h.state("T1")).toBe("running"); // attempt 9 is not open: ignored

    await h.runtime.onChildEnd("T1", 1, { kind: "failed", childSessionID: "ses-c1", error: { type: "provider.internal", status: 500, message: "boom" }, endedAt: h.clock.iso() });
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "failed", context: "provider.internal: boom" });
    const second = await h.runOf("T1", 2); // the retry relaunches; wait for it so teardown never races the launch
    expect(second.req.prompt).toContain("provider.internal: boom");
  });
});

describe("residue, approval, completion and recovery wiring", () => {
  const manualOnly = (id: TaskId): TaskNode =>
    task(id, { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } });

  it("compile passes the phase selection through and returns the residue prompt; residue merges and moves to awaiting-approval", async () => {
    const draft = planOf([task("T1")]);
    draft.status = "awaiting-residue";
    const h = await mk(draft);
    h.compiler.residuePrompt = "Please answer the residue.";
    const r = await h.runtime.compile({ path: `${REPO}/PLAN.md`, sessionID: ORCH, phases: ["p1"], doneBefore: "p1" });

    expect(r.residuePrompt).toBe("Please answer the residue.");
    expect(h.compiler.compileOpts[0]).toMatchObject({ phases: ["p1"], doneBefore: "p1", orchestratorSessionID: ORCH });
    expect(h.ledger().status).toBe("awaiting-residue");
    expect(h.pins).toEqual([]);
    expect(h.runtime.planLine(ORCH)).toBeNull();

    await expect(h.runtime.residue(PLAN_ID, "answer", "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    await expect(h.runtime.residue(PLAN_ID, "garbage", ORCH)).rejects.toMatchObject({ code: "E_RESIDUE" });
    expect(h.ledger().status).toBe("awaiting-residue");

    h.compiler.merged = planOf([task("T1"), task("T2")]);
    const summary = await h.runtime.residue(PLAN_ID, "answer", ORCH);
    expect(summary).toMatchObject({ tasks: 2, warnings: ["merged"] });
    expect(h.compiler.residueTexts).toEqual(["garbage", "answer"]);
    expect(h.ledger().status).toBe("awaiting-approval");
    expect(Object.keys(h.ledger().tasks).sort()).toEqual(["T1", "T2"]);
    await expect(h.runtime.residue(PLAN_ID, "again", ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
  });

  it("approve resolves the slots directory, starts the plan and pins the orchestrator; a second approve is E_PLAN_STATE", async () => {
    const draft = planOf([task("T1")]);
    draft.status = "awaiting-approval";
    draft.config = { ...draft.config, slotsDir: null };
    const h = await mk(draft);
    await h.begin();
    expect(h.launcher.runs).toHaveLength(0);
    await expect(h.runtime.approve(PLAN_ID, "ses-intruder")).rejects.toMatchObject({ code: "E_NOT_OWNER" });

    await h.runtime.approve(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("running");
    expect(h.ledger().config.slotsDir).toBe(defaultSlotsDir(REPO, PLAN_ID));
    expect(h.pins).toEqual([ORCH]);
    await h.runOf("T1", 1);
    await expect(h.runtime.approve(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
  });

  it("approve keeps a slots directory that was already resolved", async () => {
    const draft = planOf([task("T1")]);
    draft.status = "awaiting-approval";
    const h = await mk(draft);
    await h.begin();
    await h.runtime.approve(PLAN_ID, ORCH);
    expect(h.ledger().config.slotsDir).toBe("C:/slots");
  });

  it("a plan that is aborted while awaiting approval cancels its tasks and launches nothing", async () => {
    const draft = planOf([task("T1"), task("T2")]);
    draft.status = "awaiting-approval";
    const h = await mk(draft);
    await h.begin();
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("aborted");
    expect(h.state("T1")).toBe("cancelled");
    expect(h.state("T2")).toBe("cancelled");
    expect(h.launcher.runs).toHaveLength(0);
  });

  it("when every task is complete and every gate passed the plan completes and lands (ff-when-clean)", async () => {
    const h = await mk(planOf([manualOnly("M1")], { gate: "passed" }));
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "manual-ready wake");
    h.clock.advance(1000); // past the debounce of the manual-ready wake
    await h.runtime.done(PLAN_ID, "M1", ORCH);
    await until(() => h.ledger().status === "completed", "plan completed");
    await until(() => h.hosts.keys().includes(`plan-completed:${PLAN_ID}`), "plan-completed wake");
    await until(() => h.parts().queue.landed === 1, "queue.land");
    expect(h.hosts.keys()).toEqual(["manual-ready:M1:0", `plan-completed:${PLAN_ID}`]);
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect((await h.events()).some((e) => e.type === "status-changed" && e.to === "completed" && e.reason === "all-tasks-complete")).toBe(true);
  });

  it("a plan-completed wake debounced by an earlier wake is sent once the debounce ends (M32 re-armed tick)", async () => {
    const h = await mk(planOf([manualOnly("M1")], { gate: "passed" }));
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "manual-ready wake");
    await h.runtime.done(PLAN_ID, "M1", ORCH); // inside the debounce window of the manual-ready wake
    await until(() => h.ledger().status === "completed", "plan completed");
    await until(() => h.parts().queue.landed === 1, "queue.land");
    await h.settled();
    expect(h.hosts.keys()).toEqual(["manual-ready:M1:0"]);
    expect(h.clock.pendingTimers()).toBeGreaterThan(0);

    h.clock.advance(1000);
    await until(() => h.hosts.keys().includes(`plan-completed:${PLAN_ID}`), "plan-completed wake after the debounce");
    await h.settled();
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.hosts.keys()).toEqual(["manual-ready:M1:0", `plan-completed:${PLAN_ID}`]);
  });

  it("with land 'manual' a completed plan does not land by itself", async () => {
    const h = await mk(planOf([manualOnly("M1")], { gate: "passed", config: { land: "manual" } }));
    await h.begin();
    await h.runtime.done(PLAN_ID, "M1", ORCH);
    await until(() => h.ledger().status === "completed", "plan completed");
    await h.settled();
    expect(h.parts().queue.landed).toBe(0);
  });

  it("adopt without recovery is E_PLAN_STATE", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toMatchObject({ code: "E_PLAN_STATE" });
  });

  it("adopt closes the attached plan, lets recovery take it over and attaches the reopened ledger", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    const calls: string[] = [];
    const recovery: RecoveryService = {
      async recover() {
        return [];
      },
      async adopt(planId, sessionID) {
        calls.push(`${planId}/${sessionID}/attached=${String(h.runtime.planLine(ORCH) !== null)}`);
      },
    };
    h.deps.recovery = recovery;
    const before = h.parts();
    await h.runtime.adopt(PLAN_ID, ORCH);
    expect(calls).toEqual([`${PLAN_ID}/${ORCH}/attached=false`]); // the old attachment was closed before recovery ran
    expect(h.parts()).not.toBe(before);
    expect(h.runtime.planLine(ORCH)).toContain(`plan ${PLAN_ID}:`);
  });

  it("QA-3.1-19: adopt checks the single-plan rule BEFORE recovery.adopt: a refused adopt leaves the other plan untouched", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    const d2 = planOf([task("T9")]);
    d2.planId = "plan-two";
    const w = await h.store.create(d2, h.deps.holder("ses-9"));
    await w.close();
    const calls: string[] = [];
    h.deps.recovery = {
      async recover() {
        return [];
      },
      async adopt(planId) {
        calls.push(String(planId));
      },
    };
    await expect(h.runtime.adopt("plan-two", ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    expect(calls).toEqual([]);
    expect((await h.store.read("plan-two")).status).toBe("running");
    expect(h.runtime.planLine(ORCH)).toContain(`plan ${PLAN_ID}:`);
  });

  it("adopt takes the lock over when the plan is still locked, and rethrows any other open failure", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    h.deps.recovery = {
      async recover() {
        return [];
      },
      async adopt() {},
    };
    await h.runtime.dispose();
    // #190: a disposed runtime attaches nothing; the adopt runs in a fresh runtime over the same store (the next process).
    h.runtime = createExecutorRuntime(h.deps);

    const reasons: string[] = [];
    const open = h.store.open.bind(h.store);
    h.store.takeover = async (planId, holder, reason) => {
      reasons.push(reason);
      return open(planId, holder);
    };
    h.store.open = async () => {
      throw new ExecutorError("E_LOCK_HELD", "locked");
    };
    await h.runtime.adopt(PLAN_ID, ORCH);
    expect(reasons).toEqual(["adopt"]);
    expect(h.runtime.planLine(ORCH)).toContain(`plan ${PLAN_ID}:`);

    h.store.open = async () => {
      throw new Error("disk unreadable");
    };
    await expect(h.runtime.adopt(PLAN_ID, ORCH)).rejects.toThrow("disk unreadable");
    h.store.open = open;
  });

  it("start runs recovery once, logs a failing recovery, and logs a plan it cannot open without stopping", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    const recovered: number[] = [];
    h.deps.recovery = {
      async recover() {
        recovered.push(1);
        throw new Error("recovery exploded");
      },
      async adopt() {},
    };
    h.store.open = async () => {
      throw new Error("lock busy");
    };
    await h.restart();
    expect(recovered).toEqual([1]);
    expect(h.logs.some((l) => l.startsWith("error: recovery failed") && l.includes("recovery exploded"))).toBe(true);
    expect(h.logs.some((l) => l.startsWith(`warn: plan ${PLAN_ID} not attached`) && l.includes("lock busy"))).toBe(true);
    expect(h.runtime.planLine(ORCH)).toBeNull();
  });
});

// P1b track B2: router_plan compile `tasks` -> runtime.compile `tasks` -> compiler `structured`.
describe("P1b: structured compile through router_plan", () => {
  const STRUCTURED = [
    { id: "1.1", title: "Add the widget", files: ["src/widget.ts"], phase: "1" },
    { id: "1.2", title: "Wire the widget once 1.1 is reviewed", phase: "1", dependsOn: ["1.1"] },
  ];

  it("the tool's tasks reach the compiler as `structured`; a compile without tasks passes none", async () => {
    const h = await mk(planOf([task("T1")]));
    const out = await executeRouterPlan(h.runtime, { action: "compile", path: `${REPO}/PLAN.md`, tasks: STRUCTURED }, { sessionID: ORCH });
    expect(out).toContain(`plan ${PLAN_ID}: 1 tasks`);
    expect(h.compiler.compiled).toEqual([`${REPO}/PLAN.md`]);
    expect(h.compiler.compileOpts[0]).toMatchObject({ structured: STRUCTURED, orchestratorSessionID: ORCH });

    const plain = await mk(planOf([task("T1")]));
    await executeRouterPlan(plain.runtime, { action: "compile", path: `${REPO}/PLAN.md` }, { sessionID: ORCH });
    expect(plain.compiler.compileOpts).toHaveLength(1);
    expect("structured" in (plain.compiler.compileOpts[0] ?? {})).toBe(false);
  });

  it("end to end with the real compiler: the summary and no residue prompt, where the same file alone asks for one", async () => {
    // Task 1.2 names no file: the markdown compile asks the architect for its write set; the structured one serializes it.
    const md = [
      "# Plan", "", "## Phase 1", "",
      "- **1.1** Add the widget", "  Writes: `src/widget.ts`",
      "- **1.2** Wire the widget once 1.1 is reviewed",
      "- **1.3** Add the docs", "  Writes: `docs/widget.md`", "",
    ].join("\n");
    const tasks = [
      { id: "1.1", title: "Add the widget", files: ["src/widget.ts"], phase: "1" },
      { id: "1.2", title: "Wire the widget once 1.1 is reviewed", phase: "1", dependsOn: ["1.1"] },
      { id: "1.3", title: "Add the docs", files: ["docs/widget.md"], phase: "1" },
    ];
    const cpx = makeCompilerHarness({ inline: { "widget.md": md } });
    const h = await mk(planOf([task("T1")]));
    await h.runtime.dispose(); // never started: the runtime below compiles with the real compiler in the fixture repository
    h.runtime = createExecutorRuntime({ ...h.deps, compiler: cpx.compiler, toplevel: cpx.view.toplevel });
    const path = planPathOf("widget.md");

    const fromFile = await executeRouterPlan(h.runtime, { action: "compile", path }, { sessionID: ORCH });
    expect(fromFile).toContain("status: awaiting-residue.");
    expect(fromFile).toContain("--- residue prompt ---");

    const out = await executeRouterPlan(h.runtime, { action: "compile", path, tasks }, { sessionID: ORCH });
    const planId = /^plan (\S+): 3 tasks, 1 phases, /.exec(out)?.[1];
    expect(planId, out).toMatch(/-s-[0-9a-f]{8}$/);
    expect(out).toContain("1.2: no files: serialized against every editing task");
    expect(out).toContain("status: awaiting-approval. Stop here.");
    expect(out).not.toContain("awaiting-residue");
    expect(out).not.toContain("residue prompt");
    expect(out).not.toContain("[router_plan]");
    expect((await h.runtime.status(planId ?? "", ORCH)).split("\n", 1)[0]).toMatch(/^Plan \S+ \[awaiting-approval\]/);
  });
});

describe("Q results that touch live children and the integration listener's edge paths", () => {
  it("a conflict whose slot reset fails is logged and the task is still retried", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await toVerified(h, "T1");
    const reset = h.slots.reset.bind(h.slots);
    h.slots.reset = async () => {
      h.slots.reset = reset; // one shot: the relaunch resets the slot again and must succeed
      throw new Error("reset boom");
    };
    await qConflict(h, "T1", "CONFLICT (content): src/T1.ts");
    await h.runOf("T1", 2);
    expect(h.logs.some((l) => l.startsWith("warn: slot reset after conflict failed") && l.includes("reset boom"))).toBe(true);
    expect(h.task("T1").attempts[0]?.context).toBe("CONFLICT (content): src/T1.ts");
  });

  it("onReverted cancels the live child of a task Q moved to blocked and releases its slot once the child is gone (M8)", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const slot = need(h.task("T1").slot, "T1 slot");
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "interrupted", endedAt: h.clock.iso(), detail: "dep-reverted" },
      tr("T1", "running", "blocked", "dep-reverted"),
      { type: "task-slot", taskId: "T1", slot: null, branch: null },
    ]);
    h.parts().listener.onReverted("T1");
    await until(() => h.slots.released.includes(slot), "slot released after the blocked cancel");

    expect(run.cancelReasons).toEqual(["blocked"]);
    expect(h.log.some((l) => l.startsWith("launcher.cancel:T1#1:blocked"))).toBe(true);
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
    expect(h.state("T1")).toBe("blocked");
  });

  it("a listener callback that throws is logged by name and never escapes", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    h.parts().qa.onAwaitingQa = async () => {
      throw new Error("qa down");
    };
    h.parts().listener.onGate("p1", "awaiting-qa");
    await until(() => h.logs.some((l) => l.startsWith("error: onGate failed") && l.includes("qa down")), "onGate failure logged");
  });

  it("a launch step that throws is logged and the task stays ready; the next tick launches it", async () => {
    const h = await mk(planOf([task("T1")]));
    const acquire = h.registry.acquireWrite.bind(h.registry);
    h.registry.acquireWrite = () => {
      throw new Error("registry down");
    };
    await h.begin();
    await until(() => h.logs.some((l) => l.startsWith("error: launch step failed") && l.includes("registry down")), "launch step failure logged");
    expect(h.state("T1")).toBe("ready");
    expect(h.launcher.runs).toHaveLength(0);

    h.registry.acquireWrite = acquire;
    h.runtime.onRouterToolCall(ORCH);
    await h.runOf("T1", 1);
    expect(h.state("T1")).toBe("dispatched");
  });

  it("a failure while processing a child's end is logged and does not stop later work", async () => {
    const h = await mk(planOf([task("T1")], { config: { maxAttempts: 1 } }));
    await h.begin();
    h.parts().policy.park = async () => {
      throw new Error("park boom");
    };
    h.verifier.queue.push({ verdict: "fail", findings: "tests failed" });
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await until(() => h.logs.some((l) => l.startsWith("error: child end processing failed") && l.includes("park boom")), "end failure logged");
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "fail" });
  });

  it("status lists a launchable task under 'Ready:' even while the launch gate is closed", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "stale-context wake");
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("Ready:\n  T1");
  });

  it("onReverted does not cancel a child whose task is not blocked", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    h.parts().listener.onReverted("T1");
    await h.quiet(); // the onReverted step (sweep and retry decision) ended
    expect(h.log.some((l) => l.startsWith("launcher.cancel"))).toBe(false);
  });

  it("a blocked task whose dependencies are done is handed to the policy to unblock", async () => {
    const h = await mk(planOf([task("T1", { state: "done" }), task("T2", { state: "blocked" })], { edges: [edge("T1", "T2")] }));
    await h.begin();
    await until(() => h.parts().policy.unblocks > 0, "policy.unblock");
    expect(h.launcher.runs).toHaveLength(0);
  });

  it("a failing cancel of the superseded launch is logged and the relaunch goes ahead", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.cancel = async () => {
      throw new Error("cancel boom");
    };
    await h.begin();
    const old = await h.runOf("T1", 1);
    // "threw" leaves the double's completion open (a timeout settles it, as launch.ts does), so R4 must cancel it.
    old.confirm({ kind: "unconfirmed", reason: "threw", error: null });
    await h.runOf("T1", 2);
    expect(h.logs.some((l) => l.startsWith("warn: cancel superseded failed") && l.includes("cancel boom"))).toBe(true);
  });

  it("a rejected launch confirmation is logged and changes nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    run.confirmation.reject(new Error("confirm boom"));
    await until(() => h.logs.some((l) => l.startsWith("warn: confirmation rejected") && l.includes("confirm boom")), "rejection logged");
    expect(h.state("T1")).toBe("dispatched");
  });

  it("the late-child hook refuses once the plan is aborted", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    run.confirm({ kind: "unconfirmed", reason: "timeout", error: null });
    await until(() => h.state("T1") === "ready", "T1 back to ready");
    expect(await run.hooks.onLateChild("ses-late")).toBe("adopt");
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(await run.hooks.onLateChild("ses-late")).toBe("refuse");
    await expect(run.hooks.onChildCreated("ses-late")).rejects.toMatchObject({ code: "E_PLAN_STATE" });
  });
});

describe("#190: a retry hook before its step's step.started names its own provider (ADR 0007 D13)", () => {
  const QUOTA = { type: "provider.quota", status: 402, message: "usage limit reached" };
  const decreases = async (h: Harness): Promise<string[]> =>
    (await h.metrics()).flatMap((m) => (m.name === "capacity" && m.change === "decrease" ? [m.provider] : []));

  it("reduces the hook's provider, never \"unknown\"; the same step's retry.scheduled does not reduce it again", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    // no step.started of ses-c1 was processed: the hook's own model.providerID is the only provider known
    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "ses-c1:1", error: ERR_RATE_LIMIT, providerID: PROVIDER })).toEqual({ stop: false });
    await until(async () => (await decreases(h)).length === 1, "capacity decrease");
    // the late step.started, then the host's retry.scheduled of the same step
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", stepKey: "ses-c1:1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "retry", sessionID: "ses-c1", stepKey: "ses-c1:1", source: "scheduled", error: ERR_RATE_LIMIT, at: h.clock.iso() });
    await pause(30);
    expect(await decreases(h)).toEqual([PROVIDER]);
  });

  it("while the hook's provider is paused, the first early hook of a plan child is stopped", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-other", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "execution.failed", sessionID: "ses-other", error: QUOTA, at: h.clock.iso() });
    await until(() => h.parts().policy.raised.length === 1, "usage-limit item");
    // ses-c1's step.started is not processed yet; its first retry hook already names the paused provider
    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "ses-c1:1", error: ERR_RATE_LIMIT, providerID: PROVIDER })).toEqual({ stop: true });
  });

  it("a usage-limit hook before step.started raises one item naming the provider; the later step.failed raises nothing more", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "ses-c1:1", error: QUOTA, providerID: PROVIDER });
    await until(() => h.parts().policy.raised.length === 1, "usage-limit item");
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", stepKey: "ses-c1:1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-c1", stepKey: "ses-c1:1", error: QUOTA, at: h.clock.iso() });
    await pause(30);
    expect(h.parts().policy.raised).toHaveLength(1);
    expect(h.parts().policy.raised[0]).toMatchObject({ kind: "usage-limit", text: expect.stringContaining(`provider ${PROVIDER} paused until`) });
    expect(h.parts().policy.raised[0]?.text).not.toContain("unknown");
  });

  it("a step-2 hook with provider B after a step-1 step.started with provider A goes to B", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", stepKey: "ses-c1:1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "step.ended", sessionID: "ses-c1", stepKey: "ses-c1:1", at: h.clock.iso() });
    h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "ses-c1:2", error: ERR_RATE_LIMIT, providerID: "prov-b" });
    await until(async () => (await decreases(h)).length === 1, "capacity decrease");
    // the session's provider is B now: step 2's own retry.scheduled is B's and the same step, so no second decrease
    h.runtime.onHostEvent({ type: "retry", sessionID: "ses-c1", stepKey: "ses-c1:2", source: "scheduled", error: ERR_RATE_LIMIT, at: h.clock.iso() });
    await pause(30);
    expect(await decreases(h)).toEqual(["prov-b"]);
  });
});

describe("usage-limit pauses and paused phases", () => {
  const QUOTA = { type: "provider.quota", status: 402, message: "usage limit reached" };

  it("a quota failure pauses the provider, raises one usage-limit item and re-arms the tick; a repeat raises nothing", async () => {
    const rows: ObservationRecord[] = [];
    const observations = createV2Observations({ write: (line) => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1")]), observations);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-c1", error: QUOTA, at: h.clock.iso() });
    observations.flush();
    expect(rows.find((r) => r.family === "scheduler" && r.action === "provider")).toMatchObject({ state: { change: "pause", provider: expect.stringMatching(/^provider:[a-f0-9]{64}$/) } });
    await until(() => h.parts().policy.raised.length === 1, "usage-limit item");

    expect(h.parts().policy.raised[0]).toMatchObject({ kind: "usage-limit" });
    expect(h.clock.pendingTimers()).toBeGreaterThan(0);
    await until(async () => (await h.metrics()).some((m) => m.name === "capacity" && m.change === "pause"), "capacity pause metric");

    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-c1", error: QUOTA, at: h.clock.iso() });
    await h.quiet(); // the repeat signal's work (a raise, a metric) would have ended
    expect(h.parts().policy.raised).toHaveLength(1);
    // Advancing time alone must NOT query the controller on behalf of diagnostics. Resume is lazy.
    h.clock.advance(h.ledger().config.capacityPauseMs + 1);
    observations.flush();
    expect(rows.filter((r) => r.family === "scheduler" && r.action === "provider" && JSON.stringify(r.state).includes('"resume"'))).toHaveLength(0);
    // The running child's retry hook queries capacity even with no ready task. A non-capacity
    // error does not start another quota pause, so this query observes only the expired pause's resume.
    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "after-pause",
      error: { type: "provider.timeout", status: null, message: "transient timeout" } })).toEqual({ stop: false });
    observations.flush();
    expect(rows.filter((r) => r.family === "scheduler" && r.action === "provider" && JSON.stringify(r.state).includes('"resume"'))).toHaveLength(1);
  });

  it("while the provider is paused the retry hook stops a plan child's retries, and not another session's", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "execution.failed", sessionID: "ses-other", error: QUOTA, at: h.clock.iso() });
    await until(() => h.parts().policy.raised.length === 1, "usage-limit item");

    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "k1", error: QUOTA })).toEqual({ stop: true });
    expect(h.runtime.onRetryHook({ sessionID: "ses-other", stepKey: "k2", error: QUOTA })).toEqual({ stop: false });

    run.end({ kind: "failed", childSessionID: "ses-c1", error: QUOTA, endedAt: h.clock.iso() });
    await until(() => h.task("T1").attempts[0]?.outcome === "capacity", "capacity outcome");
    expect(h.parts().policy.counted).toEqual([]);
  });

  it("a retry event that was not scheduled by the host is not a capacity signal", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "retry", sessionID: "ses-x", stepKey: "k1", source: "hook", error: ERR_RATE_LIMIT, at: h.clock.iso() });
    await h.quiet(); // a capacity metric would be a tracked append, ended here
    expect((await h.metrics()).some((m) => m.name === "capacity")).toBe(false);
  });

  it("a paused phase wakes the orchestrator once per anchor and launches none of its tasks", async () => {
    const draft = planOf([task("T1")]);
    need(draft.phases[0], "phase").paused = true;
    const h = await mk(draft);
    await h.begin();
    await until(() => h.hosts.keys().includes("phase-paused:p1:none"), "phase-paused wake");
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.hosts.keys()).toEqual(["phase-paused:p1:none"]);
    expect(h.launcher.runs).toHaveLength(0);
  });

  it("a paused phase whose newest inbox item was already woken for does not wake again", async () => {
    const draft = planOf([task("T1")]);
    need(draft.phases[0], "phase").paused = true;
    const h = await mk(draft);
    await h.begin();
    await until(() => h.hosts.keys().includes("phase-paused:p1:none"), "first phase-paused wake");
    await h.settled();
    h.clock.advance(1000); // past the debounce of the first wake

    const item = await h.parts().policy.raise({ kind: "question", severity: "blocking", taskId: "T1", text: "why?", options: [] });
    h.parts().listener.onInbox(item);
    await until(() => h.hosts.keys().includes(`inbox:${item.id}`), "inbox wake");
    // A newer item that names no task is skipped when the anchor is searched: the anchor stays the T1 item.
    await h.parts().policy.raise({ kind: "flaky", severity: "blocking", taskId: null, text: "flaky check", options: [] });
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.hosts.keys()).toEqual(["phase-paused:p1:none", `inbox:${item.id}`]);
  });
});

describe("QA-3.1 round 1 regressions (runtime)", () => {
  const QUOTA = { type: "provider.quota", status: 402, message: "usage limit reached" };
  const counted = async (h: Harness, key: string, row: string): Promise<boolean> =>
    (await h.counters()).some((c) => c.key === key && c.labels.row === row);

  it("QA-3.1-1: start() subscribes onHostEvent through hosts.onEvent; idle-with-ready comes from the orchestrator's events; dispose unsubscribes", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.runtime.start();
    expect(h.hosts.listeners.size).toBe(1);
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "stale-context wake");
    h.hosts.emit({ type: "execution.completed", sessionID: ORCH, at: h.clock.iso() });
    await h.settled();
    h.clock.advance(3000);
    h.hosts.emit({ type: "step.started", sessionID: ORCH, providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    await h.settled();
    const idle = need((await h.metrics()).find((m) => m.name === "idle-with-ready"), "idle-with-ready metric");
    expect(idle).toMatchObject({ ms: 3000, readyTaskIds: ["T1"] });
    await h.runtime.dispose();
    expect(h.hosts.listeners.size).toBe(0);
  });

  it("QA-3.1-1 / nit 2: a quota error of a plan child pauses its provider, names its task, and the capacity end is not relaunched into the pause", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.runtime.start();
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    h.hosts.emit({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    h.hosts.emit({ type: "step.failed", sessionID: "ses-c1", error: QUOTA, at: h.clock.iso() });
    await until(() => h.parts().policy.raised.length === 1, "usage-limit item");
    expect(h.parts().policy.raised[0]).toMatchObject({ kind: "usage-limit", taskId: "T1" });

    run.end({ kind: "capacity", childSessionID: "ses-c1", error: QUOTA, endedAt: h.clock.iso() });
    await until(() => h.state("T1") === "ready", "T1 back to ready (row 18)");
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.launcher.runs).toHaveLength(1);
    expect((await h.runtime.ready(PLAN_ID)).launchable).toEqual([]);
    expect(await counted(h, "launch-failed", "L15")).toBe(true);
  });

  it("QA-3.1-4: three consecutive losses before confirmation pause the plan and raise one blocking item; nothing relaunches", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    for (let n = 1; n <= 3; n++) {
      const run = await h.runOf("T1", n);
      run.confirm({ kind: "unconfirmed", reason: "threw", error: "runner crashed" });
    }
    await until(() => h.ledger().status === "paused", "plan paused");
    await until(() => h.parts().policy.raised.length === 1, "one blocking item");
    expect(h.parts().policy.raised[0]).toMatchObject({ kind: "failure", severity: "blocking", taskId: "T1" });
    h.runtime.onRouterToolCall(ORCH);
    await h.quiet(); // the tick the router call started ended
    expect(h.launcher.runs).toHaveLength(3);
    expect(h.task("T1").attempts.map((a) => a.outcome)).toEqual(["lost", "lost", "lost"]);
    expect(h.parts().policy.counted).toEqual([]);
  });

  it("QA-3.1-17: three parallel launches lost under ONE capture count once: the plan keeps running and relaunches them", async () => {
    const h = await mk(planOf([task("T1"), task("T2"), task("T3")]));
    await h.begin();
    const first = [await h.runOf("T1", 1), await h.runOf("T2", 1), await h.runOf("T3", 1)];
    expect(first.map((r) => r.req.context.callID)).toEqual(["call-1", "call-1", "call-1"]);
    for (const run of first) run.confirm({ kind: "unconfirmed", reason: "threw", error: "runner crashed" });
    for (const id of ["T1", "T2", "T3"]) await h.runOf(id, 2);
    expect(h.ledger().status).toBe("running");
    expect(h.parts().policy.raised).toEqual([]);
  });

  it("QA-3.1-17 (3.1-r3-d): a second round lost under the same capture counts each task lost again: the plan pauses with one item", async () => {
    const h = await mk(planOf([task("T1"), task("T2"), task("T3")]));
    await h.begin();
    const first = [await h.runOf("T1", 1), await h.runOf("T2", 1), await h.runOf("T3", 1)];
    for (const run of first) run.confirm({ kind: "unconfirmed", reason: "threw", error: "runner crashed" });
    // Round one counted once (one capture): the plan still runs and relaunches all three under the same capture.
    const second = [await h.runOf("T1", 2), await h.runOf("T2", 2), await h.runOf("T3", 2)];
    expect(h.ledger().status).toBe("running");
    expect(h.parts().policy.raised).toEqual([]);
    expect(second.map((r) => r.req.context.callID)).toEqual(["call-1", "call-1", "call-1"]);
    // Round two: each task is lost again within that capture, so each loss counts (1 + 2 reaches the streak of 3).
    for (const run of second) run.confirm({ kind: "unconfirmed", reason: "threw", error: "runner crashed" });
    await until(() => h.ledger().status === "paused", "plan paused by the second round");
    await until(() => h.parts().policy.raised.length === 1, "one blocking item");
    expect(h.parts().policy.raised[0]).toMatchObject({ kind: "failure", severity: "blocking" });
    expect(h.parts().policy.raised[0]?.text).toContain("3 consecutive launches were lost before their child started");
    expect(h.parts().policy.counted).toEqual([]);
  });

  it("QA-3.1-17: three losses under three distinct captures still pause the plan (one blocking item)", async () => {
    const h = await mk(planOf([task("T1")]));
    const capture = (n: number): LaunchGate => ({ ok: true, context: { ...GATE_CONTEXT, callID: `call-${n}` }, ageMs: 0 });
    await h.begin();
    for (let n = 1; n <= 3; n++) {
      const run = await h.runOf("T1", n);
      h.launcher.gateValue = capture(n + 1);
      run.confirm({ kind: "unconfirmed", reason: "threw", error: "runner crashed" });
    }
    await until(() => h.ledger().status === "paused", "plan paused");
    await until(() => h.parts().policy.raised.length === 1, "one blocking item");
    expect(h.task("T1").attempts.map((a) => a.callID)).toEqual(["call-1", "call-2", "call-3"]);
  });

  const lose = (run: RunDouble): void => run.confirm({ kind: "unconfirmed", reason: "threw", error: "runner crashed" });

  it("#194 (3.1-r3-b): interleaved losses under captures C1, C2, C1 count C1 once; the plan keeps running", async () => {
    const h = await mk(planOf([task("T1"), task("T2")]));
    await h.begin();
    const t1 = await h.runOf("T1", 1), t2 = await h.runOf("T2", 1);
    h.launcher.gateValue = { ok: true, context: { ...GATE_CONTEXT, callID: "call-2", epoch: 2 }, ageMs: 0 };
    lose(t1); // C1: counted (1)
    lose(await h.runOf("T1", 2)); // C2: counted (2)
    await h.runOf("T1", 3);
    lose(t2); // C1 again, another task: the same capture's loss, not counted (remembering only C2 counted it: 3, paused)
    // Row 11 counts the loss before it relaunches, so either T2 is relaunched or the streak paused the plan.
    await until(() => h.launcher.runOf("T2", 2) !== undefined || h.ledger().status !== "running", "T2 relaunched or the plan paused");
    expect(h.ledger().status).toBe("running");
    expect(h.parts().policy.raised).toEqual([]);
    expect(h.task("T1").attempts.map((a) => a.callID)).toEqual(["call-1", "call-2", "call-2"]);
    expect(h.task("T2").attempts.map((a) => a.callID)).toEqual(["call-1", "call-2"]);
  });

  it("#194 (3.1-r3-c): a capture is (boot id, epoch, call id): the same call id captured in a new epoch is a new capture", async () => {
    const h = await mk(planOf([task("T1"), task("T2")]));
    await h.begin();
    const t1 = await h.runOf("T1", 1), t2 = await h.runOf("T2", 1);
    h.launcher.gateValue = { ok: true, context: { ...GATE_CONTEXT, epoch: 2 }, ageMs: 0 }; // same call id, new epoch
    lose(t1); // (boot, 1, call-1): counted (1)
    const t1b = await h.runOf("T1", 2);
    expect(t1b.req.context).toEqual({ bootID: GATE_CONTEXT.bootID, epoch: 2, callID: "call-1" });
    lose(t2); // (boot, 1, call-1), another task: not counted
    const t2b = await h.runOf("T2", 2);
    lose(t1b); // (boot, 2, call-1): a new capture, counted (2)
    await h.runOf("T1", 3);
    lose(t2b); // (boot, 2, call-1), another task: not counted (keyed by call id alone, T2 was lost under call-1 before: 3, paused)
    await until(() => h.launcher.runOf("T2", 3) !== undefined || h.ledger().status !== "running", "T2 relaunched or the plan paused");
    expect(h.ledger().status).toBe("running");
    expect(h.parts().policy.raised).toEqual([]);
  });

  it("#194 (3.1-r3-c): a loss with no kept launch request (lost while dispatched, after a restart) is keyed by the attempt's journaled callID", async () => {
    const h = await mk(planOf([task("T1"), task("T2"), task("T3")]));
    await h.begin();
    for (const id of ["T1", "T2", "T3"]) expect((await h.runOf(id, 1)).req.context.callID).toBe("call-1");
    h.launcher.releaseAll(); // confirmed, then interrupted by dispose: the ledger keeps all three attempts dispatched
    await h.settled();
    h.launcher.gateValue = staleGate("stale-context:boot:2"); // nothing relaunches after the restart
    await h.restart(); // the new runtime kept no launch request (boot id, epoch) of these attempts
    expect(["T1", "T2", "T3"].map((id) => h.state(id))).toEqual(["dispatched", "dispatched", "dispatched"]);
    for (const id of ["T1", "T2", "T3"]) {
      await h.runtime.onChildEnd(id, 1, { kind: "lost", childSessionID: null, reason: "restart", endedAt: h.clock.iso() });
    }
    await h.settled();
    expect(["T1", "T2", "T3"].map((id) => h.task(id).attempts[0]?.outcome)).toEqual(["lost", "lost", "lost"]);
    // One capture (call-1), one counted loss: a key per attempt would count three and pause the plan.
    expect(h.ledger().status).toBe("running");
    expect(h.parts().policy.raised).toEqual([]);
  });

  it("QA-3.1-5: a debounced wake after a failed delivery re-arms for the end of the window and journals no 'debounced' metric", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    h.hosts.failures = 1;
    await h.begin();
    await until(() => h.hosts.attempted.length === 1, "first attempt (fails)");
    await h.settled();
    h.launcher.gateValue = staleGate("stale-context:boot:2");
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    const wakes = (await h.metrics()).flatMap((m) => (m.name === "wake" ? [`${m.stateKey}:${m.result}`] : []));
    expect(wakes).toEqual(["stale-context:boot:1:failed"]);
    expect(h.hosts.attempted).toEqual(["stale-context:boot:1"]);
    h.clock.advance(1000);
    await until(() => h.hosts.keys().includes("stale-context:boot:2"), "boot:2 sent after the window");
  });

  it("QA-3.1-6: a skipped launch arms a backoff tick (1 s, 2 s, 4 s, ...); five provisioning failures raise one item; onLeaseReleased ticks", async () => {
    const h = await mk(planOf([task("T1")]));
    let calls = 0;
    const acquire = h.slots.acquire.bind(h.slots);
    h.slots.acquire = async (planId, owner, base) => {
      calls += 1;
      if (calls <= 5) throw new Error("install failed");
      return acquire(planId, owner, base);
    };
    await h.begin();
    for (let k = 0; k < 4; k++) {
      await until(() => calls === k + 1, `provisioning failure ${k + 1}`);
      await h.settled();
      expect(calls).toBe(k + 1); // nothing re-ticks before the backoff
      h.clock.advance(1000 * 2 ** k);
    }
    await until(() => calls === 5, "fifth provisioning failure");
    await until(() => h.parts().policy.raised.length === 1, "provisioning item");
    expect(h.parts().policy.raised[0]).toMatchObject({ kind: "failure", severity: "blocking", taskId: "T1" });
    await h.settled();
    h.runtime.onLeaseReleased();
    await h.runOf("T1", 1);
    expect(h.parts().policy.raised).toHaveLength(1);
  });

  it("QA-3.1-26: resume drops a backoff armed before the pause: the next skip backs off from 1 s again", async () => {
    const h = await mk(planOf([task("T1")]));
    let calls = 0;
    let failing = true;
    const acquire = h.slots.acquire.bind(h.slots);
    h.slots.acquire = async (planId, owner, base) => {
      calls += 1;
      if (failing) throw new Error("install failed");
      return acquire(planId, owner, base);
    };
    await h.begin();
    for (let k = 0; k < 3; k++) {
      await until(() => calls === k + 1, `provisioning failure ${k + 1}`);
      await h.settled();
      h.clock.advance(1000 * 2 ** k);
    }
    await until(() => calls === 4, "fourth provisioning failure");
    await h.settled(); // the backoff is now armed for 8 s
    await h.runtime.pause(PLAN_ID, ORCH);
    await h.runtime.resume(PLAN_ID, ORCH);
    await until(() => calls === 5, "the resume tick retries at once");
    await h.settled(); // that skip armed a fresh 1 s backoff: the 8 s timer was cleared, not kept
    failing = false;
    h.clock.advance(1000);
    await h.runOf("T1", 1);
    expect(calls).toBe(6);
  });

  it("QA-3.1-23: a step queued behind its task mutex already holds its token: the next tick schedules nothing over capacity (no capacity-race)", async () => {
    const manual = task("M1", { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } });
    // #193: the scheduler's observations order the two ticks; a wall-clock pause cannot (the slot release holds T1's mutex).
    type SchedulerRow = { family: string; action?: string; state?: { ledgerSeq: number; detail: Record<string, unknown> | null } };
    const rows: SchedulerRow[] = [];
    const observations = createV2Observations({ write: (line) => { rows.push(JSON.parse(line)); } });
    const sched = (action: string): Array<{ ledgerSeq: number; detail: Record<string, unknown> }> => {
      observations.flush();
      return rows.flatMap((r) =>
        r.family === "scheduler" && r.action === action && r.state !== undefined ? [{ ledgerSeq: r.state.ledgerSeq, detail: r.state.detail ?? {} }] : [],
      );
    };
    const prepared = (id: TaskId, n: number): boolean => sched("launch-prepare").some((o) => o.detail.taskId === id && o.detail.attempt === n);
    const h = await mk(planOf([task("T1"), manual, task("T2")], { edges: [edge("M1", "T2")], config: { maxParallel: 1 } }), observations);
    await h.begin();
    const r1 = await h.running("T1", 1, "ses-c1");
    // The lease-needed end (18b') frees T1's token and sends it back to ready, then holds T1's mutex in the slot release.
    const hold = deferred<void>();
    let entered = false;
    const release = h.slots.release.bind(h.slots);
    h.slots.release = async (slot) => {
      entered = true;
      await hold.promise;
      return release(slot);
    };
    r1.complete("NEED MORE: lease src/extra.ts");
    await until(() => entered && h.state("T1") === "ready", "T1 ready, its mutex held by the slot release");
    h.runtime.onRouterToolCall(ORCH); // tick A: T1's step queues behind the mutex
    // Tick A took T1's token and started its step (launch-prepare comes after the reservation, before the mutex wait).
    await until(() => prepared("T1", 2), "tick A prepared T1#2");
    await h.runtime.done(PLAN_ID, "M1", ORCH); // tick B, back to back: T2 becomes ready
    await until(() => h.state("T2") === "ready", "T2 ready");
    const promoted = need(
      (await h.events()).find((e) => e.type === "task-transition" && e.taskId === "T2" && e.to === "ready"),
      "T2 promotion event",
    ).seq;
    // A tick's launch decision over a ledger where T2 is ready: a reservation for T2 would be observed in that same turn.
    await until(() => sched("launch-gate").some((o) => Array.isArray(o.detail.ready) && o.ledgerSeq >= promoted), "a tick decided with T2 ready");
    expect(prepared("T2", 1)).toBe(false);
    expect(h.launcher.runOf("T2", 1)).toBeUndefined();
    hold.resolve();
    await h.runOf("T1", 2);
    expect(h.launcher.runOf("T2", 1)).toBeUndefined();
    const races = (await h.counters()).filter((c) => c.key === "launch-skipped" && c.labels.reason === "capacity-race");
    expect(races).toEqual([]);
  });

  it("QA-3.1-7 / QA-3.1-19: one active plan per process: approving a second plan is E_PLAN_STATE; a second running plan attaches passively (inbox item, one wake) and can still be paused", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    const second = (planId: string, status: LedgerV1["status"]): LedgerV1 => {
      const d2 = planOf([task("T9")]);
      d2.planId = planId;
      d2.status = status;
      return d2;
    };
    for (const [id, status] of [["plan-two", "awaiting-approval"], ["plan-three", "running"]] as const) {
      const w = await h.store.create(second(id, status), h.deps.holder(ORCH));
      await w.close();
    }
    await expect(h.runtime.approve("plan-two", ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    // QA-3.1-19: the refused plan is attached passively, so pause (the escape hatch) reaches it instead of E_PLAN_STATE.
    await h.runtime.pause("plan-three", ORCH);
    expect((await h.store.read("plan-three")).status).toBe("paused");
    for (const id of ["plan-two", "plan-three"]) {
      const l = await h.store.read(id);
      expect(l.inbox.filter((i) => i.severity === "blocking" && i.text.includes(`plan ${PLAN_ID} is already running`))).toHaveLength(1);
    }
    expect((await h.store.read("plan-two")).status).toBe("awaiting-approval");
    expect(h.hosts.keys().filter((k) => k === `plan-refused:plan-three:${PLAN_ID}`)).toHaveLength(1);
    // Never activated, pinned or ticked: one pin (plan one), one launch (T1), and T9 is not launched.
    expect(h.pins).toEqual([ORCH]);
    h.runtime.onRouterToolCall(ORCH);
    await h.quiet(); // the tick the router call started (if any) ended
    expect(h.launcher.runs).toHaveLength(1);
  });

  const storedPlan = async (h: Harness, planId: string, status: LedgerV1["status"]): Promise<void> => {
    const d2 = planOf([task("T9")]);
    d2.planId = planId;
    d2.status = status;
    const w = await h.store.create(d2, h.deps.holder(ORCH));
    await w.close();
  };

  it("QA-3.1-18: two concurrent approves never both start: the activation reservation is taken before the first await", async () => {
    const h = await mk(planOf([task("T1")]));
    await storedPlan(h, "plan-a", "awaiting-approval");
    await storedPlan(h, "plan-b", "awaiting-approval");
    const results = await Promise.allSettled([h.runtime.approve("plan-a", ORCH), h.runtime.approve("plan-b", ORCH)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = need(results.find((r): r is PromiseRejectedResult => r.status === "rejected"), "refused approve");
    expect(refused.reason).toMatchObject({ code: "E_PLAN_STATE" });
    const statuses = [(await h.store.read("plan-a")).status, (await h.store.read("plan-b")).status].sort();
    expect(statuses).toEqual(["awaiting-approval", "running"]);
    expect(h.pins).toEqual([ORCH]);
  });

  it("QA-3.1-19: start() prefers a running plan over a paused one; the paused one attaches passively (woken once) and keeps abort, answer, status and gc", async () => {
    const h = await mk(planOf([task("T1")]));
    await storedPlan(h, "plan-a", "paused");
    await storedPlan(h, "plan-b", "running");
    await h.runtime.start();
    expect(h.pins).toEqual([ORCH]);
    await h.runOf("T9", 1); // plan-b (running) is the active plan, although plan-a sorts first by id
    const refusal = (await h.store.read("plan-a")).inbox.filter((i) => i.text.includes("plan plan-b is already running"));
    expect(refusal).toHaveLength(1);
    expect((await h.store.read("plan-b")).inbox).toEqual([]);
    await expect(h.runtime.status("plan-a", ORCH)).resolves.toContain("Plan plan-a [paused]");
    await expect(h.runtime.status("plan-a", ORCH)).resolves.toContain("Refused: another plan holds this process's active slot");
    await expect(h.runtime.status("plan-b", ORCH)).resolves.not.toContain("Refused:");
    expect(h.hosts.keys().filter((k) => k === "plan-refused:plan-a:plan-b")).toHaveLength(1);
    // A resume would make it a second active plan: refused; an answer reaches it.
    await expect(h.runtime.resume("plan-a", ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    await h.runtime.answer("plan-a", need(refusal[0], "refusal item").id, "ok", ORCH);
    // gc keeps the refused plan's slots until it is aborted.
    await h.runtime.gc();
    const isDone = need(h.slots.gcPredicate, "gc predicate");
    await expect(isDone("plan-a")).resolves.toBe(false);
    await h.runtime.abort("plan-a", ORCH);
    expect((await h.store.read("plan-a")).status).toBe("aborted");
    await expect(isDone("plan-a")).resolves.toBe(true);
    expect(h.launcher.runs).toHaveLength(1);
  });

  it("QA-3.1-11 / QA-3.1-22: a RouteResolver error is uncounted and retried by the backoff tick (never a broken tick, status or ready); five failing rounds raise one item", async () => {
    const h = await mk(planOf([task("T1"), task("T2")], { config: { maxAttempts: 1 } }));
    let failing = true;
    h.deps.routes = {
      route: (t) => {
        if (t.id === "T2" && failing) throw new Error("no model for T2");
        return routes.route(t);
      },
    };
    const routeSkips = async (): Promise<number> =>
      (await h.counters()).filter((c) => c.key === "launch-skipped" && c.labels.reason === "route" && c.labels.taskId === "T2").length;
    // Backoff arms (the ledger heartbeat timer is hours long and never counted here).
    const arms: number[] = [];
    const setTimer = h.clock.setTimer.bind(h.clock);
    h.clock.setTimer = (ms, fn) => {
      if (ms <= 60_000) arms.push(ms);
      return setTimer(ms, fn);
    };
    await h.begin();
    // Right after compile the first tick may not have promoted T1/T2 to ready yet: status and ready only must not throw.
    await expect(h.runtime.status(PLAN_ID, ORCH)).resolves.toContain(`Plan ${PLAN_ID}`);
    await expect(h.runtime.ready(PLAN_ID)).resolves.toMatchObject({ manual: [] });
    const r1 = await h.running("T1", 1, "ses-c1");
    r1.complete("Done.");
    await untilEnqueued(h, "T1");
    await until(async () => (await routeSkips()) >= 1, "route skip counted");
    // T2 is ready now: the board lists it as unroutable with the resolver's message (QA-3.1-11), and ready() still answers.
    expect(h.state("T2")).toBe("ready");
    await expect(h.runtime.status(PLAN_ID, ORCH)).resolves.toContain("T2 unroutable - no model for T2");
    await expect(h.runtime.ready(PLAN_ID)).resolves.toMatchObject({ launchable: [], manual: [] });
    // Round 1 (the first tick) armed the backoff once; the ticks behind it inside the round armed nothing more. Nothing
    // was journaled for T2 and nothing counted.
    expect(arms).toHaveLength(1);
    expect(h.task("T2").attempts).toEqual([]);
    expect(h.state("T2")).toBe("ready");
    expect(await counted(h, "launch-failed", "L1")).toBe(false);
    for (let round = 2; round <= 5; round++) {
      expect(h.parts().policy.raised).toEqual([]);
      h.clock.advance(60_000);
      await until(() => arms.length === round, `round ${round} re-armed the backoff`);
    }
    await until(() => h.parts().policy.raised.length === 1, "one route-streak item");
    expect(h.parts().policy.raised[0]).toMatchObject({ kind: "failure", severity: "blocking", taskId: "T2" });
    expect(h.parts().policy.raised[0]?.text).toContain("no model for T2");
    h.clock.advance(60_000);
    await until(() => arms.length === 6, "round 6 re-armed the backoff");
    await h.settled();
    expect(h.parts().policy.raised).toHaveLength(1);
    expect(h.task("T2").attempts).toEqual([]);
    // The resolver recovers: the next backoff tick launches T2's FIRST attempt (no attempt was burnt).
    failing = false;
    h.clock.advance(60_000);
    await h.runOf("T2", 1);
    expect(h.parts().policy.counted.filter((c) => c.n !== 1 || c.outcome !== "succeeded")).toEqual([]);
  });

  it("QA-3.1-12: a row 4b batch that writes nothing frees the fresh slot and its leases", async () => {
    const h = await mk(planOf([task("T1", { route: { line: "task: do it", role: "implementer", tier: "fast", pin: false } })]));
    h.slots.onAcquire = () => {
      h.slots.onAcquire = null;
      void h.parts().writer.append([{ type: "status-changed", from: "running", to: "paused", reason: "user-pause" }]);
    };
    await h.begin();
    await until(() => h.slots.released.length === 1, "fresh slot released");
    expect(h.slots.released).toEqual(["slot-1"]);
    expect(h.task("T1").attempts).toEqual([]);
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it("QA-3.1-12: a throwing lease registry frees the fresh slot and skips the launch", async () => {
    const h = await mk(planOf([task("T1")]));
    h.registry.acquireWrite = () => {
      throw new Error("registry down");
    };
    await h.begin();
    await until(() => h.slots.released.length === 1, "fresh slot released");
    expect(h.slots.released).toEqual(["slot-1"]);
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.state("T1")).toBe("ready");
  });

  it("QA-3.1-14: a slow slot acquire does not hold the tick: another task fails, retries and relaunches meanwhile", async () => {
    const h = await mk(planOf([task("T1"), task("T2")]));
    const hold = deferred<void>();
    const acquire = h.slots.acquire.bind(h.slots);
    h.slots.acquire = async (planId, owner, base) => {
      if (owner.endsWith(":T1")) await hold.promise;
      return acquire(planId, owner, base);
    };
    await h.begin();
    const run = await h.running("T2", 1, "ses-c2");
    run.end({ kind: "failed", childSessionID: "ses-c2", error: { type: "provider.internal", status: 500, message: "boom" }, endedAt: h.clock.iso() });
    await h.runOf("T2", 2);
    expect(h.launcher.runOf("T1", 1)).toBeUndefined();
    hold.resolve();
    await h.runOf("T1", 1);
  });

  it("nit 7: launch-failed counts L16 (superseded cancel), L13 (runner error), L14 (unrequested interrupt) and L17 (dispose)", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    // "threw" leaves the double's completion open, so the relaunch cancels it as superseded (R4): L16.
    (await h.runOf("T1", 1)).confirm({ kind: "unconfirmed", reason: "threw", error: null });
    const r2 = await h.running("T1", 2, "ses-c2");
    r2.end({ kind: "lost", childSessionID: "ses-c2", reason: "runner-error", endedAt: h.clock.iso() });
    const r3 = await h.running("T1", 3, "ses-c3");
    r3.end({ kind: "lost", childSessionID: "ses-c3", reason: "unrequested-interrupt", endedAt: h.clock.iso() });
    const r4 = await h.running("T1", 4, "ses-c4");
    for (const row of ["L6", "L16", "L13", "L14"]) {
      await until(() => counted(h, "launch-failed", row), `launch-failed ${row}`);
    }
    // QA-3.1-25: a real dispose. The launcher aborts the live child only after the runtime marked the plan disposed, so
    // L17 is counted by dispose itself for each live launch (once), never by the end that follows.
    h.launcher.abortOnDispose = true;
    await h.runtime.dispose();
    expect(r4.settled).toBe(true);
    const l17 = (await h.counters()).filter((c) => c.key === "launch-failed" && c.labels.row === "L17");
    expect(l17).toHaveLength(1);
    expect(h.ledger().status).toBe("running");
  });

  it("QA-3.1-8: a step event's adapter stepKey wins over the runtime's own step counter, which stays the fallback", async () => {
    const seen: string[] = [];
    const h = await mk(planOf([task("T1")]));
    h.deps.capacity = (o) => {
      const c = createCapacityController(o);
      const onSignal = c.onSignal.bind(c);
      c.onSignal = (s) => {
        seen.push(`${s.source}:${s.stepKey}`);
        return onSignal(s);
      };
      return c;
    };
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    const E500 = { type: "provider.internal", status: 500, message: "x" };
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    const keyedStep = { type: "step.failed" as const, sessionID: "ses-x", error: E500, at: h.clock.iso(), stepKey: "adapter-7" };
    h.runtime.onHostEvent(keyedStep);
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-x", error: E500, at: h.clock.iso() });
    const keyedEnd = { type: "execution.failed" as const, sessionID: "ses-x", error: E500, at: h.clock.iso(), stepKey: "adapter-8" };
    h.runtime.onHostEvent(keyedEnd);
    expect(seen).toEqual(["step-failed:adapter-7", "step-failed:ses-x:1", "execution-failed:adapter-8"]);
  });

  it("QA-3.1-15: the orchestrator is unpinned when its plan completes", async () => {
    const h = await mk(
      planOf([task("M1", { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } })], {
        gate: "passed",
      }),
    );
    await h.begin();
    expect(h.pins).toEqual([ORCH]);
    await h.runtime.done(PLAN_ID, "M1", ORCH);
    await until(() => h.ledger().status === "completed", "plan completed");
    await until(() => h.unpins.length === 1, "orchestrator unpinned");
    expect(h.unpins).toEqual([ORCH]);
  });
});

describe("late child end synthesized from host events", () => {
  /** The launch completion settles as 'interrupted' (ignored by the runtime) while the child session keeps running. */
  const detach = async (h: Harness, sessionID: string): Promise<RunDouble> => {
    const run = await h.running("T1", 1, sessionID);
    run.end({ kind: "interrupted", childSessionID: sessionID, reason: "dispose", endedAt: h.clock.iso() });
    // QA-4.2-41: the launch completion settled, so no tracked work waits for the child; its end was processed.
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    return run;
  };
  const hostEvent = (h: Harness, type: "execution.completed" | "execution.interrupted", sessionID: string): void =>
    h.runtime.onHostEvent({ type, sessionID, at: h.clock.iso() });

  it("execution.completed takes the child's last assistant message as its result and the task moves on to verified", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await detach(h, "ses-c1");
    h.hosts.contexts.set("ses-c1", {
      messages: [
        { role: "assistant", text: "Done. Implemented it.", outcome: null },
        { role: "assistant", text: null, outcome: null },
        { role: "user", text: "thanks", outcome: null },
      ],
    });
    hostEvent(h, "execution.completed", "ses-c1");
    await untilEnqueued(h, "T1");
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "pass" });
  });

  it("the last assistant message decides how the result is classified", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await detach(h, "ses-c1");
    h.hosts.contexts.set("ses-c1", { messages: [{ role: "assistant", text: "NEED CONTEXT: which API?", outcome: null }] });
    hostEvent(h, "execution.completed", "ses-c1");
    await until(() => h.state("T1") === "parked", "T1 parked");
    expect(h.parts().policy.parks).toEqual([{ taskId: "T1", cause: "ambiguity", text: "NEED CONTEXT: which API?" }]);
  });

  it("an unreadable child context is logged and the result counts as an empty ordinary completion", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await detach(h, "ses-c1");
    h.hosts.context = async () => {
      throw new Error("session gone");
    };
    hostEvent(h, "execution.completed", "ses-c1");
    await untilEnqueued(h, "T1");
    expect(h.logs.some((l) => l.startsWith("warn: child context read failed") && l.includes("session gone"))).toBe(true);
  });

  it("execution.failed with an ordinary error fails the attempt; with a capacity error it is uncounted", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await detach(h, "ses-c1");
    h.runtime.onHostEvent({
      type: "execution.failed",
      sessionID: "ses-c1",
      error: { type: "provider.internal", status: 500, message: "boom" },
      at: h.clock.iso(),
    });
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "failed", context: "provider.internal: boom" });

    await h.running("T1", 2, "ses-c2").then((run) => run.end({ kind: "interrupted", childSessionID: "ses-c2", reason: "dispose", endedAt: h.clock.iso() }));
    await h.runtime.settled();
    h.runtime.onHostEvent({ type: "execution.failed", sessionID: "ses-c2", error: ERR_RATE_LIMIT, at: h.clock.iso() });
    await h.runOf("T1", 3);
    const a2 = need(h.task("T1").attempts[1], "attempt 2");
    expect(a2.outcome).toBe("capacity");
    expect(countsTowardMaxAttempts(a2)).toBe(false);
  });

  it("execution.interrupted loses the running attempt without counting it", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await detach(h, "ses-c1");
    hostEvent(h, "execution.interrupted", "ses-c1");
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(h.parts().policy.counted).toEqual([]);
  });

  it("a terminal event for a child whose launch is still pending is left to the launcher", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    hostEvent(h, "execution.completed", "ses-c1");
    hostEvent(h, "execution.completed", "ses-unrelated");
    await h.quiet(); // a late-child-end step either event started would have ended
    expect(h.state("T1")).toBe("running");
    expect(h.launcher.runs).toHaveLength(1);
  });

  it("events of other kinds for the child do nothing and the orchestrator's own events flip the idle flag", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await detach(h, "ses-c1");
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "step.started", sessionID: ORCH, providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    h.runtime.onHostEvent({ type: "execution.failed", sessionID: ORCH, error: { type: "provider.internal", status: 500, message: "x" }, at: h.clock.iso() });
    // QA-4.2-41: `detach` settled the launch, so no tracked work waits for the child; the events were processed.
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
  });
});

describe("capacity, metric, dispose and restart failure paths", () => {
  const manualOnly = (id: TaskId): TaskNode =>
    task(id, { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } });
  const logged = (h: Harness, prefix: string, text: string): boolean => h.logs.some((l) => l.startsWith(prefix) && l.includes(text));

  it("a capacity token that cannot be taken at launch skips the task as 'capacity-race' before any slot is taken", async () => {
    const h = await mk(planOf([task("T1")]));
    h.deps.capacity = (o) => {
      const c = createCapacityController(o);
      c.acquire = () => {
        throw new ExecutorError("E_CAPACITY", "no token");
      };
      return c;
    };
    await h.begin();
    await until(async () => (await h.counters()).some((c) => c.key === "launch-skipped" && c.labels.reason === "capacity-race"), "capacity-race counter");
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.log.some((l) => l.startsWith("slots.acquire"))).toBe(false);
    expect(h.state("T1")).toBe("ready");
  });

  it("adopting a late child when no capacity token can be forced refuses it with E_CAPACITY and keeps the task ready", async () => {
    const h = await mk(planOf([task("T1")]));
    h.deps.capacity = (o) => {
      const c = createCapacityController(o);
      const acquire = c.acquire.bind(c);
      c.acquire = (provider, heavy, taskId, attempt, opts) => {
        if (opts?.force === true) throw new Error("capacity exhausted");
        return acquire(provider, heavy, taskId, attempt, opts);
      };
      return c;
    };
    await h.begin();
    const run = await h.runOf("T1", 1);
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    run.confirm({ kind: "unconfirmed", reason: "timeout", error: null });
    await until(() => h.state("T1") === "ready", "T1 back to ready");
    expect(await run.hooks.onLateChild("ses-late")).toBe("adopt");
    await expect(run.hooks.onChildCreated("ses-late")).rejects.toMatchObject({ code: "E_CAPACITY" });
    expect(h.state("T1")).toBe("ready");
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost", childSessionID: null });
  });

  it("capacity errors never escape: a failing signal feed is logged and stops no retry, a failing release is a warning", async () => {
    const h = await mk(planOf([task("T1")]));
    h.deps.capacity = (o) => {
      const c = createCapacityController(o);
      c.release = () => {
        throw new Error("release boom");
      };
      c.onSignal = () => {
        throw new Error("signal boom");
      };
      return c;
    };
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "s1", error: ERR_RATE_LIMIT })).toEqual({ stop: false });
    expect(logged(h, "error: retry hook failed", "signal boom")).toBe(true);
    h.runtime.onHostEvent({ type: "retry", sessionID: "ses-c1", stepKey: "s1", source: "scheduled", error: ERR_RATE_LIMIT, at: h.clock.iso() });
    expect(logged(h, "error: host event handling failed", "signal boom")).toBe(true);

    run.complete("Done.");
    await untilEnqueued(h, "T1");
    expect(logged(h, "warn: capacity release failed", "release boom")).toBe(true);
  });

  it("each new step of a session is a new step key: only the first rate-limit signal of a step decreases capacity", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    const at = h.clock.iso();
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-x", error: ERR_RATE_LIMIT, at });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-x", error: ERR_RATE_LIMIT, at }); // same step: no second decrease
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-x", error: ERR_RATE_LIMIT, at });
    await h.settled();
    const decreases = (await h.metrics()).filter((m) => m.name === "capacity" && m.change === "decrease");
    expect(decreases).toHaveLength(2);
  });

  it("QA-3.1-27: a step that ended (step.ended) closes the fallback step: the next step.started opens a new step key", async () => {
    const seen: string[] = [];
    const h = await mk(planOf([manualOnly("M1")]));
    h.deps.capacity = (o) => {
      const c = createCapacityController(o);
      const onSignal = c.onSignal.bind(c);
      c.onSignal = (s) => {
        seen.push(`${s.source}:${s.stepKey}`);
        return onSignal(s);
      };
      return c;
    };
    await h.begin();
    const at = h.clock.iso();
    const E500 = { type: "provider.internal", status: 500, message: "x" };
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at });
    h.runtime.onHostEvent({ type: "step.ended", sessionID: "ses-x", at });
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-x", error: E500, at });
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-x", error: E500, at });
    expect(seen).toEqual(["step-failed:ses-x:2", "step-failed:ses-x:3"]);
    await h.settled();
  });

  it("a metric that cannot be journaled is a warning, and the metrics after it still land", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    await h.settled();
    const w = h.parts().writer;
    const append = w.append.bind(w);
    w.append = async (b) => {
      if (typeof b !== "function" && JSON.stringify(b).includes('"key":"lost-metric"')) throw new Error("disk full");
      return append(b);
    };
    h.runtime.recordMetric(PLAN_ID, { name: "counter", key: "lost-metric", value: 1, labels: {} });
    h.runtime.recordMetric(PLAN_ID, { name: "counter", key: "kept-metric", value: 1, labels: {} });
    await h.settled();
    expect(logged(h, "warn: metric append failed", "disk full")).toBe(true);
    const keys = (await h.counters()).map((c) => c.key);
    expect(keys).toContain("kept-metric");
    expect(keys).not.toContain("lost-metric");
  });

  it("dispose logs a launcher that fails to dispose and a plan that fails to close, and still detaches the plan", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    h.launcher.dispose = async () => {
      throw new Error("launcher boom");
    };
    const w = h.parts().writer;
    const close = w.close.bind(w);
    w.close = async () => {
      await close();
      throw new Error("close boom");
    };
    await h.runtime.dispose();
    expect(logged(h, "warn: launcher dispose failed", "launcher boom")).toBe(true);
    expect(logged(h, "warn: plan close failed", "close boom")).toBe(true);
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(h.unpins).toEqual([ORCH]);
  });

  it("a lease rebuild item that cannot be raised is a warning and the plan still attaches", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const release = h.registry.releaseTask.bind(h.registry);
    h.registry.releaseTask = (ref: string): void => {
      release(ref);
      h.registry.plant("src/T1.ts", "ses-foreign", null);
    };
    const collaborators = h.deps.collaborators;
    h.deps.collaborators = (i) => {
      const c = collaborators(i);
      c.policy.raise = async () => {
        throw new Error("inbox down");
      };
      return c;
    };
    await h.restart();
    expect(logged(h, "warn: lease rebuild inbox failed", "inbox down")).toBe(true);
    expect(h.runtime.planLine(ORCH)).toContain(`plan ${PLAN_ID}:`);
  });

  it("a tick before a failed wake's retry is due re-arms instead of sending early", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    h.hosts.failures = 1;
    await h.begin();
    await until(() => h.hosts.attempted.length === 1, "first attempt");
    await h.settled();
    h.clock.advance(500);
    h.runtime.onRouterToolCall(ORCH);
    await h.settled();
    expect(h.hosts.attempted).toEqual(["stale-context:boot:1"]);

    h.clock.advance(500);
    await until(() => h.hosts.attempted.length === 2, "retry when due");
    expect(h.hosts.keys()).toEqual(["stale-context:boot:1#2"]);
  });

  it("start attaches only running or paused plans that are not attached yet", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    const parts = h.parts();
    await h.runtime.start();
    expect(h.parts()).toBe(parts);
    expect(h.pins).toEqual([ORCH]);

    await h.runtime.abort(PLAN_ID, ORCH);
    await h.restart();
    expect(h.parts()).toBe(parts); // the aborted plan was not attached again
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(h.runtime.manualReady(ORCH)).toEqual([]);
  });

  it("start collects a finished plan whose pool still lists a slot, though no action opens it again", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    await h.runtime.abort(PLAN_ID, ORCH);
    await h.settled();
    await h.runtime.dispose();
    // What the abort's collection could not remove (the process ended, or Windows held the folder): slot-1 is still there.
    h.slots.records.set("slot-1", {
      schema: 1, slot: "slot-1", path: slotPathOf("slot-1"), kind: "task", planId: PLAN_ID, repoKey: "repo-key", state: "retired",
      owner: null, commit: SHA, managers: [], manifests: {}, createdAt: T0, updatedAt: T0, removing: true,
    });
    const parts = h.parts();
    const gc = vi.spyOn(h.slots, "gc");
    h.runtime = createExecutorRuntime(h.deps);
    await h.runtime.start();
    await until(() => gc.mock.calls.length > 0, "the finished plan's collection");
    await h.settled();
    expect(gc).toHaveBeenCalledTimes(1);
    const isDone = need(gc.mock.calls[0]?.[0], "the collection's predicate");
    expect(await isDone(PLAN_ID)).toBe(true);
    expect(await isDone("plan-other")).toBe(false);
    expect(h.parts()).not.toBe(parts); // attached (as the manual gc attaches it), never activated
    expect(h.ledger().status).toBe("aborted");
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(h.logs.filter((l) => l.includes("not collected at start"))).toEqual([]);
  });

  it("manualReady lists only the plans of the asking session", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    await until(() => h.runtime.manualReady(ORCH).length === 1, "M1 ready");
    expect(h.runtime.manualReady("ses-other")).toEqual([]);
  });
});

describe("qa gates, own-path leases and abort leftovers", () => {
  const qaTask = (patch: Partial<TaskNode> = {}): TaskNode =>
    task("Q1", { kind: "qa", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] }, ...patch });

  it("a qa launch that is lost puts the phase gate back to awaiting-qa (G2)", async () => {
    const h = await mk(planOf([qaTask()], { gate: "awaiting-qa" }));
    await h.begin();
    const run = await h.runOf("Q1", 1);
    expect(h.ledger().phases[0]?.gate).toBe("qa-running");
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    run.confirm({ kind: "unconfirmed", reason: "timeout", error: null });
    await until(() => h.state("Q1") === "ready", "Q1 back to ready");
    expect(h.ledger().phases[0]?.gate).toBe("awaiting-qa");
    expect(h.task("Q1").attempts[0]?.outcome).toBe("lost");
  });

  it("a qa child that is lost while running puts the gate back to awaiting-qa", async () => {
    const h = await mk(planOf([qaTask()], { gate: "awaiting-qa" }));
    await h.begin();
    const run = await h.running("Q1", 1, "ses-q1");
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    run.end({ kind: "lost", childSessionID: "ses-q1", reason: "restart", endedAt: h.clock.iso() });
    await until(() => h.state("Q1") === "ready", "Q1 back to ready");
    expect(h.ledger().phases[0]?.gate).toBe("awaiting-qa");
  });

  it("a qa task with a malformed route line fails at prep (row 4b) and leaves the gate awaiting-qa", async () => {
    const h = await mk(
      planOf([qaTask({ route: { line: "task: do it", role: "implementer", tier: "fast", pin: false } })], {
        gate: "awaiting-qa",
        config: { maxAttempts: 1 },
      }),
    );
    await h.begin();
    await until(() => h.state("Q1") === "parked", "Q1 parked");
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.task("Q1").attempts[0]?.outcome).toBe("failed");
    expect(h.ledger().phases[0]?.gate).toBe("awaiting-qa");
    const gates = (await h.events()).flatMap((e) => (e.type === "gate-changed" ? [`${e.from}>${e.to}:${e.trigger}`] : []));
    expect(gates).toEqual(["awaiting-qa>qa-running:qa-dispatched", "qa-running>awaiting-qa:qa-requeued"]);
  });

  it("R6: a lease request for a path the task already holds itself is unresolvable", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("NEED MORE: lease src/T1.ts\nagain");
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "failed", context: "lease-unresolvable: NEED MORE: lease src/T1.ts" });
    expect(h.task("T1").footprint.writes).toEqual(["src/T1.ts"]);
  });

  it("abort frees the slots of a verified task and of a ready task with no live child, cancelling no launch", async () => {
    const h = await mk(planOf([task("T1"), task("T2")]));
    await h.begin();
    const r2 = await h.runOf("T2", 1);
    await toVerified(h, "T1");
    const slot1 = need(h.task("T1").slot, "T1 slot");
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    r2.end({ kind: "lost", childSessionID: null, reason: "restart", endedAt: h.clock.iso() });
    await until(() => h.state("T2") === "ready", "T2 ready");
    const slot2 = need(h.task("T2").slot, "T2 slot");
    expect(h.slots.released).toEqual([]);

    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("aborted");
    expect(h.state("T1")).toBe("cancelled");
    expect(h.state("T2")).toBe("cancelled");
    expect(h.task("T1").slot).toBeNull();
    expect(h.task("T2").slot).toBeNull();
    expect([...h.slots.released].sort()).toEqual([slot1, slot2].sort());
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
    expect(h.registry.heldBy("plan-one:T2")).toEqual([]);
    expect(h.log.some((l) => l.startsWith("launcher.cancel"))).toBe(false);
  });
});

describe("small rules: end clamping, model labels, lease path normalization", () => {
  it("an end reported before the attempt started is clamped to the start (A2-6)", async () => {
    const h = await mk(planOf([task("T1")]));
    h.clock.advance(5000);
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.end({ kind: "failed", childSessionID: "ses-c1", error: { type: "provider.internal", status: 500, message: "boom" }, endedAt: T0 });
    await h.runOf("T1", 2);
    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(Date.parse(a1.startedAt)).toBe(Date.parse(T0) + 5000);
    expect(a1.endedAt).toBe(a1.startedAt);
  });

  it("the launch metric names the model variant when the route has one", async () => {
    const h = await mk(planOf([task("T1")]));
    h.deps.routes = {
      route: (t) => ({ ...routes.route(t), model: { providerID: PROVIDER, modelID: "model-1", variant: "high" } }),
    };
    await h.begin();
    await h.runOf("T1", 1);
    await until(async () => (await h.metrics()).some((m) => m.name === "launch"), "launch metric");
    expect((await h.metrics()).find((m) => m.name === "launch")).toMatchObject({ model: `${PROVIDER}/model-1#high` });
  });

  it("a lease request path is normalized: backticks, a leading ./ and a trailing / are dropped", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("NEED MORE: lease `./src/extra.ts/`\nplease");
    await h.runOf("T1", 2);
    expect(h.task("T1").footprint.writes).toEqual(["src/T1.ts", "src/extra.ts"]);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "interrupted" });
  });

  it.each([["src/../secret.ts"], ["./"], ["src//x.ts"]])("a lease request for %j is not a legal path and is unresolvable", async (path) => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete(`NEED MORE: lease ${path}`);
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "failed", context: `lease-unresolvable: NEED MORE: lease ${path}` });
    expect(h.task("T1").footprint.writes).toEqual(["src/T1.ts"]);
  });
});

describe("branch top-up: error text, phase-less tasks, launch races", () => {
  const malformed = { line: "task: do it", role: "implementer", tier: "fast", pin: false } as const;

  it("a thrown string is logged as that text", async () => {
    const h = await mk(planOf([task("T1")]));
    h.registry.acquireWrite = () => {
      throw "registry offline";
    };
    await h.begin();
    await until(() => h.logs.some((l) => l.startsWith("error: launch step failed")), "launch step failure logged");
    expect(h.logs.find((l) => l.startsWith("error: launch step failed"))).toBe('error: launch step failed "registry offline"');
    expect(h.state("T1")).toBe("ready");
  });

  it("a thrown non-Error object is logged as its JSON", async () => {
    const h = await mk(planOf([task("T1", { footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } })]));
    h.git.dirty = () => false;
    h.slots.release = async () => {
      throw { reason: "pool busy" };
    };
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Nothing to change.");
    await until(() => h.logs.some((l) => l.startsWith("warn: slot release failed")), "slot release warning");
    expect(h.logs.find((l) => l.startsWith("warn: slot release failed"))).toBe(`warn: slot release failed ${JSON.stringify(JSON.stringify({ reason: "pool busy" }))}`);
    expect(h.state("T1")).toBe("done");
  });

  it("a task outside any phase is never fed to the breaker: its counted failure is not recorded with the policy", async () => {
    const h = await mk(planOf([task("T1", { phase: null })]));
    h.verifier.queue.push({ verdict: "fail", findings: "lint failed" });
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    const second = await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "fail", context: "lint failed" });
    expect(h.parts().policy.counted).toEqual([]);
    expect(second.req.prompt).toContain("lint failed");
  });

  it("a task that leaves ready while its slot is being reset is not launched (step 4 re-check) and the step frees what it took", async () => {
    const h = await mk(planOf([task("T1")]));
    let moved: Promise<unknown> | null = null;
    h.slots.onAcquire = () => {
      h.slots.onAcquire = null;
      moved = h.parts().writer.append([tr("T1", "ready", "blocked", "dep-reverted")]);
    };
    const reset = h.slots.reset.bind(h.slots);
    h.slots.reset = async (slot: string, commit: string): Promise<void> => {
      if (moved !== null) await moved;
      await reset(slot, commit);
    };
    await h.begin();
    await until(() => h.slots.released.length === 1, "slot released by the abandoned step");
    expect(h.state("T1")).toBe("blocked");
    expect(h.task("T1").attempts).toEqual([]);
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
  });

  it("a task that leaves ready while the prompt is prepared makes row 4 write nothing; the step frees what it took", async () => {
    const h = await mk(planOf([task("T1")]));
    const run = h.git.run.bind(h.git);
    let once = true;
    h.git.run = async (args: readonly string[], o: ProcOpts): Promise<ProcessResult> => {
      if (once && args[0] === "worktree") {
        once = false;
        await h.parts().writer.append([tr("T1", "ready", "blocked", "dep-reverted")]);
      }
      return run(args, o);
    };
    await h.begin();
    await until(() => h.slots.released.length === 1, "slot released by the abandoned step");
    expect(h.state("T1")).toBe("blocked");
    expect(h.task("T1").attempts).toEqual([]);
    expect(h.launcher.runs).toHaveLength(0);
  });

  it("row 4b with the launch gate closed meanwhile journals the failed attempt without a call id", async () => {
    const h = await mk(planOf([task("T1", { route: malformed })], { config: { maxAttempts: 1 } }));
    h.slots.onAcquire = () => {
      h.slots.onAcquire = null;
      h.launcher.gateValue = staleGate("stale-context:boot:1");
    };
    await h.begin();
    await until(() => h.state("T1") === "parked", "T1 parked");
    expect(h.task("T1").attempts[0]).toMatchObject({ n: 1, outcome: "failed", callID: null });
    expect(h.launcher.runs).toHaveLength(0);
  });

  it("row 4b writes nothing when the task left ready during the prep: no attempt, nothing counted or parked", async () => {
    const h = await mk(planOf([task("T1", { route: malformed })], { config: { maxAttempts: 1 } }));
    const run = h.git.run.bind(h.git);
    let once = true;
    h.git.run = async (args: readonly string[], o: ProcOpts): Promise<ProcessResult> => {
      if (once && args[0] === "worktree") {
        once = false;
        await h.parts().writer.append([tr("T1", "ready", "blocked", "dep-reverted")]);
      }
      return run(args, o);
    };
    await h.begin();
    await until(async () => (await h.counters()).some((c) => c.key === "launch-failed" && c.labels.row === "L1"), "launch-failed L1");
    expect(h.state("T1")).toBe("blocked");
    expect(h.task("T1").attempts).toEqual([]);
    expect(h.parts().policy.counted).toEqual([]);
    expect(h.parts().policy.parks).toEqual([]);
  });
});

describe("branch top-up: late children, ends, streaks, lease footprints", () => {
  it("the late-child hook refuses while the attempt is still open, and after the runtime is disposed", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    expect(await run.hooks.onLateChild("ses-early")).toBe("refuse"); // nothing was lost yet
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    run.confirm({ kind: "unconfirmed", reason: "timeout", error: null });
    await until(() => h.state("T1") === "ready", "T1 back to ready");
    expect(await run.hooks.onLateChild("ses-late")).toBe("adopt");

    await h.runtime.dispose();
    expect(await run.hooks.onLateChild("ses-late")).toBe("refuse");
    await expect(run.hooks.onChildCreated("ses-late")).rejects.toThrow();
    expect(h.state("T1")).toBe("ready");
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost", childSessionID: null });
  });

  it("adopting a late qa child re-opens the qa gate (G1) with the adoption, and the report then finishes the task", async () => {
    const qa = task("Q1", { kind: "qa", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } });
    const h = await mk(planOf([qa], { gate: "awaiting-qa" }));
    await h.runtime.start();
    await h.begin();
    const run = await h.runOf("Q1", 1);
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    run.confirm({ kind: "unconfirmed", reason: "timeout", error: null });
    await until(() => h.state("Q1") === "ready", "Q1 back to ready");
    expect(h.ledger().phases[0]?.gate).toBe("awaiting-qa");

    expect(await run.hooks.onLateChild("ses-late")).toBe("adopt");
    await run.hooks.onChildCreated("ses-late");
    expect(h.state("Q1")).toBe("running");
    expect(h.ledger().phases[0]?.gate).toBe("qa-running");
    // The timeout settled the launch completion (lost/unconfirmed, as launch.ts does), so the late child's report comes
    // through the host's events (L12), not through the launch handle.
    expect(run.settled).toBe(true);
    h.hosts.contexts.set("ses-late", { messages: [{ role: "assistant", text: QA_OK_TEXT, outcome: null }] });
    h.hosts.emit({ type: "execution.completed", sessionID: "ses-late", at: h.clock.iso() });
    await until(() => h.parts().qa.results.length === 1, "QaLoop.onQaResult");
    expect(h.state("Q1")).toBe("done");
  });

  it("a 'failed' end of a launch whose child was never journaled is left to the confirmation", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    run.end({ kind: "failed", childSessionID: "ses-ghost", error: { type: "provider.internal", status: 500, message: "boom" }, endedAt: h.clock.iso() });
    await h.quiet(); // the end was processed (the launch stays unconfirmed)
    expect(h.state("T1")).toBe("dispatched");
    expect(h.task("T1").attempts[0]?.outcome).toBeNull();
    expect(h.parts().policy.counted).toEqual([]);
  });

  it("a third lost attempt while the plan is already paused raises nothing and keeps the plan paused", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    for (let n = 1; n <= 2; n++) {
      const run = await h.running("T1", n, `ses-c${n}`);
      run.end({ kind: "lost", childSessionID: `ses-c${n}`, reason: "unrequested-interrupt", endedAt: h.clock.iso() });
      await h.runOf("T1", n + 1);
    }
    const third = await h.running("T1", 3, "ses-c3");
    await h.runtime.pause(PLAN_ID, ORCH);
    third.end({ kind: "lost", childSessionID: "ses-c3", reason: "unrequested-interrupt", endedAt: h.clock.iso() });
    await until(() => h.state("T1") === "ready", "T1 back to ready");
    // QA-4.2-41: every child ended and the paused plan launches none, so the lost end's streak check has run.
    await h.runtime.settled();
    expect(h.ledger().status).toBe("paused");
    expect(h.parts().policy.raised).toEqual([]);
    expect(h.task("T1").attempts.map((a) => a.outcome)).toEqual(["lost", "lost", "lost"]);
    expect((await h.counters()).some((c) => c.key === "lost-streak-pause")).toBe(false);
  });

  it("a lease request for a path the task already declares keeps the footprint and marks it learned only once", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const first = await h.running("T1", 1, "ses-c1");
    h.registry.held.clear(); // the declared path is free again
    first.complete("NEED MORE: lease src/T1.ts");
    const second = await h.running("T1", 2, "ses-c2");
    expect(h.task("T1").footprint.writes).toEqual(["src/T1.ts"]);
    expect(h.task("T1").footprint.sources).toEqual(["path", "learned"]);

    second.complete("NEED MORE: lease src/extra.ts");
    await h.runOf("T1", 3);
    expect(h.task("T1").footprint.writes).toEqual(["src/T1.ts", "src/extra.ts"]);
    expect(h.task("T1").footprint.sources).toEqual(["path", "learned"]);
  });
});

describe("branch top-up: verification racing an abort", () => {
  /** Holds the verifier until `release` is called. */
  const holdVerifier = (h: Harness): { release(): void } => {
    const gate = deferred<void>();
    const verify = h.verifier.verify.bind(h.verifier);
    h.verifier.verify = async (t, slot, a) => {
      await gate.promise;
      return verify(t, slot, a);
    };
    return { release: () => gate.resolve() };
  };

  it("a pass verdict that lands while abort waits for the queue is journaled but not enqueued (latch)", async () => {
    const h = await mk(planOf([task("T1")]));
    const held = holdVerifier(h);
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await until(() => h.state("T1") === "verifying", "T1 verifying");

    const queueAbort = deferred<void>();
    let abortCalled = false;
    h.parts().queue.abort = async () => {
      abortCalled = true;
      await queueAbort.promise;
    };
    const aborting = h.runtime.abort(PLAN_ID, ORCH);
    await until(() => abortCalled, "queue.abort called");
    held.release();
    await until(() => h.state("T1") === "verified", "T1 verified");
    await until(() => h.parts().policy.counted.length === 1, "attempt counted");
    // QA-4.2-41: the child completed and abort waits on the queue outside the tracked work: the verification pipeline
    // (and any enqueue it would make) has run once this settles.
    await h.runtime.settled();
    expect(h.parts().queue.enqueued).toEqual([]);

    queueAbort.resolve();
    await aborting;
    expect(h.state("T1")).toBe("cancelled");
    expect(h.parts().queue.enqueued).toEqual([]);
  });

  it.each([
    ["with changes", true],
    ["without changes", false],
  ] as const)("an abort during the commit step (%s) leaves the cancelled task alone: no verifying, no done", async (_name, dirty) => {
    const noWrites: TaskNode["footprint"] = { writes: [], reads: [], confidence: "explicit", sources: ["path"] };
    const h = await mk(planOf([dirty ? task("T1") : task("T1", { footprint: noWrites })]));
    h.git.dirty = () => dirty;
    const run = h.git.run.bind(h.git);
    let once = true;
    h.git.run = async (args: readonly string[], o: ProcOpts): Promise<ProcessResult> => {
      if (once && args[0] === "status") {
        once = false;
        await h.runtime.abort(PLAN_ID, ORCH);
      }
      return run(args, o);
    };
    await h.begin();
    const child = await h.running("T1", 1, "ses-c1");
    child.complete("Done.");
    await until(() => h.state("T1") === "cancelled", "T1 cancelled");
    // QA-4.2-41: no child is live (it completed), so every tracked step has run before the negative checks.
    await h.runtime.settled();
    expect(h.state("T1")).toBe("cancelled");
    expect(h.verifier.calls).toEqual([]);
    expect(h.parts().queue.enqueued).toEqual([]);
    expect(h.git.calls.some((c) => c.args[0] === "commit")).toBe(dirty);
    const ev = await h.events();
    expect(ev.some((e) => e.type === "task-transition" && (e.to === "verifying" || e.to === "done"))).toBe(false);
  });

  it.each(["pass", "fail"] as const)("a %s verdict that arrives after abort cancelled the task writes nothing", async (verdict) => {
    const h = await mk(planOf([task("T1")]));
    const held = holdVerifier(h);
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await until(() => h.state("T1") === "verifying", "T1 verifying");
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.state("T1")).toBe("cancelled");

    h.verifier.queue.push({ verdict, findings: "late findings" });
    held.release();
    await until(() => h.verifier.calls.length === 1, "verifier answered");
    // QA-4.2-41: no child is live (it completed), so the late verdict's pipeline has run before the negative checks.
    await h.runtime.settled();
    expect(h.state("T1")).toBe("cancelled");
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: null, context: "" });
    expect(h.parts().policy.counted).toEqual([]);
    expect(h.parts().queue.enqueued).toEqual([]);
  });
});

describe("branch top-up: board, manual kinds, abort leftovers, restart, host feeds", () => {
  const noWrites = { writes: [], reads: [], confidence: "explicit", sources: ["path"] } as const;
  const manualOnly = (id: TaskId, kind: "manual" | "preflight" = "manual"): TaskNode =>
    task(id, { kind, verify: "none", footprint: { ...noWrites, writes: [], reads: [], sources: ["path"] } });

  it("the manual-ready state key counts the task's incoming edges", async () => {
    const h = await mk(planOf([task("T1", { state: "done" }), manualOnly("M1")], { edges: [edge("T1", "M1")] }));
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "manual-ready wake");
    expect(h.hosts.keys()).toEqual(["manual-ready:M1:1"]);
  });

  it("a ready preflight task is waited on like a manual one and can be reported done", async () => {
    const h = await mk(planOf([manualOnly("P1", "preflight")]));
    await h.begin();
    await until(() => h.runtime.manualReady(ORCH).length === 1, "P1 ready");
    expect(h.runtime.manualReady(ORCH)).toEqual([{ taskId: "P1", kind: "preflight" }]);
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("  P1 manual (preflight) - waiting for router_plan action=done");
    await h.runtime.done(PLAN_ID, "P1", ORCH);
    expect(h.state("P1")).toBe("done");
  });

  it("ready() of an attached plan lists the launchable tasks the closed gate holds back", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "stale-context wake");
    expect(await h.runtime.ready(PLAN_ID)).toEqual({ launchable: ["T1"], manual: [] });
  });

  it("the board marks a paused phase", async () => {
    const draft = planOf([task("T1")]);
    need(draft.phases[0], "phase").paused = true;
    const h = await mk(draft);
    await h.begin();
    await until(() => h.hosts.keys().includes("phase-paused:p1:none"), "phase-paused wake");
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("Phase p1: gate pending PAUSED - Phase 1");
  });

  it("abort leaves done tasks done and cancels the rest", async () => {
    const h = await mk(planOf([task("T1", { state: "done" }), manualOnly("M1")]));
    await h.begin();
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.state("T1")).toBe("done");
    expect(h.state("M1")).toBe("cancelled");
    const cancels = (await h.events()).filter((e) => e.type === "task-transition" && e.trigger === "abort");
    expect(cancels.map((e) => (e.type === "task-transition" ? e.taskId : ""))).toEqual(["M1"]);
  });

  it("Q results for an unknown task change nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runOf("T1", 1);
    h.parts().listener.onFailed("T-missing");
    h.parts().listener.onConflict("T-missing");
    await h.quiet(); // both listener steps ended
    expect(h.parts().policy.counted).toEqual([]);
    expect(h.slots.resets.map((r) => r.slot)).toEqual(["slot-1"]); // only the launch's own reset
    expect(h.logs.filter((l) => l.startsWith("error:"))).toEqual([]);
    expect(h.state("T1")).toBe("dispatched");
  });

  it("after approval the plan's capacity controller journals its metrics", async () => {
    const draft = planOf([manualOnly("M1")]);
    draft.status = "awaiting-approval";
    const h = await mk(draft);
    await h.begin();
    await h.runtime.approve(PLAN_ID, ORCH);
    const at = h.clock.iso();
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-x", providerID: PROVIDER, modelID: "model-1", at });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-x", error: ERR_RATE_LIMIT, at });
    await until(async () => (await h.metrics()).some((m) => m.name === "capacity" && m.change === "decrease"), "capacity decrease metric");
    expect((await h.metrics()).filter((m) => m.name === "capacity")).toHaveLength(1);
  });

  it("after a restart abort does not cancel a launch this runtime never made; the task is cancelled and its slot freed", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.restart();
    expect(h.slots.released).toEqual([]);
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.state("T1")).toBe("cancelled");
    expect(h.task("T1").slot).toBeNull();
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "interrupted" });
    expect(h.slots.released).toEqual(["slot-1"]);
    expect(h.log.some((l) => l.startsWith("launcher.cancel"))).toBe(false);
    await h.settled();
    // Collection must not retry a reconstructed hold that abort already saved and released.
    expect(h.slots.released).toEqual(["slot-1"]);
  });

  it("a slot record that is gone at restart rebuilds the task without a tree: no lease re-taken, nothing raised", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.slots.records.clear();
    await h.restart();
    expect(h.registry.heldBy("plan-one:T1")).toEqual([]);
    expect(h.parts().policy.raised).toEqual([]);
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "Done.", endedAt: h.clock.iso() });
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]?.context).toBe("slot record missing");
  });

  it("an interrupted orchestrator opens the idle-with-ready window; a failed step of it does not", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1");
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "stale-context wake");
    h.runtime.onHostEvent({ type: "step.failed", sessionID: ORCH, error: { type: "provider.internal", status: 500, message: "x" }, at: h.clock.iso() });
    await h.settled();
    h.clock.advance(1000);
    h.runtime.onHostEvent({ type: "execution.interrupted", sessionID: ORCH, at: h.clock.iso() });
    await h.settled();
    h.clock.advance(3000);
    h.launcher.gateValue = OK_GATE;
    h.runtime.onRouterToolCall(ORCH);
    await h.runOf("T1", 1);
    await until(async () => (await h.metrics()).some((m) => m.name === "idle-with-ready"), "idle-with-ready metric");
    const idle = need((await h.metrics()).find((m) => m.name === "idle-with-ready"), "idle metric");
    expect(idle).toMatchObject({ ms: 3000, readyTaskIds: ["T1"] });
  });

  it("while dispose waits for the launcher, host feeds skip the plan: a plan child's retry is not stopped and nothing is journaled", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.runtime.onHostEvent({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "s1", error: ERR_RATE_LIMIT })).toEqual({ stop: false });

    const launcherDisposed = deferred<void>();
    h.launcher.dispose = async () => {
      await launcherDisposed.promise;
    };
    const disposing = h.runtime.dispose();
    h.clock.advance(11_000); // past the cooldown: an attached plan would stop this retry now
    expect(h.runtime.onRetryHook({ sessionID: "ses-c1", stepKey: "s1", error: ERR_RATE_LIMIT })).toEqual({ stop: false });
    h.runtime.onHostEvent({ type: "step.failed", sessionID: "ses-c1", error: ERR_RATE_LIMIT, at: h.clock.iso() });
    launcherDisposed.resolve();
    await disposing;

    const capacity = (await h.metrics()).filter((m) => m.name === "capacity");
    expect(capacity.map((m) => (m.name === "capacity" ? m.change : ""))).toEqual(["decrease"]);
  });
});

// #288 D10: a plan whose writer lock is still held (by an orphan writer of this very process, a dead process, or a live
// foreign one) must stay reachable by `abort` (and by every action that goes through `planFor`).
describe("#288 D10: abort over a held writer lock", () => {
  const manualOnly = (id: TaskId): TaskNode =>
    task(id, { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } });
  const homeOf = (h: Harness): string => join(h.root, "omr-executor");
  const lockExists = async (h: Harness): Promise<boolean> =>
    stat(join(planDir(homeOf(h), PLAN_ID), "writer.lock")).then(
      () => true,
      (e: unknown) => {
        if ((e as { code?: unknown }).code === "ENOENT") return false;
        throw e;
      },
    );
  /** A store over the harness's home as another process `pid` on `host` (same clock; the harness's process knows only pid 100). */
  const storeAs = (h: Harness, pid: number, host: string): LedgerStore =>
    createLedgerStore({
      home: homeOf(h), clock: h.clock, proc: new FakeProc(pid, host), heartbeatMs: 3_600_000, staleMs: 7_200_000, snapshotEvery: 200,
    });
  /** The plan is compiled and attached, then released: its lock is free for whoever takes it before the next runtime starts. */
  async function released(h: Harness): Promise<void> {
    await h.begin();
    await h.runtime.dispose();
  }
  /** The next runtime of the same process over the same store; recovery is off, so startup attaches nothing it cannot open. */
  async function nextRuntime(h: Harness): Promise<void> {
    h.runtime = createExecutorRuntime(h.deps);
    await h.runtime.start();
  }
  const LATE: ExecutorEventInput = { type: "integration-head", head: SHA2 };

  it("abort reaches a plan whose live lock is held by an orphan writer of this process", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    // The orphan: a writer of this process (pid 100) that no runtime registered, its heartbeat alive.
    const orphan = await h.store.open(PLAN_ID, h.deps.holder(ORCH));
    await nextRuntime(h);
    expect(h.runtime.planLine(ORCH)).toBeNull(); // startup could not attach it (recovery off)

    await h.runtime.abort(PLAN_ID, ORCH);
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    // The takeover bumped the writer epoch: the orphan is fenced out.
    await expect(orphan.append([LATE])).rejects.toMatchObject({ code: "E_LOCK_LOST" });
    const events = (await h.store.exportPlan(PLAN_ID)).events;
    expect(events.find((e) => e.type === "lock-takeover")).toMatchObject({ reason: ADOPT_TAKEOVER_REASON });
    await orphan.close();
  });

  it("abort takes over a stale lock (dead pid)", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    const dead = await storeAs(h, 999, "host-a").open(PLAN_ID, holderOf(ORCH, 999, "host-a", h.clock.iso())); // pid 999 is dead for pid 100
    // A stale lock is recovered only where recovery is wired (as at startup).
    h.deps.recovery = { async recover() { return []; }, async adopt() { return undefined; } };
    await nextRuntime(h);

    await h.runtime.abort(PLAN_ID, ORCH);
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    await expect(dead.append([LATE])).rejects.toMatchObject({ code: "E_LOCK_LOST" });
    const events = (await h.store.exportPlan(PLAN_ID)).events;
    expect(events.find((e) => e.type === "lock-takeover")).toMatchObject({ reason: RECOVER_TAKEOVER_REASON });
    await dead.close();
  });

  it("without recovery wired a stale lock is not taken over by abort (as at startup)", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    const dead = await storeAs(h, 999, "host-a").open(PLAN_ID, holderOf(ORCH, 999, "host-a", h.clock.iso()));
    await nextRuntime(h); // recovery: null

    await expect(h.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_LOCK_HELD" });
    expect((await h.store.exportPlan(PLAN_ID)).events.some((e) => e.type === "lock-takeover")).toBe(false);
    await dead.close();
  });

  it("abort with a live lock of another process asks that process (P1a) instead of taking over, and names it", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    // Another host: no pid check, only the heartbeat counts, and it is fresh.
    const foreign = await storeAs(h, 100, "host-b").open(PLAN_ID, holderOf(ORCH, 100, "host-b", h.clock.iso()));
    await nextRuntime(h);

    const out = await h.runtime.abort(PLAN_ID, ORCH);
    expect(out).toMatchObject({ kind: "requested", already: false, holder: { pid: 100, hostname: "host-b", sessionID: ORCH } });
    expect((await h.store.read(PLAN_ID)).status).toBe("running");
    expect((await h.store.readAbortRequest(PLAN_ID))?.by).toBe(ORCH);
    await foreign.append([LATE]); // untouched: still the holder
    await foreign.close();
  });

  it("closePlan releases the writer lock even when the queue dispose throws", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    h.parts().queue.dispose = async () => {
      throw new Error("queue boom");
    };
    await h.runtime.dispose();
    expect(await lockExists(h)).toBe(false);
  });

  it("closePlan releases the writer lock even when a step after the queue dispose throws", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    const queue = h.parts().queue;
    const dispose = queue.dispose.bind(queue);
    const clearTimer = h.clock.clearTimer.bind(h.clock);
    queue.dispose = async () => {
      await dispose();
      // The next clearTimer is disposeQueue's own `finally`: it throws once, so closePlan rejects before its writer closes.
      h.clock.clearTimer = (handle: Parameters<Clock["clearTimer"]>[0]) => {
        h.clock.clearTimer = clearTimer;
        clearTimer(handle);
        throw new Error("clear boom");
      };
    };
    await h.runtime.dispose();
    expect(h.logs.some((l) => l.startsWith("warn: plan close failed") && l.includes("clear boom"))).toBe(true);
    expect(await lockExists(h)).toBe(false);
  });

  it("abort does not hang when the orphan holds the repo lock", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    // The queue's abort waits for a repo lock an orphan queue of this process never gives back.
    const stuck = deferred<void>();
    const collaborators = h.deps.collaborators;
    h.deps.collaborators = (i) => {
      const c = collaborators(i);
      c.queue.abort = () => stuck.promise;
      return c;
    };
    await h.begin();

    let done = false;
    const aborting = h.runtime.abort(PLAN_ID, ORCH).then(() => {
      done = true;
    });
    for (let i = 0; i < 100 && !done; i++) {
      h.clock.advance(10_000); // past the bound on the injected clock
      await pause(5);
    }
    expect(done).toBe(true);
    await aborting;
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(h.logs.some((l) => l.startsWith("warn: integration queue abort of") && l.includes("did not finish"))).toBe(true);
    expect(h.parts().queue.disposed).toBeGreaterThan(0); // the stuck wait was cut so it cannot touch the aborted plan later
    stuck.resolve();
  });

  it("planFor during closePlan of the same plan does not fence the closing writer", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    const closing = h.parts().writer;
    const stuck = deferred<void>();
    let disposing = false;
    h.parts().queue.dispose = () => {
      disposing = true; // closePlan left `plans` and waits here, before its writer closes
      return stuck.promise;
    };
    const purged = h.runtime.purge(PLAN_ID, ORCH).then(() => null, (e: unknown) => e);
    await until(() => disposing, "closePlan reached the queue dispose");

    const probe = await h.runtime.residue(PLAN_ID, "{}", ORCH).then(() => null, (e: unknown) => e);
    expect(probe).toMatchObject({ code: "E_LOCK_HELD" });
    // Nothing took the closing writer's lock: no takeover is journaled and it can still write and close.
    expect((await h.store.exportPlan(PLAN_ID)).events.filter((e) => e.type === "lock-takeover")).toEqual([]);
    await closing.snapshot();

    stuck.resolve();
    expect(await purged).toBeNull();
    await expect(h.store.read(PLAN_ID)).rejects.toMatchObject({ code: "E_LEDGER_NOT_FOUND" });
  });

  it("gc and a concurrent planFor of the same terminal plan attach once", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    await h.runtime.dispose();
    await nextRuntime(h); // the next process: the terminal plan is not attached

    const opened: LedgerWriter[] = [];
    const gate = deferred<void>();
    const open = h.store.open.bind(h.store);
    vi.spyOn(h.store, "open").mockImplementation(async (id, holder) => {
      const w = await open(id, holder);
      opened.push(w);
      if (opened.length === 1) await gate.promise; // gc's writer is open but not attached yet
      return w;
    });
    const gcing = h.runtime.gc().then(() => null, (e: unknown) => e);
    await until(() => opened.length === 1, "gc opened the plan");
    const probe = h.runtime.residue(PLAN_ID, "{}", ORCH).then(() => null, (e: unknown) => e);
    await pause(50); // as far as the concurrent open gets while gc's writer is not attached
    gate.resolve();
    expect(await gcing).toBeNull();
    expect(await probe).toMatchObject({ code: "E_PLAN_STATE" }); // the plan is aborted: reached through its one attachment

    expect(opened).toHaveLength(1);
    expect((await h.store.exportPlan(PLAN_ID)).events.filter((e) => e.type === "lock-takeover")).toEqual([]);
    await opened[0]?.snapshot(); // the one writer still holds the lock
    await h.runtime.dispose();
    expect(await lockExists(h)).toBe(false); // and nothing else leaked a writer
  });

  it("a remove-held lock is never adopted", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    // `store.remove` takes the lock as this process with the session "remove" while it deletes the plan.
    const removing = await h.store.open(PLAN_ID, { ...h.deps.holder(ORCH), sessionID: "remove" });
    await nextRuntime(h);

    const err: unknown = await h.runtime.abort(PLAN_ID, ORCH).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: "E_LOCK_HELD" });
    expect((await h.store.exportPlan(PLAN_ID)).events.filter((e) => e.type === "lock-takeover")).toEqual([]);
    await removing.snapshot(); // still the holder
    await removing.close();
  });

  /** An action that only opens (attaches) the plan: `residue` is refused for a plan that is running or finished. */
  const opening = (h: Harness): Promise<unknown> => h.runtime.residue(PLAN_ID, "{}", ORCH).then(() => null, (e: unknown) => e);
  /** Every `store.open` from now on opens the real writer; the first one then waits for `release()` before it returns it. */
  function holdFirstOpen(h: Harness): { opened: LedgerWriter[]; release(): void } {
    const opened: LedgerWriter[] = [];
    const gate = deferred<void>();
    const open = h.store.open.bind(h.store);
    vi.spyOn(h.store, "open").mockImplementation(async (id, holder) => {
      const w = await open(id, holder);
      opened.push(w);
      if (opened.length === 1) await gate.promise;
      return w;
    });
    return { opened, release: () => gate.resolve() };
  }

  const heldWithoutHolder: Array<{ name: string; make: () => unknown; message: string }> = [
    {
      name: "an E_LOCK_HELD whose detail names no holder (a takeover in progress)",
      make: () => new ExecutorError("E_LOCK_HELD", "the writer lock is being taken over"),
      message: "the writer lock is being taken over",
    },
    {
      name: "an E_LOCK_HELD that is no ExecutorError at all",
      make: () => Object.assign(new Error("held by somebody"), { code: "E_LOCK_HELD" }),
      message: "held by somebody",
    },
  ];
  for (const c of heldWithoutHolder) {
    it(`${c.name} is not this process's lock: without recovery it is rethrown as it is and nothing is taken over`, async () => {
      const h = await mk(planOf([manualOnly("M1")]));
      await released(h);
      const err = c.make();
      vi.spyOn(h.store, "open").mockRejectedValueOnce(err);
      h.runtime = createExecutorRuntime(h.deps); // not started: the abort is the action that opens the plan

      await expect(h.runtime.abort(PLAN_ID, ORCH)).rejects.toBe(err);
      expect((await h.store.exportPlan(PLAN_ID)).events.some((e) => e.type === "lock-takeover")).toBe(false);
      expect((await h.store.read(PLAN_ID)).status).toBe("running");
      expect(await lockExists(h)).toBe(false);
      // The board of the plan this process could not open says why.
      expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`Not attached in this process: ${c.message}`);
    });
  }

  it("a takeover of an orphan writer that fails for another reason than a held lock surfaces that failure", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    const orphan = await h.store.open(PLAN_ID, h.deps.holder(ORCH));
    await nextRuntime(h);
    const takeover = vi.spyOn(h.store, "takeover").mockRejectedValue(new Error("takeover boom"));

    await expect(h.runtime.abort(PLAN_ID, ORCH)).rejects.toThrow("takeover boom");
    expect(takeover).toHaveBeenCalledTimes(1);
    // The orphan was not fenced: it is still the holder.
    expect((await h.store.exportPlan(PLAN_ID)).events.some((e) => e.type === "lock-takeover")).toBe(false);
    await orphan.append([LATE]);
    expect((await h.store.read(PLAN_ID)).status).toBe("running");
    await orphan.close();
  });

  it("a plan that vanishes between the ownership read and the open is E_LEDGER_NOT_FOUND: no writer opened, no reason noted", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    const read = h.store.read.bind(h.store);
    let reads = 0;
    const reading = vi.spyOn(h.store, "read").mockImplementation(async (id) => {
      reads += 1;
      if (reads === 1) return read(id); // `mine`'s ownership read
      throw new ExecutorError("E_LEDGER_NOT_FOUND", `no ledger for ${id}`, id); // `planFor`'s read: it is gone
    });
    const open = vi.spyOn(h.store, "open");
    h.runtime = createExecutorRuntime(h.deps);

    await expect(h.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_LEDGER_NOT_FOUND" });
    expect(open).not.toHaveBeenCalled();
    expect(await lockExists(h)).toBe(false);
    reading.mockRestore();
    // An unknown plan has no reason to show: the board falls back to the generic one, not to the error.
    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain("Not attached in this process: no action has opened it in this process yet");
  });

  it("a writer closed twice releases the lock once and does not fail the second close", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    await nextRuntime(h); // startup attaches the free plan through `openWriter`
    const writer = h.parts().writer;

    await h.runtime.dispose(); // closePlan closes the writer
    expect(await lockExists(h)).toBe(false);
    await expect(writer.close()).resolves.toBeUndefined(); // the holder wrapper tolerates a second close
    expect(await lockExists(h)).toBe(false);
    // The bookkeeping is clean: the next runtime opens the plan without any takeover.
    await nextRuntime(h);
    expect(h.runtime.planLine(ORCH)).not.toBeNull();
    expect((await h.store.exportPlan(PLAN_ID)).events.some((e) => e.type === "lock-takeover")).toBe(false);
  });

  it("start() leaves alone a plan that an action attached while start waited for the plan's open turn", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    h.runtime = createExecutorRuntime(h.deps); // the next process, not started
    const hold = holdFirstOpen(h);

    const probe = opening(h); // the action opens the plan; its writer is open but not attached yet
    await until(() => hold.opened.length === 1, "the action opened the plan");
    const starting = h.runtime.start(); // lists the running plan and queues for its open turn
    await pause(50);
    hold.release();
    await starting;

    expect(await probe).toMatchObject({ code: "E_PLAN_STATE" }); // running plan: residue refused, but it was attached
    expect(hold.opened).toHaveLength(1); // start opened no second writer
    expect((await h.store.exportPlan(PLAN_ID)).events.some((e) => e.type === "lock-takeover")).toBe(false);
    expect(h.runtime.planLine(ORCH)).not.toBeNull();
    expect(h.logs.filter((l) => l.startsWith(`warn: plan ${PLAN_ID} not attached`))).toEqual([]);
    await hold.opened[0]?.snapshot(); // the one writer still holds the lock
  });

  it("a plan whose activation fails after it was registered stays attached and paused: the board shows one critical item with the cause", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await released(h);
    h.deps.pinOrchestrator = () => {
      throw new Error("pin boom");
    };
    await nextRuntime(h);

    expect(h.logs.some((l) => l.startsWith("error: activation of plan") && l.includes("pin boom"))).toBe(true);
    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).not.toContain("Not attached in this process");
    expect(board.split("\n")[0]).toContain(`Plan ${PLAN_ID} [paused]`);
    expect(board).toContain("failure/critical");
    expect(board).toContain("pin boom");
  });

  it("gc and an action that attaches the same finished plan meanwhile open one writer: gc uses the attachment that won", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.settled();
    await h.runtime.dispose();
    await nextRuntime(h); // the next process: the terminal plan is not attached
    const hold = holdFirstOpen(h);

    const probe = opening(h); // opens the plan first; its writer waits before it is attached
    await until(() => hold.opened.length === 1, "the action opened the plan");
    const gcing = h.runtime.gc().then(() => null, (e: unknown) => e);
    await pause(50); // gc queues for the plan's open turn
    hold.release();

    expect(await gcing).toBeNull();
    expect(await probe).toMatchObject({ code: "E_PLAN_STATE" });
    expect(hold.opened).toHaveLength(1);
    expect((await h.store.exportPlan(PLAN_ID)).events.filter((e) => e.type === "lock-takeover")).toEqual([]);
    await hold.opened[0]?.snapshot();
    await h.runtime.dispose();
    expect(await lockExists(h)).toBe(false);
  });

  it("gc does not open a finished plan of another repository", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    const other = planOf([]);
    other.planId = "2026-11-30-other-repo";
    other.status = "aborted";
    other.repo = { ...other.repo, toplevel: "C:/other-repo" };
    await (await h.store.create(other, h.deps.holder(ORCH))).close();
    const open = vi.spyOn(h.store, "open");

    await h.runtime.gc();
    expect(open).not.toHaveBeenCalled(); // the foreign plan was neither opened nor attached
    expect((await h.store.read(other.planId)).status).toBe("aborted");
    expect(h.logs.filter((l) => l.startsWith("error:"))).toEqual([]);
  });
});

// P1a: `abort` of the owning session against a plan whose writer lock a live process of another pid holds writes
// `abort.request` instead of failing with E_LOCK_HELD; the holder aborts on its next beat, a takeover honours it first.
describe("P1a: abort request over a live foreign writer lock", () => {
  const homeOf = (h: Harness): string => join(h.root, "omr-executor");
  const requestPath = (h: Harness): string => join(planDir(homeOf(h), PLAN_ID), "abort.request");
  const exists = (path: string): Promise<boolean> =>
    stat(path).then(
      () => true,
      (e: unknown) => {
        if ((e as { code?: unknown }).code === "ENOENT") return false;
        throw e;
      },
    );
  const storeOf = (h: Harness, proc: FakeProc, heartbeatMs = 10_000): LedgerStore =>
    createLedgerStore({ home: homeOf(h), clock: h.clock, proc, heartbeatMs, staleMs: 60_000, snapshotEvery: 200 });
  /**
   * The harness runtime becomes process A (pid 100 on host-a) with the production heartbeat (10 s) and staleness (60 s);
   * `heartbeatMs` shorter than the queue-abort bound (10 s) lets a test fire a beat inside a running abort.
   */
  function asHolder(h: Harness, heartbeatMs = 10_000): void {
    const store = storeOf(h, new FakeProc(100, "host-a"), heartbeatMs);
    h.deps.store = store;
    h.store = store;
    h.runtime = createExecutorRuntime(h.deps);
  }
  /** Another process (`pid` on `host`; `alive` are the other pids its process table knows) over the same plan home. */
  function requester(h: Harness, pid: number, host: string, alive: number[] = []): { runtime: ExecutorRuntimeHandle; store: LedgerStore } {
    const proc = new FakeProc(pid, host);
    for (const a of alive) proc.alive.add(a);
    const store = storeOf(h, proc);
    const deps: RuntimeDeps = { ...h.deps, store, holder: (s) => holderOf(s, pid, host, h.clock.iso()), recovery: null };
    return { runtime: createExecutorRuntime(deps), store };
  }
  const atOf = (o: { kind: string; at?: string }): string => (o.kind === "requested" && o.at !== undefined ? o.at : "");

  it("B's abort writes abort.request and journals nothing; A aborts on its next beat, cuts the launch and clears the file", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    const before = await h.events();

    const out = await b.runtime.abort(PLAN_ID, ORCH);
    expect(out).toMatchObject({ kind: "requested", already: false, holder: { pid: 100, hostname: "host-a", sessionID: ORCH } });
    expect(await exists(requestPath(h))).toBe(true);
    expect(await h.events()).toEqual(before); // B journaled nothing, and took no lock
    expect(h.ledger().status).toBe("running");

    // A second request names the first one: same `at`, nothing rewritten.
    h.clock.advance(3_000);
    const again = await b.runtime.abort(PLAN_ID, ORCH);
    expect(again).toMatchObject({ kind: "requested", already: true });
    expect(atOf(again)).toBe(atOf(out));

    expect(h.ledger().status).toBe("running"); // the holder has not beaten yet
    h.clock.advance(10_000);
    await until(() => h.ledger().status === "aborted", "A aborted on its beat");
    const events = await h.events();
    expect(events.filter((e) => e.type === "status-changed" && e.to === "aborted")).toMatchObject([{ reason: "user-abort", from: "running" }]);
    expect(events.some((e) => e.type === "lock-takeover")).toBe(false);
    await until(() => run.cancelReasons.length > 0, "the in-flight launch was cut");
    expect(run.cancelReasons).toEqual(["abort"]);
    await until(async () => !(await exists(requestPath(h))), "abort.request cleared");
    expect(h.task("T1").state).toBe("cancelled");
  });

  it("a session that does not own the plan is refused as before and no file is written", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    await h.begin();
    const b = requester(h, 200, "host-b");

    await expect(b.runtime.abort(PLAN_ID, "ses-other")).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    expect(await exists(requestPath(h))).toBe(false);
    h.clock.advance(10_000);
    await h.quiet();
    expect(h.ledger().status).toBe("running");
  });

  it("a request on a terminal plan is E_PLAN_STATE and no file is written", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    asHolder(h);
    await h.begin();
    const b = requester(h, 200, "host-b");

    await expect(b.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    expect(await exists(requestPath(h))).toBe(false);
  });

  it("a lock that store.remove holds is never asked: E_LOCK_HELD and no file", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const removing = await h.store.open(PLAN_ID, { ...h.deps.holder(ORCH), sessionID: "remove" });
    const b = requester(h, 200, "host-b");

    await expect(b.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_LOCK_HELD" });
    expect(await exists(requestPath(h))).toBe(false);
    await removing.close();
  });

  it("the holder dies after the request: the process that takes the lock over aborts the plan before it launches anything", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const launches = h.launcher.runs.length;
    // The holder: pid 999 on this host, alive for the requester only; it never beats.
    const dead = await createLedgerStore({
      home: homeOf(h), clock: h.clock, proc: new FakeProc(999, "host-a"), heartbeatMs: 3_600_000, staleMs: 7_200_000, snapshotEvery: 200,
    }).open(PLAN_ID, holderOf(ORCH, 999, "host-a", h.clock.iso()));
    const b = requester(h, 200, "host-a", [999]);

    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested", already: false, holder: { pid: 999 } });
    expect(await exists(requestPath(h))).toBe(true);

    // The next process (pid 100 knows no pid 999: the lock is stale, and recovery is wired) takes the lock over at start.
    h.deps.recovery = { async recover() { return []; }, async adopt() { return undefined; } };
    h.runtime = createExecutorRuntime(h.deps);
    await h.runtime.start();

    const events = (await h.store.exportPlan(PLAN_ID)).events;
    const takeover = events.findIndex((e) => e.type === "lock-takeover");
    const aborted = events.findIndex((e) => e.type === "status-changed" && e.to === "aborted");
    expect(takeover).toBeGreaterThanOrEqual(0);
    expect(aborted).toBeGreaterThan(takeover);
    expect(events[aborted]).toMatchObject({ reason: "user-abort" });
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(h.launcher.runs).toHaveLength(launches); // not one launch by the taker
    expect(await exists(requestPath(h))).toBe(false);
    await dead.close();
  });

  it("a request on a plan another session has adopted since is voided and removed; the plan keeps running", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested" });

    await h.parts().writer.append([{ type: "orchestrator-bound", sessionID: "ses-new", reason: "adopt" }]);
    h.clock.advance(10_000);
    await until(async () => !(await exists(requestPath(h))), "the stale request was removed");
    await h.quiet();
    expect(h.ledger().status).toBe("running");
    expect(h.ledger().orchestrator.sessionID).toBe("ses-new");
    expect((await h.events()).some((e) => e.type === "status-changed" && e.to === "aborted")).toBe(false);
    expect(h.logs.some((l) => l.startsWith("warn:") && l.includes("abort request") && l.includes("voided"))).toBe(true);
  });

  it("an open that finds the plan terminal removes a leftover request", async () => {
    const draft = planOf([]);
    draft.status = "aborted";
    const h = await mk(draft);
    await h.begin();
    await h.runtime.dispose();
    const req = { by: ORCH, boundAt: draft.orchestrator.boundAt, pid: 200, hostname: "host-b", at: h.clock.iso(), reason: "user-abort" };
    await writeFile(requestPath(h), JSON.stringify(req), "utf8");

    h.runtime = createExecutorRuntime(h.deps);
    await expect(h.runtime.residue(PLAN_ID, "{}", ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" }); // opens (attaches) the plan
    expect(await exists(requestPath(h))).toBe(false);
  });

  /** `queue.abort` of every plan attached from now on waits for `release()`; `calls()` counts the abort runs that reached it. */
  function gateQueueAbort(h: Harness): { calls(): number; release(): void } {
    const gate = deferred<void>();
    let calls = 0;
    const collaborators = h.deps.collaborators;
    h.deps.collaborators = (i) => {
      const c = collaborators(i);
      const abort = c.queue.abort.bind(c.queue);
      c.queue.abort = async () => {
        calls += 1;
        await gate.promise;
        await abort();
      };
      return c;
    };
    return { calls: () => calls, release: () => gate.resolve() };
  }
  const abortedEvents = (events: ExecutorEvent[]): ExecutorEvent[] => events.filter((e) => e.type === "status-changed" && e.to === "aborted");
  const illegalTransitions = (h: Harness): string[] => h.logs.filter((l) => l.includes("E_ILLEGAL_TRANSITION"));
  /** The holder (pid 999 on this host) of the plan is dead: its lock is stale for every other process of this host. */
  async function deadHolder(h: Harness): Promise<{ close(): Promise<void> }> {
    return createLedgerStore({
      home: homeOf(h), clock: h.clock, proc: new FakeProc(999, "host-a"), heartbeatMs: 3_600_000, staleMs: 7_200_000, snapshotEvery: 200,
    }).open(PLAN_ID, holderOf(ORCH, 999, "host-a", h.clock.iso()));
  }
  const withRecovery = (h: Harness): void => {
    h.deps.recovery = { async recover() { return []; }, async adopt() { return undefined; } };
  };

  it("M1: a beat that fires during the attach-time abort does not start a second abort", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const dead = await deadHolder(h);
    const b = requester(h, 200, "host-a", [999]);
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested", already: false });

    // The next process (pid 100, heartbeat 5 s) takes the lock over; its attach honours the request, held at the queue abort.
    const store = storeOf(h, new FakeProc(100, "host-a"), 5_000);
    h.deps.store = store;
    h.store = store;
    withRecovery(h);
    const gate = gateQueueAbort(h);
    h.runtime = createExecutorRuntime(h.deps);
    const starting = h.runtime.start();
    await until(() => gate.calls() === 1, "the attach-time abort reached the queue");

    h.clock.advance(5_000); // a beat of the new writer, while the abort still waits
    await pause(150);
    expect(gate.calls()).toBe(1); // the beat found the abort running and started none
    gate.release();
    await starting;
    await h.quiet();

    expect(gate.calls()).toBe(1);
    expect(abortedEvents(await h.events())).toHaveLength(1);
    expect(illegalTransitions(h)).toEqual([]);
    expect(h.logs.filter((l) => l.startsWith("error:"))).toEqual([]);
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(await exists(requestPath(h))).toBe(false);
    await dead.close();
  });

  it("M1: a direct abort that races the holder's beat returns aborted and journals once", async () => {
    const h = await mk(planOf([task("T1")]));
    const gate = gateQueueAbort(h);
    asHolder(h, 5_000);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested" });

    const aborting = h.runtime.abort(PLAN_ID, ORCH); // the holder's own process: a direct abort, held at the queue abort
    await until(() => gate.calls() === 1, "the direct abort reached the queue");
    h.clock.advance(5_000); // the beat finds the request while the direct abort runs
    await pause(150);
    expect(gate.calls()).toBe(1);
    gate.release();

    expect(await aborting).toEqual({ kind: "aborted" });
    await h.quiet();
    expect(gate.calls()).toBe(1);
    expect(abortedEvents(await h.events())).toHaveLength(1);
    expect(illegalTransitions(h)).toEqual([]);
    expect(h.ledger().status).toBe("aborted");
    await until(async () => !(await exists(requestPath(h))), "abort.request cleared");
  });

  it("M2: the repeated abort after the holder died returns aborted, not E_PLAN_STATE; a further one is refused as before", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const dead = await deadHolder(h);
    const b = requester(h, 200, "host-a", [999]);
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested", already: false });
    expect(await exists(requestPath(h))).toBe(true);

    withRecovery(h); // the owner's process (pid 100) can take the stale lock over
    h.runtime = createExecutorRuntime(h.deps);
    expect(await h.runtime.abort(PLAN_ID, ORCH)).toEqual({ kind: "aborted" }); // the attach honoured the request
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(abortedEvents(await h.events())).toHaveLength(1);
    expect(await exists(requestPath(h))).toBe(false);

    await expect(h.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" }); // the answer is given once
    await dead.close();
  });

  it("M2: an orphan writer of this process with a pending request is aborted by the repeated abort and answers aborted", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const orphan = await h.store.open(PLAN_ID, h.deps.holder(ORCH)); // a writer no attachment of the next runtime owns
    const req = { by: ORCH, boundAt: h.ledger().orchestrator.boundAt, pid: 200, hostname: "host-b", at: h.clock.iso(), reason: "user-abort" };
    await writeFile(requestPath(h), JSON.stringify(req), "utf8");

    h.runtime = createExecutorRuntime(h.deps);
    expect(await h.runtime.abort(PLAN_ID, ORCH)).toEqual({ kind: "aborted" });
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(abortedEvents(await h.events())).toHaveLength(1);
    expect(await exists(requestPath(h))).toBe(false);
    await orphan.close();
  });

  it("m3: a new owner's abort replaces the request of the previous one, and the holder honours it", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested", already: false }); // the old owner asks

    await h.parts().writer.append([{ type: "orchestrator-bound", sessionID: "ses-new", reason: "adopt" }]); // adopted by another session
    const c = requester(h, 300, "host-c");
    expect(await c.runtime.abort(PLAN_ID, "ses-new")).toMatchObject({ kind: "requested", already: false });
    expect((await h.store.readAbortRequest(PLAN_ID))?.by).toBe("ses-new");

    h.clock.advance(10_000);
    await until(() => h.ledger().status === "aborted", "the holder honoured the new owner's request");
    expect(abortedEvents(await h.events())).toHaveLength(1);
    expect(h.logs.some((l) => l.includes("voided"))).toBe(false);
    await until(async () => !(await exists(requestPath(h))), "abort.request cleared");
  });

  it("m4: a lock released between E_LOCK_HELD and the request ends with the plan aborted directly and no file left", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    const request = b.store.requestAbort.bind(b.store);
    const spy = vi.spyOn(b.store, "requestAbort").mockImplementation(async (planId, req) => {
      await h.runtime.dispose(); // the holder lets go of the plan after b saw it held
      return request(planId, req);
    });

    expect(await b.runtime.abort(PLAN_ID, ORCH)).toEqual({ kind: "aborted" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(await exists(requestPath(h))).toBe(false);
    await b.runtime.dispose();
  });

  it("m5: a request made against another incarnation of the plan (same id, same owner) is voided and removed", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    // As left by a plan of this id that was removed and made again: same session, another binding.
    const stale = { by: ORCH, boundAt: "2020-01-01T00:00:00.000Z", pid: 200, hostname: "host-b", at: h.clock.iso(), reason: "user-abort" };
    await writeFile(requestPath(h), JSON.stringify(stale), "utf8");

    h.clock.advance(10_000);
    await until(async () => !(await exists(requestPath(h))), "the stale request was removed");
    await h.quiet();
    expect(h.ledger().status).toBe("running");
    expect((await h.events()).some((e) => e.type === "status-changed" && e.to === "aborted")).toBe(false);
    expect(h.logs.some((l) => l.startsWith("warn:") && l.includes("abort request") && l.includes("voided"))).toBe(true);
  });

  /** What `recovery.adopt` does to the ledger: takes the lock over and journals `orchestrator-bound(adopt)`, which sets a new `boundAt`. */
  function bindingRecovery(h: Harness, adopted: string[]): void {
    h.deps.recovery = {
      async recover() {
        return [];
      },
      async adopt(planId, sessionID) {
        adopted.push(sessionID);
        h.clock.advance(1_000);
        const holder = h.deps.holder(sessionID);
        const writer = await h.store.open(planId, holder).catch(() => h.store.takeover(planId, holder, "adopt"));
        try {
          await writer.append([{ type: "orchestrator-bound", sessionID, reason: "adopt" }]);
        } finally {
          await writer.close();
        }
      },
    };
  }

  /** What the activation of every plan attached from now on does: its lease rebuilds and integration resumes. */
  function countActivation(h: Harness): { rebuilds(): number; resumes(): number } {
    let rebuilds = 0;
    let resumes = 0;
    const collaborators = h.deps.collaborators;
    h.deps.collaborators = (i) => {
      const c = collaborators(i);
      const rebuild = i.leases.rebuild.bind(i.leases);
      i.leases.rebuild = (rows) => {
        rebuilds += 1;
        return rebuild(rows);
      };
      const resume = c.queue.resume.bind(c.queue);
      c.queue.resume = async () => {
        resumes += 1;
        return resume();
      };
      return c;
    };
    return { rebuilds: () => rebuilds, resumes: () => resumes };
  }

  /** The first read of the request file (the attach's) waits for `release()`; every later read is the real one. */
  function holdFirstRequestRead(h: Harness, answer: "file" | "none"): { reads(): number; release(): void } {
    const gate = deferred<void>();
    let reads = 0;
    const read = h.store.readAbortRequest.bind(h.store);
    vi.spyOn(h.store, "readAbortRequest").mockImplementation(async (planId) => {
      reads += 1;
      if (reads > 1) return read(planId);
      await gate.promise;
      return answer === "file" ? read(planId) : null;
    });
    return { reads: () => reads, release: () => gate.resolve() };
  }

  /** An action that only opens (attaches) the plan: `residue` is refused for a plan that is running or finished. */
  const opening = (h: Harness): Promise<unknown> => h.runtime.residue(PLAN_ID, "{}", ORCH).then(() => null, (e: unknown) => e);

  it("M-adopt: the owner's adopt honours its own pending request: the plan ends aborted, nothing launches, the file is cleared", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const launches = h.launcher.runs.length;
    const dead = await deadHolder(h);
    const b = requester(h, 200, "host-a", [999]);
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested", already: false });
    expect(await exists(requestPath(h))).toBe(true);

    const adopted: string[] = [];
    bindingRecovery(h, adopted);
    h.runtime = createExecutorRuntime(h.deps);
    expect(await h.runtime.adopt(PLAN_ID, ORCH)).toEqual({ kind: "aborted" });
    await h.quiet();

    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(abortedEvents(await h.events())).toMatchObject([{ reason: "user-abort", from: "running" }]);
    expect(adopted).toEqual([]); // the plan was not rebound: it was aborted instead
    expect(h.launcher.runs).toHaveLength(launches);
    expect(await exists(requestPath(h))).toBe(false);
    expect(illegalTransitions(h)).toEqual([]);
    // The answer was the adopt's: a later abort finds a finished plan.
    await expect(h.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    await dead.close();
  });

  it("M-adopt: another session's adopt still voids the request and adopts the plan", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const dead = await deadHolder(h);
    const b = requester(h, 200, "host-a", [999]);
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested" });

    const adopted: string[] = [];
    bindingRecovery(h, adopted);
    h.runtime = createExecutorRuntime(h.deps);
    expect(await h.runtime.adopt(PLAN_ID, "ses-new")).toEqual({ kind: "adopted" });
    await h.quiet();

    expect(adopted).toEqual(["ses-new"]);
    expect((await h.store.read(PLAN_ID)).status).toBe("running");
    expect(abortedEvents(await h.events())).toEqual([]);
    expect(await exists(requestPath(h))).toBe(false);
    expect(h.logs.some((l) => l.startsWith("warn:") && l.includes("abort request") && l.includes("voided"))).toBe(true);
    await dead.close();
  });

  it("M-adopt: the owner's adopt voids a request made against another binding of the plan", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const stale = { by: ORCH, boundAt: "2020-01-01T00:00:00.000Z", pid: 200, hostname: "host-b", at: h.clock.iso(), reason: "user-abort" };
    await writeFile(requestPath(h), JSON.stringify(stale), "utf8");

    const adopted: string[] = [];
    bindingRecovery(h, adopted);
    h.runtime = createExecutorRuntime(h.deps);
    expect(await h.runtime.adopt(PLAN_ID, ORCH)).toEqual({ kind: "adopted" });
    await h.quiet();

    expect(adopted).toEqual([ORCH]);
    expect((await h.store.read(PLAN_ID)).status).toBe("running");
    expect(abortedEvents(await h.events())).toEqual([]);
    expect(await exists(requestPath(h))).toBe(false);
  });

  it("M3: a direct abort that starts while the attach reads the request file: the attach never activates the plan", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const gate = gateQueueAbort(h);
    const seen = countActivation(h);
    const hold = holdFirstRequestRead(h, "none");
    h.runtime = createExecutorRuntime(h.deps);

    const attaching = opening(h); // opens the plan; its attach waits at the request file
    await until(() => hold.reads() === 1, "the attach reads the request file");
    const aborting = h.runtime.abort(PLAN_ID, ORCH); // the plan is registered: a direct abort starts meanwhile
    await until(() => gate.calls() === 1, "the direct abort reached the queue");
    hold.release();
    await pause(150);
    expect(seen.rebuilds()).toBe(0); // the attach did not activate beside the abort
    expect(seen.resumes()).toBe(0);

    gate.release();
    expect(await aborting).toEqual({ kind: "aborted" });
    await attaching;
    await h.quiet();
    expect(seen.rebuilds()).toBe(0);
    expect(seen.resumes()).toBe(0);
    const events = await h.events();
    const terminal = events.findIndex((e) => e.type === "status-changed" && e.to === "aborted");
    expect(terminal).toBeGreaterThanOrEqual(0);
    expect(events.slice(terminal + 1)).toEqual([]); // nothing after the terminal batch
    expect(abortedEvents(events)).toHaveLength(1);
    expect(illegalTransitions(h)).toEqual([]);
    expect(h.logs.filter((l) => l.startsWith("error:"))).toEqual([]);
    expect(h.ledger().status).toBe("aborted");
  });

  it("M3: the holder's beat wins the race against the attach reading the request file: the attach never activates the plan", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const planBoundAt = (await h.store.read(PLAN_ID)).orchestrator.boundAt;
    const store = storeOf(h, new FakeProc(100, "host-a"), 5_000);
    h.deps.store = store;
    h.store = store;
    const gate = gateQueueAbort(h);
    const seen = countActivation(h);
    const hold = holdFirstRequestRead(h, "none"); // the attach read the file before the request was written
    h.runtime = createExecutorRuntime(h.deps);

    const attaching = opening(h);
    await until(() => hold.reads() === 1, "the attach reads the request file");
    const req = { by: ORCH, boundAt: planBoundAt, pid: 200, hostname: "host-b", at: h.clock.iso(), reason: "user-abort" };
    await writeFile(requestPath(h), JSON.stringify(req), "utf8");
    h.clock.advance(5_000); // the writer's beat finds the request and starts the abort
    await until(() => gate.calls() === 1, "the beat's abort reached the queue");
    hold.release();
    await pause(150);
    expect(seen.rebuilds()).toBe(0);
    expect(seen.resumes()).toBe(0);

    gate.release();
    await attaching;
    await h.quiet();
    expect(seen.rebuilds()).toBe(0);
    expect(seen.resumes()).toBe(0);
    const events = await h.events();
    const terminal = events.findIndex((e) => e.type === "status-changed" && e.to === "aborted");
    expect(terminal).toBeGreaterThanOrEqual(0);
    expect(events.slice(terminal + 1)).toEqual([]);
    expect(abortedEvents(events)).toHaveLength(1);
    expect(illegalTransitions(h)).toEqual([]);
    expect(h.logs.filter((l) => l.startsWith("error:"))).toEqual([]);
    expect(h.ledger().status).toBe("aborted");
    await until(async () => !(await exists(requestPath(h))), "abort.request cleared");
  });

  it("M3: an attach-time abort made by another action's open is not the answer of a later, unrelated abort", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const dead = await deadHolder(h);
    const b = requester(h, 200, "host-a", [999]);
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested", already: false });

    withRecovery(h);
    h.runtime = createExecutorRuntime(h.deps);
    await opening(h); // the attach of this call honours the request
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(abortedEvents(await h.events())).toHaveLength(1);

    await expect(h.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    await dead.close();
  });

  it("an abort that fails leaves the file; the next beat retries it", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    await b.runtime.abort(PLAN_ID, ORCH);
    await h.quiet();

    const writer = h.parts().writer;
    const append = writer.append.bind(writer);
    let failures = 0;
    vi.spyOn(writer, "append").mockImplementation((batch) => {
      if (failures === 0) {
        failures += 1;
        return Promise.reject(new Error("disk full"));
      }
      return append(batch);
    });
    h.clock.advance(10_000);
    await until(() => failures === 1, "the first abort attempt failed");
    await h.quiet();
    expect(await exists(requestPath(h))).toBe(true);
    expect(h.ledger().status).toBe("running");

    h.clock.advance(10_000);
    await until(() => h.ledger().status === "aborted", "the next beat aborted the plan");
    await until(async () => !(await exists(requestPath(h))), "abort.request cleared");
  });

  it("a plan adopted between the ownership check and the request is E_NOT_OWNER on the fresh read, and no file is written", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    await h.begin();
    const b = requester(h, 200, "host-b");
    const open = b.store.open.bind(b.store);
    vi.spyOn(b.store, "open").mockImplementation(async (id, holder) => {
      // The plan changes hands after b's ownership checks passed and before b sees the lock held.
      await h.parts().writer.append([{ type: "orchestrator-bound", sessionID: "ses-new", reason: "adopt" }]);
      return open(id, holder);
    });

    await expect(b.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_NOT_OWNER" });
    expect(await exists(requestPath(h))).toBe(false);
    expect(h.ledger().status).toBe("running");
    expect(h.ledger().orchestrator.sessionID).toBe("ses-new");
  });

  it("a lock lost again right after the one retry is the refusal the caller got, not a loop", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const foreign = await storeOf(h, new FakeProc(200, "host-b")).open(PLAN_ID, holderOf(ORCH, 200, "host-b", h.clock.iso()));
    const b = requester(h, 300, "host-a");
    const request = vi.spyOn(b.store, "requestAbort").mockRejectedValue(new ExecutorError("E_LOCK_LOST", "the lock moved"));

    await expect(b.runtime.abort(PLAN_ID, ORCH)).rejects.toMatchObject({ code: "E_LOCK_HELD" });
    expect(request).toHaveBeenCalledTimes(2); // the request and its single retry
    expect(await exists(requestPath(h))).toBe(false);
    expect((await h.store.read(PLAN_ID)).status).toBe("running");
    await foreign.close();
  });

  it("a direct abort that finds the holder's beat already aborting the plan waits for it and answers aborted, once", async () => {
    const h = await mk(planOf([task("T1")]));
    const gate = gateQueueAbort(h);
    asHolder(h, 5_000);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested" });
    h.clock.advance(5_000); // the holder's beat honours the request, held at the queue abort
    await until(() => gate.calls() === 1, "the beat's abort reached the queue");

    const direct = h.runtime.abort(PLAN_ID, ORCH); // the owner calls abort on the holder's own process meanwhile
    await pause(150);
    expect(gate.calls()).toBe(1); // it started no second abort
    gate.release();

    expect(await direct).toEqual({ kind: "aborted" });
    await h.quiet();
    expect(gate.calls()).toBe(1);
    expect(abortedEvents(await h.events())).toHaveLength(1);
    expect(illegalTransitions(h)).toEqual([]);
    expect(h.ledger().status).toBe("aborted");
    await until(async () => !(await exists(requestPath(h))), "abort.request cleared");
  });

  it("a heartbeat that reaches a plan already closed does nothing: the request stays for the next holder", async () => {
    const h = await mk(planOf([task("T1")]));
    asHolder(h);
    const beats: Array<(req: AbortRequest) => void | Promise<void>> = [];
    const create = h.store.create.bind(h.store);
    vi.spyOn(h.store, "create").mockImplementation(async (draft, holder) => {
      const w = await create(draft, holder);
      w.onAbortRequest = (cb) => {
        beats.push(cb); // the beat's hand-over is captured so the test can fire it late
      };
      return w;
    });
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested", already: false });
    expect(beats).toHaveLength(1);
    await h.runtime.dispose();
    const request = need(await h.store.readAbortRequest(PLAN_ID), "the pending request");

    await need(beats[0], "the beat callback")(request);
    await pause(20);
    expect(h.logs.filter((l) => l.startsWith("error:") || l.includes("honouring"))).toEqual([]);
    expect(await exists(requestPath(h))).toBe(true);
    expect((await h.store.read(PLAN_ID)).status).toBe("running");
    expect((await h.store.exportPlan(PLAN_ID)).events.some((e) => e.type === "status-changed" && e.to === "aborted")).toBe(false);
  });

  it("an abort that started while the attach read the request file is the one that counts: the attach finds the file and defers to it", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const boundAt = (await h.store.read(PLAN_ID)).orchestrator.boundAt;
    const req = { by: ORCH, boundAt, pid: 200, hostname: "host-b", at: h.clock.iso(), reason: "user-abort" };
    await writeFile(requestPath(h), JSON.stringify(req), "utf8");
    const gate = gateQueueAbort(h);
    const seen = countActivation(h);
    const hold = holdFirstRequestRead(h, "file"); // the attach's read of the request returns the file, but late
    h.runtime = createExecutorRuntime(h.deps);

    const attaching = opening(h);
    await until(() => hold.reads() === 1, "the attach reads the request file");
    const aborting = h.runtime.abort(PLAN_ID, ORCH); // the plan is registered: a direct abort starts meanwhile
    await until(() => gate.calls() === 1, "the direct abort reached the queue");
    hold.release();
    await pause(150);
    expect(gate.calls()).toBe(1); // the attach did not start a second abort for the file it read
    expect(seen.rebuilds()).toBe(0);
    expect(seen.resumes()).toBe(0);

    gate.release();
    expect(await aborting).toEqual({ kind: "aborted" });
    await attaching;
    await h.quiet();
    expect(gate.calls()).toBe(1);
    expect(abortedEvents(await h.events())).toHaveLength(1);
    expect(illegalTransitions(h)).toEqual([]);
    expect(h.logs.filter((l) => l.startsWith("error:"))).toEqual([]);
    expect(h.ledger().status).toBe("aborted");
    expect(await exists(requestPath(h))).toBe(false); // the direct abort cleared it
  });

  it("the abort a holder's beat runs for a request is observed with who asked, from where and when", async () => {
    const rows: ObservationRecord[] = [];
    const observations = createV2Observations({ write: (line) => { rows.push(JSON.parse(line)); } });
    const h = await mk(planOf([task("T1")]), observations);
    asHolder(h);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const b = requester(h, 200, "host-b");
    const asked = await b.runtime.abort(PLAN_ID, ORCH);
    h.clock.advance(10_000);
    await until(() => h.ledger().status === "aborted", "A aborted on its beat");

    observations.flush();
    const aborts = rows.filter((r) => r.family === "scheduler" && r.action === "abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]).toMatchObject({ state: { latch: true, detail: { requestedBy: ORCH, pid: 200, hostname: "host-b", at: atOf(asked) } } });
  });

  it("an owner's adopt whose request could not be honoured yet fails clearly, leaves the request, and a later abort finishes it", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.runtime.dispose();
    const dead = await deadHolder(h);
    const b = requester(h, 200, "host-a", [999]);
    expect(await b.runtime.abort(PLAN_ID, ORCH)).toMatchObject({ kind: "requested", already: false });
    const adopted: string[] = [];
    bindingRecovery(h, adopted);
    // The writer the adopt takes over fails the one batch that aborts the plan (a full disk).
    const takeover = h.store.takeover.bind(h.store);
    vi.spyOn(h.store, "takeover").mockImplementation(async (id, holder, reason) => {
      const w = await takeover(id, holder, reason);
      const append = w.append.bind(w);
      let failed = false;
      vi.spyOn(w, "append").mockImplementation((batch) => {
        const events = typeof batch === "function" ? batch(w.ledger) : batch;
        if (!failed && events.some((e) => e.type === "status-changed" && e.to === "aborted")) {
          failed = true;
          return Promise.reject(new Error("disk full"));
        }
        return append(batch);
      });
      return w;
    });
    h.runtime = createExecutorRuntime(h.deps);

    const err: unknown = await h.runtime.adopt(PLAN_ID, ORCH).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: "E_PLAN_STATE" });
    expect((err as Error).message).toContain("the abort you requested could not be honoured yet");
    expect(adopted).toEqual([]); // the plan was not rebound
    expect(h.logs.some((l) => l.startsWith("error:") && l.includes("could not be honoured") && l.includes("disk full"))).toBe(true);
    expect(h.ledger().status).toBe("running");
    expect(await exists(requestPath(h))).toBe(true);
    expect(abortedEvents(await h.events())).toEqual([]);

    // The plan stayed attached: the owner's abort goes through the writer that is working again.
    expect(await h.runtime.abort(PLAN_ID, ORCH)).toEqual({ kind: "aborted" });
    expect((await h.store.read(PLAN_ID)).status).toBe("aborted");
    expect(abortedEvents(await h.events())).toHaveLength(1);
    expect(await exists(requestPath(h))).toBe(false);
    await dead.close();
  });
});

// #288 status honesty (D9, D11, D15 display, D3 message): the board and `ready` say what is really going on, and an adopt
// and a concurrent open of the same plan never fence each other.
describe("#288 status honesty", () => {
  const manualOnly = (id: TaskId): TaskNode =>
    task(id, { kind: "manual", verify: "none", footprint: { writes: [], reads: [], confidence: "explicit", sources: ["path"] } });
  /** A store over the harness's home as another process `pid` on `host` (same clock). */
  const storeAs = (h: Harness, pid: number, host: string): LedgerStore =>
    createLedgerStore({
      home: join(h.root, "omr-executor"), clock: h.clock, proc: new FakeProc(pid, host), heartbeatMs: 3_600_000, staleMs: 7_200_000, snapshotEvery: 200,
    });
  /** The opening step of a phase-suite entry of phase p1, as the integration queue journals it (queue.ts runSuite). */
  const suiteOpened = (l: Readonly<LedgerV1>, labels: string[]): ExecutorEventInput[] => [{
    type: "integration-step",
    edge: "start",
    entry: { id: `i-${l.seq + 1}`, kind: "phase-suite", phaseId: "p1", taskIds: [], slot: "ci", baseHead: SHA, candidate: SHA },
    step: "phase-suite",
    result: null,
    detail: JSON.stringify({ v: 1, commit: SHA, base: null, commands: labels.map((label) => ({ label, ref: null })) }),
    failingIds: [],
    closes: false,
  }];

  it("status without planId prefers the session's running plan over an older aborted one", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    // An older plan of the same session, aborted: its id sorts first in the store.
    const old = planOf([task("T9", { state: "cancelled" })]);
    old.planId = "2026-11-30-old";
    old.status = "aborted";
    await (await h.store.create(old, h.deps.holder(ORCH))).close();
    // Neither plan is attached (as after a restart that could not attach the running one): the boards come from the store.
    await h.runtime.dispose();

    const board = await h.runtime.status(null, ORCH);
    expect(board.split("\n")[0]).toContain(`Plan ${PLAN_ID} [running]`);
    expect(board).toContain("\nOther plans of this session: 2026-11-30-old (aborted)");
  });

  it("board says the suite is not running when the plan is paused at gate suite-running", async () => {
    const draft = planOf([task("T1", { state: "done" })], { gate: "suite-running" });
    draft.status = "paused";
    const h = await mk(draft);
    await h.begin();

    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain("\nPhase p1: gate suite-running - Phase 1\n  suite: NOT running (plan paused); resume/unpause continues it");
  });

  it("board names the reason of a paused phase parked at gate suite-running", async () => {
    const h = await mk(planOf([task("T1", { state: "done" })], { gate: "suite-running" }));
    await h.begin();
    await h.parts().writer.append([{ type: "phase-paused", phaseId: "p1", paused: true, reason: "the suite resolves to none" }]);

    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain(
      "\nPhase p1: gate suite-running PAUSED - Phase 1\n  suite: NOT running (phase paused: the suite resolves to none); resume/unpause continues it",
    );
  });

  it("board shows the running suite command, commit and elapsed time when a phase-suite entry is open", async () => {
    const h = await mk(planOf([task("T1", { state: "done" })], { gate: "suite-running" }));
    h.deps.runTimeoutMs = () => 600_000;
    await h.begin();
    const startedAt = h.clock.iso();
    await h.parts().writer.append((l) => suiteOpened(l, ["unit", "e2e"]));
    h.clock.advance(65_000);

    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain(
      `\nPhase p1: gate suite-running - Phase 1\n  suite: running unit, e2e at ${SHA.slice(0, 7)} since ${startedAt} (1m 5s; timeout 10m)`,
    );
    // The same from the store, once the plan is no longer attached here.
    await h.runtime.dispose();
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`  suite: running unit, e2e at ${SHA.slice(0, 7)} since ${startedAt} (1m 5s; timeout 10m)`);
  });

  it("status of a plan with an open phase-suite entry reads the journal once, not on every call", async () => {
    const h = await mk(planOf([task("T1", { state: "done" })], { gate: "suite-running" }));
    h.deps.runTimeoutMs = () => 600_000;
    await h.begin();
    const startedAt = h.clock.iso();
    await h.parts().writer.append((l) => suiteOpened(l, ["unit"]));
    const exported = vi.spyOn(h.store, "exportPlan");

    const first = await h.runtime.status(PLAN_ID, ORCH);
    h.clock.advance(5_000);
    const second = await h.runtime.status(PLAN_ID, ORCH);
    expect(first).toContain(`running unit at ${SHA.slice(0, 7)} since ${startedAt}`);
    expect(second).toContain(`running unit at ${SHA.slice(0, 7)} since ${startedAt} (5s;`);
    expect(exported).toHaveBeenCalledTimes(1);
  });

  it("board of a plan this process could not attach says why, and Ready (board and ready tool) is not computed", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    await h.runtime.dispose();
    // Another host holds the plan's live lock: startup cannot attach it.
    const other = await storeAs(h, 100, "host-b").open(PLAN_ID, holderOf(ORCH, 100, "host-b", h.clock.iso()));
    h.runtime = createExecutorRuntime(h.deps);
    await h.runtime.start();
    expect(h.logs.some((l) => l.startsWith(`warn: plan ${PLAN_ID} not attached`))).toBe(true);

    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toMatch(/\nNot attached in this process: [^\n]*host-b/);
    expect(board).toContain("\nReady: (not computed: plan not attached here)");
    expect(board).not.toContain("\nReady:\n");
    expect(await h.runtime.ready(PLAN_ID)).toMatchObject({ launchable: [] }); // the result shape is kept

    const out = await executeRouterPlan(h.runtime, { action: "ready", planId: PLAN_ID }, { sessionID: ORCH });
    expect(out).toContain("launchable not computed");
    expect(out).toContain("host-b");
    expect(out).not.toContain("launchable 0");
    await other.close();
  });

  it("compile of a plan of another repository names its toplevel", async () => {
    const draft = planOf([manualOnly("M1")]);
    draft.repo = { ...draft.repo, toplevel: "C:/other-repo" };
    const h = await mk(draft);
    const err: unknown = await h.begin().then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: "E_INVALID_INPUT" });
    expect((err as Error).message).toContain("compile and run it from a session in C:/other-repo");
  });

  it("adopt and a concurrent planFor of the same detached plan do not fence each other", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    await h.runtime.dispose();
    h.runtime = createExecutorRuntime(h.deps); // the next process, not started: nothing is attached
    const entered = deferred<void>();
    const held = deferred<void>();
    h.deps.recovery = {
      async recover() {
        return [];
      },
      async adopt() {
        entered.resolve();
        await held.promise;
      },
    };
    const adopting = h.runtime.adopt(PLAN_ID, ORCH);
    await entered.promise;
    // An action of the plan's session opens the plan meanwhile (mine -> planFor); residue then refuses the running plan.
    let probed = false;
    const probe = h.runtime.residue(PLAN_ID, "{}", ORCH).then(() => null, (e: unknown) => e);
    void probe.then(() => {
      probed = true;
    });
    for (let i = 0; i < 200 && !probed; i++) await pause(5); // as far as the probe gets while recovery.adopt is held
    held.resolve();
    await adopting;
    expect(await probe).toMatchObject({ code: "E_PLAN_STATE" });

    // Neither open took the other's lock over: one attachment, whose writer still holds the lock.
    const takeovers = (await h.store.exportPlan(PLAN_ID)).events.filter((e) => e.type === "lock-takeover");
    expect(takeovers).toEqual([]);
    await h.runtime.pause(PLAN_ID, ORCH);
    expect((await h.store.read(PLAN_ID)).status).toBe("paused");
  });

  const SHA7 = SHA.slice(0, 7);
  const SHA2_7 = SHA2.slice(0, 7);
  /** The entry of a phase-suite run of phase p1 as the queue journals it (queue.ts runSuite); `candidate` is the commit it runs at. */
  const phaseSuiteEntry = (id: string, candidate: string | null = SHA): IntegrationEntry => ({
    id, kind: "phase-suite", phaseId: "p1", taskIds: [], slot: "ci", baseHead: SHA2, candidate,
  });
  const stepEvent = (
    entry: IntegrationEntry,
    edge: "start" | "end",
    step: IntegrationStep,
    o: { detail?: string | null; closes?: boolean } = {},
  ): ExecutorEventInput => ({
    type: "integration-step", edge, entry, step, result: edge === "end" ? "ok" : null, detail: o.detail ?? null, failingIds: [], closes: o.closes === true,
  });
  const suiteDetail = (labels: string[], commit: string): string =>
    JSON.stringify({ v: 1, commit, base: null, commands: labels.map((label) => ({ label, ref: null })) });
  /** Journals the opening step of a phase-suite entry of p1 (the entry's id is `i-<seq of that step>`); resolves with the id. */
  async function openSuite(h: Harness, o: { detail?: string | null; candidate?: string | null } = {}): Promise<string> {
    let id = "";
    await h.parts().writer.append((l) => {
      id = `i-${l.seq + 1}`;
      return [stepEvent(phaseSuiteEntry(id, o.candidate === undefined ? SHA : o.candidate), "start", "phase-suite", { detail: o.detail ?? null })];
    });
    return id;
  }
  const suiteDraft = (o: { status?: LedgerV1["status"] } = {}): LedgerV1 => {
    const draft = planOf([task("T1", { state: "done" })], { gate: "suite-running" });
    if (o.status !== undefined) draft.status = o.status;
    return draft;
  };

  it("board of a detached plan rebuilds the open suite from the journal: a closed entry is dropped, the rerun step of the open one is named", async () => {
    const h = await mk(suiteDraft());
    h.deps.runTimeoutMs = () => 600_000;
    await h.begin();
    const w = h.parts().writer;
    const a = await openSuite(h, { detail: suiteDetail(["lint"], SHA2) });
    await w.append([stepEvent(phaseSuiteEntry(a), "end", "phase-suite", { closes: true })]); // the first entry ran to its end
    const startedAt = h.clock.iso();
    const b = await openSuite(h, { detail: suiteDetail(["unit"], SHA) });
    await w.append([stepEvent(phaseSuiteEntry(b), "end", "phase-suite")]); // a step that does not close the entry
    await w.append([stepEvent(phaseSuiteEntry(b), "start", "suite-rerun")]); // the entry goes on at its next step
    await h.runtime.dispose();
    h.clock.advance(5_000);

    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain(`\n  suite: running unit at ${SHA7} since ${startedAt} (5s; timeout 10m); step suite-rerun\n`);
    expect(board).not.toContain("lint");
    expect(board).not.toContain("PAUSED");
  });

  it.each([
    [{ scope: "affected", changed: 3 }, "unit [affected tests of 3 changed file(s)]"],
    [{ scope: "full", scopeNote: "package.json changed (test or build configuration)" }, "unit [full suite: package.json changed (test or build configuration)]"],
    [{ scope: "full" }, "unit [full suite]"],
  ])("board names the scope the phase suite opened with (%j)", async (scope, shown) => {
    const h = await mk(suiteDraft());
    h.deps.runTimeoutMs = () => 600_000;
    await h.begin();
    const startedAt = h.clock.iso();
    await openSuite(h, { detail: JSON.stringify({ ...JSON.parse(suiteDetail(["unit"], SHA)) as object, ...scope }) });
    await h.runtime.dispose();
    h.clock.advance(5_000);
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`\n  suite: running ${shown} at ${SHA7} since ${startedAt} (5s; timeout 10m)\n`);
  });

  it("board names the latest pause reason of the journal once no suite entry is open: an earlier, lifted pause is forgotten", async () => {
    const h = await mk(suiteDraft());
    await h.begin();
    const w = h.parts().writer;
    await w.append([{ type: "phase-paused", phaseId: "p1", paused: true, reason: "first reason" }]);
    await w.append([{ type: "phase-paused", phaseId: "p1", paused: false, reason: "" }]);
    const b = await openSuite(h, { detail: suiteDetail(["unit"], SHA) });
    await w.append([
      stepEvent(phaseSuiteEntry(b), "end", "phase-suite", { closes: true }),
      { type: "phase-paused", phaseId: "p1", paused: true, reason: "needs human" },
    ]);

    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain("\nPhase p1: gate suite-running PAUSED - Phase 1\n  suite: NOT running (phase paused: needs human); resume/unpause continues it");
    expect(board).not.toContain("first reason");
  });

  it("board of a detached plan whose journal cannot be read shows no suite line and logs why", async () => {
    const h = await mk(suiteDraft());
    await h.begin();
    await openSuite(h, { detail: suiteDetail(["unit"], SHA) });
    await h.runtime.dispose();
    vi.spyOn(h.store, "exportPlan").mockRejectedValue(new Error("journal boom"));

    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain("\nPhase p1: gate suite-running - Phase 1\n");
    expect(board).not.toContain("suite:");
    expect(h.logs.some((l) => l.startsWith(`warn: status: the journal of ${PLAN_ID} is not readable; suite details are omitted`) && l.includes("journal boom"))).toBe(true);
  });

  it("board of an attached plan whose journal cannot be read still shows the open suite, without commands or start", async () => {
    const h = await mk(suiteDraft());
    h.deps.runTimeoutMs = () => 600_000;
    await h.begin();
    await openSuite(h, { detail: suiteDetail(["unit"], SHA2) });
    vi.spyOn(h.store, "exportPlan").mockRejectedValue(new Error("journal boom"));

    // The attachment knows the entry (commit, step) but not its journaled opening: no labels, no start time.
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`\n  suite: running the phase suite at ${SHA7} (timeout 10m)\n`);
    delete h.deps.runTimeoutMs;
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`\n  suite: running the phase suite at ${SHA7}\n`);
    expect(h.logs.some((l) => l.startsWith("warn: status: the journal of") && l.includes("journal boom"))).toBe(true);
  });

  it("board shows the elapsed time without a timeout when routing.run.timeoutMs is not wired, zero or not a number", async () => {
    const h = await mk(suiteDraft());
    await h.begin();
    const startedAt = h.clock.iso();
    await openSuite(h, { detail: suiteDetail(["unit"], SHA) });
    h.clock.advance(65_000);

    const line = ` since ${startedAt} (1m 5s)\n`;
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`running unit at ${SHA7}${line}`); // not wired
    h.deps.runTimeoutMs = () => 0;
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`running unit at ${SHA7}${line}`);
    h.deps.runTimeoutMs = () => Number.NaN;
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`running unit at ${SHA7}${line}`);
    expect(h.logs.filter((l) => l.includes("routing.run.timeoutMs is not readable"))).toEqual([]);
  });

  it("board writes hour-long elapsed times and timeouts as hours and minutes", async () => {
    const h = await mk(suiteDraft());
    h.deps.runTimeoutMs = () => 3_600_000;
    await h.begin();
    await openSuite(h, { detail: suiteDetail(["unit"], SHA) });
    h.clock.advance(3_661_000);

    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("(1h 1m; timeout 1h)");
    h.deps.runTimeoutMs = () => 7_380_000;
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("(1h 1m; timeout 2h 3m)");
  });

  const suiteDetailCases: Array<{ name: string; detail: string | null; candidate?: string | null; what: string; commit: string }> = [
    { name: "an entry without an opening detail", detail: null, what: "the phase suite", commit: SHA7 },
    { name: "a detail that is JSON but a number", detail: "42", what: "the phase suite", commit: SHA7 },
    { name: "a detail that is JSON null", detail: "null", what: "the phase suite", commit: SHA7 },
    { name: "a detail that is a JSON array", detail: "[1, 2]", what: "the phase suite", commit: SHA7 },
    { name: "a detail whose commands are not a list", detail: JSON.stringify({ commit: SHA2, commands: "unit" }), what: "the phase suite", commit: SHA2_7 },
    {
      name: "a detail whose commands are partly unreadable and whose commit is no string",
      detail: JSON.stringify({ commit: 5, commands: ["unit", null, { label: 7 }, { label: "lint" }] }),
      what: "lint",
      commit: SHA7,
    },
    { name: "an entry with neither candidate nor detail commit", detail: null, candidate: null, what: "the phase suite", commit: SHA2_7 },
  ];
  for (const c of suiteDetailCases) {
    it(`board of ${c.name} shows what can be read of the suite`, async () => {
      const h = await mk(suiteDraft());
      await h.begin();
      await openSuite(h, { detail: c.detail, ...(c.candidate === undefined ? {} : { candidate: c.candidate }) });

      expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`\n  suite: running ${c.what} at ${c.commit} since `);
    });
  }

  it("board of an attached plan forgets a suite entry once it closed and says the queue starts the next one; the journal is read once", async () => {
    const h = await mk(suiteDraft());
    h.deps.runTimeoutMs = () => 600_000;
    await h.begin();
    const id = await openSuite(h, { detail: suiteDetail(["unit"], SHA) });
    const exported = vi.spyOn(h.store, "exportPlan");

    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain(`\n  suite: running unit at ${SHA7} since `);
    await h.parts().writer.append([stepEvent(phaseSuiteEntry(id), "end", "phase-suite", { closes: true })]);
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("\n  suite: NOT running yet (the integration queue starts it)");
    expect(exported).toHaveBeenCalledTimes(1); // the closed entry needed no second read
  });

  it("board says why no suite runs: the plan is aborted, the plan is not attached here, or the phase is paused without a journaled reason", async () => {
    const aborted = await mk(suiteDraft({ status: "aborted" }));
    await aborted.begin();
    expect(await aborted.runtime.status(PLAN_ID, ORCH)).toContain("\nPhase p1: gate suite-running - Phase 1\n  suite: NOT running (plan aborted)\n");

    const detached = await mk(suiteDraft());
    await detached.begin();
    await detached.runtime.dispose();
    expect(await detached.runtime.status(PLAN_ID, ORCH)).toContain("\n  suite: NOT running (plan not attached here)\n");

    const draft = suiteDraft();
    need(draft.phases[0], "phase p1").paused = true; // paused by the ledger itself, no `phase-paused` event in the journal
    const paused = await mk(draft);
    await paused.begin();
    expect(await paused.runtime.status(PLAN_ID, ORCH)).toContain(
      "\nPhase p1: gate suite-running PAUSED - Phase 1\n  suite: NOT running (phase paused); resume/unpause continues it\n",
    );
  });

  it("status without planId ranks the session's plans running > paused > awaiting > finished, newest first, and leaves other sessions' plans out", async () => {
    const h = await mk(planOf([manualOnly("M1")]));
    await h.begin();
    const create = async (id: string, status: LedgerV1["status"], sessionID = ORCH): Promise<void> => {
      const draft = planOf([]);
      draft.planId = id;
      draft.status = status;
      draft.orchestrator = { ...draft.orchestrator, sessionID };
      await (await h.store.create(draft, h.deps.holder(sessionID))).close();
    };
    await create("2026-11-30-old", "aborted");
    await create("2026-12-01-done", "completed");
    await create("2026-12-02-open", "awaiting-approval");
    await create("2026-12-03-paused", "paused");
    await create("2026-12-04-theirs", "paused", "ses-other");

    const board = await h.runtime.status(null, ORCH);
    expect(board.split("\n")[0]).toContain(`Plan ${PLAN_ID} [running]`);
    expect(board).toContain(
      "\nOther plans of this session: 2026-12-03-paused (paused), 2026-12-02-open (awaiting-approval), 2026-12-01-done (completed), 2026-11-30-old (aborted)",
    );
    expect(board).not.toContain("2026-12-04-theirs");

    // The other session sees its own plan only; the attached plan of this session is not its.
    const theirs = await h.runtime.status(null, "ses-other");
    expect(theirs.split("\n")[0]).toContain("Plan 2026-12-04-theirs [paused]");
    expect(theirs).not.toContain("Other plans of this session");
    expect(theirs).not.toContain(`Plan ${PLAN_ID} [`);
    await expect(h.runtime.status(null, "ses-nobody")).rejects.toMatchObject({ code: "E_LEDGER_NOT_FOUND" });
  });
});

// A schedule request that arrives while a plan activates (`p.recovering`) is dropped by `schedule()` itself; `activate` calls
// `schedule(p)` once when the activation ends, so the ready task must launch with no further external event.
describe("a schedule request during activation is not lost", () => {
  /** Wraps the queue `resume()` (activation step 4 of a recovery, the only await of a fresh approve) so the test can hold it open. */
  function holdQueueResume(h: Harness): { entered: Promise<void>; release(): void } {
    const entered = deferred<void>();
    const gate = deferred<void>();
    const collaborators = h.deps.collaborators;
    h.deps.collaborators = (i) => {
      const c = collaborators(i);
      const resume = c.queue.resume.bind(c.queue);
      c.queue.resume = async () => {
        entered.resolve();
        await gate.promise;
        return resume();
      };
      return c;
    };
    return { entered: entered.promise, release: () => gate.resolve() };
  }

  it("approve: a router tool call while the activation waits for the queue resume still launches the ready task afterwards", async () => {
    const draft = planOf([task("T1")]);
    draft.status = "awaiting-approval";
    const h = await mk(draft);
    const hold = holdQueueResume(h);
    await h.begin();
    expect(h.launcher.runs).toHaveLength(0);

    const approving = h.runtime.approve(PLAN_ID, ORCH);
    await hold.entered;
    h.runtime.onRouterToolCall(ORCH);
    h.runtime.onRouterToolCall(ORCH);
    await pause(50);
    expect(h.launcher.runs).toHaveLength(0); // recovering: the request is not served yet

    hold.release();
    await approving;
    // No onRouterToolCall, answer or timer from here: the end of the activation is the only wake.
    await h.runOf("T1", 1);
    expect(h.launcher.runs).toHaveLength(1);
  });

  it("restart: a request (and a gate that opens) while recovery is held launches the ready task when recovery ends", async () => {
    const h = await mk(planOf([task("T1")]));
    h.launcher.gateValue = staleGate("stale-context:boot:1"); // T1 is ready but nothing launches
    await h.begin();
    await until(() => h.hosts.delivered.length === 1, "stale-context wake");
    await h.runtime.dispose();
    expect(h.launcher.runs).toHaveLength(0);

    const hold = holdQueueResume(h);
    h.runtime = createExecutorRuntime(h.deps);
    const starting = h.runtime.start();
    await hold.entered;
    h.launcher.gateValue = OK_GATE; // the root's context was captured during the recovery
    h.runtime.onRouterToolCall(ORCH);
    await pause(50);
    expect(h.launcher.runs).toHaveLength(0);

    hold.release();
    await starting;
    await h.runOf("T1", 1);
    expect(h.launcher.runs).toHaveLength(1);
  });
});

// An activation that throws (a pin, the lease rebuild, a ledger append or the queue inside `recoverPlan`) never leaves a plan
// `running` with nothing scheduled, and never ticks one whose recovery is half done: it is paused with one critical item and the
// user's `resume` runs the activation again.
describe("an activation that throws pauses the plan and resume retries it", () => {
  const openItems = (h: Harness): InboxItem[] => h.ledger().inbox.filter((i) => i.answer === null);

  /** Makes the first `times` pins throw `pin boom`; the later ones record as usual. */
  function failPins(h: Harness, times: number): void {
    const pin = h.deps.pinOrchestrator;
    let left = times;
    h.deps.pinOrchestrator = (sessionID) => {
      if (left > 0) {
        left -= 1;
        throw new Error("pin boom");
      }
      return pin(sessionID);
    };
  }

  /** Makes the plan's queue refuse `enqueue` (E_PLAN_STATE, as a disposing queue does) while `refuse.on`; `recoverPlan` step 9 does not catch it. */
  function refuseEnqueue(h: Harness): { on: boolean } {
    const refuse = { on: true };
    const collaborators = h.deps.collaborators;
    h.deps.collaborators = (i) => {
      const c = collaborators(i);
      const enqueue = c.queue.enqueue.bind(c.queue);
      c.queue.enqueue = (ids) => {
        if (refuse.on) throw new ExecutorError("E_PLAN_STATE", "queue refuses enqueue");
        enqueue(ids);
      };
      return c;
    };
    return refuse;
  }

  /** Every writer the store hands out refuses `append` once `broken.on`; `closes` counts the `close()` calls the runtime made. */
  function breakableLedger(h: Harness): { on: boolean; closes: number } {
    const broken = { on: false, closes: 0 };
    const guarded = (w: LedgerWriter): LedgerWriter =>
      new Proxy(w, {
        get(target, prop) {
          if (prop === "append" && broken.on) {
            return async (): Promise<never> => {
              throw new Error("disk full");
            };
          }
          const v: unknown = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        },
        // `holdWriter` replaces `close` on the writer it is given: count the calls of what it installs.
        set(target, prop, value: unknown) {
          if (prop === "close" && typeof value === "function") {
            target.close = async (): Promise<void> => {
              broken.closes += 1;
              await value();
            };
            return true;
          }
          return Reflect.set(target, prop, value);
        },
      });
    const real = h.deps.store;
    h.deps.store = {
      ...real,
      create: async (draft, holder) => guarded(await real.create(draft, holder)),
      open: async (planId, holder) => guarded(await real.open(planId, holder)),
    };
    return broken;
  }

  it("approve: the activation throws; the plan is paused with one critical item, nothing launches, and resume activates it and launches", async () => {
    const draft = planOf([task("T1")]);
    draft.status = "awaiting-approval";
    const h = await mk(draft);
    await h.begin();
    failPins(h, 1);

    // The caller is told: the tool prints "approved, but activation failed" from this report, never "approved and running".
    expect(await h.runtime.approve(PLAN_ID, ORCH)).toEqual({ activationFailed: "pin boom" });
    await h.quiet();

    expect(h.ledger().status).toBe("paused");
    const open = openItems(h);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: "failure", severity: "critical", taskId: null });
    expect(open[0]?.text).toContain("pin boom");
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.logs.some((l) => l.startsWith("error: activation of plan") && l.includes("pin boom"))).toBe(true);
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("pin boom");

    expect(await h.runtime.resume(PLAN_ID, ORCH)).toBeUndefined(); // a resume that activates reports nothing
    await h.runOf("T1", 1);
    expect(h.ledger().status).toBe("running");
    expect(h.pins).toEqual([ORCH]);
  });

  it("resume: an activation that fails again reports it, keeps the plan paused and launches nothing", async () => {
    const draft = planOf([task("T1")]);
    draft.status = "awaiting-approval";
    const h = await mk(draft);
    await h.begin();
    failPins(h, 2);

    expect(await h.runtime.approve(PLAN_ID, ORCH)).toEqual({ activationFailed: "pin boom" });
    expect(await h.runtime.resume(PLAN_ID, ORCH)).toEqual({ activationFailed: "pin boom" });
    await h.quiet();
    expect(h.ledger().status).toBe("paused");
    expect(h.launcher.runs).toHaveLength(0);

    expect(await h.runtime.resume(PLAN_ID, ORCH)).toBeUndefined(); // the third activation succeeds
    await h.runOf("T1", 1);
    expect(h.ledger().status).toBe("running");
  });

  it("restart: recoverPlan throws; the plan is paused with one critical item, nothing is ticked, and resume recovers it again", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await toVerified(h, "T1");
    expect(h.launcher.runs).toHaveLength(1);

    const refuse = refuseEnqueue(h);
    await h.restart();
    await h.quiet();

    expect(h.ledger().status).toBe("paused");
    const open = openItems(h);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: "failure", severity: "critical" });
    expect(open[0]?.text).toContain("queue refuses enqueue");
    expect(h.launcher.runs).toHaveLength(1);
    expect(h.parts().queue.queued()).toEqual([]);
    expect(h.logs.some((l) => l.startsWith("error: activation of plan") && l.includes("queue refuses enqueue"))).toBe(true);

    refuse.on = false;
    await h.runtime.resume(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("running");
    expect(h.parts().queue.queued()).toContain("T1"); // the recovery ran again, to its end (step 9 enqueues the verified task)
  });

  it("the ledger refuses the pause too: the plan ends unattached, the board says why, and the error reaches the caller", async () => {
    const draft = planOf([task("T1")]);
    draft.status = "awaiting-approval";
    const h = await mk(draft);
    const broken = breakableLedger(h);
    await h.begin();
    h.deps.pinOrchestrator = () => {
      broken.on = true; // the disk fails as the activation starts: its pause cannot be journaled either
      throw new Error("pin boom");
    };

    await expect(h.runtime.approve(PLAN_ID, ORCH)).rejects.toMatchObject({
      code: "E_PLAN_STATE",
      message: expect.stringContaining("pin boom"),
    });
    await h.quiet();

    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(h.launcher.runs).toHaveLength(0);
    expect(h.logs.some((l) => l.startsWith("error: plan") && l.includes("could not be paused") && l.includes("disk full"))).toBe(true);
    // `closePlan` closed the writer: `attachOpened` does not close it a second time (no call, so no error to catch and log).
    expect(broken.closes).toBe(1);
    expect(h.logs.filter((l) => l.includes("could not be closed"))).toEqual([]);
    broken.on = false;
    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain("Not attached in this process");
    expect(board).toContain("pin boom");
    expect(board).toContain("disk full");
  });
});

describe("helpers exported by runtime.ts", () => {
  it("createLeaseService maps the registry's answers and never passes [] to acquireWrite", () => {
    const reg = new RegistryDouble([]);
    const svc = createLeaseService(PLAN_ID, reg);

    expect(svc.acquireTask({ taskId: "T1", tree: "C:/s1", writes: [] })).toEqual({ ok: true });
    expect(reg.acquires).toEqual([]);
    expect(svc.acquireTask({ taskId: "T1", tree: "C:/s1", writes: ["a.ts"] })).toEqual({ ok: true });
    expect(reg.acquires).toEqual([{ taskRef: "plan-one:T1", tree: "C:/s1", writes: ["a.ts"] }]);
    expect(svc.holder("a.ts")).toEqual({ planId: PLAN_ID, taskId: "T1", holderID: "plan:plan-one:T1" });

    reg.plant("b.ts", "ses-x", null);
    expect(svc.acquireTask({ taskId: "T2", tree: "C:/s2", writes: ["b.ts"] })).toEqual({
      ok: false,
      reason: "held",
      holders: [{ planId: null, taskId: null, holderID: "ses-x" }],
    });
    expect(reg.heldBy("plan-one:T2")).toEqual([]);

    svc.releaseTask("T1");
    expect(svc.holder("a.ts")).toBeNull();
  });

  it("createLeaseService: non-held refusals keep their reason; a held answer with no holders names 'unknown'; odd task refs lose their plan", () => {
    const reg = new RegistryDouble([]);
    const svc = createLeaseService(PLAN_ID, reg);
    const refusal = (r: ReturnType<LeaseRegistryPort["acquireWrite"]>) => (): ReturnType<LeaseRegistryPort["acquireWrite"]> => r;

    reg.acquireWrite = refusal({ ok: false, reason: "cap", message: "too many" });
    expect(svc.acquireTask({ taskId: "T1", tree: "C:/s1", writes: ["a.ts"] })).toEqual({ ok: false, reason: "cap", message: "too many" });
    reg.acquireWrite = refusal({ ok: false, reason: "held", holders: [] });
    expect(svc.acquireTask({ taskId: "T1", tree: "C:/s1", writes: ["a.ts"] })).toEqual({
      ok: false,
      reason: "held",
      holders: [{ planId: null, taskId: null, holderID: "unknown" }],
    });

    // taskRef shapes: no colon, leading colon and trailing colon are not plan refs; a proper one splits at the first colon.
    reg.plant("nocolon.ts", "h1", "nocolon");
    reg.plant("lead.ts", "h2", ":T9");
    reg.plant("trail.ts", "h3", "plan-one:");
    reg.plant("ok.ts", "h4", "plan-two:T7");
    expect(svc.holder("nocolon.ts")).toEqual({ planId: null, taskId: null, holderID: "h1" });
    expect(svc.holder("lead.ts")).toEqual({ planId: null, taskId: null, holderID: "h2" });
    expect(svc.holder("trail.ts")).toEqual({ planId: null, taskId: null, holderID: "h3" });
    expect(svc.holder("ok.ts")).toEqual({ planId: "plan-two", taskId: "T7", holderID: "h4" });
  });

  it("createLeaseService.rebuild labels a non-held refusal as lease-<reason>", () => {
    const reg = new RegistryDouble([]);
    reg.acquireWrite = () => ({ ok: false, reason: "invalid", message: "bad path" });
    const svc = createLeaseService(PLAN_ID, reg);
    const failed = svc.rebuild([
      { id: "T1", slot: "slot-1", tree: "C:/s1", footprint: { writes: ["a.ts"], reads: [], confidence: "explicit", sources: ["path"] } },
    ]);
    expect(failed).toEqual([{ taskId: "T1", holders: [{ planId: null, taskId: null, holderID: "lease-invalid" }] }]);
  });

  it("createLeaseService.rebuild re-takes held slots and reports what it cannot", () => {
    const reg = new RegistryDouble([]);
    const svc = createLeaseService(PLAN_ID, reg);
    reg.plant("a.ts", "ses-x", null);
    const fp = (w: string[]): { writes: string[]; reads: string[]; confidence: "explicit"; sources: Array<"path"> } => ({
      writes: w,
      reads: [],
      confidence: "explicit",
      sources: ["path"],
    });
    const failed = svc.rebuild([
      { id: "T1", slot: "slot-1", tree: "C:/s1", footprint: fp(["a.ts"]) },
      { id: "T2", slot: "slot-2", tree: "C:/s2", footprint: fp(["b.ts"]) },
      { id: "T3", slot: null, tree: null, footprint: fp(["c.ts"]) },
    ]);
    expect(failed).toEqual([{ taskId: "T1", holders: [{ planId: null, taskId: null, holderID: "ses-x" }] }]);
    expect(reg.heldBy("plan-one:T2")).toEqual(["b.ts"]);
    expect(reg.heldBy("plan-one:T3")).toEqual([]);
  });

  it("commitTaskInSlot: clean tree -> unchanged; dirty -> branch, add, commit, rev-parse; no identity -> E_IDENTITY", async () => {
    const slot: SlotLease = { slot: "slot-1", path: slotPathOf("slot-1"), planId: PLAN_ID, owner: "o", commit: SHA };
    const input = { slot, branch: "omr/plan-one/t/T1", message: "T1: title (attempt 1)", timeoutMs: 1000 };

    const clean = new GitDouble();
    clean.dirty = () => false;
    expect(await commitTaskInSlot(clean, input)).toEqual({ changed: false });
    expect(clean.calls.map((c) => c.args[0])).toEqual(["status"]);

    const dirty = new GitDouble();
    expect(await commitTaskInSlot(dirty, input)).toEqual({ changed: true, commit: "1".padStart(40, "e") });
    expect(dirty.calls.map((c) => c.args.join(" "))).toEqual([
      "status --porcelain",
      "switch -C omr/plan-one/t/T1",
      "add -A",
      "commit --no-verify --no-gpg-sign -m T1: title (attempt 1)",
      "rev-parse HEAD",
    ]);
    expect(dirty.calls.every((c) => c.cwd === slot.path)).toBe(true);

    const anon = new GitDouble();
    anon.failOn = { verb: "commit", stderr: "*** Please tell me who you are." };
    await expect(commitTaskInSlot(anon, input)).rejects.toMatchObject({ code: "E_IDENTITY" });
    const broken = new GitDouble();
    broken.failOn = { verb: "add", stderr: "fatal: index locked" };
    await expect(commitTaskInSlot(broken, input)).rejects.toMatchObject({ code: "E_GIT" });
  });
});
