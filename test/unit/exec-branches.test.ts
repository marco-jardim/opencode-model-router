import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { KILL_GRACE_MS, SWEEP_TIMEOUT_MS, orphanSweepFunctionsForTests, runArgv, runShell, setSweeperExecutableForTests, trackingForTests } from "../../src/verify/exec";
import { KILL_OWNED_TIMEOUT_MS, killOwned, ownedPid, ownedPidFile, type OwnedPid } from "../helpers/owned-process";

// Branches of src/verify/exec.ts that test/unit/exec.test.ts reaches only in a
// separate host process (test/fixtures/exec/host.mjs), where coverage is not
// collected, or not at all. Real processes throughout; the only substitutions
// are the orphan sweeper (a node stand-in in place of PowerShell, spawned in
// this process so the sweep's code paths are measured) and, in one test, a
// failing taskkill.

const STAND_IN = "omr-stand-in-sweeper";
/** The node tee of `state.tee`: argv is the real executable, the copy file, then exec.ts's arguments. */
const TEE = vi.hoisted(() => [
  "const { spawn } = require('node:child_process');",
  "const fs = require('node:fs');",
  "const [exe, out, ...args] = process.argv.slice(1);",
  "const ps = spawn(exe, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });",
  "process.stdout.on('error', () => {});",
  "process.stdin.on('error', () => {});",
  "ps.stdin.on('error', () => {});",
  "process.stdin.on('data', (d) => ps.stdin.write(d));",
  "process.stdin.on('end', () => ps.stdin.end());",
  "ps.stdout.on('data', (d) => { fs.appendFileSync(out, d); process.stdout.write(d); });",
  "ps.on('close', (code) => { fs.appendFileSync(out, '[exit ' + code + ']\\n'); process.exit(code === null ? 1 : code); });",
].join("\n"));
const state = vi.hoisted(() => ({
  /** The stand-in's script and arguments, run by node in place of PowerShell. */
  standIn: { script: "", args: [] as string[] },
  /** PID of the last stand-in started. */
  standInPid: 0,
  /** The last stand-in itself: a test ends it through this handle, never by its pid. */
  standInChild: undefined as ChildProcess | undefined,
  /** The cwd the last stand-in was spawned with (QA-G-9). */
  standInCwd: undefined as unknown,
  /** The arguments exec.ts passed the last stand-in (its -Command script last). */
  standInArgs: [] as string[],
  /**
   * #246 N1: run the real sweeper through a node tee instead of a stand-in script: Windows PowerShell with exec.ts's own
   * arguments, its stdout copied to `out` (with `[exit <code>]` once it closed), so a test reads the sweeper's report
   * whatever the run's kill grace did with it.
   */
  tee: undefined as { powershell: string; out: string } | undefined,
  /** The last direct child spawned through exec.ts (not a stand-in). */
  lastChild: undefined as ChildProcess | undefined,
  /** Make the next `taskkill` report a failure without running it. */
  taskkillFails: false,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const spawn = (file: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    if (file === STAND_IN) {
      const tee = state.tee;
      const standIn = tee === undefined
        ? real.spawn(process.execPath, ["-e", state.standIn.script, ...state.standIn.args], options)
        : real.spawn(process.execPath, ["-e", TEE, tee.powershell, tee.out, ...args], options);
      state.standInPid = standIn.pid ?? 0;
      state.standInChild = standIn;
      state.standInCwd = options.cwd;
      state.standInArgs = [...args];
      return standIn;
    }
    const child = real.spawn(file, args, options);
    state.lastChild = child;
    return child;
  };
  const execFile = (file: string, args: readonly string[], options: object, done: (err: Error | null) => void): ChildProcess | undefined => {
    if (state.taskkillFails && /taskkill(\.exe)?$/i.test(file)) {
      state.taskkillFails = false;
      setImmediate(() => done(new Error("taskkill failed (simulated)")));
      return undefined;
    }
    return real.execFile(file, args, options, done);
  };
  return { ...real, spawn, execFile };
});

const isWin = process.platform === "win32";
/**
 * #246 N1's wait for the real sweeper's `pinned` marker, measured at --maxWorkers=2 (with verify-tree-sweep and
 * executor-slots-git): 31.7 s from the run's start, nearly all of it Windows PowerShell 5.1 start-up (its first cmdlet
 * costs ~16 s per start on a host with a long module path, doubled by the other worker's PowerShell starting at the same
 * moment). The product bounds the sweeper only from the kill on (SWEEP_TIMEOUT_MS), so this wait is the test's own:
 * the measurement with a 4x margin.
 */
const N1_PIN_WAIT_MS = 4 * 31_700;
const TREE = fileURLToPath(new URL("../fixtures/exec/tree.cjs", import.meta.url));
const dirs: string[] = [];

afterEach(() => {
  setSweeperExecutableForTests(undefined);
  state.taskkillFails = false;
  state.lastChild = undefined;
  state.standInPid = 0;
  state.standInChild = undefined;
  state.tee = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(check: () => boolean, limitMs = 10_000): Promise<boolean> {
  for (const end = Date.now() + limitMs; ;) {
    if (check()) return true;
    if (Date.now() >= end) return false;
    await sleep(50);
  }
}

/** A test/fixtures/exec/tree.cjs "early-exit" run: a direct child that exits, leaving a holder of its pipes. */
function earlyExit() {
  const dir = mkdtempSync(join(tmpdir(), "omr-exec-br-"));
  dirs.push(dir);
  const file = (name: string) => join(dir, `${name}.pid`);
  const pid = (name: "child" | "holder") => Number(readFileSync(file(name), "utf8"));
  return {
    dir,
    args: [TREE, "early-exit", dir],
    pid,
    /** The holder is running and the direct child is gone; +300 ms lets the sweeper arm (SWEEP_ARM_MS 200). */
    async childExited(): Promise<void> {
      expect(await waitFor(() => existsSync(file("holder")) && readFileSync(file("holder"), "utf8") !== "")).toBe(true);
      expect(await waitFor(() => !alive(pid("child")))).toBe(true);
      await sleep(300);
    },
    /**
     * Let the holder end on its own, and make sure it did. Most tests had it killed already, so its pid may be another
     * worker's by now: it is ended only once its creation time and command line (naming `dir`) prove it is the holder.
     */
    async release(): Promise<void> {
      writeFileSync(join(dir, "release"), "");
      const holder = ownedPidFile(file("holder"), dir);
      if (holder === undefined) return;
      if (!(await waitFor(() => !alive(holder.pid), 5000))) await killOwned([holder]);
    },
  };
}

/** Use a node stand-in as the sweeper. */
function standIn(script: string, ...args: string[]): void {
  state.standIn = { script, args };
  setSweeperExecutableForTests(STAND_IN);
}

/** Wait for the stand-in to end and for its `close` to reach the sweeper. */
async function standInGone(limitMs = 10_000): Promise<void> {
  const pid = state.standInPid;
  expect(pid).toBeGreaterThan(0);
  expect(await waitFor(() => !alive(pid), limitMs)).toBe(true);
  await sleep(200);
}

/**
 * A stand-in that pins "1 tree", kills the holder `killAfterMs` after it reads
 * `kill`, and reports it `reportAfterMs` after the kill.
 */
const killingStandIn = (reportAfterMs: number, killAfterMs = 0) => [
  "const fs = require('node:fs');",
  "const holderFile = require('node:path').join(process.argv[1], 'holder.pid');",
  "process.stdout.write('pinned 1\\n');",
  "let input = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (s) => {",
  "  input += s;",
  "  if (!input.includes('kill')) return;",
  "  const holder = Number(fs.readFileSync(holderFile, 'utf8'));",
  "  setTimeout(() => {",
  "    process.kill(holder);",
  `    setTimeout(() => { process.stdout.write(holder + '\\n'); process.exit(0); }, ${reportAfterMs});`,
  `  }, ${killAfterMs});`,
  "});",
].join("\n");

describe.runIf(isWin)("orphan sweep branches (Windows-only: the sweeper runs only on Windows)", () => {
  it("a sweep that pinned trees and is still reporting at the grace counts as a kill, and is unref'd, not disposed (QA-1.2-24, QA-1.2-19)", async () => {
    const t = earlyExit();
    standIn(killingStandIn(KILL_GRACE_MS + 500), t.dir);
    const controller = new AbortController();
    const pending = runArgv(process.execPath, t.args, { cwd: tmpdir(), timeoutMs: 30_000, signal: controller.signal });
    try {
      await t.childExited();
      controller.abort();
      const r = await pending;
      expect(r).toMatchObject({ code: 1, timedOut: true });
      expect(r.stderr).toMatch(/\[orphan sweep still reporting at settle: it may have ended what held the pipes\]/);
      expect(r.stderr).not.toMatch(/output streams force-closed/);
      expect(alive(t.pid("holder"))).toBe(false);
      // The unref'd sweep still finishes after the run settled.
      await standInGone();
    } finally {
      await t.release();
      await pending;
    }
  }, 30_000);

  it("a sweep that never pinned anything and is pending at the grace leaves the natural result, then reports 'no marker' (QA-1.2-29, QA-1.2-15)", async () => {
    const t = earlyExit();
    // No marker, no kill, and it outlives the grace: exits 0 on its own.
    standIn("process.stdin.resume(); setTimeout(() => process.exit(0), 4000);");
    const controller = new AbortController();
    const pending = runArgv(process.execPath, t.args, { cwd: tmpdir(), timeoutMs: 30_000, signal: controller.signal });
    try {
      await t.childExited();
      const abortedAt = Date.now();
      controller.abort();
      // The holder ends on its own well inside the grace.
      writeFileSync(join(t.dir, "release"), "");
      const r = await pending;
      expect(r).toEqual({ code: 0, stdout: "", stderr: "", timedOut: false });
      // Settled by the grace, so the sweep was still pending there.
      expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(KILL_GRACE_MS - 50);
      // Its exit without a marker reaches the (settled) run as "no marker".
      await standInGone();
    } finally {
      await t.release();
      await pending;
    }
  }, 30_000);

  it("#246: the sweeper it arms runs the shared head, pins the exited child's children, and snapshots only once a kill is requested", async () => {
    const t = earlyExit();
    standIn("process.stdout.write('pinned 0\\n');");
    const pending = runArgv(process.execPath, t.args, { cwd: tmpdir(), timeoutMs: 30_000 });
    try {
      await t.childExited();
      expect(state.standInArgs.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
      const script = state.standInArgs.at(-1) ?? "";
      const { functions, snapshot } = orphanSweepFunctionsForTests();
      expect(script.startsWith(`${functions}; $roots = @(Roots ${t.pid("child")} `)).toBe(true);
      expect(script.endsWith(`if ([Console]::In.ReadLine() -eq 'kill') { ${snapshot}; Stop-Trees $roots }`)).toBe(true);
      expect(script).not.toMatch(/taskkill/i);
    } finally {
      await t.release();
      await pending;
    }
  }, 30_000);

  it("#246 L2: a tree the sweeper could not see to its end adds an `orphan sweep incomplete` note to the run", async () => {
    const t = earlyExit();
    standIn([
      "const fs = require('node:fs');",
      "const holderFile = require('node:path').join(process.argv[1], 'holder.pid');",
      "process.stdout.write('pinned 1\\n');",
      "let input = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (s) => {",
      "  input += s;",
      "  if (!input.includes('kill')) return;",
      "  const holder = Number(fs.readFileSync(holderFile, 'utf8'));",
      "  process.kill(holder);",
      "  process.stdout.write(holder + '\\nincomplete ' + holder + ' the process snapshot failed\\n');",
      "  process.exit(0);",
      "});",
    ].join("\n"), t.dir);
    const controller = new AbortController();
    const pending = runArgv(process.execPath, t.args, { cwd: tmpdir(), timeoutMs: 30_000, signal: controller.signal });
    try {
      await t.childExited();
      controller.abort();
      const r = await pending;
      const holder = t.pid("holder");
      expect(r).toMatchObject({ code: 1, timedOut: true });
      expect(r.stderr).toContain(`[killed 1 process tree(s) left running by the exited command: pid ${holder}]`);
      expect(r.stderr).toContain(`[orphan sweep incomplete: pid ${holder} (the process snapshot failed)]`);
      // The `incomplete` line is no tree top: it is never counted as a killed tree.
      expect(r.stderr).not.toMatch(/killed 2 process tree/);
    } finally {
      await t.release();
      await pending;
    }
  }, 30_000);

  it("#246 N1: through the real sweeper, the top of each tree it ended: a live root, and the child of a root that exited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omr-exec-br-"));
    dirs.push(dir);
    /** Every process of the run, by name, recorded the first time its pid file is read (at the file's mtime). */
    const seen = new Map<string, OwnedPid>();
    const pidOf = (name: string): number => {
      const known = seen.get(name);
      if (known !== undefined) return known.pid;
      const record = ownedPidFile(join(dir, `${name}.pid`), dir);
      if (record === undefined) return 0;
      seen.set(name, record);
      return record.pid;
    };
    /** When each phase ended, in ms after the run started: in every failure message, to tell which phase was slow. */
    const phases: Record<string, number> = {};
    const mark = (phase: string): void => { phases[phase] = Date.now() - startedAt; };
    const why = (): string => `${JSON.stringify(phases)}\n${report()}`;
    const stay = "const end = Date.now() + 90000; setInterval(() => { if (Date.now() > end) process.exit(0); }, 200);";
    writeFileSync(join(dir, "kid.cjs"), `require('node:fs').writeFileSync(process.argv[2], String(process.pid)); ${stay}`);
    // Each root starts a kid; the `exits` root ends once released, after the sweeper pinned it.
    writeFileSync(join(dir, "root.cjs"), [
      "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const path = require('node:path');",
      "const [dir, name] = process.argv.slice(2);",
      "fs.writeFileSync(path.join(dir, name + '.pid'), String(process.pid));",
      "spawn(process.execPath, [path.join(dir, 'kid.cjs'), path.join(dir, name + '-kid.pid')], { stdio: 'ignore', detached: true }).unref();",
      "const end = Date.now() + 90000;",
      "setInterval(() => { if (Date.now() > end || (name === 'exits' && fs.existsSync(path.join(dir, 'release-exits')))) process.exit(0); }, 50);",
    ].join("\n"));
    // The direct child starts both roots (the live one holds the run's pipes), then exits once both kids run.
    writeFileSync(join(dir, "child.cjs"), [
      "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const path = require('node:path');",
      "const dir = process.argv[2];",
      "fs.writeFileSync(path.join(dir, 'child.pid'), String(process.pid));",
      "for (const [name, stdio] of [['live', 'inherit'], ['exits', 'ignore']]) spawn(process.execPath, [path.join(dir, 'root.cjs'), dir, name], { stdio, detached: true }).unref();",
      "const ready = () => ['live-kid', 'exits-kid'].every((n) => { try { return Number(fs.readFileSync(path.join(dir, n + '.pid'), 'utf8')) > 0; } catch { return false; } });",
      "const t = setInterval(() => { if (ready()) { clearInterval(t); process.exit(0); } }, 20);",
    ].join("\n"));
    const out = join(dir, "sweeper.out");
    state.tee = { powershell: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), out };
    setSweeperExecutableForTests(STAND_IN);
    // A sentinel outside the run's tree.
    const outside = spawn(process.execPath, ["-e", stay], { stdio: "ignore", windowsHide: true });
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = runArgv(process.execPath, [join(dir, "child.cjs"), dir], { cwd: tmpdir(), timeoutMs: 60_000, signal: controller.signal });
    const report = (): string => (existsSync(out) ? readFileSync(out, "utf8") : "");
    try {
      expect(await waitFor(() => pidOf("live-kid") > 0 && pidOf("exits-kid") > 0, 30_000), why()).toBe(true);
      mark("kids");
      expect(await waitFor(() => !alive(pidOf("child")), 10_000), why()).toBe(true);
      mark("child exited");
      // The real sweeper armed and pinned both roots (no product bound applies before the kill: see N1_PIN_WAIT_MS).
      expect(await waitFor(() => report().includes("pinned 2"), N1_PIN_WAIT_MS), why()).toBe(true);
      mark("pinned");
      // One root exits after it was pinned; its kid keeps running.
      writeFileSync(join(dir, "release-exits"), "");
      expect(await waitFor(() => !alive(pidOf("exits")), 10_000), why()).toBe(true);
      expect(alive(pidOf("exits-kid"))).toBe(true);
      mark("abort");
      controller.abort();
      const r = await pending;
      mark("settled");
      expect(r.timedOut).toBe(true);
      // The sweeper's own report, whatever the run's kill grace did with it.
      expect(await waitFor(() => report().includes("[exit "), SWEEP_TIMEOUT_MS), why()).toBe(true);
      mark("reported");
      const lines = report().split(/\r?\n/).filter((line) => line !== "");
      const byNumber = (a: number, b: number): number => a - b;
      expect(lines.filter((line) => /^\d+$/.test(line)).map(Number).sort(byNumber), why()).toEqual([pidOf("live"), pidOf("exits-kid")].sort(byNumber));
      expect(lines.filter((line) => line.startsWith("incomplete")), why()).toEqual([]);
      expect(lines.at(-1), why()).toBe("[exit 0]");
      for (const name of ["live", "live-kid", "exits-kid"]) expect(await waitFor(() => !alive(pidOf(name)), 10_000), name).toBe(true);
      // The sentinel is this test's own child: its handle pins its pid, so this is the sentinel itself, before any cleanup.
      expect(outside.exitCode, why()).toBeNull();
      expect(outside.signalCode, why()).toBeNull();
      expect(alive(outside.pid ?? 0)).toBe(true);
    } finally {
      // The sentinel through its handle; the run's processes, known only by pid and mostly ended by the sweep (their pids
      // may be another worker's by now), only once their creation time and command line (naming `dir`) prove them ours.
      if (outside.exitCode === null && outside.signalCode === null) outside.kill();
      await killOwned([...seen.values()]);
      await pending;
    }
    // Load (#246 N1): the test's own bounded waits, in order: the kids 30 s, the child's exit 10 s, the pin
    // N1_PIN_WAIT_MS, the `exits` root 10 s, the run's settle (KILL_GRACE_MS after the abort), the sweeper's report
    // SWEEP_TIMEOUT_MS (the product's own limit after the kill, kept: measured 1.7 s), three ends 10 s each, then the
    // cleanup's verifying PowerShell (KILL_OWNED_TIMEOUT_MS). The former SWEEP_TIMEOUT_MS + 60 s was less than their sum:
    // under load the test once timed out with no wait past its own bound. With their sum (+ 10 s for the spawns), only an
    // assertion can fail it, and its message carries `phases`, the time each phase ended.
  }, 30_000 + 10_000 + N1_PIN_WAIT_MS + 10_000 + KILL_GRACE_MS + SWEEP_TIMEOUT_MS + 3 * 10_000 + KILL_OWNED_TIMEOUT_MS + 10_000);

  it("an armed sweeper is disposed (killed before it pinned) when the run settles naturally", async () => {
    const t = earlyExit();
    standIn("setTimeout(() => {}, 60000);");
    const pending = runArgv(process.execPath, t.args, { cwd: tmpdir(), timeoutMs: 30_000 });
    try {
      await t.childExited();
      expect(state.standInPid).toBeGreaterThan(0);
      // QA-G-9: never the host's cwd (the user's project).
      expect(state.standInCwd).toBe(tmpdir());
      writeFileSync(join(t.dir, "release"), "");
      expect(await pending).toEqual({ code: 0, stdout: "", stderr: "", timedOut: false });
      // dispose() ended the hung stand-in rather than leaving it for 60 s.
      await standInGone(5000);
    } finally {
      await t.release();
      await pending;
    }
  }, 30_000);

  it("an abort right after the child's exit sweeps once, before the arm timer, which then does not sweep again", async () => {
    const t = earlyExit();
    // The kill waits past SWEEP_ARM_MS (200 ms), so the pipes are still held when the arm timer fires.
    standIn(killingStandIn(0, 600), t.dir);
    const controller = new AbortController();
    const pending = runArgv(process.execPath, t.args, { cwd: tmpdir(), timeoutMs: 30_000, signal: controller.signal });
    const child = state.lastChild;
    expect(child).toBeDefined();
    // Registered after exec.ts's own `exit` listener, so the run has seen the exit.
    child?.once("exit", () => setImmediate(() => controller.abort()));
    try {
      const r = await pending;
      expect(r).toMatchObject({ code: 1, timedOut: true });
      expect(r.stderr).toMatch(/\[killed 1 process tree\(s\) left running by the exited command: pid \d+\]/);
      expect(alive(t.pid("holder"))).toBe(false);
    } finally {
      await t.release();
    }
  }, 30_000);

  it("gives a sweep that pinned trees SWEEP_TIMEOUT_MS after the kill, over twice the slowest CI sweep, before abandoning it (QA-1.2-14)", async () => {
    // Phase 3.1, CI round 3: the first sweep of a saturated CI job killed
    // 28.7 s after the kill request, 1.3 s inside the former 30 s limit.
    expect(SWEEP_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * 28_700);
    const t = earlyExit();
    // Pins "1 tree", then never kills nor exits: only the limit ends it.
    standIn("process.stdout.write('pinned 1\\n'); process.stdin.resume();");
    const controller = new AbortController();
    const pending = runArgv(process.execPath, t.args, { cwd: tmpdir(), timeoutMs: 30_000, signal: controller.signal });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await t.childExited();
      timers.mockClear();
      controller.abort();
      const r = await pending;
      // The grace settled the run, so the sweep's limit alone bounds the sweeper.
      expect(r).toMatchObject({ code: 1, timedOut: true });
      expect(r.stderr).toMatch(/output streams force-closed \d+ ms after the kill: a descendant still held them/);
      expect(timers.mock.calls.some(([, ms]) => ms === SWEEP_TIMEOUT_MS)).toBe(true);
    } finally {
      timers.mockRestore();
      const standInChild = state.standInChild;
      if (standInChild !== undefined && standInChild.exitCode === null && standInChild.signalCode === null) standInChild.kill();
      await t.release();
      await pending;
    }
  }, 30_000);

  it("falls back to a direct kill when taskkill fails on a live direct child", async () => {
    state.taskkillFails = true;
    const start = Date.now();
    const r = await runArgv(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: tmpdir(), timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(r.code).not.toBe(0);
    expect(state.taskkillFails).toBe(false);
    expect(Date.now() - start).toBeLessThan(KILL_GRACE_MS + 5000);
  }, 20_000);
});

