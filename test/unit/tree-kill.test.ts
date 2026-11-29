import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ownedPidFile, type OwnedPid } from "../helpers/owned-process";
import { removeDirWhenReleased } from "../helpers/remove-dir";
import { claimAsChild } from "../helpers/reused-parent";
import { setTreeKillSnapshotForTests } from "../../src/verify/exec";
import { execGit, type SnapshotGitOptions } from "../../src/verify/tree";

// QA-G-6: real git, real processes. A `core.fsmonitor` hook is a process git spawns (through its
// shell) on `git status`; here it records its PID and never exits, standing in for a hung
// fsmonitor hook or filter (git-lfs). Ending the snapshot's git must end it too.

/** #256 follow-up: every process spawned through node:child_process (git, the tree kill's PowerShell), as spawned. */
const spawned = vi.hoisted(() => [] as Array<{ file: string; cwd: unknown; child: ChildProcess }>);
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const record = ((file: string, args: readonly string[], options: SpawnOptions) => {
    const child = real.spawn(file, args, options);
    spawned.push({ file, cwd: options?.cwd, child });
    return child;
  }) as typeof real.spawn;
  return { ...real, spawn: record };
});

const dirs: string[] = [];
/**
 * The hooks, known only by pid: the cleanup kills one only once its creation time and command line (the scratch dir's
 * name, which git's fsmonitor command spells with forward slashes) prove it still the hook (helpers/owned-process).
 */
const hooks: OwnedPid[] = [];

