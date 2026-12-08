// src/goal/verify-port.ts
//
// P2 router goal mode: the hard gate (loop.ts `verify`). The paths changed since the goal's base ref (the tracked diff
// against the working tree plus the untracked files) feed ONE deterministic testsPass run of the verification engine
// (index.ts wires `testsPass` over the engine's S5 hook). Its raw scoped outcome is judged for the goal: a failing affected
// test fails the gate whether or not it predates the goal (the engine's pre-existing attribution does not apply; the goal
// wants green tests). Every I/O is a port.

import { createHash } from "node:crypto";
import { relative, resolve, sep } from "node:path";
import { judgeScoped } from "../verify/baseline";
import type { ChangedFile } from "../verify/dispatch";
import { parseNameStatusZ } from "../verify/wiring";
import type { PlanTaskGit } from "../verify/plan-task";
import type { ScopedOutcome } from "../verify/types";
import type { GoalVerifyResult } from "./loop";
import { BASE_REF_RE } from "./state";
import { errorText } from "./store";

/** The router's hardened git in `cwd` (index.ts and the adapter: verify/plan-task.ts `planTaskGit`). */
export type GoalGit = PlanTaskGit;

/** One testsPass run as the engine's S5 hook answered it, or why none ran (allowlist, no hook, …). */
export type GoalTestsOutcome =
  | { readonly kind: "ran"; readonly scoped: ScopedOutcome }
  | { readonly kind: "not-run"; readonly reasons: readonly string[] };

/** What `lstat` (or `fstat` of an open descriptor) says about a file (a symlink is reported as such, never followed). */
export interface GoalFileInfo {
  readonly kind: "file" | "symlink" | "other";
  readonly size: number;
  readonly mtimeMs: number;
}

/** A file opened for the digest ({@link goalDigestOpenFlags}). The gate always closes it. */
export interface GoalOpenFile {
  /** `fstat` of the open descriptor: what was opened, which may not be what `lstat` saw before the open. */
  readonly stat: GoalFileInfo;
  /** At most `maxBytes` bytes from the file's start (fewer at its end); null when the read fails or the open's signal aborts it. */
  read(maxBytes: number): Promise<Uint8Array | null>;
  /** Closes the descriptor. */
  close(): Promise<void>;
}

export interface GoalHardGateDeps {
  readonly git: GoalGit;
  /** `lstat` of a path; null when it does not exist or cannot be examined. */
  lstat(path: string): Promise<GoalFileInfo | null>;
  /** A symlink's target string; null when it cannot be read. */
  readlink(path: string): Promise<string | null>;
  /**
   * Opens a path with {@link goalDigestOpenFlags} (never following a final symlink, never blocking on a FIFO where the platform
   * allows); null when it cannot be opened (gone, unreadable, a symlink refused). The reads honour `signal`.
   */
  openRead(path: string, options: { readonly signal: AbortSignal }): Promise<GoalOpenFile | null>;
  /** One deterministic testsPass run in `cwd` over `changedFiles` (absolute paths). Honours `signal`. */
  testsPass(input: { readonly cwd: string; readonly changedFiles: readonly ChangedFile[]; readonly signal: AbortSignal }): Promise<GoalTestsOutcome>;
}

export interface GoalHardGateInput {
  /** The session's directory. */
  readonly cwd: string;
  readonly baseRef: string;
  readonly signal: AbortSignal;
}

export type GoalHardGate = (input: GoalHardGateInput) => Promise<GoalVerifyResult>;

/** Each git call of the gate is bounded by this. */
const GOAL_GIT_MS = 30_000;
/** A changed file larger than this is not read for the digest: its size and mtime stand for its content. */
export const GOAL_DIGEST_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** The most bytes one round's digest reads in total; a file that no longer fits is hashed by its size and mtime. */
export const GOAL_DIGEST_MAX_ROUND_BYTES = 64 * 1024 * 1024;
/** The most changed files the digest opens or reads a link of; the rest contribute their `lstat` size and mtime. */
export const GOAL_DIGEST_MAX_FILES = 2000;

/**
 * The `open` flags of a digest read: `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, each where the platform defines it.
 * - `O_NOFOLLOW`: a file swapped for a symlink after `lstat` fails to open (ELOOP) instead of being followed.
 * - `O_NONBLOCK`: a file swapped for a FIFO opens at once instead of blocking a libuv thread no signal can free; `fstat` then
 *   shows it is not a regular file, and it is not read. It has no effect on a regular file's reads.
 * Windows defines neither, so the flags degrade to `O_RDONLY`: the open follows a swapped-in symlink, and its target's `fstat`
 * decides (a regular file within the cap is read, anything else is not); opening a named pipe there (CreateFile) fails or
 * answers at once instead of waiting for a writer, and `fstat` shows it is no regular file. The per-file cap and the round's
 * byte budget bound such a read either way.
 */
