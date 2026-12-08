// #288 (D8, D13, D14): the phase suite runner ends on a run killed at routing.run.timeoutMs (an infrastructure error, never a
// failure to rerun), and backs off before it retries a transient prepare/spawn/slot-lost refusal.
import { describe, expect, it } from "vitest";
import { BackgroundRuns } from "../../src/executor/integrate/checks";
import type {
  CheckErrorReason, CommandRunRequest, CommandRunResult, IntegrateGit, IntegrationChecks, ResolvedCommand, RunResolver,
} from "../../src/executor/integrate/checks";
import { createPhaseSuiteRunner } from "../../src/executor/integrate/phase-suite";
import type { StepDetail, StepJournal, SuiteRunRequest } from "../../src/executor/integrate/queue";
import type { GitOps } from "../../src/executor/git";
import type { Clock, IntegrationStep, SlotLease, SlotPool } from "../../src/executor/types";

/** A typed partial double: unset members are absent (calling one is a test bug and throws a TypeError). */
function stub<T extends object>(partial: Partial<T>): T {
  return partial as T;
}

/** A manual clock: timers wait until `fireNext()`, which moves the time to the timer's deadline and runs it. */
class ManualClock implements Clock {
  private ms = 0;
  private nextId = 1;
  readonly pending = new Map<number, { ms: number; at: number; fn: () => void }>();
  /** Every delay asked for, in order. */
  readonly requested: number[] = [];
  now(): number { return this.ms; }
  iso(ms?: number): string { return new Date(ms ?? this.ms).toISOString(); }
  setTimer(ms: number, fn: () => void): { readonly id: number } {
    const id = this.nextId++;
    this.requested.push(ms);
    this.pending.set(id, { ms, at: this.ms + ms, fn });
    return { id };
  }
  clearTimer(h: { readonly id: number }): void { this.pending.delete(h.id); }
  randomHex(bytes: number): string { return "0".repeat(bytes * 2); }
  fireNext(): void {
    const [first] = [...this.pending.entries()].sort((a, b) => a[1].at - b[1].at);
    if (first === undefined) throw new Error("no pending timer");
    this.pending.delete(first[0]);
    this.ms = Math.max(this.ms, first[1].at);
    first[1].fn();
  }
}

/** Waits (event-loop turns, no real sleep) until `cond` holds. */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error(`never reached: ${what}`);
}

const slot: SlotLease = { slot: "ci", path: "/slot", planId: "plan", owner: "integration", commit: "c3" };
const cmd: ResolvedCommand = { label: "npm test", file: "npm", args: ["test"], source: "package-script", ref: { script: "test", args: [] } };

function runRes(verdict: CommandRunResult["verdict"], o: Partial<CommandRunResult> = {}): CommandRunResult {
  return { verdict, ids: [], files: [], idsUnparsed: false, scope: "full", output: "", durationMs: 1, error: null, ...o };
}
function errRes(reason: CheckErrorReason, message = `${reason} (scripted)`): CommandRunResult {
  return runRes("error", { error: { reason, message } });
}

function journalOf(signal: AbortSignal) {
  const log: string[] = [];
  const ends: Array<{ result: string; detail: StepDetail }> = [];
  const j: StepJournal = {
    entry: { id: "i-1", kind: "phase-suite", phaseId: "p1", taskIds: [], slot: "ci", baseHead: "c3", candidate: "c3" },
    signal,
    start: async (step: IntegrationStep) => { log.push(`start:${step}`); },
    end: async (result, detail) => { log.push(`end:${result}`); ends.push({ result, detail }); },
    assertWriteCwd: async () => undefined,
    counter: () => undefined,
  };
  return { j, log, ends };
}

function suiteEnv(script: (req: CommandRunRequest, n: number) => CommandRunResult) {
  const clock = new ManualClock();
  const calls: Array<{ at: number; mode: CommandRunRequest["mode"]; commit: string }> = [];
  const checks = stub<IntegrationChecks>({
    runCommands: async req => {
      calls.push({ at: clock.now(), mode: req.mode, commit: req.commit });
      return script(req, calls.length);
    },
  });
  const runner = createPhaseSuiteRunner({
    checks, igit: stub<IntegrateGit>({}), git: stub<GitOps>({}), pool: stub<SlotPool>({}), resolver: stub<RunResolver>({}),
    background: new BackgroundRuns(), clock, logger: { warn: () => undefined },
  });
  return { runner, clock, calls };
}

const req: SuiteRunRequest = {
  planId: "plan", phaseId: "p1", commit: "c3", base: "c0", ranges: [{ taskId: "T1", from: "c0", to: "c3" }], commands: [cmd], slot,
};
const TIMEOUT_MESSAGE = "npm test exceeded routing.run.timeoutMs (1800000 ms) and was killed; raise run.timeoutMs or narrow the phase suite";

