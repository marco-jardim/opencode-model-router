import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { processIdentity } from "../../src/executor/process-identity";
import { createVerifyTrees, VERIFY_TREES_DIRNAME } from "../../src/executor/verify-trees";
import {
  SWEEP_TIMEOUT_MS, deadSweepFunctionsForTests, endLiveTrees, killRecordedTrees, liveRoot, liveTreeKillScriptForTests, orphanSweepFunctionsForTests,
  setTreeKillSnapshotForTests, type LiveRoot, type LiveTreeKill,
} from "../../src/verify/exec";
import { killOwned, ownedPid, ownedPidFile, type OwnedPid } from "../helpers/owned-process";
import { psCwd } from "../helpers/ps-cwd";
import { claimAsChild } from "../helpers/reused-parent";
import { removeDirWhenReleased } from "../helpers/remove-dir";

// #189 R2-pre-2, Windows end to end with real processes and the real PowerShell sweep.
// 1. A node "server" (test/fixtures/exec/host.mjs server-tree) runs two shell commands through exec.ts and records their
//    roots; each `cmd /c` starts a node grandchild. The server is killed the way a signal kills it (no exit hook:
//    taskkill /F without /T), so libuv's kill-on-close job ends the two cmd.exe roots and leaves the grandchildren
//    running. The sweep of a new process kills the grandchild whose command line names the slot; the other one cannot be
//    attributed to the slot and is reported, never killed.
// 2. M1: a short-lived launcher that got a dead root's PID leaves a long-lived child naming the slot: created after the
//    recorded run's deadline, it is reported, never killed.
// 3. A recorded root still running is killed only when its creation time, parent and command line prove it.
// 4. Re-review 1: a dead root's child created after the dead server's last heartbeat (its journal's mtime) is reported.
// 5. Re-review 2: a process created after the current holder of the server's pid is never matched as a recorded root.
// 6. Re-review 3 and L4, through the sweep's own PowerShell functions with a stubbed snapshot: a root is pinned only when
//    the process holding its pid was created before the snapshot; `Pin` runs under the script's 'Stop' preference.
// 7. #229: a live server pid is judged by its holder's creation against the recorded roots' starts (never the
//    uptime-derived start); a slot recorded through a junction is matched as the pool's path; a dead root's child
//    created after this process started is reported, never killed.
// 8. #239: a tree is the snapshot's descendants each created at or after its parent (no `taskkill /T`), so a process
//    older than the root whose pid it names as its parent survives; what the tree started since the snapshot is ended
//    too; a child naming the slot of a dead root that outlived its server is reported past the run's end; a DMTF
//    CreationDate is converted with its own UTC offset.
// 9. #246: the orphan sweeper of a live run (exec.ts armSweeper) ends its roots' trees the same way: a process older than
//    a root whose pid it names as its parent survives, a root that exited has only its tree ended, what a root started
//    since the snapshot is ended too, and one root's failure never stops the next root; a tree not seen to its end (a
//    failed snapshot or query, a tree still growing) is reported `incomplete`.
// 10. #256: the tree kill of a live process (exec.ts `endLiveTrees`: a verification's timeout, abort and exit hook, the
//    snapshot's git, router_git and router_run) ends it the same way, through the same functions and snapshot, with no
//    cmdlet: a process older than a tree member whose pid the snapshot names as its parent survives, and a root whose pid
//    a process created outside its window holds is never killed.

const isWin = process.platform === "win32";
const HOST = fileURLToPath(new URL("../fixtures/exec/host.mjs", import.meta.url));
const SYSTEM32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const TASKKILL = join(SYSTEM32, "taskkill.exe");
const POWERSHELL = join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe");
const PLAN = "p-20261128-abcdef";
const HOLD = "require('node:fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);";
/** Starts HOLD detached in argv[2]'s directory (its own pid file argv[3]), then exits once it runs. */
const LAUNCH = [
  "const { spawn } = require('node:child_process');",
  "const fs = require('node:fs');",
  "spawn(process.execPath, [process.argv[2], process.argv[3]], { detached: true, stdio: 'ignore' }).unref();",
  "const t = setInterval(() => { if (fs.existsSync(process.argv[3])) { clearInterval(t); process.exit(0); } }, 20);",
].join("\n");
/** A "server": starts HOLD detached (so it outlives the server) for each (script, pid file) pair, prints the roots, stays. */
const SERVER = [
  "const { spawn } = require('node:child_process');",
  "const roots = [];",
  "for (let i = 2; i + 1 < process.argv.length; i += 2) {",
  "  const startedAtMs = Date.now();",
  "  const c = spawn(process.execPath, [process.argv[i], process.argv[i + 1]], { detached: true, stdio: 'ignore' });",
  "  c.unref();",
  "  roots.push({ pid: c.pid, startedAtMs });",
  "}",
  "process.stdout.write(JSON.stringify(roots) + '\\n');",
  "setInterval(() => {}, 1000);",
].join("\n");
/** A process that, 1 s after it started, starts HOLD (argv[2], pid file argv[3]) detached, prints its pid and stays. */
const HOLDER = [
  "const { spawn } = require('node:child_process');",
  "setTimeout(() => {",
  "  const c = spawn(process.execPath, [process.argv[2], process.argv[3]], { detached: true, stdio: 'ignore' });",
  "  c.unref();",
  "  process.stdout.write(JSON.stringify({ pid: c.pid }) + '\\n');",
  "}, 1000);",
  "setInterval(() => {}, 1000);",
].join("\n");
/**
 * #229: a live "server" that, 500 ms after it started, runs argv[2..] as a root (LAUNCH: it leaves a child naming the slot
 * and exits, as a cmd.exe root whose checks still run), prints the root once it exited, and stays.
 */
const LIVE_SERVER = [
  "const { spawn } = require('node:child_process');",
  "setTimeout(() => {",
  "  const startedAtMs = Date.now();",
  "  const c = spawn(process.execPath, process.argv.slice(2), { stdio: 'ignore' });",
  "  c.on('exit', () => process.stdout.write(JSON.stringify({ pid: c.pid, startedAtMs }) + '\\n'));",
  "}, 500);",
  "setInterval(() => {}, 1000);",
].join("\n");

const dirs: string[] = [];
/** Processes this file spawned itself: ended through their handles, never by pid. */
const children: ChildProcess[] = [];
/**
 * Processes a test knows only by pid (grandchildren, detached roots). Most were ended by the sweep under test, and
 * Windows reuses a freed pid at once for another worker's process (a `git` of executor-slots-git): each is ended only
 * once its creation time and command line (the test's mkdtemp root) prove it is still the test's (helpers/owned-process).
 */
const owned: OwnedPid[] = [];

afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill();
  // A test that failed or timed out before it recorded its detached HOLDs (or whose sweep under test missed one) would leave
  // them running past the file: every HOLD writes its own pid file first thing, so each one found is ended too, through the
  // same identity check (created no later than its pid file, command line naming the test's directory).
  await killOwned([...owned.splice(0), ...dirs.flatMap(holdPidFiles)]);
  for (const d of dirs.splice(0)) await removeDirWhenReleased(d);
}, 120_000); // the verifying PowerShell's own bound (KILL_OWNED_TIMEOUT_MS, 60 s), then each removal's 8 s

