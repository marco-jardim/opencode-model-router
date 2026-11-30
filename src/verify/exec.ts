/**
 * The single process layer for verification: every command runs through
 * `runShell` (a shell string) or `runArgv` (argv, no shell), which share one
 * implementation of the deadline, abort, output cap and tree kill.
 *
 * `child_process.exec` with `timeout` (or `signal`) only signals the shell it
 * spawned. Test commands are process trees — `cmd /c npm test` -> npm -> vitest
 * -> one worker per core — so killing the shell orphans everything below it,
 * and the "aborted" baseline keeps every core busy until the suite finishes on
 * its own. On a timeout or abort this kills the whole tree instead: on Windows
 * through pinned handles (`killLiveTree`, #256: never `taskkill /T`, which
 * follows parent PIDs at kill time, reused ones too), on POSIX the process group.
 *
 * Lifecycle guarantees (G4, docs/qa/verification-resource-budget/phase-1.2.md):
 * - The promise always resolves, never rejects, and settles at most
 *   KILL_GRACE_MS after a kill even when a descendant that escaped the kill
 *   still holds the output pipes (they are then force-closed).
 * - A deadline or abort that arrives after the direct child exited still
 *   reaches what it left running (POSIX: its process group; Windows: a
 *   creation-time-bounded sweep of its children, see `armSweeper`), without
 *   ever signalling a PID that may have been recycled.
 * - `timedOut` is true when the deadline or abort fired while something still
 *   held the run (the command, a descendant it left running, or the held
 *   pipes), so a kill was attempted. A case that cannot be told apart counts as
 *   a kill (fail-closed): on Windows, the grace settling the run while a sweep
 *   that pinned trees is still reporting, even if the leftover exited on its
 *   own during the grace (QA-1.2-24, QA-1.2-28). An abort that finds nothing
 *   left running is a no-op: the natural result stands.
 * - POSIX: when a run settles, whatever the command left in its process group
 *   (a background job, an unref'd child) is killed, so a normal exit leaves
 *   nothing running outside the slot either (QA-G-5). A `setsid` escapee is
 *   not reached. Windows sweeps only for a deadline or abort (the sweep costs a
 *   PowerShell start per run), so there a normal exit's leftovers survive
 *   (a documented limit, docs/VERIFICATION.md "Process limits").
 * - Runs still in flight when opencode exits are killed from one
 *   `process.once("exit")` hook: on POSIX their process groups (QA-1.2-6), on
 *   Windows the tree of each direct child that has not exited (QA-1.2-18).
 *   libuv's kill-on-close job does not do this on Windows: its job allows
 *   silent breakaway, so it holds only the processes libuv spawned itself. It
 *   ends the direct child (cmd.exe) but not the tree below it (npm, vitest).
 *   Not covered: death by an unhandled signal (the host's SIGTERM/SIGHUP/Ctrl-C
 *   policy), which skips `exit` hooks and remains opencode's concern, and on
 *   Windows what an already-exited direct child left running (only the sweep
 *   reaches that). #189 R2-pre-2: for v2 plan-task verifications the executor
 *   records each root through `onSpawn`/`onSettle` and, at the next activation,
 *   ends what a dead server left running with `killRecordedTrees`.
 */
