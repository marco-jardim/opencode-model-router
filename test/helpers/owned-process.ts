import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { psCwd } from "./ps-cwd";

/**
 * Test cleanup of processes a test knows only by pid (grandchildren, detached roots, a stand-in another process spawned).
 *
 * `if (alive(pid)) process.kill(pid)` is not safe after a sweep: the sweep already ended most of those processes, Windows
 * hands a freed pid to the next process almost at once, and vitest runs other test files in parallel workers, so such a
 * kill can end another file's `git` (master 218a934e: executor-slots-git's `git commit` exited non-zero, stderr empty).
 *
 * A process the test spawned itself is ended through its `ChildProcess` (`child.kill()`: libuv kills through the process
 * handle on Windows; on POSIX the pid stays the unreaped child's). Every other one goes through {@link killOwned}, which
 * kills a pid only once it proved that the process holding it is the one the test recorded:
 * - it was created no later than `seenAtMs` (plus the clock slack): when the test learned the pid (or the pid file's
 *   mtime) that process was already running, and a later owner of the pid is created after it exited;
 * - its command line contains `sentinel`: text only the test's own processes carry (its mkdtemp directory).
 *
 * Windows: ONE PowerShell for all candidates first opens a handle to each pid (while it is open, Windows cannot give that
 * pid to another process), reads the creation time through that handle and every command line in one WMI query, and
 * kills a match through its handle. It calls no cmdlet, only .NET and `[wmisearcher]`: the first cmdlet makes Windows
 * PowerShell 5.1 discover the modules on its path, which took a constant ~16 s per start on a host whose user module
 * path also lists pwsh 7, OneDrive and SDK modules (the same script without a cmdlet: under 1 s). Linux: /proc/<pid>/stat and /proc/<pid>/cmdline, then SIGKILL (pids are allocated
 * sequentially, so the pid cannot be reused between the read and the kill). Elsewhere: `ps -o lstart= -o args=`.
 * A pid that cannot be verified is never killed: it is reported `unverified` (a leak rather than a foreign kill).
 */

/** A process known only by pid, and what must still hold for the process holding that pid to be it. */
export interface OwnedPid {
  readonly pid: number;
  /** Epoch ms at which the process was known to exist (it had written or been given its pid): created no later. */
  readonly seenAtMs: number;
  /** Text on the process's command line that only the test's own processes carry (its mkdtemp directory). */
  readonly sentinel: string;
}

/** `killed`: ended and (Windows) seen to exit; `gone`: not running; `foreign`: another process holds the pid. */
export type KillOutcome = "killed" | "gone" | "foreign" | "unverified";
export interface KillReport { readonly pid: number; readonly outcome: KillOutcome; readonly detail: string }

/** Kernel creation times and `Date.now()`/file mtimes come from the same clock, with coarse (~16 ms) ticks. */
export const WIN_CREATED_SLACK_MS = 250;
/** Linux derives the creation time from btime (whole seconds) and clock ticks; `ps` lstart has whole seconds. */
export const POSIX_CREATED_SLACK_MS = 2000;
/** The verifying PowerShell's bound (its start alone took 6.6 s on a saturated CI runner, QA-1.2-14). */
export const KILL_OWNED_TIMEOUT_MS = 60_000;

const POWERSHELL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

export function ownedPid(pid: number, sentinel: string, seenAtMs = Date.now()): OwnedPid {
  if (sentinel === "") throw new Error("ownedPid: an empty sentinel would match every command line");
  return { pid, seenAtMs, sentinel };
}

