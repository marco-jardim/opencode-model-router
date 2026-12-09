// #288 (D8, D13, D14): the phase suite runner ends on a run killed at routing.run.timeoutMs (an infrastructure error, never a
// failure to rerun), and backs off before it retries a transient prepare/spawn/slot-lost refusal.
// phaseSuite "auto" scopes the suite to the tests the phase's changes affect (full on a configuration change, too many files
// or no base; "full" asks for the whole suite), bisects with the scoped ids, and the whole suite runs once before land.
import { describe, expect, it } from "vitest";
import { BackgroundRuns } from "../../src/executor/integrate/checks";
import type {
  CheckErrorReason, CommandRunRequest, CommandRunResult, IntegrateGit, IntegrationChecks, NameStatus, ResolvedCommand, RunResolver,
} from "../../src/executor/integrate/checks";
import { AFFECTED_MAX_FILES, createPhaseSuiteRunner, fileOfSuiteId } from "../../src/executor/integrate/phase-suite";
import type { LandCheckRequest, StepDetail, StepJournal, SuiteRunRequest, SuiteScope } from "../../src/executor/integrate/queue";
import type { GitOps } from "../../src/executor/git";
import type { Clock, IntegrationStep, LedgerV1, SlotLease, SlotPool } from "../../src/executor/types";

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

interface EnvOpts {
  /** The repository's test commands (`checks.select`); default: `npm test`. */
  tests?: ResolvedCommand[] | Error;
  /** `git diff --name-status` of the phase (base..commit); default: no change. */
  diff?: NameStatus[] | Error;
  /** `git rev-list` of the phase chain (bisect). */
  revList?: string[];
}

function suiteEnv(script: (req: CommandRunRequest, n: number) => CommandRunResult, o: EnvOpts = {}) {
  const clock = new ManualClock();
  const calls: Array<{ at: number; mode: CommandRunRequest["mode"]; commit: string }> = [];
  const diffs: Array<{ from: string; to: string }> = [];
  const checks = stub<IntegrationChecks>({
    runCommands: async req => {
      calls.push({ at: clock.now(), mode: req.mode, commit: req.commit });
      return script(req, calls.length);
    },
    select: async () => {
      if (o.tests instanceof Error) throw o.tests;
      return { typecheck: null, tests: (o.tests ?? [cmd]).map(full => ({ framework: "node" as const, full })), extras: [] };
    },
  });
  const igit = stub<IntegrateGit>({
    diffNameStatus: async (_cwd, from, to) => {
      diffs.push({ from, to });
      if (o.diff instanceof Error) throw o.diff;
      return o.diff ?? [];
    },
    revList: async () => o.revList ?? [],
  });
  const resolver = stub<RunResolver>({ resolve: async ref => ({ ok: true, command: { ...cmd, label: ref.script, ref } }) });
  const runner = createPhaseSuiteRunner({
    checks, igit, git: stub<GitOps>({}), pool: stub<SlotPool>({}), resolver,
    background: new BackgroundRuns(), clock, logger: { warn: () => undefined },
  });
  return { runner, clock, calls, diffs };
}

/** The effective scope `runCommands` reports for a mode it ran as asked. */
function scopeOfMode(mode: CommandRunRequest["mode"]): CommandRunResult["scope"] {
  return mode === "full" ? "full" : "affected" in mode ? "affected" : "rerun";
}

/** A run mode as text: `full`, `affected:<changed paths>`, or the rerun files. */
function modeText(mode: CommandRunRequest["mode"]): string {
  if (mode === "full") return mode;
  return "affected" in mode ? `affected:${mode.affected.map(n => n.path).join(",")}` : mode.rerun.join(",");
}