import { execFile, spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { constants as osConstants, setPriority, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { SlotEnv } from "../executor/slots/env";
import type { ArgvSeam, ExecOptions, ExecSeam, SpawnedProcess } from "./types";

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
  /**
   * True when the deadline or the abort signal fired while something still
   * held the run and a kill was attempted. Fail-closed: a leftover that exited
   * on its own during the kill grace, while a sweep that pinned trees was still
   * reporting, also counts (see the header's G4 bullet).
   */
  timedOut: boolean;
}

export interface RunOptions extends ExecOptions {
  /**
   * Deadline in ms. Callers must bound every run with `timeoutMs` or `signal`;
   * when both are absent the run gets DEFAULT_TIMEOUT_MS (120 s, the same
   * default as `DeterministicDeps.timeoutMs`). `Infinity` explicitly means no
   * deadline, `NaN` counts as absent, values <= 0 expire at once, and values
   * above the 2^31-1 ms timer limit (~24.8 days) are clamped to it.
   */
  timeoutMs?: number;
  /**
   * Per-stream cap in characters (UTF-16 code units). Output past it is
   * dropped and a `[stdout truncated at <n> chars]` line is appended to stderr.
   * Default 10 MB.
   */
  maxBuffer?: number;
}

/** A diagnostic hook must never affect spawning, cancellation or settlement (including injected hooks). */
function observeProcess(opts: RunOptions, event: "prepare" | "start" | "end", result = "error"): void {
  try {
    if (event === "end") opts.service?.end(result);
    else opts.service?.[event]();
  } catch { /* Diagnostics only. */ }
}

/** #189 R2-pre-2: the spawn hooks follow the same rule as the diagnostic hooks: a throw never reaches the run. */
function reportProcess(opts: RunOptions, event: "onSpawn" | "onSettle", root: SpawnedProcess): void {
  try {
    opts[event]?.(root);
  } catch { /* A journal failure never affects the run. */ }
}

export const DEFAULT_TIMEOUT_MS = 120_000;
/** After a kill, the longest the result waits for the output pipes to close. */
export const KILL_GRACE_MS = 2000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
/** Windows: pipes still open this long after the child exited arm the orphan sweeper. */
const SWEEP_ARM_MS = 200;
/**
 * Windows: the most the sweeper's kill phase may take before it is abandoned.
 * It only bounds a hung sweeper: by then the kill grace has already settled the
 * run, so a late kill costs the run nothing, while a short limit turned a slow
 * sweep under normal-priority CPU saturation into no kill at all (QA-1.2-14).
 * On a saturated 4-core CI runner, the first sweep of the job (a cold
 * PowerShell start and the first CIM query) killed 28.7 s after the kill was
 * requested, 1.3 s inside the former 30 s limit (phase 3.1, CI round 3).
 * Exported for tests.
 */
export const SWEEP_TIMEOUT_MS = 60_000;
/**
 * Windows: the most the tree kill of a live direct child (`endLiveTrees`) may
 * take before it is abandoned and the child alone is killed through its handle;
 * the bound `taskkill /T` had before #256. Exported for tree.ts and git-tools.ts.
 */
export const TREE_KILL_TIMEOUT_MS = 5000;
/**
 * Windows: the most the exit hook's single tree kill (one PowerShell for every
 * tree, #256; `taskkill /T` before) may delay opencode's exit, and only when a
 * verification is in flight: with none, the hook spawns nothing. Under
 * normal-priority CPU saturation taskkill took up to 3.4 s, and a 2 s limit left
 * part of a tree running (QA-1.2-21); this is the last chance to reach those
 * trees. A load that slows the kill past this limit can still leave part of a
 * tree (a G4 known limit); each root it did not end is then killed alone.
 */
const EXIT_TREE_KILL_TIMEOUT_MS = 10_000;
/** Printed by the sweeper once pinning is done; its absence means the sweep did not run. */
const SWEEP_MARKER = "pinned";
/** Windows: clock tolerance between Date.now() and the kernel's creation times. */
const SWEEP_CLOCK_SLACK_MS = 50;

const isWin = process.platform === "win32";
/**
 * Windows tools by absolute path: a bare name is looked up in the working
 * directory before PATH (libuv), and that directory is the user's project.
 */
const SYSTEM32 = process.env.SystemRoot ? join(process.env.SystemRoot, "System32") : undefined;
const DEFAULT_POWERSHELL = SYSTEM32 ? join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";

/** Run `command` through the platform shell (`cmd.exe` / `/bin/sh`). */
export function runShell(command: string, opts: RunOptions = {}): Promise<ShellResult> {
  observeProcess(opts, "prepare");
  // POSIX low priority: `nice -n 10 -- /bin/sh -c <command>` is exactly what
  // `shell: true` would spawn, just prefixed, so the command string keeps its
  // shell semantics and is never re-quoted. niceness is inherited by every
  // descendant from birth, so there is no startup race on POSIX.
  if (opts.lowPriority && !isWin) return run("nice", ["-n", "10", "--", "/bin/sh", "-c", command], false, opts);
  return run(command, [], true, opts);
}

/**
 * Windows: a batch file name, in any case and with the trailing dots and
 * spaces that Windows strips from a file name.
 */
const BATCH_FILE = /\.(cmd|bat)[. ]*$/i;
/** What Node itself returns for a batch file spawned without a shell. */
const BATCH_REFUSED = "exec failed: Error: spawn EINVAL (batch files must run through runShell)";

/**
 * Spawn `file` with `args` and no shell: arguments reach the child
 * byte-for-byte. On Windows a `.cmd`/`.bat` target is refused before anything
 * is spawned, as a spawn error (`code: 1`, `spawn EINVAL` on stderr) — run
 * batch files through `runShell` instead.
 *
 * CreateProcess runs a batch file through cmd.exe, which re-parses the
 * arguments, so `"&calc&"` would run `calc` (BatBadBut, CVE-2024-27980). Node
 * refuses such a spawn with EINVAL; Bun, which opencode loads the plugin in,
 * does not, so the check is made here for both runtimes (QA-1.2-17). A bare
 * name cannot reach a batch file: the runtime resolves it with `.com` and
 * `.exe` only (a bare `probe` beside `probe.cmd` is ENOENT under both), and
 * the argv adapters pass absolute `.js`/`.exe` targets.
 */
export function runArgv(file: string, args: readonly string[], opts: RunOptions = {}): Promise<ShellResult> {
  observeProcess(opts, "prepare");
  if (isWin && BATCH_FILE.test(file)) {
    observeProcess(opts, "end");
    return Promise.resolve({ code: 1, stdout: "", stderr: BATCH_REFUSED, timedOut: false });
  }
  // `--` keeps a target whose name starts with "-" from being read as a nice option.
  if (opts.lowPriority && !isWin) return run("nice", ["-n", "10", "--", file, ...args], false, opts, file);
  return run(file, [...args], false, opts);
}

// Compile-time proof that both entry points satisfy the injection seams.
export const execSeam: ExecSeam = runShell;
export const argvSeam: ArgvSeam = runArgv;

/**
 * @param niceTarget set when `file` is `nice` wrapping this argv target: nice
 *   reports a target it cannot exec as exit 127/126 instead of a spawn error.
 */
function run(file: string, args: string[], shell: boolean, opts: RunOptions, niceTarget?: string): Promise<ShellResult> {
  if (opts.signal?.aborted) {
    observeProcess(opts, "end", "interrupted");
    return Promise.resolve({ code: 1, stdout: "", stderr: "", timedOut: true });
  }
  const deadline = deadlineOf(opts);
  return new Promise((resolve) => {
    const limit = opts.maxBuffer === undefined || Number.isNaN(opts.maxBuffer) ? DEFAULT_MAX_BUFFER : Math.max(0, opts.maxBuffer);
    const out = capture(limit);
    const err = capture(limit);
    const notes: string[] = [];
    let killRequested = false;
    /** The deadline or abort ended something: the command, a leftover descendant or the pipes. */
    let killed = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitedAt = 0;
    let closed = false;
    let closeCode: number | null = null;
    let settled = false;
    let groupGone = false;
    let sweeper: Sweeper | undefined;
    let swept = false;
    let sweepPending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let armTimer: ReturnType<typeof setTimeout> | undefined;
    /** Windows (#256): the tree kill of the live direct child has not reported yet. */
    let treeKilling = false;
    /** Windows (#256 L1): that kill pinned the child, so killing the child directly no longer puts its tree out of reach. */
    let treePinned = false;
    /** Windows (#256 L2): the run settled while its tree kill ran; `onSettle` waits for that kill's report. */
    let settleDeferred = false;
    const spawnedAt = Date.now();
    /** When `spawn` returned: the direct child was created no later (#256: the window its pin checks). */
    let launchedAt = spawnedAt;
    let child: ChildProcess;
    try {
      const spawnOptions: SpawnOptions = {
        cwd: opts.cwd,
        env: opts.envMode === "replace" ? { ...opts.env } : mergeEnv(opts.env, opts.cwd),
        shell,
        windowsHide: true,
        // Its own process group on POSIX, so the whole tree can be signalled at once.
        detached: !isWin,
        stdio: ["ignore", "pipe", "pipe"],
      };
      observeProcess(opts, "start");
      child = spawn(file, args, spawnOptions);
      launchedAt = Date.now();
    } catch (e) {
      observeProcess(opts, "end");
      resolve({ code: 1, stdout: "", stderr: `exec failed: ${String(e)}`, timedOut: false });
      return;
    }
    const pid = child.pid;
    if (opts.lowPriority && isWin && pid) {
      // Windows low priority (Spike A, docs/qa/verification-resource-budget/phase-1.2.md):
      // lower the direct child right after spawn; descendants inherit the class
      // when they are created. The `start /BELOWNORMAL` wrapper was rejected
      // because it loses exit codes of `.cmd` targets such as npm.cmd.
      // Startup race: anything the child spawns before this call runs at normal
      // priority. The window is the few microseconds between CreateProcess and
      // this line, before the child has even loaded its runtime, so in practice
      // no grandchild exists yet — but it is not a guarantee.
      try {
        setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
      } catch (e) {
        // The child may already have exited; the run itself is unaffected.
        notes.push(`[low priority not applied: ${String(e)}]`);
      }
    }
    // After the priority call, which must follow the spawn as closely as possible.
    const trackToken = Symbol("run");
    /** #256: the live direct child as the tree kill pins it (its pid and the window of its creation time). */
    const root = pid ? liveRoot(pid, spawnedAt, launchedAt) : undefined;
    if (pid) track(pid, trackToken, isWin && root ? { child, root } : undefined);
    // #189 R2-pre-2: the root is reported before any output is read, so a journal holds it before the run can settle.
    const spawned: SpawnedProcess | undefined = pid
      ? { pid, startedAtMs: spawnedAt, pgid: isWin ? null : pid, deadlineMs: deadline ?? null }
      : undefined;
    if (spawned !== undefined) reportProcess(opts, "onSpawn", spawned);
    // A StringDecoder per stream, so a multi-byte character split across two
    // chunks is not turned into U+FFFD.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    // Output past the cap is dropped rather than failing the run; the verdict
    // is parsed from the summary lines, which runners print last only when the
    // run completes, so truncation degrades to "unknown output", never a pass.
    child.stdout?.on("data", (s: string) => out.push(s));
    child.stderr?.on("data", (s: string) => err.push(s));

    const finish = (code: number | null, error?: unknown) => {
      if (settled) return;
      settled = true;
      observeProcess(opts, "end", opts.signal?.aborted ? "interrupted" : killed ? "timed-out" : error ? "error" : code === 0 ? "pass" : "fail");
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(armTimer);
      opts.signal?.removeEventListener("abort", kill);
      // Windows keeps the child tracked until its `exit`: one that outlived
      // the grace is exactly what the exit hook must still end.
      if (!isWin && pid) {
        // QA-G-5: a run that ended normally may have left background members
        // in its group (`cmd &`, an unref'd child). They would keep running
        // outside the slot, so they are ended with the run. The same guards
        // as the late kill: the group was not seen empty and the entry is
        // still ours (QA-1.2-27). A `setsid` escapee is not in the group.
        if (!groupGone && ownsTracked(pid, trackToken) && groupAlive(pid)) signalGroup(pid, "SIGKILL");
        untrack(pid, trackToken);
      }
      // A sweep that is killing must finish, but must not keep opencode alive
      // (QA-1.2-19); one that is only armed is released.
      if (sweeper && sweepPending) sweeper.unref();
      else sweeper?.dispose();
      // #256 L2: while the tree kill runs, the root may still be alive: a journal keeps it until that kill reported.
      if (spawned !== undefined && treeKilling) settleDeferred = true;
      else if (spawned !== undefined) reportProcess(opts, "onSettle", spawned);
      let finalCode = killed ? code || 1 : code ?? 1;
      let stderr = err.text;
      if (niceTarget && !killed && (code === 126 || code === 127) && stderr.startsWith("nice:")) {
        // The same contract as a direct spawn: code 1 and the errno in stderr.
        stderr = `exec failed: spawn ${niceTarget} ${code === 127 ? "ENOENT" : "EACCES"} (${stderr.trim()})`;
        finalCode = 1;
      }
      if (error) stderr += String(error);
      if (out.truncated) notes.push(`[stdout truncated at ${limit} chars]`);
      if (err.truncated) notes.push(`[stderr truncated at ${limit} chars]`);
      for (const note of notes) stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}${note}\n`;
      resolve({ code: finalCode, stdout: out.text, stderr, timedOut: killed });
    };

    const onSwept = (pids: number[], unavailable?: string, incomplete: readonly string[] = []) => {
      sweepPending = false;
      // Reported only while the run is still pending; after the grace settled
      // it there is no result left to carry the note.
      if (unavailable && !settled) notes.push(`[orphan sweep unavailable: ${unavailable}]`);
      if (pids.length > 0) {
        killed = true;
        notes.push(`[killed ${pids.length} process tree(s) left running by the exited command: pid ${pids.join(", ")}]`);
      }
      // #246 L2: a tree the sweep could not see to its end may still have processes running.
      if (incomplete.length > 0 && !settled) notes.push(`[orphan sweep incomplete: ${incomplete.join("; ")}]`);
      if (closed) finish(closeCode);
    };
    /** Windows only: kill what the exited child left running (at most once per run). */
    const sweep = () => {
      if (swept || !pid) return;
      swept = true;
      sweeper ??= armSweeper(pid, spawnedAt, exitedAt);
      sweepPending = true;
      sweeper.kill(onSwept);
    };

    const onGrace = () => {
      if (settled) return;
      if (!closed) {
        // Something that survived the kill still holds the pipes: stop waiting
        // for it so neither the run nor its slot outlives the deadline.
        child.stdout?.destroy();
        child.stderr?.destroy();
        // #256: until the tree kill pinned the child, the child is left to it: killed first, its pid could be free
        // before the kill pins it, and its tree would be out of reach. That kill ends the child alone when it cannot
        // (its bound). Once pinned (L1), the pin keeps the pid bound to the child and its tree is still ended.
        if (!exited && (!treeKilling || treePinned)) child.kill("SIGKILL");
        killed = true;
        const holder = exited ? "a descendant still held them" : "the process did not exit";
        notes.push(`[output streams force-closed ${KILL_GRACE_MS} ms after the kill: ${holder}]`);
      } else if (sweepPending && sweeper && sweeper.pinnedCount() > 0) {
        // The pipes closed while the sweep had not reported yet (QA-1.2-24):
        // with trees pinned, its kill may be what closed them, so the result
        // must not read as a natural exit. A sweep that has pinned nothing
        // cannot have killed anything, and the natural result stands (QA-1.2-10).
        killed = true;
        notes.push("[orphan sweep still reporting at settle: it may have ended what held the pipes]");
      }
      finish(closed ? closeCode : exitCode);
    };

    const kill = () => {
      if (killRequested || settled) return;
      killRequested = true;
      grace = setTimeout(onGrace, KILL_GRACE_MS);
      grace.unref();
      if (!exited) {
        // Also taken when the OS already ended the child but libuv has not
        // delivered `exit` yet: indistinguishable here, so it counts as a kill.
        killed = true;
        treeKilling = isWin && root !== undefined;
        killTree(child, root, {
          // #256 L1: until libuv delivered `exit`, it holds the child's handle, so the pid the kill pinned is the child's.
          live: () => !exited,
          pinned: () => { treePinned = true; },
          reported: (report) => {
            treeKilling = false;
            // #256 M1: a kill that could not end the tree (Constrained Language Mode, no PowerShell) is reported.
            if (report !== undefined && root !== undefined && !settled) {
              const shortfall = treeKillShortfall(report, root.pid, exited);
              if (shortfall.unavailable !== undefined) notes.push(`[tree kill unavailable: ${shortfall.unavailable}; only the command was killed]`);
              if (shortfall.incomplete.length > 0) notes.push(`[tree kill incomplete: ${shortfall.incomplete.join("; ")}]`);
            }
            if (settleDeferred && spawned !== undefined) {
              settleDeferred = false;
              reportProcess(opts, "onSettle", spawned);
            }
          },
        });
        return;
      }
      // The direct child already exited, so its PID may be recycled: never
      // signal it. Only what it left running can remain.
      if (isWin) {
        sweep();
      } else if (pid && !groupGone && ownsTracked(pid, trackToken) && signalGroup(pid, "SIGKILL")) {
        // A group id is not reused while any member is alive, and `groupGone`
        // stops us once the group was seen empty. If the group emptied later
        // and a new run's group took the id, that run overwrote our entry, so
        // the ownership check skips its group (QA-1.2-27).
        killed = true;
        notes.push("[killed the process group left running by the exited command]");
      }
    };

    if (deadline !== undefined) timer = setTimeout(kill, deadline);
    opts.signal?.addEventListener("abort", kill, { once: true });

    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      exitedAt = Date.now();
      // #189 R2-pre-2: nothing the root started can be created after this (a journal bounds its children by it).
      if (spawned !== undefined) {
        try {
          opts.onExit?.(spawned, exitedAt);
        } catch { /* A journal failure never affects the run. */ }
      }
      // Windows: libuv has closed the child's handle, so its PID may be recycled from here on.
      if (isWin && pid) untrack(pid, trackToken);
      if (!isWin && pid && !groupAlive(pid)) {
        groupGone = true;
        untrack(pid, trackToken);
      }
      if (isWin && pid) {
        // Pipes still open shortly after exit mean a descendant holds them.
        // Arm the sweeper now (pinning its candidates) so a later deadline or
        // abort does not pay PowerShell's startup inside the G4 window; a kill
        // that raced the exit (the tree kill could not pin the child) is completed here too.
        armTimer = setTimeout(() => {
          if (closed || settled) return;
          if (killRequested) sweep();
          else sweeper ??= armSweeper(pid, spawnedAt, exitedAt);
        }, SWEEP_ARM_MS);
      }
    });
    child.on("error", (e) => finish(1, e));
    child.on("close", (code) => {
      closed = true;
      closeCode = code;
      clearTimeout(armTimer);
      // A sweep in flight decides whether the kill ended anything.
      if (sweepPending) return;
      finish(code);
    });
  });
}

/** The timer to arm, or undefined for none. Exported for tests. */
export function deadlineOf(opts: RunOptions): number | undefined {
  const t = opts.timeoutMs;
  if (t === undefined || Number.isNaN(t)) return opts.signal ? undefined : DEFAULT_TIMEOUT_MS;
  if (t === Infinity) return undefined;
  // setTimeout treats anything above 2^31-1 as 1 ms, which would kill at once.
  return Math.min(Math.max(t, 0), MAX_TIMER_MS);
}

interface SlotEnvHook {
  slotEnvFor(cwd: string, platform: NodeJS.Platform): SlotEnv | null;
  applySlotEnv(env: NodeJS.ProcessEnv, s: SlotEnv | null, platform: NodeJS.Platform): NodeJS.ProcessEnv;
}

/**
 * The slot-environment functions executor/slots/env.ts publishes when it loads. This file
 * is also loaded alone by Node's type stripping (no module resolution beyond node:
 * built-ins), so it reads the hook from globalThis instead of importing the module. Absent
 * (v1, or no executor loaded), nothing changes.
 */
function slotEnvHook(): SlotEnvHook | null {
  const hook: unknown = Reflect.get(globalThis, Symbol.for("omr.executor.slotEnvHook"));
  if (typeof hook !== "object" || hook === null) return null;
  const find: unknown = Reflect.get(hook, "slotEnvFor");
  const apply: unknown = Reflect.get(hook, "applySlotEnv");
  return typeof find === "function" && typeof apply === "function" ? (hook as SlotEnvHook) : null;
}

/**
 * Overrides merged over process.env. Windows environment names are
 * case-insensitive and Node keeps only one of two keys that differ in case
 * (the first in sort order, not the override), so an inherited key that
 * matches an override case-insensitively is dropped first.
 */
function mergeEnv(overrides: Record<string, string> | undefined, cwd?: string): NodeJS.ProcessEnv {
  const hook = cwd === undefined ? null : slotEnvHook();
  const slot = hook === null || cwd === undefined ? null : hook.slotEnvFor(cwd, process.platform);
  if (!slot && !overrides) return process.env;
  const env: NodeJS.ProcessEnv = slot && hook ? hook.applySlotEnv({ ...process.env }, slot, process.platform) : { ...process.env };
  if (!overrides) return env;
  for (const [key, value] of Object.entries(overrides)) {
    if (isWin) {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(env)) if (existing.toUpperCase() === upper) delete env[existing];
    }
    env[key] = value;
  }
  return env;
}

interface Capture {
  text: string;
  truncated: boolean;
  push(s: string): void;
}

function capture(limit: number): Capture {
  const c: Capture = {
    text: "",
    truncated: false,
    push(s) {
      if (c.truncated) return;
      const room = limit - c.text.length;
      if (s.length <= room) {
        c.text += s;
        return;
      }
      let cut = Math.max(room, 0);
      // Do not keep half of a surrogate pair.
      const last = s.charCodeAt(cut - 1);
      if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut--;
      c.text += s.slice(0, cut);
      c.truncated = true;
    },
  };
  return c;
}

/** What a run hands its kill (#256): whether the child is still its own, and the Windows tree kill's callbacks. */
interface TreeKillHooks {
  /** The child's `exit` has not been seen (L1: the kill goes ahead only then). */
  live(): boolean;
  /** The tree kill pinned the child. */
  pinned(): void;
  /** Runs once: with the Windows tree kill's report once it has one, at once (without one) elsewhere. */
  reported(report?: LiveTreeKill): void;
}

function killTree(child: ChildProcess, root: LiveRoot | undefined, hooks: TreeKillHooks): void {
  const pid = child.pid;
  if (!pid) {
    hooks.reported();
    // The spawn failed and its `error` (which settles the run) is still to be
    // emitted on a later tick. Node throws EINVAL for a kill of a process that
    // never started; it must not escape the abort listener or the timer.
    try {
      child.kill("SIGKILL");
    } catch {
      // Nothing is running; the pending `error` settles the run.
    }
    return;
  }
  if (isWin && root !== undefined) {
    // #256: the child's tree through pinned handles. A child that exited before its pin was confirmed is not killed
    // (L1), and the exit handler sweeps what it left running.
    killLiveTree(child, root, (report) => hooks.reported(report), { live: hooks.live, onPinned: hooks.pinned });
    return;
  }
  hooks.reported();
  if (isWin) {
    child.kill();
    return;
  }
  // No group (already reaped or never detached): fall back to the direct child.
  if (!signalGroup(pid, "SIGKILL")) child.kill("SIGKILL");
}

// Runs still in flight are killed when opencode exits.
// - POSIX (QA-1.2-6): the process group of each run. Detached children lead
//   their own group and session, so a terminal hang-up or Ctrl-C that ends
//   opencode never reaches them.
// - Windows (QA-1.2-18): the tree of each direct child that has not exited.
//   libuv's kill-on-close job ends the direct child only. Until the child's
//   `exit`, libuv holds its process handle, so its PID cannot be recycled.
// Each entry is owned by the run that tracked it (QA-1.2-23): POSIX untracks a
// group both at `exit` and at settle, and its id may be recycled in between by
// a new run's group. That run overwrites the entry, and the old run's second
// untrack must not delete it, so only the owner's token deletes an entry.
// The same token keeps a run's late kill off a recycled id taken by another
// run of this process (QA-1.2-27). Not fixable without pidfd: if a group
// empties after `exit` and its id is recycled by an unrelated group (not one
// of our runs), the late kill or this hook can signal that group (it needs a
// `setsid` escapee holding the pipes plus PID wrap-around).
/** Windows (#256): what the exit hook needs to end a run's tree: its direct child (the fallback) and its pin. */
interface TrackedChild {
  readonly child: ChildProcess;
  readonly root: LiveRoot;
}
interface TrackedRun {
  readonly token: symbol;
  readonly live?: TrackedChild;
}
const tracked = new Map<number, TrackedRun>();
/**
 * Windows (#256 N4): the children whose tree kill (`endLiveTrees` with a child: the snapshot's git, a bounded process,
 * a run's live child) is still in flight, so the exit hook ends their trees too if opencode exits first.
 */
const inFlight = new Set<TrackedChild>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", killTrackedProcesses);
}

function track(pid: number, token: symbol, live?: TrackedChild): void {
  tracked.set(pid, live === undefined ? { token } : { token, live });
  installExitHook();
}

function untrack(pid: number, token: symbol): void {
  if (ownsTracked(pid, token)) tracked.delete(pid);
}

/** The entry for `pid` is still the one `token`'s run tracked. */
function ownsTracked(pid: number, token: symbol): boolean {
  return tracked.get(pid)?.token === token;
}

/** The tracking helpers, for unit tests only (QA-1.2-23, QA-1.2-27). */
export const trackingForTests = {
  track,
  untrack,
  ownsTracked,
  isTracked: (pid: number): boolean => tracked.has(pid),
};

/** The `exit` hook: synchronous, as `exit` listeners must be. */
function killTrackedProcesses(): void {
  const runs = [...tracked.entries()];
  tracked.clear();
  const pending = [...inFlight];
  inFlight.clear();
  if (!isWin) {
    for (const [pgid] of runs) signalGroup(pgid, "SIGKILL");
    return;
  }
  const byPid = new Map<number, TrackedChild>();
  for (const [, run] of runs) if (run.live !== undefined) byPid.set(run.live.root.pid, run.live);
  // N4: a child whose tree kill is still in flight, while its `exit` has not been seen (its handle is still open).
  for (const p of pending) if (p.child.exitCode === null && p.child.signalCode === null && !byPid.has(p.root.pid)) byPid.set(p.root.pid, p);
  const live = [...byPid.values()];
  if (live.length === 0) return;
  // #256: one tree kill (one PowerShell, one snapshot) for every tree, so the hook delays opencode's exit by at most
  // EXIT_TREE_KILL_TIMEOUT_MS however many runs are in flight; never `taskkill /T`. Each child is still held by its
  // libuv handle, so its pid is its own. A child the kill did not end is killed alone, through that handle. L3: the
  // roots are ended one after the other (`Stop-Trees`), each with its follow-up rounds, inside that one bound.
  let ended: readonly number[] = [];
  try {
    ended = endLiveTreesSync(live.map((l) => l.root), EXIT_TREE_KILL_TIMEOUT_MS).ended;
  } catch { /* Each child is killed alone below. */ }
  for (const { child, root } of live) {
    if (ended.includes(root.pid)) continue;
    try {
      child.kill();
    } catch { /* Exited meanwhile. */ }
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface Sweeper {
  /**
   * Kill the pinned trees; `done` receives the PIDs at the top of each tree the
   * sweeper ended (a live root, or the children of a root that exited), when
   * the sweep could not run, why, and (#246 L2) each root whose tree it could
   * not see to its end, as `pid <root> (<why>)`. Never throws.
   */
  kill(done: (pids: number[], unavailable?: string, incomplete?: readonly string[]) => void): void;
  /** How many trees the sweeper reported pinned; 0 until its marker arrives. */
  pinnedCount(): number;
  /** Release the pins without killing anything. */
  dispose(): void;
  /**
   * The run settled while the kill is in flight: let the sweeper finish, but
   * stop it (its process handle and pipes) from keeping opencode alive.
   */
  unref(): void;
}

/** Node's child pipes are `net.Socket`s with `unref`; another runtime's may lack it. */
function unrefStream(stream: object | null): void {
  if (stream && "unref" in stream && typeof stream.unref === "function") stream.unref();
}

let powershell = DEFAULT_POWERSHELL;

/**
 * The cwd of every helper PowerShell (the orphan sweep, the dead-tree sweep, the tree kill). Never the host's cwd: that
 * is the user's project, and PowerShell writes its module-analysis cache relative to its cwd when it cannot resolve
 * LocalAppData (QA-G-9: a redirected USERPROFILE, as the tests' home guard and the e2e harness do). Never the temp
 * directory either (#256 follow-up): that may be a caller's or a test's own directory, and a PowerShell still running
 * there keeps it busy (EBUSY), as the tree kill's handshake did while a synchronous `rmSync` blocked the event loop that
 * would have answered it. LocalAppData first: never removed, not the temp directory (that is its `Temp` child), and a
 * cache written relative to it lands where PowerShell keeps it anyway, so a cmdlet sweep finds it warm (measured under
 * the home guard: 0.65 s per start there, ~31 s in the temp or the Windows directory, which keep no usable cache). Then
 * the Windows directory, the PowerShell executable's own directory, and only without any of them the temp directory.
 * A candidate is used only when it is an existing absolute directory outside the temp directory.
 */
export function helperCwd(): string {
  const temp = tmpdir();
  const usable = (dir: string | undefined): dir is string => {
    if (dir === undefined || dir === "" || !isAbsolute(dir)) return false;
    const below = relative(temp, dir);
    if (below === "" || (!below.startsWith("..") && !isAbsolute(below))) return false;
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  const candidates = [process.env.LOCALAPPDATA, process.env.SystemRoot, isAbsolute(powershell) ? dirname(powershell) : undefined];
  return candidates.find(usable) ?? temp;
}

/** Test-only: run the sweeper with another executable; undefined restores the default. */
export function setSweeperExecutableForTests(file: string | undefined): void {
  powershell = file ?? DEFAULT_POWERSHELL;
}

// ---- PowerShell functions both Windows sweeps run (#246: shared by armSweeper and the dead-tree sweep) -----------------

/**
 * #239: a CreationDate is WMI's DMTF text (`yyyymmddHHMMSS.mmmmmm+UUU`: the local wall time and its offset in minutes at
 * that instant), converted with its own offset, so a local time in the hour a DST change repeats keeps its instant. A
 * [datetime] (Process.StartTime, Get-Date) carries its instant and goes through UTC. Whole milliseconds, truncated as
 * `ToUnixTimeMilliseconds` truncates; -1 when there is no time or it cannot be read.
 */
const PS_MS = "function Ms($d) { if ($null -eq $d) { return [long]-1 }; if ($d -is [string]) { if (-not ($d -match '^(\\d{14})\\.(\\d{3})\\d{3}([+-]\\d{3})$')) { return [long]-1 }; $w = [DateTime]::ParseExact($Matches[1], 'yyyyMMddHHmmss', [Globalization.CultureInfo]::InvariantCulture); return [long](([DateTimeOffset]::new($w, [TimeSpan]::Zero)).ToUnixTimeMilliseconds() + [long]$Matches[2] - 60000 * [long]$Matches[3]) }; ([DateTimeOffset]($d.ToUniversalTime())).ToUnixTimeMilliseconds() }";

/**
 * L4: `gone` only when no process holds the pid any more (ArgumentException), or the one holding it started outside the
 * window; any other failure (access denied) is `alive`. It runs under the script's own preference ('Stop'). #239: one
 * started outside the window but no later than `$seen` (when the snapshot or query that recorded the pid ran) is the
 * process recorded there, its start disagreeing with its record: `unattributed`, never pinned.
 */
const PS_PIN = "function Pin($id, $from, $to, $seen) { try { $p = [Diagnostics.Process]::GetProcessById([int]$id); $null = $p.Handle; $s = Ms $p.StartTime; if ($s -ge $from -and $s -le $to) { return $p }; if ($null -ne $seen -and $s -le $seen) { return 'unattributed' }; return 'gone' } catch [ArgumentException] { return 'gone' } catch { try { $null = [Diagnostics.Process]::GetProcessById([int]$id); return 'alive' } catch [ArgumentException] { return 'gone' } catch { return 'alive' } } }";

/**
 * The orphan sweeper's head (armSweeper): its preference, language-mode check and functions. Single quotes only. `Ms` and
 * `Pin` are the dead-tree sweep's own; `EndRoot` mirrors its `Tree` and `EndTree` without their slot attribution and
 * reports (a live run has no slot to name and nothing to park). `EndRoot` and `Stop-Trees` read `$byParent` and `$snap`
 * (ORPHAN_SWEEP_SNAPSHOT) when they run.
 */
const ORPHAN_SWEEP_FUNCTIONS: readonly string[] = [
  "$ErrorActionPreference = 'Stop'",
  "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 3 }",
  PS_MS,
  PS_PIN,
  // The children of the exited direct child `$ppid` created in its lifetime [$from, $to], through WMI (DMTF times),
  // each pinned against its own creation time (+-1 ms, within the window).
  "function Roots($ppid, $from, $to) { foreach ($c in @(Get-WmiObject -Class Win32_Process -Filter ('ParentProcessId=' + $ppid) -Property ProcessId,CreationDate)) { try { $t = Ms $c.CreationDate; if ($t -ge $from -and $t -le $to) { $p = Pin $c.ProcessId ([Math]::Max([long]$from, $t - 1)) ([Math]::Min([long]$to, $t + 1)) $null; if ($p -is [Diagnostics.Process]) { $p } } } catch { $null = $_ } } }",
  // #246: the tree of pinned root `$p` as the snapshot shows it, breadth first: a child is admitted only when it was created
  // strictly after its parent (whole milliseconds); one created before (the child of an earlier owner of its parent's PID,
  // or a clock stepped back), in the same millisecond or at an unknown time is never reached, nor what it started. Each
  // admitted process is pinned against its own snapshot creation time (+-1 ms, no later than the snapshot). They are ended
  // through those handles, deepest first: the root too while it runs; a root that exited only has its tree ended (its PID
  // is not reused while its handle is open). Then up to three rounds: wait for the pinned processes (one 5 s bound in all)
  // and end what they started since, by the same rule. Prints each ended process whose parent was not ended by it (a live
  // root, or the children of an exited one). L2: then `incomplete <root> <why>` when the tree was not seen to its end:
  // the snapshot failed ($snapError), a follow-up query failed, or the tree still grew after three rounds. Not `Kill`:
  // that is PowerShell's alias of Stop-Process.
  "function EndRoot($p) { $t0 = Ms $p.StartTime; $live = -not $p.HasExited; $when = @{}; $up = @{}; $left = @{}; $born = @{}; $ended = @{}; $why = $snapError; $done = $false; $pins = New-Object System.Collections.ArrayList; if ($live) { $null = $pins.Add($p) }; $todo = New-Object System.Collections.Queue; $when[$p.Id] = [long]$t0; $born[$p.Id] = [long]$t0; $todo.Enqueue($p.Id); while ($todo.Count -gt 0) { $q = $todo.Dequeue(); $pt = $when[$q]; $kids = $byParent[$q]; if ($null -eq $kids) { continue }; foreach ($c in $kids) { $k = [int]$c.ProcessId; if ($when.ContainsKey($k) -or $left.ContainsKey($k)) { continue }; $t = Ms $c.CreationDate; if ($pt -lt 0 -or $t -le $pt) { $left[$k] = $true; continue }; $when[$k] = $t; $up[$k] = $q; $todo.Enqueue($k); $r = Pin $k ($t - 1) ([Math]::Min($t + 1, $snap)) $snap; if ($r -is [Diagnostics.Process]) { $null = $pins.Add($r); $born[$k] = Ms $r.StartTime } } }; for ($i = $pins.Count - 1; $i -ge 0; $i--) { try { $pins[$i].Kill(); $ended[$pins[$i].Id] = $true } catch { $null = $_ } }; $end = [DateTime]::UtcNow.AddMilliseconds(5000); for ($n = 0; $n -lt 3; $n++) { foreach ($q in $pins) { $null = $q.WaitForExit([int][Math]::Max(0, ($end - [DateTime]::UtcNow).TotalMilliseconds)) }; $qs = Ms (Get-Date); $f = 'ParentProcessId=' + (@($born.Keys) -join ' OR ParentProcessId='); try { $found = @(Get-WmiObject -Class Win32_Process -Filter $f -Property ProcessId,ParentProcessId,CreationDate) } catch { if ($null -eq $why) { $why = 'a follow-up query failed' }; break }; $new = New-Object System.Collections.ArrayList; foreach ($m in $found) { $k = [int]$m.ProcessId; if ($born.ContainsKey($k) -or $left.ContainsKey($k)) { continue }; $pt = $born[[int]$m.ParentProcessId]; if ($null -eq $pt) { continue }; $t = Ms $m.CreationDate; if ($pt -lt 0 -or $t -le $pt) { $left[$k] = $true; continue }; $r = Pin $k ([Math]::Max($pt, $t - 1)) ([Math]::Min($qs, $t + 1)) $qs; if ($r -is [Diagnostics.Process]) { $born[$k] = Ms $r.StartTime; $up[$k] = [int]$m.ParentProcessId; $null = $pins.Add($r); $null = $new.Add($r) } elseif ($r -ne 'gone' -or $t -gt $qs) { $left[$k] = $true } }; if ($new.Count -eq 0) { $done = $true; break }; for ($i = $new.Count - 1; $i -ge 0; $i--) { try { $new[$i].Kill(); $ended[$new[$i].Id] = $true } catch { $null = $_ } } }; foreach ($q in $pins) { if ($ended.ContainsKey($q.Id) -and -not ($up.ContainsKey($q.Id) -and $ended.ContainsKey($up[$q.Id]))) { [Console]::Out.WriteLine([string]$q.Id) } }; if (-not $done -and $null -eq $why) { $why = 'still growing after three rounds' }; if ($null -ne $why) { [Console]::Out.WriteLine('incomplete ' + $p.Id + ' ' + $why) } }",
  // #246: one root's failure (a query, a handle, a write) never stops the remaining roots, and is reported `incomplete`.
  // No native command runs, so no stderr line of one can become a terminating error under 'Stop' (Windows PowerShell 5.1
  // did that to taskkill's).
  "function Stop-Trees($roots) { foreach ($p in $roots) { try { EndRoot $p } catch { try { [Console]::Out.WriteLine('incomplete ' + $p.Id + ' its sweep failed') } catch { $null = $_ } } } }",
];

/**
 * #246: the orphan sweeper's one process snapshot, taken when the kill is requested, and its time (taken first: a process
 * pinned with a start no later than it is the one the snapshot saw). Through WMI (DMTF CreationDate, `Ms`), as the dead-tree
 * sweep's. A snapshot that fails leaves `$byParent` empty: the live roots are still ended, and the follow-up rounds query
 * their children by the same rule, but each root is reported `incomplete` (L2: `$snapError`).
 */
const ORPHAN_SWEEP_SNAPSHOT = "$snap = Ms (Get-Date); $byParent = @{}; $snapError = $null; try { foreach ($q in @(Get-WmiObject -Class Win32_Process -Property ProcessId,ParentProcessId,CreationDate)) { $k = [int]$q.ParentProcessId; if (-not $byParent.ContainsKey($k)) { $byParent[$k] = New-Object System.Collections.ArrayList }; $null = $byParent[$k].Add($q) } } catch { $snapError = 'the process snapshot failed' }";

/** Test-only (#246): the orphan sweeper's head (preference, language-mode check, functions), and its snapshot. */
export function orphanSweepFunctionsForTests(): { functions: string; snapshot: string } {
  return { functions: ORPHAN_SWEEP_FUNCTIONS.join("; "), snapshot: ORPHAN_SWEEP_SNAPSHOT };
}

// ---- #256: the tree of a live process, ended through pinned handles (exec.ts, tree.ts and git-tools.ts) -------------

/**
 * #256: a live process whose tree a kill ends: its pid, and the window its creation time must lie in for the process
 * holding that pid to be it (ms epoch, the clock slack included).
 */
export interface LiveRoot {
  readonly pid: number;
  readonly createdFrom: number;
  readonly createdTo: number;
}

/** What one tree kill reports (#256). */
export interface LiveTreeKill {
  /**
   * The top of each tree it ended: a root it ended through its pin, or the children of a root that exited before its
   * kill (only its tree is ended). A root it could not pin is not here.
   */
  readonly ended: readonly number[];
  /** M1: each root it could not pin, and why (`gone`: no process, or one created outside the root's window; `alive`). */
  readonly unpinned: readonly { readonly pid: number; readonly why: string }[];
  /** M1: each root whose tree it could not see to its end (EndRoot's `incomplete` lines), and why. */
  readonly incomplete: readonly { readonly pid: number; readonly why: string }[];
  /** L1: the child exited before its pin was confirmed, so nothing was killed (the pin may hold a later owner of its pid). */
  readonly skipped?: true;
  /** Why the kill did not run to its end (a spawn error, an exit code, its bound, no marker); absent when it did. */
  readonly failure?: string;
}

/** Options of {@link endLiveTrees} (#256). */
export interface LiveTreeKillOptions {
  /**
   * L1: whether the root is still the caller's child (its `exit` not seen: libuv still holds its handle, so its pid is
   * its own). Checked before the kill is spawned and once the roots are pinned; the kill goes ahead only if it holds
   * both times. Default: always.
   */
  readonly live?: () => boolean;
  /** Called once the roots are pinned and the kill went ahead. */
  readonly onPinned?: () => void;
  /** N4: the child itself, so the exit hook also ends its tree while this kill is in flight. */
  readonly child?: ChildProcess;
}

/** #256: `pid` as a live root, spawned between `before` and `after` (Date.now() around the spawn call). */
export function liveRoot(pid: number, before: number, after: number): LiveRoot {
  return { pid, createdFrom: Math.floor(before - SWEEP_CLOCK_SLACK_MS), createdTo: Math.ceil(after + SWEEP_CLOCK_SLACK_MS) };
}

/**
 * #256: cmdlet-free stand-ins for the only cmdlets the shared functions (`EndRoot`) and ORPHAN_SWEEP_SNAPSHOT call, in the
 * forms they call them. A function wins over a cmdlet of its name (about_Command_Precedence), so those texts run byte
 * for byte as armSweeper runs them. The first cmdlet a Windows PowerShell 5.1 start calls makes it discover the modules
 * on its path (~16 s per start on a host with a long module path, #254); without one the kill takes about a second, and
 * it sits on the timeout and abort path. `[wmisearcher]` returns the WMI objects Get-WmiObject returns (DMTF times).
 * N1: each is an advanced function with only the parameters those calls use (no positional binding where the cmdlet's
 * own differs), so any other call fails loudly under the script's 'Stop' instead of meaning something else.
 */
const CMDLET_FREE: readonly string[] = [
  "function Get-Date { [CmdletBinding(PositionalBinding = $false)] param() [DateTime]::UtcNow }",
  "function New-Object { [CmdletBinding(PositionalBinding = $false)] param([Parameter(Mandatory = $true, Position = 0)][string]$TypeName) $t = [type]$TypeName; $PSCmdlet.WriteObject($t::new(), $false) }",
  "function Get-WmiObject { [CmdletBinding(PositionalBinding = $false)] param([Parameter(Mandatory = $true)][string]$Class, [string]$Filter, [Parameter(Mandatory = $true)][string[]]$Property) $w = 'SELECT ' + ($Property -join ',') + ' FROM ' + $Class; if ($PSBoundParameters.ContainsKey('Filter')) { $w = $w + ' WHERE ' + $Filter }; ([wmisearcher]$w).Get() }",
];

/**
 * #256: `Live` pins a live root against its creation window into `$roots` (`Pin` without `$seen`: a process holding the
 * pid that was created outside the window is a later owner of it, `gone`), or prints `unpinned <pid> <why>`.
 */
const LIVE_TREE_ROOTS: readonly string[] = [
  "$roots = [Collections.ArrayList]::new()",
  "function Live($id, $from, $to) { $p = Pin $id $from $to $null; if ($p -is [Diagnostics.Process]) { $null = $roots.Add($p) } else { [Console]::Out.WriteLine('unpinned ' + $id + ' ' + $p) } }",
];

/** Printed by the tree kill once its roots are pinned (`pinned <n>`), as armSweeper prints its marker (L1). */
const TREE_KILL_PINNED = "pinned";
/** Printed by the tree kill at its end; its absence means the kill did not run to its end. */
const TREE_KILL_MARKER = "ended";
const POWERSHELL_ARGS: readonly string[] = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
/** Test-only (#256): PowerShell run right after the tree kill's snapshot; empty: none. */
let treeKillSnapshotAmend = "";

function validLiveRoot(r: LiveRoot): boolean {
  return Number.isSafeInteger(r.pid) && r.pid > 0 && Number.isSafeInteger(r.createdFrom) && Number.isSafeInteger(r.createdTo);
}

/**
 * The tree kill's script (#256): armSweeper's head (ORPHAN_SWEEP_FUNCTIONS) and snapshot (ORPHAN_SWEEP_SNAPSHOT)
 * unchanged, with the cmdlet-free stand-ins. The roots are pinned first (`pinned <n>`), then one snapshot is taken for
 * all of them, and `Stop-Trees` ends each tree as the orphan sweep ends one (`EndRoot`). With `handshake` (L1, the
 * asynchronous kill) the snapshot and the kill wait for `kill` on stdin, as armSweeper's do. Single quotes only.
 */
function liveTreeKillScript(roots: readonly LiveRoot[], handshake: boolean): string {
  const amend = treeKillSnapshotAmend === "" ? "" : `; ${treeKillSnapshotAmend}`;
  const gate = handshake ? " -and [Console]::In.ReadLine() -eq 'kill'" : "";
  return [
    ...ORPHAN_SWEEP_FUNCTIONS,
    ...CMDLET_FREE,
    ...LIVE_TREE_ROOTS,
    ...roots.filter(validLiveRoot).map((r) => `Live ${r.pid} ${r.createdFrom} ${r.createdTo}`),
    `[Console]::Out.WriteLine('${TREE_KILL_PINNED} ' + $roots.Count)`,
    `if ($roots.Count -gt 0${gate}) { ${ORPHAN_SWEEP_SNAPSHOT}${amend}; Stop-Trees $roots }`,
    `[Console]::Out.WriteLine('${TREE_KILL_MARKER}')`,
  ].join("; ");
}

/** Test-only (#256): the script the tree kill of `roots` runs; `handshake: false` is the exit hook's (synchronous). */
export function liveTreeKillScriptForTests(roots: readonly LiveRoot[], handshake = true): string {
  return liveTreeKillScript(roots, handshake);
}

/**
 * Test-only (#256): PowerShell run right after the tree kill's snapshot (it may add entries to `$byParent`). N2: it
 * throws outside vitest, so no product path can inject script text.
 */
export function setTreeKillSnapshotForTests(amend: string | undefined): void {
  if (process.env.VITEST === undefined) throw new Error("setTreeKillSnapshotForTests is for tests only (VITEST is not set)");
  treeKillSnapshotAmend = amend ?? "";
}

function readTreeKill(output: string, failure: string | undefined, skipped = false): LiveTreeKill {
  const lines = output.split(/\r?\n/);
  const ended = lines.filter((l) => /^\d+$/.test(l)).map(Number);
  const pairs = (word: string): Array<{ pid: number; why: string }> => lines.flatMap((l) => {
    const m = new RegExp(`^${word} (\\d+) (.+)$`).exec(l);
    return m === null ? [] : [{ pid: Number(m[1]), why: m[2] ?? "" }];
  });
  const base: LiveTreeKill = { ended, unpinned: pairs("unpinned"), incomplete: pairs("incomplete"), ...(skipped ? { skipped: true as const } : {}) };
  const why = failure ?? (skipped || lines.includes(TREE_KILL_MARKER) ? undefined : "no marker");
  return why === undefined ? base : { ...base, failure: why };
}

/**
 * #256 M1: what the tree kill of `rootPid` left undone, as a run's notes and the router's warnings name it.
 * `unavailable`: the kill did not end the root (it could not run, e.g. Windows PowerShell under Constrained Language
 * Mode, failed, or could not pin it), so only the root itself was killed, through its handle, and its tree may still
 * run. `incomplete`: each tree it could not see to its end, as `pid <root> (<why>)`; also the root's own when the kill
 * failed after the root was ended (N3: `rootGone`, its `exit` seen, or its `ended` line). A skipped kill (L1) is neither.
 */
export function treeKillShortfall(report: LiveTreeKill, rootPid: number, rootGone: boolean): { unavailable?: string; incomplete: string[] } {
  if (report.skipped === true) return { incomplete: [] };
  const incomplete = report.incomplete.map((i) => `pid ${i.pid} (${i.why})`);
  const ended = rootGone || report.ended.includes(rootPid);
  if (report.failure !== undefined) {
    return ended ? { incomplete: [...incomplete, `pid ${rootPid} (${report.failure})`] } : { unavailable: report.failure, incomplete };
  }
  // `gone` while its `exit` is still to be seen: the root exited on its own, and what it left is swept as for any exit.
  const unpinned = report.unpinned.find((u) => u.pid === rootPid);
  if (unpinned !== undefined && !rootGone && unpinned.why !== "gone") {
    return { unavailable: `pid ${rootPid} could not be pinned (${unpinned.why})`, incomplete };
  }
  return { incomplete };
}

function exitFailure(code: number | null, signal: NodeJS.Signals | null): string | undefined {
  if (code === 0) return undefined;
  if (code === 3) return "PowerShell is not in FullLanguage mode (exit 3)";
  return code === null ? `killed by ${signal ?? "a signal"}` : `exit ${code}`;
}

/**
 * #256: ends the tree of each live root, never with `taskkill /T` (it follows parent PIDs at kill time, reused ones too):
 * one Windows PowerShell 5.1 at normal priority (FullLanguage mode, exit 3 otherwise), no cmdlet, bounded by `timeoutMs`.
 * Each root is pinned by a handle against its creation window; one snapshot gives its tree, a child admitted only when it
 * was created strictly after its parent; each admitted process is pinned against its own creation time and ended through
 * its handle, deepest first, the root last; up to three follow-up rounds end what they started since, by the same rule.
 * A root that cannot be pinned is left alone. L1 (armSweeper's handshake): the script prints `pinned <n>` and waits for
 * `kill` on stdin; it gets it only while `options.live` holds, else the kill is skipped outright (`skipped`), as when
 * `live` fails before the spawn. `done` gets the report once, never synchronously; a throw in it is dropped. Throws
 * only when `spawn` itself throws.
 */
export function endLiveTrees(roots: readonly LiveRoot[], timeoutMs: number, done: (kill: LiveTreeKill) => void, options: LiveTreeKillOptions = {}): void {
  const live = options.live ?? ((): boolean => true);
  let output = "";
  let settled = false;
  let released = false;
  let limit: ReturnType<typeof setTimeout> | undefined;
  const child = options.child;
  const pending: TrackedChild[] = child === undefined ? [] : roots.filter(validLiveRoot).map((root) => ({ child, root }));
  const finish = (failure: string | undefined, skipped = false): void => {
    if (settled) return;
    settled = true;
    clearTimeout(limit);
    for (const p of pending) inFlight.delete(p);
    try {
      done(readTreeKill(output, failure, skipped));
    } catch { /* A caller's failure never escapes the child's events. */ }
  };
  if (!live()) {
    // L1: the child already exited, so its pid may be another process's: nothing is spawned, nothing is killed.
    setImmediate(() => finish(undefined, true));
    return;
  }
  const ps = spawn(powershell, [...POWERSHELL_ARGS, liveTreeKillScript(roots, true)], {
    // QA-G-9 and #256 follow-up: neither the host's cwd (the user's project) nor a temp dir.
    cwd: helperCwd(),
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  for (const p of pending) inFlight.add(p);
  if (pending.length > 0) installExitHook();
  // EPIPE: the script exited before reading (nothing pinned, or it failed).
  ps.stdin?.on("error", () => { /* Reported through `close`. */ });
  ps.stdout?.setEncoding("utf8");
  ps.stdout?.on("data", (s: string) => {
    output += s;
    if (released || settled) return;
    const pinned = new RegExp(`^${TREE_KILL_PINNED} (\\d+)\\r?\\n`, "m").exec(output);
    if (pinned === null) return;
    released = true;
    // Nothing pinned: the script ends without reading stdin.
    if (Number(pinned[1]) === 0) return;
    if (!live()) {
      // L1: the child exited before its pin was confirmed; once libuv closed its handle, the pid could be reused
      // before the pin, so the pinned process may not be the child. Nothing is killed. #256 follow-up: the script
      // must not linger in its wait: its stdin is closed (it then exits on its own, no `kill` read; destroyed, not
      // ended, so libuv does not flush the pipe, QA-1.2-19) and it is ended through its handle.
      ps.stdin?.destroy();
      ps.kill();
      finish(undefined, true);
      return;
    }
    // Written, not ended (as armSweeper's `kill`, QA-1.2-19): the script's exit closes the pipe.
    ps.stdin?.write("kill\n");
    try {
      options.onPinned?.();
    } catch { /* A caller's failure never escapes the child's events. */ }
  });
  ps.on("error", (e) => finish(`spawn error: ${e.message}`));
  ps.on("close", (code, signal) => finish(exitFailure(code, signal)));
  limit = setTimeout(() => {
    ps.stdin?.destroy();
    ps.kill();
    finish(`timed out after ${timeoutMs} ms`);
  }, timeoutMs);
  limit.unref();
}

/**
 * #256: {@link endLiveTrees} for the exit hook, which must be synchronous. No handshake: the hook runs while every
 * root's libuv handle is still open (the event loop cannot deliver an `exit` meanwhile). Throws only when `spawnSync`
 * throws.
 */
function endLiveTreesSync(roots: readonly LiveRoot[], timeoutMs: number): LiveTreeKill {
  const r = spawnSync(powershell, [...POWERSHELL_ARGS, liveTreeKillScript(roots, false)], {
    cwd: helperCwd(),
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const failure = r.error === undefined
    ? exitFailure(r.status, r.signal)
    : (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? `timed out after ${timeoutMs} ms` : `spawn error: ${r.error.message}`;
  return readTreeKill(typeof r.stdout === "string" ? r.stdout : "", failure);
}

/**
 * #256: ends the tree of `child`, a direct child of this process, with {@link endLiveTrees} bounded by
 * TREE_KILL_TIMEOUT_MS. libuv holds the child's handle (so its pid is its own) only until it delivers the child's
 * `exit`; the kill pins the child against the window around its spawn, and goes ahead only if `options.live` (the
 * caller's "exit not seen yet") holds before the spawn and once the pin is printed (L1). Otherwise nothing is killed:
 * the pin may have caught a later owner of the pid, within the window's clock slack. When the kill went ahead but did
 * not end the child through its pin (it could not run, e.g. under Constrained Language Mode, hit its bound, or could
 * not pin it), the child alone is killed through its own handle, never by pid, and its tree may still run (M1: the
 * report says so). `done` gets the report after that. Never throws.
 */
export function killLiveTree(child: ChildProcess, root: LiveRoot, done?: (kill: LiveTreeKill) => void, options: Omit<LiveTreeKillOptions, "child"> = {}): void {
  const fallback = (kill: LiveTreeKill): void => {
    if (kill.skipped !== true && !kill.ended.includes(root.pid)) {
      try {
        child.kill();
      } catch { /* Exited, or never started. */ }
    }
    done?.(kill);
  };
  try {
    endLiveTrees([root], TREE_KILL_TIMEOUT_MS, fallback, { ...options, child });
  } catch (e) {
    try {
      fallback(readTreeKill("", `spawn error: ${String(e)}`));
    } catch { /* As endLiveTrees drops a throw of `done`. */ }
  }
}

/**
 * Windows: find and kill what an exited child left running, without ever
 * targeting a recycled PID (QA-1.2-1). `taskkill /T` on the dead PID finds
 * nothing, and a recycled PID must never be targeted, so the processes are
 * found by their creation time instead:
 *
 * 1. Roots are processes whose ParentProcessId is the child's PID and whose
 *    creation time lies in [spawnedAt, exitedAt] (± clock slack). The child's
 *    PID stays bound to the child until libuv closes its handle, just before
 *    `exit` is emitted, so a process with that parent created in the window
 *    was created by the child; the children of a later owner of the PID are
 *    created after `exitedAt` and are excluded.
 * 2. Each root is pinned by an open handle and its start time re-checked
 *    against its own creation time (+-1 ms, within the window), so its own PID
 *    cannot be recycled between the query and the kill.
 * 3. On `kill` (#246, as #239 made the dead-tree sweep's `EndTree`): never
 *    `taskkill /T`, which follows parent PIDs at kill time, reused ones too.
 *    One process snapshot (WMI, whose CreationDate carries its UTC offset:
 *    the shared `Ms`) gives each root's tree: a child is admitted only when it
 *    was created strictly after its parent (whole milliseconds), so a process
 *    older than the PID it names as its parent is never reached. Each tree
 *    process is pinned against its own snapshot creation time (+-1 ms, no
 *    later than the snapshot: the shared `Pin`) and ended through its handle,
 *    deepest first; a live root is ended with it, a root that exited
 *    meanwhile only has its tree ended (its pinned PID is not reused while the
 *    handle is open). Up to three follow-up rounds then end what those
 *    processes started since the snapshot, by the same rule. Each root runs
 *    in its own try/catch, so one failure never stops the remaining roots.
 *
 * Descendants whose parent died before being pinned (a detached grandchild of
 * a short-lived middle process) cannot be attributed safely; the kill grace
 * period bounds the run in that case.
 *
 * The sweeper is Windows PowerShell 5.1 (always installed; pwsh 7 is not, and
 * wmic is gone from current Windows 11) at normal priority, spawned directly —
 * not through `run` — with its own kill timeout; every failure degrades to
 * "nothing killed". The script is passed with single quotes only, so Node's
 * argument quoting cannot alter it.
 *
 * It needs PowerShell in FullLanguage mode: under Constrained Language Mode
 * (AppLocker/WDAC) the .NET calls it relies on fail, so it exits 3 at once.
 * After pinning it prints `pinned <n>`. When a kill was requested and that
 * marker is missing (spawn error, non-zero exit, no marker, or the
 * SWEEP_TIMEOUT_MS limit), `kill` reports why, and the run appends
 * `[orphan sweep unavailable: <reason>]` to stderr if it has not settled yet
 * (QA-1.2-15). A failure after the run settled has no result to report to.
 */
function armSweeper(pid: number, spawnedAt: number, exitedAt: number): Sweeper {
  const from = Math.floor(spawnedAt - SWEEP_CLOCK_SLACK_MS);
  const to = Math.ceil(exitedAt + SWEEP_CLOCK_SLACK_MS);
  const script = [
    ...ORPHAN_SWEEP_FUNCTIONS,
    `$roots = @(Roots ${pid} ${from} ${to})`,
    `[Console]::Out.WriteLine('${SWEEP_MARKER} ' + $roots.Count)`,
    "if ($roots.Count -eq 0) { exit 0 }",
    `if ([Console]::In.ReadLine() -eq 'kill') { ${ORPHAN_SWEEP_SNAPSHOT}; Stop-Trees $roots }`,
  ].join("; ");
  let output = "";
  let ended = false;
  /** Why the sweep could not run, once known. */
  let failure: string | undefined;
  const waiters: Array<() => void> = [];
  const end = () => {
    if (ended) return;
    ended = true;
    for (const w of waiters.splice(0)) w();
  };
  const lines = () => output.split(/\r?\n/);
  const killedPids = () => lines().filter((l) => /^\d+$/.test(l)).map(Number);
  /** #246 L2: the roots whose trees the sweeper could not see to their end. */
  const incomplete = () => lines().flatMap((l) => {
    const m = /^incomplete (\d+) (.+)$/.exec(l);
    return m === null ? [] : [`pid ${m[1]} (${m[2]})`];
  });
  const pinned = () => lines().some((l) => l.startsWith(`${SWEEP_MARKER} `));
  const pinnedCount = () => {
    const marker = lines().find((l) => l.startsWith(`${SWEEP_MARKER} `));
    const n = marker === undefined ? 0 : Number(marker.slice(SWEEP_MARKER.length + 1));
    return Number.isInteger(n) && n > 0 ? n : 0;
  };
  /** Undefined when the sweep ran; otherwise the reason it did not. */
  const unavailable = () => failure ?? (pinned() ? undefined : "no marker");
  let ps: ChildProcess | undefined;
  try {
    ps = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      // QA-G-9: not the host's cwd (the user's project). PowerShell writes its
      // module analysis cache relative to its cwd when LocalAppData is missing.
      // #256 follow-up: nor a temp dir it would keep busy while it waits (helperCwd).
      cwd: helperCwd(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    ps.stdout?.setEncoding("utf8");
    ps.stdout?.on("data", (s: string) => { output += s; });
    // EPIPE: the sweeper exited before reading (it found nothing to pin).
    ps.stdin?.on("error", end);
    ps.on("error", (e) => {
      failure ??= `spawn error: ${e.message}`;
      end();
    });
    ps.on("close", (code, signal) => {
      if (code !== 0 && !pinned()) failure ??= code === null ? `killed by ${signal}` : `exit ${code}`;
      end();
    });
  } catch (e) {
    failure = `spawn error: ${String(e)}`;
    ps = undefined;
    end();
  }
  return {
    kill(done) {
      let called = false;
      let limit: ReturnType<typeof setTimeout> | undefined;
      const report = () => {
        if (called) return;
        called = true;
        clearTimeout(limit);
        done(killedPids(), unavailable(), incomplete());
      };
      if (ended || !ps) {
        report();
        return;
      }
      const sweeperProcess = ps;
      waiters.push(report);
      limit = setTimeout(() => {
        if (!pinned()) failure ??= `timed out after ${SWEEP_TIMEOUT_MS} ms`;
        sweeperProcess.kill();
        report();
      }, SWEEP_TIMEOUT_MS);
      // With `unref()` below, a hung sweeper never keeps opencode alive after
      // the run settled (QA-1.2-19). Being a direct child, it sits in libuv's
      // kill-on-close job and dies with opencode.
      limit.unref();
      // Written, not ended: ending a Windows pipe makes libuv flush it
      // (FlushFileBuffers), which blocks until the sweeper reads, and that
      // pending shutdown would keep opencode alive however much is unref'd
      // (QA-1.2-19). The sweeper's exit closes the pipe.
      sweeperProcess.stdin?.write("kill\n");
    },
    pinnedCount,
    dispose() {
      if (ended || !ps) return;
      ps.stdin?.end();
      ps.kill();
    },
    unref() {
      if (ended || !ps) return;
      ps.unref();
      unrefStream(ps.stdin);
      unrefStream(ps.stdout);
    },
  };
}

// ---- #189 R2-pre-2: the trees a dead server's verification left running --------------------------------------

/** One root a dead server's plan-task verification recorded through `onSpawn` (and `onExit`). */
export interface RecordedRoot {
  readonly pid: number;
  readonly startedAtMs: number;
  readonly pgid: number | null;
  /** Text the root's command line contains: the shell command of a shell run, the executable of an argv run. */
  readonly command: string;
  /** The run's deadline after `startedAtMs` (SpawnedProcess.deadlineMs); null without one. */
  readonly deadlineMs: number | null;
  /** When the root was seen exiting (`onExit`); null when its server died first. */
  readonly exitedAtMs: number | null;
  /**
   * POSIX: the root's start, read at spawn ({@link processStart}): on Linux its /proc start time in clock ticks, on macOS
   * its `ps` start in seconds since the epoch; null when not read (Windows, or already gone).
   */
  readonly startTicks: number | null;
}

/** The roots one journal (one attempt in one slot) recorded, and the server that recorded them. */
export interface RecordedTreeGroup {
  readonly serverPid: number;
  /**
   * The server's process start (ms epoch, derived from its uptime). Windows does not judge the holder of the server's pid
   * by it (#229): a wall-clock step or a slow startup moves it away from the kernel's creation time.
   */
  readonly serverStartedAtMs: number;
  /** POSIX: the server's start as {@link RecordedRoot.startTicks} records a root's; null when not recorded. */
  readonly serverStartTicks: number | null;
  /**
   * The server pid answered a liveness probe. The sweep then checks the process holding it (L8). POSIX: by its start
   * ticks (the server's leave the group alone; others are a later owner of the pid, so the server is dead). Windows
   * (#229): by its creation time against the recorded roots' starts, which the server made after its own creation and
   * a later owner of its pid only follows: created before the earliest root, it is the live server (the group is left
   * alone); created after every root, a later owner (the server is dead); in between, or at an unknown time (a clock
   * step), it cannot be told apart, so nothing of the group is killed and it stays unconfirmed.
   */
  readonly serverPidLive: boolean;
  /**
   * The newest time the server was seen alive through its journal's heartbeat (the file's mtime plus the heartbeat
   * interval and its slack); null when unknown. A dead root's child created after it is reported, never killed: nothing
   * recorded the root past that time, so such a child may belong to a later owner of the root's pid.
   */
  readonly recordedUntilMs: number | null;
  /**
   * When the process now holding the server's pid was created, when the caller knows it (this process reuses the dead
   * server's pid); null otherwise. The sweep also reads it from its process snapshot. A process created after it is not
   * the dead server's child, so it is never matched as a recorded root.
   */
  readonly serverPidHeldSinceMs: number | null;
  /**
   * The slot the verification ran in, as the pool spells it (#229: the executor passes `join(slotsDir, name)`, not the
   * recorded spelling); a dead root's child is attributed by naming it on its command line.
   */
  readonly slotPath: string;
  readonly roots: readonly RecordedRoot[];
}

export interface RecordedTreeKillInput {
  /** Every journal of one plan sweep: one PowerShell and one process snapshot for all of them (M2). */
  readonly groups: readonly RecordedTreeGroup[];
  /** Windows: the newest creation time a dead root's child may have (the sweeping process's start). */
  readonly until: number;
  /** Aborts the sweep (dispose): what it has not confirmed stays unconfirmed. */
  readonly signal?: AbortSignal;
  /** The bound of the whole sweep; default SWEEP_TIMEOUT_MS. */
  readonly timeoutMs?: number;
}

/** What `killRecordedTrees` proved for one group: confirmed exactly when the server is dead and `alive` is empty. */
export interface RecordedGroupKill {
  /** The recorded server is alive (its pid answered with its recorded start): nothing of the group was looked at. */
  serverAlive: boolean;
  /** Processes this call ended (with their trees) and saw exit. */
  killed: number[];
  /** Processes that may still run; the recorded roots themselves when the group was not checked to its end. */
  alive: number[];
  /**
   * The part of `alive` created where a recorded root's child would be, but after the recorded run could still start
   * processes: maybe the user's own (a launcher that reused the root's pid). Present only when non-empty.
   */
  late?: number[];
  /**
   * #229: the part of `alive` created where a recorded root's child would be, after this process started but while the
   * recorded run could still start processes: the dead server's run, or a later owner of the root's pid (maybe the
   * user's own). #239: also one naming the slot created later, while the root's pid is free or its holder is newer (a
   * root that outlived its server). Present only when non-empty.
   */
  after?: number[];
  /** Set with a non-empty `alive`: why the kill is not confirmed. */
  reason?: string;
}

/** Index-aligned with `RecordedTreeKillInput.groups`. */
export interface RecordedTreeKill {
  groups: RecordedGroupKill[];
}

/** Test seams of `killRecordedTrees`; each defaults to the real one. */
export interface RecordedTreeKillDeps {
  platform?: NodeJS.Platform;
  /** POSIX: `process.kill`. */
  signal?: (pid: number, signal: NodeJS.Signals | 0) => void;
  /** Linux: reads a /proc file; throws when it does not exist. */
  readProc?: (path: string) => string;
  /** macOS (#192): one `ps` run ({@link PsSweepRunner}); default {@link runPsAsync}. */
  ps?: PsSweepRunner;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The longest a spawn may take between the recorded `startedAtMs` and the root's creation: the window a root's creation
 * time (Windows) or /proc start time (POSIX) must fall in to be the recorded root. Exported for tests.
 */
export const RECORDED_ROOT_SPAWN_MS = 10_000;
/**
 * M1: a process the root started was created before the root's run ended: before its recorded exit (+ clock slack), else
 * before its deadline plus KILL_GRACE_MS and this slack (the most the kill of its tree may take). A child of the root's
 * pid created later was started by a later owner of that pid: reported, never killed.
 */
const DEAD_ROOT_CHILD_SLACK_MS = TREE_KILL_TIMEOUT_MS;
/** POSIX: how long a SIGKILLed process group may take to be seen empty. */
const GROUP_GONE_MS = 2000;
/** Printed by the dead-tree sweep once it ran to its end. */
const DEAD_SWEEP_MARKER = "swept";

function validRoot(r: RecordedRoot): boolean {
  const id = (n: unknown): boolean => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  const time = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n >= 0;
  // #229: a start before the epoch is no time the server recorded (it would also reach ServerHeld as a negative bound).
  return id(r.pid) && time(r.startedAtMs) && (r.pgid === null || id(r.pgid)) && typeof r.command === "string"
    && (r.deadlineMs === null || time(r.deadlineMs)) && (r.exitedAtMs === null || time(r.exitedAtMs))
    && (r.startTicks === null || (Number.isSafeInteger(r.startTicks) && r.startTicks >= 0));
}

/** /proc/<pid>/stat: the process group (field 5) and the start time in clock ticks (field 22); null when malformed. */
export function parseProcStat(stat: string): { pgrp: number; ticks: number } | null {
  // The command name (field 2) may itself contain spaces and parentheses: the fields after the last ")".
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  const pgrp = Number(fields[2]);
  const ticks = Number(fields[19]);
  return Number.isSafeInteger(pgrp) && Number.isSafeInteger(ticks) && ticks >= 0 ? { pgrp, ticks } : null;
}

/** POSIX: `parseProcStat` of `pid`, or null when it cannot be read. Never throws. */
export function readProcStart(readProc: (path: string) => string, pid: number): { pgrp: number; ticks: number } | null {
  try {
    return parseProcStat(readProc(`/proc/${pid}/stat`));
  } catch {
    return null;
  }
}

/**
 * macOS (#192), which has no /proc: one `ps -o pgid= -o lstart= -p <pid>` run. Its stdout, or null when ps reports no
 * such process (status 1, nothing printed); throws when ps cannot run or fails otherwise.
 */
export type PsRunner = (pid: number) => string | null;

/** The sweep's `ps` run (L4: asynchronous by default, {@link runPsAsync}); a {@link PsRunner} is accepted too. */
export type PsSweepRunner = (pid: number) => string | null | Promise<string | null>;

/** The `spawnSync` call {@link runPs} makes (a test seam). */
export type PsSpawn = (file: string, args: readonly string[], options: {
  encoding: "utf8"; env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "ignore"]; timeout: number; windowsHide: true;
}) => { status: number | null; stdout: string; error?: Error | undefined };

/** The `execFile` call {@link runPsAsync} makes (a test seam). */
export type PsExecFile = (file: string, args: readonly string[], options: {
  encoding: "utf8"; env: NodeJS.ProcessEnv; timeout: number; windowsHide: true;
}, callback: (error: (Error & { code?: unknown }) | null, stdout: string) => void) => unknown;

/** The system's `ps`, never one found on PATH. */
const PS = "/bin/ps";
/** `ps` in the C locale and UTC, so `lstart` reads alike in every process, whatever its time zone. */
const PS_ARGS = (pid: number): string[] => ["-o", "pgid=", "-o", "lstart=", "-p", String(pid)];
const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: "C", TZ: "UTC0" };
/** The bound of one `ps` run. */
const PS_TIMEOUT_MS = 2000;
const PS_MONTHS: readonly string[] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The real synchronous {@link PsRunner}, bounded by PS_TIMEOUT_MS: the journal's server start is read with it once, when
 * the journal store is created. #246: a verification root's start is not (the spawn hook never blocks on `ps`): it is
 * read with {@link runPsAsync} after the hook returned.
 */
export function runPs(pid: number, spawnPs: PsSpawn = spawnSync): string | null {
  const r = spawnPs(PS, PS_ARGS(pid), { encoding: "utf8", env: PS_ENV, stdio: ["ignore", "pipe", "ignore"], timeout: PS_TIMEOUT_MS, windowsHide: true });
  if (r.error !== undefined) throw r.error;
  if (r.status === 0) return r.stdout;
  if (r.status === 1 && r.stdout.trim() === "") return null;
  throw new Error(`${PS} exited with status ${String(r.status)}`);
}

/**
 * L4: the real asynchronous {@link PsSweepRunner} of the sweep (it never blocks the event loop), bounded by
 * PS_TIMEOUT_MS: stdout; null when ps exits with status 1 and prints nothing (no such process); rejects otherwise.
 */
export function runPsAsync(pid: number, execPs: PsExecFile = execFile): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execPs(PS, PS_ARGS(pid), { encoding: "utf8", env: PS_ENV, timeout: PS_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error === null) resolve(stdout);
      else if (error.code === 1 && stdout.trim() === "") resolve(null);
      else reject(error);
    });
  });
}

/**
 * macOS (#192): the process group and the start of a `ps -o pgid= -o lstart=` line, `lstart` in the C locale and UTC
 * (`Sat Nov 28 22:57:03 2026`), as whole seconds since the epoch. The kernel fixes a process's start at its creation, so
 * it tells a pid's processes apart as Linux's /proc start ticks do, to the second; null when malformed.
 */
export function parsePsStart(text: string): { pgrp: number; ticks: number } | null {
  const m = /^(\d+) +[A-Z][a-z]{2} +([A-Z][a-z]{2}) +(\d{1,2}) +(\d{1,2}):(\d{2}):(\d{2}) +(\d{4})$/.exec(text.trim());
  if (m === null) return null;
  const month = PS_MONTHS.indexOf(m[2]!);
  const pgrp = Number(m[1]);
  if (month < 0 || !Number.isSafeInteger(pgrp) || pgrp <= 0) return null;
  const ms = Date.UTC(Number(m[7]), month, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return ms >= 0 ? { pgrp, ticks: ms / 1000 } : null;
}

/** macOS: `parsePsStart` of `pid`, or null when it cannot be read. Never throws. */
export function readPsStart(ps: PsRunner, pid: number): { pgrp: number; ticks: number } | null {
  try {
    const out = ps(pid);
    return out === null ? null : parsePsStart(out);
  } catch {
    return null;
  }
}

/**
 * #192: the start of process `pid` as a verification journal records it (L5): on Linux its /proc start ticks, on macOS
 * its `ps` start seconds, with its process group; null on win32 and when it cannot be read. Never throws.
 */
export function processStart(pid: number, deps: {
  readonly platform: NodeJS.Platform; readonly readProc: (path: string) => string; readonly ps?: PsRunner | undefined;
}): { pgrp: number; ticks: number } | null {
  if (deps.platform === "win32") return null;
  return deps.platform === "darwin" ? readPsStart(deps.ps ?? runPs, pid) : readProcStart(deps.readProc, pid);
}

/** A group that was not checked to its end: whatever of its roots was not seen ended may still run. */
function unconfirmedGroup(g: RecordedTreeGroup, killed: readonly number[], others: readonly number[], why: string): RecordedGroupKill {
  const alive = [...new Set([...g.roots.map((r) => r.pid), ...others])].filter((pid) => !killed.includes(pid));
  return alive.length === 0 ? { serverAlive: false, killed: [...killed], alive } : { serverAlive: false, killed: [...killed], alive, reason: `the sweep did not finish (${why})` };
}

/**
 * #189 R2-pre-2: ends what dead servers' plan-task verifications left running, killing only what is proven to be a
 * recorded tree. One call per plan sweep (every journal of the plan is one group); never rejects.
 *
 * - Windows (`sweepDeadWindows`, armSweeper's technique, one PowerShell and one process snapshot for every group): a
 *   recorded root still running is killed with its tree only when its creation time lies in its spawn window, its parent
 *   is the dead server and its command line names its command or the slot. A root that exited is gone, so its PID may be
 *   recycled: only its children are looked at, those created after its start and before a later owner of the PID was
 *   created. Of these, a child created after the root's run ended (its recorded exit, else its deadline plus the kill
 *   grace and the tree kill's bound: M1) and before `until` is reported, never killed; one created after `until` while the
 *   run could still start processes (#229: the dead server outlived this process's start) is reported too, never
 *   killed; one created after both is reported only when it names the slot and the root's PID is free or held by a
 *   process created after it (#239: a dead root that outlived its server), else not looked at; one created before both
 *   is killed with its tree only when its command line names the slot, else reported. #239: a tree is the snapshot's
 *   descendants each created after its parent (never `taskkill /T`, which follows parent PIDs, also reused ones), plus
 *   what those processes started since; a child not created after its parent (or at an unknown time) is reported, never
 *   killed, unless it was created before the target's window and does not name the slot. Each target is pinned by a
 *   handle and its start time re-checked against its record, ended through that handle, and seen exited after it.
 *   Processes whose parent died before the sweep (a grandchild of an exited child) cannot be attributed and are not
 *   reached. A server pid that still answers is judged by its holder's creation time against the roots' starts
 *   (`RecordedTreeGroup.serverPidLive`).
 * - POSIX (`killDeadGroups`): `kill(-pgid)` only when the group's leader shows the start recorded at spawn (L5): its
 *   /proc start ticks on Linux, its `ps` start seconds on macOS (#192, {@link processStart}). A group id is not reused
 *   while its group has a member, so a leader with another start means the recorded group is gone. A group whose leader
 *   exited, a root without a recorded start, a Linux without /proc or a macOS whose `ps` cannot run or prints no start
 *   cannot be confirmed: reported in `alive`. On macOS also a leader that started before the recorded start (M1: a later
 *   owner of the id only starts later), and a group whose live server pid `ps` cannot tell, or shows started before the
 *   recorded server (L3): their roots are reported in `alive`, nothing of them is killed.
 */
export function killRecordedTrees(input: RecordedTreeKillInput, deps: RecordedTreeKillDeps = {}): Promise<RecordedTreeKill> {
  const groups = input.groups.map((g) => ({ ...g, roots: g.roots.filter(validRoot) }));
  if (!groups.some((g) => g.roots.length > 0)) return Promise.resolve({ groups: groups.map(() => ({ serverAlive: false, killed: [], alive: [] })) });
  if ((deps.platform ?? process.platform) === "win32") return sweepDeadWindows(input, groups);
  return killDeadGroups(input, groups, deps);
}

async function killDeadGroups(input: RecordedTreeKillInput, groups: readonly RecordedTreeGroup[], deps: RecordedTreeKillDeps): Promise<RecordedTreeKill> {
  const signal = deps.signal ?? ((pid: number, sig: NodeJS.Signals | 0) => { process.kill(pid, sig); });
  const readProc = deps.readProc ?? ((path: string) => readFileSync(path, "utf8"));
  // #192: macOS has no /proc; a process's group and start come from ps there (L4: run asynchronously).
  const darwin = (deps.platform ?? process.platform) === "darwin";
  const ps = deps.ps ?? runPsAsync;
  const leaderOfGroup = (pgid: number): Promise<{ pgrp: number; ticks: number } | string> | { pgrp: number; ticks: number } | string =>
    (darwin ? psLeaderOf(ps, pgid) : leaderOf(readProc, pgid));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const timeoutMs = input.timeoutMs ?? SWEEP_TIMEOUT_MS;
  const endAt = Date.now() + timeoutMs;
  /** Why the sweep must stop here (M2), or undefined. */
  const stopped = (): string | undefined =>
    input.signal?.aborted === true ? "aborted" : Date.now() > endAt ? `timed out after ${timeoutMs} ms` : undefined;
  const groupAlive = (pgid: number): boolean => {
    try {
      signal(-pgid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const out: RecordedGroupKill[] = [];
  for (const g of groups) {
    if (g.roots.length === 0) {
      out.push({ serverAlive: false, killed: [], alive: [] });
      continue;
    }
    if (g.serverPidLive && darwin) {
      // L8 on macOS (#192 L3, M1): the live pid is the server with its recorded start (or none was recorded); with
      // another, later start it is a later owner of the pid, and the server is dead, as when ps knows no such process.
      // A start ps cannot tell, or one before the recorded start (a pid's later owner can only start later), is no
      // proof either way: the group is parked, nothing of it is looked at.
      const server = await psServerStart(ps, g.serverPid);
      const ticks = typeof server === "object" ? server.ticks : undefined;
      const unknown = server === "unknown" ? "ps could not tell its start"
        : ticks !== undefined && g.serverStartTicks !== null && ticks < g.serverStartTicks ? "it started before the recorded server"
        : undefined;
      if (unknown !== undefined) {
        out.push({ serverAlive: false, killed: [], alive: [...new Set(g.roots.map((r) => r.pgid ?? r.pid))],
          reason: `the process holding the server's pid ${g.serverPid} cannot be confirmed: ${unknown}` });
        continue;
      }
      if (ticks !== undefined && (g.serverStartTicks === null || ticks === g.serverStartTicks)) {
        out.push({ serverAlive: true, killed: [], alive: [] });
        continue;
      }
    } else if (g.serverPidLive) {
      // L8: the live pid is the server only with its recorded start ticks; unknown ticks keep it a live server.
      const ticks = readProcStart(readProc, g.serverPid)?.ticks;
      if (g.serverStartTicks === null || ticks === undefined || ticks === g.serverStartTicks) {
        out.push({ serverAlive: true, killed: [], alive: [] });
        continue;
      }
    }
    const killed: number[] = [];
    const alive: number[] = [];
    const reasons = new Set<string>();
    for (const root of g.roots) {
      const pgid = root.pgid ?? root.pid;
      const why = stopped();
      if (why !== undefined) {
        alive.push(pgid);
        reasons.add(`the sweep did not finish (${why})`);
        continue;
      }
      if (!groupAlive(pgid)) continue;
      const leader = await leaderOfGroup(pgid);
      if (typeof leader === "string") {
        alive.push(pgid);
        reasons.add(leader);
        continue;
      }
      if (root.startTicks === null) {
        alive.push(pgid);
        reasons.add(`process group ${pgid} cannot be confirmed: its start was not recorded`);
        continue;
      }
      if (leader.pgrp !== pgid) {
        alive.push(pgid);
        reasons.add(`process ${pgid} does not lead its process group as recorded`);
        continue;
      }
      // #192 M1 (macOS): a leader that started before the recorded start is no later owner of the group id (that one
      // could only start later): the start cannot be trusted, so the group is parked, never taken for reused or killed.
      if (darwin && leader.ticks < root.startTicks) {
        alive.push(pgid);
        reasons.add(`process group ${pgid} cannot be confirmed: its leader started before the recorded start`);
        continue;
      }
      // L5: other start ticks: the group id was reused, which it never is while the recorded group has a member.
      if (leader.ticks !== root.startTicks) continue;
      try {
        signal(-pgid, "SIGKILL");
      } catch {
        // Emptied meanwhile: checked below like any other group.
      }
      let gone = !groupAlive(pgid);
      for (let waited = 0; !gone && waited < GROUP_GONE_MS && stopped() === undefined; waited += 50) {
        await sleep(50);
        gone = !groupAlive(pgid);
      }
      if (gone) killed.push(pgid);
      else {
        alive.push(pgid);
        reasons.add(`process group ${pgid} survived SIGKILL`);
      }
    }
    out.push(reasons.size === 0 ? { serverAlive: false, killed, alive } : { serverAlive: false, killed, alive, reason: [...reasons].join("; ") });
  }
  return { groups: out };
}

