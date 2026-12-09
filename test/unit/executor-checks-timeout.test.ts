// #288 (D8): runCommands reports a command killed at routing.run.timeoutMs as an infrastructure error (reason timeout),
// never as a failure whose ids are unparsed: a rerun would take as long again.
import * as nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackgroundRuns, createIntegrationChecks, type CommandOutput } from "../../src/executor/integrate/checks";
import type { CommandRunRequest, IntegrateGit, NameStatus, ResolvedCommand, RunResolver } from "../../src/executor/integrate/checks";
import { createRunResolver } from "../../src/executor/integrate/run-resolver";
import type { GitOps } from "../../src/executor/git";
import type { Clock, LedgerV1, SlotLease, SlotPool } from "../../src/executor/types";
import type { RunConfig } from "../../src/router/roles";
import type { DetectedRunner, RunResult as VerifyResult, ScopedSpec } from "../../src/verify/runner";

// The verify runner is a seam of checks.ts: its rerun planner and result reader are scripted (default: the real ones).
type RunnerModule = typeof import("../../src/verify/runner");
const runnerHooks = vi.hoisted(() => ({
  detectRunner: null as RunnerModule["detectRunner"] | null,
  planRerun: null as RunnerModule["planRerun"] | null,
  readResult: null as RunnerModule["readResult"] | null,
  planScopedRun: null as RunnerModule["planScopedRun"] | null,
}));
vi.mock("../../src/verify/runner", async importOriginal => {
  const actual = await importOriginal<RunnerModule>();
  return {
    ...actual,
    detectRunner: (...a: Parameters<RunnerModule["detectRunner"]>) => (runnerHooks.detectRunner ?? actual.detectRunner)(...a),
    planRerun: (...a: Parameters<RunnerModule["planRerun"]>) => (runnerHooks.planRerun ?? actual.planRerun)(...a),
    readResult: (...a: Parameters<RunnerModule["readResult"]>) => (runnerHooks.readResult ?? actual.readResult)(...a),
    planScopedRun: (...a: Parameters<RunnerModule["planScopedRun"]>) => (runnerHooks.planScopedRun ?? actual.planScopedRun)(...a),
  };
});
afterEach(() => {
  runnerHooks.detectRunner = null;
  runnerHooks.planRerun = null;
  runnerHooks.readResult = null;
  runnerHooks.planScopedRun = null;
});

/** A typed partial double: unset members are absent (calling one is a test bug and throws a TypeError). */
function stub<T extends object>(partial: Partial<T>): T {
  return partial as T;
}

const LIMIT_MS = 1_800_000;
/** runArgv's note when the killed process still held its pipes after the kill grace (src/verify/exec.ts). */
const DID_NOT_EXIT = "[output streams force-closed 2000 ms after the kill: the process did not exit]\n";
const slot: SlotLease = { slot: "ci", path: "/slot", planId: "plan", owner: "integration", commit: "c3" };
const testCmd: ResolvedCommand = { label: "npm test", file: "npm", args: ["test"], source: "package-script", ref: { script: "test", args: [] } };
const lintCmd: ResolvedCommand = { label: "lint", file: "npm", args: ["run", "lint"], source: "package-script", ref: { script: "lint", args: [] } };

const out = (exitCode: number | null, o: Partial<CommandOutput> = {}): CommandOutput => ({
  exitCode, timedOut: false, stdout: "", stderr: "", durationMs: 5, ...o,
});
const timedOut = (o: Partial<CommandOutput> = {}): CommandOutput => out(1, { timedOut: true, stdout: "partial", ...o });