function ledgerOf(phaseSuite: LedgerV1["config"]["phaseSuite"]): LedgerV1 {
  return stub<LedgerV1>({
    integration: stub<LedgerV1["integration"]>({ worktree: "/integration" }), config: stub<LedgerV1["config"]>({ phaseSuite }),
  });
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

describe("phase suite scope: auto runs the tests the phase's changes affect", () => {
  const A_TS: NameStatus = { status: "M", path: "src/a.ts" };
  const ok = (r: CommandRunRequest): CommandRunResult => runRes("pass", { scope: scopeOfMode(r.mode) });

  it("a phase that changed src/a.ts resolves to its affected tests and runs only those", async () => {
    const env = suiteEnv(ok, { diff: [A_TS] });
    const resolved = await env.runner.resolve(ledgerOf("auto"), "p1", "c3", "c0");
    expect(resolved).toEqual({ kind: "runs", commands: [cmd], scope: { kind: "affected", changes: [A_TS] } });
    expect(env.diffs).toEqual([{ from: "c0", to: "c3" }]);
    if (resolved.kind !== "runs" || resolved.scope === undefined) throw new Error("expected a scoped suite");
    const { j, log } = journalOf(new AbortController().signal);
    expect(await env.runner.run({ ...req, scope: resolved.scope }, j)).toEqual({ kind: "passed", scope: "affected" });
    expect(env.calls.map(c => `${c.commit}:${modeText(c.mode)}`)).toEqual(["c3:affected:src/a.ts"]);
    expect(log).toEqual([]); // the queue closes the open phase-suite step
  });

  it.each(["package.json", "web/vitest.config.ts", "pyproject.toml", "tests/conftest.py", "tsconfig.json", "uv.lock", "pnpm-lock.yaml"])(
    "a change of %s falls back to the full suite and says why", async path => {
      const env = suiteEnv(ok, { diff: [A_TS, { status: "M", path }] });
      const resolved = await env.runner.resolve(ledgerOf("auto"), "p1", "c3", "c0");
      expect(resolved).toEqual({ kind: "runs", commands: [cmd], scope: { kind: "full", reason: `${path} changed (test or build configuration)` } });
      if (resolved.kind !== "runs" || resolved.scope === undefined) throw new Error("expected a scoped suite");
      expect(await env.runner.run({ ...req, scope: resolved.scope }, journalOf(new AbortController().signal).j)).toEqual({ kind: "passed" });
      expect(env.calls.map(c => modeText(c.mode))).toEqual(["full"]);
    });

  it("more changed files than the limit fall back to the full suite", async () => {
    const many = Array.from({ length: AFFECTED_MAX_FILES + 1 }, (_v, i): NameStatus => ({ status: "A", path: `src/f${i}.ts` }));
    const env = suiteEnv(ok, { diff: many });
    expect(await env.runner.resolve(ledgerOf("auto"), "p1", "c3", "c0")).toMatchObject({
      kind: "runs", scope: { kind: "full", reason: `${AFFECTED_MAX_FILES + 1} files changed (more than ${AFFECTED_MAX_FILES})` },
    });
    const limit = suiteEnv(ok, { diff: many.slice(1) });
    expect(await limit.runner.resolve(ledgerOf("auto"), "p1", "c3", "c0")).toMatchObject({ kind: "runs", scope: { kind: "affected" } });
  });

  it("a phase without a base, or whose changed files cannot be read, runs the full suite", async () => {
    const noBase = suiteEnv(ok, { diff: [A_TS] });
    expect(await noBase.runner.resolve(ledgerOf("auto"), "p1", "c3", null)).toMatchObject({
      kind: "runs", scope: { kind: "full", reason: "the phase has no recorded base to diff against" },
    });
    expect(noBase.diffs).toEqual([]);
    const unreadable = suiteEnv(ok, { diff: new Error("bad object c0") });
    expect(await unreadable.runner.resolve(ledgerOf("auto"), "p1", "c3", "c0")).toMatchObject({
      kind: "runs", scope: { kind: "full", reason: "the phase's changed files could not be read: bad object c0" },
    });
  });

  it("the explicit full option runs the whole suite and never reads the phase's changes", async () => {
    const env = suiteEnv(ok, { diff: [A_TS] });
    const resolved = await env.runner.resolve(ledgerOf("full"), "p1", "c3", "c0");
    expect(resolved).toEqual({ kind: "runs", commands: [cmd], scope: { kind: "full", reason: null } });
    expect(env.diffs).toEqual([]);
    if (resolved.kind !== "runs" || resolved.scope === undefined) throw new Error("expected a scoped suite");
    expect(await env.runner.run({ ...req, scope: resolved.scope }, journalOf(new AbortController().signal).j)).toEqual({ kind: "passed" });
    expect(env.calls.map(c => modeText(c.mode))).toEqual(["full"]);
  });

  it("off, a configured list and a resolve without a base keep their behaviour", async () => {
    const env = suiteEnv(ok, { diff: [A_TS] });
    expect(await env.runner.resolve(ledgerOf("off"), "p1", "c3", "c0")).toEqual({ kind: "off" });
    // A configured list is the user's own command: it runs as given, never scoped.
    expect(await env.runner.resolve(ledgerOf([{ script: "test:all", args: [] }]), "p1", "c3", "c0")).toEqual({
      kind: "runs", commands: [{ ...cmd, label: "test:all", ref: { script: "test:all", args: [] } }],
    });
    // The revert's re-resolution asks for no scoping decision.
    expect(await env.runner.resolve(ledgerOf("auto"), "p1", "c3")).toEqual({ kind: "runs", commands: [cmd] });
    expect(env.diffs).toEqual([]);
  });

  it("an affected run whose planner found no test mapping ran in full: the pass and the closing detail say so", async () => {
    const scope: SuiteScope = { kind: "affected", changes: [A_TS] };
    const passing = suiteEnv(() => runRes("pass", { scope: "full" }));
    expect(await passing.runner.run({ ...req, scope }, journalOf(new AbortController().signal).j)).toEqual({ kind: "passed", scope: "full" });
    const failing = suiteEnv(() => runRes("fail", { idsUnparsed: true, scope: "full", output: "red" }));
    const { j, ends } = journalOf(new AbortController().signal);
    await failing.runner.run({ ...req, base: null, scope }, j);
    expect(ends[0]).toMatchObject({ result: "failed", detail: { scope: "full", scopeNote: "no test mapping" } });
  });

  it("bisect attributes a scoped failure: the ids come from the scoped run, the base and the probes run their files", async () => {
    const X = "t/a.test.ts > a", F = fileOfSuiteId("/slot", "t/a.test.ts");
    const failing = new Set(["c2", "c3"]);
    const env = suiteEnv(r => failing.has(r.commit)
      ? runRes("fail", { ids: [X], files: [F], scope: scopeOfMode(r.mode) })
      : runRes("pass", { scope: scopeOfMode(r.mode) }), { revList: ["c1", "c2", "c3"] });
    const ranges = [{ taskId: "T1", from: "c0", to: "c1" }, { taskId: "T2", from: "c1", to: "c2" }, { taskId: "T3", from: "c2", to: "c3" }];
    const { j, ends } = journalOf(new AbortController().signal);
    expect(await env.runner.run({ ...req, ranges, scope: { kind: "affected", changes: [A_TS] } }, j))
      .toEqual({ kind: "culprit", range: { taskId: "T2", from: "c1", to: "c2" }, ids: [X], files: [F] });
    expect(ends[0]).toMatchObject({ result: "failed", detail: { scope: "affected", files: [F] } });
    const runs = env.calls.map(c => `${c.commit}:${modeText(c.mode)}`);
    // The scoped run, two reruns of its failing file, the base on that file only, then file-scoped probes: never the full suite.
    expect(runs.slice(0, 4)).toEqual(["c3:affected:src/a.ts", `c3:${F}`, `c3:${F}`, `c0:${F}`]);
    expect(runs.slice(4).length).toBeGreaterThan(0);
    expect(runs.slice(4).every(r => r === `c1:${F}` || r === `c2:${F}`)).toBe(true);
  });

  it("an unattributable scoped failure reruns, checks the base and probes with the affected tests, never the full suite", async () => {
    const failing = new Set(["c2", "c3"]);
    const env = suiteEnv(r => failing.has(r.commit)
      ? runRes("fail", { idsUnparsed: true, output: "collection error", scope: scopeOfMode(r.mode) })
      : runRes("pass", { scope: scopeOfMode(r.mode) }), { revList: ["c1", "c2", "c3"] });
    const ranges = [{ taskId: "T1", from: "c0", to: "c1" }, { taskId: "T2", from: "c1", to: "c2" }, { taskId: "T3", from: "c2", to: "c3" }];
    expect(await env.runner.run({ ...req, ranges, scope: { kind: "affected", changes: [A_TS] } }, journalOf(new AbortController().signal).j))
      .toEqual({ kind: "culprit", range: { taskId: "T2", from: "c1", to: "c2" }, ids: [], files: [] });
    expect(env.calls.every(c => modeText(c.mode) === "affected:src/a.ts")).toBe(true);
    expect(env.calls.slice(0, 4).map(c => c.commit)).toEqual(["c3", "c3", "c3", "c0"]);
  });

  it("a timed-out affected run ends the suite as error(timeout) after one run (#288 D8)", async () => {
    const env = suiteEnv(() => errRes("timeout", TIMEOUT_MESSAGE));
    const { j, log } = journalOf(new AbortController().signal);
    expect(await env.runner.run({ ...req, scope: { kind: "affected", changes: [A_TS] } }, j))
      .toEqual({ kind: "error", reason: "timeout", message: TIMEOUT_MESSAGE });
    expect(env.calls.map(c => modeText(c.mode))).toEqual(["affected:src/a.ts"]);
    expect(log).toEqual(["end:refused"]);
    expect(env.clock.requested).toEqual([]);
  });
});

describe("the full suite once before land", () => {
  const landReq = (signal: AbortSignal = new AbortController().signal): LandCheckRequest =>
    ({ ledger: ledgerOf("auto"), commit: "c9", slot, signal });

  it("runs the repository's whole suite once at the landing commit", async () => {
    const env = suiteEnv(() => runRes("pass"));
    expect(await env.runner.landCheck(landReq())).toEqual({ kind: "passed" });
    expect(env.calls.map(c => `${c.commit}:${modeText(c.mode)}`)).toEqual(["c9:full"]);
  });

  it("a timeout is an error after one run, never retried (#288 D8)", async () => {
    const env = suiteEnv(() => errRes("timeout", TIMEOUT_MESSAGE));
    expect(await env.runner.landCheck(landReq())).toEqual({ kind: "error", reason: "timeout", message: TIMEOUT_MESSAGE });
    expect(env.calls).toHaveLength(1);
    expect(env.clock.requested).toEqual([]);
  });

  it("a failure reports its ids after one run; another error is not retried either", async () => {
    const failing = suiteEnv(() => runRes("fail", { ids: ["t/b.test.ts > b"], output: "red" }));
    expect(await failing.runner.landCheck(landReq())).toEqual({ kind: "failed", ids: ["t/b.test.ts > b"], output: "red" });
    expect(failing.calls).toHaveLength(1);
    const broken = suiteEnv(() => errRes("prepare"));
    expect(await broken.runner.landCheck(landReq())).toEqual({ kind: "error", reason: "prepare", message: "prepare (scripted)" });
    expect(broken.calls).toHaveLength(1);
  });

  it("only a preemption by a foreground check runs it again", async () => {
    const env = suiteEnv((_r, n) => n === 1 ? errRes("preempted") : runRes("pass"));
    expect(await env.runner.landCheck(landReq())).toEqual({ kind: "passed" });
    expect(env.calls).toHaveLength(2);
  });

  it("no test to run passes without a run; a selection that throws is an error", async () => {
    const none = suiteEnv(() => runRes("fail"), { tests: [] });
    expect(await none.runner.landCheck(landReq())).toEqual({ kind: "passed" });
    expect(none.calls).toEqual([]);
    const refused = suiteEnv(() => runRes("pass"), { tests: new Error("bad package.json") });
    expect(await refused.runner.landCheck(landReq())).toEqual({ kind: "error", reason: "resolve", message: "land suite selection failed: bad package.json" });
  });

  it("an abort before or during the run is interrupted", async () => {
    const ctl = new AbortController();
    const env = suiteEnv(() => { ctl.abort("dispose"); return errRes("interrupted"); });
    expect(await env.runner.landCheck(landReq(ctl.signal))).toEqual({ kind: "interrupted", by: "dispose" });
    const before = new AbortController();
    before.abort();
    expect(await suiteEnv(() => runRes("pass")).runner.landCheck(landReq(before.signal))).toEqual({ kind: "interrupted", by: "abort" });
  });
});
