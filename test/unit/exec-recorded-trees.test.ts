import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn as spawnChild, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KILL_GRACE_MS,
  RECORDED_ROOT_SPAWN_MS,
  deadSweepFunctionsForTests,
  killRecordedTrees,
  orphanSweepFunctionsForTests,
  parsePsStart,
  processStart,
  readPsStart,
  runArgv,
  runPs,
  runPsAsync,
  runShell,
  setSweeperExecutableForTests,
  type PsExecFile,
  type PsSpawn,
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
    // #256 L2: on Windows the settle waits for the tree kill's report, which can follow the run's (its follow-up rounds).
    for (const end = Date.now() + 15_000; h.events.length < 3 && Date.now() < end;) await new Promise((done) => setTimeout(done, 50));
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

describe("#246: the orphan sweeper's script (armSweeper), every OS", () => {
  const { functions, snapshot } = orphanSweepFunctionsForTests();
  const script = `${functions}; ${snapshot}`;
  /** The text of PowerShell function `name` in `text`, up to `next` (the statement after it). */
  const fn = (text: string, name: string, next: string): string => {
    const at = text.indexOf(`function ${name}(`);
    return at < 0 ? "" : text.slice(at, text.indexOf(next, at));
  };

  it("runs no native command (no taskkill /T), so no stderr line can turn into a terminating error under 'Stop'", () => {
    expect(script).not.toMatch(/taskkill/i);
    expect(script).not.toMatch(/\.exe\b/i);
    expect(script).not.toMatch(/(?:^|[;{(]\s*)&\s/);
    expect(script).not.toContain("*>");
    // #246: DMTF times with their own UTC offset (WMI), never CIM's local [datetime].
    expect(script).not.toContain("Get-CimInstance");
    expect(script.startsWith("$ErrorActionPreference = 'Stop'; ")).toBe(true);
    expect(script.match(/\$ErrorActionPreference/g)).toHaveLength(1);
  });

  it("shares Ms (DMTF, its own offset) and Pin with the dead-tree sweep, text for text", () => {
    const dead = deadSweepFunctionsForTests();
    const ms = fn(dead, "Ms", "; function Norm(");
    const pin = fn(dead, "Pin", "; function Tree(");
    expect(ms).toContain("[+-]\\d{3}");
    expect(pin).toContain("catch [ArgumentException] { return 'gone' }");
    expect(fn(script, "Ms", "; function Pin(")).toBe(ms);
    expect(fn(script, "Pin", "; function Roots(")).toBe(pin);
  });

  it("pins each process against its own creation time, admits a child only after its parent, ends through handles, one root at a time", () => {
    const roots = fn(script, "Roots", "; function EndRoot(");
    expect(roots).toContain("Get-WmiObject -Class Win32_Process -Filter ('ParentProcessId=' + $ppid) -Property ProcessId,CreationDate");
    expect(roots).toContain("Pin $c.ProcessId ([Math]::Max([long]$from, $t - 1)) ([Math]::Min([long]$to, $t + 1)) $null");
    const endRoot = fn(script, "EndRoot", "; function Stop-Trees(");
    // Created strictly after its parent (whole milliseconds); earlier, the same millisecond or unknown: never reached.
    expect(endRoot).toContain("if ($pt -lt 0 -or $t -le $pt) { $left[$k] = $true; continue }");
    expect(endRoot).toContain("$r = Pin $k ($t - 1) ([Math]::Min($t + 1, $snap)) $snap");
    // Deepest first, each through its pinned handle; what they started since, by the same rule, in up to three rounds.
    expect(endRoot).toContain("for ($i = $pins.Count - 1; $i -ge 0; $i--) { try { $pins[$i].Kill(); $ended[$pins[$i].Id] = $true } catch { $null = $_ } }");
    expect(endRoot).toContain("for ($n = 0; $n -lt 3; $n++)");
    expect(endRoot).toContain("if ($pt -lt 0 -or $t -le $pt) { $left[$k] = $true; continue }; $r = Pin $k ([Math]::Max($pt, $t - 1)) ([Math]::Min($qs, $t + 1)) $qs");
    // A root that exited is never ended itself (only its tree is).
    expect(endRoot).toContain("$live = -not $p.HasExited");
    expect(endRoot).toContain("if ($live) { $null = $pins.Add($p) }");
    expect(script).toContain("function Stop-Trees($roots) { foreach ($p in $roots) { try { EndRoot $p } catch { try { [Console]::Out.WriteLine('incomplete ' + $p.Id + ' its sweep failed') } catch { $null = $_ } } } }");
    expect(snapshot).toContain("@(Get-WmiObject -Class Win32_Process -Property ProcessId,ParentProcessId,CreationDate)");
  });

  it("L2: reports a tree it could not see to its end: a failed snapshot or follow-up query, or one still growing after three rounds", () => {
    expect(snapshot).toContain("$snapError = $null; try {");
    expect(snapshot.endsWith("catch { $snapError = 'the process snapshot failed' }")).toBe(true);
    const endRoot = fn(script, "EndRoot", "; function Stop-Trees(");
    expect(endRoot).toContain("$why = $snapError; $done = $false;");
    expect(endRoot).toContain("catch { if ($null -eq $why) { $why = 'a follow-up query failed' }; break }");
    expect(endRoot).toContain("if ($new.Count -eq 0) { $done = $true; break }");
    expect(endRoot).toContain("if (-not $done -and $null -eq $why) { $why = 'still growing after three rounds' }; if ($null -ne $why) { [Console]::Out.WriteLine('incomplete ' + $p.Id + ' ' + $why) } }");
  });
});

describe("killRecordedTrees: the Windows sweep (stand-in sweeper, every OS)", () => {
  it("one sweeper and one process snapshot for every journal of the plan; caller texts as base64 only", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    await killRecordedTrees(input(), { platform: "win32" });
    expect(state.spawned).toBe(1);
    expect(state.args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    const script = scriptOf();
    // M2: one snapshot of every process, filtered in memory. #239: through WMI, whose CreationDate carries its UTC offset.
    expect(script).not.toContain("Get-CimInstance");
    expect(script).toContain("@(Get-WmiObject -Class Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine,ExecutablePath)");
    // #239: the only other query is EndTree's, of what the processes it pinned started since the snapshot (no command line).
    expect(script.match(/Get-WmiObject/g)).toHaveLength(2);
    expect(script.match(/-Filter/g)).toHaveLength(1);
    expect(script).toContain("@(Get-WmiObject -Class Win32_Process -Filter $f -Property ProcessId,ParentProcessId,CreationDate)");
    expect(script).toContain(`$slot = Text '${b64("C:\\slots\\p1\\slot-1")}'`);
    expect(script).toContain(`$slot = Text '${b64("C:\\slots\\p1\\slot-2")}'`);
    expect(script).toContain("LanguageMode -ne 'FullLanguage') { exit 3 }");
    expect(script).not.toContain('"');
    expect(script).not.toContain("slots\\p1");
    expect(script).not.toContain("npm test");
    // QA-G-9: never the host's cwd; #256 follow-up: nor a temp dir a waiting PowerShell would keep busy. LocalAppData;
    // without it (POSIX, where this stand-in runs too), a bare executable name falls back to the temp dir.
    expect(state.cwd).toBe(process.env.LOCALAPPDATA ?? process.env.SystemRoot ?? tmpdir());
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
    // In the script: past `until` a child is `after` (reported, never killed); past `seen` (or the root pid's current
    // holder) it is `after` only when it names the slot while the root's pid is free or its holder is newer (#239).
    expect(script).toContain("if ($t -ge 0) { $heldAt = $t; if ($t -lt $until) { $until = $t }; if ($t -lt $seen) { $seen = $t } }");
    expect(script).toContain("if ($t -lt $from) { continue }");
    expect(script).toContain("if ($t -gt $until) { Say ('after ' + $g + ' ' + $c.ProcessId); continue }; if ($t -gt $bound) { Say ('late ' ");
    // Without its last argument nothing past `until` is looked at (fail safe).
    expect(script).toContain("function Sweep($g, $id, $from, $rootTo, $bound, $until, $server, $cmd, $seen) { if ($null -eq $seen) { $seen = $until }; ");
  });

  it("#239: past the run's end, a child naming the slot is `after` while the root's pid is free or held by a newer process", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    // The dead server's last heartbeat precedes this process's start: `seen` is `until`.
    await killRecordedTrees(input({ groups: [group({ recordedUntilMs: T + 2000 }), group({ serverPid: 88, slotPath: "C:\\slots\\p1\\slot-2" })] }), { platform: "win32" });
    const script = scriptOf();
    expect(script).toContain(`Sweep 0 111 ${T - 50} ${T + RECORDED_ROOT_SPAWN_MS} ${T + 2000} ${T + 100_050} 77 '${b64("npm test")}' ${T + 100_050}`);
    const sweep = script.slice(script.indexOf("function Sweep("), script.indexOf("$snap = "));
    // No process holds the root's pid: every later child may be the root's (`$heldAt` stays the maximum). The holder that
    // is not the recorded root bounds it: a child created after that holder is the holder's, never reported.
    expect(sweep).toContain("$heldAt = [long]::MaxValue; $r = $byId[[int]$id]; ");
    expect(sweep).toContain("return }; if ($t -ge 0) { $heldAt = $t; if ($t -lt $until) { $until = $t }; if ($t -lt $seen) { $seen = $t } }");
    // L3: a holder created at an unknown time never switches the report off (`$heldAt` stays the maximum), and nothing at
    // or after $from is killed: `until`, `seen` and `bound` go below it, so every later child naming the slot is `after`.
    expect(sweep).toContain("} else { $until = [Math]::Min($until, $from - 1); $seen = [Math]::Min($seen, $from - 1) }; if ($bound -gt $until) { $bound = $until } }");
    expect(sweep).toContain("if ($t -gt $seen) { if ($t -lt $heldAt -and (Has $c.CommandLine $slot)) { Say ('after ' + $g + ' ' + $c.ProcessId) }; continue }; ");
    // N1: never the script-scope `$held` of `ServerHeld`.
    expect(sweep).not.toMatch(/\$held\b/);
    // Reported only: such a child never reaches EndTree.
    expect(sweep.indexOf("if ($t -gt $seen) {")).toBeLessThan(sweep.indexOf("EndTree $g $c.ProcessId"));
  });

  it("#239: a CreationDate is converted with the UTC offset its DMTF text carries, never through the local time zone", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    await killRecordedTrees(input(), { platform: "win32" });
    const ms = scriptOf().split("; function Norm(")[0]?.slice(scriptOf().indexOf("function Ms(")) ?? "";
    // The wall time as if UTC, plus the milliseconds (the first three of six digits: truncated), minus the offset.
    expect(ms).toContain("'^(\\d{14})\\.(\\d{3})\\d{3}([+-]\\d{3})$'");
    expect(ms).toContain("[DateTime]::ParseExact($Matches[1], 'yyyyMMddHHmmss', [Globalization.CultureInfo]::InvariantCulture)");
    expect(ms).toContain("([DateTimeOffset]::new($w, [TimeSpan]::Zero)).ToUnixTimeMilliseconds() + [long]$Matches[2] - 60000 * [long]$Matches[3]");
    // A [datetime] (a process's StartTime, Get-Date) goes through UTC; the local cast is gone.
    expect(ms).toContain("([DateTimeOffset]($d.ToUniversalTime())).ToUnixTimeMilliseconds()");
    expect(ms).not.toContain("([DateTimeOffset]$d)");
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

  it("L4: `gone` only for a process that no longer exists; #239: no taskkill, every kill through a pinned handle", async () => {
    standIn("process.stdout.write('group 0\\ngroup 1\\nswept\\n')");
    await killRecordedTrees(input(), { platform: "win32" });
    const script = scriptOf();
    expect(script).toContain("catch [ArgumentException] { return 'gone' }");
    expect(script).toMatch(/catch \{ try \{ \$null = \[Diagnostics\.Process\]::GetProcessById\(\[int\]\$id\); return 'alive' \}/);
    // #239 (P21-1): `taskkill /T` follows parent PIDs at kill time, reused ones too; the sweep never runs taskkill at all.
    expect(script).not.toMatch(/taskkill/i);
    const endTree = script.slice(script.indexOf("function EndTree("), script.indexOf("$conhost = "));
    // Re-review L4: everything runs under the script's 'Stop' (no native call is left whose stderr it would turn fatal),
    // so the preference never decides whether a failed lookup is `gone` or `alive`.
    expect(endTree).not.toContain("$ErrorActionPreference");
    expect(script.startsWith("$ErrorActionPreference = 'Stop'; ")).toBe(true);
    // The target, then each process of its snapshot tree, is pinned before anything is ended. L2: the target against its
    // window and its record's creation time (+-1 ms), which Sweep passes; each tree process against its own record
    // (+-1 ms), no later than the snapshot.
    expect(endTree).toContain("if ($known) { $lo = [Math]::Max([long]$from, [long]$at - 1); $hi = [Math]::Min([long]$to, [long]$at + 1) }; $p = Pin $id $lo $hi $snap; ");
    expect(script).toContain("EndTree $g $id $from ([Math]::Min($rootTo, $snap)) $t }");
    expect(script).toContain("EndTree $g $c.ProcessId $from $bound $t }");
    const pinned = endTree.indexOf("$p = Pin $id $lo $hi $snap");
    expect(endTree).toContain("foreach ($k in @(Tree $g $id $t0 $from $when $left)) { $w = $when[$k]; $q = Pin $k ($w - 1) ([Math]::Min($w + 1, $snap)) $snap; ");
    expect(endTree.indexOf("Tree $g $id $t0")).toBeGreaterThan(pinned);
    expect(endTree.indexOf("Tree $g $id $t0")).toBeLessThan(endTree.indexOf(".Kill()"));
    // L2: a start that disagrees with its record, by a process the snapshot (or query) saw, is `unattributed` (it parks).
    expect(script).toContain("if ($s -ge $from -and $s -le $to) { return $p }; if ($null -ne $seen -and $s -le $seen) { return 'unattributed' }; return 'gone' }");
    // Ended through the pinned handles, deepest first (the target, pinned first, last); a failed kill never aborts the rest.
    expect(endTree).toContain("for ($i = $pins.Count - 1; $i -ge 0; $i--) { try { $pins[$i].Kill() } catch { $null = $_ } }");
    // L1: each round first waits for every pinned process to exit (an exited process starts nothing more), then queries
    // what they started: a child created after its pinned parent is pinned against its record, no later than the query;
    // one not created after it (L4: the same millisecond too) is `unattributed` as in Tree. At most three rounds, else
    // (or when the query fails) not confirmed.
    expect(endTree).toContain("for ($n = 0; $n -lt 3; $n++) { foreach ($q in $pins) { $null = $q.WaitForExit(");
    const round = endTree.slice(endTree.indexOf("for ($n = 0;"));
    expect(round.indexOf("WaitForExit(")).toBeLessThan(round.indexOf("Get-WmiObject"));
    expect(endTree).toContain("if ($t -le $pt) { $left[$k] = $true; $s = $byId[$k]; if ($t -lt 0 -or $t -ge $from -or $null -eq $s -or (Has $s.CommandLine $slot)) { Say ('unattributed ' + $g + ' ' + $k) }; continue }; ");
    expect(endTree).toContain("$q = Pin $k ([Math]::Max($pt, $t - 1)) ([Math]::Min($qs, $t + 1)) $qs; ");
    expect(endTree).toContain("if ($p.HasExited -and -not $open) { Say ('killed ' + $g + ' ' + $p.Id) } else { Say ('alive ' + $g + ' ' + $p.Id) }");
    // The existing bound: 5 s of waiting for the whole tree.
    expect(endTree.match(/\$end = \[DateTime\]::UtcNow\.AddMilliseconds\(5000\)/g)).toHaveLength(1);
    // M1 + L4, Tree: only a child created after its parent is admitted; any other is `unattributed` (never killed),
    // unless it was created before `$from` and does not name the slot.
    expect(script).toContain("if ($pt -ge 0 -and $t -gt $pt) { $when[$k] = $t; $k; $todo.Enqueue($k); continue }; $left[$k] = $true; if ($t -lt 0 -or $t -ge $from -or (Has $c.CommandLine $slot)) { Say ('unattributed ' + $g + ' ' + $k) }");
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
    expect(script.indexOf("$snap = Ms (Get-Date)")).toBeLessThan(script.indexOf("@(Get-WmiObject -Class Win32_Process -Property"));
  });

  it("reads each group's result: killed, gone, late and unattributed processes; a live server's group is left alone", async () => {
    standIn("process.stdout.write('killed 0 333\\ngone 0 444\\nlate 0 555\\nunattributed 0 666\\nalive 0 777\\ngroup 0\\nserver-alive 1\\ngroup 1\\nswept\\n')");
    expect(await killRecordedTrees(input(), { platform: "win32" })).toEqual({ groups: [
      {
        serverAlive: false, killed: [333], alive: [777, 666, 555], late: [555],
        reason: "the kill of pid 777 could not be confirmed; pid 666 could not be attributed to a recorded tree (its command line does not name the slot, it was not created after its parent, or its start disagrees with the process snapshot), never killed; pid 555 was started after the recorded run could still start processes (a later owner of its pid?), never killed",
      },
      { serverAlive: true, killed: [], alive: [] },
    ] });
  });

  it("#239 (M1): an `unattributed` tree process parks its group even when the target was killed, listed once", async () => {
    // A killed target whose tree had a child not created after its parent, met again by a follow-up round.
    standIn("process.stdout.write('unattributed 0 666\\nunattributed 0 666\\nkilled 0 333\\ngroup 0\\ngroup 1\\nswept\\n')");
    const g = (await killRecordedTrees(input(), { platform: "win32" })).groups[0];
    expect(g).toEqual({
      serverAlive: false, killed: [333], alive: [666],
      reason: "pid 666 could not be attributed to a recorded tree (its command line does not name the slot, it was not created after its parent, or its start disagrees with the process snapshot), never killed",
    });
    // A sweep that stops after it keeps it too.
    standIn("process.stdout.write('unattributed 0 666\\nkilled 0 333\\n'); process.exit(1)");
    expect((await killRecordedTrees(input(), { platform: "win32" })).groups[0]?.alive).toEqual([111, 222, 666]);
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
      { serverAlive: false, killed: [111], alive: [222], reason: "the kill of pid 222 could not be confirmed" },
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

  it("without /proc (a Linux without procfs) a live group cannot be confirmed; EPERM counts as alive", async () => {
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

// ---- macOS (#192 PR4): the same L5 rule; the start comes from ps, as there is no /proc -------------------------------

/** `ps -o pgid= -o lstart=` output in the C locale and UTC (the day of the month is space-padded). */
const psLine = (pgrp: number, lstart: string): string => `${String(pgrp).padStart(6)} ${lstart}\n`;
const LSTART = "Sat Nov 28 22:57:03 2026";
/** LSTART in whole seconds since the epoch. */
const LSTART_S = Date.UTC(2026, 10, 28, 22, 57, 3) / 1000;

/** The POSIX seams on darwin: ps answers from `out` (null: no such process; an Error: ps could not run); /proc is absent. */
function mac(o: { groups: Iterable<number>; out?: Record<number, string | Error>; survivors?: Iterable<number> }) {
  const base = posix({ groups: o.groups, noProc: true, ...(o.survivors === undefined ? {} : { survivors: o.survivors }) });
  const asked: number[] = [];
  const procReads: string[] = [];
  const ps = (pid: number): string | null => {
    asked.push(pid);
    const out = o.out?.[pid];
    if (out instanceof Error) throw out;
    return out ?? null;
  };
  const readProc = (path: string): string => {
    procReads.push(path);
    return base.deps.readProc(path);
  };
  return { sent: base.sent, asked, procReads, deps: { ...base.deps, platform: "darwin" as const, readProc, ps } };
}

describe("#192 PR4: the macOS start reader (ps)", () => {
  it("parses a C-locale, UTC lstart into whole seconds since the epoch, with the process group", () => {
    expect(parsePsStart(psLine(4242, LSTART))).toEqual({ pgrp: 4242, ticks: LSTART_S });
    expect(parsePsStart("1 Mon Nov  2 01:02:03 2026")).toEqual({ pgrp: 1, ticks: Date.UTC(2026, 10, 2, 1, 2, 3) / 1000 });
    expect(Number.isInteger(parsePsStart(psLine(7, "Thu Jan  1 00:00:59 1970"))?.ticks)).toBe(true);
    for (const bad of ["", "4242", `x ${LSTART}`, "4242 Sat Foo 28 22:57:03 2026", `0 ${LSTART}`, `4242 ${LSTART} extra`,
      "4242 Sat Nov 28 22:57 2026", "4242 Sat Nov 28 22:57:03 26", `99999999999999999999 ${LSTART}`]) {
      expect(parsePsStart(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("runs /bin/ps for one pid in the C locale and UTC; status 1 with no output is no such process, anything else throws", () => {
    const calls: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv; timeout: number }> = [];
    const spawnPs = (reply: { status: number | null; stdout: string; error?: Error }): PsSpawn => (file, args, options) => {
      calls.push({ file, args, env: options.env, timeout: options.timeout });
      return reply;
    };
    expect(runPs(123, spawnPs({ status: 0, stdout: psLine(123, LSTART) }))).toBe(psLine(123, LSTART));
    expect(calls[0]).toEqual({ file: "/bin/ps", args: ["-o", "pgid=", "-o", "lstart=", "-p", "123"], env: { LC_ALL: "C", TZ: "UTC0" }, timeout: 2000 });
    expect(runPs(123, spawnPs({ status: 1, stdout: " \n" }))).toBeNull();
    expect(() => runPs(123, spawnPs({ status: 1, stdout: "garbage" }))).toThrow("/bin/ps exited with status 1");
    expect(() => runPs(123, spawnPs({ status: 2, stdout: "" }))).toThrow("/bin/ps exited with status 2");
    expect(() => runPs(123, spawnPs({ status: null, stdout: "" }))).toThrow("/bin/ps exited with status null");
    const enoent = Object.assign(new Error("spawnSync /bin/ps ENOENT"), { code: "ENOENT" });
    expect(() => runPs(123, spawnPs({ status: null, stdout: "", error: enoent }))).toThrow(enoent);
  });

  it("readPsStart never throws; processStart reads ps on darwin, /proc on Linux and nothing on win32", () => {
    const boom = (): string => { throw new Error("ps down"); };
    expect(readPsStart(boom, 5)).toBeNull();
    expect(readPsStart(() => null, 5)).toBeNull();
    expect(readPsStart(() => "garbage", 5)).toBeNull();
    const ps = vi.fn((pid: number) => psLine(pid, LSTART));
    const readProc = vi.fn((path: string) => (path === "/proc/9/stat" ? statOf(9, 9, 4242) : boom()));
    expect(processStart(9, { platform: "darwin", readProc, ps })).toEqual({ pgrp: 9, ticks: LSTART_S });
    expect(readProc).not.toHaveBeenCalled();
    expect(processStart(9, { platform: "linux", readProc, ps })).toEqual({ pgrp: 9, ticks: 4242 });
    expect(ps).toHaveBeenCalledTimes(1);
    expect(processStart(9, { platform: "win32", readProc, ps })).toBeNull();
    expect(ps).toHaveBeenCalledTimes(1);
    expect(readProc).toHaveBeenCalledTimes(1);
  });
});

describe("#192 PR4: killRecordedTrees on macOS (ps seams)", () => {
  it("L5: a live group whose leader shows the recorded start is SIGKILLed; /proc is never read", async () => {
    const m = mac({ groups: [500], out: { 500: psLine(500, LSTART) } });
    expect((await killRecordedTrees(pinput([proot(500, LSTART_S)]), m.deps)).groups).toEqual([{ serverAlive: false, killed: [500], alive: [] }]);
    expect(m.sent).toEqual(["SIGKILL -500"]);
    expect(m.asked).toEqual([500]);
    expect(m.procReads).toEqual([]);
  });

  it("L5: another start (one second apart) is a reused group id, never signalled", async () => {
    const m = mac({ groups: [600], out: { 600: psLine(600, "Sat Nov 28 22:57:04 2026") } });
    expect((await killRecordedTrees(pinput([proot(600, LSTART_S)]), m.deps)).groups).toEqual([{ serverAlive: false, killed: [], alive: [] }]);
    expect(m.sent).toEqual([]);
  });

  it("fails closed: a leader that exited, ps that cannot run, ps that prints no start, an unrecorded start or a foreign leader", async () => {
    const m = mac({
      groups: [700, 710, 720, 730, 740],
      out: { 710: new Error("ENOENT"), 720: "garbage\n", 730: psLine(730, LSTART), 740: psLine(42, LSTART) },
    });
    const roots = [proot(700, LSTART_S), proot(710, LSTART_S), proot(720, LSTART_S), proot(730, null), proot(740, LSTART_S)];
    expect((await killRecordedTrees(pinput(roots), m.deps)).groups).toEqual([{
      serverAlive: false, killed: [], alive: [700, 710, 720, 730, 740],
      reason: [
        "the leader of process group 700 exited; its remaining members cannot be attributed",
        "process group 710 cannot be confirmed: ps could not be run",
        "process group 720 cannot be confirmed: ps printed no start for its leader",
        "process group 730 cannot be confirmed: its start was not recorded",
        "process 740 does not lead its process group as recorded",
      ].join("; "),
    }]);
    expect(m.sent).toEqual([]);
  });

  it("L8: a live server pid with its recorded ps start is a live server; another start is a reused pid (dead)", async () => {
    const live = mac({ groups: [500], out: { 77: psLine(77, LSTART), 500: psLine(500, LSTART) } });
    expect((await killRecordedTrees(pinput([proot(500, LSTART_S)], { serverPidLive: true, serverStartTicks: LSTART_S }), live.deps)).groups)
      .toEqual([{ serverAlive: true, killed: [], alive: [] }]);
    expect(live.sent).toEqual([]);
    const reused = mac({ groups: [500], out: { 77: psLine(77, "Sat Nov 28 23:00:00 2026"), 500: psLine(500, LSTART) } });
    expect((await killRecordedTrees(pinput([proot(500, LSTART_S)], { serverPidLive: true, serverStartTicks: LSTART_S }), reused.deps)).groups)
      .toEqual([{ serverAlive: false, killed: [500], alive: [] }]);
  });

  it("L3: a live server pid ps cannot tell parks the group; one ps knows no process of is a dead server", async () => {
    const live = { serverPidLive: true, serverStartTicks: LSTART_S };
    for (const out of [new Error("ps timed out"), "garbage\n"]) {
      const m = mac({ groups: [500], out: { 77: out, 500: psLine(500, LSTART) } });
      expect((await killRecordedTrees(pinput([proot(500, LSTART_S), proot(501, LSTART_S)], live), m.deps)).groups).toEqual([{
        serverAlive: false, killed: [], alive: [500, 501],
        reason: "the process holding the server's pid 77 cannot be confirmed: ps could not tell its start",
      }]);
      expect(m.asked).toEqual([77]);
      expect(m.sent).toEqual([]);
    }
    // ps knows no process 77 (it exited after the liveness probe): the server is dead, its group is swept.
    const gone = mac({ groups: [500], out: { 500: psLine(500, LSTART) } });
    expect((await killRecordedTrees(pinput([proot(500, LSTART_S)], live), gone.deps)).groups).toEqual([{ serverAlive: false, killed: [500], alive: [] }]);
    // Without a recorded server start, a pid ps shows is still taken for the live server (never killed on a guess).
    const unrecorded = mac({ groups: [500], out: { 77: psLine(77, LSTART), 500: psLine(500, LSTART) } });
    expect((await killRecordedTrees(pinput([proot(500, LSTART_S)], { serverPidLive: true, serverStartTicks: null }), unrecorded.deps)).groups)
      .toEqual([{ serverAlive: true, killed: [], alive: [] }]);
  });

  it("M1: a start before the recorded one is no reused id: a leader parks, a server pid parks its group", async () => {
    const earlier = "Sat Nov 28 22:57:02 2026"; // one second before LSTART
    const leader = mac({ groups: [600], out: { 600: psLine(600, earlier) } });
    expect((await killRecordedTrees(pinput([proot(600, LSTART_S)]), leader.deps)).groups).toEqual([{
      serverAlive: false, killed: [], alive: [600], reason: "process group 600 cannot be confirmed: its leader started before the recorded start",
    }]);
    expect(leader.sent).toEqual([]);
    const server = mac({ groups: [600], out: { 77: psLine(77, earlier), 600: psLine(600, LSTART) } });
    expect((await killRecordedTrees(pinput([proot(600, LSTART_S)], { serverPidLive: true, serverStartTicks: LSTART_S }), server.deps)).groups).toEqual([{
      serverAlive: false, killed: [], alive: [600], reason: "the process holding the server's pid 77 cannot be confirmed: it started before the recorded server",
    }]);
    expect(server.sent).toEqual([]);
    // Linux keeps its rule (start ticks restart at a reboot): other ticks, earlier or later, are a reused id.
    const linux = posix({ groups: [600], stats: { 600: statOf(600, 600, 4241) } });
    expect((await killRecordedTrees(pinput([proot(600, 4242)]), linux.deps)).groups).toEqual([{ serverAlive: false, killed: [], alive: [] }]);
  });

  it("L4: the sweep's default ps runs asynchronously (execFile): status 1 with no output is no such process", async () => {
    const calls: Array<{ file: string; args: readonly string[]; env: NodeJS.ProcessEnv; timeout: number }> = [];
    const execPs = (error: (Error & { code?: unknown }) | null, stdout: string): PsExecFile => (file, args, options, callback) => {
      calls.push({ file, args, env: options.env, timeout: options.timeout });
      setImmediate(() => callback(error, stdout));
      return undefined;
    };
    await expect(runPsAsync(321, execPs(null, psLine(321, LSTART)))).resolves.toBe(psLine(321, LSTART));
    expect(calls[0]).toEqual({ file: "/bin/ps", args: ["-o", "pgid=", "-o", "lstart=", "-p", "321"], env: { LC_ALL: "C", TZ: "UTC0" }, timeout: 2000 });
    await expect(runPsAsync(321, execPs(Object.assign(new Error("exit 1"), { code: 1 }), "\n"))).resolves.toBeNull();
    const failures = [
      Object.assign(new Error("exit 1"), { code: 1 }), // status 1 with output: not "no such process"
      Object.assign(new Error("spawn /bin/ps ENOENT"), { code: "ENOENT" }),
      Object.assign(new Error("timed out"), { code: null, killed: true, signal: "SIGTERM" }),
    ];
    for (const [i, error] of failures.entries()) {
      await expect(runPsAsync(321, execPs(error, i === 0 ? "garbage" : ""))).rejects.toBe(error);
    }
  });
});

// ---- POSIX, real processes: the start a journal records identifies the group for the sweep (L5) ----------------------
// Linux reads /proc, macOS runs ps (no /proc there); the ps reader is also run on Linux, where procps prints the same
// lstart shape. Starts compare in whole seconds (ps) or clock ticks (/proc), never as wall-clock milliseconds.

describe.runIf(!isWin)("#192 PR4: the recorded start against a real process group (POSIX)", () => {
  async function leader(): Promise<ChildProcess & { pid: number }> {
    const child = spawnChild(node, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    return child as ChildProcess & { pid: number };
  }
  async function ended(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
    child.kill("SIGKILL");
    await exit;
  }
  const realProc = (path: string): string => readFileSync(path, "utf8");

  it("ps reads a live leader's group and start alike twice, in whole seconds near now; a reaped pid reads null", async () => {
    const child = await leader();
    try {
      const first = readPsStart(runPs, child.pid);
      expect(first?.pgrp).toBe(child.pid);
      expect(Number.isInteger(first?.ticks)).toBe(true);
      expect(Math.abs((first?.ticks ?? 0) - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(120);
      expect(readPsStart(runPs, child.pid)).toEqual(first);
    } finally {
      await ended(child);
    }
    expect(readPsStart(runPs, child.pid)).toBeNull();
  });

  it("killRecordedTrees ends a dead server's group whose leader has the start processStart recorded, and leaves another start alone", async () => {
    const start = (pid: number) => processStart(pid, { platform: process.platform, readProc: realProc });
    const kept = await leader();
    const killed = await leader();
    try {
      const keptStart = start(kept.pid);
      const killedStart = start(killed.pid);
      expect(keptStart?.pgrp).toBe(kept.pid);
      expect(killedStart?.pgrp).toBe(killed.pid);
      const recorded = (child: { pid: number }, ticks: number): RecordedRoot =>
        root(child.pid, Date.now(), { pgid: child.pid, command: node, startTicks: ticks });
      const r = await killRecordedTrees({
        groups: [group({ serverPid: 2_147_483_646, roots: [recorded(killed, killedStart!.ticks), recorded(kept, keptStart!.ticks + 1)] })],
        until: Date.now(),
      });
      expect(r.groups).toEqual([{ serverAlive: false, killed: [killed.pid], alive: [] }]);
      expect(alive(killed.pid)).toBe(false);
      expect(alive(kept.pid)).toBe(true);
    } finally {
      await ended(kept);
      await ended(killed);
    }
  }, 30_000);
});

describe.runIf(process.platform === "darwin")("#192 PR4: macOS has no /proc; the journal's start comes from ps", () => {
  it("processStart of this process is its ps start, in whole seconds", () => {
    expect(() => readFileSync(`/proc/${process.pid}/stat`, "utf8")).toThrow();
    const self = processStart(process.pid, { platform: "darwin", readProc: (path) => readFileSync(path, "utf8") });
    expect(self).toEqual(readPsStart(runPs, process.pid));
    expect(Number.isInteger(self?.ticks)).toBe(true);
    // The process started before now and at most the uptime of this test process ago (plus a second of rounding).
    const now = Math.floor(Date.now() / 1000);
    expect(self!.ticks).toBeLessThanOrEqual(now);
    expect(self!.ticks).toBeGreaterThanOrEqual(now - Math.ceil(process.uptime()) - 1);
  });

  // M1: the sweep takes another start for a reused group id, so the start a journal records must stay the leader's own:
  // across an exec (the shell becomes sleep in place) and across the seconds the clock moves on.
  it("a leader's ps start survives its exec and two seconds, and the sweep kills its group by it", async () => {
    const child = spawnChild("/bin/sh", ["-c", "sleep 1.5; exec /bin/sleep 30"], { detached: true, stdio: "ignore" });
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    const pid = child.pid!;
    const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
    try {
      const recorded = processStart(pid, { platform: "darwin", readProc: (path) => readFileSync(path, "utf8") });
      expect(recorded?.pgrp).toBe(pid);
      expect(Number.isInteger(recorded?.ticks)).toBe(true);
      await new Promise<void>((resolve) => { setTimeout(resolve, 2000); });
      // The shell has exec'd /bin/sleep by now: the same process, the same start (whole seconds).
      expect(readPsStart(runPs, pid)).toEqual(recorded);
      const r = await killRecordedTrees({
        groups: [group({ serverPid: 2_147_483_646, roots: [root(pid, Date.now(), { pgid: pid, command: "/bin/sh", startTicks: recorded!.ticks })] })],
        until: Date.now(),
      });
      expect(r.groups).toEqual([{ serverAlive: false, killed: [pid], alive: [] }]);
      await exited;
      expect(alive(pid)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 30_000);
});