/** The pid files under a test's directory `dir` (only HOLD writes them, with its own pid), as processes naming `dir`. */
function holdPidFiles(dir: string): OwnedPid[] {
  let names: string[];
  try {
    names = readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.filter((name) => name.endsWith(".pid"))
    .map((name) => ownedPidFile(join(dir, name), dir))
    .filter((record): record is OwnedPid => record !== undefined);
}

/** Records processes the test knows only by pid, seen now: their command lines name `l.root`. */
function own(l: { root: string }, ...ids: number[]): void {
  for (const pid of ids) owned.push(ownedPid(pid, l.root));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(check: () => boolean, limitMs = 20_000): Promise<boolean> {
  for (const end = Date.now() + limitMs; ;) {
    if (check()) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A plan's slots directory with slot-1 in it (the pool's layout), plus an unrelated directory; both hold HOLD. */
function layout() {
  const root = mkdtempSync(join(tmpdir(), "omr-vt-"));
  dirs.push(root);
  const slotsDir = join(root, "slots");
  const slot = join(slotsDir, "slot-1");
  const other = join(root, "other");
  for (const d of [slot, other]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "hold.cjs"), HOLD);
  }
  writeFileSync(join(root, "launch.cjs"), LAUNCH);
  writeFileSync(join(root, "server.cjs"), SERVER);
  writeFileSync(join(root, "holder.cjs"), HOLDER);
  writeFileSync(join(root, "live-server.cjs"), LIVE_SERVER);
  return { root, slotsDir, slot, other, home: join(root, "home") };
}

/** HOLD started by this test in `dir` (pid file `<name>.pid`), once it runs. */
async function hold(dir: string, name: string): Promise<{ pid: number; startedAtMs: number }> {
  const startedAtMs = Date.now();
  const child = spawn(process.execPath, [join(dir, "hold.cjs"), join(dir, `${name}.pid`)], { stdio: "ignore", windowsHide: true });
  children.push(child);
  const pid = child.pid ?? 0;
  expect(await waitFor(() => existsSync(join(dir, `${name}.pid`)))).toBe(true);
  return { pid, startedAtMs };
}

/**
 * The sweep's own PowerShell functions (exec.ts), then `body`; its output lines. Every PowerShell this file starts
 * itself runs in psCwd (helpers/ps-cwd), the cwd exec.ts gives its own (helperCwd): never the project nor a temp dir, and
 * under the home guard the only one where a cmdlet finds PowerShell 5.1's warm module analysis cache.
 */
function sweepFunctions(body: string): string[] {
  const out = execFileSync(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${deadSweepFunctionsForTests()}; ${body}`], {
    cwd: psCwd(), encoding: "utf8", windowsHide: true, timeout: 60_000,
  });
  return out.split(/\r?\n/).filter((line) => line !== "");
}

/** #246: the orphan sweeper's own PowerShell functions (exec.ts armSweeper), then `body`; its output lines. */
function orphanSweep(body: string): string[] {
  const out = execFileSync(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${orphanSweepFunctionsForTests().functions}; ${body}`], {
    cwd: psCwd(), encoding: "utf8", windowsHide: true, timeout: 60_000,
  });
  return out.split(/\r?\n/).filter((line) => line !== "");
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

function firstLine(child: ChildProcess, limitMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`no line from the server within ${limitMs} ms; stderr: ${err}`)), limitMs);
    child.stderr?.on("data", (s: Buffer) => { err += s.toString(); });
    child.stdout?.on("data", (s: Buffer) => {
      out += s.toString();
      const cut = out.indexOf("\n");
      if (cut < 0) return;
      clearTimeout(timer);
      resolve(out.slice(0, cut));
    });
  });
}

/** A pid no process holds (a node that ran and exited), recorded as the dead server. */
async function deadPid(): Promise<number> {
  const c = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true });
  const pid = c.pid ?? 0;
  await new Promise((r) => c.on("exit", r));
  expect(await waitFor(() => !alive(pid))).toBe(true);
  return pid;
}

interface ServerRoot { pid: number; startedAtMs: number; pgid: number | null; deadlineMs: number | null; command: string }

/**
 * Load: the first test's sweep, measured on 2026-11-29 at --maxWorkers=2 (with executor-slots-git and exec-branches, three
 * runs): 1.74 s, 1.51 s, 1.50 s. It was 32.4 s while every PowerShell start's first cmdlet rediscovered each module (~16 s
 * on a host with a long module path, doubled by the other worker's first PowerShell starting at the same moment); since
 * #260/#262 each one this suite starts finds the warm module analysis cache (helpers/ps-cwd). The test asserts
 * attribution, not the product's budget (VERIFY_TREE_SWEEP_MS, 60 s; executor-verify-trees.test.ts covers it), so its
 * sweep gets the slowest measurement with a 4x margin (7 s), never below 60 s: a fresh CI runner can still start the
 * file's first PowerShell with a cold cache (the 32.4 s case above), and only that first sweep pays it. `sweepMs` stays
 * in the failure message.
 */
const FIRST_SWEEP_BUDGET_MS = Math.max(4 * 1_740, 60_000);