export function goalDigestOpenFlags(constants: { readonly O_RDONLY: number; readonly O_NOFOLLOW?: number; readonly O_NONBLOCK?: number }): number {
  const nofollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const nonblock = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
  return constants.O_RDONLY | nofollow | nonblock;
}
/** The reason a round with no change since the base ref passes the hard gate (the grader still judges it). */
export const NO_CHANGE_REASON = "no files changed since the goal's base ref";

const firstLine = (text: string): string => text.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "";

/** HEAD's commit in `cwd` (a new goal's base ref), or null when there is none (not a repository, unborn HEAD, git failed). */
export async function readGoalBaseRef(git: GoalGit, cwd: string): Promise<string | null> {
  try {
    const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], cwd, GOAL_GIT_MS);
    const sha = head.stdout.trim();
    return head.code === 0 && BASE_REF_RE.test(sha) ? sha : null;
  } catch {
    // A git that cannot spawn has no base ref to offer; the command says so.
    return null;
  }
}

/** The goal's judgement of one testsPass outcome: green or nothing affected passes; a failing test or a collection error fails. */
function judge(outcome: GoalTestsOutcome): { readonly outcome: GoalVerifyResult["outcome"]; readonly reasons: readonly string[] } {
  if (outcome.kind === "not-run") {
    return { outcome: "unavailable", reasons: outcome.reasons.length > 0 ? outcome.reasons : ["testsPass did not run"] };
  }
  const scoped = outcome.scoped;
  if (scoped.kind === "no-affected") return { outcome: "pass", reasons: [`testsPass: ${scoped.note}`] };
  if (scoped.kind !== "ran") {
    // Planning, slot, timeout, abort and error outcomes judged nothing: the engine's own reason.
    return { outcome: "unavailable", reasons: [judgeScoped(scoped, undefined).reason ?? `testsPass: ${scoped.kind}`] };
  }
  const run = scoped.result;
  const note = run.note === undefined ? [] : [run.note];
  if (run.failingIds.length > 0) return { outcome: "fail", reasons: [...run.failingIds.map((id) => `failing test: ${id}`), ...note] };
  if (run.collectionError) {
    return { outcome: "fail", reasons: [`the tests could not be collected (exit ${scoped.exitCode}): ${run.note ?? "no details"}`] };
  }
  if (!run.complete) {
    // Exit 0 without a full inventory cannot be judged; a non-zero exit without one is a broken run the agent must fix.
    return scoped.exitCode === 0
      ? { outcome: "unavailable", reasons: [`the test result is incomplete: ${run.note ?? "no details"}`] }
      : { outcome: "fail", reasons: [`the test run exited ${scoped.exitCode} without a complete result: ${run.note ?? "no details"}`] };
  }
  const green = judgeScoped(scoped, undefined);
  return { outcome: "pass", reasons: [green.evidence, green.note].filter((line): line is string => line !== undefined && line !== "") };
}