describe.runIf(!isWin)("QA-G-5: a normal exit ends what the run left in its process group (POSIX)", () => {
  it.each([false, true])("a passing command's background grandchild is dead within 3 s of the settle (lowPriority %s)", async (lowPriority) => {
    // 30 s and a few random nanoseconds: the duration is the sentinel the cleanup finds on the grandchild's command line
    // before it kills that pid (the group kill under test may have freed it for another process).
    const sentinel = `sleep 30.${randomInt(100_000_000, 1_000_000_000)}`;
    const r = await runShell(`${sentinel} >/dev/null 2>&1 & echo $!`, { cwd: tmpdir(), timeoutMs: 20_000, lowPriority });
    expect(r).toMatchObject({ code: 0, stderr: "", timedOut: false });
    const grandchild = Number(r.stdout.trim());
    const seen = ownedPid(grandchild, sentinel);
    expect(grandchild).toBeGreaterThan(0);
    try {
      expect(await waitFor(() => !alive(grandchild), 3000)).toBe(true);
    } finally {
      await killOwned([seen]);
    }
  }, 20_000);
});

describe("kill and exit-hook edges", () => {
  it("an abort that arrives before a failed spawn reports its error counts as a kill (no PID: direct kill only)", async () => {
    const controller = new AbortController();
    const pending = runArgv("omr-no-such-executable-xyz", [], { cwd: tmpdir(), timeoutMs: 20_000, signal: controller.signal });
    // Synchronous: the spawn error is emitted on a later tick.
    controller.abort();
    const r = await pending;
    expect(r.code).toBe(1);
    expect(r.timedOut).toBe(true);
    // Which error settles the run is a race: the spawn's ENOENT, or (seen on Linux, node 20) the
    // direct kill of the never-started child, which Node may report as an `error` event
    // ("Error: kill EPERM") before the ENOENT tick. Either way it is a kill with code 1.
    expect(r.stderr).toMatch(/ENOENT|Error: kill E[A-Z]+/);
  });

  it("the exit hook does nothing when no run is in flight", () => {
    const { track, untrack, isTracked } = trackingForTests;
    const pid = 2_000_000_127;
    const token = Symbol("idle");
    // Installs the hook if no run did yet.
    track(pid, token);
    untrack(pid, token);
    expect(isTracked(pid)).toBe(false);
    const hooks = process.listeners("exit").filter(l => l.name === "killTrackedProcesses");
    expect(hooks.length).toBeGreaterThan(0);
    // This module's hook is the last installed; with nothing tracked it spawns no taskkill.
    expect(() => hooks[hooks.length - 1](0)).not.toThrow();
  });
});
