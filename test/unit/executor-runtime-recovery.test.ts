// Runtime-harness tests of the phase-4.2 memo §10 (plan task 4.2.5): start and locks (L2), R1a probation, the D11
// commit trailer, the approve-path integration resume (§9), same-process adopt (D12) and the breaker evaluated at
// activation (B5). The harness is a trimmed copy of test/unit/executor-runtime.test.ts: the real LedgerStore in a temp
// dir, the real Scheduler, CapacityController and RecoveryService; typed doubles for everything else. All time comes
// from TestClock; a "restart" disposes the runtime and builds a new one with a fresh launcher (a new process).
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { createV2Runtime } from "../../src/compat/v2-client.js";
import { createCapacityController } from "../../src/executor/capacity.js";
import { PlanSlotPools } from "../../src/executor/create.js";
import { createLedgerStore } from "../../src/executor/ledger.js";
import { taskBranchName } from "../../src/executor/git.js";
import { createTaskLauncher, type PlanBindInput, type PlanRoleBindings } from "../../src/executor/launch.js";
import {
  createRecoveryService,
  RECOVERY_LIVENESS_MS,
  RECOVERY_POLL_MS,
  type RecoveryDeps,
  type RecoveryEngine,
} from "../../src/executor/recovery.js";
import { createV2Observations, type ObservationRecord } from "../../src/compat/v2-observations.js";
import {
  attemptTrailer,
  CLOSE_WAIT_WARN_MS,
  COLLECT_RETRY_BASE_MS,
  commitTaskInSlot,
  createExecutorRuntime,
  realCollaborators,
  type CollaboratorInput,
  type ExecutorRuntimeHandle,
  type LeaseRegistryPort,
  type PlanCollaborators,
  type PlanTaskContext,
  type RuntimeDeps,
} from "../../src/executor/runtime.js";
import { createScheduler } from "../../src/executor/schedule.js";
import type { VerifyTreeSweep } from "../../src/executor/verify-trees.js";
import { defaultSlotsDir } from "../../src/executor/slots/pool.js";
import { ownerCheckQueue, type OwnerCheckQueue } from "../helpers/owner-check-queue.js";
import {
  ExecutorError,
  formatInboxId,
  isFindingsReport,
  nextInboxNumber,
  type Attempt,
  type ChildEnd,
  type Clock,
  type Edge,
  type ExecutorEvent,
  type ExecutorEventInput,
  type FindingsReport,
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
  type PhaseId,
  type PlanCompiler,
  type ProcOpts,
  type ProcessResult,
  type QaLoop,
  type ReconcileAction,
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
import { removeDirWhenReleased } from "../helpers/remove-dir.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA = "c".repeat(40);
const HEAD_SHA = "e".repeat(40);
const SLOT_ROOT = "C:/omr-rt";
const ORCH = "ses-0";
const PROVIDER = "prov";
const REPO = "C:/repo";
const HALT_TEXT = "integration branch tip does not match integration.head; fix it, then resume";
const POLL_MS = 10_000;
const LIVENESS_MS = 60_000;

// ---------------------------------------------------------------------------------------------------------------
// Clock and small helpers
// ---------------------------------------------------------------------------------------------------------------

/** Manual clock: time moves only with `advance`; due timers run in order, each at its own due time. */
class TestClock implements Clock {
  private ms = Date.parse(T0);
  private nextId = 1;
  private rand = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  /** The delay of every timer armed so far, in order (a deterministic signal of a deferred step). */
  readonly armed: number[] = [];
  now(): number {
    return this.ms;
  }
  iso(ms?: number): string {
    return new Date(ms ?? this.ms).toISOString();
  }
  setTimer(ms: number, fn: () => void): { readonly id: number } {
    const id = this.nextId++;
    this.armed.push(ms);
    this.timers.set(id, { at: this.ms + Math.max(0, ms), fn });
    return { id };
  }
  clearTimer(h: { readonly id: number }): void {
    this.timers.delete(h.id);
  }
  randomHex(bytes: number): string {
    this.rand += 1;
    return (0xabc000 + this.rand).toString(16).padStart(bytes * 2, "0");
  }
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
}

type CallLog = string[];

function need<T>(v: T | null | undefined, what: string): T {
  if (v === null || v === undefined) throw new Error(`missing ${what}`);
  return v;
}

function deferred<T>(): { promise: Promise<T>; resolve(v: T): void } {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve: (v) => resolve(v) };
}

async function pause(ms: number): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, ms));
}

/** Wall-clock bound of `until`, below the 30 s test timeout so a wait that never ends fails with its state. */
const UNTIL_MS = 20_000;

async function until(pred: () => boolean | Promise<boolean>, what: string, state?: () => unknown): Promise<void> {
  const deadline = Date.now() + UNTIL_MS;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await pause(2);
  }
  let seen = "";
  if (state !== undefined) {
    try {
      seen = `; state: ${JSON.stringify(state())}`;
    } catch (e) {
      seen = `; state unreadable: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  throw new Error(`timed out waiting for ${what}${seen}`);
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

function planOf(tasks: TaskNode[], edges: Edge[] = []): LedgerV1 {
  const d = buildDraft(0);
  d.config = { ...d.config, wakeDebounceMs: 1000, capacityCooldownMs: 10_000 };
  d.integration = { ...d.integration, head: SHA };
  d.repo = { ...d.repo, toplevel: REPO };
  d.sharedContext = "shared notes";
  for (const t of tasks) d.tasks[t.id] = t;
  d.edges = edges;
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

// ---------------------------------------------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------------------------------------------

class SlotPoolDouble implements SlotPool {
  readonly byOwner = new Map<string, SlotLease>();
  readonly records = new Map<string, SlotRecord>();
  readonly released: string[] = [];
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
    return lease;
  }
  async acquireSpecial(): Promise<SlotLease> {
    throw new Error("acquireSpecial is not used by the runtime");
  }
  async reset(slot: string): Promise<void> {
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
  async gc(): Promise<{ removed: string[]; reported: string[] }> {
    return { removed: [], reported: [] };
  }
  /** The slot marker (R2): the plan and task the slot is leased to. */
  marker(slot: string): { planId: string; taskId: TaskId } | null {
    for (const l of this.byOwner.values()) {
      if (l.slot !== slot && l.path !== slot) continue;
      const taskId = l.owner.split(":")[2];
      return taskId === undefined ? null : { planId: l.planId, taskId };
    }
    return null;
  }
}

class RegistryDouble implements LeaseRegistryPort {
  readonly held = new Map<string, { holderID: string; taskRef: string | null }>();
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
    return { ok: true };
  }
  releaseTask(taskRef: string): void {
    for (const [p, h] of [...this.held]) if (h.taskRef === taskRef) this.held.delete(p);
  }
  holderOf(path: string): { holderID: string; taskRef: string | null } | null {
    return this.held.get(path) ?? null;
  }
}

/** IntegrationQueue: records calls; `resume` halts like the real queue (A2-5) while `cfg.halt` is set. */
class QueueDouble implements IntegrationQueue {
  readonly enqueued: TaskId[][] = [];
  resumes = 0;
  /** QA-4.2-3: `dispose` calls; a disposed queue's lanes stop (no enqueue is recorded any more). */
  disposed = 0;
  constructor(
    private readonly log: CallLog,
    private readonly writer: LedgerWriter,
    private readonly cfg: QueueCfg,
    private readonly clock: Clock,
  ) {}
  enqueue(ids: readonly TaskId[]): void {
    if (this.disposed > 0) {
      this.log.push(`queue.enqueue-after-dispose:${ids.join(",")}`);
      return;
    }
    this.enqueued.push([...ids]);
    this.log.push(`queue.enqueue:${ids.join(",")}`);
  }
  async resume(): Promise<ResumeReport> {
    this.resumes += 1;
    this.log.push(`queue.resume:${this.resumes}`);
    if (this.cfg.reject) throw new Error("integration slot unavailable");
    if (!this.cfg.halt) return { completed: [], rolledBack: [], halted: false, entries: [] };
    await this.writer.append((l) => {
      const ev: ExecutorEventInput[] = [];
      if (l.status === "running") ev.push({ type: "status-changed", from: "running", to: "paused", reason: "integration-halt" });
      if (!l.inbox.some((i) => i.answer === null && i.text === HALT_TEXT)) {
        const item: InboxItem = {
          id: formatInboxId("failure", nextInboxNumber(l)),
          kind: "failure",
          severity: "blocking",
          taskId: null,
          text: HALT_TEXT,
          options: [],
          answer: null,
          createdAt: this.clock.iso(),
        };
        ev.push({ type: "inbox-added", item });
      }
      return ev;
    });
    return { completed: [], rolledBack: [], halted: true, entries: [] };
  }
  async checkPhase(): Promise<void> {}
  async land(): Promise<{ landed: boolean; inbox: InboxItem | null }> {
    return { landed: true, inbox: null };
  }
  async abort(): Promise<void> {}
  queued(): readonly TaskId[] {
    return this.enqueued.flat();
  }
  /** When set, `dispose` waits for it (a same-process adopt's re-attach window stays open meanwhile). */
  disposeGate: Promise<void> | null = null;
  async dispose(): Promise<void> {
    this.disposed += 1;
    this.log.push("queue.dispose");
    if (this.disposeGate !== null) await this.disposeGate;
  }
}

/** Queue double switches: `halt` halts `resume` (A2-5), `reject` makes it reject (QA-4.2-6). */
interface QueueCfg {
  halt: boolean;
  reject: boolean;
}

/** UnattendedPolicy over the real writer (as in executor-runtime.test.ts): park journals the P rows. */
class PolicyDouble implements UnattendedPolicy {
  readonly raised: Array<Omit<InboxItem, "id" | "createdAt" | "answer"> & { answer?: string }> = [];
  readonly counted: Array<{ phaseId: PhaseId; taskId: TaskId | null; n: number; outcome: Attempt["outcome"] }> = [];
  constructor(
    private readonly writer: LedgerWriter,
    private readonly clock: Clock,
  ) {}
  async raise(i: Omit<InboxItem, "id" | "createdAt" | "answer"> & { answer?: string }): Promise<InboxItem> {
    this.raised.push(i);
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
  async park(taskId: TaskId, cause: "escalate" | "ambiguity" | "qa-unparsable" | "exhausted", text: string): Promise<InboxItem> {
    return this.raise({ kind: "failure", severity: "blocking", taskId, text: `${cause}: ${text}`, options: [] });
  }
  async answer(): Promise<{ resumed: TaskId | null }> {
    return { resumed: null };
  }
  async unblock(): Promise<TaskId[]> {
    return [];
  }
  /** The runtime call site of each `recordAttempt` (its runtime.ts frames), for assertion messages. */
  readonly sites: string[] = [];
  async recordAttempt(phaseId: PhaseId, a: Attempt): Promise<{ tripped: boolean }> {
    const frames = (new Error("site").stack ?? "")
      .split("\n")
      .slice(1)
      .map((s) => s.trim())
      .filter((s) => s.includes("runtime.ts"));
    this.sites.push(frames.slice(0, 3).join(" <- ") || "unknown");
    const owner = Object.values(this.writer.ledger.tasks).find((t) => t.attempts.some((x) => x.nonce === a.nonce));
    this.counted.push({ phaseId, taskId: owner?.id ?? null, n: a.n, outcome: a.outcome });
    return { tripped: false };
  }
}

class QaDouble implements QaLoop {
  parse(text: string): { ok: true; report: FindingsReport } | { ok: false; error: string } {
    try {
      const v: unknown = JSON.parse(text);
      return isFindingsReport(v) ? { ok: true, report: v } : { ok: false, error: "does not match the findings schema" };
    } catch {
      return { ok: false, error: "not JSON" };
    }
  }
  async onQaResult(): Promise<"passed" | "next-round" | "cap-reached"> {
    return "passed";
  }
  async onAwaitingQa(): Promise<void> {}
  async onCapAnswer(): Promise<"passed" | "next-round"> {
    return "passed";
  }
}

/** GitRunner: a commit becomes the slot's HEAD message (`log -1 --format=%B`); `rev-parse` answers `head`. */
class GitDouble implements GitRunner {
  readonly calls: Array<{ args: readonly string[]; cwd: string }> = [];
  dirty: (cwd: string) => boolean = () => true;
  headBody = "base\n";
  head = HEAD_SHA;
  /** QA-4.2-13: what `git log --grep=<trailer>` finds (a commit id, or "" for none). */
  trailerCommit = "";
  /** QA-4.2-32: the trailer commit is reachable from another ref only: the task-branch search misses it, `--all` finds it. */
  trailerOffBranch = false;
  /** R2-pre-3 (#187): this verb exits 128 with `stderr` (as git does when it cannot do the work). */
  failOn: { verb: string; stderr: string } | null = null;
  /** `rev-parse --git-path <name>` (the slot's lock path, #229: a lock is removed only when git's failure quotes it). */
  gitPathOf: (cwd: string, name: string) => string = (_cwd, name) => `.git/${name}`;
  async run(args: readonly string[], o: ProcOpts): Promise<ProcessResult> {
    this.calls.push({ args: [...args], cwd: o.cwd });
    const verb = args[0] ?? "";
    const ok = (stdout = ""): ProcessResult => ({ code: 0, signal: null, stdout, stderr: "", truncated: false, durationMs: 0 });
    if (this.failOn !== null && this.failOn.verb === verb) return { ...ok(), code: 128, stderr: this.failOn.stderr };
    if (verb === "worktree") return ok(`worktree ${REPO}\nHEAD ${SHA}\nbranch refs/heads/main\n`);
    if (verb === "config") return { ...ok(), code: 1 };
    if (verb === "status") return ok(this.dirty(o.cwd) ? " M src/a.ts\n" : "");
    if (verb === "log" && args.some((a) => a.startsWith("--grep="))) {
      const found = this.trailerCommit !== "" && (args.includes("--all") || !this.trailerOffBranch);
      return ok(found ? `${this.trailerCommit}\n` : "");
    }
    if (verb === "log") return ok(this.headBody);
    if (verb === "rev-parse" && args[1] === "--git-path") return ok(`${this.gitPathOf(o.cwd, args[2] ?? "")}\n`);
    if (verb === "rev-parse") return ok(`${this.head}\n`);
    if (verb === "commit") this.headBody = `${args.filter((_, i) => args[i - 1] === "-m").join("\n\n")}\n`;
    return ok();
  }
  verbsSince(mark: number): string[] {
    return this.calls.slice(mark).map((c) => c.args.join(" "));
  }
}

class HostsDouble implements HostSessions {
  readonly contexts = new Map<string, HostSessionContext>();
  readonly gone = new Set<string>();
  activityValue: "active" | "inactive" | "unknown" = "unknown";
  readonly interrupts: string[] = [];
  /** `interrupt:<sid>` and `context:<sid>` in call order (the liveness reads of a stop follow its interrupt). */
  readonly ops: string[] = [];
  interruptImpl: (sessionID: string) => Promise<void> = async () => undefined;
  readonly listeners = new Set<(e: HostSessionEvent) => void>();
  async get(sessionID: string): Promise<{ id: string; parentID: string | null } | null> {
    return this.gone.has(sessionID) ? null : { id: sessionID, parentID: ORCH };
  }
  async context(sessionID: string): Promise<HostSessionContext> {
    this.ops.push(`context:${sessionID}`);
    return this.contexts.get(sessionID) ?? { messages: [] };
  }
  async activity(): Promise<"active" | "inactive" | "unknown"> {
    return this.activityValue;
  }
  async interrupt(sessionID: string): Promise<void> {
    this.interrupts.push(sessionID);
    this.ops.push(`interrupt:${sessionID}`);
    await this.interruptImpl(sessionID);
  }
  async synthetic(): Promise<void> {}
  async move(): Promise<void> {}
  onEvent(listener: (e: HostSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  emit(e: HostSessionEvent): void {
    for (const l of [...this.listeners]) l(e);
  }
  /** Appends messages to a child's context (what a poll sees). */
  say(sessionID: string, ...messages: HostSessionContext["messages"]): void {
    const cur = this.contexts.get(sessionID) ?? { messages: [] };
    this.contexts.set(sessionID, { messages: [...cur.messages, ...messages] });
  }
}

/** PlanRoleBindings: records binds and evictions (QA-4.2-18/-23). */
class BindingsDouble implements PlanRoleBindings {
  readonly binds: PlanBindInput[] = [];
  readonly evicted: string[] = [];
  bind(i: PlanBindInput): void {
    this.binds.push(i);
  }
  evict(childSessionID: string): void {
    this.evicted.push(childSessionID);
  }
}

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
  route: (t) => ({ agent: t.route.role, model: { providerID: PROVIDER, modelID: "model-1", variant: null }, provider: PROVIDER, heavy: false }),
};

class RunDouble {
  childSessionID: string | null = null;
  settled = false;
  readonly confirmation = deferred<LaunchConfirmation>();
  readonly completion = deferred<ChildEnd>();
  constructor(
    readonly req: LaunchRequest,
    readonly hooks: LaunchHooks,
    private readonly clock: Clock,
  ) {}
  async child(sessionID: string): Promise<void> {
    this.childSessionID = sessionID;
    await this.hooks.onChildCreated(sessionID);
    this.confirmation.resolve({ kind: "confirmed", childSessionID: sessionID, latencyMs: 1 });
  }
  end(e: ChildEnd): void {
    if (this.settled) return;
    this.settled = true;
    this.completion.resolve(e);
  }
  complete(text: string): void {
    this.end({ kind: "completed", childSessionID: this.childSessionID ?? "ses-unknown", text, endedAt: this.clock.iso() });
  }
}

class LauncherDouble implements TaskLauncher {
  gateValue: LaunchGate = OK_GATE;
  readonly runs: RunDouble[] = [];
  constructor(
    private readonly log: CallLog,
    private readonly clock: Clock,
  ) {}
  gate(_orchestratorSessionID: string): LaunchGate {
    return this.gateValue;
  }
  launch(req: LaunchRequest, hooks: LaunchHooks): LaunchHandle {
    this.log.push(`launcher.launch:${req.taskId}#${req.attempt}`);
    const run = new RunDouble(req, hooks, this.clock);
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
    const run = this.runs.find((r) => r.req.taskId === taskId && r.req.attempt === attempt);
    run?.end({ kind: "interrupted", childSessionID: run.childSessionID, reason, endedAt: this.clock.iso() });
  }
  inFlight(): ReadonlyArray<{ taskId: TaskId; attempt: number; childSessionID: string | null; startedAt: string }> {
    return this.runs.filter((r) => !r.settled).map((r) => ({ taskId: r.req.taskId, attempt: r.req.attempt, childSessionID: r.childSessionID, startedAt: T0 }));
  }
  async dispose(): Promise<void> {}
  runOf(taskId: TaskId, attempt: number): RunDouble | undefined {
    return this.runs.find((r) => r.req.taskId === taskId && r.req.attempt === attempt);
  }
  /** Settles every run without journaling anything (test end). */
  releaseAll(): void {
    this.gateValue = DISPOSED_GATE;
    for (const r of this.runs) {
      r.confirmation.resolve({ kind: "confirmed", childSessionID: r.childSessionID ?? "ses-none", latencyMs: 0 });
      r.end({ kind: "interrupted", childSessionID: r.childSessionID, reason: "dispose", endedAt: this.clock.iso() });
    }
  }
}

class CompilerDouble implements PlanCompiler {
  constructor(private readonly draft: LedgerV1) {}
  async compile(_planPath: string, opts: { orchestratorSessionID: string }): ReturnType<PlanCompiler["compile"]> {
    const draft: LedgerV1 = JSON.parse(JSON.stringify(this.draft)) as LedgerV1;
    draft.orchestrator = { sessionID: opts.orchestratorSessionID, boundAt: T0 };
    return {
      draft,
      summary: { tasks: 0, phases: 0, edges: 0, workMs: 0, criticalPathMs: 0, width: 1, expectedMakespanMs: 0, manual: [], warnings: [] },
    };
  }
  mergeResidue(): ReturnType<PlanCompiler["mergeResidue"]> {
    throw new ExecutorError("E_RESIDUE", "not used");
  }
  addTasks(): ReturnType<PlanCompiler["addTasks"]> {
    throw new ExecutorError("E_CYCLE", "not used");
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
  /** M1/G-1: the queue's `releaseSlot` hook the runtime supplied (`IntegrationQueueDeps.releaseSlot`). */
  releaseSlot: CollaboratorInput["releaseSlot"];
}

interface Harness {
  root: string;
  clock: TestClock;
  proc: FakeProc;
  log: CallLog;
  logs: string[];
  store: LedgerStore;
  slots: SlotPoolDouble;
  launcher: LauncherDouble;
  verifier: VerifierDouble;
  git: GitDouble;
  hosts: HostsDouble;
  queueCfg: QueueCfg;
  /** The launcher's binding port (QA-4.2-18/-23): every bind and evict the runtime made. */
  bindings: BindingsDouble;
  deps: RuntimeDeps;
  runtime: ExecutorRuntimeHandle;
  parts(): PlanParts;
  ledger(): Readonly<LedgerV1>;
  task(id: TaskId): TaskNode;
  state(id: TaskId): TaskState;
  begin(): Promise<void>;
  runOf(id: TaskId, n: number): Promise<RunDouble>;
  /** Waits for the launch, creates the child (its context carries the launch prompt as the host stores it). */
  running(id: TaskId, n: number, sessionID: string): Promise<RunDouble>;
  events(): Promise<ExecutorEvent[]>;
  /** A fresh RecoveryService (a new process) as `deps.recovery`. */
  engine(toplevel?: string, launcherLiveness?: RecoveryDeps["launcherLiveness"]): RecoveryEngine;
  /** The process dies: the runtime is disposed with its children still running, the next one gets a fresh launcher. */
  crash(): Promise<void>;
  /** `crash`, a fresh recovery engine, then `start()`. */
  restart(): Promise<void>;
  /** A writer of another process (pid) on the same host holding the plan's lock. */
  otherHolder(pid: number): Promise<LedgerWriter>;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.close();
    await removeDirWhenReleased(h.root, { deadlineMs: 20_000 });
  }
}, 60_000);

async function mk(draft: LedgerV1): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "omr-rt-recovery-"));
  const home = join(root, "omr-executor");
  const clock = new TestClock();
  const proc = new FakeProc(100, "host-a");
  const log: CallLog = [];
  const logs: string[] = [];
  const st: { parts: PlanParts | null } = { parts: null };
  const storeOf = (p: FakeProc): LedgerStore =>
    createLedgerStore({
      home,
      clock,
      proc: p,
      warn: (m: string) => {
        logs.push(`store-warn: ${m}`);
      },
      heartbeatMs: 3_600_000,
      staleMs: 7_200_000,
      snapshotEvery: 200,
    });
  const store = storeOf(proc);
  const slots = new SlotPoolDouble(log);
  const git = new GitDouble();
  const hosts = new HostsDouble();
  const verifier = new VerifierDouble();
  const queueCfg: QueueCfg = { halt: false, reject: false };
  const bindings = new BindingsDouble();
  const others: LedgerWriter[] = [];
  const holder = (sessionID: string): ReturnType<RuntimeDeps["holder"]> => holderOf(sessionID, proc.pid, proc.hostname, clock.iso());
  const deps: RuntimeDeps = {
    store,
    compiler: new CompilerDouble(draft),
    slots,
    scheduler: createScheduler(),
    launcher: new LauncherDouble(log, clock),
    routes,
    verifier,
    git,
    hosts,
    clock,
    leaseRegistry: new RegistryDouble(),
    recovery: null,
    holder,
    capacity: (o) => createCapacityController(o),
    collaborators: (i) => {
      const queue = new QueueDouble(log, i.writer, queueCfg, clock);
      const policy = new PolicyDouble(i.writer, clock);
      st.parts = { writer: i.writer, leases: i.leases, waker: i.waker, listener: i.listener, queue, policy, releaseSlot: i.releaseSlot };
      const c: PlanCollaborators = { queue, policy, qa: new QaDouble() };
      return c;
    },
    bindings,
    toplevel: REPO,
    pinOrchestrator: () => () => undefined,
    log: (level, msg, detail) => {
      logs.push(`${level}: ${msg}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
    },
    config: () => draft.config,
  };
  let closed = false;
  const h: Harness = {
    root,
    clock,
    proc,
    log,
    logs,
    store,
    slots,
    launcher: deps.launcher as LauncherDouble,
    verifier,
    git,
    hosts,
    queueCfg,
    bindings,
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
      await until(
        () => h.launcher.runOf(id, n) !== undefined,
        `launch of ${id}#${n}`,
        () => {
          const t = st.parts === null ? undefined : st.parts.writer.ledger.tasks[id];
          return {
            status: st.parts?.writer.ledger.status ?? null,
            state: t?.state ?? null,
            slot: t?.slot ?? null,
            attempts: t?.attempts.map((a) => `${a.n}:${a.outcome ?? "open"}:${a.context}`) ?? [],
            runs: h.launcher.runs.map((r) => `${r.req.taskId}#${r.req.attempt}`),
            inbox: st.parts?.writer.ledger.inbox.filter((i) => i.answer === null).map((i) => i.text) ?? [],
          };
        },
      );
      return need(h.launcher.runOf(id, n), `run ${id}#${n}`);
    },
    async running(id, n, sessionID) {
      const run = await h.runOf(id, n);
      hosts.contexts.set(sessionID, { messages: [{ role: "user", text: run.req.prompt, outcome: null }], toolInFlight: false });
      await run.child(sessionID);
      return run;
    },
    async events() {
      return (await store.exportPlan(PLAN_ID)).events;
    },
    engine(toplevel = REPO, launcherLiveness) {
      const e = createRecoveryService({
        store,
        host: hosts,
        toplevel,
        holder,
        slotMarker: async (s) => slots.marker(s),
        clock,
        log: (level, msg, detail) => {
          logs.push(`${level}: ${msg}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
        },
        livenessMs: LIVENESS_MS,
        pollMs: POLL_MS,
        launcherLiveness,
      });
      deps.recovery = e;
      // QA-4.2-21: the process's toplevel is the engine's (a foreign-plan test passes another one).
      deps.toplevel = toplevel;
      return e;
    },
    async crash() {
      await h.runtime.dispose();
      const launcher = new LauncherDouble(log, clock);
      deps.launcher = launcher;
      h.launcher = launcher;
      h.runtime = createExecutorRuntime(deps);
    },
    async restart() {
      await h.crash();
      h.engine();
      await h.runtime.start();
    },
    async otherHolder(pid) {
      const p = new FakeProc(pid, proc.hostname);
      const w = await storeOf(p).open(PLAN_ID, holderOf(ORCH, pid, proc.hostname, clock.iso()));
      others.push(w);
      return w;
    },
    async close() {
      if (closed) return;
      closed = true;
      h.launcher.releaseAll();
      try {
        await h.runtime.dispose();
      } catch (e) {
        logs.push(`close failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      for (const w of others) {
        try {
          await w.close();
        } catch {
          // a fenced writer (taken over) cannot close cleanly
        }
      }
    },
  };
  harnesses.push(h);
  return h;
}

/** QA-4.2 round 3: coverage of the held-slot R2 path, binding eviction on abort/close and a failed same-process re-attach. */
describe("QA-4.2 round 3: held-slot R2, binding eviction, failed re-attach", () => {
  it("a held completed task whose slot record vanished checks its attempt's trailer first (slotVanished): none -> 'slot lost before commit', never re-provisioned", async () => {
    const plan = planOf([task("T1")]);
    plan.config = { ...plan.config, maxAttempts: 3 }; // the retry (attempt 2) is awaited below
    const h = await mk(plan);
    await completedThenCrash(h);
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("completed");
    const old = need(h.task("T1").slot, "slot of T1");
    h.slots.records.delete(old);
    dropSlotMarker(h, old);
    h.git.trailerCommit = ""; // no commit carries attempt 1's trailer
    const mark = h.git.calls.length;
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await until(
      () => h.task("T1").attempts[0]?.context === "slot lost before commit",
      "T1#1 failed as slot lost before commit",
      () => ({ state: h.state("T1"), slot: h.task("T1").slot, logs: h.logs }),
    );
    // Retried (as for any commit failure): attempt 2 is launched. Never `settled()` here: the relaunched child is live,
    // so its tracked wait never settles.
    await h.runOf("T1", 2);
    const calls = h.git.calls.slice(mark);
    expect(calls.some((c) => c.args[0] === "log" && c.args.includes("--all"))).toBe(true);
    expect(calls.some((c) => c.args[0] === "switch" || c.args[0] === "commit")).toBe(false);
    const ev = await h.events();
    expect(ev.filter((e) => e.type === "task-transition" && e.taskId === "T1" && e.from === "completed" && e.to === "failed")).toHaveLength(1);
    expect(h.verifier.calls).toEqual([]);
  }, 10_000);

  it("a held verifying task whose slot record vanished is re-provisioned without the trailer check and verified (slotVanished)", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    // Row 21 landed (the commit's batch), the process died before the verdict.
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("verifying");
    const old = need(h.task("T1").slot, "slot of T1");
    h.slots.records.delete(old);
    dropSlotMarker(h, old);
    h.git.trailerCommit = ""; // a trailer check would find no commit and fail the attempt
    const mark = h.git.calls.length;
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await until(
      () => h.parts().queue.enqueued.some((ids) => ids.includes("T1")),
      "T1 re-provisioned, verified and enqueued",
      () => ({ state: h.state("T1"), slot: h.task("T1").slot, raised: h.parts().policy.raised.map((i) => i.text), logs: h.logs }),
    );
    expect(h.task("T1").slot).not.toBe(old);
    expect(h.state("T1")).toBe("verified");
    expect(h.verifier.calls).toEqual(["T1#1"]);
    // A trailer check would have found no commit (trailerCommit "") and failed the attempt instead.
    expect(h.task("T1").attempts[0]?.context).not.toBe("slot lost before commit");
    expect(h.git.calls.slice(mark).some((c) => c.args[0] === "log" && c.args.some((a) => a.startsWith("--grep=")))).toBe(false);
  });

  it("an adopt that fails after the old attachment closed, with the plan taken by a live holder meanwhile: the re-attach fails, logged, nothing attached here", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const e = h.engine();
    const other: { writer: LedgerWriter | null } = { writer: null };
    e.adopt = async () => {
      // Another live process opens the plan between the close of the old attachment and the re-attach.
      other.writer = await h.otherHolder(4242);
      throw new ExecutorError("E_LOCK_HELD", "held by a live process");
    };
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toMatchObject({ code: "E_LOCK_HELD" });
    // Never `settled()` here: the T1 child is live and its tracked wait (no attachment processes its end) never settles.
    const failed = `error: plan ${PLAN_ID} could not be attached again after a failed adopt`;
    await until(() => h.logs.some((l) => l.startsWith(failed)), "the failed re-attach logged", () => ({ logs: h.logs }));
    expect(h.logs.filter((l) => l.startsWith(failed))).toHaveLength(1);
    expect(h.logs.filter((l) => l.includes(`adopt of ${PLAN_ID} failed; the plan is attached again`))).toEqual([]);
    expect(h.runtime.planLine(ORCH) ?? "").not.toContain(`plan ${PLAN_ID}:`);
    // The ledger stays with the live holder, under its previous orchestrator.
    expect(need(other.writer, "the other holder's writer").ledger.orchestrator.sessionID).toBe(ORCH);
    // The failure is on the board, not only in the log; the ledger could not be written, so it is not paused.
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("Not attached in this process: it could not be attached again after a failed adopt (");
    expect((await h.store.read(PLAN_ID)).status).toBe("running");
  }, 10_000);

  it("a failed re-attach of a plan whose ledger can be written pauses it, and the board says why", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const e = h.engine();
    const read = h.store.read.bind(h.store);
    e.adopt = async () => {
      // The old attachment is closed: the re-attach cannot read the ledger, the writer can still be opened.
      h.store.read = async () => { throw new ExecutorError("E_SCHEMA_INVALID", "ledger unreadable"); };
      throw new ExecutorError("E_LOCK_HELD", "held by a live process");
    };
    try {
      await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toMatchObject({ code: "E_LOCK_HELD" });
    } finally {
      h.store.read = read;
    }
    expect((await h.store.read(PLAN_ID)).status).toBe("paused");
    const board = await h.runtime.status(PLAN_ID, ORCH);
    expect(board).toContain("Not attached in this process: it could not be attached again after a failed adopt (");
    expect(board).toContain("ledger unreadable");
    expect(board).toContain("the plan is paused");
    expect(h.runtime.planLine(ORCH) ?? "").not.toContain(`plan ${PLAN_ID}:`);
  }, 10_000);

  it("abort evicts the binding of a child recovery adopted and re-bound", async () => {
    const h = await adoptedAndRebound();
    expect(h.bindings.evicted).toEqual([]);
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("aborted");
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
  });

  it("closing the plan (dispose) evicts the binding of a child recovery adopted and re-bound", async () => {
    const h = await adoptedAndRebound();
    expect(h.bindings.evicted).toEqual([]);
    // The process goes away with the child still running: the runtime is disposed, which closes the plan.
    await h.crash();
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
  });

  it("a held task whose slot lookup throws stays held (logged) and resumes on a later retry (retryHeldLeases)", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("completed");
    const slot = need(h.task("T1").slot, "slot of T1");
    const get = h.slots.get.bind(h.slots);
    h.slots.get = async (s) => {
      if (s === slot) throw new Error("pool unreadable");
      return get(s);
    };
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await until(() => h.logs.some((l) => l.startsWith("warn: slot lookup of held T1 failed; retried next tick")), "the failed held lookup logged");
    await h.runtime.settled();
    expect(h.state("T1")).toBe("completed");
    expect(h.task("T1").slot).toBe(slot);
    expect(h.git.calls.some((c) => c.args[0] === "commit")).toBe(false);
    expect(h.verifier.calls).toEqual([]);
    expect(h.parts().queue.enqueued).toEqual([]);
    // The lookup works again: the next retry rebuilds the leases and the held step (commit-and-verify) runs.
    h.slots.get = get;
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.task("T1").slot).toBe(slot);
  });
});