/** The leader of process group `pgid` as /proc shows it, or why it cannot be read. */
function leaderOf(readProc: (path: string) => string, pgid: number): { pgrp: number; ticks: number } | string {
  try {
    readProc("/proc/stat");
  } catch {
    return `process group ${pgid} cannot be confirmed: /proc is unavailable`;
  }
  let stat: string;
  try {
    stat = readProc(`/proc/${pgid}/stat`);
  } catch {
    return `the leader of process group ${pgid} exited; its remaining members cannot be attributed`;
  }
  return parseProcStat(stat) ?? `process ${pgid} does not lead its process group as recorded`;
}

/** macOS (#192): the leader of process group `pgid` as `ps` shows it, or why it cannot be read (then nothing is killed). */
async function psLeaderOf(ps: PsSweepRunner, pgid: number): Promise<{ pgrp: number; ticks: number } | string> {
  let out: string | null;
  try {
    out = await ps(pgid);
  } catch {
    return `process group ${pgid} cannot be confirmed: ps could not be run`;
  }
  if (out === null) return `the leader of process group ${pgid} exited; its remaining members cannot be attributed`;
  return parsePsStart(out) ?? `process group ${pgid} cannot be confirmed: ps printed no start for its leader`;
}

/** macOS (#192 L3): the start of the process holding `pid`; `gone` when ps knows no such process, `unknown` when it cannot tell. */
async function psServerStart(ps: PsSweepRunner, pid: number): Promise<{ ticks: number } | "gone" | "unknown"> {
  let out: string | null;
  try {
    out = await ps(pid);
  } catch {
    return "unknown";
  }
  if (out === null) return "gone";
  return parsePsStart(out) ?? "unknown";
}