/** `timeoutMs` null: the resolver reports no limit. */
function checksEnv(spawn: (c: ResolvedCommand, n: number) => CommandOutput | Promise<CommandOutput>, timeoutMs: number | null | (() => number) = LIMIT_MS) {
  const spawned: ResolvedCommand[] = [];
  const released: string[] = [];
  let tick = 0;
  const resolver: RunResolver = {
    resolve: async () => ({ ok: false, reason: "not used: the commands carry no resolution" }),
    ...(timeoutMs === null ? {} : { timeoutMs: typeof timeoutMs === "function" ? timeoutMs : () => timeoutMs }),
  };
  const checks = createIntegrationChecks({
    ledger: () => stub<LedgerV1>({ planId: "plan", config: stub<LedgerV1["config"]>({ integrationChecks: "auto", python: "auto" }) }),
    pool: stub<SlotPool>({}), git: stub<GitOps>({}), igit: stub<IntegrateGit>({}), resolver,
    spawn: async c => { spawned.push(c); return spawn(c, spawned.length); },
    guard: { assertWriteCwd: async () => undefined },
    background: new BackgroundRuns(), clock: stub<Clock>({ now: () => (tick += 10) }), logger: { warn: () => undefined },
    preemptForeground: async () => undefined,
    acquire: async () => ({ lost: false, release: async () => { released.push("slot"); } }),
    fileExists: async () => true,
  });
  return { checks, spawned, released };
}

function cmdReq(o: Partial<CommandRunRequest> = {}): CommandRunRequest {
  return { slot, commit: "c3", commands: [testCmd], mode: "full", priority: "background", signal: new AbortController().signal, prepare: false, ...o };
}

const message = (label: string, extra = "") =>
  `${label} exceeded routing.run.timeoutMs (${LIMIT_MS} ms) and was killed${extra}; raise run.timeoutMs or narrow the phase suite`;