/**
 * #189 (QA-4.2-31): unlike the QA-4.2-26 tests above (the record vanishes and the foreign lease goes in the same step),
 * the record vanishes while the foreign lease is still held: R2 re-provisions the slot, keeps it, and the task stays held.
 */
describe("#189 (QA-4.2-31): a held task whose slot record vanished keeps its hold on a re-provisioned slot", () => {
  const RESTORE = "restore the task branch";
  const SLOT_LOST = "could not be re-provisioned";
  const T1_PARKED = { taskId: "T1", n: "1", work: "reverify", reason: "lease-held" };

  async function heldReprovisions(h: Harness): Promise<number> {
    return (await h.events()).filter((e) => e.type === "metric" && e.metric.name === "counter" && e.metric.key === "slot-reprovisioned-held").length;
  }

  /** T1 is held at a restart in `state` (a foreign lease, QA-4.2-16), then its slot record and marker vanish. */
  async function heldThenVanished(h: Harness, state: "completed" | "verifying" | "verified"): Promise<{ reg: RegistryDouble; old: string }> {
    if (state === "verified") {
      await h.begin();
      const run = await h.running("T1", 1, "ses-c1");
      run.complete("Done.");
      await untilEnqueued(h, "T1");
    } else {
      await completedThenCrash(h);
      if (state === "verifying") {
        // Row 21 landed (the commit's batch), the process died before the verdict.
        const slot = need(h.task("T1").slot, "slot of T1");
        await h.parts().writer.append([
          { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
          tr("T1", "completed", "verifying", "committed"),
        ]);
      }
    }
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe(state);
    const old = need(h.task("T1").slot, "slot of T1");
    h.slots.records.delete(old);
    dropSlotMarker(h, old);
    return { reg, old };
  }

  /** A tick: the hold's retry finds the vanished record and R2 re-provisions T1 under the hold. Returns the new slot. */
  async function tickUntilHeld(h: Harness): Promise<string> {
    h.runtime.onLeaseReleased();
    await until(async () => (await heldReprovisions(h)) === 1, "the held re-provisioning counted", () => ({
      state: h.state("T1"), slot: h.task("T1").slot, raised: h.parts().policy.raised.map((i) => i.text), logs: h.logs,
    }));
    await h.runtime.settled();
    return need(h.task("T1").slot, "re-provisioned slot");
  }

  const enqueuedT1 = (h: Harness): number => h.parts().queue.enqueued.flat().filter((id) => id === "T1").length;

  it("verifying: a new slot is journaled and kept, T1 stays held (no verify, no item); after the release it is verified once", async () => {
    const h = await mk(planOf([task("T1")]));
    const { reg, old } = await heldThenVanished(h, "verifying");
    const raised = h.parts().policy.raised.length;
    const fresh = await tickUntilHeld(h);
    expect(fresh).not.toBe(old);
    expect(h.state("T1")).toBe("verifying");
    expect(h.slots.released).not.toContain(fresh);
    expect(h.parts().policy.raised.slice(raised)).toEqual([]);
    expect(h.verifier.calls).toEqual([]);
    // Still held across ticks: the re-registered re-verify is parked `lease-held` again (#194), nothing runs.
    for (let i = 0; i < 2; i++) h.runtime.onLeaseReleased();
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual([]);
    expect(await parkedRows(h)).toEqual([T1_PARKED, T1_PARKED]);
    expect(h.parts().leases.holder("src/T1.ts")?.taskId).toBe("T9");

    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(enqueuedT1(h)).toBe(1);
    expect(h.task("T1").slot).toBe(fresh);
    // The leases were re-taken on the new tree.
    expect(h.parts().leases.holder("src/T1.ts")?.taskId).toBe("T1");
    expect(h.ledger().inbox.filter((i) => i.text.includes(RESTORE) || i.text.includes(SLOT_LOST))).toEqual([]);
    expect(await heldReprovisions(h)).toBe(1);
  });

  it("completed: held on the re-provisioned slot; after the release commit-and-verify runs once and D11 finds the commit (no second commit)", async () => {
    const h = await mk(planOf([task("T1")]));
    const { reg, old } = await heldThenVanished(h, "completed");
    const nonce = need(h.task("T1").attempts[0], "attempt 1").nonce;
    // The commit landed before the crash: on the task branch (QA-4.2-20) and at the re-provisioned slot's HEAD (D11).
    h.git.trailerCommit = HEAD_SHA;
    h.git.dirty = () => false;
    h.git.headBody = `T1: task (attempt 1)\n\n${attemptTrailer(PLAN_ID, "T1", 1, nonce)}\n`;
    const mark = h.git.calls.length;
    const raised = h.parts().policy.raised.length;
    const fresh = await tickUntilHeld(h);
    expect(fresh).not.toBe(old);
    expect(h.state("T1")).toBe("completed");
    expect(h.task("T1").attempts[0]?.context).not.toBe("slot lost before commit");
    expect(h.verifier.calls).toEqual([]);
    // The restart's hold item is still open: no second one, no slot-lost item.
    expect(h.parts().policy.raised.slice(raised)).toEqual([]);
    expect(h.ledger().inbox.filter((i) => i.text.includes(RESTORE) || i.text.includes(SLOT_LOST))).toEqual([]);

    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(enqueuedT1(h)).toBe(1);
    expect(h.git.calls.slice(mark).some((c) => c.args[0] === "commit")).toBe(false);
    const ev = await h.events();
    expect(ev.filter((e) => e.type === "task-transition" && e.taskId === "T1" && e.from === "completed" && e.to === "verifying")).toHaveLength(1);
    expect(h.task("T1").slot).toBe(fresh);
  });

  it("verified: held on the re-provisioned slot (not enqueued, no item); after the release enqueued exactly once, never re-verified", async () => {
    const h = await mk(planOf([task("T1")]));
    const { reg, old } = await heldThenVanished(h, "verified");
    expect(h.verifier.calls).toEqual(["T1#1"]);
    const raised = h.parts().policy.raised.length;
    const fresh = await tickUntilHeld(h);
    expect(fresh).not.toBe(old);
    expect(h.state("T1")).toBe("verified");
    expect(enqueuedT1(h)).toBe(0);
    expect(h.parts().policy.raised.slice(raised)).toEqual([]);
    expect(h.ledger().inbox.filter((i) => i.text.includes(RESTORE) || i.text.includes(SLOT_LOST))).toEqual([]);

    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await until(() => enqueuedT1(h) > 0, "T1 enqueued");
    for (let i = 0; i < 2; i++) h.runtime.onLeaseReleased();
    await h.runtime.settled();
    expect(enqueuedT1(h)).toBe(1);
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.task("T1").slot).toBe(fresh);
  });

  it.each([
    { reason: "cap" as const, message: "lease registry capacity reached (64/64)", said: "the lease registry is at capacity" },
    { reason: "invalid" as const, message: "write path escapes the checkout", said: "the lease registry refused its leases as invalid" },
  ])("lease $reason: the re-provisioning is undone and the item names the reason, never 'restore the task branch'", async ({ reason, message, said }) => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot: old, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    dropSlotMarker(h, old);
    const reg = h.deps.leaseRegistry;
    if (!(reg instanceof RegistryDouble)) throw new Error("registry double expected");
    const acquire = reg.acquireWrite.bind(reg);
    // The old tree's rebuild succeeds; the new tree's leases are refused.
    reg.acquireWrite = (holder, writes) => (holder.tree === slotPathOf(old) ? acquire(holder, writes) : { ok: false, reason, message });
    const logMark = h.log.length;
    await h.restart();
    await until(() => h.parts().policy.raised.some((i) => i.text.includes(SLOT_LOST)), "the slot-lost item");
    await h.runtime.settled();

    const acquired = h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"));
    expect(acquired).toHaveLength(1);
    expect(h.slots.released).toEqual([old, "slot-2"]);
    expect(h.task("T1").slot).toBe(old);
    expect(h.state("T1")).toBe("verifying");
    expect(h.logs.some((l) => l.startsWith(`warn: re-provisioning T1 from ${taskBranchName(PLAN_ID, "T1")}: lease ${reason}`) && l.includes(message))).toBe(true);
    const items = h.parts().policy.raised.filter((i) => i.text.includes(SLOT_LOST));
    expect(items).toHaveLength(1);
    expect(items[0]?.text).toContain(`${said} (${message})`);
    expect(items[0]?.text).not.toContain(RESTORE);
    expect(h.verifier.calls).toEqual([]);
    expect(await heldReprovisions(h)).toBe(0);
  });

  it("a lease registry that throws: the re-provisioning is undone and the item names the failed lease step", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot: old, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    dropSlotMarker(h, old);
    const reg = h.deps.leaseRegistry;
    if (!(reg instanceof RegistryDouble)) throw new Error("registry double expected");
    const acquire = reg.acquireWrite.bind(reg);
    // The old tree's rebuild succeeds; taking the leases on the new tree throws.
    reg.acquireWrite = (holder, writes) => {
      if (holder.tree === slotPathOf(old)) return acquire(holder, writes);
      throw new Error("registry exploded");
    };
    const logMark = h.log.length;
    await h.restart();
    await until(() => h.parts().policy.raised.some((i) => i.text.includes(SLOT_LOST)), "the slot-lost item");
    await h.runtime.settled();

    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toHaveLength(1);
    expect(h.slots.released).toEqual([old, "slot-2"]);
    expect(h.task("T1").slot).toBe(old);
    expect(h.state("T1")).toBe("verifying");
    expect(h.logs.some((l) => l.startsWith(`warn: re-provisioning T1 from ${taskBranchName(PLAN_ID, "T1")}: lease error`) && l.includes("registry exploded"))).toBe(true);
    const items = h.parts().policy.raised.filter((i) => i.text.includes(SLOT_LOST));
    expect(items).toHaveLength(1);
    expect(items[0]?.text).toContain("taking its leases on the new slot failed (registry exploded)");
    expect(items[0]?.text).not.toContain(RESTORE);
    expect(h.verifier.calls).toEqual([]);
    expect(await heldReprovisions(h)).toBe(0);
  });

  it("a crash after the held re-provisioning: on restart T1 is held again on the new slot, never acquired twice; verified once after the release", async () => {
    const h = await mk(planOf([task("T1")]));
    const { reg } = await heldThenVanished(h, "verifying");
    const fresh = await tickUntilHeld(h);
    const logMark = h.log.length;
    const raised = h.ledger().inbox.length;
    await h.restart();
    await h.runtime.settled();
    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toEqual([]);
    expect(h.task("T1").slot).toBe(fresh);
    expect(h.state("T1")).toBe("verifying");
    expect(h.verifier.calls).toEqual([]);
    // Held again by the restart's lease rebuild (its item names the hold), not re-provisioned.
    expect(h.ledger().inbox.slice(raised).map((i) => i.text).filter((t) => t.startsWith("could not re-take the leases of T1"))).toHaveLength(1);
    expect(h.ledger().inbox.filter((i) => i.text.includes(SLOT_LOST))).toEqual([]);

    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.task("T1").slot).toBe(fresh);
    expect(await heldReprovisions(h)).toBe(1);
  });

  it("the leases are released while the held re-provisioning runs: verified exactly once", async () => {
    const h = await mk(planOf([task("T1")]));
    const { reg, old } = await heldThenVanished(h, "verifying");
    const acquire = reg.acquireWrite.bind(reg);
    let raced = false;
    // The foreign holder lets go right after the new tree's acquisition was refused (before T1 is held again).
    reg.acquireWrite = (holder, writes) => {
      const r = acquire(holder, writes);
      if (!raced && !r.ok && holder.tree !== slotPathOf(old)) {
        raced = true;
        reg.held.delete("src/T1.ts");
        h.runtime.onLeaseReleased();
      }
      return r;
    };
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    for (let i = 0; i < 2; i++) h.runtime.onLeaseReleased();
    await h.runtime.settled();
    expect(raced).toBe(true);
    expect(await heldReprovisions(h)).toBe(1);
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(enqueuedT1(h)).toBe(1);
    const ev = await h.events();
    expect(ev.filter((e) => e.type === "attempt-verdict" && e.taskId === "T1")).toHaveLength(1);
    expect(h.task("T1").slot).not.toBe(old);
  });

  it("an abort of a task held on its re-provisioned slot releases the new slot", async () => {
    const h = await mk(planOf([task("T1")]));
    await heldThenVanished(h, "verifying");
    const fresh = await tickUntilHeld(h);
    expect(h.slots.released).not.toContain(fresh);
    await h.runtime.abort(PLAN_ID, ORCH);
    await until(() => h.slots.released.includes(fresh), "the re-provisioned slot released");
    expect(h.ledger().status).toBe("aborted");
    expect(h.state("T1")).toBe("cancelled");
    expect(h.task("T1").slot).toBeNull();
    expect(h.verifier.calls).toEqual([]);
  });

  /** T1 completed, committed (row 21 landed) and verifying when the process dies; returns its slot. */
  async function verifyingAtCrash(h: Harness): Promise<string> {
    await completedThenCrash(h);
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    return slot;
  }

  const HOLD_PREFIX = "could not re-take the leases of T1 ";
  const holdItems = (h: Harness): string[] => h.parts().policy.raised.map((i) => i.text).filter((t) => t.startsWith(HOLD_PREFIX));
  const slotLostItems = (h: Harness): string[] => h.parts().policy.raised.map((i) => i.text).filter((t) => t.includes(SLOT_LOST));

  async function counted(h: Harness, key: string): Promise<number> {
    return (await h.events()).filter((e) => e.type === "metric" && e.metric.name === "counter" && e.metric.key === key).length;
  }

  it.each(["verifying", "verified"] as const)(
    "a NEW hold: %s at startup with its slot record already gone and the leases held elsewhere raises exactly one hold item, no slot-lost item",
    async (state) => {
      const h = await mk(planOf([task("T1")]));
      if (state === "verified") {
        await h.begin();
        const run = await h.running("T1", 1, "ses-c1");
        run.complete("Done.");
        await untilEnqueued(h, "T1");
      } else await verifyingAtCrash(h);
      const old = need(h.task("T1").slot, "slot of T1");
      await h.crash();
      // No old tree at the restart: the lease rebuild has nothing to fail on, so it raises no hold item.
      h.slots.records.delete(old);
      dropSlotMarker(h, old);
      const reg = foreignLease(h);
      h.engine();
      await h.runtime.start();
      await until(async () => (await heldReprovisions(h)) === 1, "the held re-provisioning counted", () => ({ raised: h.parts().policy.raised.map((i) => i.text), logs: h.logs }));
      await h.runtime.settled();
      const fresh = need(h.task("T1").slot, "re-provisioned slot");
      expect(fresh).not.toBe(old);
      expect(h.state("T1")).toBe(state);
      const holds = h.parts().policy.raised.filter((i) => i.text.startsWith(HOLD_PREFIX));
      expect(holds).toHaveLength(1);
      expect(holds[0]).toMatchObject({ kind: "failure", severity: "blocking", taskId: "T1", options: [] });
      expect(holds[0]?.text).toBe(
        `${HOLD_PREFIX}on its re-provisioned slot ${fresh}; held by omr:other-plan:T9. T1 is held (no adopt, commit, verify or enqueue) ` +
          "until its leases are free: finish or abort the holder (or abort T1); it resumes on its own once the leases are released",
      );
      expect(slotLostItems(h)).toEqual([]);
      expect(enqueuedT1(h)).toBe(0);
      // Later ticks, still held, raise no second one.
      for (let i = 0; i < 2; i++) h.runtime.onLeaseReleased();
      await h.runtime.settled();
      expect(holdItems(h)).toHaveLength(1);

      reg.held.delete("src/T1.ts");
      h.runtime.onLeaseReleased();
      await untilEnqueued(h, "T1");
      await h.runtime.settled();
      expect(enqueuedT1(h)).toBe(1);
      expect(h.verifier.calls).toEqual(["T1#1"]);
      expect(h.task("T1").slot).toBe(fresh);
    },
  );

  it("verified: the leases are released while the held re-provisioning journals its slot: enqueued after settled(), with no further lease release", async () => {
    const h = await mk(planOf([task("T1")]));
    const { reg, old } = await heldThenVanished(h, "verified");
    const acquire = reg.acquireWrite.bind(reg);
    let raced = false;
    // The foreign holder lets go right after the new tree's acquisition was refused: its release tick finds no hold yet.
    reg.acquireWrite = (holder, writes) => {
      const r = acquire(holder, writes);
      if (!raced && !r.ok && holder.tree !== slotPathOf(old)) {
        raced = true;
        reg.held.delete("src/T1.ts");
        h.runtime.onLeaseReleased();
      }
      return r;
    };
    h.runtime.onLeaseReleased(); // the tick whose retry finds the vanished record
    await until(async () => (await heldReprovisions(h)) === 1, "the held re-provisioning counted");
    await h.runtime.settled();
    expect(raced).toBe(true);
    expect(enqueuedT1(h)).toBe(1);
    expect(h.state("T1")).toBe("verified");
    expect(h.task("T1").slot).not.toBe(old);
    expect(h.parts().leases.holder("src/T1.ts")?.taskId).toBe("T1");
  });

  it("a task held at startup whose re-provisioning FAILS leaves the hold: a lease release never resumes it on its old slot, back in the pool", async () => {
    const h = await mk(planOf([task("T1")]));
    const old = await verifyingAtCrash(h);
    await h.crash();
    dropSlotMarker(h, old); // the record stays (leased to T1): the restart's lease rebuild fails on it and holds T1
    const reg = foreignLease(h);
    h.slots.acquire = async () => {
      throw new Error("pool exhausted");
    };
    h.engine();
    await h.runtime.start();
    await until(() => slotLostItems(h).length > 0, "the slot-lost item", () => ({ raised: h.parts().policy.raised.map((i) => i.text), logs: h.logs }));
    await h.runtime.settled();
    expect(holdItems(h)).toHaveLength(1);
    expect(h.slots.released).toEqual([old]);
    expect(h.slots.records.get(old)?.state).toBe("ready");
    expect(slotLostItems(h)).toHaveLength(1);
    expect(slotLostItems(h)[0]).toContain("no slot could be acquired (pool exhausted)");
    expect(slotLostItems(h)[0]).not.toContain(RESTORE);

    reg.held.delete("src/T1.ts");
    for (let i = 0; i < 2; i++) h.runtime.onLeaseReleased();
    await h.runtime.settled();
    // Not resumed on the released slot, its leases not rebuilt on that tree, no second R2 attempt.
    expect(h.verifier.calls).toEqual([]);
    expect(h.state("T1")).toBe("verifying");
    expect(h.task("T1").slot).toBe(old);
    expect(h.parts().leases.holder("src/T1.ts")).toBeNull();
    expect(slotLostItems(h)).toHaveLength(1);
    expect(await counted(h, "lease-held-slot-lost")).toBe(0);
  });

  it.each([
    { what: "released to the pool", rec: (r: SlotRecord): SlotRecord => ({ ...r, state: "ready", owner: null }) },
    { what: "leased to another task", rec: (r: SlotRecord): SlotRecord => ({ ...r, owner: `omr:${PLAN_ID}:T9` }) },
  ])("a held task whose slot record is $what counts as vanished: re-provisioned, never resumed on that slot", async ({ rec }) => {
    const h = await mk(planOf([task("T1")]));
    await verifyingAtCrash(h);
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    const old = need(h.task("T1").slot, "slot of T1");
    h.slots.records.set(old, rec(need(h.slots.records.get(old), `record of ${old}`)));
    dropSlotMarker(h, old);
    const fresh = await tickUntilHeld(h);
    expect(fresh).not.toBe(old);
    expect(await counted(h, "lease-held-slot-lost")).toBe(1);
    expect(h.slots.released).not.toContain(old); // not this task's: never released by it
    expect(h.verifier.calls).toEqual([]);

    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.task("T1").slot).toBe(fresh);
  });

  it("mid-run: a held task whose slot record vanished and whose re-provisioning fails gets an item saying so (not 'after a restart') and leaves the hold", async () => {
    const h = await mk(planOf([task("T1")]));
    const { reg, old } = await heldThenVanished(h, "verifying");
    h.slots.acquire = async () => {
      throw new Error("pool exhausted");
    };
    h.runtime.onLeaseReleased();
    await until(() => slotLostItems(h).length > 0, "the slot-lost item");
    await h.runtime.settled();
    const items = slotLostItems(h);
    expect(items).toEqual([
      `the slot of T1 (${old}) is no longer leased to it in the slot pool and it could not be re-provisioned from ` +
        `${taskBranchName(PLAN_ID, "T1")}: no slot could be acquired (pool exhausted); fix the cause and restart to re-provision it, or abort the task`,
    ]);
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual([]);
    expect(h.state("T1")).toBe("verifying");
  });

  it("a stale slot that cannot be given back: the item names the release failure, not a save failure", async () => {
    const h = await mk(planOf([task("T1")]));
    const old = await verifyingAtCrash(h);
    await h.crash();
    dropSlotMarker(h, old);
    const release = h.slots.release.bind(h.slots);
    h.slots.release = async (s) => {
      if (s === old) throw new Error("EBUSY: slot busy");
      await release(s);
    };
    const logMark = h.log.length;
    h.engine();
    await h.runtime.start();
    await until(() => slotLostItems(h).length > 0, "the slot-lost item");
    await h.runtime.settled();
    expect(slotLostItems(h)).toHaveLength(1);
    expect(slotLostItems(h)[0]).toContain(": its old slot could not be given back to the pool first (the pool's release failed: EBUSY: slot busy);");
    expect(slotLostItems(h)[0]).not.toContain("its own item names");
    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toEqual([]);
    expect(h.task("T1").slot).toBe(old);
  });
});

/** A running T1 whose child (`ses-c1`) recovery adopted after a restart and re-bound through the binding port. */
async function adoptedAndRebound(): Promise<Harness> {
  const h = await mk(planOf([task("T1")]));
  await h.begin();
  await h.running("T1", 1, "ses-c1");
  await h.crash();
  h.hosts.activityValue = "active";
  h.engine();
  await h.runtime.start();
  await h.runtime.settled();
  expect(h.state("T1")).toBe("running");
  expect(h.bindings.binds.map((b) => b.childSessionID)).toEqual(["ses-c1"]);
  return h;
}

/** Moves the clock in poll steps, letting each poll finish (only while no child of this process is alive). */
async function advance(h: Harness, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += POLL_MS) {
    h.clock.advance(Math.min(POLL_MS, ms - t));
    await h.runtime.settled();
  }
}

function endsOf(events: readonly ExecutorEvent[], taskId: TaskId): ExecutorEvent[] {
  return events.filter((e) => e.type === "attempt-ended" && e.taskId === taskId);
}

/** #221: the next attachments run the real integration queue (over recording doubles) instead of the QueueDouble. */
function ownerCheckQueues(h: Harness): OwnerCheckQueue[] {
  const made: OwnerCheckQueue[] = [];
  const collaborators = h.deps.collaborators;
  h.deps.collaborators = (i) => {
    const c = collaborators(i);
    const q = ownerCheckQueue(i, h.slots, h.clock);
    made.push(q);
    return { ...c, queue: q.queue };
  };
  return made;
}

async function untilEnqueued(h: Harness, id: TaskId): Promise<void> {
  await until(() => h.state(id) === "verified", `${id} verified`);
  await until(() => h.parts().queue.enqueued.some((ids) => ids.includes(id)), `${id} enqueued`);
}

/** T1 runs in `ses-c1`; then the process dies and restarts with the child's liveness unknown (R1a probation). */
async function onProbation(): Promise<Harness> {
  const h = await mk(planOf([task("T1")]));
  await h.begin();
  await h.running("T1", 1, "ses-c1");
  h.hosts.activityValue = "unknown";
  await h.restart();
  await h.runtime.settled();
  expect(h.state("T1")).toBe("running");
  return h;
}

/** Row 15 is journaled (the child finished), then the process dies before row 21 (the commit's batch). */
async function completedThenCrash(h: Harness): Promise<Attempt> {
  await h.begin();
  await h.running("T1", 1, "ses-c1");
  const a = need(h.task("T1").attempts[0], "attempt 1");
  await h.parts().writer.append([
    { type: "attempt-ended", taskId: "T1", n: 1, outcome: "succeeded", endedAt: h.clock.iso(), detail: null },
    tr("T1", "running", "completed", "child-ended"),
  ]);
  return a;
}

/** #194 (Recovery-R1-m7): the labels of every `recovered-work-parked` counter journaled so far, in order. */
async function parkedRows(h: Harness): Promise<Record<string, string>[]> {
  return (await h.events()).flatMap((e) =>
    e.type === "metric" && e.metric.name === "counter" && e.metric.key === "recovered-work-parked" ? [e.metric.labels] : []);
}

// ---------------------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------------------

