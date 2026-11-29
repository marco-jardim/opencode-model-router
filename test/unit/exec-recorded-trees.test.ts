import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KILL_GRACE_MS,
  RECORDED_ROOT_SPAWN_MS,
  killRecordedTrees,
  runArgv,
  runShell,
  setSweeperExecutableForTests,
  type RecordedRoot,
  type RecordedTreeGroup,
  type RecordedTreeKillInput,
} from "../../src/verify/exec";
import type { SpawnedProcess } from "../../src/verify/types";

// #189 R2-pre-2: the spawn hooks of the process layer (real processes) and `killRecordedTrees`: the Windows sweep with a
// node stand-in in place of PowerShell (the sweep's script, protocol and failure handling, on every OS), the POSIX group
// kill through its /proc and signal seams. The real Windows sweep is test/integration/verify-tree-sweep.test.ts.

const STAND_IN = "omr-dead-tree-stand-in";
const state = vi.hoisted(() => ({
  /** The stand-in's script, run by node in place of PowerShell. */
  script: "",
  /** The arguments and cwd the last stand-in was spawned with; reset per test. */
  args: [] as string[],
  cwd: undefined as unknown,
  spawned: 0,
  pid: 0,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const spawn = (file: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    if (file !== STAND_IN) return real.spawn(file, args, options);
    state.args = [...args];
    state.cwd = options.cwd;
    state.spawned += 1;
    const child = real.spawn(process.execPath, ["-e", state.script], options);
    state.pid = child.pid ?? 0;
    return child;
  };
  return { ...real, spawn };
});

afterEach(() => {
  setSweeperExecutableForTests(undefined);
  state.args = [];
  state.cwd = undefined;
  state.spawned = 0;
  state.pid = 0;
});

const node = process.execPath;
const isWin = process.platform === "win32";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function hooks() {
  const events: Array<[string, SpawnedProcess, number?]> = [];
  return {
    events,
    onSpawn: (root: SpawnedProcess) => { events.push(["spawn", root]); },
    onExit: (root: SpawnedProcess, at: number) => { events.push(["exit", root, at]); },
    onSettle: (root: SpawnedProcess) => { events.push(["settle", root]); },
  };
}

describe("spawn hooks (#189 R2-pre-2)", () => {
  it("runArgv reports the root at spawn (pid, start, group, deadline), its exit time, then its settle", async () => {
    const h = hooks();
    const before = Date.now();
    const r = await runArgv(node, ["-e", "process.stdout.write(String(process.pid))"], { timeoutMs: 30_000, ...h });
    expect(r.code).toBe(0);
    expect(h.events.map(([e]) => e)).toEqual(["spawn", "exit", "settle"]);
    const root = h.events[0]?.[1];
    expect(h.events[1]?.[1]).toBe(root);
    expect(h.events[2]?.[1]).toBe(root);
    expect(root?.pid).toBe(Number(r.stdout));
    expect(root?.startedAtMs).toBeGreaterThanOrEqual(before);
    expect(root?.deadlineMs).toBe(30_000);
    const exitedAt = h.events[1]?.[2] ?? 0;
    expect(exitedAt).toBeGreaterThanOrEqual(root?.startedAtMs ?? Infinity);
    expect(exitedAt).toBeLessThanOrEqual(Date.now());
    // POSIX: the root leads its own group (detached); Windows has none.
    expect(root?.pgid).toBe(isWin ? null : root?.pid);
  });

  it("runShell reports the shell it spawned with its deadline; a signal-only run has none", async () => {
    const h = hooks();
    const r = await runShell(`"${node}" -e "setInterval(() => {}, 1000)"`, { timeoutMs: 300, ...h });
    expect(r.timedOut).toBe(true);
    expect(h.events.map(([e]) => e)).toEqual(["spawn", "exit", "settle"]);
    expect(h.events[0]?.[1].deadlineMs).toBe(300);
    const s = hooks();
    const controller = new AbortController();
    const pending = runArgv(node, ["-e", "setInterval(() => {}, 1000)"], { signal: controller.signal, ...s });
    setTimeout(() => controller.abort(), 200);
    await pending;
    expect(s.events[0]?.[1].deadlineMs).toBeNull();
  }, 30_000);

  it("a throwing hook never affects the run", async () => {
    const boom = (): void => { throw new Error("journal down"); };
    const r = await runArgv(node, ["-e", "process.stdout.write('ok')"], { timeoutMs: 30_000, onSpawn: boom, onExit: boom, onSettle: boom });
    expect(r).toEqual({ code: 0, stdout: "ok", stderr: "", timedOut: false });
  });

  it("nothing is reported for a spawn that fails or for an already-aborted signal", async () => {
    const h = hooks();
    const missing = await runArgv(join(tmpdir(), "omr-no-such-executable-189"), [], { timeoutMs: 30_000, ...h });
    expect(missing.code).toBe(1);
    const controller = new AbortController();
    controller.abort();
    const aborted = await runArgv(node, ["-e", "0"], { signal: controller.signal, ...h });
    expect(aborted.timedOut).toBe(true);
    expect(h.events).toEqual([]);
  });
});

const T = 1_700_000_000_000;
const S = T - 60_000;
const root = (pid: number, startedAtMs: number, over: Partial<RecordedRoot> = {}): RecordedRoot => ({
  pid, startedAtMs, pgid: null, command: "npm test", deadlineMs: null, exitedAtMs: null, startTicks: null, ...over,
});
const group = (over: Partial<RecordedTreeGroup> = {}): RecordedTreeGroup => ({
  serverPid: 77, serverStartedAtMs: S, serverStartTicks: null, serverPidLive: false, recordedUntilMs: null, serverPidHeldSinceMs: null,
  slotPath: "C:\\slots\\p1\\slot-1\\",
  roots: [root(111, T, { deadlineMs: 30_000 }), root(222, T + 1000, { command: "C:\\Program Files\\nodejs\\node.exe", exitedAtMs: T + 1500 })],
  ...over,
});
const input = (over: Partial<RecordedTreeKillInput> = {}): RecordedTreeKillInput => ({
  groups: [group(), group({ serverPid: 88, serverPidLive: true, slotPath: "C:\\slots\\p1\\slot-2", roots: [root(333, T, { deadlineMs: 5000 })] })],
  until: T + 100_000,
  ...over,
});
const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

function standIn(script: string): void {
  state.script = script;
  setSweeperExecutableForTests(STAND_IN);
}

/** The -Command script the last stand-in received. */
const scriptOf = (): string => state.args[state.args.length - 1] ?? "";

describe("killRecordedTrees: the Windows sweep (stand-in sweeper, every OS)", () => {
  it("one sweeper and one process snapshot for every journal of the plan; caller texts as base64 only", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    await killRecordedTrees(input(), { platform: "win32" });
    expect(state.spawned).toBe(1);
    expect(state.args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    const script = scriptOf();
    // M2: one CIM snapshot, filtered in memory.
    expect(script.match(/Get-CimInstance/g)).toHaveLength(1);
    expect(script).toContain("Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine,ExecutablePath");
    expect(script).not.toContain("-Filter");
    expect(script).toContain(`$slot = Text '${b64("C:\\slots\\p1\\slot-1")}'`);
    expect(script).toContain(`$slot = Text '${b64("C:\\slots\\p1\\slot-2")}'`);
    expect(script).toContain("LanguageMode -ne 'FullLanguage') { exit 3 }");
    expect(script).not.toContain('"');
    expect(script).not.toContain("slots\\p1");
    expect(script).not.toContain("npm test");
    expect(state.cwd).toBe(tmpdir());
  });

  it("M1: a dead root's children are bounded by its deadline and its exit, and the bound is passed per root", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    await killRecordedTrees(input(), { platform: "win32" });
    const script = scriptOf();
    // Sweep <group> <pid> <from> <rootTo> <bound> <until> <server> <command>: the bound is the deadline (+ kill grace and
    // taskkill slack), or the exit time (+ clock slack), whichever comes first, never after `until`.
    expect(script).toContain(`Sweep 0 111 ${T - 50} ${T + RECORDED_ROOT_SPAWN_MS} ${T + 30_000 + KILL_GRACE_MS + 5000} ${T + 100_050} 77 '${b64("npm test")}'`);
    expect(script).toContain(`Sweep 0 222 ${T + 950} ${T + 1000 + RECORDED_ROOT_SPAWN_MS} ${T + 1550} ${T + 100_050} 77 '${b64("C:\\Program Files\\nodejs\\node.exe")}'`);
    // L8, #229: a server pid that answers is judged by its holder's creation against the roots' starts (± clock slack).
    expect(script).toContain(
      `$held = ServerHeld 88 ${T - 50} ${T + 50}; if ($held -eq 'alive') { Say ('server-alive 1') } elseif ($held -eq 'unknown') { Say ('server-unknown 1') } else { Sweep 1 333 `,
    );
  });

  it("#229: the holder of a live server pid is ordered against the earliest and latest root, never the uptime-derived start", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    // The derived start is 10 s off (a clock step at boot, a slow startup): it must not decide anything.
    const live = group({ serverPid: 88, serverPidLive: true, serverStartedAtMs: T - 10_000, slotPath: "C:\\slots\\p1\\slot-2" });
    await killRecordedTrees(input({ groups: [group(), live] }), { platform: "win32" });
    const script = scriptOf();
    // Roots 111 (T) and 222 (T + 1 s): before T - 50 the server, after T + 1050 a later owner, in between unknown.
    expect(script).toContain(`$held = ServerHeld 88 ${T - 50} ${T + 1050}; `);
    expect(script).not.toContain(String(T - 10_000 - 5000));
    expect(script).not.toContain(String(T - 10_000 + 5000));
    expect(script).toContain(
      "function ServerHeld($id, $first, $last) { $s = $byId[[int]$id]; if ($null -eq $s) { return 'dead' }; $t = Ms $s.CreationDate; if ($t -lt 0) { return 'unknown' }; if ($t -lt $first) { return 'alive' }; if ($t -gt $last) { return 'dead' }; return 'unknown' }",
    );
    // Group 0's server did not answer: swept without the check.
    expect(script).not.toContain("ServerHeld 77 ");
  });

  it("#229: a root with a start before the epoch never bounds the server check, nor is swept", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    const live = group({ serverPid: 88, serverPidLive: true, slotPath: "C:\\slots\\p1\\slot-2", roots: [root(333, T), root(8, -5)] });
    await killRecordedTrees(input({ groups: [group(), live] }), { platform: "win32" });
    const script = scriptOf();
    expect(script).toContain(`$held = ServerHeld 88 ${T - 50} ${T + 50}; `);
    expect(script).not.toContain("Sweep 1 8 ");
  });

  it("#229: a holder that cannot be told apart from the server parks every recorded root, nothing killed", async () => {
    standIn("process.stdout.write('group 0\\nserver-unknown 1\\ngroup 1\\nswept\\n')");
    const r = await killRecordedTrees(input(), { platform: "win32" });
    expect(r.groups[1]).toEqual({
      serverAlive: false, killed: [], alive: [333],
      reason: "the process holding server pid 88 was created neither before nor after the recorded roots started (a clock step?), so it may be the live server: nothing was killed",
    });
    expect(r.groups[0]).toEqual({ serverAlive: false, killed: [], alive: [] });
  });

  it("#229: a dead root's child created after this process started is reported up to the run's end, never killed", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    // The dead server outlived this process's start (its heartbeat at T + 200 s, after `until` at T + 100 s).
    const overlap = group({
      recordedUntilMs: T + 200_000,
      roots: [root(111, T), root(222, T + 1000, { exitedAtMs: T + 1500 }), root(333, T, { deadlineMs: 150_000 })],
    });
    await killRecordedTrees(input({ groups: [overlap, group({ serverPid: 88, slotPath: "C:\\slots\\p1\\slot-2", roots: [root(444, T)] })] }), { platform: "win32" });
    const script = scriptOf();
    // Sweep ... <bound> <until> <server> <command> <seen>: killed up to `until`, reported up to the run's end.
    expect(script).toContain(`Sweep 0 111 ${T - 50} ${T + RECORDED_ROOT_SPAWN_MS} ${T + 100_050} ${T + 100_050} 77 '${b64("npm test")}' ${T + 200_000}`);
    // Its run ended (exit) before `until`: nothing past `until` is its child.
    expect(script).toContain(`Sweep 0 222 ${T + 950} ${T + 1000 + RECORDED_ROOT_SPAWN_MS} ${T + 1550} ${T + 100_050} 77 '${b64("npm test")}' ${T + 100_050}`);
    // The deadline ends the run before the heartbeat.
    expect(script).toContain(`Sweep 0 333 ${T - 50} ${T + RECORDED_ROOT_SPAWN_MS} ${T + 100_050} ${T + 100_050} 77 '${b64("npm test")}' ${T + 150_000 + KILL_GRACE_MS + 5000}`);
    // Neither deadline, exit nor heartbeat: the run's end is unknown, so every later child of the root's pid is reported.
    expect(script).toContain(`Sweep 1 444 ${T - 50} ${T + RECORDED_ROOT_SPAWN_MS} ${T + 100_050} ${T + 100_050} 88 '${b64("npm test")}' ${Number.MAX_SAFE_INTEGER}`);
    // In the script: past `until` a child is `after` (reported, never killed) and past `seen` (or the root pid's current
    // holder) it is not looked at.
    expect(script).toContain("if ($t -ge 0 -and $t -lt $seen) { $seen = $t }");
    expect(script).toContain("if ($t -lt $from -or $t -gt $seen) { continue }");
    expect(script).toContain("if ($t -gt $until) { Say ('after ' + $g + ' ' + $c.ProcessId); continue }; if ($t -gt $bound) { Say ('late ' ");
    // Without its last argument nothing past `until` is looked at (fail safe).
    expect(script).toContain("function Sweep($g, $id, $from, $rootTo, $bound, $until, $server, $cmd, $seen) { if ($null -eq $seen) { $seen = $until }; ");
  });

  it("#229: an `after` child is listed apart with the processes that may still run, never as killed", async () => {
    standIn("process.stdout.write('killed 0 333\\nafter 0 888\\nlate 0 555\\ngroup 0\\ngroup 1\\nswept\\n')");
    expect((await killRecordedTrees(input(), { platform: "win32" })).groups[0]).toEqual({
      serverAlive: false, killed: [333], alive: [555, 888], late: [555], after: [888],
      reason: "pid 555 was started after the recorded run could still start processes (a later owner of its pid?), never killed; pid 888 was started after this process started (by the dead server's run or a later owner of its pid?), never killed",
    });
    // A sweep that stops after reporting it still names it, apart.
    standIn("process.stdout.write('after 0 888\\n'); process.exit(1)");
    expect((await killRecordedTrees(input(), { platform: "win32" })).groups[0]).toEqual({
      serverAlive: false, killed: [], alive: [111, 222, 888], after: [888], reason: "the sweep did not finish (exit 1)",
    });
  });

  it("L4 + taskkill: `gone` only for a process that no longer exists; taskkill's stderr never aborts a kill", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    await killRecordedTrees(input(), { platform: "win32" });
    const script = scriptOf();
    expect(script).toContain("catch [ArgumentException] { return 'gone' }");
    expect(script).toMatch(/catch \{ try \{ \$null = \[Diagnostics\.Process\]::GetProcessById\(\[int\]\$id\); return 'alive' \}/);
    // Re-review L4: only the taskkill call runs under 'SilentlyContinue' (its own script block); `Pin` runs before it under
    // the script's 'Stop', so the preference never decides whether a failed lookup is `gone` or `alive`.
    const endTree = script.slice(script.indexOf("function EndTree("), script.indexOf("$conhost = "));
    expect(endTree).toContain("& { $ErrorActionPreference = 'SilentlyContinue'; & taskkill.exe /pid $p.Id /T /F *> $null }");
    expect(endTree.match(/\$ErrorActionPreference/g)).toHaveLength(1);
    expect(endTree.indexOf("$p = Pin $id $from $to")).toBeGreaterThan(0);
    expect(endTree.indexOf("$p = Pin $id $from $to")).toBeLessThan(endTree.indexOf("$ErrorActionPreference"));
    expect(script.startsWith("$ErrorActionPreference = 'Stop'; ")).toBe(true);
    // Not `Kill`: PowerShell's alias of Stop-Process wins over a function of that name.
    expect(script).not.toMatch(/\bKill \$/);
  });

  it("re-review 1: a dead root's children are also bounded by the server's last heartbeat", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    await killRecordedTrees(input({ groups: [group({ recordedUntilMs: T + 2000 }), group({ serverPid: 88, slotPath: "C:\\slots\\p1\\slot-2" })] }), { platform: "win32" });
    const script = scriptOf();
    // 111: deadline bound T + 30 s (+ grace and slack) > heartbeat T + 2 s; 222: exit bound T + 1550 < heartbeat.
    expect(script).toContain(`Sweep 0 111 ${T - 50} ${T + RECORDED_ROOT_SPAWN_MS} ${T + 2000} ${T + 100_050} 77 `);
    expect(script).toContain(`Sweep 0 222 ${T + 950} ${T + 1000 + RECORDED_ROOT_SPAWN_MS} ${T + 1550} ${T + 100_050} 77 `);
    // Without a heartbeat (null), only the deadline and the exit bound it.
    expect(script).toContain(`Sweep 1 111 ${T - 50} ${T + RECORDED_ROOT_SPAWN_MS} ${T + 30_000 + KILL_GRACE_MS + 5000} ${T + 100_050} 88 `);
  });

  it("re-review 2 + 3: a root is created before the current holder of the server's pid and before the snapshot", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    await killRecordedTrees(input({ groups: [group({ serverPidHeldSinceMs: T + 3000 }), group({ serverPid: 88, slotPath: "C:\\slots\\p1\\slot-2" })] }), { platform: "win32" });
    const script = scriptOf();
    // A holder the caller knows (this process reusing the server's pid) caps the root window (T + 10 s) at its start.
    expect(script).toContain(`Sweep 0 111 ${T - 50} ${T + 3000} `);
    expect(script).toContain(`Sweep 0 222 ${T + 950} ${T + 3000} `);
    expect(script).toContain(`Sweep 1 111 ${T - 50} ${T + RECORDED_ROOT_SPAWN_MS} `);
    // The script caps it again by the holder its own snapshot finds, and pins a root no later than the snapshot.
    expect(script).toContain("$h = $byId[[int]$server]; if ($null -ne $h) { $ht = Ms $h.CreationDate; if ($ht -ge 0 -and $ht -lt $rootTo) { $rootTo = $ht } }");
    expect(script).toContain("EndTree $g $id $from ([Math]::Min($rootTo, $snap))");
    expect(script.indexOf("$snap = Ms (Get-Date)")).toBeGreaterThan(0);
    expect(script.indexOf("$snap = Ms (Get-Date)")).toBeLessThan(script.indexOf("Get-CimInstance"));
  });

  it("reads each group's result: killed, gone, late and unattributed processes; a live server's group is left alone", async () => {
    standIn("process.stdout.write('killed 0 333\\ngone 0 444\\nlate 0 555\\nunattributed 0 666\\nalive 0 777\\ngroup 0\\nserver-alive 1\\ngroup 1\\nswept\\n')");
    expect(await killRecordedTrees(input(), { platform: "win32" })).toEqual({ groups: [
      {
        serverAlive: false, killed: [333], alive: [777, 666, 555], late: [555],
        reason: "taskkill did not end pid 777; pid 666 started by a recorded root does not name the slot; pid 555 was started after the recorded run could still start processes (a later owner of its pid?), never killed",
      },
      { serverAlive: true, killed: [], alive: [] },
    ] });
  });

  it("Constrained Language Mode (exit 3) confirms nothing and names every recorded root", async () => {
    standIn("process.exit(3)");
    const reason = "the sweep did not finish (PowerShell is not in FullLanguage mode (exit 3))";
    expect(await killRecordedTrees(input(), { platform: "win32" })).toEqual({ groups: [
      { serverAlive: false, killed: [], alive: [111, 222], reason },
      { serverAlive: false, killed: [], alive: [333], reason },
    ] });
  });

  it("a sweep that stops after one group keeps that group's result and confirms nothing more for the rest", async () => {
    standIn("process.stdout.write('killed 0 111\\nalive 0 222\\ngroup 0\\nkilled 1 999\\n'); process.exit(1)");
    expect(await killRecordedTrees(input(), { platform: "win32" })).toEqual({ groups: [
      { serverAlive: false, killed: [111], alive: [222], reason: "taskkill did not end pid 222" },
      // 999 (a child) was ended, but the root 333 was never confirmed: the group stays unconfirmed.
      { serverAlive: false, killed: [999], alive: [333], reason: "the sweep did not finish (exit 1)" },
    ] });
  });

  it("M2: the sweep is bounded (its limit timer never holds the process) and abortable", async () => {
    standIn("setTimeout(() => {}, 60000)");
    const timedOut = await killRecordedTrees(input({ timeoutMs: 300 }), { platform: "win32" });
    expect(timedOut.groups.map((g) => g.reason)).toEqual(["the sweep did not finish (timed out after 300 ms)", "the sweep did not finish (timed out after 300 ms)"]);
    expect(timedOut.groups[0]?.alive).toEqual([111, 222]);
    const sweeper = state.pid;
    await vi.waitFor(() => { expect(alive(sweeper)).toBe(false); }, { timeout: 10_000 });
    const controller = new AbortController();
    const pending = killRecordedTrees(input({ signal: controller.signal }), { platform: "win32" });
    await vi.waitFor(() => { expect(state.spawned).toBe(2); });
    controller.abort();
    expect((await pending).groups.map((g) => g.reason)).toEqual(["the sweep did not finish (aborted)", "the sweep did not finish (aborted)"]);
    // Already aborted: nothing is spawned.
    expect((await killRecordedTrees(input({ signal: controller.signal }), { platform: "win32" })).groups[1]).toEqual({
      serverAlive: false, killed: [], alive: [333], reason: "the sweep did not finish (aborted)",
    });
    expect(state.spawned).toBe(2);
  }, 30_000);

  it("a sweeper that cannot be spawned confirms nothing", async () => {
    setSweeperExecutableForTests(join(tmpdir(), "omr-no-such-powershell-189.exe"));
    const r = await killRecordedTrees(input(), { platform: "win32" });
    expect(r.groups[0]?.alive).toEqual([111, 222]);
    expect(r.groups[0]?.reason).toMatch(/^the sweep did not finish \(spawn error: .*ENOENT/);
  });

  it("without a valid root or a server to check, nothing is spawned and nothing is left", async () => {
    standIn("process.exit(3)");
    const invalid: RecordedRoot[] = [
      root(0, T), root(1.5, T), root(5, Number.NaN), root(6, T, { pgid: -1 }), root(7, T, { deadlineMs: -5 }),
      // #229: a start before the epoch is no recorded time (it would reach ServerHeld as a negative bound).
      root(8, -5), root(9, Number.NEGATIVE_INFINITY),
    ];
    expect(await killRecordedTrees({ groups: [group({ roots: invalid })], until: T }, { platform: "win32" })).toEqual({
      groups: [{ serverAlive: false, killed: [], alive: [] }],
    });
    expect(state.spawned).toBe(0);
  });
});