/**
 * The fixed head of the dead-tree sweep script: its preference, language-mode check and functions. Single quotes only.
 * `Sweep` reads `$byId`, `$byParent`, `$snap` (DEAD_SWEEP_SNAPSHOT) and `$slot` (set per group) when it runs.
 */
const DEAD_SWEEP_FUNCTIONS: readonly string[] = [
  "$ErrorActionPreference = 'Stop'",
  "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 3 }",
  // A match must end at a path or argument boundary: the slot slot-1 is not named by a path in slot-10.
  "$stops = @([char]32, [char]34, [char]39, [char]92)",
  "function Say($s) { [Console]::Out.WriteLine($s) }",
  // #239: DMTF CreationDate with its own UTC offset; #246: shared with armSweeper.
  PS_MS,
  "function Norm($s) { ([string]$s).ToLowerInvariant().Replace([char]47, [char]92) }",
  "function Text($b) { Norm ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))) }",
  "function Has($line, $needle) { if ($null -eq $line -or $needle.Length -eq 0) { return $false }; $l = Norm $line; $i = $l.IndexOf($needle); while ($i -ge 0) { $j = $i + $needle.Length; if ($j -ge $l.Length -or $stops -contains $l[$j]) { return $true }; $i = $l.IndexOf($needle, $i + 1) }; return $false }",
  // #229: the holder of the server's pid, ordered against the recorded roots' starts ($first: the earliest, $last: the
  // latest, each with the clock slack): created before them all it is the server ('alive'), after them all a later owner
  // ('dead'); between them or at an unknown time (a clock step) it cannot be told apart ('unknown': nothing is killed).
  "function ServerHeld($id, $first, $last) { $s = $byId[[int]$id]; if ($null -eq $s) { return 'dead' }; $t = Ms $s.CreationDate; if ($t -lt 0) { return 'unknown' }; if ($t -lt $first) { return 'alive' }; if ($t -gt $last) { return 'dead' }; return 'unknown' }",
  // L4 and #239: `gone`, `alive`, `unattributed` or the pinned process; #246: shared with armSweeper.
  PS_PIN,
  // #239 (P21-1): the descendants of `$id` as the snapshot shows them, breadth first; `$when` gets each one's recorded
  // creation time. A child is admitted only when it was created after its parent (whole milliseconds). One created
  // before is the child of an earlier owner of its parent's PID (or a clock stepped back); with the same millisecond or
  // an unknown time the order cannot be told: none of them is admitted (nor what it started), and each goes to `$left`.
  // Such a child is `unattributed` (it parks the slot, never killed) unless it was created before `$from` (the start of
  // the target's recorded window) and does not name the slot. Nothing walks parent PIDs at kill time, as `taskkill /T`
  // does (it would reach such a child).
  "function Tree($g, $id, $t0, $from, $when, $left) { $todo = New-Object System.Collections.Queue; $when[[int]$id] = [long]$t0; $todo.Enqueue([int]$id); while ($todo.Count -gt 0) { $q = $todo.Dequeue(); $pt = $when[$q]; $kids = $byParent[$q]; if ($null -eq $kids) { continue }; foreach ($c in $kids) { $k = [int]$c.ProcessId; if ($when.ContainsKey($k) -or $left.ContainsKey($k)) { continue }; $t = Ms $c.CreationDate; if ($pt -ge 0 -and $t -gt $pt) { $when[$k] = $t; $k; $todo.Enqueue($k); continue }; $left[$k] = $true; if ($t -lt 0 -or $t -ge $from -or (Has $c.CommandLine $slot)) { Say ('unattributed ' + $g + ' ' + $k) } } } }",
  // Not `Kill`: that is PowerShell's alias of Stop-Process, which wins over a function of that name. #239: the target is
  // pinned against its window and its record's creation time `$at` (+-1 ms), each process of its snapshot tree against its
  // own record (+-1 ms, and no later than the snapshot); a start that disagrees with the record parks (`Pin`). They are
  // ended through those handles, deepest first; a pinned PID is not reused while its handle is open. Then, up to three
  // rounds: wait for every pinned process to exit (one 5 s bound in all; an exited process starts nothing more), and
  // query what they started: a child created after its pinned parent is pinned (against its record, no later than the
  // query) and ended too; any other child is `unattributed` as in `Tree`. A tree still growing after three rounds, or
  // that cannot be queried, is not confirmed; neither is a process that did not exit within the bound.
  "function EndTree($g, $id, $from, $to, $at) { $lo = $from; $hi = $to; $known = $null -ne $at -and [long]$at -ge 0; if ($known) { $lo = [Math]::Max([long]$from, [long]$at - 1); $hi = [Math]::Min([long]$to, [long]$at + 1) }; $p = Pin $id $lo $hi $snap; if ($p -isnot [Diagnostics.Process]) { Say ($p + ' ' + $g + ' ' + $id); return }; $t0 = Ms $p.StartTime; if ($known) { $t0 = [long]$at }; $when = @{}; $left = @{}; $pins = New-Object System.Collections.ArrayList; $null = $pins.Add($p); foreach ($k in @(Tree $g $id $t0 $from $when $left)) { $w = $when[$k]; $q = Pin $k ($w - 1) ([Math]::Min($w + 1, $snap)) $snap; if ($q -is [Diagnostics.Process]) { $null = $pins.Add($q) } else { Say ($q + ' ' + $g + ' ' + $k) } }; $born = @{}; foreach ($q in $pins) { $born[$q.Id] = Ms $q.StartTime }; for ($i = $pins.Count - 1; $i -ge 0; $i--) { try { $pins[$i].Kill() } catch { $null = $_ } }; $end = [DateTime]::UtcNow.AddMilliseconds(5000); $open = $true; for ($n = 0; $n -lt 3; $n++) { foreach ($q in $pins) { $null = $q.WaitForExit([int][Math]::Max(0, ($end - [DateTime]::UtcNow).TotalMilliseconds)) }; $qs = Ms (Get-Date); $f = 'ParentProcessId=' + (@($born.Keys) -join ' OR ParentProcessId='); try { $found = @(Get-WmiObject -Class Win32_Process -Filter $f -Property ProcessId,ParentProcessId,CreationDate) } catch { break }; $new = New-Object System.Collections.ArrayList; foreach ($m in $found) { $k = [int]$m.ProcessId; if ($born.ContainsKey($k) -or $left.ContainsKey($k)) { continue }; $pt = $born[[int]$m.ParentProcessId]; if ($null -eq $pt) { continue }; $t = Ms $m.CreationDate; if ($t -le $pt) { $left[$k] = $true; $s = $byId[$k]; if ($t -lt 0 -or $t -ge $from -or $null -eq $s -or (Has $s.CommandLine $slot)) { Say ('unattributed ' + $g + ' ' + $k) }; continue }; $q = Pin $k ([Math]::Max($pt, $t - 1)) ([Math]::Min($qs, $t + 1)) $qs; if ($q -is [Diagnostics.Process]) { $born[$k] = Ms $q.StartTime; $null = $pins.Add($q); $null = $new.Add($q) } elseif ($q -ne 'gone' -or $t -gt $qs) { $left[$k] = $true; if ($q -eq 'gone') { $q = 'alive' }; Say ($q + ' ' + $g + ' ' + $k) } }; if ($new.Count -eq 0) { $open = $false; break }; foreach ($q in $new) { try { $q.Kill() } catch { $null = $_ } } }; foreach ($q in $pins) { $null = $q.WaitForExit([int][Math]::Max(0, ($end - [DateTime]::UtcNow).TotalMilliseconds)); $q.Refresh() }; if ($p.HasExited -and -not $open) { Say ('killed ' + $g + ' ' + $p.Id) } else { Say ('alive ' + $g + ' ' + $p.Id) }; for ($i = 1; $i -lt $pins.Count; $i++) { if (-not $pins[$i].HasExited) { Say ('alive ' + $g + ' ' + $pins[$i].Id) } } }",
  // The console host Windows started for a dead cmd.exe root: no work of the verification, it exits with its last client.
  "$conhost = Norm ([Environment]::SystemDirectory + '\\conhost.exe')",
  // A root is created before the current holder of the server's pid (a later owner of that pid is no parent of it), and
  // before the snapshot (a pid reused since is never pinned as the root). #229: a dead root's child created after
  // $until (this process's start) but before $seen (the end of the root's run, when that is later) is reported
  // (`after`), never killed; a child created after the current holder of the root's pid is that holder's. Without $seen
  // nothing past $until is looked at (fail safe: no `after` range). #239: past $seen, while the root's pid is free or its
  // holder ($heldAt) is newer than the child, a child naming the slot is `after` too: a dead root that outlived its
  // server may have started it after this process started, past the run's recorded end. A holder whose creation time
  // is unknown may be anyone's parent: nothing at or after $from is killed ($until, $seen and $bound below it), and
  // every later child naming the slot is `after`. The target's recorded creation time goes to EndTree (its pin).
  "function Sweep($g, $id, $from, $rootTo, $bound, $until, $server, $cmd, $seen) { if ($null -eq $seen) { $seen = $until }; $h = $byId[[int]$server]; if ($null -ne $h) { $ht = Ms $h.CreationDate; if ($ht -ge 0 -and $ht -lt $rootTo) { $rootTo = $ht } }; $heldAt = [long]::MaxValue; $r = $byId[[int]$id]; if ($null -ne $r) { $t = Ms $r.CreationDate; if ($t -ge $from -and $t -le $rootTo -and $r.ParentProcessId -eq $server) { if ((Has $r.CommandLine (Text $cmd)) -or (Has $r.CommandLine $slot)) { EndTree $g $id $from ([Math]::Min($rootTo, $snap)) $t } else { Say ('unattributed ' + $g + ' ' + $id) }; return }; if ($t -ge 0) { $heldAt = $t; if ($t -lt $until) { $until = $t }; if ($t -lt $seen) { $seen = $t } } else { $until = [Math]::Min($until, $from - 1); $seen = [Math]::Min($seen, $from - 1) }; if ($bound -gt $until) { $bound = $until } }; $kids = $byParent[[int]$id]; if ($null -eq $kids) { return }; foreach ($c in $kids) { try { $t = Ms $c.CreationDate; if ($t -lt $from) { continue }; if ($null -ne $c.ExecutablePath -and (Norm $c.ExecutablePath) -eq $conhost) { continue }; if ($t -gt $seen) { if ($t -lt $heldAt -and (Has $c.CommandLine $slot)) { Say ('after ' + $g + ' ' + $c.ProcessId) }; continue }; if ($t -gt $until) { Say ('after ' + $g + ' ' + $c.ProcessId); continue }; if ($t -gt $bound) { Say ('late ' + $g + ' ' + $c.ProcessId); continue }; if (Has $c.CommandLine $slot) { EndTree $g $c.ProcessId $from $bound $t } else { Say ('unattributed ' + $g + ' ' + $c.ProcessId) } } catch { Say ('unattributed ' + $g + ' ' + $c.ProcessId) } } }",
];