describe("short recovery barrier and context-admitted pipelines (D16)", () => {
  async function parked(later = true, finished = false, paused = false) {
    const draft = planOf([task("T1"), ...(later ? [task("T2")] : [])]);
    draft.config.maxParallel = 2;
    const h = await mk(draft);
    h.deps.self = { pid: 100, hostname: "host-a", token: "before-kill" };
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    if (later) await h.running("T2", 1, "ses-c2");
    if (finished) h.hosts.say("ses-c1",
      { role: "assistant", text: "DONE: implemented", outcome: null },
      { role: "idle", text: null, outcome: "success" });
    else await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "succeeded", endedAt: h.clock.iso(), detail: null },
      tr("T1", "running", "completed", "child-ended"),
      // Row 21 includes the durable task branch as well as the transition to verifying.
      { type: "task-slot", taskId: "T1", slot: h.task("T1").slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    const original = h.task("T1").attempts[0]!;
    const slot = h.task("T1").slot!;
    if (paused) await h.runtime.pause(PLAN_ID, ORCH);
    await h.crash();
    const nativeEnd = deferred<void>();
    const parents: string[] = [];
    const native = vi.fn(async (_args: unknown, ctx: ToolContext) => {
      parents.push(ctx.sessionID);
      await ctx.progress({ sessionID: `grader-${parents.length}`, status: "running" });
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => reject(new Error("attachment cut"));
        ctx.signal.addEventListener("abort", abort, { once: true });
        if (ctx.signal.aborted) abort();
        void nativeEnd.promise.then(() => { ctx.signal.removeEventListener("abort", abort); resolve(); });
      });
      return { output: { sessionID: `grader-${parents.length}`, status: "completed", output: "pass" } };
    });
    const toolList = vi.fn(async () => [{ id: "subagent", execute: native }]);
    const v2 = createV2Runtime({ location: { directory: REPO }, tool: { list: toolList }, session: {
      interrupt: async () => ({ interrupted: true }), remove: async () => {},
    } } as unknown as Plugin.Context);
    const gateLauncher = createTaskLauncher({
      runner: v2.childRunner, hosts: h.hosts, bindings: h.bindings, clock: h.clock,
      bookkeeping: { decisionRow() {}, recordDispatchStart() {}, registerInFlight() {}, unregisterInFlight() {} },
      lifetime: new AbortController().signal, knownAgent: () => true, onMetric() {},
    });
    vi.spyOn(h.launcher, "gate").mockImplementation((id) => gateLauncher.gate(id));
    h.launcher.dispose = () => gateLauncher.dispose();
    const created = vi.fn(async () => {});
    const verifierStop = new AbortController();
    const verify = vi.fn<RuntimeDeps["verifier"]["verify"]>(async (_t, _s, a, ctx) => {
      const signal = AbortSignal.any([verifierStop.signal, ...(ctx?.signal === undefined ? [] : [ctx.signal])]);
      try {
        await v2.childRunner.run({ parentSessionID: ctx!.orchestratorSessionID, prompt: `grade original attempt ${a.n}/${a.nonce}`,
          signal, onCreated: created });
        return { verdict: "pass", findings: "", ref: "checker:heavy" };
      } catch (error) {
        if (signal.aborted) return { verdict: "unverifiable", findings: "cut", ref: "cut", cut: true };
        throw error;
      }
    });
    h.deps.verifier = { verify, dispose: async () => { verifierStop.abort(); nativeEnd.resolve(); } };
    // The runtime captures deps by reference, just as the host's assembled verifier/launcher ports do.
    const self = { pid: 200, hostname: "host-a", token: "after-kill" };
    h.engine(REPO, { self, isAlive: () => false });
    const timers = vi.spyOn(h.clock, "setTimer");
    const synthetic = vi.spyOn(h.hosts, "synthetic");
    await h.runtime.start(); // Must return without a root capture or a verdict.
    await h.runtime.settled();
    const capture = async (id = ORCH): Promise<void> => {
      await v2.withToolContext({ sessionID: id, agent: "orchestrator", messageID: `message-${id}`, id: `call-${id}`,
        signal: new AbortController().signal, progress: async () => {} } as unknown as ToolContext, async () => {
        h.runtime.onRouterToolCall(id);
      });
    };
    return { h, original, slot, nativeEnd, native, toolList, parents, verify, created, timers, synthetic, capture };
  }

  it("Recovery-R1-n2: recovered verification held by its leases requests no wake while they are held elsewhere", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "succeeded", endedAt: h.clock.iso(), detail: null },
      tr("T1", "running", "completed", "child-ended"),
      { type: "task-slot", taskId: "T1", slot: h.task("T1").slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    (h.deps.leaseRegistry as RegistryDouble).held.set("src/T1.ts", { holderID: "ses-foreign", taskRef: null });
    h.engine();
    h.launcher.gateValue = { ok: false, reason: "awaiting-first-router-call",
      wake: { reason: "stale-context", stateKey: "await-router-call:restart:ses-0" } };
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("verifying");
    expect(h.ledger().inbox.some((i) => i.taskId === "T1" && i.text.includes("could not re-take the leases"))).toBe(true);
    expect((await h.events()).filter((e) => e.type === "wake")).toEqual([]);
    expect(h.verifier.calls).toEqual([]);

    // Positive control: once the foreign lease goes, the hold ends and the now admissible work wakes the root once.
    (h.deps.leaseRegistry as RegistryDouble).held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await h.runtime.settled();
    h.runtime.onLeaseReleased();
    await h.runtime.settled();
    expect((await h.events()).filter((e) => e.type === "wake")).toEqual([
      expect.objectContaining({ reason: "stale-context", stateKey: "await-router-call:restart:ses-0" }),
    ]);
    expect(h.verifier.calls).toEqual([]); // still no root context: admission stays closed
  });

  it.each([false, true])("reconciles later feeds and wakes once even with only pending verification (later=%s)", async (later) => {
    const x = await parked(later), { h } = x;
    expect(h.state("T1")).toBe("verifying");
    if (later) {
      expect(h.state("T2")).toBe("ready");
      expect(h.task("T2").attempts[0]?.outcome).toBe("lost");
      expect(h.task("T2").attempts[0]?.context).toBe("");
    }
    // A sent wake and a completed tick prove activation cleared recovering (no early-tick workaround).
    expect(x.synthetic).toHaveBeenCalledTimes(1);
    expect((await h.events()).filter((e) => e.type === "wake" && e.reason === "stale-context")).toHaveLength(1);
    for (let i = 0; i < 3; i++) h.runtime.onLeaseReleased();
    await h.runtime.settled();
    await x.capture("different-root");
    await h.runtime.settled();
    expect(x.verify).not.toHaveBeenCalled();
    expect(x.toolList).not.toHaveBeenCalled();
    expect(x.created).not.toHaveBeenCalled();
    // The other root's capture is live, yet it is not the owning root's context: admission stays closed for ORCH.
    expect(h.launcher.gate("different-root").ok).toBe(true);
    expect(h.launcher.gate(ORCH)).toMatchObject({ ok: false, reason: "awaiting-first-router-call" });
    expect(x.synthetic).toHaveBeenCalledTimes(1);
    expect(h.task("T1").slot).toBe(x.slot);
    expect(h.slots.released).not.toContain(x.slot);
    expect(h.parts().leases.holder("src/T1.ts")?.taskId).toBe("T1");
    expect(h.parts().queue.queued()).toEqual([]);

    await x.capture();
    await until(() => x.native.mock.calls.length === 1, "the bound root admits recovered verification");
    expect(x.verify.mock.calls[0]?.[2]).toMatchObject({ n: x.original.n, nonce: x.original.nonce });
    expect(x.parents).toEqual([ORCH]);
    if (later) {
      const replacement = await h.running("T2", 2, "ses-replacement");
      expect(h.state("T1")).toBe("verifying"); // verifier still held, but the independent replacement launched
      replacement.end({ kind: "interrupted", childSessionID: "ses-replacement", reason: "dispose", endedAt: h.clock.iso() });
    }
    await x.capture();
    await x.capture();
    h.runtime.onLeaseReleased();
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "duplicate", endedAt: h.clock.iso() });
    expect(x.verify).toHaveBeenCalledTimes(1);
    expect(x.created).toHaveBeenCalledTimes(1);
    expect(h.slots.released).not.toContain(x.slot);
    x.nativeEnd.resolve();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    await x.capture();
    await x.capture();
    await h.runtime.settled();
    expect((await h.events()).filter((e) => e.type === "attempt-verdict" && e.taskId === "T1")).toHaveLength(1);
    expect(h.parts().policy.counted.filter((a) => a.taskId === "T1" && a.n === 1)).toHaveLength(1);
    expect(x.verify).toHaveBeenCalledTimes(1);
    expect(h.parts().queue.queued()).toEqual(["T1"]);
    expect(h.slots.released).not.toContain(x.slot); // only integration may relinquish it
    expect(h.launcher.runs.filter((r) => r.req.taskId === "T1")).toHaveLength(0);
    expect(h.log.indexOf("queue.resume:1")).toBeLessThan(h.log.indexOf(`slots.cleanForChecks:${x.slot}`));
  });

  it("a recovered FINISHED child's completion pipeline also parks outside the barrier", async () => {
    const x = await parked(true, true), { h } = x;
    expect(h.state("T1")).toBe("running");
    expect(h.state("T2")).toBe("ready");
    expect(x.verify).not.toHaveBeenCalled();
    await x.capture();
    await until(() => x.verify.mock.calls.length === 1, "finished child's commit-and-verify admitted");
    await h.running("T2", 2, "ses-replacement");
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "racing terminal", endedAt: h.clock.iso() });
    x.nativeEnd.resolve();
    await untilEnqueued(h, "T1");
    expect(x.verify).toHaveBeenCalledTimes(1);
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect(h.git.calls.filter((c) => c.args[0] === "commit")).toHaveLength(1);
    expect(h.parts().queue.queued()).toEqual(["T1"]);
  });

  it("pending verification of a paused plan also requests its context wake", async () => {
    const x = await parked(false, false, true), { h } = x;
    expect(h.ledger().status).toBe("paused");
    expect(x.synthetic).toHaveBeenCalledTimes(1);
    expect(x.verify).not.toHaveBeenCalled();
    await x.capture();
    await until(() => x.native.mock.calls.length === 1, "paused plan's recovered verifier");
    x.nativeEnd.resolve();
    await untilEnqueued(h, "T1");
    expect(h.ledger().status).toBe("paused");
  });

  it("registers in task-id order after integration resume, not independent pipeline completion order", async () => {
    const h = await mk(planOf([task("T2"), task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.running("T2", 1, "ses-c2");
    for (const id of ["T1", "T2"] as const) await h.parts().writer.append([
      { type: "attempt-ended", taskId: id, n: 1, outcome: "succeeded", endedAt: h.clock.iso(), detail: null },
      tr(id, "running", "completed", "child-ended"),
      { type: "task-slot", taskId: id, slot: h.task(id).slot, branch: taskBranchName(PLAN_ID, id) },
      tr(id, "completed", "verifying", "committed"),
    ]);
    await h.crash();
    const first = deferred<Awaited<ReturnType<RuntimeDeps["verifier"]["verify"]>>>();
    const second = deferred<Awaited<ReturnType<RuntimeDeps["verifier"]["verify"]>>>();
    const order: string[] = [];
    h.deps.verifier = {
      verify: async (t) => { order.push(t.id); return t.id === "T1" ? first.promise : second.promise; },
      dispose: async () => {
        first.resolve({ verdict: "unverifiable", findings: "cut", ref: "cut", cut: true });
        second.resolve({ verdict: "unverifiable", findings: "cut", ref: "cut", cut: true });
      },
    };
    h.engine();
    await h.runtime.start();
    await until(() => order.length === 2, "both registered pipelines started without awaiting each other's verdict");
    // D16 recovery amendment: task-id order applies to feed application/registration, never serial-await completion.
    expect(order).toEqual(["T1", "T2"]);
    expect(h.parts().queue.resumes).toBe(1);
    expect(h.parts().queue.queued()).toEqual([]);
    second.resolve({ verdict: "pass", findings: "", ref: "checker:heavy" });
    await untilEnqueued(h, "T2");
    expect(h.state("T1")).toBe("verifying");
    expect(h.parts().queue.queued()).toEqual(["T2"]);
    first.resolve({ verdict: "pass", findings: "", ref: "checker:heavy" });
    await h.runtime.settled();
    expect(h.parts().queue.queued()).toEqual(["T2", "T1"]);
    expect(h.slots.released).toEqual([]);
  });

  it("a real terminal event during integration resume supersedes a stale lost feed without resetting its slot", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "inactive"; // classification says lost; the newer terminal event must win
    h.engine();
    h.launcher.gateValue = { ok: false, reason: "awaiting-first-router-call",
      wake: { reason: "stale-context", stateKey: "await-router-call:restart:ses-0" } };
    const integration = deferred<void>();
    const collaborators = h.deps.collaborators;
    let resuming = false;
    h.deps.collaborators = (i) => {
      const c = collaborators(i);
      const resume = c.queue.resume.bind(c.queue);
      c.queue.resume = async () => { resuming = true; await integration.promise; return resume(); };
      return c;
    };
    const mark = h.git.calls.length;
    const starting = h.runtime.start();
    await until(() => resuming, "integration resume inside the recovery barrier");
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "DONE: implemented", endedAt: h.clock.iso() });
    expect(h.verifier.calls).toEqual([]);
    integration.resolve();
    await starting;
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    expect(h.git.verbsSince(mark)).not.toContain("reset --hard HEAD");
    h.launcher.gateValue = OK_GATE;
    h.runtime.onRouterToolCall(ORCH);
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "pass" });
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.launcher.runs).toEqual([]);
  });

  it("re-reads queued identity under the task mutex: a later attempt in the same state is not the queued attempt", async () => {
    const x = await parked(false), { h } = x;
    const replacementNonce = "f".repeat(32);
    await h.parts().writer.append([
      { type: "attempt-verdict", taskId: "T1", n: 1, verdict: "fail", ref: null },
      tr("T1", "verifying", "failed", "verify-fail", "fail"),
      tr("T1", "failed", "ready", "retry"),
      { type: "attempt-started", taskId: "T1", attempt: { ...x.original, n: 2, nonce: replacementNonce, childSessionID: null,
        endedAt: null, outcome: null, verdict: null } },
      tr("T1", "ready", "dispatched", "launch"),
      { type: "attempt-child", taskId: "T1", n: 2, childSessionID: "ses-new-attempt" },
      tr("T1", "dispatched", "running", "child-created"),
      { type: "attempt-ended", taskId: "T1", n: 2, outcome: "succeeded", endedAt: h.clock.iso(), detail: null },
      tr("T1", "running", "completed", "child-ended"),
      { type: "task-slot", taskId: "T1", slot: h.task("T1").slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await x.capture();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("verifying");
    expect(x.verify).not.toHaveBeenCalled();
    expect(x.created).not.toHaveBeenCalled();
    expect(h.task("T1").attempts[1]).toMatchObject({ n: 2, nonce: replacementNonce, verdict: null });
    expect(h.parts().queue.queued()).toEqual([]);
    expect(h.slots.released).not.toContain(x.slot);
  });

  it.each([false, true])("disposal discards pending work and cuts active work (active=%s)", async (active) => {
    const x = await parked(false), { h } = x;
    if (active) {
      await x.capture();
      await until(() => x.native.mock.calls.length === 1, "active recovered verifier");
    }
    await h.runtime.dispose();
    await x.capture();
    expect(x.verify).toHaveBeenCalledTimes(active ? 1 : 0);
    if (active) expect(x.verify.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
    expect(h.slots.released).not.toContain(x.slot);
    expect((await h.events()).filter((e) => e.type === "attempt-verdict")).toHaveLength(0);
    expect((await h.store.read(PLAN_ID)).tasks.T1?.state).toBe("verifying");
  });

  it.each([false, true])("adoption invalidates old pending/active work and uses the newly bound root (active=%s)", async (active) => {
    const x = await parked(false), { h } = x;
    if (active) {
      await x.capture();
      await until(() => x.native.mock.calls.length === 1, "old attachment's verifier");
    }
    const oldQueue = h.parts().queue;
    await h.runtime.adopt(PLAN_ID, "new-root");
    await h.runtime.settled();
    if (active) expect(x.verify.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
    await x.capture(ORCH);
    await h.runtime.settled();
    expect(x.verify).toHaveBeenCalledTimes(active ? 1 : 0);
    expect(h.ledger().orchestrator.sessionID).toBe("new-root");
    expect(oldQueue.queued()).toEqual([]);
    expect((await h.events()).filter((e) => e.type === "attempt-verdict")).toHaveLength(0);
    await x.capture("new-root");
    await until(() => x.native.mock.calls.length === (active ? 2 : 1), "new root's recovered verifier");
    x.nativeEnd.resolve();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(x.parents).toEqual(active ? [ORCH, "new-root"] : ["new-root"]);
    expect(h.parts().queue.queued()).toEqual(["T1"]);
    expect(h.slots.released).not.toContain(x.slot);
  });

  const NO_CONTEXT: LaunchGate = { ok: false, reason: "no-context", wake: { reason: "stale-context", stateKey: `no-context:${GATE_CONTEXT.bootID}:${ORCH}:1` } };

  /** Wraps the next attachment's capacity controller: the `task#attempt` of every token released, in order. */
  function trackReleases(h: Harness): string[] {
    const released: string[] = [];
    const make = h.deps.capacity.bind(h.deps);
    h.deps.capacity = (o) => {
      const c = make(o);
      const owners = new Map<string, string>();
      return {
        limit: (provider) => c.limit(provider),
        canAcquire: (provider, heavy) => c.canAcquire(provider, heavy),
        acquire: (provider, heavy, taskId, attempt, opts) => {
          const token = c.acquire(provider, heavy, taskId, attempt, opts);
          owners.set(token.id, `${taskId}#${attempt}`);
          return token;
        },
        release: (token, result) => {
          released.push(owners.get(token.id) ?? token.id);
          c.release(token, result);
        },
        onSignal: (s) => c.onSignal(s),
        shouldStopRetry: (i) => c.shouldStopRetry(i),
        pausedUntil: (provider) => c.pausedUntil(provider),
        snapshot: () => c.snapshot(),
      };
    };
    return released;
  }

  it.each([true, false])(
    "m5/m6: an adopted child's end after the barrier without a root context parks until admission (re-bind ok=%s)",
    async (rebind) => {
      const h = await mk(planOf([task("T1")]));
      await h.begin();
      await h.running("T1", 1, "ses-c1");
      await h.crash();
      if (!rebind) h.bindings.bind = (_i: PlanBindInput): void => { throw new Error("binding port down"); };
      h.hosts.activityValue = "active";
      h.engine();
      await h.runtime.start();
      await h.runtime.settled();
      expect(h.state("T1")).toBe("running");
      expect(h.bindings.binds.map((b) => b.childSessionID)).toEqual(rebind ? ["ses-c1"] : []);
      expect(h.logs.some((l) => l.startsWith("warn: re-binding the adopted child of T1 failed"))).toBe(!rebind);
      // The barrier is over; the owning root's context expires before the adopted child ends.
      h.launcher.gateValue = NO_CONTEXT;
      h.hosts.say("ses-c1", { role: "assistant", text: "DONE: implemented", outcome: null });
      await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "DONE: implemented", endedAt: h.clock.iso() });
      await h.runtime.settled();
      // Parked as recovered work: no commit, no verify, nothing journaled (a context-less verify would be counted).
      expect(h.state("T1")).toBe("running");
      expect(endsOf(await h.events(), "T1")).toHaveLength(0);
      expect(h.verifier.calls).toEqual([]);
      expect(h.git.calls.some((c) => c.args[0] === "commit")).toBe(false);
      h.launcher.gateValue = OK_GATE;
      h.runtime.onRouterToolCall(ORCH);
      await untilEnqueued(h, "T1");
      await h.runtime.settled();
      expect(h.verifier.calls).toEqual(["T1#1"]);
      expect(endsOf(await h.events(), "T1")).toHaveLength(1);
      expect(h.git.calls.filter((c) => c.args[0] === "commit")).toHaveLength(1);
      expect(h.bindings.evicted).toEqual(rebind ? ["ses-c1"] : []);
    },
  );

  it("m3: an end that is not registered (its attempt already closed) is not diverted: its forced token is released and its binding evicted", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    const released = trackReleases(h);
    h.hosts.activityValue = "active";
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    expect(h.bindings.binds.map((b) => b.childSessionID)).toEqual(["ses-c1"]);
    expect(released).not.toContain("T1#1"); // the adopted child's forced token is still held
    h.launcher.gateValue = NO_CONTEXT;
    // A racing row closes the attempt before the child's own end reaches the runtime.
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "lost", endedAt: h.clock.iso(), detail: "runner-error" },
      tr("T1", "running", "ready", "child-lost", "runner-error"),
    ]);
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "late", endedAt: h.clock.iso() });
    await h.runtime.settled();
    expect(released).toEqual(["T1#1"]);
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
    expect(h.state("T1")).toBe("ready");
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect(h.verifier.calls).toEqual([]);
    expect(h.launcher.runs).toEqual([]);
  });

  it("m4: a lease-held task's recovered FAILED child end is recorded at once and releases its token", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.hosts.say("ses-c1", { role: "assistant", text: "could not finish", outcome: null }, { role: "idle", text: null, outcome: "error" });
    await h.crash();
    const released = trackReleases(h);
    const reg = foreignLease(h); // the lease rebuild fails: T1 is held
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    // Nothing to commit or verify: the hold does not defer the failed end's own record.
    expect(h.task("T1").attempts[0]?.outcome).toBe("failed");
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect((await h.events()).filter((e) => e.type === "task-transition" && e.taskId === "T1" && e.from === "running" && e.to === "failed")).toHaveLength(1);
    expect(released.filter((k) => k === "T1#1")).toHaveLength(1);
    expect(h.verifier.calls).toEqual([]);
    expect(h.git.calls.some((c) => c.args[0] === "commit")).toBe(false);
    expect(reg.held.get("src/T1.ts")?.taskRef).toBe("other-plan:T9");
    expect(h.launcher.runs).toEqual([]);
  });

  it("m6: a recovered re-verification whose context expires during cleanForChecks re-parks (parkWithoutContext) and verifies once on the next context", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    const clean = h.slots.cleanForChecks.bind(h.slots);
    let expired = false;
    h.slots.cleanForChecks = async (s) => {
      const r = await clean(s);
      if (!expired) {
        expired = true;
        h.launcher.gateValue = NO_CONTEXT; // the context expires between admission and the verifier
      }
      return r;
    };
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    const cleans = (): number => h.log.filter((l) => l === `slots.cleanForChecks:${slot}`).length;
    expect(expired).toBe(true);
    expect(cleans()).toBe(1);
    expect(h.state("T1")).toBe("verifying");
    expect(h.verifier.calls).toEqual([]);
    expect((await h.events()).filter((e) => e.type === "attempt-verdict")).toHaveLength(0);
    h.launcher.gateValue = OK_GATE;
    h.runtime.onRouterToolCall(ORCH);
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(cleans()).toBe(2);
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect((await h.events()).filter((e) => e.type === "attempt-verdict" && e.taskId === "T1")).toHaveLength(1);
    expect((await h.events()).filter((e) => e.type === "task-transition" && e.taskId === "T1" && e.to === "failed")).toHaveLength(0);
  });

  it("#194 (Recovery-R1-m7): parked recovered work is counted once per park and reason (`recovered-work-parked`), then admitted", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "active";
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    h.launcher.gateValue = NO_CONTEXT;
    h.hosts.say("ses-c1", { role: "assistant", text: "DONE: implemented", outcome: null });
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "DONE: implemented", endedAt: h.clock.iso() });
    await h.runtime.settled();
    // More ticks while the root has no context: still one counter for this park.
    for (let i = 0; i < 3; i++) h.runtime.onLeaseReleased();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    expect(await parkedRows(h)).toEqual([{ taskId: "T1", n: "1", work: "end", reason: "no-context" }]);
    h.launcher.gateValue = OK_GATE;
    h.runtime.onRouterToolCall(ORCH);
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(await parkedRows(h)).toHaveLength(1);
  });

  it("#194 (Recovery-R1-m7): work admitted, then parked inside its pipeline (context gone under the task mutex), counts again", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "active";
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    h.launcher.gateValue = NO_CONTEXT;
    h.hosts.say("ses-c1", { role: "assistant", text: "DONE: implemented", outcome: null });
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "DONE: implemented", endedAt: h.clock.iso() });
    await h.runtime.settled();
    expect(await parkedRows(h)).toEqual([{ taskId: "T1", n: "1", work: "end", reason: "no-context" }]);
    // A paused plan's tick reads the gate only to admit recovered work: read 1 admits, read 2 is the pipeline's own check
    // under the task mutex (closed: it parks), and every later read is open, so the next tick admits and processes it.
    await h.runtime.pause(PLAN_ID, ORCH);
    await h.runtime.settled();
    let reads = 0;
    const gate = vi.spyOn(h.launcher, "gate").mockImplementation(() => (++reads === 2 ? NO_CONTEXT : OK_GATE));
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    gate.mockRestore();
    expect(reads).toBeGreaterThanOrEqual(4); // admit, pipeline (parked), admit, pipeline (processed)
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    // The park inside the pipeline is counted by its `finally`, although no later tick finds the work parked again.
    expect(await parkedRows(h)).toEqual([
      { taskId: "T1", n: "1", work: "end", reason: "no-context" },
      { taskId: "T1", n: "1", work: "end", reason: "no-context" },
    ]);
  });

  it("#194 (Recovery-R1-m7): a recovered re-verification behind held leases is counted `lease-held` once, then admitted", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    const reg = foreignLease(h); // the lease rebuild fails: T1 is held
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    // The root's context is there: only the hold parks it, also across ticks.
    h.runtime.onRouterToolCall(ORCH);
    for (let i = 0; i < 2; i++) h.runtime.onLeaseReleased();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("verifying");
    expect(h.verifier.calls).toEqual([]);
    expect(await parkedRows(h)).toEqual([{ taskId: "T1", n: "1", work: "reverify", reason: "lease-held" }]);
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(await parkedRows(h)).toHaveLength(1);
  });
});

