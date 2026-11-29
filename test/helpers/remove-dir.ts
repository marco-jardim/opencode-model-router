import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { killOwned, type KillReport, type OwnedPid } from "./owned-process";

/**
 * Windows refuses to remove a directory while any process has it as its current directory or holds a handle inside it
 * (EBUSY/EPERM/ENOTEMPTY on rmdir). Tests that spawn process trees must therefore wait until the processes are really
 * gone before they remove the scratch dir, and must fail loudly (with the path) when it still cannot be removed.
 */

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** True while `pid` names a live process (EPERM means it exists but belongs to someone else). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Polls `check` until it is true or `limitMs` has passed; returns the last result. */
export async function waitUntil(check: () => boolean, limitMs: number, stepMs = 50): Promise<boolean> {
  for (const end = Date.now() + limitMs; ;) {
    if (check()) return true;
    if (Date.now() >= end) return false;
    await sleep(stepMs);
  }
}

const RETRYABLE = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/**
 * Default overall budget. The callers run this in an `afterEach` hook with an explicit hook timeout well above it
 * (vitest's default is 10 s), so the path-bearing error below is what surfaces, never "Hook timed out".
 */
export const REMOVE_DIR_BUDGET_MS = 8_000;

/**
 * The processes that may hold the directory (cwd or open handle). None is ever killed by a bare pid on liveness alone:
 * the tests that pass them have usually ended them already, and Windows gives a freed pid to the next process at once,
 * possibly another worker's (a `git` of a parallel file).
 */
export interface RemoveDirOptions {
  /** Processes the test spawned: killed through their handles while node has not seen them exit, then awaited. */
  children?: readonly ChildProcess[];
  /**
   * Processes the test knows only by pid: killed only once their creation time and command line prove them still the
   * recorded ones (`killOwned`, which also waits for their exit); a pid held by another process is left alone.
   */
  owned?: ReadonlyArray<OwnedPid | undefined>;
  /** ONE overall budget: waiting for those processes to exit and retrying the removal share it (default 8 s). */
  deadlineMs?: number;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const running = (c: ChildProcess): boolean => c.exitCode === null && c.signalCode === null;

/**
 * Removes `dir` after the processes that may hold it are gone. A process still alive after the deadline, or a removal
 * still failing with a lock error after the deadline, throws an Error naming the path: nothing is swallowed.
 */
export async function removeDirWhenReleased(dir: string, options: RemoveDirOptions = {}): Promise<void> {
  const deadlineMs = options.deadlineMs ?? REMOVE_DIR_BUDGET_MS;
  const end = Date.now() + deadlineMs;
  const children = (options.children ?? []).filter(running);
  for (const c of children) {
    try {
      // Through the handle: libuv kills by the process handle on Windows; on POSIX the pid is the unreaped child's.
      c.kill();
    } catch (error) {
      throw new Error(`cannot remove ${dir}: cannot kill process ${c.pid}: ${describe(error)}`);
    }
  }
  if (children.length > 0 && !(await waitUntil(() => !children.some(running), Math.max(0, end - Date.now())))) {
    throw new Error(`cannot remove ${dir}: process(es) ${children.filter(running).map(c => c.pid).join(", ")} still alive after ${deadlineMs} ms`);
  }
  // A verifying PowerShell starts only when a recorded pid is still held by some process; it never takes under 10 s.
  const reports: KillReport[] = options.owned === undefined ? [] : await killOwned(options.owned, Math.max(10_000, end - Date.now()));
  const unverified = reports.filter(r => r.outcome === "unverified");
  const why = unverified.length === 0 ? "" : ` (not killed, identity unverified: ${unverified.map(r => `${r.pid} ${r.detail}`).join("; ")})`;
  let lastError: unknown;
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !RETRYABLE.has(code)) throw new Error(`cannot remove ${dir}: ${describe(error)}${why}`);
      lastError = error;
    }
    if (Date.now() >= end) break;
    await sleep(100);
  }
  throw new Error(`cannot remove ${dir} within ${deadlineMs} ms: ${describe(lastError)}${why}`);
}