/**
 * M2: the one process snapshot of a sweep, and its time (taken first: a process pinned with a start no later than it is
 * the one the snapshot saw). #239: through WMI (`Get-WmiObject`), whose CreationDate is the DMTF text with its UTC offset
 * (`Ms`); CIM's is a local [datetime] built by the CIM layer, which may not tell the two instants of a repeated hour apart.
 */
const DEAD_SWEEP_SNAPSHOT: readonly string[] = [
  "$snap = Ms (Get-Date)",
  "$byId = @{}; $byParent = @{}",
  "foreach ($q in @(Get-WmiObject -Class Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine,ExecutablePath)) { $byId[[int]$q.ProcessId] = $q; $k = [int]$q.ParentProcessId; if (-not $byParent.ContainsKey($k)) { $byParent[$k] = New-Object System.Collections.ArrayList }; $null = $byParent[$k].Add($q) }",
];

/** Test-only: the sweep script's head (preference, language-mode check, functions), without its snapshot or groups. */
export function deadSweepFunctionsForTests(): string {
  return DEAD_SWEEP_FUNCTIONS.join("; ");
}

/**
 * Windows PowerShell sweep of every group (see `killRecordedTrees`), in the style of `armSweeper`: Windows PowerShell 5.1
 * at normal priority, FullLanguage mode required (exit 3 otherwise), single quotes only in the script (every caller
 * text is base64), ONE process snapshot filtered in memory, bounded by `timeoutMs` and `signal` (M2). Per process it looked
 * at it prints `killed|alive|unattributed|late|after|gone <group> <pid>`, per group `server-alive <group>` (its server
 * lives), `server-unknown <group>` (the holder of its server's pid cannot be told apart from the server, #229) and
 * `group <group>` once the group is done, and `swept` at its end. A group without its marker confirms nothing.
 */