describe("#189 R2-pre-2: a dead server's verification trees are swept before recovered work verifies again", () => {
  /**
   * T1 left `verifying` by a server that died; the next process has `verifyTrees`, whose sweeps answer `answers(slot)` in
   * turn (then nothing alive), and a verifier that records the context of each call.
   */
  async function verifyingThenRestart(answers: (slot: string) => VerifyTreeSweep[]) {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    const queue = answers(slot);
    const sweeps: string[] = [];
    const sweepOptions: Array<{ slotsDir: string; signal?: AbortSignal }> = [];
    const journals: string[] = [];
    const journal = { spawned: vi.fn(), exited: vi.fn(), settled: vi.fn() };
    const disposeTrees = vi.fn();
    h.deps.verifyTrees = {
      journal: (planId, taskId, n, s) => {
        journals.push(`${planId}/${taskId}#${n}@${s.name}`);
        return journal;
      },
      sweep: async (planId, opts) => {
        sweeps.push(planId);
        sweepOptions.push(opts);
        h.log.push(`verifyTrees.sweep:${planId}`);
        return queue.shift() ?? { alive: [], killed: [], cleared: 0, refused: [] };
      },
      purge: async () => {},
      dispose: disposeTrees,
    };
    const contexts: Array<PlanTaskContext | undefined> = [];
    const verify = h.verifier.verify.bind(h.verifier);
    h.deps.verifier = { verify: async (t, s, a, ctx) => { contexts.push(ctx); return verify(t, s, a); } };
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    h.runtime.onRouterToolCall(ORCH);
    await h.runtime.settled();
    return { h, slot, sweeps, sweepOptions, journals, journal, contexts, disposeTrees };
  }

  /** The open items the sweeps raised for `slot` (a dead server's verification that may still run there). */
  const treeItems = (h: Harness, slot: string): InboxItem[] =>
    h.ledger().inbox.filter((i) => i.text.includes(`ran in slot ${slot} may still be running`));

  const counterRows = async (h: Harness, key: string): Promise<Record<string, string>[]> =>
    (await h.events()).flatMap((e) => (e.type === "metric" && e.metric.name === "counter" && e.metric.key === key ? [e.metric.labels] : []));

  it("the activation sweeps before the re-verification cleans or verifies, and verify carries the attempt's journal", async () => {
    const x = await verifyingThenRestart(() => [{ alive: [], killed: [4242], cleared: 1, refused: [] }]);
    await untilEnqueued(x.h, "T1");
    await x.h.runtime.settled();
    expect(x.sweeps).toEqual([PLAN_ID]);
    // L8: the sweep validates each journal's slot against the plan's slots directory; M2: it is aborted with the attachment.
    expect(x.sweepOptions[0]?.slotsDir).toBe(x.h.ledger().config.slotsDir ?? defaultSlotsDir(REPO, PLAN_ID));
    expect(x.sweepOptions[0]?.signal).toBeInstanceOf(AbortSignal);
    const swept = x.h.log.indexOf(`verifyTrees.sweep:${PLAN_ID}`);
    expect(swept).toBeGreaterThanOrEqual(0);
    expect(swept).toBeLessThan(x.h.log.indexOf(`slots.cleanForChecks:${x.slot}`));
    expect(x.h.verifier.calls).toEqual(["T1#1"]);
    expect(x.journals).toEqual([`${PLAN_ID}/T1#1@${x.slot}`]);
    expect(x.contexts[0]?.processJournal).toBe(x.journal);
    expect(await parkedRows(x.h)).toEqual([]);
    expect(await counterRows(x.h, "verify-tree-killed")).toEqual([{ pids: "4242" }]);
    expect(x.h.ledger().inbox.filter((i) => i.answer === null && i.text.includes("may still be running"))).toEqual([]);
  });

  it("an unconfirmed kill parks the slot's recovered work with one blocking item naming the PIDs; a resume sweeps again, then verifies once", async () => {
    const reason = "the sweep did not finish (PowerShell is not in FullLanguage mode (exit 3))";
    const x = await verifyingThenRestart((slot) => [
      { alive: [{ slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242, 4343], reason }], killed: [], cleared: 0, refused: [] },
    ]);
    for (let i = 0; i < 3; i++) x.h.runtime.onLeaseReleased();
    await x.h.runtime.settled();
    expect(x.h.state("T1")).toBe("verifying");
    expect(x.h.verifier.calls).toEqual([]);
    expect(x.h.log).not.toContain(`slots.cleanForChecks:${x.slot}`);
    expect(await parkedRows(x.h)).toEqual([{ taskId: "T1", n: "1", work: "reverify", reason: "verify-tree-alive" }]);
    expect(await counterRows(x.h, "verify-tree-alive")).toEqual([{ slot: x.slot, taskId: "T1", pids: "4242,4343" }]);
    const items = x.h.ledger().inbox.filter((i) => i.answer === null && i.text.includes("may still be running"));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "failure", severity: "blocking", taskId: "T1" });
    expect(items[0]?.text).toContain(`the verification of T1#1 that a dead server (pid 777) ran in slot ${x.slot} may still be running (pid 4242, 4343): ${reason}`);
    expect(items[0]?.text).toContain(`then /plan resume ${PLAN_ID} (the resume sweeps again)`);
    // The plan is running: the resume is a retry (no status change) that sweeps again, and now nothing is left.
    expect(x.h.ledger().status).toBe("running");
    await x.h.runtime.resume(PLAN_ID, ORCH);
    await untilEnqueued(x.h, "T1");
    await x.h.runtime.settled();
    expect(x.sweeps).toEqual([PLAN_ID, PLAN_ID]);
    expect(x.h.verifier.calls).toEqual(["T1#1"]);
    expect(await parkedRows(x.h)).toHaveLength(1);
    // L6: the slot is confirmed clear, so its item is closed.
    expect(treeItems(x.h, x.slot).map((i) => i.answer)).toEqual(["resolved: the sweep found nothing of the dead server left running"]);
  });

  it("re-review 5: the item lists the processes started after the recorded run apart, as maybe the user's own, to check first", async () => {
    const reason = "taskkill did not end pid 4242; pid 4343 was started after the recorded run could still start processes (a later owner of its pid?), never killed";
    const x = await verifyingThenRestart((slot) => [
      { alive: [{ slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242, 4343], late: [4343], reason }], killed: [], cleared: 0, refused: [] },
    ]);
    for (let i = 0; i < 3; i++) x.h.runtime.onLeaseReleased();
    await x.h.runtime.settled();
    expect(x.h.verifier.calls).toEqual([]);
    expect(await parkedRows(x.h)).toEqual([{ taskId: "T1", n: "1", work: "reverify", reason: "verify-tree-alive" }]);
    const items = treeItems(x.h, x.slot).filter((i) => i.answer === null);
    expect(items).toHaveLength(1);
    const text = items[0]?.text ?? "";
    // The failed kill is named in the PID list; the late one is not, but apart, with what to do about it.
    expect(text).toContain(`ran in slot ${x.slot} may still be running (pid 4242): ${reason}`);
    expect(text).toContain("; pid 4343 started after the dead server's run could still start processes, so they may be your own processes");
    expect(text).toContain("check them before ending them");
    expect(text).toContain(`then /plan resume ${PLAN_ID} (the resume sweeps again)`);
  });

  it("#229: the item lists the processes started after this server started apart too, as the run's or maybe the user's own", async () => {
    const reason = "taskkill did not end pid 4242; pid 4444 was started after this process started (by the dead server's run or a later owner of its pid?), never killed";
    const x = await verifyingThenRestart((slot) => [
      { alive: [{ slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242, 4444], after: [4444], reason }], killed: [], cleared: 0, refused: [] },
    ]);
    for (let i = 0; i < 3; i++) x.h.runtime.onLeaseReleased();
    await x.h.runtime.settled();
    expect(x.h.verifier.calls).toEqual([]);
    expect(await parkedRows(x.h)).toEqual([{ taskId: "T1", n: "1", work: "reverify", reason: "verify-tree-alive" }]);
    const text = treeItems(x.h, x.slot).filter((i) => i.answer === null)[0]?.text ?? "";
    // The failed kill is named in the PID list; the `after` one is not, but apart, with what to do about it.
    expect(text).toContain(`ran in slot ${x.slot} may still be running (pid 4242): ${reason}`);
    expect(text).toContain("; pid 4444 started after this server started, while the dead server's run could still start processes, so they may be that run's or your own processes");
    expect(text).toContain("check them before ending them");
    expect(text).not.toContain("pid 4242, 4444");
  });

  it("re-review 1: dispose stops the verification journals' heartbeat", async () => {
    const x = await verifyingThenRestart(() => [{ alive: [], killed: [], cleared: 0, refused: [] }]);
    await untilEnqueued(x.h, "T1");
    await x.h.runtime.settled();
    expect(x.disposeTrees).not.toHaveBeenCalled();
    await x.h.runtime.dispose();
    expect(x.disposeTrees).toHaveBeenCalledTimes(1);
  });

  it("L6: a resume that only re-sweeps leaves the streak breakers, phases and queue alone; a full resume still checks phases", async () => {
    const alive = (slot: string): VerifyTreeSweep => ({ alive: [{ slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242], reason: "exit 3" }], killed: [], cleared: 0, refused: [] });
    const x = await verifyingThenRestart((slot) => [alive(slot), alive(slot)]);
    const checkPhase = vi.spyOn(x.h.parts().queue, "checkPhase");
    const mark = x.h.log.length;
    await x.h.runtime.resume(PLAN_ID, ORCH); // still alive
    await x.h.runtime.settled();
    expect(x.sweeps).toEqual([PLAN_ID, PLAN_ID]);
    expect(checkPhase).not.toHaveBeenCalled();
    expect(x.h.log.slice(mark).filter((l) => l.startsWith("queue."))).toEqual([]);
    expect(treeItems(x.h, x.slot).filter((i) => i.answer === null).length).toBeGreaterThan(0);
    await x.h.runtime.resume(PLAN_ID, ORCH); // clear now: admitted, the item closed
    await untilEnqueued(x.h, "T1");
    await x.h.runtime.settled();
    expect(checkPhase).not.toHaveBeenCalled();
    expect(treeItems(x.h, x.slot).every((i) => i.answer !== null)).toBe(true);
    // Control: a full resume of a paused plan checks its phases.
    await x.h.runtime.pause(PLAN_ID, ORCH);
    await x.h.runtime.resume(PLAN_ID, ORCH);
    expect(checkPhase).toHaveBeenCalled();
  });

  it("M2: a dispose while the activation sweeps aborts it; nothing is parked or raised for it", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    let sweeping = false;
    h.deps.verifyTrees = {
      journal: () => ({ spawned() {}, exited() {}, settled() {} }),
      sweep: (_planId, opts) => new Promise((resolve) => {
        sweeping = true;
        const unconfirmed: VerifyTreeSweep = { alive: [{ slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242], reason: "the sweep was aborted" }], killed: [], cleared: 0, refused: [] };
        opts.signal?.addEventListener("abort", () => resolve(unconfirmed), { once: true });
        // Without the signal (the defect) the sweep would end on its own, after the dispose.
        setTimeout(() => resolve(unconfirmed), 1000);
      }),
      purge: async () => {},
    };
    h.engine();
    const started = h.runtime.start();
    await until(() => sweeping, "the activation sweep");
    await h.runtime.dispose();
    await started;
    await new Promise((r) => setTimeout(r, 1200));
    expect(h.logs.filter((l) => l.includes("may still run") || l.includes("inbox raise failed"))).toEqual([]);
    const events = await h.events();
    expect(events.filter((e) => e.type === "inbox-added" && e.item.text.includes("may still be running"))).toEqual([]);
    expect(events.filter((e) => e.type === "metric" && e.metric.name === "counter" && e.metric.key === "verify-tree-alive")).toEqual([]);
  });

  it("a resume whose sweep still cannot confirm keeps the work parked; an unreadable journal parks every recovered work", async () => {
    const x = await verifyingThenRestart(() => [
      { alive: [{ slot: "", taskId: null, n: null, serverPid: null, pids: [], reason: "the journal directory could not be read: EACCES" }], killed: [], cleared: 0, refused: [] },
      { alive: [{ slot: "", taskId: null, n: null, serverPid: null, pids: [], reason: "the journal directory could not be read: EACCES" }], killed: [], cleared: 0, refused: [] },
    ]);
    const items = (): string[] => x.h.ledger().inbox.filter((i) => i.answer === null && i.text.includes("could not be swept")).map((i) => i.text);
    expect(items()).toEqual([
      `the verification process journal of plan ${PLAN_ID} could not be swept (the journal directory could not be read: EACCES); every recovered verification of the plan waits so it cannot overlap a dead server's checks: fix the cause, then /plan resume ${PLAN_ID} (the resume sweeps again)`,
    ]);
    expect(x.h.ledger().inbox.find((i) => i.text.includes("could not be swept"))?.taskId).toBeNull();
    await x.h.runtime.resume(PLAN_ID, ORCH);
    await x.h.runtime.settled();
    expect(x.sweeps).toEqual([PLAN_ID, PLAN_ID]);
    expect(x.h.verifier.calls).toEqual([]);
    // Raised again with the same text (the real policy deduplicates on it; this harness's policy records each raise).
    expect(new Set(items()).size).toBe(1);
    expect(await parkedRows(x.h)).toEqual([{ taskId: "T1", n: "1", work: "reverify", reason: "verify-tree-alive" }]);
    // The third sweep finds nothing: admitted.
    await x.h.runtime.resume(PLAN_ID, ORCH);
    await untilEnqueued(x.h, "T1");
    expect(x.h.verifier.calls).toEqual(["T1#1"]);
  });

  it("a sweep that throws is taken as an unreadable journal (fail closed)", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    h.deps.verifyTrees = {
      journal: () => { throw new Error("unused"); },
      sweep: async () => { throw new Error("sweep bug"); },
      purge: async () => {},
    };
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    h.runtime.onRouterToolCall(ORCH);
    await h.runtime.settled();
    expect(h.verifier.calls).toEqual([]);
    expect(h.ledger().inbox.some((i) => i.text.includes("could not be swept (sweep bug)"))).toBe(true);
  });

  it("merges one slot's journals, names a journal without attempt or server and a task's unreadable journal, and closes each item once its key is clear", async () => {
    const late = "pid 5151 was started after the recorded run could still start processes, never killed";
    const x = await verifyingThenRestart((slot) => [
      { alive: [
        // One slot, three journals: the same reason is said once, a different one is added; the PIDs are merged.
        { slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242], reason: "taskkill did not end pid 4242" },
        { slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242, 4343], reason: "taskkill did not end pid 4242" },
        { slot, taskId: "T1", n: 1, serverPid: 777, pids: [4444], reason: "exit 3" },
        // Another slot's journal that names no attempt or server, whose only process is a late one.
        { slot: "slot-9", taskId: "T1", n: null, serverPid: null, pids: [5151], late: [5151], reason: late },
        // A task's journal that could not be read: no slot, no attempt.
        { slot: "", taskId: "T1", n: null, serverPid: null, pids: [], reason: "its journal could not be read: EACCES" },
      ], killed: [], cleared: 0, refused: [] },
      { alive: [{ slot: "", taskId: "T1", n: 1, serverPid: null, pids: [], reason: "its journal is truncated" }], killed: [], cleared: 0, refused: [] },
    ]);
    const open = (): string[] => x.h.ledger().inbox.filter((i) => i.answer === null && i.text.includes("dead server")).map((i) => i.text);
    const resume = `then /plan resume ${PLAN_ID} (the resume sweeps again)`;
    const unreadable = `the verification process journal of T1 in plan ${PLAN_ID} could not be swept (its journal could not be read: EACCES); its `
      + `recovered work waits so it cannot overlap a dead server's checks: fix the cause, ${resume}`;
    expect(x.h.verifier.calls).toEqual([]);
    expect(await parkedRows(x.h)).toEqual([{ taskId: "T1", n: "1", work: "reverify", reason: "verify-tree-alive" }]);
    expect(open()).toEqual([
      `the verification of T1#1 that a dead server (pid 777) ran in slot ${x.slot} may still be running (pid 4242, 4343, 4444): taskkill did not `
        + `end pid 4242; exit 3; the slot's recovered work waits so it cannot overlap those processes: end them, ${resume}`,
      `the verification of T1 that a dead server ran in slot slot-9 may still be running: ${late}; pid 5151 started after the dead server's `
        + "run could still start processes, so they may be your own processes (an editor or a shell on the slot): check them before ending them; "
        + `the slot's recovered work waits so it cannot overlap those processes: end them, ${resume}`,
      unreadable,
    ]);
    expect(x.h.ledger().inbox.filter((i) => i.text.includes("dead server")).map((i) => i.taskId)).toEqual(["T1", "T1", "T1"]);

    // Only the task's journal is still unconfirmed: the slots' items close, the task's stays and its new one is raised; T1 still waits.
    await x.h.runtime.resume(PLAN_ID, ORCH);
    await x.h.runtime.settled();
    expect(x.h.verifier.calls).toEqual([]);
    expect(open()).toEqual([
      unreadable,
      `the verification process journal of T1#1 in plan ${PLAN_ID} could not be swept (its journal is truncated); its recovered work waits so `
        + `it cannot overlap a dead server's checks: fix the cause, ${resume}`,
    ]);

    // The third sweep finds nothing: every item is closed (the answered ones are left alone) and T1 is verified once.
    await x.h.runtime.resume(PLAN_ID, ORCH);
    await untilEnqueued(x.h, "T1");
    await x.h.runtime.settled();
    expect(x.sweeps).toEqual([PLAN_ID, PLAN_ID, PLAN_ID]);
    expect(x.h.verifier.calls).toEqual(["T1#1"]);
    expect(open()).toEqual([]);
    expect(x.h.ledger().inbox.filter((i) => i.text.includes("dead server")).map((i) => i.answer))
      .toEqual(Array.from({ length: 4 }, () => "resolved: the sweep found nothing of the dead server left running"));
  });

  it("#252: a slot's item whose journal names no task closes once its slot is clear, as a task's item does", async () => {
    const resolved = "resolved: the sweep found nothing of the dead server left running";
    // Journals with a slot and no task: one names its attempt, one does not.
    const noTask = (slot: string, n: number | null, pid: number): VerifyTreeSweep["alive"][number] =>
      ({ slot, taskId: null, n, serverPid: null, pids: [pid], reason: "exit 3" });
    const unconfirmed = [noTask("slot-8", 2, 5050), noTask("slot-9", null, 5151)];
    const x = await verifyingThenRestart((slot) => [
      { alive: [{ slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242], reason: "exit 3" }, ...unconfirmed], killed: [], cleared: 0, refused: [] },
      // T1's slot is clear now; slot-8 and slot-9 are still unconfirmed.
      { alive: unconfirmed, killed: [], cleared: 0, refused: [] },
    ]);
    const resume = `then /plan resume ${PLAN_ID} (the resume sweeps again)`;
    const waits = `the slot's recovered work waits so it cannot overlap those processes: end them, ${resume}`;
    const t1 = `the verification of T1#1 that a dead server (pid 777) ran in slot ${x.slot} may still be running (pid 4242): exit 3; ${waits}`;
    // No task: "a task", two words, which the close check's `\S+` could not read (#252).
    const numbered = `the verification of a task#2 that a dead server ran in slot slot-8 may still be running (pid 5050): exit 3; ${waits}`;
    const bare = `the verification of a task that a dead server ran in slot slot-9 may still be running (pid 5151): exit 3; ${waits}`;
    const open = (): string[] =>
      [...new Set(x.h.ledger().inbox.filter((i) => i.answer === null && i.text.includes("dead server")).map((i) => i.text))];
    const answers = (text: string): Array<string | null> => x.h.ledger().inbox.filter((i) => i.text === text).map((i) => i.answer);
    expect(x.h.verifier.calls).toEqual([]);
    expect(open()).toEqual([t1, numbered, bare]);
    expect(x.h.ledger().inbox.filter((i) => i.text === numbered || i.text === bare).map((i) => i.taskId)).toEqual([null, null]);

    // T1's slot is clear: its item closes and T1 is verified; the items of the slots still unconfirmed stay open.
    await x.h.runtime.resume(PLAN_ID, ORCH);
    await untilEnqueued(x.h, "T1");
    await x.h.runtime.settled();
    expect(x.h.verifier.calls).toEqual(["T1#1"]);
    expect(answers(t1)).toEqual([resolved]);
    expect(open()).toEqual([numbered, bare]);

    // The third sweep finds both slots clear: their items close too (before #252 they stayed open for good).
    await x.h.runtime.resume(PLAN_ID, ORCH);
    await x.h.runtime.settled();
    expect(x.sweeps).toEqual([PLAN_ID, PLAN_ID, PLAN_ID]);
    expect(open()).toEqual([]);
    for (const text of [numbered, bare]) {
      // Raised by each sweep that found the slot unconfirmed (this harness's policy records each raise); all closed.
      expect(answers(text).length, text).toBeGreaterThan(0);
      expect(answers(text).every((a) => a === resolved), text).toBe(true);
    }
  });

  it("a journal that cannot be created leaves the verification unjournaled, never failed", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    const contexts: Array<PlanTaskContext | undefined> = [];
    const verify = h.verifier.verify.bind(h.verifier);
    h.deps.verifier = { verify: async (t, s, a, ctx) => { contexts.push(ctx); return verify(t, s, a); } };
    h.deps.verifyTrees = { journal: () => { throw new Error("invalid id"); }, sweep: async () => ({ alive: [], killed: [], cleared: 0, refused: [] }), purge: async () => {} };
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    h.runtime.onRouterToolCall(ORCH);
    await untilEnqueued(h, "T1");
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(contexts[0]).not.toHaveProperty("processJournal");
    expect(h.logs.some((l) => l.includes("the verification of T1#1 is not journaled"))).toBe(true);
  });
});

describe("#189 R2-pre-3 interplay: resetSlotContents and a stale index.lock", () => {
  const LOCKED = "fatal: Unable to create 'C:/omr-rt/.git/worktrees/s/index.lock': File exists.";
  /** #229: git's message for the slot's own lock (GitDouble's `--git-path index.lock` in `cwd`), as git spells it. */
  const lockedIn = (cwd: string, path = resolve(cwd, ".git", "index.lock")): string =>
    `fatal: Unable to create '${path.replace(/\\/g, "/")}': File exists.`;

  it.each([false, true])("a reset failing on index.lock removes the lock once and retries; one that still fails is reported (persistent=%s)", async (persistent) => {
    const h = await mk(planOf([task("T1")]));
    h.deps.self = { pid: 100, hostname: "host-a", token: "before-kill" };
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    const run = h.git.run.bind(h.git);
    let failures = 0;
    h.git.run = async (args, o) => {
      const fail = args.join(" ") === "reset --hard HEAD" && (persistent || failures === 0);
      if (!fail) return run(args, o);
      failures += 1;
      h.git.calls.push({ args: [...args], cwd: o.cwd });
      return { code: 128, signal: null, stdout: "", stderr: lockedIn(o.cwd), truncated: false, durationMs: 0 };
    };
    // The launcher is provably dead and no tool was in flight: the child is lost at once and its slot reset (R4).
    h.engine(REPO, { self: { pid: 200, hostname: "host-a", token: "after-kill" }, isAlive: () => false });
    await h.runtime.start();
    // The reset precedes the relaunch (attempt 2, whose launch stays in flight).
    await h.runOf("T1", 2);
    const verbs = h.git.calls.map((c) => c.args.join(" "));
    const resets = verbs.flatMap((v, i) => (v === "reset --hard HEAD" ? [i] : []));
    expect(resets.length).toBeGreaterThanOrEqual(2);
    // The retry follows the lock's removal (its path asked of git).
    expect(verbs.slice(resets[0]! + 1, resets[1]!)).toContain("rev-parse --git-path index.lock");
    // Metrics are journaled behind the plan's metric chain.
    if (persistent) await until(async () => (await counterRows(h, "slot-reset-failed")).length > 0, "slot-reset-failed counted");
    const failed = await counterRows(h, "slot-reset-failed");
    if (persistent) {
      expect(failed.length).toBeGreaterThanOrEqual(1);
      expect(failed.every((row) => row.taskId === "T1" && row.op === "reset")).toBe(true);
      expect(resets).toHaveLength(failed.length * 2); // exactly one retry per reset step
      // R2-pre-3 (#187): the failure is logged with the slot and git's exit, once the reset's steps ran.
      expect(h.logs.some((l) => l.includes("slot reset of T1 (") && l.includes("git reset --hard HEAD exited 128"))).toBe(true);
    } else {
      expect(failed).toEqual([]);
      expect(failures).toBe(1);
    }
  });

  async function counterRows(h: Harness, key: string): Promise<Record<string, string>[]> {
    return (await h.events()).flatMap((e) => (e.type === "metric" && e.metric.name === "counter" && e.metric.key === key ? [e.metric.labels] : []));
  }

  /** T1 runs, the process dies with a provably dead launcher: the restart resets T1's slot (R4), every reset failing with `stderr`. */
  async function resetFailing(
    stderr: string | ((cwd: string) => string), trees?: (slot: string) => VerifyTreeSweep, gitPath?: (cwd: string, name: string) => string,
  ): Promise<{ h: Harness; verbs: () => string[] }> {
    const h = await mk(planOf([task("T1")]));
    h.deps.self = { pid: 100, hostname: "host-a", token: "before-kill" };
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.crash();
    if (gitPath !== undefined) h.git.gitPathOf = gitPath;
    const run = h.git.run.bind(h.git);
    h.git.run = async (args, o) => {
      if (args.join(" ") !== "reset --hard HEAD") return run(args, o);
      h.git.calls.push({ args: [...args], cwd: o.cwd });
      return { code: 128, signal: null, stdout: "", stderr: typeof stderr === "string" ? stderr : stderr(o.cwd), truncated: false, durationMs: 0 };
    };
    if (trees !== undefined) {
      h.deps.verifyTrees = { journal: () => ({ spawned() {}, exited() {}, settled() {} }), sweep: async () => trees(slot), purge: async () => {} };
    }
    h.engine(REPO, { self: { pid: 200, hostname: "host-a", token: "after-kill" }, isAlive: () => false });
    await h.runtime.start();
    await h.runOf("T1", 2);
    await until(async () => (await counterRows(h, "slot-reset-failed")).length > 0, "slot-reset-failed counted");
    return { h, verbs: () => h.git.calls.map((c) => c.args.join(" ")) };
  }

  it("L7: a failure that only mentions index.lock (not git's `Unable to create '…index.lock': File exists`) never removes it", async () => {
    const x = await resetFailing("fatal: the index.lock of this worktree is held by another git");
    expect(x.verbs()).not.toContain("rev-parse --git-path index.lock");
    expect(x.verbs().filter((v) => v === "reset --hard HEAD")).toHaveLength(1);
  });

  it("#229: a lock path with an apostrophe is git's leftover index.lock too: removed once, the step retried", async () => {
    // The slot's git dir lies below a directory with an apostrophe; git quotes that lock.
    const lock = join(tmpdir(), "omr-rt", "it's here", ".git", "worktrees", "s", "index.lock");
    const hint = "\n\nAnother git process seems to be running in this repository, e.g.\nan editor opened by 'git commit'. Please make sure all processes";
    const x = await resetFailing((cwd) => `${lockedIn(cwd, lock)}${hint}`, undefined, () => lock);
    const verbs = x.verbs();
    const resets = verbs.flatMap((v, i) => (v === "reset --hard HEAD" ? [i] : []));
    expect(resets.length).toBeGreaterThanOrEqual(2);
    expect(verbs.slice(resets[0]! + 1, resets[1]!)).toContain("rev-parse --git-path index.lock");
  });

  it("#229: a ref lock git names `…/t/index.lock` (a task id `index`) is not the slot's lock: kept, the step not retried", async () => {
    const x = await resetFailing((cwd) => lockedIn(cwd, resolve(cwd, ".git", "refs", "heads", "omr", PLAN_ID, "t", "index.lock")));
    // git's wording, so the slot's lock path is asked; it is not the lock git named, so nothing is removed or retried.
    expect(x.verbs()).toContain("rev-parse --git-path index.lock");
    expect(x.verbs().filter((v) => v === "reset --hard HEAD")).toHaveLength(1);
  });

  it("L7: a slot that may still run a dead server's verification never has its index.lock removed", async () => {
    const x = await resetFailing(LOCKED, (slot) => ({
      alive: [{ slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242], reason: "exit 3" }], killed: [], cleared: 0, refused: [],
    }));
    expect(x.verbs()).not.toContain("rev-parse --git-path index.lock");
    expect(x.verbs().filter((v) => v === "reset --hard HEAD")).toHaveLength(1);
  });

  /**
   * #239: T1's relaunch (attempt 2) runs in the slot T1's lost attempt left and completes; its commit fails on the slot's
   * own `index.lock` (a real file, the path git names). `trees` is what the restart sweep reported.
   */
  async function commitOnLockedSlot(trees?: (slot: string) => VerifyTreeSweep): Promise<{ h: Harness; lock: string; commits: () => number }> {
    let lock = "";
    // A reset failure that does not name the lock: only the commit's removal is under test.
    const x = await resetFailing("fatal: could not reset the index", trees, (_cwd, name) => (name === "index.lock" && lock !== "" ? lock : `.git/${name}`));
    lock = join(x.h.root, "slot-git", "index.lock");
    await mkdir(join(x.h.root, "slot-git"), { recursive: true });
    await writeFile(lock, "");
    const mark = x.h.git.calls.length;
    x.h.git.failOn = { verb: "commit", stderr: lockedIn("", lock) };
    const run = await x.h.runOf("T1", 2);
    x.h.hosts.contexts.set("ses-c2", { messages: [{ role: "user", text: run.req.prompt, outcome: null }], toolInFlight: false });
    await run.child("ses-c2");
    run.complete("Done.");
    await until(() => x.h.logs.some((l) => l.includes("task T1 git commit failed")), "the commit failure");
    return { h: x.h, lock, commits: () => x.h.git.verbsSince(mark).filter((v) => v.startsWith("commit ")).length };
  }

  it("#239 (L7): a commit never removes the index.lock of a slot that may still run a dead server's verification", async () => {
    const x = await commitOnLockedSlot((slot) => ({
      alive: [{ slot, taskId: "T1", n: 1, serverPid: 777, pids: [4242], reason: "exit 3" }], killed: [], cleared: 0, refused: [],
    }));
    expect(existsSync(x.lock)).toBe(true);
    expect(x.h.git.calls.map((c) => c.args.join(" "))).not.toContain("rev-parse --git-path index.lock");
    expect(x.commits()).toBe(1);
    expect(x.h.logs.some((l) => l.includes("the index.lock of slot slot-1 is kept: a dead server's verification may still run there"))).toBe(true);
  });

  it("#239 (L7): control: with no dead server's verification in the slot, the commit removes that lock and retries once", async () => {
    const x = await commitOnLockedSlot();
    expect(existsSync(x.lock)).toBe(false);
    expect(x.h.git.calls.map((c) => c.args.join(" "))).toContain("rev-parse --git-path index.lock");
    expect(x.commits()).toBe(2);
  });
});

describe("pdf2-1 round 4 minor-1: recovered ends dropped by an abort", () => {
  it("an abort releases the binding and the capacity token of a registered, unadmitted recovered end", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "active"; // adopted: the forced capacity token is this attempt's
    h.engine();
    h.launcher.gateValue = { ok: false, reason: "awaiting-first-router-call",
      wake: { reason: "stale-context", stateKey: "await-router-call:restart:ses-0" } };
    const owners = new Map<string, string>();
    const released: string[] = [];
    h.deps.capacity = (o) => {
      const c = createCapacityController(o);
      return {
        ...c,
        acquire: (provider, heavy, taskId, attempt, opts) => {
          const tok = c.acquire(provider, heavy, taskId, attempt, opts);
          owners.set(tok.id, `${taskId}#${attempt}`);
          return tok;
        },
        release: (tok, result) => {
          released.push(`${owners.get(tok.id) ?? tok.id}:${result}`);
          c.release(tok, result);
        },
      };
    };
    const bindingReleases: string[] = [];
    const port: TaskLauncher = h.launcher;
    port.releaseBinding = (child) => { bindingReleases.push(child); };
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    // No root context: the end is registered as recovered work and not admitted.
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "DONE: implemented", endedAt: h.clock.iso() });
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    expect(bindingReleases).toEqual([]);
    expect(released).toEqual([]);
    await h.runtime.abort(PLAN_ID, ORCH);
    await h.runtime.settled();
    expect(h.state("T1")).toBe("cancelled");
    // The launcher's held binding of the completed child and the attempt's token are released, not kept until dispose.
    expect(bindingReleases).toEqual(["ses-c1"]);
    expect(released).toEqual(["T1#1:other"]);
  });

  it("N3: an admitted recovered end whose task moved on still releases its token, its bindings and its session", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "active"; // adopted and re-bound: the forced capacity token and the rebound binding are its
    h.engine();
    h.launcher.gateValue = { ok: false, reason: "awaiting-first-router-call",
      wake: { reason: "stale-context", stateKey: "await-router-call:restart:ses-0" } };
    const owners = new Map<string, string>();
    const released: string[] = [];
    h.deps.capacity = (o) => {
      const c = createCapacityController(o);
      return {
        ...c,
        acquire: (provider, heavy, taskId, attempt, opts) => {
          const tok = c.acquire(provider, heavy, taskId, attempt, opts);
          owners.set(tok.id, `${taskId}#${attempt}`);
          return tok;
        },
        release: (tok, result) => {
          released.push(`${owners.get(tok.id) ?? tok.id}:${result}`);
          c.release(tok, result);
        },
      };
    };
    const bindingReleases: string[] = [];
    const port: TaskLauncher = h.launcher;
    port.releaseBinding = (child) => { bindingReleases.push(child); };
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.bindings.binds.map((b) => b.childSessionID)).toEqual(["ses-c1"]);
    // No root context: the end is registered as recovered work and waits for admission.
    await h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "DONE: implemented", endedAt: h.clock.iso() });
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    // Meanwhile the queue's row 34 closes the attempt (a reverted dependency): the parked end's identity moved on.
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "interrupted", endedAt: h.clock.iso(), detail: "dep-reverted" },
      tr("T1", "running", "blocked", "dep-reverted"),
      { type: "task-slot", taskId: "T1", slot: null, branch: null },
    ]);
    expect(released.filter((r) => r.startsWith("T1#1:"))).toEqual([]);
    expect(h.bindings.evicted).toEqual([]);
    h.launcher.gateValue = OK_GATE;
    h.runtime.onRouterToolCall(ORCH);
    await until(() => released.some((r) => r.startsWith("T1#1:")), "the moved end's bookkeeping");
    await h.runtime.settled();
    // `processEndNow` ignores the closed attempt (nothing is committed or verified) and still does its bookkeeping.
    expect(released.filter((r) => r.startsWith("T1#1:"))).toEqual(["T1#1:other"]);
    expect(bindingReleases).toEqual(["ses-c1"]);
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "interrupted", verdict: null });
    expect(h.verifier.calls).toEqual([]);
  });
});

