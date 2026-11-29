import type { SpawnSyncReturns } from "node:child_process";

/**
 * The message of a failed `spawnSync`, with everything needed to classify the failure. On master 218a934e a setup
 * `git commit` exited non-zero with empty stderr, and the message carried nothing else. Read it as:
 * - status 1 with empty stdout and stderr: ended from outside (TerminateProcess's exit code, e.g. a kill of a reused pid);
 * - status 3221225794 (0xC0000142, STATUS_DLL_INIT_FAILED): the OS could not start the process;
 * - "nothing to commit" on stdout: a race in the test's own git setup;
 * - `error` set: the spawn failed or timed out; `signal` set: ended by a signal (POSIX).
 * `pid` lets the failure be matched against a kill another test reported.
 */
export function spawnSyncFailure(what: string, r: SpawnSyncReturns<string>): string {
  const status = r.status === null ? "null" : r.status > 255 ? `${r.status} (0x${(r.status >>> 0).toString(16).toUpperCase()})` : String(r.status);
  return [
    `${what}: status ${status}, signal ${r.signal ?? "null"}, error ${r.error === undefined ? "none" : r.error.message}, pid ${r.pid ?? "none"}`,
    `stdout: ${JSON.stringify(r.stdout ?? "")}`,
    `stderr: ${JSON.stringify(r.stderr ?? "")}`,
  ].join("; ");
}