describe.runIf(isWin)("#189 R2-pre-2: the restart sweep ends a dead server's verification tree (Windows, real PowerShell)", () => {
  it("kills the slot's grandchild left by a server killed without its exit hook, and leaves an unattributable one alone", async () => {
    const l = layout();
    const node = `"${process.execPath}"`;
    const inSlot = { pidFile: join(l.slot, "g0.pid"), command: `${node} "${join(l.slot, "hold.cjs")}" "${join(l.slot, "g0.pid")}"` };
    const decoy = { pidFile: join(l.other, "g1.pid"), command: `${node} "${join(l.other, "hold.cjs")}" "${join(l.other, "g1.pid")}"` };
    const serverStartedAtMs = Date.now();
    const host = spawn(process.execPath, [HOST, "server-tree", l.slot, inSlot.pidFile, inSlot.command, decoy.pidFile, decoy.command], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    children.push(host);
    const { server, roots } = JSON.parse(await firstLine(host)) as { server: number; roots: ServerRoot[] };
    const g0 = Number(readFileSync(inSlot.pidFile, "utf8"));
    const g1 = Number(readFileSync(decoy.pidFile, "utf8"));
    own(l, g0, g1);
    expect(roots.map((r) => r.command).sort()).toEqual([inSlot.command, decoy.command].sort());
    expect(roots.every((r) => r.deadlineMs === 600_000)).toBe(true);

    // The server dies by a "signal": no exit hook. The job ends the cmd.exe roots; the grandchildren break away.
    execFileSync(TASKKILL, ["/pid", String(server), "/F"], { windowsHide: true, stdio: "ignore" });
    expect(await waitFor(() => !alive(server))).toBe(true);
    expect(await waitFor(() => roots.every((r) => !alive(r.pid)))).toBe(true);
    expect(alive(g0)).toBe(true);
    expect(alive(g1)).toBe(true);

    // The journal as the dead server left it (both roots still recorded), then the sweep of the next process.
    const journal = createVerifyTrees({ home: l.home, self: { pid: server, hostname: hostname(), token: "dead-server" }, selfStartedAtMs: serverStartedAtMs, isAlive: () => true })
      .journal(PLAN, "T1", 1, { name: "slot-1", path: l.slot });
    for (const r of roots) journal.spawned({ pid: r.pid, startedAtMs: r.startedAtMs, pgid: r.pgid, deadlineMs: r.deadlineMs }, r.command);
    const sweepAt = Date.now();
    const sweep = await createVerifyTrees({ home: l.home, self: processIdentity(), selfStartedAtMs: Date.now(), isAlive: alive, sweepTimeoutMs: FIRST_SWEEP_BUDGET_MS })
      .sweep(PLAN, { slotsDir: l.slotsDir });
    const sweepMs = Date.now() - sweepAt;

    expect(sweep.killed, JSON.stringify({ sweep, sweepMs, g0, g1, roots })).toContain(g0);
    expect(await waitFor(() => !alive(g0), 10_000)).toBe(true);
    // Not attributable to the slot: reported (the runtime parks the slot's work), never killed.
    expect(alive(g1)).toBe(true);
    expect(sweep.killed).not.toContain(g1);
    expect(sweep.alive).toEqual([expect.objectContaining({ slot: "slot-1", taskId: "T1", n: 1, serverPid: server, pids: [g1] })]);
    expect(sweep.alive[0]?.reason).toContain(`pid ${g1} could not be attributed to a recorded tree (its command line does not name the slot`);
    // The test's own bounded waits besides the sweep (setup 30 s, two 20 s waits, the kill check 10 s) plus slack, so a
    // slow run fails inside a wait, with its message, not as a bare test timeout.
  }, FIRST_SWEEP_BUDGET_MS + 80_000 + 20_000);

  it("M1: a child naming the slot that a later owner of a dead root's pid started after the run's deadline is reported, never killed", async () => {
    const l = layout();
    const server = await deadPid();
    // A short-lived launcher (as `cmd /c code.cmd <slot>`) leaves a long-lived child in the slot, then exits.
    const launchedAt = Date.now();
    const launcher = spawn(process.execPath, [join(l.root, "launch.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "late.pid")], { stdio: "ignore", windowsHide: true });
    children.push(launcher);
    const launcherPid = launcher.pid ?? 0;
    await new Promise((r) => launcher.on("exit", r));
    const late = Number(readFileSync(join(l.slot, "late.pid"), "utf8"));
    own(l, late);
    expect(await waitFor(() => !alive(launcherPid))).toBe(true);
    expect(alive(late)).toBe(true);
    // The dead server's journal names the launcher's pid as a root it spawned 30 s earlier with a 1 s deadline: whatever
    // that root started was created before its deadline (plus the kill grace and taskkill slack), long before `late`.
    const journal = createVerifyTrees({ home: l.home, self: { pid: server, hostname: hostname(), token: "dead-server" }, selfStartedAtMs: launchedAt - 60_000, isAlive: () => true })
      .journal(PLAN, "T1", 1, { name: "slot-1", path: l.slot });
    journal.spawned({ pid: launcherPid, startedAtMs: launchedAt - 30_000, pgid: null, deadlineMs: 1000 }, "npm test");
    const sweep = await createVerifyTrees({ home: l.home, self: processIdentity(), selfStartedAtMs: Date.now(), isAlive: alive })
      .sweep(PLAN, { slotsDir: l.slotsDir });
    expect(sweep.killed, JSON.stringify({ sweep, late, launcherPid })).not.toContain(late);
    expect(alive(late)).toBe(true);
    expect(sweep.alive).toEqual([expect.objectContaining({ slot: "slot-1", taskId: "T1", pids: [late] })]);
    expect(sweep.alive[0]?.reason).toContain(`pid ${late} was started after the recorded run could still start processes`);
  }, SWEEP_TIMEOUT_MS + 60_000);

  it("a recorded root still running is killed only when its creation time, parent and command line prove it", async () => {
    const l = layout();
    // A "server" starts every root below (detached: they outlive it), then dies by a "signal" (no exit hook). Re-review 2:
    // not this process, which was created before the roots, so no root would be newer than the holder of its pid.
    const serverStartedAtMs = Date.now();
    const host = spawn(process.execPath, [
      join(l.root, "server.cjs"),
      join(l.slot, "hold.cjs"), join(l.slot, "a.pid"),
      join(l.other, "hold.cjs"), join(l.other, "b.pid"),
      join(l.slot, "hold.cjs"), join(l.slot, "c.pid"),
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    children.push(host);
    const [inSlot, unnamed, recycled] = JSON.parse(await firstLine(host)) as Array<{ pid: number; startedAtMs: number }>;
    if (inSlot === undefined || unnamed === undefined || recycled === undefined) throw new Error("the server started fewer roots");
    own(l, inSlot.pid, unnamed.pid, recycled.pid);
    expect(await waitFor(() => ["a", "b", "c"].every((n) => existsSync(join(n === "b" ? l.other : l.slot, `${n}.pid`))))).toBe(true);
    const server = host.pid ?? 0;
    execFileSync(TASKKILL, ["/pid", String(server), "/F"], { windowsHide: true, stdio: "ignore" });
    expect(await waitFor(() => !alive(server))).toBe(true);
    expect([inSlot, unnamed, recycled].every((p) => alive(p.pid))).toBe(true);
    const root = (p: { pid: number; startedAtMs: number }, command: string, shift = 0) =>
      ({ pid: p.pid, startedAtMs: p.startedAtMs - shift, pgid: null, command, deadlineMs: 60_000, exitedAtMs: null, startTicks: null });
    const r = await killRecordedTrees({
      until: Date.now(),
      groups: [{
        serverPid: server, serverStartedAtMs, serverStartTicks: null, serverPidLive: false, recordedUntilMs: null, serverPidHeldSinceMs: null,
        slotPath: l.slot,
        roots: [
          // Its command line names the slot (and the executable): proven, killed with its tree.
          root(inSlot, process.execPath),
          // Neither the recorded command nor the slot is on its command line: reported, never killed.
          root(unnamed, "a command it never ran"),
          // Recorded long before this process was created: another process holds the pid, so it is not looked at.
          root(recycled, process.execPath, 3_600_000),
        ],
      }],
    });
    const g = r.groups[0];
    expect(g?.killed, JSON.stringify(r)).toEqual([inSlot.pid]);
    expect(await waitFor(() => !alive(inSlot.pid), 10_000)).toBe(true);
    expect(g?.alive).toEqual([unnamed.pid]);
    expect(alive(unnamed.pid)).toBe(true);
    expect(alive(recycled.pid)).toBe(true);
  }, SWEEP_TIMEOUT_MS + 60_000);

  it("re-review 1: a dead root's child created after the dead server's last heartbeat is reported, never killed", async () => {
    const l = layout();
    const server = await deadPid();
    // Outside every recorded tree: it must survive both sweeps.
    const outside = await hold(l.other, "outside");
    // A short-lived launcher leaves a long-lived child naming the slot, then exits (as in M1).
    const launchedAt = Date.now();
    const launcher = spawn(process.execPath, [join(l.root, "launch.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "late.pid")], { stdio: "ignore", windowsHide: true });
    children.push(launcher);
    const launcherPid = launcher.pid ?? 0;
    await new Promise((r) => launcher.on("exit", r));
    const late = Number(readFileSync(join(l.slot, "late.pid"), "utf8"));
    own(l, late);
    expect(await waitFor(() => !alive(launcherPid))).toBe(true);
    // The dead server recorded the launcher's pid as a root 30 s earlier with a 10 min deadline (so the deadline does not
    // bound its children), and its journal's last heartbeat was 1 s later: it died long before `late` was created.
    const dying = createVerifyTrees({ home: l.home, self: { pid: server, hostname: hostname(), token: "dead-server" }, selfStartedAtMs: launchedAt - 60_000, isAlive: () => true });
    dying.journal(PLAN, "T1", 1, { name: "slot-1", path: l.slot }).spawned({ pid: launcherPid, startedAtMs: launchedAt - 30_000, pgid: null, deadlineMs: 600_000 }, "npm test");
    dying.dispose?.();
    const file = join(l.home, VERIFY_TREES_DIRNAME, PLAN, "T1#1.json");
    const lastBeat = new Date(launchedAt - 29_000);
    utimesSync(file, lastBeat, lastBeat);
    const sweep = await createVerifyTrees({ home: l.home, self: processIdentity(), selfStartedAtMs: Date.now(), isAlive: alive })
      .sweep(PLAN, { slotsDir: l.slotsDir });
    expect(sweep.killed, JSON.stringify({ sweep, late, launcherPid })).not.toContain(late);
    expect(alive(late)).toBe(true);
    expect(sweep.alive).toEqual([expect.objectContaining({ slot: "slot-1", taskId: "T1", pids: [late], late: [late] })]);
    expect(existsSync(file)).toBe(true);
    // Control: had the server's heartbeat lasted past `late`'s creation, the same child would be the run's, and ended.
    const now = new Date();
    utimesSync(file, now, now);
    const again = await createVerifyTrees({ home: l.home, self: processIdentity(), selfStartedAtMs: Date.now(), isAlive: alive })
      .sweep(PLAN, { slotsDir: l.slotsDir });
    expect(again.killed, JSON.stringify({ again, late })).toContain(late);
    expect(await waitFor(() => !alive(late), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 2 * SWEEP_TIMEOUT_MS + 60_000);

  it("re-review 2: a process created after the current holder of the server's pid is never matched as a recorded root", async () => {
    const l = layout();
    const heldAt = Date.now();
    // The holder of the dead server's pid starts `kid` 1 s later: `kid` names the slot, its parent is the server's pid, and
    // it was created within 10 s of the recorded root's start. Only the holder's creation time tells it is not that root.
    const holder = spawn(process.execPath, [join(l.root, "holder.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "kid.pid")], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    children.push(holder);
    const holderPid = holder.pid ?? 0;
    const { pid: kid } = JSON.parse(await firstLine(holder)) as { pid: number };
    own(l, kid);
    expect(await waitFor(() => existsSync(join(l.slot, "kid.pid")))).toBe(true);
    const input = () => ({
      until: Date.now(),
      groups: [{
        serverPid: holderPid, serverStartedAtMs: heldAt - 3_600_000, serverStartTicks: null, serverPidLive: false, recordedUntilMs: null,
        serverPidHeldSinceMs: null, slotPath: l.slot,
        roots: [{ pid: kid, startedAtMs: heldAt - 500, pgid: null, command: process.execPath, deadlineMs: 60_000, exitedAtMs: null, startTicks: null }],
      }],
    });
    const r = await killRecordedTrees(input());
    expect(r.groups[0], JSON.stringify({ r, kid, holderPid })).toEqual({ serverAlive: false, killed: [], alive: [] });
    expect(alive(kid)).toBe(true);
    expect(alive(holderPid)).toBe(true);
    // Control: once no process holds the server's pid, the same record proves `kid` (parent, window, slot): ended.
    execFileSync(TASKKILL, ["/pid", String(holderPid), "/F"], { windowsHide: true, stdio: "ignore" });
    expect(await waitFor(() => !alive(holderPid))).toBe(true);
    expect(alive(kid)).toBe(true);
    const again = await killRecordedTrees(input());
    expect(again.groups[0]?.killed, JSON.stringify({ again, kid })).toEqual([kid]);
    expect(await waitFor(() => !alive(kid), 10_000)).toBe(true);
  }, 2 * SWEEP_TIMEOUT_MS + 60_000);

  it("re-review 3: a root is pinned only when the process holding its pid was created before the snapshot", async () => {
    const l = layout();
    const p = await hold(l.slot, "p");
    const outside = await hold(l.other, "outside");
    // The (stubbed) snapshot saw a recorded root with p's pid, created 3 s before p (or, `real`, when p was), its parent
    // the dead server (999999, held by no process in the stub), naming the slot. `p` itself took the pid after the snapshot.
    const stub = (snap: number, real = false): string => [
      `$snap = ${snap}`,
      "$byId = @{}; $byParent = @{}",
      `$byId[${p.pid}] = New-Object PSObject -Property @{ ProcessId = ${p.pid}; ParentProcessId = 999999; CreationDate = ${real ? `(Get-Process -Id ${p.pid}).StartTime` : `[DateTimeOffset]::FromUnixTimeMilliseconds(${p.startedAtMs - 3000}).UtcDateTime`}; CommandLine = (Text '${b64(join(l.slot, "hold.cjs"))}'); ExecutablePath = $null }`,
      `$slot = Text '${b64(l.slot)}'`,
      `Sweep 0 ${p.pid} ${p.startedAtMs - 5000} ${p.startedAtMs + 5000} ${p.startedAtMs + 5000} ${p.startedAtMs + 60_000} 999999 '${b64("npm test")}' ${p.startedAtMs + 60_000}`,
    ].join("; ");
    expect(sweepFunctions(stub(p.startedAtMs - 2000))).toEqual([`gone 0 ${p.pid}`]);
    expect(alive(p.pid)).toBe(true);
    // #239 (L2): a snapshot taken after p's creation saw p itself, so a start that disagrees with its record is no time
    // conversion to trust: never pinned, it parks (`unattributed`).
    expect(sweepFunctions(stub(Date.now()))).toEqual([`unattributed 0 ${p.pid}`]);
    expect(alive(p.pid)).toBe(true);
    // Control: the same snapshot with p's own creation time pins it, and it is ended.
    expect(sweepFunctions(stub(Date.now(), true))).toEqual([`killed 0 ${p.pid}`]);
    expect(await waitFor(() => !alive(p.pid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("re-review L4: `Pin` runs under the script's 'Stop' preference, and EndTree never lowers it", () => {
    const pin = "function Pin($id, $from, $to) { Say ('preference ' + $ErrorActionPreference); return 'gone' }";
    expect(sweepFunctions(`${pin}; EndTree 0 1 0 1; Say ('after ' + $ErrorActionPreference)`)).toEqual(["preference Stop", "gone 0 1", "after Stop"]);
  }, 60_000);

  it("#229: a live server whose uptime-derived start is 10 s off keeps its tree; a later owner of its pid does not; one in between parks", async () => {
    const l = layout();
    const outside = await hold(l.other, "outside");
    // A live server whose root exited and left a child naming the slot: its verification is still in flight.
    const serverAt = Date.now();
    const server = spawn(process.execPath, [join(l.root, "live-server.cjs"), join(l.root, "launch.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "live.pid")], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    children.push(server);
    const serverPid = server.pid ?? 0;
    const liveRoot = JSON.parse(await firstLine(server)) as { pid: number; startedAtMs: number };
    const liveChild = Number(readFileSync(join(l.slot, "live.pid"), "utf8"));
    own(l, liveChild);
    // A dead server's root (exited) that left a child naming the slot, then a process created after it holds a server pid.
    const launchedAt = Date.now();
    const launcher = spawn(process.execPath, [join(l.root, "launch.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "orphan.pid")], { stdio: "ignore", windowsHide: true });
    children.push(launcher);
    const launcherPid = launcher.pid ?? 0;
    await new Promise((r) => launcher.on("exit", r));
    const orphan = Number(readFileSync(join(l.slot, "orphan.pid"), "utf8"));
    own(l, orphan);
    const holder = await hold(l.other, "holder");
    const early = await deadPid();
    const rec = (pid: number, startedAtMs: number) =>
      ({ pid, startedAtMs, pgid: null, command: "npm test", deadlineMs: 600_000, exitedAtMs: null, startTicks: null });
    const live = (pid: number, serverStartedAtMs: number, roots: ReturnType<typeof rec>[]) => ({
      serverPid: pid, serverStartedAtMs, serverStartTicks: null, serverPidLive: true, recordedUntilMs: null, serverPidHeldSinceMs: null,
      slotPath: l.slot, roots,
    });
    const r = await killRecordedTrees({
      until: Date.now(),
      groups: [
        // Created before its root: the live server, its recorded start 10 s after or before its creation.
        live(serverPid, serverAt + 10_000, [rec(liveRoot.pid, liveRoot.startedAtMs)]),
        live(serverPid, serverAt - 10_000, [rec(liveRoot.pid, liveRoot.startedAtMs)]),
        // The same holder between a root recorded before it and one after it (a clock step): not told apart, parked.
        live(serverPid, serverAt, [rec(early, serverAt - 5000), rec(liveRoot.pid, liveRoot.startedAtMs)]),
        // Created after every root, even with a recorded start matching its creation: a later owner of the pid.
        live(holder.pid, holder.startedAtMs, [rec(launcherPid, launchedAt)]),
      ],
    });
    const state = JSON.stringify({ r, serverPid, liveRoot, liveChild, holder, orphan, launcherPid });
    expect(r.groups[0], state).toEqual({ serverAlive: true, killed: [], alive: [] });
    expect(r.groups[1], state).toEqual({ serverAlive: true, killed: [], alive: [] });
    expect(r.groups[2], state).toEqual({ serverAlive: false, killed: [], alive: [early, liveRoot.pid], reason: expect.stringContaining(`server pid ${serverPid} `) });
    expect(r.groups[3], state).toEqual({ serverAlive: false, killed: [orphan], alive: [] });
    expect(await waitFor(() => !alive(orphan), 10_000)).toBe(true);
    // Nothing outside the dead server's tree was ended: the live server, its tree, the later owner, an unrelated process.
    expect(alive(liveChild)).toBe(true);
    expect(alive(serverPid)).toBe(true);
    expect(alive(holder.pid)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, SWEEP_TIMEOUT_MS + 60_000);

  it("#229: ServerHeld orders the holder against the roots' starts at the clock slack; an unknown creation time is never 'dead'", () => {
    // Roots at S and S + 1 s: sweepDeadWindows passes S - 50 and S + 1050 (the 50 ms clock slack).
    const S = 1_700_000_000_000;
    const first = S - 50;
    const last = S + 1050;
    const at = (pid: number, ms: number | null): string =>
      `$byId[${pid}] = New-Object PSObject -Property @{ ProcessId = ${pid}; CreationDate = ${ms === null ? "$null" : `[DateTimeOffset]::FromUnixTimeMilliseconds(${ms}).UtcDateTime`} }`;
    const body = [
      "$byId = @{}; $byParent = @{}",
      at(1, first - 1), at(2, first), at(3, S + 500), at(4, last), at(5, last + 1), at(6, null),
      ...[1, 2, 3, 4, 5, 6, 7].map((pid) => `Say ('${pid} ' + (ServerHeld ${pid} ${first} ${last}))`),
      // Low 1: no creation time is 'unknown' even against bounds below zero (it was 'dead': -1 is after -50).
      "Say ('6n ' + (ServerHeld 6 -1050 -50))",
    ].join("; ");
    expect(sweepFunctions(body)).toEqual([
      "1 alive", // created before the earliest root (beyond the slack): the live server
      "2 unknown", "3 unknown", "4 unknown", // within the slack or between the roots: not told apart
      "5 dead", // created after every root (beyond the slack): a later owner
      "6 unknown", // no creation time
      "7 dead", // no process holds the pid
      "6n unknown",
    ]);
  }, 60_000);

  it("#229: a slot recorded through a junction is matched as the pool's path of the slot", async () => {
    const l = layout();
    const alias = join(l.root, "alias");
    symlinkSync(l.slotsDir, alias, "junction");
    // A dead root (exited) left a child naming the slot by the pool's path; the journal spells the slot through the junction.
    const launchedAt = Date.now();
    const launcher = spawn(process.execPath, [join(l.root, "launch.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "kid.pid")], { stdio: "ignore", windowsHide: true });
    children.push(launcher);
    const launcherPid = launcher.pid ?? 0;
    await new Promise((r) => launcher.on("exit", r));
    const kid = Number(readFileSync(join(l.slot, "kid.pid"), "utf8"));
    own(l, kid);
    // After the root: a later owner of the dead server's pid is created after every recorded root (#229).
    const server = await deadPid();
    const outside = await hold(l.other, "outside");
    const dying = createVerifyTrees({ home: l.home, self: { pid: server, hostname: hostname(), token: "dead-server" }, selfStartedAtMs: launchedAt - 60_000, isAlive: () => true });
    dying.journal(PLAN, "T1", 1, { name: "slot-1", path: join(alias, "slot-1") }).spawned({ pid: launcherPid, startedAtMs: launchedAt, pgid: null, deadlineMs: 600_000 }, "npm test");
    dying.dispose?.();
    const sweep = await createVerifyTrees({ home: l.home, self: processIdentity(), selfStartedAtMs: Date.now(), isAlive: alive })
      .sweep(PLAN, { slotsDir: l.slotsDir });
    expect(sweep.refused).toEqual([]);
    expect(sweep.killed, JSON.stringify({ sweep, kid, launcherPid })).toContain(kid);
    expect(sweep.alive).toEqual([]);
    expect(await waitFor(() => !alive(kid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, SWEEP_TIMEOUT_MS + 60_000);

  it("#229: a dead root's child created after this process started, while the run could still start processes, is reported, never killed", async () => {
    const l = layout();
    const kid = await hold(l.slot, "kid");
    const outside = await hold(l.other, "outside");
    // The (stubbed) snapshot: a dead root 999998 with `kid` as its child, naming the slot (or not). `heldAt`: the creation
    // of the process now holding 999998; null when none does.
    const stub = (until: number, seen: number, o: { heldAt?: number | null | "unknown"; inSlot?: boolean } = {}): string => [
      `$snap = ${Date.now()}`,
      "$byId = @{}; $byParent = @{}",
      ...(o.heldAt === undefined || o.heldAt === null ? [] : [
        `$byId[999998] = New-Object PSObject -Property @{ ProcessId = 999998; ParentProcessId = 4; CreationDate = ${o.heldAt === "unknown" ? "$null" : `[DateTimeOffset]::FromUnixTimeMilliseconds(${o.heldAt}).UtcDateTime`}; CommandLine = 'holder'; ExecutablePath = $null }`,
      ]),
      // #239 (L2): kid's own creation time, which its pin checks.
      `$byParent[999998] = @(New-Object PSObject -Property @{ ProcessId = ${kid.pid}; ParentProcessId = 999998; CreationDate = (Get-Process -Id ${kid.pid}).StartTime; CommandLine = (Text '${b64(join(o.inSlot === false ? l.other : l.slot, "hold.cjs"))}'); ExecutablePath = $null })`,
      `$slot = Text '${b64(l.slot)}'`,
      `Sweep 0 999998 ${kid.startedAtMs - 60_000} ${kid.startedAtMs - 50_000} ${until} ${until} 999999 '${b64("npm test")}' ${seen}`,
    ].join("; ");
    // Every case that must kill nothing runs in one PowerShell (one start), each followed by its own marker line.
    const after = [`after 0 ${kid.pid}`];
    const cases: Array<[string, string, string[]]> = [
      // This process started 1 s before `kid`; the dead server's run could start processes for another minute.
      ["within the run", stub(kid.startedAtMs - 1000, kid.startedAtMs + 60_000), after],
      // #239: the run's recorded end came before `kid` (the dead server died before this process started), but no
      // process holds the root's pid, or one created after `kid` does: a root that outlived its server may have started it.
      ["root pid free", stub(kid.startedAtMs - 1000, kid.startedAtMs - 500), after],
      ["holder newer", stub(kid.startedAtMs - 1000, kid.startedAtMs - 500, { heldAt: kid.startedAtMs + 5000 }), after],
      // A holder created before `kid` is its parent; a child not naming the slot is not the verification's: neither is
      // looked at.
      ["holder older", stub(kid.startedAtMs - 1000, kid.startedAtMs - 500, { heldAt: kid.startedAtMs - 200 }), []],
      ["not the slot", stub(kid.startedAtMs - 1000, kid.startedAtMs - 500, { inSlot: false }), []],
      // L3: a holder created at an unknown time may be anyone's parent: even within the run, before this process started,
      // the child naming the slot is reported, never killed.
      ["holder unknown, within the run", stub(Date.now() + 1000, Date.now() + 1000, { heldAt: "unknown" }), after],
      ["holder unknown, past the run", stub(kid.startedAtMs - 1000, kid.startedAtMs - 500, { heldAt: "unknown" }), after],
    ];
    const out = sweepFunctions(cases.map(([, body], i) => `${body}; Say ('case ${i}')`).join("; "));
    const byCase = cases.map((_, i) => out.slice(i === 0 ? 0 : out.indexOf(`case ${i - 1}`) + 1, out.indexOf(`case ${i}`)));
    expect(Object.fromEntries(cases.map(([name], i) => [name, byCase[i]])), JSON.stringify(out))
      .toEqual(Object.fromEntries(cases.map(([name, , want]) => [name, want])));
    expect(alive(kid.pid)).toBe(true);
    // Control: created before this process started, within the run, naming the slot: ended.
    expect(sweepFunctions(stub(Date.now() + 1000, Date.now() + 1000))).toEqual([`killed 0 ${kid.pid}`]);
    expect(await waitFor(() => !alive(kid.pid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("#239: a child naming the slot that an outliving dead root started after this process started, past the run's end, is reported", async () => {
    const l = layout();
    const server = await deadPid();
    const outside = await hold(l.other, "outside");
    // This process "started" here: after the dead server's last heartbeat, before either launcher below.
    const until = Date.now();
    await new Promise((r) => setTimeout(r, 200));
    /**
     * A launcher (a root that outlived its server) leaves HOLD running in `dir`, then exits: its pid is free (or held by a
     * newer process). Both run at once, so neither takes the other's pid.
     */
    const launch = (dir: string, name: string): { pid: number; at: number; exited: Promise<unknown>; kid: () => number } => {
      const at = Date.now();
      const c = spawn(process.execPath, [join(l.root, "launch.cjs"), join(dir, "hold.cjs"), join(dir, `${name}.pid`)], { stdio: "ignore", windowsHide: true });
      children.push(c);
      return { pid: c.pid ?? 0, at, exited: new Promise((r) => c.on("exit", r)), kid: () => Number(readFileSync(join(dir, `${name}.pid`), "utf8")) };
    };
    const launchers = [launch(l.slot, "outlived"), launch(l.other, "elsewhere")];
    await Promise.all(launchers.map((x) => x.exited));
    const [inSlot, elsewhere] = launchers.map((x) => ({ pid: x.pid, at: x.at, kid: x.kid() }));
    if (inSlot === undefined || elsewhere === undefined) throw new Error("a launcher is missing");
    own(l, inSlot.kid, elsewhere.kid);
    expect(await waitFor(() => !alive(inSlot.pid) && !alive(elsewhere.pid))).toBe(true);
    // The journal recorded both roots 30 s earlier with a 10 min deadline; its last heartbeat was 1 s after that, long
    // before `until`: so `seen` is `until`, and both children were created after it.
    const rec = (p: { pid: number; at: number }) =>
      ({ pid: p.pid, startedAtMs: p.at - 30_000, pgid: null, command: "npm test", deadlineMs: 600_000, exitedAtMs: null, startTicks: null });
    const r = await killRecordedTrees({
      until,
      groups: [{
        serverPid: server, serverStartedAtMs: until - 60_000, serverStartTicks: null, serverPidLive: false, recordedUntilMs: inSlot.at - 29_000,
        serverPidHeldSinceMs: null, slotPath: l.slot, roots: [rec(inSlot), rec(elsewhere)],
      }],
    });
    const state = JSON.stringify({ r, inSlot, elsewhere });
    // Reported apart (`after`), never killed; the one outside the slot is not the verification's and is not looked at.
    expect(r.groups[0], state).toEqual({
      serverAlive: false, killed: [], alive: [inSlot.kid], after: [inSlot.kid],
      reason: `pid ${inSlot.kid} was started after this process started (by the dead server's run or a later owner of its pid?), never killed`,
    });
    expect(alive(inSlot.kid)).toBe(true);
    expect(alive(elsewhere.kid)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, SWEEP_TIMEOUT_MS + 60_000);

  /** A stubbed snapshot entry for a real process: its real creation time, the given parent pid and command line. */
  const entryOf = (pid: number, parent: number, commandLine: string): string =>
    `New-Object PSObject -Property @{ ProcessId = ${pid}; ParentProcessId = ${parent}; CreationDate = (Get-Process -Id ${pid}).StartTime; CommandLine = (Text '${b64(commandLine)}'); ExecutablePath = $null }`;

  it("#239 (P21-1, M1, L4): Tree admits only a child created after its parent; any other is reported unless older than the window", () => {
    const slot = "C:\\slots\\p1\\slot-1";
    const at = (pid: number, parent: number, ms: number | null, commandLine?: string): string =>
      `$byId[${pid}] = New-Object PSObject -Property @{ ProcessId = ${pid}; ParentProcessId = ${parent}; CreationDate = ${ms === null ? "$null" : `[DateTimeOffset]::FromUnixTimeMilliseconds(${ms}).UtcDateTime`}; CommandLine = ${commandLine === undefined ? "$null" : `(Text '${b64(commandLine)}')`} }; if (-not $byParent.ContainsKey(${parent})) { $byParent[${parent}] = New-Object System.Collections.ArrayList }; $null = $byParent[${parent}].Add($byId[${pid}])`;
    const S = 1_700_000_000_000;
    // The target's recorded window starts 1 s before it.
    const from = S - 1000;
    const body = [
      "$byId = @{}; $byParent = @{}",
      `$slot = Text '${b64(slot)}'`,
      at(10, 1, S),
      at(11, 10, S + 100), // after its parent: admitted
      at(12, 10, S - 100), // before its parent (an earlier owner of pid 10, or a clock step), within the window: reported
      at(13, 10, S), // L4: the same millisecond as its parent: the order cannot be told, reported
      at(17, 10, null), // no creation time: cannot be ordered, reported
      at(19, 10, S - 5000), // before the window, not naming the slot: an earlier owner's child, left alone silently
      at(20, 10, S - 5000, `node ${slot}\\x.js`), // before the window but naming the slot: reported
      at(14, 11, S + 200),
      at(15, 11, S + 50), // before its own parent 11 (though after 10): reported
      at(16, 12, S + 300), // after its parent 12, which is not in the tree: never reached
      at(18, 14, S + 150), // before its parent 14: reported
      at(11, 14, S + 400), // pid 11 again, as a later child of 14 (a reused pid): met once
      `$w = @{}; $x = @{}; Say ('tree ' + (@(Tree 0 10 ${S} ${from} $w $x) -join ' '))`,
      "Say ('when ' + (@($w.Keys | Sort-Object) -join ' ')); Say ('left ' + (@($x.Keys | Sort-Object) -join ' '))",
      // A target whose creation time is unknown orders none of its children (a bare `-1` reaches Tree as text: a number).
      `$w = @{}; $x = @{}; Say ('unknown ' + (@(Tree 0 10 -1 ${from} $w $x) -join ' '))`,
    ].join("; ");
    expect(sweepFunctions(body)).toEqual([
      "unattributed 0 12", "unattributed 0 13", "unattributed 0 17", "unattributed 0 20", "unattributed 0 15", "unattributed 0 18",
      "tree 11 14",
      "when 10 11 14",
      "left 12 13 15 17 18 19 20",
      "unattributed 0 11", "unattributed 0 12", "unattributed 0 13", "unattributed 0 17", "unattributed 0 20",
      "unknown ",
    ]);
  }, 60_000);

  it("#239 (P21-1, M1): a process older than the recorded root whose pid it names as its parent survives and parks; the root's tree is ended", async () => {
    const l = layout();
    // Created before the root: its parent pid can name the root only through reuse of that pid.
    const older = await hold(l.slot, "older");
    const rootProc = await hold(l.slot, "root");
    const child = await hold(l.slot, "child");
    const outside = await hold(l.other, "outside");
    // The (stubbed) snapshot: the recorded root (its parent the dead server 999999, held by no process in the stub, naming
    // the slot), and both `child` (created after the root) and `older` naming the root's pid as their parent.
    const body = [
      "$snap = Ms (Get-Date)",
      "$byId = @{}; $byParent = @{}",
      `$byId[${rootProc.pid}] = ${entryOf(rootProc.pid, 999999, join(l.slot, "hold.cjs"))}`,
      `$byId[${older.pid}] = ${entryOf(older.pid, rootProc.pid, join(l.slot, "hold.cjs"))}`,
      `$byId[${child.pid}] = ${entryOf(child.pid, rootProc.pid, join(l.slot, "hold.cjs"))}`,
      `$byParent[${rootProc.pid}] = @($byId[${older.pid}], $byId[${child.pid}])`,
      `$slot = Text '${b64(l.slot)}'`,
      `$now = Ms (Get-Date); Sweep 0 ${rootProc.pid} ${rootProc.startedAtMs - 5000} $now $now $now 999999 '${b64("npm test")}' $now`,
    ].join("; ");
    // M1: `older` is never killed, but it was created within the root's window: reported (`unattributed`), so the group
    // is not confirmed and the slot's work parks (a clock stepped back could have put the root's own child there).
    expect(sweepFunctions(body), JSON.stringify({ older, rootProc, child })).toEqual([`unattributed 0 ${older.pid}`, `killed 0 ${rootProc.pid}`]);
    expect(await waitFor(() => !alive(rootProc.pid), 10_000)).toBe(true);
    expect(await waitFor(() => !alive(child.pid), 10_000)).toBe(true);
    // `taskkill /T` would have followed the parent pid to it; the sweep never does.
    expect(alive(older.pid)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("#239: what a recorded root started after the snapshot (absent from it) is ended with the root's tree", async () => {
    const l = layout();
    const outside = await hold(l.other, "outside");
    // A recorded root (holder.cjs) that starts `kid` 1 s later: the stubbed snapshot lists the root, without children.
    const startedAtMs = Date.now();
    const rootProc = spawn(process.execPath, [join(l.root, "holder.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "kid.pid")], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    children.push(rootProc);
    const rootPid = rootProc.pid ?? 0;
    const { pid: kid } = JSON.parse(await firstLine(rootProc)) as { pid: number };
    own(l, kid);
    expect(await waitFor(() => existsSync(join(l.slot, "kid.pid")))).toBe(true);
    const body = [
      "$snap = Ms (Get-Date)",
      "$byId = @{}; $byParent = @{}",
      `$byId[${rootPid}] = ${entryOf(rootPid, 999999, `${process.execPath} ${join(l.root, "holder.cjs")} ${join(l.slot, "hold.cjs")} ${join(l.slot, "kid.pid")}`)}`,
      `$slot = Text '${b64(l.slot)}'`,
      `$now = Ms (Get-Date); Sweep 0 ${rootPid} ${startedAtMs - 5000} $now $now $now 999999 '${b64(process.execPath)}' $now`,
    ].join("; ");
    expect(sweepFunctions(body), JSON.stringify({ rootPid, kid })).toEqual([`killed 0 ${rootPid}`]);
    expect(await waitFor(() => !alive(rootPid), 10_000)).toBe(true);
    expect(await waitFor(() => !alive(kid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("#239: Ms converts a DMTF CreationDate with its own offset, so the hour a DST change repeats keeps both instants", () => {
    const utc = Date.UTC(2026, 9, 25, 0, 30, 0, 123);
    const body = [
      // 02:30:00.123 local, twice on 2026-10-25 in central Europe: first at +02:00 (CEST), then at +01:00 (CET).
      "Say (Ms '20261025023000.123456+120')",
      "Say (Ms '20261025023000.123456+060')",
      // A negative offset (EST); the microseconds are truncated to the millisecond, never rounded up.
      "Say (Ms '20260308013000.999999-300')",
      "Say (Ms '20261025023000.123456+000')",
      // No time, or text that is not DMTF: unknown.
      "Say (Ms $null)", "Say (Ms 'not a time')", "Say (Ms '20261025023000.123456')",
      // A [datetime] keeps its instant, in UTC and in local time.
      `$u = [DateTimeOffset]::FromUnixTimeMilliseconds(${utc}).UtcDateTime; Say (Ms $u); Say (Ms $u.ToLocalTime())`,
      // WMI's text for this very process agrees with the kernel's start time.
      "$me = Get-WmiObject -Class Win32_Process -Filter ('ProcessId=' + $PID) -Property CreationDate; Say ((Ms $me.CreationDate) - (Ms (Get-Process -Id $PID).StartTime))",
    ].join("; ");
    const out = sweepFunctions(body);
    expect(out.slice(0, 9)).toEqual([
      String(utc),
      String(utc + 3_600_000),
      String(Date.UTC(2026, 2, 8, 6, 30, 0, 999)),
      String(Date.UTC(2026, 9, 25, 2, 30, 0, 123)),
      "-1", "-1", "-1",
      String(utc), String(utc),
    ]);
    // Whole milliseconds: at most 1 ms apart when WMI rounded its microseconds up.
    expect(Math.abs(Number(out[9]))).toBeLessThanOrEqual(1);
    expect(out).toHaveLength(10);
  }, 60_000);
});

describe.runIf(isWin)("#246: the orphan sweeper of a live run ends its roots' trees without taskkill /T (Windows, real PowerShell)", () => {
  /** A stubbed snapshot entry for a real process: its real creation time and the given parent pid. */
  const entry = (pid: number, parent: number): string =>
    `New-Object PSObject -Property @{ ProcessId = ${pid}; ParentProcessId = ${parent}; CreationDate = (Get-Process -Id ${pid}).StartTime }`;
  /** `$name` pins `pid` by an open handle, as `Roots` pins a root when the sweeper arms. */
  const pin = (name: string, pid: number): string => `$${name} = [Diagnostics.Process]::GetProcessById(${pid}); $null = $${name}.Handle`;

  /** A root (holder.cjs) that starts `kid` (HOLD) 1 s after it started, detached, and stays. */
  async function rootWithKid(l: ReturnType<typeof layout>): Promise<{ rootPid: number; kid: number }> {
    const rootProc = spawn(process.execPath, [join(l.root, "holder.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "kid.pid")], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    children.push(rootProc);
    const rootPid = rootProc.pid ?? 0;
    const { pid: kid } = JSON.parse(await firstLine(rootProc)) as { pid: number };
    own(l, kid);
    expect(await waitFor(() => existsSync(join(l.slot, "kid.pid")))).toBe(true);
    return { rootPid, kid };
  }

  it("a process older than a root whose pid it names as its parent survives; the root and its later child are ended", async () => {
    const l = layout();
    // Created before the root: its parent pid can name the root only through reuse of that pid.
    const older = await hold(l.other, "older");
    const rootProc = await hold(l.slot, "root");
    const child = await hold(l.slot, "child");
    const outside = await hold(l.other, "outside");
    const body = [
      "$snap = Ms (Get-Date)",
      "$byParent = @{}",
      `$byParent[${rootProc.pid}] = @((${entry(older.pid, rootProc.pid)}), (${entry(child.pid, rootProc.pid)}))`,
      pin("r", rootProc.pid),
      "Stop-Trees @($r)",
    ].join("; ");
    // The top of the tree is reported: the root (its child was ended with it).
    expect(orphanSweep(body), JSON.stringify({ older, rootProc, child })).toEqual([String(rootProc.pid)]);
    expect(await waitFor(() => !alive(rootProc.pid), 10_000)).toBe(true);
    expect(await waitFor(() => !alive(child.pid), 10_000)).toBe(true);
    // `taskkill /T` would have followed the parent pid to it; the sweeper never does.
    expect(alive(older.pid)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("a root that exited has only its tree ended: its child is reached through the root's pinned handle (real snapshot)", async () => {
    const l = layout();
    const outside = await hold(l.other, "outside");
    const { rootPid, kid } = await rootWithKid(l);
    const body = [
      // Pinned while it runs (as at arm time), then it exits: its pid stays bound to it while the handle is open.
      pin("r", rootPid),
      "$r.Kill(); $null = $r.WaitForExit(10000)",
      orphanSweepFunctionsForTests().snapshot,
      "Stop-Trees @($r)",
    ].join("; ");
    // The root is not ended again (it exited); its child is the top of what was ended.
    expect(orphanSweep(body), JSON.stringify({ rootPid, kid })).toEqual([String(kid)]);
    expect(await waitFor(() => !alive(kid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("what a root started after the snapshot (absent from it) is ended with the root's tree", async () => {
    const l = layout();
    const outside = await hold(l.other, "outside");
    const { rootPid, kid } = await rootWithKid(l);
    // An empty snapshot (as one that could not be taken): the follow-up round finds the kid as the root's child.
    const body = ["$snap = Ms (Get-Date)", "$byParent = @{}", pin("r", rootPid), "Stop-Trees @($r)"].join("; ");
    expect(orphanSweep(body), JSON.stringify({ rootPid, kid })).toEqual([String(rootPid)]);
    expect(await waitFor(() => !alive(rootPid), 10_000)).toBe(true);
    expect(await waitFor(() => !alive(kid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("a failure while ending one root's tree never stops the remaining roots, and leaves the preference 'Stop'", async () => {
    const l = layout();
    const first = await hold(l.slot, "first");
    const second = await hold(l.slot, "second");
    const outside = await hold(l.other, "outside");
    const body = [
      "$snap = Ms (Get-Date)",
      "$byParent = @{}",
      // A failure injected into the first root's sweep: it throws under the script's 'Stop', as a failed query would.
      "$real = ${function:EndRoot}",
      `function EndRoot($p) { if ($p.Id -eq ${first.pid}) { throw 'injected failure' }; & $real $p }`,
      pin("a", first.pid),
      pin("b", second.pid),
      "Stop-Trees @($a, $b)",
      "[Console]::Out.WriteLine('done ' + $ErrorActionPreference)",
    ].join("; ");
    // L2: the failed root is reported incomplete, never silently dropped.
    expect(orphanSweep(body), JSON.stringify({ first, second })).toEqual([`incomplete ${first.pid} its sweep failed`, String(second.pid), "done Stop"]);
    expect(await waitFor(() => !alive(second.pid), 10_000)).toBe(true);
    expect(alive(first.pid)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("L2: a failed snapshot or follow-up query reports the root incomplete; the root is still ended", async () => {
    const l = layout();
    const first = await hold(l.slot, "first");
    const second = await hold(l.slot, "second");
    const outside = await hold(l.other, "outside");
    // WMI unavailable: a function of that name wins over the cmdlet, so the real snapshot text and EndRoot's query fail.
    const noWmi = "function Get-WmiObject { throw 'WMI is unavailable' }";
    expect(orphanSweep([noWmi, orphanSweepFunctionsForTests().snapshot, pin("r", first.pid), "Stop-Trees @($r)"].join("; ")))
      .toEqual([String(first.pid), `incomplete ${first.pid} the process snapshot failed`]);
    // A snapshot was taken, but the follow-up query fails.
    expect(orphanSweep(["$snap = Ms (Get-Date)", "$byParent = @{}", noWmi, pin("r", second.pid), "Stop-Trees @($r)"].join("; ")))
      .toEqual([String(second.pid), `incomplete ${second.pid} a follow-up query failed`]);
    expect(await waitFor(() => !alive(first.pid) && !alive(second.pid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("L2: a tree still growing after three follow-up rounds is reported incomplete; each process found is still ended", async () => {
    const l = layout();
    const rootProc = await hold(l.slot, "root");
    const kids = [await hold(l.slot, "k1"), await hold(l.slot, "k2"), await hold(l.slot, "k3")];
    const outside = await hold(l.other, "outside");
    // Each follow-up query finds one more child of the root (each created after it), as a tree that keeps starting
    // processes would. Script-scoped names: EndRoot's own locals would shadow plain ones.
    const grow = [
      `$script:grown = @(${kids.map((k) => k.pid).join(", ")})`,
      "$script:round = 0",
      `function Get-WmiObject { $at = $script:round; $script:round = $at + 1; if ($at -lt $script:grown.Count) { $g = $script:grown[$at]; New-Object PSObject -Property @{ ProcessId = $g; ParentProcessId = ${rootProc.pid}; CreationDate = (Get-Process -Id $g).StartTime } } }`,
    ].join("; ");
    expect(orphanSweep(["$snap = Ms (Get-Date)", "$byParent = @{}", grow, pin("r", rootProc.pid), "Stop-Trees @($r)"].join("; ")))
      .toEqual([String(rootProc.pid), `incomplete ${rootProc.pid} still growing after three rounds`]);
    for (const p of [rootProc, ...kids]) expect(await waitFor(() => !alive(p.pid), 10_000), String(p.pid)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);
});

describe.runIf(isWin)("#256: the tree kill of a live process ends its tree through pinned handles, never taskkill /T (Windows, real PowerShell)", () => {
  afterEach(() => setTreeKillSnapshotForTests(undefined));

  const endTrees = (roots: readonly LiveRoot[]): Promise<LiveTreeKill> =>
    new Promise((resolve) => { endLiveTrees(roots, 60_000, resolve); });
  const exited = (c: ChildProcess): boolean => c.exitCode !== null || c.signalCode !== null;
  /** The tree kill's own script (exec.ts, the exit hook's form: no handshake), between `head` and `tail`; its output lines. */
  const treeKill = (head: string, roots: readonly LiveRoot[], tail = ""): string[] =>
    execFileSync(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${head}${liveTreeKillScriptForTests(roots, false)}${tail}`], {
      cwd: psCwd(), encoding: "utf8", windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
    }).split(/\r?\n/).filter((line) => line !== "");

  /** A live root (holder.cjs) this test spawned, pinned by the window around its spawn, and the kid it starts after 1 s. */
  async function liveTree(l: ReturnType<typeof layout>, name: string): Promise<{ proc: ChildProcess; root: LiveRoot; kid: number }> {
    const kidFile = join(l.slot, `${name}-kid.pid`);
    const before = Date.now();
    const proc = spawn(process.execPath, [join(l.root, "holder.cjs"), join(l.slot, "hold.cjs"), kidFile], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const after = Date.now();
    children.push(proc);
    const { pid: kid } = JSON.parse(await firstLine(proc)) as { pid: number };
    own(l, kid);
    expect(await waitFor(() => existsSync(kidFile))).toBe(true);
    return { proc, root: liveRoot(proc.pid ?? 0, before, after), kid };
  }

  it("ends a live root and its real descendant; processes older than a tree member whose pid the snapshot names as their parent survive", async () => {
    const l = layout();
    // Created before the tree: their parent pids can name its members only through reuse of those pids.
    const older = await hold(l.other, "older");
    const oldest = await hold(l.other, "oldest");
    const outside = await hold(l.other, "outside");
    const t = await liveTree(l, "a");
    setTreeKillSnapshotForTests([claimAsChild(older.pid, t.kid), claimAsChild(oldest.pid, t.root.pid)].join("; "));
    const report = await endTrees([t.root]);
    const state = JSON.stringify({ report, root: t.root, kid: t.kid, older, oldest });
    // The top of the tree is reported: the root, ended last (its kid was ended with it).
    expect(report, state).toEqual({ ended: [t.root.pid], unpinned: [], incomplete: [] });
    expect(await waitFor(() => exited(t.proc), 10_000), state).toBe(true);
    expect(await waitFor(() => !alive(t.kid), 10_000), state).toBe(true);
    // `taskkill /T` would have followed their parent pids to them; the tree kill never does.
    expect(alive(older.pid), state).toBe(true);
    expect(alive(oldest.pid), state).toBe(true);
    expect(alive(outside.pid), state).toBe(true);
  }, 120_000);

  it("ends several roots' trees with one PowerShell and one snapshot (the exit hook's form)", async () => {
    const l = layout();
    const outside = await hold(l.other, "outside");
    const a = await liveTree(l, "a");
    const b = await liveTree(l, "b");
    const report = await endTrees([a.root, b.root]);
    const state = JSON.stringify({ report, a: a.root, b: b.root });
    expect(report.failure, state).toBeUndefined();
    expect([...report.ended].sort((x, y) => x - y), state).toEqual([a.root.pid, b.root.pid].sort((x, y) => x - y));
    for (const t of [a, b]) {
      expect(await waitFor(() => exited(t.proc), 10_000), state).toBe(true);
      expect(await waitFor(() => !alive(t.kid), 10_000), state).toBe(true);
    }
    expect(alive(outside.pid), state).toBe(true);
  }, 120_000);

  it("never kills a root whose pid a process created outside the root's window holds (a later owner of the pid)", async () => {
    const l = layout();
    const later = await hold(l.other, "later");
    // A root created, and gone, well before `later` existed: its pid now names `later`.
    const stale: LiveRoot = { pid: later.pid, createdFrom: later.startedAtMs - 60_000, createdTo: later.startedAtMs - 30_000 };
    expect(treeKill("", [stale])).toEqual([`unpinned ${later.pid} gone`, "pinned 0", "ended"]);
    // M1: the report keeps it (a run notes a root that could not be pinned, unless it was simply gone).
    expect(await endTrees([stale])).toEqual({ ended: [], unpinned: [{ pid: later.pid, why: "gone" }], incomplete: [] });
    expect(alive(later.pid)).toBe(true);
  }, 120_000);

  it("calls no cmdlet: with module autoloading off it still ends the tree, while a cmdlet fails there", async () => {
    const l = layout();
    const outside = await hold(l.other, "outside");
    const t = await liveTree(l, "c");
    const off = "$PSModuleAutoLoadingPreference = 'None'; ";
    // The control: under that preference a cmdlet of a module not loaded yet cannot even be found.
    expect(() => execFileSync(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${off}$ErrorActionPreference = 'Stop'; $null = Get-WmiObject -Class Win32_OperatingSystem`], {
      cwd: psCwd(), stdio: "pipe", windowsHide: true, timeout: 60_000,
    })).toThrow();
    const startedAt = Date.now();
    const out = treeKill(off, [t.root]);
    const state = JSON.stringify({ out, ms: Date.now() - startedAt, root: t.root, kid: t.kid });
    expect(out, state).toEqual(["pinned 1", String(t.root.pid), "ended"]);
    expect(await waitFor(() => exited(t.proc), 10_000), state).toBe(true);
    expect(await waitFor(() => !alive(t.kid), 10_000), state).toBe(true);
    expect(alive(outside.pid), state).toBe(true);
    // N1: the stand-ins take only the parameters the shared functions pass; any other call fails loudly ('Stop').
    for (const call of ["$null = Get-Date -Format 'o'", "$null = Get-WmiObject Win32_Process", "$null = Get-WmiObject -Class Win32_Process", "$null = New-Object -TypeName System.Collections.Queue -ArgumentList 4"]) {
      expect(() => treeKill(off, [], `; ${call}`), call).toThrow();
    }
    // The forms they do support (the control): one line each.
    expect(treeKill(off, [], "; [Console]::Out.WriteLine((Get-Date).Kind); [Console]::Out.WriteLine((New-Object System.Collections.Queue).GetType().Name); [Console]::Out.WriteLine(@(Get-WmiObject -Class Win32_Process -Filter ('ProcessId=' + $PID) -Property ProcessId,CreationDate).Count)"))
      .toEqual(["pinned 0", "ended", "Utc", "Queue", "1"]);
  }, 120_000);

  it("L1: the asynchronous kill gets `kill` only while the root is still the caller's child; a root that exited first is not killed", async () => {
    const l = layout();
    const outside = await hold(l.other, "outside");
    const t = await liveTree(l, "d");
    // The root's `exit` is seen before the pin is confirmed: the kill is skipped outright, its kid is never reached.
    t.proc.kill();
    expect(await waitFor(() => exited(t.proc), 10_000)).toBe(true);
    const report = await new Promise<LiveTreeKill>((resolve) => { endLiveTrees([t.root], 60_000, resolve, { live: () => !exited(t.proc) }); });
    expect(report).toEqual({ ended: [], unpinned: [], incomplete: [], skipped: true });
    expect(alive(t.kid)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);
});