describe("G-1: a child recovery adopted is stopped before its slot goes back", () => {
  /** Row 34 as the queue journals it for the running dependent T1 of a reverted task; returns T1's slot. */
  async function row34(h: Harness): Promise<string> {
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "interrupted", endedAt: h.clock.iso(), detail: "dep-reverted" },
      tr("T1", "running", "blocked", "dep-reverted"),
      { type: "task-slot", taskId: "T1", slot: null, branch: null },
    ]);
    return slot;
  }

  /** The interrupts (logged by `interruptImpl`) and the pool's releases since `mark`, in order. */
  function trace(h: Harness, mark: number): string[] {
    return h.log.slice(mark).filter((l) => l.startsWith("hosts.interrupt:") || l.startsWith("slots.release:"));
  }

  /** As create.ts's `settle`: the queue's release of T1's slot runs once the runtime no longer reports its child live. */
  async function settledRelease(h: Harness, slot: string): Promise<void> {
    await until(() => h.runtime.childLive?.(PLAN_ID, "T1") === false, "T1's child no longer live", () => ({ logs: h.logs }));
    await need(h.parts().releaseSlot, "the releaseSlot hook")("T1", slot);
  }

  /**
   * QA-4.2-41: the stop of the adopted `child` interrupted it, evicted its binding and read its context once, so it waits
   * for the child's end (its next poll is a clock timer): the deterministic point for "nothing released yet" checks.
   */
  async function untilStopWaits(h: Harness, child: string, from: number): Promise<void> {
    await until(() => {
      const ops = h.hosts.ops.slice(from);
      const i = ops.indexOf(`interrupt:${child}`);
      return i >= 0 && ops.indexOf(`context:${child}`, i + 1) > i;
    }, `the stop of ${child} waiting for its end`, () => ({ ops: h.hosts.ops.slice(from), logs: h.logs }));
  }

  /** The open blocking items that hold `slot`. */
  function holds(h: Harness, slot: string): InboxItem[] {
    return h.ledger().inbox.filter((i) => i.answer === null && i.severity === "blocking" && i.text.startsWith(`the work in slot ${slot} `));
  }

  it("row 34 + onReverted: the adopted child is interrupted and its binding evicted; the slot goes back once, after its end", async () => {
    const h = await adoptedAndRebound();
    const mark = h.log.length;
    h.hosts.interruptImpl = async (sid) => {
      h.log.push(`hosts.interrupt:${sid}`);
    };
    const slot = await row34(h);
    // The queue's settle polls before `onReverted`: the adopted child is reported live, nothing is released.
    expect(h.runtime.childLive?.(PLAN_ID, "T1")).toBe(true);
    h.parts().listener.onReverted("T1");
    await untilStopWaits(h, "ses-c1", 0);
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
    expect(h.slots.released).toEqual([]);
    expect(h.runtime.childLive?.(PLAN_ID, "T1")).toBe(true);
    // The interrupt's own end: the wait ends, the slot is saved and goes back once (the queue's release finds it gone).
    h.hosts.emit({ type: "execution.interrupted", sessionID: "ses-c1", at: h.clock.iso() });
    await settledRelease(h, slot);
    await h.runtime.settled();
    expect(trace(h, mark)).toEqual(["hosts.interrupt:ses-c1", `slots.release:${slot}`]);
    expect(h.slots.released).toEqual([slot]);
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
    expect(holds(h, slot)).toEqual([]);
  });

  it("an adopted child whose interrupt fails keeps its slot leased under the hold, with one blocking item; nothing is released", async () => {
    const h = await adoptedAndRebound();
    h.hosts.interruptImpl = async () => {
      throw new Error("the host refused the interrupt");
    };
    const slot = await row34(h);
    h.parts().listener.onReverted("T1");
    await settledRelease(h, slot);
    await h.runtime.settled();
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    expect(h.slots.released).toEqual([]);
    expect(h.slots.records.get(slot)?.state).toBe("leased");
    const items = holds(h, slot);
    expect(items).toHaveLength(1);
    expect(items[0]?.text).toContain("its adopted child ses-c1 could not be stopped");
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
  });

  it("an adopted child that does not end within the bound after its interrupt keeps its slot held, as a failed interrupt", async () => {
    const h = await adoptedAndRebound();
    const slot = await row34(h);
    h.parts().listener.onReverted("T1");
    await until(() => h.hosts.interrupts.includes("ses-c1"), "the adopted child interrupted");
    // No terminal event and no idle context: each poll step of the wait, up to the bound.
    for (let ms = 0; ms <= RECOVERY_LIVENESS_MS && h.runtime.childLive?.(PLAN_ID, "T1") === true; ms += RECOVERY_POLL_MS) {
      await pause(10);
      h.clock.advance(RECOVERY_POLL_MS);
    }
    await settledRelease(h, slot);
    await h.runtime.settled();
    expect(h.logs.some((l) => l.includes("the adopted child ses-c1 of T1 did not end within"))).toBe(true);
    expect(h.slots.released).toEqual([]);
    expect(h.slots.records.get(slot)?.state).toBe("leased");
    expect(holds(h, slot)).toHaveLength(1);
  });

  it("abort: the adopted child is interrupted and awaited; its slot is saved and released once, after its end", async () => {
    const h = await adoptedAndRebound();
    const mark = h.log.length;
    h.hosts.interruptImpl = async (sid) => {
      h.log.push(`hosts.interrupt:${sid}`);
    };
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("aborted");
    await untilStopWaits(h, "ses-c1", 0);
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
    expect(h.slots.released).toEqual([]);
    h.hosts.emit({ type: "execution.interrupted", sessionID: "ses-c1", at: h.clock.iso() });
    await until(() => h.slots.released.length > 0, "the slot released after the child's end");
    await h.runtime.settled();
    expect(trace(h, mark)).toEqual(["hosts.interrupt:ses-c1", `slots.release:${slot}`]);
    expect(h.slots.released).toEqual([slot]);
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
  });

  it("pdf2-1 minor-5: adopting an aborted plan is refused before its attachment closes; the abort's cleanup still runs", async () => {
    const h = await adoptedAndRebound();
    h.hosts.interruptImpl = async (sid) => {
      h.log.push(`hosts.interrupt:${sid}`);
    };
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.runtime.abort(PLAN_ID, ORCH);
    await until(() => h.hosts.interrupts.includes("ses-c1"), "the adopted child interrupted");
    const mark = h.log.length;
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toThrow(/is aborted/);
    expect(h.log.slice(mark)).not.toContain("queue.dispose");
    expect(h.ledger().orchestrator.sessionID).toBe(ORCH);
    h.hosts.emit({ type: "execution.interrupted", sessionID: "ses-c1", at: h.clock.iso() });
    await until(() => h.slots.released.length > 0, "the slot released after the child's end", () => ({ logs: h.logs }));
    await h.runtime.settled();
    expect(h.slots.released).toEqual([slot]);
  });

  it("pdf2-1 minor-5: adopting a completed plan is refused before its attachment closes or recovery runs", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const e = h.engine();
    const adopt = vi.spyOn(e, "adopt");
    await h.parts().writer.append([{ type: "status-changed", from: "running", to: "completed", reason: "plan-completed" }]);
    const mark = h.log.length;
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toThrow(/is completed/);
    expect(adopt).not.toHaveBeenCalled();
    expect(h.log.slice(mark)).not.toContain("queue.dispose");
    expect(h.ledger().orchestrator.sessionID).toBe(ORCH);
    expect(h.ledger().status).toBe("completed");
  });

  it("abort: an adopted child whose interrupt fails keeps its slot leased under the hold, with one blocking item", async () => {
    const h = await adoptedAndRebound();
    h.hosts.interruptImpl = async () => {
      throw new Error("the host refused the interrupt");
    };
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.runtime.abort(PLAN_ID, ORCH);
    await until(() => holds(h, slot).length > 0, "the hold's item", () => ({ logs: h.logs }));
    await h.runtime.settled();
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    // The finished plan's collection retries the held save and keeps the slot (no gc while the child may still run).
    expect(h.slots.released).toEqual([]);
    expect(h.slots.records.get(slot)?.state).toBe("leased");
    expect(holds(h, slot)).toHaveLength(1);
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
  });

  it("N-B: an abort during a blocked task's adopted-child stop collects and releases nothing until the stop settles", async () => {
    const h = await adoptedAndRebound();
    const mark = h.log.length;
    h.hosts.interruptImpl = async (sid) => {
      h.log.push(`hosts.interrupt:${sid}`);
    };
    // The finished plan's collection (`collectFinished`) ends with the pool's gc of the plan's slots.
    vi.spyOn(h.slots, "gc").mockImplementation(async () => {
      h.log.push("slots.gc");
      return { removed: [], reported: [] };
    });
    const slot = await row34(h);
    h.parts().listener.onReverted("T1");
    await untilStopWaits(h, "ses-c1", 0);
    // T1 is blocked: the abort registers no release of its own while the sweep's stop of the adopted child still runs.
    const timers = h.clock.armed.length;
    await h.runtime.abort(PLAN_ID, ORCH);
    expect(h.ledger().status).toBe("aborted");
    // QA-4.2-41: abort awaits its own collection; that collection found the plan not idle and deferred (its retry timer).
    expect(h.clock.armed.slice(timers)).toContain(COLLECT_RETRY_BASE_MS);
    expect(h.slots.released).toEqual([]);
    expect(h.log.slice(mark)).not.toContain("slots.gc");
    expect(h.slots.records.get(slot)?.state).toBe("leased");
    // The child's end settles the stop: the slot is saved and released, and only then is the finished plan collected.
    h.hosts.emit({ type: "execution.interrupted", sessionID: "ses-c1", at: h.clock.iso() });
    await until(() => h.log.slice(mark).includes("slots.gc"), "the finished plan collected after the stop", () => ({ logs: h.logs }));
    await h.runtime.settled();
    expect(h.log.slice(mark).filter((l) => l.startsWith("hosts.interrupt:") || l.startsWith("slots.release:") || l === "slots.gc"))
      .toEqual(["hosts.interrupt:ses-c1", `slots.release:${slot}`, "slots.gc"]);
    expect(h.slots.released).toEqual([slot]);
  });

  it("launchStep: an attempt that row 34 closed while R4 awaited the launcher gets no child", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const first = await h.runOf("T1", 1);
    const cancelling = deferred<void>();
    const proceed = deferred<void>();
    const cancel = h.launcher.cancel.bind(h.launcher);
    h.launcher.cancel = async (taskId, attempt, reason) => {
      if (reason === "superseded") {
        cancelling.resolve();
        await proceed.promise;
      }
      await cancel(taskId, attempt, reason);
    };
    // Row 11: the first launch is not confirmed while its completion is pending, so the relaunch cancels it first (R4).
    first.confirmation.resolve({ kind: "unconfirmed", reason: "timeout", error: null });
    await cancelling.promise;
    expect(h.state("T1")).toBe("dispatched");
    expect(h.task("T1").attempts.map((a) => a.n)).toEqual([1, 2]);
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 2, outcome: "interrupted", endedAt: h.clock.iso(), detail: "dep-reverted" },
      tr("T1", "dispatched", "blocked", "dep-reverted"),
      { type: "task-slot", taskId: "T1", slot: null, branch: null },
    ]);
    proceed.resolve();
    await h.runtime.settled();
    expect(h.launcher.runOf("T1", 2)).toBeUndefined();
    expect(h.log.filter((l) => l.startsWith("launcher.launch:"))).toEqual(["launcher.launch:T1#1"]);
    expect(h.state("T1")).toBe("blocked");
  });

  it("m-A: a finished end received while refuseHeldChild interrupts a lease-held child is processed, never requeued as lost", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    const reg = foreignLease(h);
    h.hosts.activityValue = "active";
    h.hosts.interruptImpl = async () => {
      // The child finished as the interrupt went out: its end arrives while the interrupt runs.
      await Promise.race([
        h.runtime.onChildEnd("T1", 1, { kind: "completed", childSessionID: "ses-c1", text: "DONE: implemented", endedAt: h.clock.iso() }),
        pause(1000),
      ]);
    };
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    expect(h.state("T1")).toBe("running");
    expect(h.task("T1").attempts).toHaveLength(1);
    expect(h.task("T1").attempts[0]?.outcome).toBeNull();
    expect(h.launcher.runs).toEqual([]);
    // The leases come back: the registered completion is committed and verified; the attempt is never lost.
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.task("T1").attempts).toHaveLength(1);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "pass" });
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.launcher.runs).toEqual([]);
  });
});

describe("start and locks (L2)", () => {
  it("a stale holder (dead pid, same host) is taken over with reason 'recover' and the plan is reconciled", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    await h.otherHolder(200); // another process took the lock and died (pid 200 is not alive)
    h.hosts.activityValue = "active";
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();

    const takeovers = (await h.events()).filter((e) => JSON.stringify(e).includes("lock-takeover"));
    expect(takeovers.length).toBe(1);
    expect(JSON.stringify(takeovers[0])).toContain('"recover"');
    // Reconciled: the alive child is adopted without a batch and registered, so its host end finishes the task.
    expect(h.state("T1")).toBe("running");
    expect(h.hosts.interrupts).toEqual([]);
    h.hosts.say("ses-c1", { role: "assistant", text: "Done. Implemented it.", outcome: null });
    h.hosts.emit({ type: "execution.completed", sessionID: "ses-c1", at: h.clock.iso() });
    await untilEnqueued(h, "T1");
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
  });

  it("QA-4.2-33: a stale same-repo plan the recover() report missed is taken over by start and reconciled", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    await h.otherHolder(200); // another process took the lock and died (pid 200 is not alive)
    h.hosts.activityValue = "inactive"; // reconciled: lost -> requeued -> relaunched
    const e = h.engine();
    e.recover = async () => []; // a transient error kept the plan out of the report
    await h.runtime.start();
    await h.runOf("T1", 2);

    const takeovers = (await h.events()).filter((ev) => JSON.stringify(ev).includes("lock-takeover"));
    expect(takeovers.length).toBe(1);
    expect(JSON.stringify(takeovers[0])).toContain('"recover"');
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(h.logs.some((l) => l.startsWith(`warn: plan ${PLAN_ID} not attached`))).toBe(false);
  });

  it("#189: a stale plan recovery cannot classify is taken over but paused with one blocking item; a resume recovers it", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    await h.otherHolder(200); // stale
    h.hosts.activityValue = "inactive"; // once classified: lost -> requeued -> relaunched
    const e = h.engine();
    const reconcile0 = e.reconcile;
    let broken = true;
    e.recover = async () => {
      throw new Error("the plan index is unreadable");
    };
    e.reconcile = async (l, tracked) => {
      if (broken) throw new Error("the slots folder cannot be listed");
      return reconcile0(l, tracked);
    };
    const logMark = h.log.length;
    await h.runtime.start();
    await h.runtime.settled();

    expect((await h.events()).filter((ev) => JSON.stringify(ev).includes("lock-takeover"))).toHaveLength(1);
    expect(h.ledger().status).toBe("paused");
    const items = h.ledger().inbox.filter((i) => i.answer === null && i.text.includes("could not classify its tasks"));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ severity: "blocking", taskId: null });
    expect(items[0]?.text).toContain("the slots folder cannot be listed");
    // No recovery step ran: no interrupt, requeue, relaunch or integration resume.
    expect(h.state("T1")).toBe("running");
    expect(h.task("T1").attempts).toHaveLength(1);
    expect(h.hosts.interrupts).toEqual([]);
    expect(h.launcher.runs).toEqual([]);
    expect(h.log.slice(logMark).filter((l) => l.startsWith("queue.resume"))).toEqual([]);

    broken = false;
    await h.runtime.resume(PLAN_ID, ORCH);
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(h.ledger().status).toBe("running");
  });

  it("#189: a resume whose recovery still cannot classify the plan leaves it paused and launches nothing", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "inactive";
    const e = h.engine();
    e.reconcile = async () => {
      throw new Error("the slots folder cannot be listed");
    };
    e.recover = async () => [];
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.ledger().status).toBe("paused");
    await h.runtime.resume(PLAN_ID, ORCH);
    await h.runtime.settled();
    expect(h.ledger().status).toBe("paused");
    expect(h.launcher.runs).toEqual([]);
    expect(h.task("T1").attempts).toHaveLength(1);
  });

  it("#189: without a recovery service a stale lock is never taken over (E_LOCK_HELD, not attached)", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    await h.otherHolder(200); // stale, but nothing could reconcile the plan
    expect(h.deps.recovery).toBeNull();
    await h.runtime.start();
    await h.runtime.settled();

    expect(h.logs.some((l) => l.startsWith(`warn: plan ${PLAN_ID} not attached`) && l.includes("held"))).toBe(true);
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect((await h.events()).some((ev) => JSON.stringify(ev).includes("lock-takeover"))).toBe(false);
  });

  it("a live holder is skipped and logged: nothing is taken over, attached or interrupted", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    await h.otherHolder(200);
    h.proc.alive.add(200); // the holder is alive
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();

    expect(h.logs.some((l) => l.startsWith(`warn: plan ${PLAN_ID} not attached`))).toBe(true);
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(h.hosts.interrupts).toEqual([]);
    expect((await h.events()).some((e) => JSON.stringify(e).includes("lock-takeover"))).toBe(false);
  });

  it("a plan of another toplevel is never taken over: attached read-only, never opened, even with a stale lock", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    await h.otherHolder(200); // stale, but the plan is not this process's toplevel
    h.engine("C:/elsewhere");
    h.deps.toplevel = "C:/elsewhere";
    const before = await h.store.exportPlan(PLAN_ID), open = vi.spyOn(h.store, "open");
    await h.runtime.start();
    await h.runtime.settled();

    // Phase 5.1 (A2): a foreign plan is decided before any open, so the stale lock is neither contended nor taken.
    expect(open).not.toHaveBeenCalled();
    expect(await h.store.exportPlan(PLAN_ID)).toEqual(before);
    expect((await h.events()).some((e) => JSON.stringify(e).includes("lock-takeover"))).toBe(false);
    expect(h.hosts.interrupts).toEqual([]);
  });

  it("#190 QA-5.1-33: start() after dispose subscribes nothing, recovers nothing and attaches no plan", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "active";
    const recover = vi.spyOn(h.engine(), "recover");
    const open = vi.spyOn(h.store, "open");
    await h.runtime.dispose();
    await h.runtime.start();
    await h.runtime.settled();
    expect(recover).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(h.hosts.listeners.size).toBe(0);
    expect(h.runtime.planLine(ORCH)).toBeNull();
    // Control: a runtime that is not disposed attaches the same plan.
    await h.crash();
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.runtime.planLine(ORCH)).not.toBeNull();
  });

  it("#190 QA-5.1-33: a dispose that lands while start() lists the plans attaches none of them", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    // No recovery engine: the first `list` is start()'s own.
    const listed = deferred<void>();
    const list = h.store.list.bind(h.store);
    vi.spyOn(h.store, "list").mockImplementationOnce(async () => { await listed.promise; return list(); });
    const open = vi.spyOn(h.store, "open");
    const starting = h.runtime.start();
    // dispose() waits for the start in flight, so the list is released while it waits.
    const disposing = h.runtime.dispose();
    listed.resolve();
    await disposing;
    await starting;
    expect(open).not.toHaveBeenCalled();
    expect(h.runtime.planLine(ORCH)).toBeNull();
  });

  /** #190: a crashed plan whose next start() is held at the store's `method` until `release()`; opened writers spy `close`. */
  async function heldStart(method: "read" | "open" | "exportPlan") {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    const held = deferred<void>();
    const closes: Array<ReturnType<typeof vi.fn>> = [];
    const read = h.store.read.bind(h.store), open = h.store.open.bind(h.store), exportPlan = h.store.exportPlan.bind(h.store);
    const reads = vi.spyOn(h.store, "read").mockImplementation(async (...args) => {
      if (method === "read") await held.promise;
      return read(...args);
    });
    const opens = vi.spyOn(h.store, "open").mockImplementation(async (...args) => {
      if (method === "open") await held.promise;
      const w = await open(...args);
      const close = w.close.bind(w);
      const spy = vi.fn(close);
      w.close = spy;
      closes.push(spy);
      return w;
    });
    const exports = vi.spyOn(h.store, "exportPlan").mockImplementation(async (...args) => {
      if (method === "exportPlan") await held.promise;
      return exportPlan(...args);
    });
    const spy = { read: reads, open: opens, exportPlan: exports }[method];
    const starting = h.runtime.start();
    await until(() => spy.mock.calls.length > 0, `start() reached ${method}`);
    return { h, starting, closes, opens, exports, release: () => held.resolve() };
  }

  it("#190 M2: a dispose that lands inside build() (its history export) attaches nothing, closes the writer and resolves", async () => {
    const { h, starting, closes, release } = await heldStart("exportPlan");
    const disposing = h.runtime.dispose();
    release();
    await disposing;
    await starting;
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(closes).toHaveLength(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
    expect(h.logs.some((l) => l.startsWith(`warn: plan ${PLAN_ID} not attached`))).toBe(true);
  });

  it("#190: a dispose that lands between open and attach closes the opened writer and builds nothing", async () => {
    const { h, starting, closes, exports, release } = await heldStart("open");
    const disposing = h.runtime.dispose();
    release();
    await disposing;
    await starting;
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(closes).toHaveLength(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
    expect(exports).not.toHaveBeenCalled();
  });

  it("#190: a dispose that lands while start() reads a ledger opens nothing", async () => {
    const { h, starting, opens, release } = await heldStart("read");
    const disposing = h.runtime.dispose();
    release();
    await disposing;
    await starting;
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(opens).not.toHaveBeenCalled();
  });

  it("#190 Low 1: dispose waits for a start in flight at most QUEUE_DISPOSE_MS, warns once; the late start attaches nothing", async () => {
    const { h, starting, closes, release } = await heldStart("exportPlan");
    let resolved = false;
    const disposing = h.runtime.dispose().then(() => { resolved = true; });
    const flush = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await new Promise<void>((r) => setImmediate(r)); };
    await flush();
    h.clock.advance(9_999); // QUEUE_DISPOSE_MS (10 s) minus 1 ms: the start is still waited for
    await flush();
    expect(resolved).toBe(false);
    h.clock.advance(1);
    await disposing; // create.ts releases the claim once the runtime's dispose resolves
    expect(h.logs.filter((l) => l.startsWith("warn: start did not finish in 10000 ms"))).toHaveLength(1);
    expect(h.runtime.planLine(ORCH)).toBeNull();
    // The held call answers after dispose: the start registers nothing and closes the writer it opened.
    release();
    await starting;
    expect(h.runtime.planLine(ORCH)).toBeNull();
    expect(closes).toHaveLength(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
  });

  it("#190 Low 2: adopt on a disposed runtime is refused before recovery: no takeover, no writer opened", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    const recoveryAdopt = vi.spyOn(h.engine(), "adopt");
    const open = vi.spyOn(h.store, "open");
    const takeover = vi.spyOn(h.store, "takeover");
    await h.runtime.dispose();
    await expect(h.runtime.adopt(PLAN_ID, ORCH)).rejects.toThrow("the runtime is disposing");
    expect(recoveryAdopt).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(takeover).not.toHaveBeenCalled();
    expect(h.runtime.planLine(ORCH)).toBeNull();
  });

  it("#190 Low 2: compile on a disposed runtime creates no ledger", async () => {
    const h = await mk(planOf([task("T1")]));
    const create = vi.spyOn(h.store, "create");
    await h.runtime.dispose();
    await expect(h.runtime.compile({ path: `${REPO}/PLAN.md`, sessionID: ORCH })).rejects.toThrow("the runtime is disposing");
    expect(create).not.toHaveBeenCalled();
    expect(await h.store.list()).toEqual([]);
  });
});

describe("launcher identity and immediate restart recovery (v2)", () => {
  const oldSelf = { pid: 100, hostname: "host-a", token: "old-process" };
  const newSelf = { pid: 200, hostname: "host-a", token: "new-process" };
  async function records(h: Harness): Promise<ExecutorEvent[]> {
    return (await h.events()).filter((e) => e.type === "metric" && e.metric.name === "counter" && e.metric.key === "child-process");
  }

  it.each([false, true])("attempt-child records its launcher only with self present (self=%s)", async (withSelf) => {
    const h = await mk(planOf([task("T1")]));
    if (withSelf) h.deps.self = oldSelf;
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    const rows = await records(h);
    expect(rows).toHaveLength(withSelf ? 1 : 0);
    if (withSelf) expect(rows[0]).toMatchObject({ metric: { name: "counter", key: "child-process", value: 1,
      labels: { taskId: "T1", n: "1", nonce: run.req.nonce, child: "ses-c1", pid: "100", hostname: "host-a", token: "old-process" } } });
    await expect(run.hooks.onChildCreated("ses-refused")).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    expect(await records(h)).toEqual(rows); // refused batches must not acquire a launcher record
  });

  it.each([false, true])("late-child attempt-adopted records its launcher only with self present (self=%s)", async (withSelf) => {
    const h = await mk(planOf([task("T1")]));
    if (withSelf) h.deps.self = oldSelf;
    await h.begin();
    const run = await h.runOf("T1", 1);
    h.launcher.gateValue = DISPOSED_GATE;
    run.confirmation.resolve({ kind: "unconfirmed", reason: "timeout", error: null });
    await until(() => h.state("T1") === "ready", "the timed-out launch requeued");
    expect(await run.hooks.onLateChild("ses-late")).toBe("adopt");
    await run.child("ses-late");
    run.complete("Done late.");
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect((await h.events()).filter((e) => e.type === "attempt-adopted")).toHaveLength(1);
    const rows = await records(h);
    expect(rows).toHaveLength(withSelf ? 1 : 0);
    if (withSelf) expect(rows[0]).toMatchObject({ metric: { key: "child-process", value: 1,
      labels: { taskId: "T1", n: "1", nonce: run.req.nonce, child: "ses-late", pid: "100", hostname: "host-a", token: "old-process" } } });
  });

  it.each([false, true])("recovery adopt never records the recovering process as launcher (ready=%s)", async (ready) => {
    const h = await mk(planOf([task("T1")]));
    h.deps.self = oldSelf;
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.launcher.gateValue = DISPOSED_GATE;
    if (ready) await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "lost", endedAt: h.clock.iso(), detail: "runner-error" },
      tr("T1", "running", "ready", "child-lost", "runner-error"),
    ]);
    await h.crash(); // drains the original launcher's metric chain
    const before = await records(h);
    expect(before).toHaveLength(1);
    h.deps.self = newSelf;
    h.hosts.activityValue = "active";
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    expect((await h.events()).filter((e) => e.type === "attempt-adopted")).toHaveLength(ready ? 1 : 0);
    expect(await records(h)).toEqual(before);
  });

  it.each(["dead foreign pid", "own pid reused"])("%s => inactive: reset, lost/restart uncounted, attempt 2 without advancing the clock or arming probation", async (kind) => {
    const h = await mk(planOf([task("T1")]));
    h.deps.self = oldSelf;
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    // A snapshot rotates the journal; the history-class launcher record must still be available.
    const w = await h.store.open(PLAN_ID, h.deps.holder(ORCH));
    await w.snapshot();
    await w.close();
    const self = kind === "own pid reused" ? { ...newSelf, pid: oldSelf.pid } : newSelf;
    h.deps.self = self;
    const isAlive = vi.fn((_pid: number) => false);
    h.engine(REPO, { self, isAlive });
    const timers = vi.spyOn(h.clock, "setTimer");
    const now = h.clock.now(), mark = h.git.calls.length;
    await h.runtime.start();
    await h.runOf("T1", 2); // deliberately no clock advance, and no settled() while the new launch is live
    expect(h.clock.now()).toBe(now);
    expect(h.task("T1").attempts[0]?.outcome).toBe("lost");
    const ends = endsOf(await h.events(), "T1");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ outcome: "lost", detail: "restart" });
    expect(h.parts().policy.counted).toEqual([]);
    expect(h.git.verbsSince(mark)).toContain("reset --hard HEAD");
    expect(h.git.verbsSince(mark)).toContain("clean -fd");
    expect(h.hosts.interrupts).toEqual([]);
    expect(timers.mock.calls.filter(([ms]) => ms === POLL_MS)).toEqual([]);
    if (kind === "own pid reused") expect(isAlive).not.toHaveBeenCalled();
    else expect(isAlive).toHaveBeenCalledWith(oldSelf.pid);
  });

  /** R2-pre-3 (#187): T1 runs in a slot, the process dies, and a new one recovers it with its restart reset failing. */
  async function failedRestartReset(): Promise<{ h: Harness; slot: string; mark: number }> {
    const h = await mk(planOf([task("T1")]));
    h.deps.self = oldSelf;
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    const slot = need(h.task("T1").slot, "T1 slot");
    await h.crash();
    h.deps.self = newSelf;
    h.engine(REPO, { self: newSelf, isAlive: () => false });
    h.git.failOn = { verb: "reset", stderr: "fatal: Unable to create index.lock: File exists." };
    return { h, slot, mark: h.log.length };
  }

  it("R2-pre-3 (#187): a failed restart reset is logged with its slot; the relaunch resets the slot through the pool first", async () => {
    const { h, slot, mark } = await failedRestartReset();
    await h.runtime.start();
    await h.runOf("T1", 2);
    expect(h.logs.some((l) => l.includes(`slot reset of T1 (${slot}) failed`) && l.includes("git reset --hard HEAD exited 128"))).toBe(true);
    expect(h.git.verbsSince(0)).toContain("clean -fd"); // the clean still ran after the failed reset
    const calls = h.log.slice(mark);
    const reset = calls.indexOf(`slots.reset:${slot}`);
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(reset).toBeLessThan(calls.indexOf("launcher.launch:T1#2"));
  });

  it("R2-pre-3 (#187): after a failed restart reset, a failed pool reset skips the relaunch (no attempt starts in that slot)", async () => {
    const { h, slot } = await failedRestartReset();
    const reset = vi.spyOn(h.slots, "reset").mockRejectedValue(new Error(`files in ${slot} are held by a running process`));
    await h.runtime.start();
    await until(() => h.logs.some((l) => l.includes(`slot reset of T1 (${slot}) failed`)), "the failed restart reset");
    await until(() => reset.mock.calls.length > 0, "the launch's pool reset");
    await h.runtime.settled();
    expect(reset).toHaveBeenCalledWith(slot, expect.any(String));
    expect(h.launcher.runs.filter((r) => r.req.taskId === "T1" && r.req.attempt === 2)).toEqual([]);
    expect(h.task("T1").attempts).toHaveLength(1);
    expect(h.state("T1")).toBe("ready");
    expect(h.task("T1").slot).toBe(slot);
  });

  it("a dead launcher with a tool in flight keeps probation: no reset or relaunch before the deadline and interrupt", async () => {
    const h = await mk(planOf([task("T1")]));
    h.deps.self = oldSelf;
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.hosts.contexts.get("ses-c1")!.toolInFlight = true;
    await h.crash();
    h.deps.self = newSelf;
    const isAlive = vi.fn((_pid: number) => false);
    h.engine(REPO, { self: newSelf, isAlive });
    const timers = vi.spyOn(h.clock, "setTimer");
    const now = h.clock.now(), mark = h.git.calls.length;
    const gate = deferred<void>();
    h.hosts.interruptImpl = () => gate.promise;
    await h.runtime.start();
    await h.runtime.settled();
    expect(timers.mock.calls.some(([ms]) => ms === POLL_MS)).toBe(true);
    expect(isAlive).not.toHaveBeenCalled();
    expect(h.task("T1").attempts[0]?.outcome).toBeNull();
    expect(h.launcher.runs).toEqual([]);
    expect(h.git.verbsSince(mark)).not.toContain("reset --hard HEAD");
    await advance(h, LIVENESS_MS - POLL_MS);
    h.clock.advance(POLL_MS - 1);
    await h.runtime.settled();
    expect(h.clock.now()).toBe(now + LIVENESS_MS - 1);
    expect(h.hosts.interrupts).toEqual([]);
    expect(h.launcher.runs).toEqual([]);
    expect(h.git.verbsSince(mark)).not.toContain("reset --hard HEAD");
    h.clock.advance(1);
    await until(() => h.hosts.interrupts.length === 1, "the mid-tool child's deadline interrupt");
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    expect(h.task("T1").attempts[0]?.outcome).toBeNull();
    expect(h.launcher.runs).toEqual([]);
    expect(h.git.verbsSince(mark)).not.toContain("reset --hard HEAD");
    gate.resolve();
    await h.runOf("T1", 2);
    expect(h.clock.now()).toBe(now + LIVENESS_MS);
    expect(h.git.verbsSince(mark)).toContain("reset --hard HEAD");
    expect(h.git.verbsSince(mark)).toContain("clean -fd");
    expect(h.task("T1").attempts[0]?.outcome).toBe("lost");
    const ends = endsOf(await h.events(), "T1");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ outcome: "lost", detail: "restart" });
    expect(h.parts().policy.counted).toEqual([]);
  });

  it("a live launcher stays unknown: the same probation timer, deadline and uncounted restart end", async () => {
    const h = await mk(planOf([task("T1")]));
    h.deps.self = oldSelf;
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.deps.self = newSelf;
    h.engine(REPO, { self: newSelf, isAlive: () => true });
    const timers = vi.spyOn(h.clock, "setTimer");
    await h.runtime.start();
    await h.runtime.settled();
    expect(timers.mock.calls.some(([ms]) => ms === POLL_MS)).toBe(true);
    expect(h.task("T1").attempts[0]?.outcome).toBeNull();
    expect(h.launcher.runs).toEqual([]);
    await advance(h, LIVENESS_MS - POLL_MS);
    expect(h.hosts.interrupts).toEqual([]);
    h.clock.advance(POLL_MS);
    await h.runOf("T1", 2);
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    expect(h.task("T1").attempts[0]?.outcome).toBe("lost");
    expect(endsOf(await h.events(), "T1")[0]).toMatchObject({ outcome: "lost", detail: "restart" });
    expect(h.parts().policy.counted).toEqual([]);
  });
});