export function createGoalHardGate(deps: GoalHardGateDeps): GoalHardGate {
  const unavailable = (reason: string, changedPaths: readonly string[] = [], changedDigest = ""): GoalVerifyResult =>
    ({ outcome: "unavailable", reasons: [reason], changedPaths, changedDigest });
  const git = async (args: readonly string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> => {
    try {
      return await deps.git(args, cwd, GOAL_GIT_MS);
    } catch (error) {
      return { code: null, stdout: "", stderr: errorText(error) };
    }
  };
  const aborted = (signal: AbortSignal): void => {
    if (signal.aborted) throw new Error("router goal: the hard gate was aborted");
  };

  /** A file's size and mtime, standing for content that is not read. */
  const statOf = (info: GoalFileInfo): string => `stat:${info.size}:${info.mtimeMs}`;

  /** What stands for an opened file's content: its `fstat` decides whether it is read, and how much (`limit`, at most the cap). */
  async function readOpened(opened: GoalOpenFile, limit: number, budget: { left: number }, signal: AbortSignal): Promise<string> {
    // The path may have been swapped since lstat (a FIFO, a device, a file that grew): only a regular file within the limit is read.
    if (opened.stat.kind !== "file") return "special";
    if (opened.stat.size > limit) return statOf(opened.stat);
    let bytes: Uint8Array | null;
    try {
      // One byte more than the limit shows a file that grew past it while it was read.
      bytes = await opened.read(limit + 1);
    } catch {
      // A read that throws is an unreadable file (the port answers null for one; a throw is recorded the same way).
      bytes = null;
    }
    // A read the round's abort cut short is no content: the gate stops (the caller closes the descriptor).
    aborted(signal);
    if (bytes === null) return "absent";
    budget.left = Math.max(0, budget.left - bytes.length);
    return bytes.length > limit ? statOf(opened.stat) : createHash("sha256").update(bytes).digest("hex");
  }

  /**
   * What stands for one file's content in the digest. Nothing here blocks or runs long: only a regular file within the size cap
   * and the round's remaining `budget` is opened, and only what its open descriptor's `fstat` shows is a regular file within that
   * limit is read (a FIFO or device would never end); the descriptor is always closed. A symlink contributes its target string;
   * a larger file, or one that no longer fits the budget, its size and mtime.
   */
  async function contentOf(path: string, budget: { left: number }, signal: AbortSignal): Promise<string> {
    const info = await deps.lstat(path);
    if (info === null) return "absent";
    if (info.kind === "other") return "special";
    if (info.kind === "symlink") {
      const target = await deps.readlink(path);
      return target === null ? "link:unreadable" : `link:${createHash("sha256").update(target).digest("hex")}`;
    }
    const limit = Math.min(GOAL_DIGEST_MAX_FILE_BYTES, budget.left);
    if (info.size > limit) return statOf(info);
    const opened = await deps.openRead(path, { signal });
    if (opened === null) return "absent";
    try {
      aborted(signal);
      return await readOpened(opened, limit, budget, signal);
    } finally {
      await opened.close();
    }
  }

  /** What stands for a file beyond GOAL_DIGEST_MAX_FILES: its `lstat` kind, size and mtime (nothing is opened). */
  async function statContentOf(path: string): Promise<string> {
    const info = await deps.lstat(path);
    return info === null ? "absent" : `${info.kind}:${statOf(info)}`;
  }

  /**
   * sha256 over each changed path, its status and its content's stand-in ({@link contentOf}). At most
   * GOAL_DIGEST_MAX_ROUND_BYTES are read in all; only the first GOAL_DIGEST_MAX_FILES files are opened (or their link read), the
   * others contribute their `lstat` kind, size and mtime, and the count of them is folded in. Aborts between files.
   */
  async function digestOf(files: readonly ChangedFile[], top: string, signal: AbortSignal): Promise<string> {
    const hash = createHash("sha256");
    const budget = { left: GOAL_DIGEST_MAX_ROUND_BYTES };
    let index = 0;
    for (const file of files) {
      aborted(signal);
      const content = index < GOAL_DIGEST_MAX_FILES ? await contentOf(file.path, budget, signal) : `uninspected:${await statContentOf(file.path)}`;
      index += 1;
      hash.update(`${relativePath(top, file.path)}\0${file.status}\0${content}\n`);
    }
    aborted(signal);
    if (files.length > GOAL_DIGEST_MAX_FILES) hash.update(`uninspected\0${files.length - GOAL_DIGEST_MAX_FILES}\n`);
    return hash.digest("hex");
  }

  return async ({ cwd, baseRef, signal }) => {
    aborted(signal);
    if (!BASE_REF_RE.test(baseRef)) return unavailable("the goal's base ref is not a commit id");
    const topRun = await git(["rev-parse", "--show-toplevel"], cwd);
    const topLine = firstLine(topRun.stdout);
    if (topRun.code !== 0 || topLine === "") {
      return unavailable(`the session directory is not in a git repository: ${firstLine(topRun.stderr) || "git rev-parse failed"}`);
    }
    const top = resolve(topLine);
    const base = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseRef}^{commit}`], top);
    if (base.code !== 0) return unavailable(`the goal's base ref ${baseRef} is not a commit of ${top}`);
    aborted(signal);
    const diff = await git(["diff", "--name-status", "-z", "-M", baseRef, "--"], top);
    const tracked = diff.code === 0 ? parseNameStatusZ(diff.stdout, top) : undefined;
    if (tracked === undefined) {
      return unavailable(`the changes since ${baseRef} could not be read: ${firstLine(diff.stderr) || "unexpected git diff output"}`);
    }
    const others = await git(["ls-files", "--others", "--exclude-standard", "-z"], top);
    if (others.code !== 0) return unavailable(`the untracked files could not be listed: ${firstLine(others.stderr) || "git ls-files failed"}`);
    const byPath = new Map<string, ChangedFile>();
    for (const file of tracked) byPath.set(file.path, file);
    for (const path of others.stdout.split("\0")) {
      if (path === "") continue;
      const absolute = resolve(top, path);
      if (!byPath.has(absolute)) byPath.set(absolute, { path: absolute, status: "??" });
    }
    const changedFiles = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const changedPaths = changedFiles.map((file) => relativePath(top, file.path)).sort();
    const changedDigest = await digestOf(changedFiles, top, signal);
    aborted(signal);
    // Nothing changed: nothing to test. The grader still judges; an unchanged digest counts as a stall (state.ts).
    if (changedFiles.length === 0) return { outcome: "pass", reasons: [NO_CHANGE_REASON], changedPaths, changedDigest };
    let tests: GoalTestsOutcome;
    try {
      tests = await deps.testsPass({ cwd, changedFiles, signal });
    } catch (error) {
      aborted(signal);
      return unavailable(`testsPass failed: ${errorText(error)}`, changedPaths, changedDigest);
    }
    const judged = judge(tests);
    return { outcome: judged.outcome, reasons: judged.reasons, changedPaths, changedDigest };
  };
}

/** `path` relative to `top` with "/" separators (the form the grader prompt and the status show). */
function relativePath(top: string, path: string): string {
  return relative(top, path).split(sep).join("/");
}