// The hook (and git, and the shell between them) runs with the scratch repo as its current directory, and on Windows
// a directory cannot be removed while a process has it as cwd. So the scratch dirs are removed only once every PID of
// the tree is gone (the registered hook PIDs), and a dir that still cannot be removed fails the hook with its path
// instead of being left behind (the leftover would only fail the whole file later, in the home-guard's afterAll).
//
// The removal has its own 8 s budget (REMOVE_DIR_BUDGET_MS); the explicit 30 s hook timeout stays well above it, so the
// helper's error naming the path is what surfaces, never "Hook timed out".
afterEach(async () => {
  const pids = hooks.splice(0);
  const failures: string[] = [];
  for (const d of dirs.splice(0)) {
    try {
      await removeDirWhenReleased(d, { owned: pids });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
}, 30_000);

/** Drops a hook PID the test has confirmed dead: nothing is left for the cleanup to verify. */
function forget(pid: number): void {
  const at = hooks.findIndex(h => h.pid === pid);
  if (at >= 0) hooks.splice(at, 1);
}

/** Registers the hook for the cleanup, seen at its pid file's mtime (it writes its own pid). */
function track(hook: OwnedPid | undefined): void {
  if (hook !== undefined) hooks.push(hook);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(check: () => boolean, limitMs: number): Promise<boolean> {
  for (const end = Date.now() + limitMs; ;) {
    if (check()) return true;
    if (Date.now() >= end) return false;
    await sleep(50);
  }
}

/** A committed repo whose fsmonitor hook writes its PID to `hook.pid` and then hangs. */
function repoWithHungHook() {
  const dir = mkdtempSync(join(tmpdir(), "omr-tree-kill-"));
  dirs.push(dir);
  const repo = join(dir, "repo");
  const pidFile = join(dir, "hook.pid");
  const hook = join(dir, "hook.cjs");
  writeFileSync(hook, `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", "a.txt");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  const slash = (p: string) => p.replace(/\\/g, "/");
  git("config", "core.fsmonitor", `"${slash(process.execPath)}" "${slash(hook)}"`);
  const hookPid = () => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "" ? Number(readFileSync(pidFile, "utf8")) : 0;
  const hookRecord = (): OwnedPid | undefined => ownedPidFile(pidFile, basename(dir));
  return { repo, hookPid, hookRecord };
}

const options = (cwd: string, signal: AbortSignal, timeoutMs = 30_000): SnapshotGitOptions =>
  ({ cwd, signal, timeoutMs, maxBuffer: 1024 * 1024, lowPriority: true });

describe("QA-G-6: the snapshot's git is ended with its whole tree", () => {
  it("an abort rejects at once and ends what git spawned within 3 s", async () => {
    const { repo, hookPid, hookRecord } = repoWithHungHook();
    const controller = new AbortController();
    const pending = execGit(["--no-pager", "status", "--porcelain=v1"], options(repo, controller.signal));
    pending.catch(() => undefined);
    expect(await waitFor(() => hookPid() > 0, 20_000)).toBe(true);
    const pid = hookPid();
    track(hookRecord());
    expect(alive(pid)).toBe(true);
    const abortedAt = Date.now();
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(Date.now() - abortedAt).toBeLessThan(1000);
    expect(await waitFor(() => !alive(pid), 3000)).toBe(true);
    forget(pid);
  }, 40_000);

  it("#161: `exits` holds the process after an abort rejected, until it closed", async () => {
    const { repo, hookPid, hookRecord } = repoWithHungHook();
    const controller = new AbortController();
    const exits = new Set<Promise<void>>();
    const pending = execGit(["--no-pager", "status", "--porcelain=v1"], { ...options(repo, controller.signal), exits });
    pending.catch(() => undefined);
    expect(await waitFor(() => hookPid() > 0, 20_000)).toBe(true);
    track(hookRecord());
    expect(exits.size).toBe(1);
    const [exited] = [...exits];
    let closed = false;
    void exited?.then(() => { closed = true; });
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    // The abort rejected at once; git is still being ended, so its cwd is still held.
    expect(closed).toBe(false);
    expect(exits.size).toBe(1);
    await exited;
    expect(exits.size).toBe(0);
  }, 40_000);

  it("the timeout ends what git spawned too", async () => {
    const { repo, hookPid, hookRecord } = repoWithHungHook();
    const pending = execGit(["--no-pager", "status", "--porcelain=v1"], options(repo, new AbortController().signal, 3000));
    pending.catch(() => undefined);
    expect(await waitFor(() => hookPid() > 0, 20_000)).toBe(true);
    const pid = hookPid();
    track(hookRecord());
    await expect(pending).rejects.toThrow(/timed out after 3000 ms/);
    expect(await waitFor(() => !alive(pid), 3000)).toBe(true);
    forget(pid);
  }, 40_000);

  it.runIf(process.platform === "win32")("#256: an abort ends git's tree through pinned handles, never taskkill /T: a process older than the hook that the snapshot names as the hook's child survives", async () => {
    // Created before the hook: its parent pid can name the hook only through reuse of that pid.
    const older = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    try {
      const { repo, hookPid, hookRecord } = repoWithHungHook();
      const controller = new AbortController();
      const pending = execGit(["--no-pager", "status", "--porcelain=v1"], options(repo, controller.signal));
      pending.catch(() => undefined);
      expect(await waitFor(() => hookPid() > 0, 20_000)).toBe(true);
      const pid = hookPid();
      track(hookRecord());
      setTreeKillSnapshotForTests(claimAsChild(older.pid ?? 0, pid));
      controller.abort();
      await expect(pending).rejects.toThrow(/aborted/);
      expect(await waitFor(() => !alive(pid), 10_000)).toBe(true);
      forget(pid);
      // `taskkill /T` would have followed its parent pid to it; the tree kill never does.
      expect(older.exitCode).toBeNull();
      expect(older.signalCode).toBeNull();
    } finally {
      setTreeKillSnapshotForTests(undefined);
      older.kill();
    }
  }, 40_000);

  it.runIf(process.platform === "win32")("#256 follow-up: once `exits` settled (what dispose waits for), the tree kill's PowerShell is gone too, and its cwd is no temp dir", async () => {
    const { repo, hookPid, hookRecord } = repoWithHungHook();
    const controller = new AbortController();
    const exits = new Set<Promise<void>>();
    const pending = execGit(["--no-pager", "status", "--porcelain=v1"], { ...options(repo, controller.signal), exits });
    pending.catch(() => undefined);
    expect(await waitFor(() => hookPid() > 0, 20_000)).toBe(true);
    const pid = hookPid();
    track(hookRecord());
    spawned.length = 0;
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    // What stopDispatchCaptures (dispose, #161) waits for: git's close AND its tree kill's report.
    await Promise.all([...exits]);
    const kills = spawned.filter((s) => /powershell\.exe$/i.test(s.file));
    expect(kills).toHaveLength(1);
    expect(kills.map((k) => k.child.exitCode !== null || k.child.signalCode !== null)).toEqual([true]);
    // Never a temp dir (a test's, removed after its file: EBUSY while a PowerShell runs there), nor the host's cwd.
    expect(kills[0]?.cwd).toBe(process.env.LOCALAPPDATA);
    expect(await waitFor(() => !alive(pid), 10_000)).toBe(true);
    forget(pid);
  }, 40_000);

  it.runIf(process.platform === "win32")("#256 M1: a tree kill that cannot run (no PowerShell, Constrained Language Mode) is logged, once per process", async () => {
    // Fresh module instances: the once-per-process flag is this test's own.
    vi.resetModules();
    const exec = await import("../../src/verify/exec");
    const tree = await import("../../src/verify/tree");
    exec.setSweeperExecutableForTests(join(tmpdir(), "omr-no-such-powershell.exe"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const treeKillWarnings = () => warn.mock.calls.map(call => String(call[0])).filter(text => text.includes("tree kill"));
    try {
      for (let round = 0; round < 2; round++) {
        // A plain repository, aborted at once: git alone is killed (its tree would be left running), and it has none.
        const dir = mkdtempSync(join(tmpdir(), "omr-tree-kill-"));
        dirs.push(dir);
        execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
        const controller = new AbortController();
        const pending = tree.execGit(["--no-pager", "status", "--porcelain=v1"], options(dir, controller.signal));
        pending.catch(() => undefined);
        controller.abort();
        await expect(pending).rejects.toThrow(/aborted/);
        if (round === 0) expect(await waitFor(() => treeKillWarnings().length > 0, 10_000)).toBe(true);
        else await sleep(1000);
      }
      expect(treeKillWarnings()).toHaveLength(1);
      // Unavailable while git still ran; `incomplete` if git had exited first (it did not fail to end git, N3).
      expect(treeKillWarnings()[0]).toMatch(/^\[model-router\] snapshot git: tree kill (unavailable: spawn error: .*ENOENT.*; only git was killed|incomplete: pid \d+ \(spawn error: .*ENOENT.*\)) \(logged once per process\)$/);
    } finally {
      exec.setSweeperExecutableForTests(undefined);
      warn.mockRestore();
      vi.resetModules();
    }
  }, 60_000);

  it("resolves stdout, rejects a non-zero exit, output past maxBuffer and an already-aborted signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omr-tree-kill-"));
    dirs.push(dir);
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    const signal = new AbortController().signal;
    expect((await execGit(["rev-parse", "--is-inside-work-tree"], options(dir, signal))).trim()).toBe("true");
    await expect(execGit(["rev-parse", "HEAD"], options(dir, signal))).rejects.toThrow(/exited with code/);
    await expect(execGit(["rev-parse", "--is-inside-work-tree"], { ...options(dir, signal), maxBuffer: 2 })).rejects.toThrow(/exceeded 2 bytes/);
    const aborted = new AbortController();
    aborted.abort();
    await expect(execGit(["rev-parse", "--is-inside-work-tree"], options(dir, aborted.signal))).rejects.toThrow(/before it started/);
  }, 40_000);
});
