import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { processIdentity } from "../../src/executor/process-identity";
import { createVerifyTrees, VERIFY_TREES_DIRNAME } from "../../src/executor/verify-trees";
import { SWEEP_TIMEOUT_MS, deadSweepFunctionsForTests, killRecordedTrees } from "../../src/verify/exec";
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
const pids: number[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const pid of pids.splice(0)) if (alive(pid)) try { process.kill(pid); } catch { /* gone meanwhile */ }
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill();
  for (const d of dirs.splice(0)) await removeDirWhenReleased(d);
}, 60_000);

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
  pids.push(pid);
  expect(await waitFor(() => existsSync(join(dir, `${name}.pid`)))).toBe(true);
  return { pid, startedAtMs };
}

/** The sweep's own PowerShell functions (exec.ts), then `body`; its output lines. */
function sweepFunctions(body: string): string[] {
  const out = execFileSync(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${deadSweepFunctionsForTests()}; ${body}`], {
    encoding: "utf8", windowsHide: true, timeout: 60_000,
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
    pids.push(g0, g1);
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
    const sweep = await createVerifyTrees({ home: l.home, self: processIdentity(), selfStartedAtMs: Date.now(), isAlive: alive })
      .sweep(PLAN, { slotsDir: l.slotsDir });

    expect(sweep.killed, JSON.stringify({ sweep, g0, g1, roots })).toContain(g0);
    expect(await waitFor(() => !alive(g0), 10_000)).toBe(true);
    // Not attributable to the slot: reported (the runtime parks the slot's work), never killed.
    expect(alive(g1)).toBe(true);
    expect(sweep.killed).not.toContain(g1);
    expect(sweep.alive).toEqual([expect.objectContaining({ slot: "slot-1", taskId: "T1", n: 1, serverPid: server, pids: [g1] })]);
    expect(sweep.alive[0]?.reason).toContain(`pid ${g1} started by a recorded root does not name the slot`);
  }, SWEEP_TIMEOUT_MS + 60_000);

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
    pids.push(late);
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
    pids.push(inSlot.pid, unnamed.pid, recycled.pid);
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
    pids.push(late);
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
    pids.push(holderPid);
    const { pid: kid } = JSON.parse(await firstLine(holder)) as { pid: number };
    pids.push(kid);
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
    // The (stubbed) snapshot saw a recorded root with p's pid, created 3 s before p, its parent the dead server (999999,
    // held by no process in the stub), naming the slot. `p` itself took the pid after the snapshot.
    const stub = (snap: number): string => [
      `$snap = ${snap}`,
      "$byId = @{}; $byParent = @{}",
      `$byId[${p.pid}] = New-Object PSObject -Property @{ ProcessId = ${p.pid}; ParentProcessId = 999999; CreationDate = [DateTimeOffset]::FromUnixTimeMilliseconds(${p.startedAtMs - 3000}).UtcDateTime; CommandLine = (Text '${b64(join(l.slot, "hold.cjs"))}'); ExecutablePath = $null }`,
      `$slot = Text '${b64(l.slot)}'`,
      `Sweep 0 ${p.pid} ${p.startedAtMs - 5000} ${p.startedAtMs + 5000} ${p.startedAtMs + 5000} ${p.startedAtMs + 60_000} 999999 '${b64("npm test")}' ${p.startedAtMs + 60_000}`,
    ].join("; ");
    expect(sweepFunctions(stub(p.startedAtMs - 2000))).toEqual([`gone 0 ${p.pid}`]);
    expect(alive(p.pid)).toBe(true);
    // Control: a snapshot taken after p's creation pins it, and it is ended.
    expect(sweepFunctions(stub(Date.now()))).toEqual([`killed 0 ${p.pid}`]);
    expect(await waitFor(() => !alive(p.pid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);

  it("re-review L4: `Pin` runs under the script's 'Stop' preference; only the taskkill call runs under 'SilentlyContinue'", () => {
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
    pids.push(serverPid);
    const liveRoot = JSON.parse(await firstLine(server)) as { pid: number; startedAtMs: number };
    const liveChild = Number(readFileSync(join(l.slot, "live.pid"), "utf8"));
    pids.push(liveChild);
    // A dead server's root (exited) that left a child naming the slot, then a process created after it holds a server pid.
    const launchedAt = Date.now();
    const launcher = spawn(process.execPath, [join(l.root, "launch.cjs"), join(l.slot, "hold.cjs"), join(l.slot, "orphan.pid")], { stdio: "ignore", windowsHide: true });
    children.push(launcher);
    const launcherPid = launcher.pid ?? 0;
    await new Promise((r) => launcher.on("exit", r));
    const orphan = Number(readFileSync(join(l.slot, "orphan.pid"), "utf8"));
    pids.push(orphan);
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
    pids.push(kid);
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
    // The (stubbed) snapshot: a dead root 999998 (no process holds it) with `kid` as its child, naming the slot.
    const stub = (until: number, seen: number): string => [
      `$snap = ${Date.now()}`,
      "$byId = @{}; $byParent = @{}",
      `$byParent[999998] = @(New-Object PSObject -Property @{ ProcessId = ${kid.pid}; ParentProcessId = 999998; CreationDate = [DateTimeOffset]::FromUnixTimeMilliseconds(${kid.startedAtMs}).UtcDateTime; CommandLine = (Text '${b64(join(l.slot, "hold.cjs"))}'); ExecutablePath = $null })`,
      `$slot = Text '${b64(l.slot)}'`,
      `Sweep 0 999998 ${kid.startedAtMs - 60_000} ${kid.startedAtMs - 50_000} ${until} ${until} 999999 '${b64("npm test")}' ${seen}`,
    ].join("; ");
    // This process started 1 s before `kid`; the dead server's run could start processes for another minute.
    expect(sweepFunctions(stub(kid.startedAtMs - 1000, kid.startedAtMs + 60_000))).toEqual([`after 0 ${kid.pid}`]);
    expect(alive(kid.pid)).toBe(true);
    // The run had ended before `kid` (and after this process's start): not looked at, as before.
    expect(sweepFunctions(stub(kid.startedAtMs - 1000, kid.startedAtMs - 500))).toEqual([]);
    expect(alive(kid.pid)).toBe(true);
    // Control: created before this process started, within the run, naming the slot: ended.
    expect(sweepFunctions(stub(Date.now() + 1000, Date.now() + 1000))).toEqual([`killed 0 ${kid.pid}`]);
    expect(await waitFor(() => !alive(kid.pid), 10_000)).toBe(true);
    expect(alive(outside.pid)).toBe(true);
  }, 120_000);
});