describe("R1a probation", () => {
  it("a host event of the child proves it alive: no interrupt after the deadline", async () => {
    const h = await onProbation();
    h.hosts.emit({ type: "step.started", sessionID: "ses-c1", providerID: PROVIDER, modelID: "model-1", at: h.clock.iso() });
    await advance(h, LIVENESS_MS + 3 * POLL_MS);
    expect(h.hosts.interrupts).toEqual([]);
    expect(h.state("T1")).toBe("running");
    expect(endsOf(await h.events(), "T1")).toHaveLength(0);
  });

  it("a context change seen by a poll proves it alive", async () => {
    const h = await onProbation();
    h.hosts.say("ses-c1", { role: "assistant", text: "still working", outcome: null });
    await advance(h, POLL_MS);
    await advance(h, LIVENESS_MS + 3 * POLL_MS);
    expect(h.hosts.interrupts).toEqual([]);
    expect(h.state("T1")).toBe("running");
  });

  it("a child that goes idle during probation is processed once (poll and host event)", async () => {
    const h = await onProbation();
    h.hosts.say("ses-c1", { role: "assistant", text: "Done. Implemented it.", outcome: null }, { role: "idle", text: null, outcome: "completed" });
    await advance(h, POLL_MS);
    await untilEnqueued(h, "T1");
    h.hosts.emit({ type: "execution.completed", sessionID: "ses-c1", at: h.clock.iso() });
    await h.runtime.settled();

    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "pass" });
    expect(h.hosts.interrupts).toEqual([]);
  });

  it("no sign of life by the deadline: interrupt, slot reset, row 18 uncounted, relaunch only once the interrupt resolved", async () => {
    const h = await onProbation();
    const gate = deferred<void>();
    h.hosts.interruptImpl = () => gate.promise;
    await advance(h, LIVENESS_MS - POLL_MS); // five polls before the deadline
    expect(h.hosts.interrupts).toEqual([]);
    const mark = h.git.calls.length;
    h.clock.advance(POLL_MS); // the poll at the deadline interrupts
    await until(() => h.hosts.interrupts.length === 1, "the interrupt");
    // QA-4.2-41: the poll waits on the held interrupt. That nothing of row 18 runs before it resolves is proven by the
    // journal order and the git log below (both read at the resolution), not by a pause.
    expect(h.state("T1")).toBe("running");
    expect(h.launcher.runOf("T1", 2)).toBeUndefined();
    const seqAtResolve = h.ledger().seq;
    const gitAtResolve = h.git.calls.length;

    gate.resolve();
    await h.runOf("T1", 2);
    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(a1).toMatchObject({ outcome: "lost" });
    const end1 = need(endsOf(await h.events(), "T1")[0], "the end of attempt 1");
    expect(JSON.stringify(end1)).toContain('"restart"');
    expect(end1.seq).toBeGreaterThan(seqAtResolve);
    expect(h.git.calls.slice(mark, gitAtResolve).filter((c) => c.args[0] === "reset" || c.args[0] === "clean")).toEqual([]);
    expect(h.parts().policy.counted).toEqual([]);
    const verbs = h.git.verbsSince(mark);
    expect(verbs).toContain("reset --hard HEAD");
    expect(verbs).toContain("clean -fd");
    expect(h.git.calls.slice(mark).find((c) => c.args[0] === "reset")?.cwd).toBe(slotPathOf("slot-1"));
  });

  it("an interrupt that keeps failing never relaunches and raises one blocking item after five failures", async () => {
    const h = await onProbation();
    h.hosts.interruptImpl = async () => {
      throw new Error("server unreachable");
    };
    const stuck = (): number => h.parts().policy.raised.filter((i) => i.text.includes("could not be interrupted")).length;
    await advance(h, LIVENESS_MS + 3 * POLL_MS); // failures 1..4
    expect(h.hosts.interrupts.length).toBe(4);
    expect(stuck()).toBe(0);
    await advance(h, POLL_MS); // failure 5
    expect(stuck()).toBe(1);
    await advance(h, 3 * POLL_MS);
    expect(stuck()).toBe(1);
    expect(h.hosts.interrupts.length).toBe(8);
    expect(h.state("T1")).toBe("running");
    expect(h.launcher.runs).toEqual([]);
    expect(endsOf(await h.events(), "T1")).toHaveLength(0);
  });

  it("an interrupt answering 'not found' counts as done: the task is requeued and relaunched", async () => {
    const h = await onProbation();
    h.hosts.interruptImpl = async () => {
      throw Object.assign(new Error("session not found"), { code: "NOT_FOUND" });
    };
    await advance(h, LIVENESS_MS - POLL_MS);
    h.clock.advance(POLL_MS);
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
  });
});

describe("D11 commit trailer", () => {
  it("every task commit carries Omr-Attempt: <planId>/<taskId>/<n>/<nonce>", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await untilEnqueued(h, "T1");
    const commit = need(h.git.calls.find((c) => c.args[0] === "commit"), "commit call");
    expect(commit.args).toContain(attemptTrailer(PLAN_ID, "T1", 1, run.req.nonce));
    expect(commit.args.slice(0, 4)).toEqual(["commit", "--no-verify", "--no-gpg-sign", "-m"]);
  });

  it("a crash after the commit, before row 21: the clean slot's HEAD carries the trailer, so the task verifies with that commit", async () => {
    const h = await mk(planOf([task("T1")]));
    const a = await completedThenCrash(h);
    // The commit landed before the crash: clean tree, HEAD is this attempt's commit.
    h.git.dirty = () => false;
    h.git.headBody = `T1: task (attempt 1)\n\n${attemptTrailer(PLAN_ID, "T1", 1, a.nonce)}\n`;
    const mark = h.git.calls.length;
    await h.restart();
    await untilEnqueued(h, "T1");

    expect(h.git.calls.slice(mark).some((c) => c.args[0] === "commit")).toBe(false);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", verdict: "pass" });
    expect(h.verifier.calls).toEqual(["T1#1"]);
    const committed = (await h.events()).filter((e) => e.type === "task-transition" && e.taskId === "T1" && e.to === "verifying");
    expect(committed).toHaveLength(1);
  });

  it("a clean tree whose HEAD has no trailer keeps the old path ('no changes', counted, retried)", async () => {
    const h = await mk(planOf([task("T1", { verify: "required" })]));
    await completedThenCrash(h);
    h.git.dirty = () => false;
    h.git.headBody = "base commit\n";
    await h.restart();
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", context: "no changes" });
    expect(h.verifier.calls).toEqual([]);
    expect(h.parts().policy.counted.map((c) => c.n)).toContain(1);
  });

  it("a HEAD left by another attempt (a retry on the old branch) is not mistaken for this attempt's commit", async () => {
    const h = await mk(planOf([task("T1", { verify: "required" })]));
    await completedThenCrash(h);
    h.git.dirty = () => false;
    h.git.headBody = `T1: task (attempt 1)\n\n${attemptTrailer(PLAN_ID, "T1", 1, "f".repeat(32))}\n`;
    await h.restart();
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ context: "no changes" });
    expect(h.verifier.calls).toEqual([]);
  });

  it("commitTaskInSlot: a clean tree returns HEAD only for the exact trailer; attempt n+1 never matches attempt n", async () => {
    const git = new GitDouble();
    git.dirty = () => false;
    git.headBody = `T1: task (attempt 1)\n\n${attemptTrailer(PLAN_ID, "T1", 1, "aaaa")}\n`;
    const slot: SlotLease = { slot: "slot-1", path: slotPathOf("slot-1"), planId: PLAN_ID, owner: "o", commit: SHA };
    const base = { slot, branch: "omr/plan-one/T1", message: "m", timeoutMs: 1000 };
    await expect(commitTaskInSlot(git, { ...base, trailer: attemptTrailer(PLAN_ID, "T1", 1, "aaaa") })).resolves.toEqual({ changed: true, commit: HEAD_SHA });
    await expect(commitTaskInSlot(git, { ...base, trailer: attemptTrailer(PLAN_ID, "T1", 2, "bbbb") })).resolves.toEqual({ changed: false });
    await expect(commitTaskInSlot(git, base)).resolves.toEqual({ changed: false });
  });
});

describe("approve-path integration resume (§9)", () => {
  function awaitingApproval(): LedgerV1 {
    const d = planOf([task("T1")]);
    d.status = "awaiting-approval";
    return d;
  }

  it("approve calls queue.resume() once, before the first launch", async () => {
    const h = await mk(awaitingApproval());
    await h.begin();
    expect(h.parts().queue.resumes).toBe(0);
    await h.runtime.approve(PLAN_ID, ORCH);
    await h.runOf("T1", 1);
    expect(h.parts().queue.resumes).toBe(1);
    const at = (p: string): number => h.log.findIndex((l) => l.startsWith(p));
    expect(at("queue.resume:1")).toBeGreaterThanOrEqual(0);
    expect(at("queue.resume:1")).toBeLessThan(at("launcher.launch:T1#1"));
  });

  it("a halted resume leaves the plan paused with one item and launches nothing; the user's resume calls it again", async () => {
    const h = await mk(awaitingApproval());
    h.queueCfg.halt = true;
    await h.begin();
    await h.runtime.approve(PLAN_ID, ORCH);
    await h.runtime.settled();
    expect(h.ledger().status).toBe("paused");
    expect(h.ledger().inbox.filter((i) => i.answer === null && i.text === HALT_TEXT)).toHaveLength(1);
    expect(h.launcher.runs).toEqual([]);

    h.queueCfg.halt = false;
    await h.runtime.resume(PLAN_ID, ORCH);
    expect(h.parts().queue.resumes).toBe(2);
    await h.runOf("T1", 1);
    // Once it succeeded, a later resume does not call it again.
    await h.runtime.pause(PLAN_ID, ORCH);
    await h.runtime.resume(PLAN_ID, ORCH);
    expect(h.parts().queue.resumes).toBe(2);
  });
});

describe("same-process adopt (D12)", () => {
  it("launches this process tracks are untouched by the adopt and their end is processed once by the new attachment", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    h.hosts.activityValue = "inactive"; // would be "lost" if it were reconciled
    h.engine();
    await h.runtime.adopt(PLAN_ID, "ses-new");
    await until(() => h.ledger().orchestrator.sessionID === "ses-new", "the new orchestrator");
    // QA-4.2-41: no pause: `adopt` awaits the new attachment's recovery (attach -> activate -> recoverPlan), so a
    // reconcile that touched the tracked launch would already show here.
    expect(h.state("T1")).toBe("running");
    expect(h.hosts.interrupts).toEqual([]);
    expect(endsOf(await h.events(), "T1")).toHaveLength(0);

    run.complete("Done. Implemented it.");
    await untilEnqueued(h, "T1");
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect(h.verifier.calls).toEqual(["T1#1"]);
  });
});

describe("same-process adopt: launch hooks resolve the live attachment", () => {
  it("a child created after the adopt for an in-flight launch is bound and confirmed on the new attachment, processed once", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    await until(() => h.state("T1") === "dispatched", "T1 dispatched");
    const before = h.parts().writer;
    h.engine();
    await h.runtime.adopt(PLAN_ID, "ses-new");
    await until(() => h.ledger().orchestrator.sessionID === "ses-new", "the new orchestrator");
    // QA-4.2-41: no pause: `adopt` awaits the new attachment's recovery before it resolves.
    expect(h.parts().writer).not.toBe(before);
    expect(h.state("T1")).toBe("dispatched");
    expect(h.hosts.interrupts).toEqual([]);
    // the child comes only now: onChildCreated must bind it through the live writer, not refuse it on the closed one
    h.hosts.contexts.set("ses-c1", { messages: [{ role: "user", text: run.req.prompt, outcome: null }] });
    await run.child("ses-c1");
    await until(() => h.state("T1") === "running", "T1 running on the new attachment");
    expect(h.state("T1")).toBe("running");
    expect(h.task("T1").attempts[0]?.childSessionID).toBe("ses-c1");
    run.complete("done");
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    const ev = await h.events();
    expect(ev.filter((e) => e.type === "attempt-child" && e.taskId === "T1")).toHaveLength(1);
    expect(endsOf(ev, "T1")).toHaveLength(1);
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.launcher.runs).toHaveLength(1);
    expect(h.logs.filter((l) => /child refused|task vanished/.test(l))).toEqual([]);
  });

  it("a launch confirmation that fails after the adopt journals row 11 on the new attachment", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.runOf("T1", 1);
    await until(() => h.state("T1") === "dispatched", "T1 dispatched");
    h.engine();
    await h.runtime.adopt(PLAN_ID, "ses-new");
    await until(() => h.ledger().orchestrator.sessionID === "ses-new", "the new orchestrator");
    // QA-4.2-41: no pause: `adopt` awaits the new attachment's recovery before it resolves.
    expect(h.state("T1")).toBe("dispatched");
    h.launcher.gateValue = DISPOSED_GATE; // no relaunch: only the confirmation's row 11 is under test
    // onConfirmation (L7) runs against the live writer; on the closed one row 11 would fail and T1 stay dispatched
    run.confirmation.resolve({ kind: "unconfirmed", reason: "timeout", error: null });
    await until(() => h.state("T1") === "ready", "T1 requeued by row 11");
    // QA-4.2-41: no pause: `ready` is row 11's batch applied on the live writer; a refusal on the closed writer would
    // have logged "row 11 failed" before it and left T1 dispatched.
    const a = need(h.task("T1").attempts[0], "attempt 1");
    expect(a.outcome).toBe("lost");
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect(h.logs.filter((l) => /row 11 failed/.test(l))).toEqual([]);
  });
});

describe("R2: a completed/verifying/verified task whose slot lost its marker", () => {
  const BRANCH = taskBranchName(PLAN_ID, "T1");
  const verifyRef = `refs/heads/${BRANCH}^{commit}`;

  /** The slot `name` carries no marker any more (missing): the pool forgets its owner. */
  function dropMarker(h: Harness, name: string): void {
    for (const [owner, l] of [...h.slots.byOwner]) if (l.slot === name) h.slots.byOwner.delete(owner);
  }

  /** The slot `name` now belongs to another task (foreign marker and pool record). */
  function foreignMarker(h: Harness, name: string): void {
    const rec = need(h.slots.records.get(name), `record of ${name}`);
    const owner = `omr:${PLAN_ID}:T9`;
    dropMarker(h, name);
    h.slots.byOwner.set(owner, { slot: name, path: rec.path, planId: PLAN_ID, owner, commit: SHA });
    h.slots.records.set(name, { ...rec, owner });
  }

  /** The task branch does not exist: `rev-parse --verify` of it fails. */
  function noBranch(h: Harness): void {
    const run = h.git.run.bind(h.git);
    h.git.run = async (args, o) => {
      if (args[0] === "rev-parse" && args.includes(verifyRef)) {
        h.git.calls.push({ args: [...args], cwd: o.cwd });
        return { code: 1, signal: null, stdout: "", stderr: "", truncated: false, durationMs: 0 };
      }
      return run(args, o);
    };
  }

  const openFailures = (h: Harness): InboxItem[] => h.ledger().inbox.filter((i) => i.taskId === "T1" && i.kind === "failure" && i.answer === null);

  it("completed, marker missing: re-provisioned from omr/<planId>/t/<taskId> (slot, checkout, leases), then committed and verified", async () => {
    const h = await mk(planOf([task("T1")]));
    const a = await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    h.git.dirty = () => false;
    h.git.headBody = `T1: task (attempt 1)\n\n${attemptTrailer(PLAN_ID, "T1", 1, a.nonce)}\n`;
    // QA-4.2-20: the attempt's commit is found by its trailer before the slot is re-provisioned from the branch.
    h.git.trailerCommit = HEAD_SHA;
    dropMarker(h, old);
    const mark = h.git.calls.length;
    const logMark = h.log.length;
    await h.restart();
    await untilEnqueued(h, "T1");

    const t = h.task("T1");
    expect(t.slot).not.toBeNull();
    expect(t.slot).not.toBe(old);
    expect(t.branch).toBe(BRANCH);
    const fresh = need(t.slot, "new slot");
    const calls = h.git.calls.slice(mark);
    // QA-4.2-32 (#188): the tip is read once; the trailer is searched in its history and the slot re-provisioned from it.
    expect(calls.filter((c) => c.args[0] === "rev-parse" && c.args.includes(verifyRef) && c.cwd === REPO)).toHaveLength(1);
    expect(trailerSearches(calls)).toEqual([[HEAD_SHA, "--"]]);
    expect(calls.some((c) => c.args.join(" ") === `switch --detach ${HEAD_SHA}` && c.cwd === slotPathOf(fresh))).toBe(true);
    expect(h.log.slice(logMark)).toContain(`slots.reset:${fresh}`);
    expect(h.slots.released).toContain(old);
    // its leases are taken again on the new tree
    for (const w of t.footprint.writes) expect(h.parts().leases.holder(w)?.taskId).toBe("T1");
    expect(calls.some((c) => c.args[0] === "commit")).toBe(false);
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(openFailures(h)).toEqual([]);
    // the new slot is journaled before row 21 commits on it (which journals the slot again with the branch)
    const ev = await h.events();
    const slotAt = ev.findIndex((e) => e.type === "task-slot" && e.taskId === "T1" && e.slot === fresh);
    const committedAt = ev.findIndex((e) => e.type === "task-transition" && e.taskId === "T1" && e.to === "verifying");
    expect(slotAt).toBeGreaterThanOrEqual(0);
    expect(slotAt).toBeLessThan(committedAt);
  });

  it("verified, marker foreign: re-provisioned from the task branch (the foreign slot is not released) and re-enqueued", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await untilEnqueued(h, "T1");
    const old = need(h.task("T1").slot, "slot of T1");
    foreignMarker(h, old);
    const mark = h.git.calls.length;
    await h.restart();
    await untilEnqueued(h, "T1");

    const t = h.task("T1");
    expect(t.state).toBe("verified");
    const fresh = need(t.slot, "new slot");
    expect(fresh).not.toBe(old);
    expect(h.slots.released).not.toContain(old);
    expect(h.git.calls.slice(mark).some((c) => c.args.join(" ") === `switch --detach ${HEAD_SHA}` && c.cwd === slotPathOf(fresh))).toBe(true);
    expect(openFailures(h)).toEqual([]);
    expect(h.verifier.calls).toEqual(["T1#1"]);
  });

  it("#221 step 9: verified, marker foreign, re-provisioning failed: the real queue refuses T1 and never touches the other task's slot", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await untilEnqueued(h, "T1");
    const old = need(h.task("T1").slot, "slot of T1");
    foreignMarker(h, old);
    noBranch(h);
    const queues = ownerCheckQueues(h);
    const mark = h.log.length;
    await h.restart();
    const refused = (): InboxItem[] =>
      openFailures(h).filter((i) => i.severity === "blocking" && i.text.startsWith("Integration refused task T1:"));
    await until(() => refused().length === 1, "the queue's refusal of T1");
    expect(refused()[0]?.text).toContain(`its slot ${old} is leased to omr:${PLAN_ID}:T9, not leased to T1`);
    expect(h.task("T1")).toMatchObject({ state: "verified", slot: old });
    expect(h.slots.records.get(old)).toMatchObject({ state: "leased", owner: `omr:${PLAN_ID}:T9` });
    expect(h.slots.released).not.toContain(old);
    expect(h.log.slice(mark).filter((l) => /^slots\.(reset|cleanForChecks|release):/.test(l) && l.endsWith(`:${old}`))).toEqual([]);
    expect(queues.flatMap((q) => q.calls)).toEqual([]);
    expect(queues.at(-1)?.queue.queued()).toEqual([]);
  });

  it("QA-4.2-13: completed, marker missing, no task branch, no commit with the attempt's trailer: failed ('slot lost before commit'), counted, retried on a fresh slot", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    dropMarker(h, old);
    noBranch(h);
    h.git.trailerCommit = "";
    const mark = h.git.calls.length;
    await h.restart();
    // T1#2 is a live child of this process: `settled()` would wait for its end, so the test stops at its launch.
    await h.runOf("T1", 2);

    const a1 = need(h.task("T1").attempts[0], "attempt 1");
    expect(a1).toMatchObject({ outcome: "succeeded", context: "slot lost before commit" });
    const ev = await h.events();
    const moved = ev.filter((e) => e.type === "task-transition" && e.taskId === "T1" && e.from === "completed" && e.to === "failed");
    expect(moved).toHaveLength(1);
    expect(JSON.stringify(moved[0])).toContain("slot lost before commit");
    // the search for this attempt's trailer ran in the repository
    expect(h.git.calls.slice(mark).some((c) => c.args[0] === "log" && c.args.includes("--all") && c.cwd === REPO)).toBe(true);
    expect(h.parts().policy.counted.map((c) => c.n)).toContain(1);
    expect(openFailures(h)).toEqual([]);
    expect(h.slots.released).toContain(old);
    expect(h.git.calls.slice(mark).some((c) => c.args[0] === "commit")).toBe(false);
    expect(h.verifier.calls).toEqual([]);
  });

  it("completed, marker missing, no task branch, but a commit carries the attempt's trailer: nothing is re-provisioned and one blocking item is raised", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    dropMarker(h, old);
    noBranch(h);
    h.git.trailerCommit = "f".repeat(40);
    const mark = h.git.calls.length;
    const logMark = h.log.length;
    await h.restart();
    await until(() => openFailures(h).length > 0, "the blocking item");
    await h.runtime.settled();

    expect(h.state("T1")).toBe("completed");
    expect(h.task("T1").slot).toBe(old);
    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toEqual([]);
    expect(h.git.calls.slice(mark).some((c) => c.args[0] === "switch" || c.args[0] === "commit")).toBe(false);
    expect(h.verifier.calls).toEqual([]);
    const items = openFailures(h);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ severity: "blocking", options: [] });
    expect(items[0]?.text).toContain("marker");
    expect(items[0]?.text).toContain(BRANCH);
  });

  it("QA-4.2-32 (#188): completed, marker missing, the attempt's commit reachable from another ref only: not re-provisioned from the branch tip, one blocking item", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    dropMarker(h, old);
    h.git.trailerCommit = "f".repeat(40);
    h.git.trailerOffBranch = true; // the task branch exists (its tip is HEAD_SHA) but does not hold the attempt's commit
    const mark = h.git.calls.length;
    const logMark = h.log.length;
    await h.restart();
    await until(() => openFailures(h).length > 0, "the blocking item");
    await h.runtime.settled();

    expect(h.state("T1")).toBe("completed");
    expect(h.task("T1").slot).toBe(old);
    const calls = h.git.calls.slice(mark);
    // One pass over what the task branch does not reach.
    expect(trailerSearches(calls)).toEqual([[HEAD_SHA, "--"], ["--all", "--not", HEAD_SHA, "--"]]);
    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toEqual([]);
    expect(calls.some((c) => c.args[0] === "switch" || c.args[0] === "commit")).toBe(false);
    expect(h.verifier.calls).toEqual([]);
    const items = openFailures(h);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ severity: "blocking", options: [] });
    expect(items[0]?.text).toContain(BRANCH);
    expect(items[0]?.text).toContain(`this attempt's commit ${"f".repeat(40)} is reachable only from another ref`);
  });

  /** Git answers `code` (and `stderr`) to the calls `match` selects; the rest go to the double. */
  function gitFails(h: Harness, match: (args: readonly string[]) => boolean, code: number, stderr: string): void {
    const run = h.git.run.bind(h.git);
    h.git.run = async (args, o) => {
      if (!match(args)) return run(args, o);
      h.git.calls.push({ args: [...args], cwd: o.cwd });
      return { code, signal: null, stdout: "", stderr, truncated: false, durationMs: 0 };
    };
  }

  it("QA-4.2-32 (#188): completed, marker missing, the task branch cannot be read (rev-parse exits 128): no search, nothing re-provisioned, one blocking item", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    dropMarker(h, old);
    h.git.trailerCommit = HEAD_SHA; // a search would find it
    gitFails(h, (args) => args[0] === "rev-parse" && args.includes(verifyRef), 128, "fatal: not a git repository");
    const mark = h.git.calls.length;
    const logMark = h.log.length;
    await h.restart();
    await until(() => openFailures(h).length > 0, "the blocking item");
    await h.runtime.settled();

    expect(h.state("T1")).toBe("completed");
    expect(h.task("T1").slot).toBe(old);
    const calls = h.git.calls.slice(mark);
    expect(trailerSearches(calls)).toEqual([]);
    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toEqual([]);
    expect(calls.some((c) => c.args[0] === "switch" || c.args[0] === "commit")).toBe(false);
    expect(h.task("T1").attempts[0]?.context).not.toBe("slot lost before commit");
    expect(openFailures(h)).toHaveLength(1);
    // #189: git could not tell; nothing asks to restore a branch that may be fine.
    expect(openFailures(h)[0]?.text).toContain(`from ${BRANCH}: git could not tell whether this attempt's commit exists; fix the cause and restart`);
    expect(openFailures(h)[0]?.text).not.toContain("restore the task branch");
  });

  it("QA-4.2-32 (#188): completed, marker missing, not on the task branch and the search beyond it fails: nothing re-provisioned, one blocking item", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    dropMarker(h, old);
    h.git.trailerCommit = ""; // the task-branch search finds nothing
    gitFails(h, (args) => args[0] === "log" && args.includes("--all"), 128, "fatal: bad object");
    const mark = h.git.calls.length;
    const logMark = h.log.length;
    await h.restart();
    await until(() => openFailures(h).length > 0, "the blocking item");
    await h.runtime.settled();

    expect(h.state("T1")).toBe("completed");
    expect(h.task("T1").slot).toBe(old);
    expect(trailerSearches(h.git.calls.slice(mark))).toEqual([[HEAD_SHA, "--"], ["--all", "--not", HEAD_SHA, "--"]]);
    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toEqual([]);
    expect(h.task("T1").attempts[0]?.context).not.toBe("slot lost before commit");
    const items = openFailures(h);
    expect(items).toHaveLength(1);
    expect(items[0]?.text).not.toContain("reachable only from another ref");
    expect(items[0]?.text).toContain("git could not tell whether this attempt's commit exists");
    expect(items[0]?.text).not.toContain("restore the task branch");
  });

  /** T1 committed (row 21 landed) and verifying when the process dies, its slot's marker gone. */
  async function verifyingMarkerMissing(h: Harness): Promise<string> {
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([{ type: "task-slot", taskId: "T1", slot: old, branch: BRANCH }, tr("T1", "completed", "verifying", "committed")]);
    dropMarker(h, old);
    return old;
  }

  it("#189: verifying, marker missing, no task branch: nothing is re-provisioned and the item asks to restore the task branch", async () => {
    const h = await mk(planOf([task("T1")]));
    const old = await verifyingMarkerMissing(h);
    noBranch(h);
    const logMark = h.log.length;
    await h.restart();
    await until(() => openFailures(h).length > 0, "the blocking item");
    await h.runtime.settled();
    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toEqual([]);
    expect(h.task("T1").slot).toBe(old);
    expect(openFailures(h).map((i) => i.text)).toEqual([
      `the slot of T1 (${old}) no longer carries its marker after a restart and it could not be re-provisioned from ${BRANCH}: ` +
        "the task branch does not exist; restore the task branch or abort the task",
    ]);
  });

  it("#189: verifying, marker missing, the task branch unreadable (exit 128): the item and the log name the exit and stderr", async () => {
    const h = await mk(planOf([task("T1")]));
    const old = await verifyingMarkerMissing(h);
    gitFails(h, (args) => args[0] === "rev-parse" && args.includes(verifyRef), 128, "fatal: not a git repository\n");
    const logMark = h.log.length;
    await h.restart();
    await until(() => openFailures(h).length > 0, "the blocking item");
    await h.runtime.settled();
    expect(h.log.slice(logMark).filter((l) => l.startsWith("slots.acquire:"))).toEqual([]);
    expect(h.task("T1").slot).toBe(old);
    expect(openFailures(h).map((i) => i.text)).toEqual([
      `the slot of T1 (${old}) no longer carries its marker after a restart and it could not be re-provisioned from ${BRANCH}: ` +
        "the task branch could not be read (exit 128: fatal: not a git repository); fix the cause and restart to re-provision it, or abort the task",
    ]);
    expect(h.logs).toContain(`warn: task branch of T1 unreadable ${JSON.stringify("exit 128: fatal: not a git repository")}`);
  });

  it.each([
    {
      step: "reset failed",
      said: "resetting the new slot to the branch tip failed (reset boom)",
      arm: (h: Harness): void => {
        h.slots.reset = async () => {
          throw new Error("reset boom");
        };
      },
    },
    {
      step: "checkout failed",
      said: "checking out the branch tip in the new slot failed (spawn EPERM)",
      arm: (h: Harness): void => {
        const run = h.git.run.bind(h.git);
        h.git.run = async (args, o) => {
          if (args[0] === "switch") throw new Error("spawn EPERM");
          return run(args, o);
        };
      },
    },
  ])("#189: verifying, marker missing, a step of the re-provisioning throws ($step): undone, the item names that step", async ({ step, said, arm }) => {
    const h = await mk(planOf([task("T1")]));
    const old = await verifyingMarkerMissing(h);
    arm(h);
    await h.restart();
    await until(() => openFailures(h).length > 0, "the blocking item");
    await h.runtime.settled();
    // The new slot (slot-2) was acquired, then given back by the undo.
    expect(h.slots.released).toEqual([old, "slot-2"]);
    expect(h.task("T1").slot).toBe(old);
    expect(h.logs.some((l) => l.startsWith(`warn: re-provisioning T1 from ${BRANCH}: ${step}`))).toBe(true);
    expect(openFailures(h).map((i) => i.text)).toEqual([
      `the slot of T1 (${old}) no longer carries its marker after a restart and it could not be re-provisioned from ${BRANCH}: ` +
        `${said}; fix the cause and restart to re-provision it, or abort the task`,
    ]);
    expect(h.verifier.calls).toEqual([]);
  });
});