describe("runCommands: a timed-out command (#288 D8)", () => {
  it("runCommands maps a timed-out full run to verdict error, reason timeout", async () => {
    const env = checksEnv(() => timedOut());
    const r = await env.checks.runCommands(cmdReq());
    expect(r).toMatchObject({ verdict: "error", ids: [], idsUnparsed: false, error: { reason: "timeout", message: message("npm test") } });
    expect(env.spawned).toHaveLength(1);
    expect(env.released).toEqual(["slot"]);
  });

  it("a timed-out command stops the run: the commands after it never run", async () => {
    const env = checksEnv(c => c.label === "lint" ? timedOut() : out(0));
    expect(await env.checks.runCommands(cmdReq({ commands: [lintCmd, testCmd] }))).toMatchObject({
      verdict: "error", error: { reason: "timeout", message: message("lint") },
    });
    expect(env.spawned.map(c => c.label)).toEqual(["lint"]);
  });

  it("names a process that did not exit after the kill", async () => {
    const env = checksEnv(() => timedOut({ stderr: `boom\n${DID_NOT_EXIT}` }));
    expect(await env.checks.runCommands(cmdReq())).toMatchObject({
      verdict: "error", error: { reason: "timeout", message: message("npm test", "; the process did not exit") },
    });
  });

  it("a resolver whose timeoutMs throws still reports a timeout (not a spawn error), without the limit", async () => {
    const env = checksEnv(() => timedOut(), () => { throw new Error("config boom"); });
    const r = await env.checks.runCommands(cmdReq());
    expect(r).toMatchObject({
      verdict: "error",
      error: { reason: "timeout", message: "npm test exceeded routing.run.timeoutMs and was killed; raise run.timeoutMs or narrow the phase suite" },
    });
    expect(r.error?.message).not.toMatch(/\(\d+ ms\)/);
  });

  it("without a known limit the message names the setting only", async () => {
    const env = checksEnv(() => timedOut(), null);
    expect(await env.checks.runCommands(cmdReq())).toMatchObject({
      verdict: "error",
      error: { reason: "timeout", message: "npm test exceeded routing.run.timeoutMs and was killed; raise run.timeoutMs or narrow the phase suite" },
    });
  });

  // runArgv's notes (src/verify/exec.ts) when the command had exited and what it left running held its output pipes:
  // a longer limit would only be held the same way.
  it.each([
    ["the Windows orphan sweep", "[killed 1 process tree(s) left running by the exited command: pid 123]\n"],
    ["the POSIX group kill", "[killed the process group left running by the exited command]\n"],
    ["a descendant holding the pipes past the kill grace", "[output streams force-closed 2000 ms after the kill: a descendant still held them]\n"],
    ["a sweep still reporting at settle", "[orphan sweep still reporting at settle: it may have ended what held the pipes]\n"],
  ])("names a leftover that held the output of the exited command (%s), not the limit", async (_case, note) => {
    const env = checksEnv(() => timedOut({ stderr: `boom\n${note}` }));
    const r = await env.checks.runCommands(cmdReq());
    expect(r).toMatchObject({ verdict: "error", ids: [], idsUnparsed: false, error: { reason: "timeout" } });
    expect(r.error?.message).toMatch(/exited, but a process it left running/);
    expect(r.error?.message).not.toMatch(/raise run\.timeoutMs/);
    expect(r.error?.message).toBe(`npm test exited, but a process it left running held its output until routing.run.timeoutMs (${LIMIT_MS} ms) and was killed; end background processes in the command (raising run.timeoutMs will not help)`);
  });

  it("a leftover's message without a known limit names the setting only", async () => {
    const env = checksEnv(() => timedOut({ stderr: "[killed 1 process tree(s) left running by the exited command: pid 123]\n" }), null);
    expect(await env.checks.runCommands(cmdReq())).toMatchObject({
      verdict: "error",
      error: {
        reason: "timeout",
        message: "npm test exited, but a process it left running held its output until routing.run.timeoutMs and was killed; end background processes in the command (raising run.timeoutMs will not help)",
      },
    });
  });

  it("runCommands maps a timed-out scoped rerun to verdict error, reason timeout", async () => {
    runnerHooks.detectRunner = async () => stub<DetectedRunner>({ kind: "vitest", launcher: "direct" });
    runnerHooks.planRerun = async () => stub<ScopedSpec>({
      runner: "vitest", mode: "rerun", file: "node", args: ["vitest", "run", "a.test.ts"], cwd: "/slot", env: {}, reportPath: "/tmp/r.json",
      gitRoot: "/slot", entry: "/slot/node_modules/vitest/vitest.mjs", inputs: ["/slot/a.test.ts"], inputsAreTests: true, workers: 2, notes: [],
    });
    // A timed-out run's report is partial whatever it names.
    runnerHooks.readResult = async (): Promise<VerifyResult> => ({
      failingIds: ["a.test.ts > x"], failingFiles: ["/slot/a.test.ts"], collectionError: false, total: 1, complete: true, source: "report",
    });
    const env = checksEnv(() => timedOut());
    const r = await env.checks.runCommands(cmdReq({ mode: { rerun: ["a.test.ts > x"] } }));
    expect(r).toMatchObject({ verdict: "error", ids: [], idsUnparsed: false, error: { reason: "timeout", message: message("npm test") } });
    expect(env.spawned).toHaveLength(1); // no fallback to the full command
    expect(env.spawned[0]?.args).toEqual(["vitest", "run", "a.test.ts"]);
  });

  it("an abort that killed the run is interrupted, never a timeout", async () => {
    const ctl = new AbortController();
    const env = checksEnv(() => { ctl.abort(); return timedOut(); });
    expect(await env.checks.runCommands(cmdReq({ signal: ctl.signal }))).toMatchObject({
      verdict: "error", error: { reason: "interrupted", message: "the run was aborted" },
    });
  });

  it("a run that exits without the deadline is still a failure (the timeout path is the kill only)", async () => {
    const env = checksEnv(() => out(1, { stdout: "red" }));
    expect(await env.checks.runCommands(cmdReq())).toMatchObject({ verdict: "fail", idsUnparsed: true, output: "red", error: null });
  });
});