function sweepDeadWindows(input: RecordedTreeKillInput, groups: readonly RecordedTreeGroup[]): Promise<RecordedTreeKill> {
  const timeoutMs = input.timeoutMs ?? SWEEP_TIMEOUT_MS;
  if (input.signal?.aborted === true) return Promise.resolve(readDeadSweep("", groups, "aborted"));
  const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");
  const lines: string[] = [];
  groups.forEach((g, gi) => {
    const server = Number.isSafeInteger(g.serverPid) && g.serverPid > 0 ? g.serverPid : 0;
    const sweeps = g.roots.map((r) => {
      const from = Math.floor(r.startedAtMs - SWEEP_CLOCK_SLACK_MS);
      // A process created after the current holder of the server's pid is not the dead server's child (the script also
      // caps this by the holder its snapshot finds).
      const rootTo = Math.ceil(Math.min(r.startedAtMs + RECORDED_ROOT_SPAWN_MS, g.serverPidHeldSinceMs ?? Infinity));
      const until = Math.ceil(Math.max(input.until, r.startedAtMs) + SWEEP_CLOCK_SLACK_MS);
      // M1: the newest creation time of a process the root itself started (the end of its run): its exit, its deadline,
      // and (re-review 1) the server's last heartbeat, past which nothing recorded the root. Unknown without any of them.
      const ends: number[] = [];
      if (r.deadlineMs !== null) ends.push(Math.ceil(r.startedAtMs + r.deadlineMs + KILL_GRACE_MS + DEAD_ROOT_CHILD_SLACK_MS));
      if (r.exitedAtMs !== null) ends.push(Math.ceil(r.exitedAtMs + SWEEP_CLOCK_SLACK_MS));
      if (g.recordedUntilMs !== null) ends.push(Math.ceil(g.recordedUntilMs));
      const runEnd = ends.length === 0 ? Number.MAX_SAFE_INTEGER : Math.min(...ends);
      // Killed only up to `until`; #229: a child created after it but within the run (the dead server outlived this
      // process's start) is reported, never killed, so `seen` reaches the run's end.
      return `Sweep ${gi} ${r.pid} ${from} ${rootTo} ${Math.min(until, runEnd)} ${until} ${server} '${b64(r.command)}' ${Math.max(until, runEnd)}`;
    });
    if (sweeps.length > 0) {
      lines.push(`$slot = Text '${b64(g.slotPath.replace(/[\\/]+$/, ""))}'`);
      const body = sweeps.join("; ");
      if (g.serverPidLive) {
        // L8, #229: the holder of the server's pid is judged against the roots' starts, never the uptime-derived
        // `serverStartedAtMs` (see `RecordedTreeGroup.serverPidLive`).
        const starts = g.roots.map((r) => r.startedAtMs);
        const first = Math.floor(Math.min(...starts) - SWEEP_CLOCK_SLACK_MS);
        const last = Math.ceil(Math.max(...starts) + SWEEP_CLOCK_SLACK_MS);
        lines.push(`$held = ServerHeld ${server} ${first} ${last}; if ($held -eq 'alive') { Say ('server-alive ${gi}') } elseif ($held -eq 'unknown') { Say ('server-unknown ${gi}') } else { ${body} }`);
      } else {
        lines.push(body);
      }
    }
    lines.push(`Say ('group ${gi}')`);
  });
  const script = [...DEAD_SWEEP_FUNCTIONS, ...DEAD_SWEEP_SNAPSHOT, ...lines, `Say ('${DEAD_SWEEP_MARKER}')`].join("; ");
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    let limit: ReturnType<typeof setTimeout> | undefined;
    let onAbort = (): void => {};
    const done = (failure: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      input.signal?.removeEventListener("abort", onAbort);
      resolve(readDeadSweep(output, groups, failure));
    };
    let ps: ChildProcess;
    try {
      ps = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
        // QA-G-9 and #256 follow-up: neither the host's cwd (the user's project) nor a temp dir (helperCwd).
        cwd: helperCwd(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (e) {
      done(`spawn error: ${String(e)}`);
      return;
    }
    const sweeper = ps;
    sweeper.stdout?.setEncoding("utf8");
    sweeper.stdout?.on("data", (s: string) => { output += s; });
    sweeper.on("error", (e) => done(`spawn error: ${e.message}`));
    sweeper.on("close", (code, sig) => done(
      code === 0 ? undefined : code === 3 ? "PowerShell is not in FullLanguage mode (exit 3)" : code === null ? `killed by ${sig}` : `exit ${code}`,
    ));
    onAbort = () => {
      sweeper.kill();
      done("aborted");
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    limit = setTimeout(() => {
      sweeper.kill();
      done(`timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    // The sweeper process keeps the loop alive while it runs; its bound never does.
    limit.unref();
  });
}

function readDeadSweep(output: string, groups: readonly RecordedTreeGroup[], failure: string | undefined): RecordedTreeKill {
  const seen = groups.map(() => ({
    serverAlive: false, serverUnknown: false, done: false,
    killed: [] as number[], notEnded: [] as number[], unattributed: [] as number[], late: [] as number[], after: [] as number[],
  }));
  // Each group's own marker decides; the final DEAD_SWEEP_MARKER only shows the script ran to its end.
  for (const line of output.split(/\r?\n/)) {
    const marker = /^(server-alive|server-unknown|group) (\d+)$/.exec(line);
    if (marker !== null) {
      const s = seen[Number(marker[2])];
      if (s !== undefined && marker[1] === "group") s.done = true;
      else if (s !== undefined && marker[1] === "server-unknown") s.serverUnknown = true;
      else if (s !== undefined) s.serverAlive = true;
      continue;
    }
    const m = /^(killed|alive|unattributed|late|after) (\d+) (\d+)$/.exec(line);
    const s = m === null ? undefined : seen[Number(m[2])];
    if (m === null || s === undefined) continue;
    const list = { killed: s.killed, alive: s.notEnded, unattributed: s.unattributed, late: s.late, after: s.after }[m[1] as "killed" | "alive" | "unattributed" | "late" | "after"];
    // A process reported twice (a tree's child met again by a follow-up round) is listed once.
    if (!list.includes(Number(m[3]))) list.push(Number(m[3]));
  }
  const why = failure ?? "no marker";
  return {
    groups: groups.map((g, i): RecordedGroupKill => {
      const s = seen[i];
      if (s === undefined || !s.done) {
        const unconfirmed = unconfirmedGroup(g, s?.killed ?? [], s === undefined ? [] : [...s.notEnded, ...s.unattributed, ...s.late, ...s.after], why);
        return s === undefined ? unconfirmed : { ...unconfirmed, ...(s.late.length === 0 ? {} : { late: s.late }), ...(s.after.length === 0 ? {} : { after: s.after }) };
      }
      if (s.serverAlive) return { serverAlive: true, killed: [], alive: [] };
      if (s.serverUnknown) {
        // #229: nothing of the group was looked at, so every recorded root may still run.
        return {
          serverAlive: false, killed: [], alive: [...new Set(g.roots.map((r) => r.pid))],
          reason: `the process holding server pid ${g.serverPid} was created neither before nor after the recorded roots started (a clock step?), so it may be the live server: nothing was killed`,
        };
      }
      const reasons = [
        ...(s.notEnded.length > 0 ? [`the kill of pid ${s.notEnded.join(", ")} could not be confirmed`] : []),
        // #239: also a tree's child not created after its parent, and a process whose start disagrees with its record.
        ...(s.unattributed.length > 0 ? [`pid ${s.unattributed.join(", ")} could not be attributed to a recorded tree (its command line does not name the slot, it was not created after its parent, or its start disagrees with the process snapshot), never killed`] : []),
        ...(s.late.length > 0 ? [`pid ${s.late.join(", ")} was started after the recorded run could still start processes (a later owner of its pid?), never killed`] : []),
        ...(s.after.length > 0 ? [`pid ${s.after.join(", ")} was started after this process started (by the dead server's run or a later owner of its pid?), never killed`] : []),
      ];
      const alive = [...new Set([...s.notEnded, ...s.unattributed, ...s.late, ...s.after])];
      const apart = { ...(s.late.length === 0 ? {} : { late: s.late }), ...(s.after.length === 0 ? {} : { after: s.after }) };
      return reasons.length === 0 ? { serverAlive: false, killed: s.killed, alive, ...apart } : { serverAlive: false, killed: s.killed, alive, ...apart, reason: reasons.join("; ") };
    }),
  };
}