/** The revisions of every trailer search (`git log --grep=<trailer> … -n 1 <revs…>`) in `calls`, in order. */
function trailerSearches(calls: ReadonlyArray<{ args: readonly string[] }>): string[][] {
  return calls.filter((c) => c.args[0] === "log" && c.args.some((a) => a.startsWith("--grep=")))
    .map((c) => c.args.slice(c.args.indexOf("-n") + 2));
}

describe("Recovery-R1-m1 (#190): an adopt never waits on what its cut pipelines no longer need", () => {
  /** The slot `name` carries no marker any more (missing): the pool forgets its owner. */
  function dropOwner(h: Harness, name: string): void {
    for (const [owner, l] of [...h.slots.byOwner]) if (l.slot === name) h.slots.byOwner.delete(owner);
  }

  const openItems = (h: Harness): string[] => h.ledger().inbox.filter((i) => i.taskId === "T1" && i.answer === null).map((i) => i.text);
  const slowCloses = (h: Harness): string[] => h.logs.filter((l) => l.startsWith("warn: closing plan"));
  const BRANCH = taskBranchName(PLAN_ID, "T1");

  /** A completed T1 whose slot lost its marker before a restart; its attempt's commit is on the task branch when `found`. */
  async function completedWithoutMarker(h: Harness, found = true): Promise<string> {
    const a = await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    h.git.dirty = () => false;
    h.git.headBody = `T1: task (attempt 1)\n\n${attemptTrailer(PLAN_ID, "T1", 1, a.nonce)}\n`;
    h.git.trailerCommit = found ? HEAD_SHA : "";
    dropOwner(h, old);
    return old;
  }

  /** The next `acquire` is a claim still queued: it ends only when its signal aborts (or at teardown, `end`). */
  function queuedClaim(h: Harness): { claims: AbortSignal[]; end(): void } {
    const acquire = h.slots.acquire.bind(h.slots);
    const claims: AbortSignal[] = [];
    const teardown: Array<() => void> = [];
    h.slots.acquire = async (planId: string, owner: string, base: string, opts?: { signal?: AbortSignal }): Promise<SlotLease> => {
      if (claims.length > 0) return acquire(planId, owner, base);
      const signal = opts?.signal ?? new AbortController().signal;
      claims.push(signal);
      return new Promise<SlotLease>((_resolve, reject) => {
        const cancelled = (): void => reject(new ExecutorError("E_PLAN_STATE", "the slot claim was cancelled before it started"));
        teardown.push(cancelled);
        signal.addEventListener("abort", cancelled, { once: true });
      });
    };
    return { claims, end: () => { for (const end of teardown) end(); } };
  }

  it("a user abort during a re-provisioning claim still queued: the claim is aborted, no item; the attempt is forgotten before the slot release ends", async () => {
    const h = await mk(planOf([task("T1")]));
    const old = await completedWithoutMarker(h);
    const claim = queuedClaim(h);
    const forgot: string[] = [];
    h.deps.verifier = { verify: (t, s, a) => h.verifier.verify(t, s, a), forget: async (_planId, taskId, n) => { forgot.push(`${taskId}#${n}`); } };
    const release = h.slots.release.bind(h.slots);
    const releaseGate = deferred<void>();
    let releasing = false;
    let aborting: Promise<unknown> | null = null;
    try {
      await h.restart();
      await until(() => claim.claims.length === 1, "the re-provisioning claim is queued");
      // The abort's own release of the old slot waits (a slow save) ...
      h.slots.release = async (slot: string): Promise<void> => {
        if (slot === old) {
          releasing = true;
          await releaseGate.promise;
        }
        return release(slot);
      };
      aborting = h.runtime.abort(PLAN_ID, ORCH);
      await until(() => releasing, "the abort releases the old slot", () => ({ logs: h.logs }));
      // ... yet the closed attempt is already forgotten: no plan-task record outlives the abort's ledger write.
      expect(forgot).toContain("T1#1");
      releaseGate.resolve();
      await aborting;
    } finally {
      releaseGate.resolve();
      claim.end();
      await aborting?.catch(() => undefined);
    }
    await h.runtime.settled();
    expect(claim.claims[0]?.aborted).toBe(true);
    expect(h.ledger().status).toBe("aborted");
    // The abort aborts the attachment without disposing the plan: the cut pipeline still raises nothing.
    expect(openItems(h)).toEqual([]);
    expect(h.logs.filter((l) => l.startsWith("warn: re-provisioning"))).toEqual([]);
  });

  it("a claim that already started ignores the cut: its slot goes back to ready, no item, the ledger keeps the old slot; the next attachment re-provisions once", async () => {
    const h = await mk(planOf([task("T1")]));
    const old = await completedWithoutMarker(h);
    const acquire = h.slots.acquire.bind(h.slots);
    const provisioning = deferred<void>();
    const got: { first: SlotLease | null; calls: number } = { first: null, calls: 0 };
    h.slots.acquire = async (planId: string, owner: string, base: string): Promise<SlotLease> => {
      got.calls += 1;
      if (got.calls > 1) return acquire(planId, owner, base);
      await provisioning.promise; // a provisioning in progress: the claim's signal no longer stops it
      got.first = await acquire(planId, owner, base);
      return got.first;
    };
    let adopting: Promise<void> | null = null;
    try {
      await h.restart();
      await until(() => got.calls === 1, "the re-provisioning claim runs");
      let adopted = false;
      const armed = h.clock.armed.length;
      adopting = h.runtime.adopt(PLAN_ID, "ses-new").then(() => { adopted = true; });
      // #193: the close arms its slow-close warning when it starts waiting for the cut attachment's work (this claim).
      await until(() => h.clock.armed.slice(armed).includes(CLOSE_WAIT_WARN_MS), "the close waits for the cut attachment's work");
      expect(adopted).toBe(false); // the close waits for the claim in progress
      provisioning.resolve();
      await adopting;
    } finally {
      provisioning.resolve();
      await adopting?.catch(() => undefined);
    }
    const cutSlot = need(got.first, "the cut claim's slot").slot;
    await untilEnqueued(h, "T1");
    expect(h.slots.records.get(cutSlot)?.state).toBe("ready");
    expect(h.slots.released).toContain(cutSlot);
    const events = await h.events();
    expect(events.filter((e) => e.type === "task-slot" && e.slot === cutSlot)).toEqual([]);
    expect(events.filter((e) => e.type === "metric" && e.metric.name === "counter" && e.metric.key === "slot-reprovisioned")).toHaveLength(1);
    expect(got.calls).toBe(2);
    const fresh = need(h.task("T1").slot, "new slot");
    expect([old, cutSlot]).not.toContain(fresh);
    expect(openItems(h)).toEqual([]);
    expect(h.logs.some((l) => l.startsWith(`info: re-provisioning T1 from ${BRANCH}: attachment cut`))).toBe(true);
    expect(h.logs.filter((l) => l.startsWith("warn: re-provisioning"))).toEqual([]);
    expect(h.verifier.calls).toEqual(["T1#1"]);
  });

  it("adopt during the trailer search: the cut pipeline decides nothing on its answer (no item, no failed attempt); the next attachment searches again", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedWithoutMarker(h, false); // the first search finds nothing on the task branch
    const run = h.git.run.bind(h.git);
    const answer = deferred<void>();
    let searches = 0;
    h.git.run = async (args, o) => {
      if (!(args[0] === "log" && args.some((a) => a.startsWith("--grep=")))) return run(args, o);
      searches += 1;
      const r = await run(args, o); // answered as git answers at the call
      if (searches === 1) await answer.promise;
      return r;
    };
    let adopting: Promise<void> | null = null;
    try {
      await h.restart();
      await until(() => searches === 1, "the trailer search runs");
      let adopted = false;
      const armed = h.clock.armed.length;
      adopting = h.runtime.adopt(PLAN_ID, "ses-new").then(() => { adopted = true; });
      // #193: the close arms its slow-close warning when it starts waiting for the cut attachment's work (this search).
      await until(() => h.clock.armed.slice(armed).includes(CLOSE_WAIT_WARN_MS), "the close waits for the cut attachment's work");
      expect(adopted).toBe(false);
      // The commit is on the task branch now: the cut pipeline's search beyond the branch would read it as elsewhere.
      h.git.trailerCommit = HEAD_SHA;
      answer.resolve();
      await adopting;
    } finally {
      answer.resolve();
      await adopting?.catch(() => undefined);
    }
    await untilEnqueued(h, "T1");
    expect(openItems(h)).toEqual([]);
    const ev = await h.events();
    expect(ev.filter((e) => e.type === "task-transition" && e.taskId === "T1" && e.from === "completed" && e.to === "failed")).toEqual([]);
    expect(searches).toBe(3); // the cut pipeline's two, then the next attachment's one on the task branch
    expect(h.verifier.calls).toEqual(["T1#1"]);
  });

  it("adopt during a held verified task's re-provisioning (reprovisionOrRaise): the queued claim is aborted, no item; the next attachment re-provisions it", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await untilEnqueued(h, "T1");
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    const old = need(h.task("T1").slot, "slot of T1");
    h.slots.records.delete(old);
    dropSlotMarker(h, old);
    const claim = queuedClaim(h);
    try {
      reg.held.delete("src/T1.ts");
      h.runtime.onLeaseReleased();
      await until(() => claim.claims.length === 1, "the held task's re-provisioning claim is queued");
      await h.runtime.adopt(PLAN_ID, "ses-new");
    } finally {
      claim.end();
    }
    expect(claim.claims[0]?.aborted).toBe(true);
    await until(
      () => h.parts().queue.enqueued.some((ids) => ids.includes("T1")),
      "T1 re-provisioned and enqueued by the next attachment",
      () => ({ slot: h.task("T1").slot, items: openItems(h), logs: h.logs }),
    );
    await h.runtime.settled();
    expect(h.task("T1").slot).not.toBe(old);
    expect(openItems(h).filter((t) => t.includes("could not be re-provisioned"))).toEqual([]);
  });

  it("adopt during a re-provisioning claim still queued: the claim is aborted, no slot leaks, no item; the next attachment re-provisions once", async () => {
    const h = await mk(planOf([task("T1")]));
    const a = await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    h.git.dirty = () => false;
    h.git.headBody = `T1: task (attempt 1)\n\n${attemptTrailer(PLAN_ID, "T1", 1, a.nonce)}\n`;
    h.git.trailerCommit = HEAD_SHA;
    dropOwner(h, old);
    const acquire = h.slots.acquire.bind(h.slots);
    const claims: AbortSignal[] = [];
    // Teardown only: a claim nothing cancelled is ended after the assertions, so a failing run cannot hang dispose.
    const teardown: Array<() => void> = [];
    h.slots.acquire = async (planId: string, owner: string, base: string, opts?: { signal?: AbortSignal }): Promise<SlotLease> => {
      if (claims.length > 0) return acquire(planId, owner, base);
      const signal = opts?.signal ?? new AbortController().signal;
      claims.push(signal);
      // Queued behind other claims (the pool's mutex): it ends only when its caller cancels it.
      return new Promise<SlotLease>((_resolve, reject) => {
        const cancelled = (): void => reject(new ExecutorError("E_PLAN_STATE", "the slot claim was cancelled before it started"));
        teardown.push(cancelled);
        signal.addEventListener("abort", cancelled, { once: true });
      });
    };
    let adopting: Promise<void> | null = null;
    try {
      await h.restart();
      await until(() => claims.length === 1, "the re-provisioning claim is queued");
      let adopted = false;
      adopting = h.runtime.adopt(PLAN_ID, "ses-new").then(() => { adopted = true; });
      await until(() => adopted, "the adopt resolves although the queued claim never would", () => ({ logs: h.logs }));
    } finally {
      for (const end of teardown) end();
      await adopting?.catch(() => undefined);
    }
    expect(claims[0]?.aborted).toBe(true);
    await untilEnqueued(h, "T1");
    // The cut pipeline raised nothing (no "could not be re-provisioned" item) and leaked no slot.
    expect(openItems(h)).toEqual([]);
    const fresh = need(h.task("T1").slot, "new slot");
    expect(fresh).not.toBe(old);
    expect([...h.slots.records.values()].filter((r) => r.state === "leased").map((r) => r.slot)).toEqual([fresh]);
    expect(h.log.filter((l) => l.startsWith("slots.acquire:")).length).toBe(2); // the launch and the new attachment's re-provisioning
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(slowCloses(h)).toEqual([]);
  });

  it("adopt during a recovered commit: the close waits for it, warns once at CLOSE_WAIT_WARN_MS naming it (close-wait-slow); one commit, one verify", async () => {
    const rows: ObservationRecord[] = [];
    const sink = createV2Observations({ write: (line) => { rows.push(JSON.parse(line) as ObservationRecord); } });
    const h = await mk(planOf([task("T1")]));
    const a = await completedThenCrash(h);
    h.deps.observations = sink;
    const run = h.git.run.bind(h.git);
    const commitGate = deferred<void>();
    let commits = 0;
    h.git.run = async (args, o) => {
      if (args.includes("commit")) {
        commits += 1;
        if (commits === 1) await commitGate.promise;
      }
      return run(args, o);
    };
    let adopting: Promise<void> | null = null;
    try {
      await h.restart();
      await until(() => commits === 1, "the recovered commit runs");
      let adopted = false;
      const armed = h.clock.armed.length;
      adopting = h.runtime.adopt(PLAN_ID, "ses-new").then(() => { adopted = true; });
      // #193: the close arms its slow-close warning when it starts waiting for the cut attachment's work (this commit).
      await until(() => h.clock.armed.slice(armed).includes(CLOSE_WAIT_WARN_MS), "the close waits for the cut attachment's work");
      expect(adopted).toBe(false);
      h.clock.advance(CLOSE_WAIT_WARN_MS - 1); // due timers run inside `advance`: nothing is left to wait for
      expect(slowCloses(h)).toEqual([]);
      h.clock.advance(1);
      const pending = `recovered reverify of T1#1`;
      expect(slowCloses(h)).toEqual([`warn: closing plan ${PLAN_ID} still waits after ${CLOSE_WAIT_WARN_MS} ms for: ${pending}`]);
      sink.flush();
      expect(rows.filter((r) => r.family === "scheduler" && r.action === "close-wait-slow"))
        .toMatchObject([{ planId: PLAN_ID, state: { detail: { waitedMs: CLOSE_WAIT_WARN_MS, pending: [pending] } } }]);
      expect(adopted).toBe(false); // no hard limit: the commit is still running
      // The commit lands; D11 then finds it by its trailer on the clean tree.
      h.git.dirty = () => false;
      h.git.headBody = `T1: task (attempt 1)\n\n${attemptTrailer(PLAN_ID, "T1", 1, a.nonce)}\n`;
      commitGate.resolve();
      await adopting;
      await untilEnqueued(h, "T1");
      expect(commits).toBe(1);
      expect(h.verifier.calls).toEqual(["T1#1"]);
      expect(openItems(h)).toEqual([]);
      h.clock.advance(CLOSE_WAIT_WARN_MS);
      expect(slowCloses(h)).toHaveLength(1);
    } finally {
      commitGate.resolve();
      await adopting?.catch(() => undefined);
      sink.close();
    }
  });

  it("phase-6.1 N2: an adopt during the verification's observation journals exactly one verdict; the cut pipeline cleans nothing, begin runs once", async () => {
    const h = await mk(planOf([task("T1")]));
    const calls: string[] = [];
    let observing!: () => void;
    const blocked = new Promise<void>((resolve) => { observing = resolve; });
    h.deps.verifier = {
      begin: async (t, _s, a) => { calls.push(`begin ${t.id}#${a.n}`); },
      // As plan-task's observe (N1): the verification's observation of the first attachment ends only with its cut.
      observe: async (t, _s, a, _f, ctx) => {
        calls.push(`observe ${t.id}#${a.n} ${t.state} ${ctx?.orchestratorSessionID ?? ""}`);
        if (t.state !== "verifying" || ctx?.orchestratorSessionID !== ORCH || ctx.signal === undefined) return;
        const signal = ctx.signal;
        observing();
        await new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); });
      },
      verify: async (t, _s, a, ctx) => {
        calls.push(`verify ${t.id}#${a.n} ${ctx?.orchestratorSessionID ?? ""}`);
        return { verdict: "pass", findings: "", ref: "checker:heavy" };
      },
    };
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await blocked;
    const slot = need(h.task("T1").slot, "slot of T1");
    h.engine();
    await h.runtime.adopt(PLAN_ID, "ses-new");
    await untilEnqueued(h, "T1");
    const verdicts = (await h.events()).filter((e) => e.type === "attempt-verdict" && e.taskId === "T1");
    expect(verdicts).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("begin"))).toEqual(["begin T1#1"]);
    expect(calls.filter((c) => c.startsWith("verify"))).toEqual(["verify T1#1 ses-new"]);
    expect(calls).toContain("observe T1#1 verifying ses-new");
    // Only the new attachment cleaned the slot for its checks; the cut one stopped at its checkpoint.
    expect(h.log.filter((l) => l === `slots.cleanForChecks:${slot}`)).toHaveLength(1);
    expect(openItems(h)).toEqual([]);
  });
});

describe("breaker at activation (B5)", () => {
  it("a counted failure whose breaker feed was missed by a crash is fed once when the plan is recovered", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    // Row 16 landed, the process died before `recordAttempt`.
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "failed", endedAt: h.clock.iso(), detail: "boom" },
      { type: "attempt-context", taskId: "T1", n: 1, context: "boom" },
      tr("T1", "running", "failed", "child-failed", "boom"),
    ]);
    expect(h.parts().policy.counted).toEqual([]);
    await h.restart();
    await until(() => h.parts().policy.counted.length > 0, "the breaker feed");
    expect(h.parts().policy.counted).toEqual([expect.objectContaining({ taskId: "T1", n: 1, outcome: "failed" })]);
    await h.runOf("T1", 2); // step 6: the retry decision left behind
  });
});

// ---------------------------------------------------------------------------------------------------------------
// QA-4.2 round 1 (runtime findings)
// ---------------------------------------------------------------------------------------------------------------

/** The plan's T1 write path is held by another plan in the shared registry (a failed lease rebuild, QA-4.2-16). */
function foreignLease(h: Harness): RegistryDouble {
  const reg = h.deps.leaseRegistry;
  if (!(reg instanceof RegistryDouble)) throw new Error("registry double expected");
  reg.held.set("src/T1.ts", { holderID: "omr:other-plan:T9", taskRef: "other-plan:T9" });
  return reg;
}

describe("QA-4.2-3: the integration queue is disposed with its attachment", () => {
  it("a same-process adopt disposes the old queue before the new one resumes; the old one gets nothing after", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const oldQueue = h.parts().queue;
    h.hosts.activityValue = "active";
    h.engine();
    await h.runtime.adopt(PLAN_ID, "ses-new");
    await until(() => h.ledger().orchestrator.sessionID === "ses-new", "the new orchestrator");
    expect(oldQueue.disposed).toBe(1);
    expect(h.parts().queue).not.toBe(oldQueue);
    expect(h.parts().queue.disposed).toBe(0);
    expect(h.log.indexOf("queue.dispose")).toBeLessThan(h.log.lastIndexOf("queue.resume:1"));

    run.complete("Done. Implemented it.");
    await untilEnqueued(h, "T1");
    expect(oldQueue.enqueued).toEqual([]);
    expect(h.log.filter((l) => l.startsWith("queue.enqueue-after-dispose"))).toEqual([]);
  });

  it("dispose disposes the queue of every attached plan (its lanes and repo lock go)", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const q = h.parts().queue;
    // `settled()` waits for live children too (their completion is tracked), so it is never called while T1 runs; the
    // child is created first so its launch confirmation settled (dispose waits for every non-child wait).
    await h.running("T1", 1, "ses-c1");
    await h.runtime.dispose();
    expect(q.disposed).toBe(1);
    expect(h.log.filter((l) => l === "queue.dispose")).toHaveLength(1);
  });
});

describe("QA-4.2-4: a child that ends inside a same-process adopt's window", () => {
  it("waits for the new attachment: the end is processed once, through the live writer, never stranded", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    h.hosts.activityValue = "active";
    const e = h.engine();
    // The window: the old attachment is closed (writer too) and recovery.adopt has not returned yet.
    const inWindow = deferred<void>();
    const gate = deferred<void>();
    const adopt0 = e.adopt.bind(e);
    e.adopt = async (planId, sessionID) => {
      inWindow.resolve();
      await gate.promise;
      await adopt0(planId, sessionID);
    };
    const adopting = h.runtime.adopt(PLAN_ID, "ses-new");
    await inWindow.promise;
    run.complete("Done. Implemented it.");
    // #193: the runtime chained its end handler on this completion at launch, so it runs before this await resumes: the end
    // has reached the runtime (and waits for the new attachment) before the adopt's window closes.
    await run.completion.promise;
    gate.resolve();
    await adopting;
    await untilEnqueued(h, "T1");
    await h.runtime.settled();

    expect(h.ledger().orchestrator.sessionID).toBe("ses-new");
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect(h.verifier.calls).toEqual(["T1#1"]);
    expect(h.logs.filter((l) => /child end processing failed|E_DISPOSED/.test(l))).toEqual([]);
  });
});

describe("QA-4.2-6: a rejected queue.resume()", () => {
  function awaitingApproval(): LedgerV1 {
    const d = planOf([task("T1")]);
    d.status = "awaiting-approval";
    return d;
  }

  it("approves a recompiled plan with the same id after abort and purge in one runtime", async () => {
    const h = await mk(awaitingApproval());
    h.launcher.gateValue = DISPOSED_GATE; // Keep tasks idle so abort and collection settle without a live child.
    const gc = vi.fn<SlotPool["gc"]>(async () => ({ removed: [], reported: [] }));
    const pools = new PlanSlotPools({
      store: h.store, toplevel: REPO,
      makePool: () => Object.assign(new SlotPoolDouble(h.log), {
        open: async () => {}, close: () => {}, gc,
        acquireSpecial: async (planId: string, kind: "integration" | "ci") => ({
          slot: kind, path: slotPathOf(kind), planId, owner: kind, commit: SHA,
        }),
      }),
    });
    h.deps.slots = pools.facade;
    h.deps.purgeSlots = (id, finished) => pools.purge(id, finished);
    h.deps.forgetSlots = id => pools.forget(id);
    const collaborators = h.deps.collaborators;
    h.deps.collaborators = input => {
      const parts = collaborators(input);
      const pool = pools.of(input.writer.planId);
      const resume = parts.queue.resume.bind(parts.queue);
      parts.queue.resume = async () => {
        await pool.acquireSpecial(input.writer.planId, "integration");
        return resume();
      };
      return parts;
    };
    try {
      await h.begin();
      await h.runtime.approve(PLAN_ID, ORCH);
      await h.runtime.settled();
      expect(h.parts().queue.resumes).toBe(1);
      await h.runtime.abort(PLAN_ID, ORCH);
      await h.runtime.settled();
      expect(gc).toHaveBeenCalledTimes(1);
      await h.runtime.purge(PLAN_ID, ORCH);
      const compiled = await h.runtime.compile({ path: `${REPO}/PLAN.md`, sessionID: ORCH });
      expect(compiled.planId).toBe(PLAN_ID);
      await h.runtime.approve(PLAN_ID, ORCH);
      await h.runtime.settled();
      expect(h.ledger().inbox.filter(item => item.text.includes("could not resume"))).toEqual([]);
      expect(h.ledger().status).toBe("running");
      expect(h.parts().queue.resumes).toBe(1);
      const before = gc.mock.calls.length;
      await h.runtime.abort(PLAN_ID, ORCH);
      await h.runtime.settled();
      expect(gc).toHaveBeenCalledTimes(before + 1); // The old generation's `collected` flag must not suppress gc.
    } finally {
      await pools.closeAll();
    }
  });

  it("pauses the plan with one critical item and launches nothing; the user's resume retries it", async () => {
    const h = await mk(awaitingApproval());
    h.queueCfg.reject = true;
    await h.begin();
    await h.runtime.approve(PLAN_ID, ORCH);
    await h.runtime.settled();
    expect(h.ledger().status).toBe("paused");
    const critical = h.ledger().inbox.filter((i) => i.answer === null && i.severity === "critical");
    expect(critical).toHaveLength(1);
    expect(critical[0]?.text).toContain("could not resume");
    expect(h.launcher.runs).toEqual([]);

    h.queueCfg.reject = false;
    await h.runtime.resume(PLAN_ID, ORCH);
    expect(h.parts().queue.resumes).toBe(2);
    await h.runOf("T1", 1);
  });

  it("a running plan whose integration resume failed is resumed again by the user's resume (no E_PLAN_STATE)", async () => {
    const h = await mk(awaitingApproval());
    h.queueCfg.reject = true;
    await h.begin();
    await h.runtime.approve(PLAN_ID, ORCH);
    await h.runtime.settled();
    // The plan runs again by another path while the queue is still not resumed.
    await h.parts().writer.append([{ type: "status-changed", from: "paused", to: "running", reason: "test" }]);
    h.queueCfg.reject = false;
    await h.runtime.resume(PLAN_ID, ORCH);
    expect(h.parts().queue.resumes).toBe(2);
    expect(h.ledger().status).toBe("running");
    await h.runOf("T1", 1);
    // Once it resumed, a resume of the running plan is refused as before.
    await expect(h.runtime.resume(PLAN_ID, ORCH)).rejects.toThrow(/is running/);
  });
});

describe("QA-4.2-7: adopt never takes a plan awaiting residue or approval", () => {
  it("refuses a plan awaiting approval with E_PLAN_STATE before recovery runs, and writes nothing", async () => {
    const d = planOf([task("T1")]);
    d.status = "awaiting-approval";
    const h = await mk(d);
    await h.begin();
    const e = h.engine();
    const adopted: string[] = [];
    const adopt0 = e.adopt.bind(e);
    e.adopt = async (planId, sessionID) => {
      adopted.push(sessionID);
      await adopt0(planId, sessionID);
    };
    const before = (await h.events()).length;
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toMatchObject({ code: "E_PLAN_STATE" });
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toThrow(/never adopted/);
    expect(adopted).toEqual([]);
    expect(h.ledger().orchestrator.sessionID).toBe(ORCH);
    expect(h.ledger().status).toBe("awaiting-approval");
    expect((await h.events()).length).toBe(before);
    // the plan stays its session's to approve
    await h.runtime.approve(PLAN_ID, ORCH);
    await h.runOf("T1", 1);
  });
});

