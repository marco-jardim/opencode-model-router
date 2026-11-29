import { spawn, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KILL_OWNED_TIMEOUT_MS, killOwned, killOwnedScriptForTests, ownedPid, ownedPidFile } from "../helpers/owned-process";
import { spawnSyncFailure } from "../helpers/spawn-failure";

// The test-cleanup helpers the process-sweep tests use: killOwned kills a pid only once its creation time and command
// line prove it is the recorded process; spawnSyncFailure keeps everything needed to classify a failed spawnSync.

const dirs: string[] = [];
const children: ChildProcess[] = [];
/** A pid no process holds: above Linux's pid_max (2^22), and far above any pid Windows hands out. */
const NO_PROCESS = 2_000_000_000;

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(check: () => boolean, limitMs = 10_000): Promise<boolean> {
  for (const end = Date.now() + limitMs; ;) {
    if (check()) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A node process that stays up; `marker` is on its command line. Resolves once it runs (its pid file written). */
async function stay(dir: string, name: string, marker: string): Promise<ChildProcess> {
  const file = join(dir, `${name}.pid`);
  const child = spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", file, marker], { stdio: "ignore", windowsHide: true });
  children.push(child);
  expect(await waitFor(() => ownedPidFile(file, marker) !== undefined, 20_000)).toBe(true);
  return child;
}

describe("killOwned", () => {
  it("kills only a live process whose creation time and command line match its record; reports every other pid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omr-owned-"));
    dirs.push(dir);
    // "Recorded" well before `late` is created, by more than either platform's creation-time slack (POSIX: 2 s, as Linux
    // derives creation times from btime in whole seconds), so `late` is unambiguously a later owner of its pid.
    const before = Date.now() - 10_000;
    const ours = await stay(dir, "ours", dir);
    const unmarked = await stay(dir, "unmarked", "omr-not-the-sentinel");
    const late = await stay(dir, "late", dir);
    const pid = (c: ChildProcess): number => c.pid ?? 0;
    const reports = await killOwned([
      ownedPidFile(join(dir, "ours.pid"), dir),
      // Its command line lacks the sentinel: another process holding a pid the test once recorded.
      ownedPid(pid(unmarked), `${dir}-other`),
      // Created after it was "recorded": a later owner of the pid.
      ownedPid(pid(late), dir, before),
      ownedPid(NO_PROCESS, dir),
      undefined,
    ]);
    const byPid = new Map(reports.map((r) => [r.pid, r]));
    const state = JSON.stringify(reports);
    expect(byPid.get(pid(ours))?.outcome, state).toBe("killed");
    expect(byPid.get(pid(unmarked))?.outcome, state).toBe("foreign");
    expect(byPid.get(pid(unmarked))?.detail, state).toContain("lacks the sentinel");
    expect(byPid.get(pid(late))?.outcome, state).toBe("foreign");
    expect(byPid.get(pid(late))?.detail, state).toContain("after it was recorded");
    expect(byPid.get(NO_PROCESS)?.outcome, state).toBe("gone");
    expect(reports).toHaveLength(4);
    expect(await waitFor(() => !alive(pid(ours)))).toBe(true);
    // Neither refused process was touched.
    expect(alive(pid(unmarked))).toBe(true);
    expect(alive(pid(late))).toBe(true);
    expect(unmarked.exitCode).toBeNull();
    expect(late.exitCode).toBeNull();
  }, 30_000 + KILL_OWNED_TIMEOUT_MS);

  it("starts no verifier when every recorded pid is gone, and keeps the latest record of a pid recorded twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omr-owned-"));
    dirs.push(dir);
    const startedAt = Date.now();
    expect(await killOwned([ownedPid(NO_PROCESS, dir), ownedPid(NO_PROCESS, dir, 1), ownedPid(0, dir), ownedPid(process.pid, dir)]))
      .toEqual([{ pid: NO_PROCESS, outcome: "gone", detail: "" }]);
    // No PowerShell (or ps) was started: far below a PowerShell start.
    expect(Date.now() - startedAt).toBeLessThan(500);
    // A process recorded once before it existed (an earlier holder of the pid) and once after it started: the later
    // record is the one the current holder can be, so it is killed.
    const second = await stay(dir, "second", dir);
    const reports = await killOwned([ownedPid(second.pid ?? 0, dir, Date.now()), ownedPid(second.pid ?? 0, dir, 1)]);
    expect(reports, JSON.stringify(reports)).toEqual([{ pid: second.pid, outcome: "killed", detail: "" }]);
    expect(await waitFor(() => !alive(second.pid ?? 0))).toBe(true);
  }, 30_000 + KILL_OWNED_TIMEOUT_MS);

  it("the Windows verifier calls no cmdlet (module discovery cost ~16 s per start on a long module path) and never taskkill", () => {
    const script = killOwnedScriptForTests([ownedPid(4242, "C:\\t\\omr-x"), ownedPid(4343, "C:\\t\\omr-y", 1)]);
    expect(script).not.toMatch(/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/);
    expect(script).not.toMatch(/taskkill/i);
    // One WMI query for every candidate, after every pid was pinned by a handle.
    expect(script.match(/\[wmisearcher\]/g)).toHaveLength(1);
    expect(script.indexOf("GetProcessById")).toBeLessThan(script.indexOf("[wmisearcher]"));
    expect(script.indexOf("[wmisearcher]")).toBeLessThan(script.indexOf("$p.Kill()"));
  });

  it("reads a pid file as seen at its mtime, and refuses an empty sentinel", () => {
    const dir = mkdtempSync(join(tmpdir(), "omr-owned-"));
    dirs.push(dir);
    const file = join(dir, "x.pid");
    expect(ownedPidFile(file, dir)).toBeUndefined();
    writeFileSync(file, "");
    expect(ownedPidFile(file, dir)).toBeUndefined();
    writeFileSync(file, "4242");
    expect(ownedPidFile(file, dir)).toEqual({ pid: 4242, seenAtMs: statSync(file).mtimeMs, sentinel: dir });
    expect(() => ownedPid(4242, "")).toThrow(/empty sentinel/);
  });
});

describe("spawnSyncFailure", () => {
  const result = (over: Partial<SpawnSyncReturns<string>>): SpawnSyncReturns<string> =>
    ({ pid: 77, output: [], stdout: "", stderr: "", status: 0, signal: null, ...over });

  it("names status, signal, error, pid, stdout and stderr, so a silent failure can be classified", () => {
    // Ended from outside: status 1, nothing on either stream.
    expect(spawnSyncFailure("git commit failed in /r", result({ status: 1 })))
      .toBe('git commit failed in /r: status 1, signal null, error none, pid 77; stdout: ""; stderr: ""');
    // The OS could not start it: STATUS_DLL_INIT_FAILED, also in hex.
    expect(spawnSyncFailure("git", result({ status: 3221225794 }))).toContain("status 3221225794 (0xC0000142)");
    // A race in the setup itself: git says so on stdout.
    expect(spawnSyncFailure("git", result({ status: 1, stdout: "nothing to commit, working tree clean\n" })))
      .toContain('stdout: "nothing to commit, working tree clean\\n"');
    expect(spawnSyncFailure("git", result({ status: null, signal: "SIGKILL", stderr: "x" }))).toContain("status null, signal SIGKILL");
    const failed = { ...result({ status: null, error: Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" }) }), stdout: null, stderr: null } as unknown as SpawnSyncReturns<string>;
    expect(spawnSyncFailure("git", failed)).toBe('git: status null, signal null, error spawnSync git ENOENT, pid 77; stdout: ""; stderr: ""');
  });
});