describe("phase suite runner: a timed-out run (#288 D8)", () => {
  it("a timed-out full run ends the suite as error(timeout) after one run", async () => {
    const env = suiteEnv(() => errRes("timeout", TIMEOUT_MESSAGE));
    const { j, log, ends } = journalOf(new AbortController().signal);
    expect(await env.runner.run(req, j)).toEqual({ kind: "error", reason: "timeout", message: TIMEOUT_MESSAGE });
    expect(env.calls).toHaveLength(1);
    expect(log).toEqual(["end:refused"]); // the phase-suite step is closed, never reopened; no suite-rerun step
    expect(log.some(l => l === "start:suite-rerun")).toBe(false);
    expect(ends[0]?.detail).toEqual({ v: 1, reason: "timeout", message: TIMEOUT_MESSAGE });
    expect(env.clock.requested).toEqual([]);
  });

  it("a timed-out rerun ends the suite as error(timeout) without another run", async () => {
    const env = suiteEnv((_r, n) => n === 1 ? runRes("fail", { idsUnparsed: true, output: "red" }) : errRes("timeout", TIMEOUT_MESSAGE));
    const { j, log } = journalOf(new AbortController().signal);
    expect(await env.runner.run(req, j)).toEqual({ kind: "error", reason: "timeout", message: TIMEOUT_MESSAGE });
    expect(env.calls).toHaveLength(2);
    expect(log).toEqual(["end:failed", "start:suite-rerun", "end:refused"]);
  });
});

describe("phase suite runner: transient refusals back off (#288 D13, D14)", () => {
  it("prepare refusals back off before retrying", async () => {
    const env = suiteEnv((_r, n) => n <= 2 ? errRes("prepare", "git driver configuration could not be read (66)") : runRes("pass"));
    const { j, log } = journalOf(new AbortController().signal);
    const verdict = env.runner.run(req, j);
    await until(() => env.clock.pending.size === 1, "the first backoff");
    expect(env.calls).toHaveLength(1);
    env.clock.fireNext();
    await until(() => env.calls.length === 2 && env.clock.pending.size === 1, "the second backoff");
    env.clock.fireNext();
    expect(await verdict).toEqual({ kind: "passed" });
    expect(env.clock.requested).toEqual([2000, 10_000]);
    const [first, second, third] = env.calls.map(c => c.at);
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(2000);
    expect((third ?? 0) - (second ?? 0)).toBeGreaterThanOrEqual(10_000);
    expect(log).toEqual(["end:refused", "start:phase-suite", "end:refused", "start:phase-suite"]);
  });

  it.each(["spawn", "slot-lost"] as const)("%s refusals back off as prepare refusals do", async reason => {
    const env = suiteEnv((_r, n) => n <= 2 ? errRes(reason) : runRes("pass"));
    const verdict = env.runner.run(req, journalOf(new AbortController().signal).j);
    await until(() => env.clock.pending.size === 1, "the first backoff");
    env.clock.fireNext();
    await until(() => env.calls.length === 2 && env.clock.pending.size === 1, "the second backoff");
    env.clock.fireNext();
    expect(await verdict).toEqual({ kind: "passed" });
    expect(env.clock.requested).toEqual([2000, 10_000]);
  });

  it("three prepare refusals still end the suite as error, with no wait after the last", async () => {
    const env = suiteEnv(() => errRes("prepare", "nope"));
    const { j, log } = journalOf(new AbortController().signal);
    const verdict = env.runner.run(req, j);
    await until(() => env.clock.pending.size === 1, "the first backoff");
    env.clock.fireNext();
    await until(() => env.calls.length === 2 && env.clock.pending.size === 1, "the second backoff");
    env.clock.fireNext();
    expect(await verdict).toEqual({ kind: "error", reason: "prepare", message: "nope" });
    expect(env.calls).toHaveLength(3);
    expect(env.clock.pending.size).toBe(0);
    expect(log).toEqual(["end:refused", "start:phase-suite", "end:refused", "start:phase-suite", "end:refused"]);
  });

  it("abort during the backoff returns interrupted", async () => {
    const env = suiteEnv(() => errRes("prepare"));
    const ctl = new AbortController();
    const { j, log } = journalOf(ctl.signal);
    const verdict = env.runner.run(req, j);
    await until(() => env.clock.pending.size === 1, "the first backoff");
    ctl.abort("abort");
    expect(await verdict).toEqual({ kind: "interrupted", by: "abort" });
    expect(env.calls).toHaveLength(1);
    expect(env.clock.pending.size).toBe(0); // the backoff timer is cleared
    expect(log).toEqual(["end:refused"]);
  });

  it("dispose during the backoff returns interrupted by dispose", async () => {
    const env = suiteEnv(() => errRes("spawn"));
    const ctl = new AbortController();
    const verdict = env.runner.run(req, journalOf(ctl.signal).j);
    await until(() => env.clock.pending.size === 1, "the first backoff");
    ctl.abort("dispose");
    expect(await verdict).toEqual({ kind: "interrupted", by: "dispose" });
    expect(env.calls).toHaveLength(1);
  });

  it("a resolve refusal is retried without a backoff", async () => {
    const env = suiteEnv((_r, n) => n === 1 ? errRes("resolve") : runRes("pass"));
    expect(await env.runner.run(req, journalOf(new AbortController().signal).j)).toEqual({ kind: "passed" });
    expect(env.calls).toHaveLength(2);
    expect(env.clock.requested).toEqual([]);
  });
});