describe("runCommands: a phase suite scoped to the affected tests", () => {
  const changes: NameStatus[] = [{ status: "M", path: "src/a.ts" }];
  const spec = (): ScopedSpec => stub<ScopedSpec>({
    runner: "vitest", mode: "related", file: "node", args: ["vitest", "related", "--run", "/slot/src/a.ts"], cwd: "/slot", env: {},
    reportPath: "/tmp/r.json", gitRoot: "/slot", entry: "/slot/node_modules/vitest/vitest.mjs", inputs: ["/slot/src/a.ts"],
    inputsAreTests: false, workers: 2, notes: [],
  });
  const complete = (failingIds: string[] = []): VerifyResult => ({
    failingIds, failingFiles: failingIds.map(id => `/slot/${id.split(" > ")[0] ?? id}`), collectionError: false, total: 3, complete: true, source: "report",
  });

  it("plans the changed files with the delegation planner and runs only its spec", async () => {
    const planned: Array<{ command: string; cwd: string; changed: unknown }> = [];
    runnerHooks.planScopedRun = async input => {
      planned.push({ command: input.command, cwd: input.cwd, changed: input.changedFiles });
      return spec();
    };
    runnerHooks.readResult = async () => complete();
    const env = checksEnv(() => out(0));
    const r = await env.checks.runCommands(cmdReq({ mode: { affected: changes } }));
    expect(r).toMatchObject({ verdict: "pass", scope: "affected", error: null });
    expect(planned).toEqual([{ command: "npm test", cwd: "/slot", changed: [{ path: nodePath.join("/slot", "src/a.ts"), status: "M" }] }]);
    expect(env.spawned.map(c => c.args)).toEqual([["vitest", "related", "--run", "/slot/src/a.ts"]]);
  });

  it("a failing affected run names the ids and files of the scoped run", async () => {
    runnerHooks.planScopedRun = async () => spec();
    runnerHooks.readResult = async () => complete(["t/a.test.ts > a"]);
    const env = checksEnv(() => out(1, { stdout: "red" }));
    expect(await env.checks.runCommands(cmdReq({ mode: { affected: changes } }))).toMatchObject({
      verdict: "fail", scope: "affected", ids: ["t/a.test.ts > a"], files: ["/slot/t/a.test.ts"], idsUnparsed: false,
    });
    expect(env.spawned).toHaveLength(1);
  });

  it("no affected test passes without a run, even where a rerun would require one", async () => {
    runnerHooks.planScopedRun = async () => ({ noAffected: true, note: "no test imports the changed files" });
    const env = checksEnv(() => out(1));
    expect(await env.checks.runCommands(cmdReq({ mode: { affected: changes }, requireRun: true }))).toMatchObject({ verdict: "pass", scope: "affected" });
    expect(env.spawned).toEqual([]);
  });

  it("a command the planner cannot scope (no test mapping) runs in full, and the result says so", async () => {
    runnerHooks.planScopedRun = async () => ({ unverifiable: true, reason: "the test script is composite", code: "composite" });
    const env = checksEnv(() => out(0));
    expect(await env.checks.runCommands(cmdReq({ mode: { affected: changes } }))).toMatchObject({ verdict: "pass", scope: "full" });
    expect(env.spawned.map(c => c.args)).toEqual([["test"]]);
  });

  it("a command that is not a known test invocation runs in full without planning", async () => {
    runnerHooks.planScopedRun = async () => { throw new Error("must not plan"); };
    const env = checksEnv(() => out(0));
    expect(await env.checks.runCommands(cmdReq({ commands: [lintCmd], mode: { affected: changes } }))).toMatchObject({ verdict: "pass", scope: "full" });
    expect(env.spawned.map(c => c.label)).toEqual(["lint"]);
  });

  it("a timed-out affected run is an error (reason timeout) after one run, with no fallback to the full command", async () => {
    runnerHooks.planScopedRun = async () => spec();
    runnerHooks.readResult = async () => complete(["t/a.test.ts > a"]);
    const env = checksEnv(() => timedOut());
    expect(await env.checks.runCommands(cmdReq({ mode: { affected: changes } }))).toMatchObject({
      verdict: "error", ids: [], error: { reason: "timeout", message: message("npm test") },
    });
    expect(env.spawned).toHaveLength(1);
  });
});

describe("createRunResolver: the run limit (#288 D8)", () => {
  it("reports routing.run.timeoutMs from the run configuration, read when asked", () => {
    let limit = 1000;
    const resolver = createRunResolver(() => stub<RunConfig>({ timeoutMs: limit }));
    expect(resolver.timeoutMs?.()).toBe(1000);
    limit = LIMIT_MS;
    expect(resolver.timeoutMs?.()).toBe(LIMIT_MS);
  });
});