/** The pid in `file` (written by the process, or by its parent after the spawn), seen at the file's mtime. */
export function ownedPidFile(file: string, sentinel: string): OwnedPid | undefined {
  let text: string;
  let mtimeMs: number;
  try {
    text = readFileSync(file, "utf8");
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
  const pid = Number(text);
  return Number.isInteger(pid) && pid > 0 ? ownedPid(pid, sentinel, mtimeMs) : undefined;
}

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function run(file: string, args: readonly string[], timeoutMs: number, cwd?: string): Promise<{ stdout: string; failure: string | undefined }> {
  return new Promise((resolve) => {
    execFile(file, [...args], { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, cwd }, (error, stdout, stderr) => {
      const err = String(stderr ?? "").trim();
      resolve({ stdout: String(stdout ?? ""), failure: error === null ? undefined : `${error.message}${err === "" ? "" : `; stderr: ${err}`}` });
    });
  });
}

/**
 * Kills each recorded process that is still running and still the one recorded; never one whose identity does not
 * match or cannot be read. Never throws: the reports say what happened to each pid.
 */
export async function killOwned(records: ReadonlyArray<OwnedPid | undefined>, timeoutMs = KILL_OWNED_TIMEOUT_MS): Promise<KillReport[]> {
  // The same pid recorded twice (an earlier process of the test exited and another one of it got the pid): the latest
  // record is the one the current holder can be.
  const byPid = new Map<number, OwnedPid>();
  for (const r of records) {
    if (r === undefined || !Number.isInteger(r.pid) || r.pid <= 0 || r.pid === process.pid) continue;
    const known = byPid.get(r.pid);
    if (known === undefined || known.seenAtMs < r.seenAtMs) byPid.set(r.pid, r);
  }
  const reports: KillReport[] = [];
  const live: OwnedPid[] = [];
  for (const r of byPid.values()) {
    if (exists(r.pid)) live.push(r);
    else reports.push({ pid: r.pid, outcome: "gone", detail: "" });
  }
  if (live.length === 0) return reports;
  return [...reports, ...(process.platform === "win32" ? await killOwnedWindows(live, timeoutMs) : await killOwnedPosix(live, timeoutMs))];
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

/** The verifying script: pin every pid, one WMI query for the command lines, then compare and kill through the pin. */
export function killOwnedScriptForTests(records: readonly OwnedPid[]): string {
  const candidates = records.map((r) =>
    `@{ Id = ${r.pid}; Until = ${Math.ceil(r.seenAtMs) + WIN_CREATED_SLACK_MS}; Mark = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(r.sentinel)}')) }`);
  return [
    "$ErrorActionPreference = 'Stop'",
    "function Say($s) { [Console]::Out.WriteLine(($s -replace '[\\r\\n]+', ' ')) }",
    `$c = @(${candidates.join(", ")})`,
    // While this handle is open the pid cannot be given to another process, so everything below reads the same process.
    "$pins = @{}",
    "foreach ($x in $c) { try { $p = [Diagnostics.Process]::GetProcessById($x.Id); $null = $p.Handle; $pins[$x.Id] = $p } catch [ArgumentException] { Say ('gone ' + $x.Id) } catch { Say ('foreign ' + $x.Id + ' cannot be opened: ' + $_.Exception.Message) } }",
    "$lines = @{}",
    "if ($pins.Count -gt 0) { $q = 'SELECT ProcessId,CommandLine FROM Win32_Process WHERE ProcessId=' + (@($pins.Keys) -join ' OR ProcessId='); foreach ($w in ([wmisearcher]$q).Get()) { $lines[[int]$w['ProcessId']] = [string]$w['CommandLine'] } }",
    "foreach ($x in $c) { $p = $pins[$x.Id]; if ($null -eq $p) { continue }; try { if ($p.HasExited) { Say ('gone ' + $x.Id); continue }; $t = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds(); $line = $lines[$x.Id]; if ($t -gt $x.Until) { Say ('foreign ' + $x.Id + ' created at ' + $t + ', after it was recorded (' + $x.Until + ' with the slack)') } elseif ($null -eq $line -or $line.IndexOf($x.Mark, [StringComparison]::OrdinalIgnoreCase) -lt 0) { Say ('foreign ' + $x.Id + ' its command line lacks the sentinel: ' + $line) } else { $p.Kill(); if ($p.WaitForExit(5000)) { Say ('killed ' + $x.Id) } else { Say ('unverified ' + $x.Id + ' killed, but not exited within 5 s') } } } catch { Say ('unverified ' + $x.Id + ' ' + $_.Exception.Message) } finally { $p.Dispose() } }",
  ].join("; ");
}

function parseReports(stdout: string, records: readonly OwnedPid[], failure: string | undefined): KillReport[] {
  const got = new Map<number, KillReport>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(killed|gone|foreign|unverified) (\d+)(?: (.*))?$/.exec(line);
    if (m !== null) got.set(Number(m[2]), { pid: Number(m[2]), outcome: m[1] as KillOutcome, detail: m[3] ?? "" });
  }
  return records.map((r) => got.get(r.pid) ?? { pid: r.pid, outcome: "unverified", detail: failure ?? "no answer from the verifying PowerShell" });
}

async function killOwnedWindows(records: readonly OwnedPid[], timeoutMs: number): Promise<KillReport[]> {
  // psCwd: neither the project nor a temp dir the caller is about to remove (it would stay busy while this runs).
  const { stdout, failure } = await run(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", killOwnedScriptForTests(records)], timeoutMs, psCwd());
  return parseReports(stdout, records, failure);
}

interface PosixIdentity { createdMs: number; commandLine: string; zombie: boolean }

async function posixIdentity(pid: number, timeoutMs: number): Promise<PosixIdentity | string> {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // After "(comm) ": field 3 (state) is [0], field 22 (starttime, in USER_HZ = 100 ticks since boot) is [19].
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const btime = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      const ticks = Number(fields[19]);
      if (!Number.isFinite(btime) || !Number.isFinite(ticks)) return `unreadable /proc/${pid}/stat`;
      return { createdMs: btime * 1000 + ticks * 10, commandLine: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" "), zombie: fields[0] === "Z" };
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  const { stdout, failure } = await run("ps", ["-o", "stat=", "-o", "lstart=", "-o", "args=", "-p", String(pid)], timeoutMs);
  const m = /^\s*(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/.exec(stdout.trim());
  if (m === null) return failure ?? `unparsable ps output: ${stdout.trim()}`;
  const createdMs = Date.parse(m[2] ?? "");
  if (!Number.isFinite(createdMs)) return `unparsable start time: ${m[2]}`;
  return { createdMs, commandLine: m[3] ?? "", zombie: (m[1] ?? "").startsWith("Z") };
}

async function killOwnedPosix(records: readonly OwnedPid[], timeoutMs: number): Promise<KillReport[]> {
  const reports: KillReport[] = [];
  for (const r of records) {
    const id = await posixIdentity(r.pid, timeoutMs);
    if (typeof id === "string") {
      reports.push({ pid: r.pid, outcome: exists(r.pid) ? "unverified" : "gone", detail: id });
      continue;
    }
    if (id.zombie) reports.push({ pid: r.pid, outcome: "gone", detail: "a zombie" });
    else if (id.createdMs > r.seenAtMs + POSIX_CREATED_SLACK_MS) reports.push({ pid: r.pid, outcome: "foreign", detail: `created at ${id.createdMs}, after it was recorded (${r.seenAtMs})` });
    else if (!id.commandLine.includes(r.sentinel)) reports.push({ pid: r.pid, outcome: "foreign", detail: `its command line lacks the sentinel: ${id.commandLine}` });
    else {
      try {
        process.kill(r.pid, "SIGKILL");
        reports.push({ pid: r.pid, outcome: "killed", detail: "" });
      } catch (error) {
        reports.push({ pid: r.pid, outcome: (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unverified", detail: String(error) });
      }
    }
  }
  return reports;
}