describe("QA-4.2-14: the breaker at activation reads only failures it has not evaluated", () => {
  it("a failure fed live while the phase was paused is not fed again at a restart after the unpause", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const phaseId = need(h.task("T1").phase, "phase of T1");
    await h.parts().writer.append([{ type: "phase-paused", phaseId, paused: true, reason: "breaker" }]);
    // Row 16 while the phase is paused: fed live (B4: it cannot trip a paused phase), retried, not relaunched (paused).
    // (The first version of this test journaled the failure directly, i.e. a feed missed by a crash: B5 feeds that one.)
    run.end({ kind: "failed", childSessionID: "ses-c1", error: { type: "execution.failed", status: null, message: "boom" }, endedAt: h.clock.iso() });
    const livePolicy = h.parts().policy;
    await until(
      () => livePolicy.counted.length === 1 && h.state("T1") === "ready",
      "the live feed of T1#1",
      () => ({ counted: livePolicy.counted, state: h.state("T1") }),
    );
    h.launcher.gateValue = DISPOSED_GATE; // nothing relaunches in this process once the phase runs again
    await h.parts().writer.append([{ type: "phase-paused", phaseId, paused: false, reason: "answered" }]);
    await h.restart();
    // The relaunch comes after the activation (breakers at step 8, the first tick last); T1#2 stays live, so no `settled()`.
    await h.runOf("T1", 2);
    const pol = h.parts().policy;
    const evidence = JSON.stringify({
      counted: pol.counted,
      sites: pol.sites,
      logs: h.logs.filter((l) => /breaker|journal|recordAttempt|capacity restore/.test(l)),
      journal: (await h.events())
        .filter((e) => e.type === "phase-paused" || e.type === "attempt-ended" || (e.type === "metric" && e.metric.name === "counter" && e.metric.key === "breaker-fed"))
        .map((e) => `${e.seq}:${e.type}${e.type === "phase-paused" ? `:${String(e.paused)}` : ""}${e.type === "metric" ? `:${JSON.stringify(e.metric)}` : ""}`),
    });
    expect(pol.counted, evidence).toEqual([]);
  });

  it("a failure whose live feed a crash missed is fed once at the next activation, never again at a later one", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    // Row 16 landed, the process died before `recordAttempt` (no breaker-fed marker).
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "failed", endedAt: h.clock.iso(), detail: "boom" },
      { type: "attempt-context", taskId: "T1", n: 1, context: "boom" },
      tr("T1", "running", "failed", "child-failed", "boom"),
    ]);
    await h.restart();
    expect(h.parts().policy.counted).toEqual([expect.objectContaining({ taskId: "T1", n: 1, outcome: "failed" })]);
    // T1#2 gets a child so the next crash's dispose has no unconfirmed launch to wait for.
    await h.running("T1", 2, "ses-c2");
    await h.restart();
    const pol = h.parts().policy;
    expect(pol.counted, JSON.stringify({ counted: pol.counted, sites: pol.sites })).toEqual([]);
  });
});

describe("QA-4.2-15: the probation interrupt's own end", () => {
  it("is not a proof of life nor an unrequested interrupt: lost 'restart', slot reset, no streak", async () => {
    const h = await onProbation();
    h.hosts.interruptImpl = async (sid) => {
      h.hosts.emit({ type: "execution.interrupted", sessionID: sid, at: h.clock.iso() });
    };
    const mark = h.git.calls.length;
    // `advance` settles after each step, which waits for live children: the step at the deadline relaunches T1, so it is
    // taken by the clock alone (as in the deadline test above).
    await advance(h, LIVENESS_MS - POLL_MS);
    expect(h.hosts.interrupts).toEqual([]);
    h.clock.advance(POLL_MS);
    await h.runOf("T1", 2);
    const ends = endsOf(await h.events(), "T1");
    expect(ends).toHaveLength(1);
    expect(JSON.stringify(ends[0])).toContain('"restart"');
    expect(JSON.stringify(ends[0])).not.toContain("unrequested-interrupt");
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    expect(h.git.verbsSince(mark)).toContain("reset --hard HEAD");
    expect(h.parts().policy.counted).toEqual([]);
  });
});

describe("QA-4.2-16: a failed lease rebuild holds the task until its leases are back", () => {
  it("a live child of a task without its leases is interrupted and requeued, not adopted; the relaunch waits for the lease", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    const reg = foreignLease(h);
    h.hosts.activityValue = "active";
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();

    expect(h.parts().policy.raised.filter((i) => i.text.includes("could not re-take the leases of T1"))).toHaveLength(1);
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(JSON.stringify(endsOf(await h.events(), "T1")[0])).toContain('"restart"');
    expect(h.state("T1")).toBe("ready");
    expect(h.launcher.runs).toEqual([]);

    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await h.runOf("T1", 2);
  });

  it("a verified task without its leases is not enqueued until a lease release lets the rebuild retry succeed", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await untilEnqueued(h, "T1");
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("verified");
    expect(h.parts().queue.enqueued).toEqual([]);

    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await until(() => h.parts().queue.enqueued.some((ids) => ids.includes("T1")), "T1 enqueued once its leases are back");
    expect(h.parts().leases.holder("src/T1.ts")?.taskId).toBe("T1");
  });
});

describe("QA-4.2-17: a plan of another toplevel that start() can open", () => {
  it("is attached passively: no reconcile, no integration resume, no tick, and resume never promotes it", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "inactive"; // a reconcile would requeue T1
    h.engine("C:/elsewhere");
    const logMark = h.log.length;
    await h.runtime.start();
    await h.runtime.settled();

    expect(h.state("T1")).toBe("running");
    expect(h.hosts.interrupts).toEqual([]);
    expect(h.log.slice(logMark).filter((l) => l.startsWith("queue.resume"))).toEqual([]);
    expect(h.launcher.runs).toEqual([]);
    expect(endsOf(await h.events(), "T1")).toHaveLength(0);
    await expect(h.runtime.resume(PLAN_ID, ORCH)).rejects.toThrow(/another repository/);
  });
});

describe("QA-4.2-18: an adopted child is bound again", () => {
  it("recovery re-binds it through the launcher's binding port with its task's role, grant and work root", async () => {
    const h = await mk(planOf([task("T1")]));
    const binds = h.bindings.binds;
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    h.hosts.activityValue = "active";
    await h.restart();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("running");
    expect(h.bindings.evicted).toEqual([]);
    expect(binds).toEqual([
      expect.objectContaining({
        planId: PLAN_ID,
        taskId: "T1",
        attempt: 1,
        childSessionID: "ses-c1",
        role: "implementer",
        agent: "implementer",
        workRoot: run.req.workRoot,
        grant: run.req.grant,
      }),
    ]);

    // QA-4.2-23: the re-bound child's binding is evicted once its attempt closes.
    h.hosts.say("ses-c1", { role: "assistant", text: "Done. Implemented it.", outcome: null });
    h.hosts.emit({ type: "execution.completed", sessionID: "ses-c1", at: h.clock.iso() });
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.bindings.evicted).toEqual(["ses-c1"]);
  });
});

describe("nit: one reconcile per plan at start", () => {
  it("recoverPlan reuses the recover() report instead of reconciling the ledger a second time", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "active";
    const e = h.engine();
    const st = { inRecover: false, outside: 0 };
    const recover0 = e.recover.bind(e);
    const reconcile0 = e.reconcile.bind(e);
    e.recover = async () => {
      st.inRecover = true;
      try {
        return await recover0();
      } finally {
        st.inRecover = false;
      }
    };
    e.reconcile = async (l, tracked) => {
      if (!st.inRecover) st.outside += 1;
      return reconcile0(l, tracked);
    };
    await h.runtime.start();
    await h.runtime.settled();
    expect(st.outside).toBe(0);
    expect(h.state("T1")).toBe("running");
  });
});

describe("nit: a refused row 7", () => {
  it("interrupts the live child as an orphan instead of leaving it running while the task relaunches", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.launcher.gateValue = DISPOSED_GATE; // no relaunch in this process
    // Row 18 (lost): ready, latest attempt lost, slot kept, child recorded; the child itself still runs.
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "lost", endedAt: h.clock.iso(), detail: "runner-error" },
      tr("T1", "running", "ready", "child-lost", "runner-error"),
    ]);
    await h.crash();
    h.hosts.activityValue = "active";
    const e = h.engine();
    const recover0 = e.recover.bind(e);
    e.recover = async () => {
      const r = await recover0();
      // Between the report (adopt: row 7) and the activation the task loses its slot, so row 7 is refused.
      const w = await h.store.open(PLAN_ID, h.deps.holder(ORCH));
      await w.append([{ type: "task-slot", taskId: "T1", slot: null, branch: null }]);
      await w.close();
      return r;
    };
    await h.runtime.start();
    // T1#2 is live: no `settled()` (it would wait for the child's end).
    await h.runOf("T1", 2);
    expect(h.hosts.interrupts).toContain("ses-c1");
    expect((await h.events()).some((x) => x.type === "attempt-adopted")).toBe(false);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
  });
});

describe("QA-4.2-8: a commit failure is fed to the breaker after its batch", () => {
  /** Records T1's state each time the attachment's policy is fed an attempt. */
  function feedStates(h: Harness): TaskState[] {
    const pol = h.parts().policy;
    const states: TaskState[] = [];
    const record0 = pol.recordAttempt.bind(pol);
    pol.recordAttempt = async (phaseId, a) => {
      states.push(h.state("T1"));
      return record0(phaseId, a);
    };
    return states;
  }

  it("'no changes' (completed -> failed, commit-failed) calls recordAttempt with the attempt once the batch landed", async () => {
    const h = await mk(planOf([task("T1", { verify: "required" })]));
    await h.begin();
    const states = feedStates(h);
    h.git.dirty = () => false;
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded", context: "no changes" });
    expect(h.parts().policy.counted).toEqual([expect.objectContaining({ taskId: "T1", n: 1, outcome: "succeeded" })]);
    expect(states).toEqual(["failed"]);
    const ev = await h.events();
    expect(ev.some((e) => e.type === "task-transition" && e.taskId === "T1" && e.trigger === "commit-failed")).toBe(true);
  });

  it("a failing git commit (completed -> failed, commit-failed) calls recordAttempt once the batch landed", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const states = feedStates(h);
    const run0 = h.git.run.bind(h.git);
    h.git.run = async (args, o) => {
      if (args[0] !== "commit") return run0(args, o);
      h.git.calls.push({ args: [...args], cwd: o.cwd });
      return { code: 1, signal: null, stdout: "", stderr: "fatal: unable to write new index file", truncated: false, durationMs: 0 };
    };
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]?.context).toContain("git commit failed");
    expect(h.parts().policy.counted).toEqual([expect.objectContaining({ taskId: "T1", n: 1, outcome: "succeeded" })]);
    expect(states).toEqual(["failed"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// QA-4.2 round 2 (runtime findings)
// ---------------------------------------------------------------------------------------------------------------

/** The slot `name` vanished from the pool (no marker: R2 sees it invalid). */
function dropSlotMarker(h: Harness, name: string): void {
  for (const [owner, l] of [...h.slots.byOwner]) if (l.slot === name) h.slots.byOwner.delete(owner);
}

/** `git log --grep=<trailer>` fails (git cannot tell whether the attempt committed). */
function trailerSearchFails(h: Harness): void {
  const run0 = h.git.run.bind(h.git);
  h.git.run = async (args, o) => {
    if (args[0] !== "log" || !args.some((a) => a.startsWith("--grep="))) return run0(args, o);
    h.git.calls.push({ args: [...args], cwd: o.cwd });
    return { code: 128, signal: null, stdout: "", stderr: "fatal: bad object", truncated: false, durationMs: 0 };
  };
}

/** The breaker-fed markers in the journal, as `<taskId>#<n>`. */
async function fedMarkers(h: Harness): Promise<string[]> {
  const out: string[] = [];
  for (const e of await h.events()) {
    if (e.type === "metric" && e.metric.name === "counter" && e.metric.key === "breaker-fed") out.push(`${e.metric.labels["taskId"] ?? "?"}#${e.metric.labels["n"] ?? "?"}`);
  }
  return out;
}

describe("QA-4.2-20: R2 of a completed attempt n > 1 whose task branch holds an earlier attempt's commit", () => {
  it("checks this attempt's trailer first: none -> failed 'slot lost before commit' and retried, never re-provisioned from the old tip", async () => {
    const plan = planOf([task("T1")]);
    plan.config = { ...plan.config, maxAttempts: 5 };
    const h = await mk(plan);
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    // Attempt 1 failed after its commit landed on the task branch (the branch tip is attempt 1's), then retried.
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "failed", endedAt: h.clock.iso(), detail: "boom" },
      tr("T1", "running", "failed", "child-failed", "boom"),
      tr("T1", "failed", "ready", "retry"),
    ]);
    h.runtime.onRouterToolCall(ORCH);
    await h.running("T1", 2, "ses-c2");
    // Attempt 2 completed (row 15), the process died before its commit; then its slot lost the marker.
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 2, outcome: "succeeded", endedAt: h.clock.iso(), detail: null },
      tr("T1", "running", "completed", "child-ended"),
    ]);
    dropSlotMarker(h, need(h.task("T1").slot, "slot of T1"));
    h.git.dirty = () => false; // a slot re-provisioned at the branch tip would be clean: "no changes"
    h.git.trailerCommit = ""; // no commit carries attempt 2's trailer
    const mark = h.git.calls.length;
    await h.restart();
    await h.runOf("T1", 3);
    expect(h.task("T1").attempts[1]).toMatchObject({ n: 2, outcome: "succeeded", context: "slot lost before commit" });
    expect(h.git.calls.slice(mark).some((c) => c.args[0] === "switch")).toBe(false);
    const ev = await h.events();
    expect(ev.some((e) => e.type === "task-transition" && e.taskId === "T1" && e.to === "done")).toBe(false);
    expect(ev.filter((e) => e.type === "task-transition" && e.taskId === "T1" && e.from === "completed" && e.to === "failed")).toHaveLength(1);
  });

  it("git cannot tell whether the attempt committed: one blocking item, nothing moves or is re-provisioned", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    const old = need(h.task("T1").slot, "slot of T1");
    dropSlotMarker(h, old);
    trailerSearchFails(h);
    const mark = h.git.calls.length;
    await h.restart();
    await until(() => h.ledger().inbox.some((i) => i.taskId === "T1" && i.answer === null), "the blocking item");
    expect(h.state("T1")).toBe("completed");
    expect(h.task("T1").slot).toBe(old);
    expect(h.git.calls.slice(mark).some((c) => c.args[0] === "switch" || c.args[0] === "commit")).toBe(false);
  });
});

describe("QA-4.2-21: foreignness is the plan's own toplevel", () => {
  it("a same-repo plan the recover() report missed (a transient error) attaches actively and is reconciled", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "inactive"; // reconciled: lost -> requeued -> relaunched
    const e = h.engine();
    e.recover = async () => [];
    await h.runtime.start();
    await h.runOf("T1", 2);
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "lost" });
    expect(await h.runtime.status(PLAN_ID, ORCH)).not.toContain("Foreign:");
  });

  it("an action on a plan of another repository attaches a read-only snapshot and refuses mutation (no writer, resume or tick)", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.deps.toplevel = "C:/elsewhere";
    const logMark = h.log.length;
    const before = await h.store.exportPlan(PLAN_ID), open = vi.spyOn(h.store, "open");
    await expect(h.runtime.pause(PLAN_ID, ORCH)).rejects.toThrow(/another repository.*read-only/);
    await h.runtime.settled();
    expect(h.log.slice(logMark).filter((l) => l.startsWith("queue.resume"))).toEqual([]);
    expect(h.launcher.runs).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    expect(h.ledger().status).toBe("running");
    expect(await h.store.exportPlan(PLAN_ID)).toEqual(before);
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("Foreign:");
  });

  it("adopt refuses a plan of another repository before closing its passive attachment", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.engine("C:/elsewhere");
    await h.runtime.start();
    const logMark = h.log.length;
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toThrow(/another repository/);
    expect(h.log.slice(logMark)).not.toContain("queue.dispose");
    expect(await h.runtime.status(PLAN_ID, ORCH)).toContain("Foreign:");
    expect(h.ledger().orchestrator.sessionID).toBe(ORCH);
  });
});

describe("QA-4.2-22: a commit failure carries the breaker-fed marker", () => {
  it("'no changes' journals breaker-fed for the attempt, so a restart never feeds it again", async () => {
    const h = await mk(planOf([task("T1", { verify: "required" })]));
    await h.begin();
    h.git.dirty = () => false;
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await h.running("T1", 2, "ses-c2");
    await until(async () => (await fedMarkers(h)).includes("T1#1"), "the breaker-fed marker of T1#1");
    await h.restart();
    const pol = h.parts().policy;
    expect(pol.counted, JSON.stringify({ counted: pol.counted, sites: pol.sites })).toEqual([]);
  });
});

describe("QA-4.2-24: a real completion that races the probation interrupt", () => {
  it("is processed as completed (no slot reset, no lost end, no relaunch)", async () => {
    const h = await onProbation();
    h.hosts.interruptImpl = async (sid) => {
      h.hosts.say(sid, { role: "assistant", text: "Done. Implemented it.", outcome: null });
      h.hosts.emit({ type: "execution.completed", sessionID: sid, at: h.clock.iso() });
    };
    const mark = h.git.calls.length;
    await advance(h, LIVENESS_MS - POLL_MS);
    h.clock.advance(POLL_MS);
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(h.task("T1").attempts[0]).toMatchObject({ outcome: "succeeded" });
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect(h.git.verbsSince(mark)).not.toContain("reset --hard HEAD");
    expect(h.launcher.runs).toEqual([]);
  });
});

describe("QA-4.2-25: an adopt that fails after the old attachment closed", () => {
  it("attaches the plan again under its orchestrator; a child ending meanwhile is processed once", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    const e = h.engine();
    e.adopt = async () => {
      throw new ExecutorError("E_LOCK_HELD", "held by a live process");
    };
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toMatchObject({ code: "E_LOCK_HELD" });
    expect(h.runtime.planLine(ORCH)).toContain(`plan ${PLAN_ID}:`);
    expect(h.ledger().orchestrator.sessionID).toBe(ORCH);
    run.complete("Done. Implemented it.");
    await untilEnqueued(h, "T1");
    await h.runtime.settled();
    expect(endsOf(await h.events(), "T1")).toHaveLength(1);
    expect(h.logs.filter((l) => /child end processing failed/.test(l))).toEqual([]);
  });
});

describe("QA-4.2-26: a held task never waits on a vanished slot", () => {
  it("the lease item says the task is held and what ends it; a held verified task whose slot record vanished is re-provisioned (R2) and enqueued", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await untilEnqueued(h, "T1");
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    const item = need(h.parts().policy.raised.find((i) => i.text.includes("could not re-take the leases of T1")), "the lease item");
    expect(item.text).toContain("T1 is held");
    expect(item.text).toContain("released");
    const old = need(h.task("T1").slot, "slot of T1");
    h.slots.records.delete(old);
    dropSlotMarker(h, old);
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await until(
      () => h.parts().queue.enqueued.some((ids) => ids.includes("T1")),
      "T1 re-provisioned and enqueued",
      () => ({ slot: h.task("T1").slot, raised: h.parts().policy.raised.map((i) => i.text), logs: h.logs }),
    );
    expect(h.task("T1").slot).not.toBe(old);
    expect(h.state("T1")).toBe("verified");
  });
});

describe("QA-4.2-28: an idle entry without an outcome is not an end", () => {
  it("the probation poll does not process it (the context change proves the child alive instead)", async () => {
    const h = await onProbation();
    h.hosts.say("ses-c1", { role: "idle", text: null, outcome: null });
    await advance(h, POLL_MS);
    expect(h.state("T1")).toBe("running");
    expect(endsOf(await h.events(), "T1")).toHaveLength(0);
    expect(h.verifier.calls).toEqual([]);
  });
});

describe("QA-4.2 round 2: reachable arms (held tasks)", () => {
  it("a held completed task commits and verifies once its leases are back (resumeHeldTask, completed)", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("completed");
    expect(h.git.calls.some((c) => c.args[0] === "commit")).toBe(false);
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    expect(h.verifier.calls).toEqual(["T1#1"]);
  });

  it("a held verifying task is verified once its leases are back (resumeHeldTask, verifying)", async () => {
    const h = await mk(planOf([task("T1")]));
    await completedThenCrash(h);
    // Row 21 landed (the commit's batch), the process died before the verdict.
    const slot = need(h.task("T1").slot, "slot of T1");
    await h.parts().writer.append([
      { type: "task-slot", taskId: "T1", slot, branch: taskBranchName(PLAN_ID, "T1") },
      tr("T1", "completed", "verifying", "committed"),
    ]);
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("verifying");
    expect(h.verifier.calls).toEqual([]);
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
    expect(h.verifier.calls).toEqual(["T1#1"]);
  });

  it("an interrupt of a held task's child that fails adopts it after all, still held: its end commits only once the leases are back", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    const reg = foreignLease(h);
    h.hosts.activityValue = "active";
    h.hosts.interruptImpl = async () => {
      throw new Error("server unreachable");
    };
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.hosts.interrupts).toEqual(["ses-c1"]);
    expect(h.state("T1")).toBe("running");
    expect(endsOf(await h.events(), "T1")).toHaveLength(0);
    h.hosts.say("ses-c1", { role: "assistant", text: "Done. Implemented it.", outcome: null });
    h.hosts.emit({ type: "execution.completed", sessionID: "ses-c1", at: h.clock.iso() });
    await until(() => h.state("T1") === "completed", "T1 completed");
    await h.runtime.settled();
    expect(h.git.calls.some((c) => c.args[0] === "commit")).toBe(false);
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await untilEnqueued(h, "T1");
  });

  it("a held ready task (latest lost) does not adopt its live child: interrupted, slot reset, relaunched once the lease is free", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.launcher.gateValue = DISPOSED_GATE;
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "lost", endedAt: h.clock.iso(), detail: "runner-error" },
      tr("T1", "running", "ready", "child-lost", "runner-error"),
    ]);
    await h.crash();
    const reg = foreignLease(h);
    h.hosts.activityValue = "active";
    h.engine();
    const mark = h.git.calls.length;
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.hosts.interrupts).toContain("ses-c1");
    expect((await h.events()).some((x) => x.type === "attempt-adopted")).toBe(false);
    expect(h.git.verbsSince(mark)).toContain("reset --hard HEAD");
    expect(h.state("T1")).toBe("ready");
    expect(h.launcher.runs).toEqual([]);
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await h.runOf("T1", 2);
  });

  it("a held ready task without a live child leaves the hold at the first retry (not a held state) and relaunches once the lease is free", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.launcher.gateValue = DISPOSED_GATE;
    await h.parts().writer.append([
      { type: "attempt-ended", taskId: "T1", n: 1, outcome: "lost", endedAt: h.clock.iso(), detail: "runner-error" },
      tr("T1", "running", "ready", "child-lost", "runner-error"),
    ]);
    await h.crash();
    const reg = foreignLease(h);
    h.hosts.activityValue = "inactive"; // the child is gone: nothing to adopt, the scheduler relaunches
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.state("T1")).toBe("ready");
    expect(h.launcher.runs).toEqual([]);
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await h.runOf("T1", 2);
    expect((await h.events()).some((x) => x.type === "attempt-adopted")).toBe(false);
  });

  it("a throwing lease rebuild retry is logged, the task stays held and the next retry succeeds", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const run = await h.running("T1", 1, "ses-c1");
    run.complete("Done.");
    await untilEnqueued(h, "T1");
    await h.crash();
    const reg = foreignLease(h);
    h.engine();
    await h.runtime.start();
    await h.runtime.settled();
    const acquire0 = reg.acquireWrite.bind(reg);
    reg.acquireWrite = () => {
      throw new Error("registry down");
    };
    h.runtime.onLeaseReleased();
    await until(() => h.logs.some((l) => l.includes("lease rebuild retry failed")), "the logged rebuild failure");
    expect(h.parts().queue.enqueued).toEqual([]);
    reg.acquireWrite = acquire0;
    reg.held.delete("src/T1.ts");
    h.runtime.onLeaseReleased();
    await until(() => h.parts().queue.enqueued.some((ids) => ids.includes("T1")), "T1 enqueued");
  });
});

describe("QA-4.2 round 2: reachable arms (close, resume, breaker, adopt, start)", () => {
  it("disposeQueue: a throwing queue dispose is logged and the plan still closes", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.parts().queue.dispose = async () => {
      throw new Error("lanes stuck");
    };
    await h.runtime.dispose();
    expect(h.logs.some((l) => l.includes("integration queue dispose failed") && l.includes("lanes stuck"))).toBe(true);
  });

  it("disposeQueue: a queue that never disposes is abandoned after QUEUE_DISPOSE_MS on the injected clock", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    h.parts().queue.disposeGate = new Promise<void>(() => undefined);
    const disposing = h.runtime.dispose();
    await until(() => h.log.includes("queue.dispose"), "the queue dispose call");
    h.clock.advance(10_000);
    await disposing;
    expect(h.logs.some((l) => l.includes("did not dispose in 10000 ms"))).toBe(true);
  });

  it("a rejected queue.resume() on an already-paused plan raises the critical item (the plan stays paused)", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.runtime.pause(PLAN_ID, ORCH);
    h.queueCfg.reject = true;
    await h.restart();
    expect(h.ledger().status).toBe("paused");
    expect(h.ledger().inbox.filter((i) => i.answer === null && i.severity === "critical" && i.text.includes("could not resume"))).toHaveLength(1);
  });

  it("the breaker step feeds nothing when the history export fails, nor when every phase is paused", async () => {
    for (const variant of ["export-fails", "all-paused"] as const) {
      const h = await mk(planOf([task("T1")]));
      await h.begin();
      await h.running("T1", 1, "ses-c1");
      if (variant === "all-paused") {
        const phaseId = need(h.task("T1").phase, "phase of T1");
        await h.parts().writer.append([{ type: "phase-paused", phaseId, paused: true, reason: "breaker" }]);
      }
      // Row 16 landed, the process died before `recordAttempt` (B5 would feed it at the next activation).
      await h.parts().writer.append([
        { type: "attempt-ended", taskId: "T1", n: 1, outcome: "failed", endedAt: h.clock.iso(), detail: "boom" },
        { type: "attempt-context", taskId: "T1", n: 1, context: "boom" },
        tr("T1", "running", "failed", "child-failed", "boom"),
      ]);
      const export0 = h.store.exportPlan.bind(h.store);
      if (variant === "export-fails") {
        h.store.exportPlan = async () => {
          throw new Error("journal unreadable");
        };
      }
      await h.restart();
      h.store.exportPlan = export0;
      expect(h.parts().policy.counted, variant).toEqual([]);
      if (variant === "export-fails") expect(h.logs.some((l) => l.includes("breaker journal read failed"))).toBe(true);
    }
  });

  it("adopt: an unreadable ledger is left to recovery (logged), and a plan awaiting residue is refused", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.engine();
    const read0 = h.store.read.bind(h.store);
    h.store.read = async (id) => ({ ...(await read0(id)), status: "awaiting-residue" as const });
    await expect(h.runtime.adopt(PLAN_ID, "ses-new")).rejects.toThrow(/never adopted/);
    const st = { fail: true };
    h.store.read = async (id) => {
      if (st.fail) {
        st.fail = false;
        throw new Error("disk busy");
      }
      return read0(id);
    };
    await h.runtime.adopt(PLAN_ID, "ses-new");
    h.store.read = read0;
    expect(h.logs.some((l) => l.includes("not readable before recovery"))).toBe(true);
    expect(h.runtime.planLine("ses-new")).toContain(`plan ${PLAN_ID}:`);
  });

  it("start: a recover() report without full feeds is not reused (the runtime reconciles), nor is one from a service without reconcile", async () => {
    const strip = (a: ReconcileAction): ReconcileAction => {
      if (!("orphans" in a)) return a;
      const { orphans, ...rest } = a;
      void orphans;
      return rest;
    };
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    await h.running("T1", 1, "ses-c1");
    await h.crash();
    h.hosts.activityValue = "active";
    const e = h.engine();
    const recover0 = e.recover.bind(e);
    const reconcile0 = e.reconcile.bind(e);
    const calls = { reconcile: 0 };
    e.recover = async () => (await recover0()).map((r) => ({ planId: r.planId, actions: r.actions.map(strip) }));
    e.reconcile = async (l, tracked) => {
      calls.reconcile += 1;
      return reconcile0(l, tracked);
    };
    await h.runtime.start();
    await h.runtime.settled();
    expect(calls.reconcile).toBe(1);
    expect(h.state("T1")).toBe("running");

    await h.crash();
    h.deps.recovery = {
      recover: async () => [{ planId: PLAN_ID, actions: [] }],
      adopt: async () => undefined,
    };
    await h.runtime.start();
    await h.runtime.settled();
    expect(h.runtime.planLine(ORCH)).toContain(`plan ${PLAN_ID}:`);
    expect(h.state("T1")).toBe("running");
  });
});

describe("realCollaborators", () => {
  it("builds the real QA loop and unattended policy around the given queue", async () => {
    const h = await mk(planOf([task("T1")]));
    await h.begin();
    const parts = h.parts();
    let queued: IntegrationQueue | null = null;
    const build = realCollaborators({
      queue: (i) => {
        expect(i.qa).toBeDefined();
        expect(i.policy).toBeDefined();
        queued = new QueueDouble(h.log, i.writer, h.queueCfg, h.clock);
        return queued;
      },
      clock: h.clock,
      log: h.deps.log,
    });
    const c = build({ writer: parts.writer, leases: parts.leases, waker: parts.waker, listener: parts.listener });
    expect(c.queue).toBe(queued);
    expect(c.qa.parse(JSON.stringify({ findings: [] })).ok).toBe(true);
    const item = await c.policy.raise({ kind: "failure", severity: "blocking", taskId: null, text: "note", options: [] });
    expect(h.ledger().inbox.some((i) => i.id === item.id)).toBe(true);
  });
});