// ---- POSIX: kill(-pgid) only when /proc confirms the leader's recorded start ticks (L5) ------------------------------

/** A /proc/<pid>/stat line whose command name has spaces and parentheses (the parser splits after the last ")"). */
const statOf = (pid: number, pgrp: number, ticks: number): string =>
  `${pid} (node (vitest) w) S 1 ${pgrp} ${pgrp} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0\n`;

function posix(o: { groups: Iterable<number>; stats?: Record<number, string>; noProc?: boolean; survivors?: Iterable<number>; eperm?: Iterable<number> }) {
  const groups = new Set(o.groups);
  const survivors = new Set(o.survivors ?? []);
  const eperm = new Set(o.eperm ?? []);
  const sent: string[] = [];
  const signal = (pid: number, sig: NodeJS.Signals | 0): void => {
    const g = -pid;
    if (sig !== 0) sent.push(`${sig} ${pid}`);
    if (eperm.has(g) && sig === 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    if (!groups.has(g)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    if (sig === "SIGKILL" && !survivors.has(g)) groups.delete(g);
  };
  const readProc = (path: string): string => {
    if (o.noProc === true) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    // The wall clock deliberately disagrees with every tick: only ticks may decide (L5).
    if (path === "/proc/stat") return "cpu 1 2 3\nbtime 1\n";
    const m = /^\/proc\/(\d+)\/stat$/.exec(path);
    const text = m === null ? undefined : o.stats?.[Number(m[1])];
    if (text === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return text;
  };
  return { sent, deps: { platform: "linux" as const, signal, readProc, sleep: async () => {} } };
}

const proot = (pgid: number, startTicks: number | null = 4242): RecordedRoot => root(pgid, T, { pgid, startTicks });
const pinput = (roots: RecordedRoot[], over: Partial<RecordedTreeGroup> = {}): RecordedTreeKillInput =>
  ({ groups: [group({ roots, ...over })], until: T + 100_000 });

describe("killRecordedTrees: POSIX groups (seams)", () => {
  it("L5: a live group whose leader has the recorded start ticks is SIGKILLed and seen gone", async () => {
    const p = posix({ groups: [500], stats: { 500: statOf(500, 500, 4242) } });
    expect((await killRecordedTrees(pinput([proot(500)]), p.deps)).groups).toEqual([{ serverAlive: false, killed: [500], alive: [] }]);
    expect(p.sent).toEqual(["SIGKILL -500"]);
  });

  it("L5: other start ticks are a reused group id, never signalled; a gone group is nothing", async () => {
    const p = posix({ groups: [600], stats: { 600: statOf(600, 600, 4243) } });
    expect((await killRecordedTrees(pinput([proot(500), proot(600)]), p.deps)).groups).toEqual([{ serverAlive: false, killed: [], alive: [] }]);
    expect(p.sent).toEqual([]);
  });

  it("L5: a root whose start ticks were not recorded cannot be confirmed: reported, not signalled", async () => {
    const p = posix({ groups: [650], stats: { 650: statOf(650, 650, 4242) } });
    expect((await killRecordedTrees(pinput([proot(650, null)]), p.deps)).groups).toEqual([{
      serverAlive: false, killed: [], alive: [650], reason: "process group 650 cannot be confirmed: its start was not recorded",
    }]);
    expect(p.sent).toEqual([]);
  });

  it("a group whose leader exited cannot be attributed: reported, not signalled", async () => {
    const p = posix({ groups: [700] });
    expect((await killRecordedTrees(pinput([proot(700)]), p.deps)).groups).toEqual([{
      serverAlive: false, killed: [], alive: [700], reason: "the leader of process group 700 exited; its remaining members cannot be attributed",
    }]);
  });

  it("without /proc (macOS) a live group cannot be confirmed; EPERM counts as alive", async () => {
    const p = posix({ groups: [], noProc: true, eperm: [800] });
    expect((await killRecordedTrees(pinput([proot(800)]), p.deps)).groups).toEqual([{
      serverAlive: false, killed: [], alive: [800], reason: "process group 800 cannot be confirmed: /proc is unavailable",
    }]);
  });

  it("a process that does not lead its group as recorded, and a group that survives SIGKILL, are reported", async () => {
    const p = posix({ groups: [900, 901], survivors: [901], stats: { 900: statOf(900, 42, 4242), 901: statOf(901, 901, 4242) } });
    expect((await killRecordedTrees(pinput([proot(900), proot(901)]), p.deps)).groups).toEqual([{
      serverAlive: false, killed: [], alive: [900, 901],
      reason: "process 900 does not lead its process group as recorded; process group 901 survived SIGKILL",
    }]);
    expect(p.sent).toEqual(["SIGKILL -901"]);
  });

  it("L8: a live server pid with its recorded start ticks is a live server; other ticks are a reused pid (dead)", async () => {
    const live = posix({ groups: [500], stats: { 77: statOf(77, 77, 99), 500: statOf(500, 500, 4242) } });
    expect((await killRecordedTrees(pinput([proot(500)], { serverPidLive: true, serverStartTicks: 99 }), live.deps)).groups)
      .toEqual([{ serverAlive: true, killed: [], alive: [] }]);
    expect(live.sent).toEqual([]);
    const reused = posix({ groups: [500], stats: { 77: statOf(77, 77, 98), 500: statOf(500, 500, 4242) } });
    expect((await killRecordedTrees(pinput([proot(500)], { serverPidLive: true, serverStartTicks: 99 }), reused.deps)).groups)
      .toEqual([{ serverAlive: false, killed: [500], alive: [] }]);
    // Without recorded ticks a live pid stays a live server (never killed on a guess).
    const unknown = posix({ groups: [500], stats: { 77: statOf(77, 77, 98), 500: statOf(500, 500, 4242) } });
    expect((await killRecordedTrees(pinput([proot(500)], { serverPidLive: true, serverStartTicks: null }), unknown.deps)).groups)
      .toEqual([{ serverAlive: true, killed: [], alive: [] }]);
  });

  it("M2: an aborted sweep confirms nothing it did not reach", async () => {
    const p = posix({ groups: [500], stats: { 500: statOf(500, 500, 4242) } });
    const controller = new AbortController();
    controller.abort();
    expect((await killRecordedTrees({ ...pinput([proot(500)]), signal: controller.signal }, p.deps)).groups).toEqual([{
      serverAlive: false, killed: [], alive: [500], reason: "the sweep did not finish (aborted)",
    }]);
    expect(p.sent).toEqual([]);
  });
});
