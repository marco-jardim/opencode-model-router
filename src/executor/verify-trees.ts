// #189 R2-pre-2: the process journal of plan-task verifications and the activation sweep of a dead server's trees.
//
// A plan-task verification records every root its check seams spawn (verify/exec.ts `onSpawn`/`onExit`/`onSettle`) in one
// file per attempt, `<executor home>/verify-trees/<planId>/<taskId>#<n>.json`, together with the identity of the server that
// ran it (pid, token, host name, process start and, on POSIX, its kernel start: /proc ticks on Linux, `ps` seconds on
// macOS), the platform and the slot. A server that dies by a signal skips exec.ts's exit hook, so those trees can outlive
// it and overlap the re-verification of the next activation (its clean, ports, locks). At activation the runtime sweeps the plan's files once: every file whose server is
// dead (and is not this process) goes to ONE `killRecordedTrees` call, bounded as a whole; a file whose trees are proven
// gone is removed, any other is reported so the runtime parks the slot's recovered work. A record that fails validation
// is never acted on.
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  killRecordedTrees, parsePsStart, processStart, runPsAsync, type PsRunner, type PsSweepRunner, type RecordedRoot, type RecordedTreeGroup,
  type RecordedTreeKill, type RecordedTreeKillInput,
} from "../verify/exec";
import type { ProcessJournal, SpawnedProcess } from "../verify/types";
import { assertPlanId, VERIFY_TREES_DIRNAME } from "./paths";
import type { ProcessIdentity } from "./process-identity";
import { SLOT_NAME_PATTERN } from "./slots/pool";
import { isTaskId, type PlanId, type TaskId } from "./types";

export { VERIFY_TREES_DIRNAME };

/** M2: the bound of one whole activation sweep (every journal of the plan). */
export const VERIFY_TREE_SWEEP_MS = 60_000;
/**
 * While a journal has roots in flight its server touches the file's mtime this often (the heartbeat). A sweep takes the
 * mtime plus this interval plus JOURNAL_HEARTBEAT_SLACK_MS as the newest time the server was alive: nothing recorded a
 * root past it, so a dead root's child created later may belong to a later owner of the root's pid (reported, never killed).
 */
export const JOURNAL_HEARTBEAT_MS = 2000;
/** How late a heartbeat may land (a busy event loop, coarse file times) before the server counts as gone. */
export const JOURNAL_HEARTBEAT_SLACK_MS = 3000;

/** One journal file. */
export interface VerifyTreeRecord {
  readonly version: 1;
  /** `process.platform` of the server: a record of another system (same host name, other pid space) is never acted on. */
  readonly platform: string;
  /** The server that ran the verification; `startedAtMs` is its process start, `startTicks` its POSIX kernel start. */
  readonly server: {
    readonly pid: number; readonly token: string; readonly hostname: string; readonly startedAtMs: number; readonly startTicks: number | null;
  };
  /** The server's heartbeat interval (JOURNAL_HEARTBEAT_MS): its mtime is touched this often while roots are in flight. */
  readonly heartbeatMs: number;
  readonly planId: PlanId;
  readonly taskId: TaskId;
  readonly n: number;
  readonly slot: { readonly name: string; readonly path: string };
  /** The roots still running when the file was last written. */
  readonly roots: readonly RecordedRoot[];
}

/** The trees of one journal file a sweep could not prove gone (or could not look at). */
export interface AliveVerifyTree {
  /** The slot name; "" when it is not known (a journal that could not be read or was refused, or no journal at all). */
  readonly slot: string;
  /** The attempt's task; null when not even the file name gives it (then every recovered work of the plan waits). */
  readonly taskId: TaskId | null;
  readonly n: number | null;
  readonly serverPid: number | null;
  /** What may still run (the recorded roots when nothing could be checked). */
  readonly pids: readonly number[];
  /**
   * The part of `pids` started where a recorded root's child would be, but after the recorded run could still start
   * processes: maybe the user's own (an editor or a shell opened on the slot). Present only when non-empty.
   */
  readonly late?: readonly number[];
  /**
   * #229: the part of `pids` started where a recorded root's child would be, after this process started but while the
   * recorded run could still start processes: the dead server's run, or maybe the user's own. #239: also one naming the
   * slot started later, while the root's pid is free or held by a newer process (a root that outlived its server).
   * Present only when non-empty.
   */
  readonly after?: readonly number[];
  readonly reason: string;
}

/** A journal file the sweep refused: never acted on. */
export interface RefusedVerifyTree {
  readonly file: string;
  readonly reason: string;
}

export interface VerifyTreeSweep {
  readonly alive: readonly AliveVerifyTree[];
  /** Processes the sweep ended. */
  readonly killed: readonly number[];
  /** Files of dead servers whose trees were proven gone; each was removed. */
  readonly cleared: number;
  readonly refused: readonly RefusedVerifyTree[];
}

export interface VerifyTreeSweepOptions {
  /** L8: the plan's slots directory; a journal's slot must be the pool's path of a slot in it. */
  readonly slotsDir: string;
  /** M2: aborts the sweep (the attachment closing, dispose): what it has not confirmed parks. */
  readonly signal?: AbortSignal;
}

export interface VerifyTrees {
  /** The journal of attempt `n` of `taskId`, verified in `slot`. Throws on an id that is not a valid path segment. */
  journal(planId: PlanId, taskId: TaskId, n: number, slot: { readonly name: string; readonly path: string }): ProcessJournal;
  /** Sweeps the plan's journal files left by dead servers. Never rejects. */
  sweep(planId: PlanId, opts: VerifyTreeSweepOptions): Promise<VerifyTreeSweep>;
  /** Removes the plan's journal directory (purge). Never rejects. */
  purge(planId: PlanId): Promise<void>;
  /** Stops the heartbeat (the assembly's dispose); the journals stay for the next activation's sweep. */
  dispose?(): void;
}

export interface VerifyTreesDeps {
  /** The executor home. */
  home: string;
  self: ProcessIdentity;
  /** This process's start (ms epoch): the newest creation time of a dead root's child. Default: from process.uptime(). */
  selfStartedAtMs?: number;
  /** Same-host pid liveness (the launcher-liveness check, recovery.ts). */
  isAlive(pid: number): boolean;
  /** Test seam; default `killRecordedTrees`. */
  kill?(input: RecordedTreeKillInput): Promise<RecordedTreeKill>;
  log?(level: "info" | "warn" | "error", msg: string, detail?: string): void;
  /**
   * Test seams: the platform recorded and compared, the Linux /proc reader and the macOS `ps` runner (#192). #246: a
   * root's `ps` start is read asynchronously, after the spawn hook returned (default `runPsAsync`); the server's own
   * start is read once, synchronously, when this is created (default `runPs`; an asynchronous answer there records none).
   */
  platform?: NodeJS.Platform;
  readProc?(path: string): string;
  ps?: PsSweepRunner;
  /** M2: the bound of one sweep; default VERIFY_TREE_SWEEP_MS. */
  sweepTimeoutMs?: number;
  /** Test seam: the heartbeat interval; default JOURNAL_HEARTBEAT_MS. */
  heartbeatMs?: number;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function errorCode(e: unknown): string | undefined {
  const code: unknown = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

const isId = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const isText = (s: unknown): s is string => typeof s === "string" && s !== "";
const isTime = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const isTicks = (n: unknown): n is number | null => n === null || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0);

function parseRoot(v: unknown): RecordedRoot | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  // #229: a root's start is a time (Date.now() at spawn): never negative.
  if (!isId(r.pid) || !isTime(r.startedAtMs) || !(r.pgid === null || isId(r.pgid))) return null;
  if (typeof r.command !== "string" || !(r.deadlineMs === null || isTime(r.deadlineMs)) || !(r.exitedAtMs === null || isTime(r.exitedAtMs))) return null;
  if (!isTicks(r.startTicks)) return null;
  return { pid: r.pid, startedAtMs: r.startedAtMs, pgid: r.pgid, command: r.command, deadlineMs: r.deadlineMs, exitedAtMs: r.exitedAtMs, startTicks: r.startTicks };
}

/** The record in `text`, or null when it is not a well-formed journal of `planId` (shape only; see the sweep's checks). */
export function parseVerifyTreeRecord(text: string, planId: PlanId): VerifyTreeRecord | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const server = typeof o.server === "object" && o.server !== null ? (o.server as Record<string, unknown>) : null;
  const slot = typeof o.slot === "object" && o.slot !== null ? (o.slot as Record<string, unknown>) : null;
  if (o.version !== 1 || !isText(o.platform) || server === null || slot === null || o.planId !== planId || !isTaskId(o.taskId) || !isId(o.n)) return null;
  if (typeof o.heartbeatMs !== "number" || !Number.isFinite(o.heartbeatMs) || o.heartbeatMs <= 0) return null;
  if (!isId(server.pid) || !isText(server.token) || typeof server.hostname !== "string" || !isTicks(server.startTicks)) return null;
  if (typeof server.startedAtMs !== "number" || !Number.isFinite(server.startedAtMs)) return null;
  if (!isText(slot.name) || !isText(slot.path) || !Array.isArray(o.roots)) return null;
  const roots: RecordedRoot[] = [];
  for (const raw of o.roots) {
    const root = parseRoot(raw);
    if (root === null) return null;
    roots.push(root);
  }
  return {
    version: 1,
    platform: o.platform,
    server: { pid: server.pid, token: server.token, hostname: server.hostname, startedAtMs: server.startedAtMs, startTicks: server.startTicks },
    heartbeatMs: o.heartbeatMs,
    planId, taskId: o.taskId, n: o.n,
    slot: { name: slot.name, path: slot.path },
    roots,
  };
}

/** The attempt a journal file name gives (`<taskId>#<n>.json`), or null. */
function attemptOfFile(name: string): { taskId: TaskId; n: number } | null {
  const m = /^(.+)#(\d+)\.json$/.exec(name);
  const taskId = m?.[1];
  const n = Number(m?.[2]);
  return taskId !== undefined && isTaskId(taskId) && Number.isSafeInteger(n) && n >= 1 ? { taskId, n } : null;
}

interface JournalFile {
  readonly header: Omit<VerifyTreeRecord, "roots">;
  readonly roots: Map<string, RecordedRoot>;
}

export function createVerifyTrees(d: VerifyTreesDeps): VerifyTrees {
  const startedAtMs = d.selfStartedAtMs ?? Math.floor(Date.now() - process.uptime() * 1000);
  const kill = d.kill ?? ((input: RecordedTreeKillInput) => killRecordedTrees(input));
  const platform = d.platform ?? process.platform;
  const readProc = d.readProc ?? ((path: string) => readFileSync(path, "utf8"));
  /**
   * The server's own start, once, synchronously: the journal header carries it from its first write. macOS: the seam's
   * answer only when it is synchronous (an asynchronous one cannot be waited for here: no start), else `runPs`.
   */
  const psNow: PsRunner | undefined = d.ps === undefined ? undefined : (pid) => {
    const out = d.ps?.(pid) ?? null;
    if (typeof out === "string" || out === null) return out;
    void out.catch(() => undefined);
    return null;
  };
  /** L5: the POSIX start of `pid`, /proc ticks or (macOS) `ps` seconds; null on Windows or when it cannot be read. */
  const startTicksOf = (pid: number): number | null => processStart(pid, { platform, readProc, ps: psNow })?.ticks ?? null;
  const serverStartTicks = startTicksOf(process.pid);
  /** This process's journals with roots in flight, by file path (several journal objects of one attempt share one entry). */
  const files = new Map<string, JournalFile>();
  /** Paths whose write failure was already logged (once per file). */
  const warned = new Set<string>();
  const log = (level: "info" | "warn" | "error", msg: string, detail?: string): void => {
    try { d.log?.(level, msg, detail); } catch { /* logging never fails a verification or a sweep */ }
  };
  const dirOf = (planId: PlanId): string => join(d.home, VERIFY_TREES_DIRNAME, assertPlanId(planId));
  const heartbeatMs = d.heartbeatMs ?? JOURNAL_HEARTBEAT_MS;
  /** The heartbeat (re-review 1): one unref'd timer touching every journal with roots in flight; none without them. */
  let beat: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  const beatOnce = (): void => {
    const now = new Date();
    for (const [path, file] of files) {
      if (file.roots.size === 0) continue;
      try {
        utimesSync(path, now, now);
      } catch {
        // Gone or unwritable: the next write of the journal recreates it (and logs a failure).
      }
    }
  };
  /** Starts the heartbeat while a journal has roots in flight, and stops it once none has (or after dispose). */
  const syncBeat = (): void => {
    const needed = !disposed && [...files.values()].some((f) => f.roots.size > 0);
    if (needed && beat === undefined) {
      beat = setInterval(beatOnce, heartbeatMs);
      beat.unref?.();
    } else if (!needed && beat !== undefined) {
      clearInterval(beat);
      beat = undefined;
    }
  };

  /** Rewrites (atomically) or removes the file of `path`; the entry goes only once its file did. Never throws. */
  const write = (path: string, file: JournalFile): void => {
    try {
      if (file.roots.size === 0) {
        rmSync(path, { force: true });
        files.delete(path);
        return;
      }
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...file.header, roots: [...file.roots.values()] }));
      renameSync(tmp, path);
    } catch (e) {
      if (warned.has(path)) return;
      warned.add(path);
      log("warn", `the verification process journal ${path} could not be written; a restart cannot end what this verification leaves running`, errorText(e));
    } finally {
      syncBeat();
    }
  };

  /**
   * #246 (macOS): a root's `ps` start, read off the spawn hook: `ps` runs only after the hook returned (default
   * `runPsAsync`, bounded, never blocking the event loop), and its answer is written into the root's entry, which was
   * journaled without a start first. Only while that entry is still recorded without one, so a settled root is never
   * written back and the journal keeps its spawn -> exit -> settle order. L1: only while the root has not exited (its pid
   * may name another process once it was reaped, and Node records the exit in the same tick it reaps the root), and only
   * when `ps` shows it leading its recorded process group. A `ps` that fails or prints no start, or either guard failing,
   * leaves null, and the sweep parks that root's group ("its start was not recorded").
   */
  const fillStart = (path: string, key: string, pid: number): void => {
    const ps = d.ps ?? runPsAsync;
    void Promise.resolve()
      .then(() => ps(pid))
      .then((out) => {
        const start = out === null ? null : parsePsStart(out);
        const file = files.get(path);
        const current = file?.roots.get(key);
        if (start === null || file === undefined || current === undefined || current.startTicks !== null) return;
        if (current.exitedAtMs !== null || start.pgrp !== current.pgid) return;
        file.roots.set(key, { ...current, startTicks: start.ticks });
        write(path, file);
      })
      .catch(() => { /* ps could not run: the root keeps no start */ });
  };

  const remove = async (path: string): Promise<void> => {
    try {
      await rm(path, { force: true });
    } catch (e) {
      log("warn", `the verification process journal ${path} could not be removed; the next sweep removes it`, errorText(e));
    }
  };

  /** One spelling of a path for comparison: resolved, case-folded on Windows, else the native real path of both. */
  const samePath = (a: string, b: string): boolean => {
    const fold = (p: string): string => (platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
    if (fold(a) === fold(b)) return true;
    try {
      return fold(realpathSync.native(a)) === fold(realpathSync.native(b));
    } catch {
      return false;
    }
  };

  /** L8: why a well-formed record must not be acted on, and whether its attempt's recovered work waits (null: accepted). */
  const refusalOf = (rec: VerifyTreeRecord, file: string, slotsDir: string): { reason: string; park: boolean } | null => {
    if (rec.platform !== platform) return { reason: `recorded on ${rec.platform}, swept on ${platform}`, park: false };
    const expected = `${rec.taskId}#${rec.n}.json`;
    if (file !== expected) return { reason: `the file name is not ${expected}`, park: true };
    const slotPath = join(slotsDir, rec.slot.name);
    const path = resolve(rec.slot.path);
    if (!SLOT_NAME_PATTERN.test(rec.slot.name) || dirname(path) === path || !samePath(path, slotPath)) {
      return { reason: `the slot path is not the pool's path of slot ${rec.slot.name} in ${slotsDir}: ${rec.slot.path}`, park: true };
    }
    const early = rec.roots.find((r) => r.startedAtMs < rec.server.startedAtMs);
    if (early !== undefined) return { reason: `the server started after its root ${early.pid}`, park: true };
    return null;
  };

  return {
    journal(planId, taskId, n, slot) {
      if (!isTaskId(taskId) || !isId(n)) throw new Error(`invalid verification journal id ${JSON.stringify(`${taskId}#${n}`)}`);
      const path = join(dirOf(planId), `${taskId}#${n}.json`);
      const header: JournalFile["header"] = {
        version: 1,
        platform,
        server: { pid: d.self.pid, token: d.self.token, hostname: d.self.hostname, startedAtMs, startTicks: serverStartTicks },
        heartbeatMs,
        planId, taskId, n,
        slot: { name: slot.name, path: slot.path },
      };
      const keyOf = (root: SpawnedProcess): string => `${root.pid}:${root.startedAtMs}`;
      return {
        spawned(root, command) {
          const file = files.get(path) ?? { header, roots: new Map<string, RecordedRoot>() };
          files.set(path, file);
          // #246: macOS records the root without a start first and fills it in asynchronously (fillStart); Linux reads
          // /proc here (one file read), Windows records none.
          const darwin = platform === "darwin";
          file.roots.set(keyOf(root), {
            pid: root.pid, startedAtMs: root.startedAtMs, pgid: root.pgid, command, deadlineMs: root.deadlineMs, exitedAtMs: null,
            startTicks: darwin ? null : startTicksOf(root.pid),
          });
          write(path, file);
          if (darwin) fillStart(path, keyOf(root), root.pid);
        },
        exited(root, exitedAtMs) {
          const file = files.get(path);
          const known = file?.roots.get(keyOf(root));
          if (file === undefined || known === undefined) return;
          file.roots.set(keyOf(root), { ...known, exitedAtMs });
          write(path, file);
        },
        settled(root) {
          const file = files.get(path);
          if (file === undefined || !file.roots.delete(keyOf(root))) return;
          write(path, file);
        },
      };
    },

    async sweep(planId, opts) {
      const alive: AliveVerifyTree[] = [];
      const killed: number[] = [];
      const refused: RefusedVerifyTree[] = [];
      let cleared = 0;
      let dir: string;
      let names: string[];
      try {
        dir = dirOf(planId);
        names = await readdir(dir);
      } catch (e) {
        if (errorCode(e) === "ENOENT") return { alive, killed, cleared, refused };
        // Fail closed: nothing proves the trees gone, so every recovered verification of the plan waits.
        alive.push({ slot: "", taskId: null, n: null, serverPid: null, pids: [], reason: `the journal directory could not be read: ${errorText(e)}` });
        return { alive, killed, cleared, refused };
      }
      const candidates: Array<{ path: string; record: VerifyTreeRecord; group: RecordedTreeGroup }> = [];
      for (const name of names.sort()) {
        if (!name.endsWith(".json")) continue;
        const path = join(dir, name);
        // This process's own verification is still running: never swept.
        if (files.has(path)) continue;
        const attempt = attemptOfFile(name);
        let text: string;
        try {
          text = await readFile(path, "utf8");
        } catch (e) {
          if (errorCode(e) === "ENOENT") continue;
          // M3: a journal that cannot be read now (EBUSY, EPERM, EACCES) is kept, and its attempt's work waits.
          alive.push({ slot: "", taskId: attempt?.taskId ?? null, n: attempt?.n ?? null, serverPid: null, pids: [],
            reason: `the journal ${name} could not be read: ${errorText(e)}` });
          continue;
        }
        // Re-review 1: the server's last heartbeat (the journal's mtime); unknown when the file vanished meanwhile.
        let beatAtMs: number | null = null;
        try {
          beatAtMs = (await stat(path)).mtimeMs;
        } catch {
          beatAtMs = null;
        }
        const record = parseVerifyTreeRecord(text, planId);
        if (record === null) {
          // Written atomically, so only a foreign or damaged file: it names no process this sweep could prove its own.
          refused.push({ file: name, reason: "not a journal record; removed" });
          log("warn", `the verification process journal ${path} is not a journal record; removed`);
          await remove(path);
          continue;
        }
        const server = record.server;
        // Another host's journal (a shared repository): its processes are not this host's to judge.
        if (server.hostname !== d.self.hostname) continue;
        const refusal = refusalOf(record, name, opts.slotsDir);
        if (refusal !== null) {
          refused.push({ file: name, reason: refusal.reason });
          log("warn", `the verification process journal ${path} was refused (${refusal.reason}); nothing was killed`);
          if (refusal.park) {
            alive.push({ slot: "", taskId: attempt?.taskId ?? null, n: attempt?.n ?? null, serverPid: null, pids: [],
              reason: `the journal ${name} was refused (${refusal.reason}); nothing was killed: check it, then remove it` });
          }
          continue;
        }
        let serverPidLive: boolean;
        /** Re-review 2: when the process holding the server's pid now was created, when that is known here. */
        let heldSinceMs: number | null = null;
        if (server.pid === d.self.pid) {
          // This very process (its own journal is in `files`), or an earlier one whose pid it reuses: then dead, and no
          // process created after this one's start is that server's child.
          if (server.token === d.self.token) continue;
          serverPidLive = false;
          heldSinceMs = startedAtMs;
        } else {
          // L8: a pid that answers is checked by its start in the sweep (a later owner of the pid leaves the server dead).
          serverPidLive = d.isAlive(server.pid);
        }
        if (record.roots.length === 0) {
          await remove(path);
          cleared += 1;
          continue;
        }
        candidates.push({
          path, record,
          group: {
            serverPid: server.pid, serverStartedAtMs: server.startedAtMs, serverStartTicks: server.startTicks, serverPidLive,
            recordedUntilMs: beatAtMs === null ? null : beatAtMs + record.heartbeatMs + JOURNAL_HEARTBEAT_SLACK_MS,
            serverPidHeldSinceMs: heldSinceMs,
            // #229: the pool's path of the slot, which `refusalOf` proved the recorded one is (a junction or another case
            // spelling is matched as that path, never as the recorded text).
            slotPath: resolve(opts.slotsDir, record.slot.name), roots: record.roots,
          },
        });
      }
      if (candidates.length === 0) return { alive, killed, cleared, refused };

      // M2: one kill for every journal, bounded as a whole and aborted with the attachment.
      const timeoutMs = d.sweepTimeoutMs ?? VERIFY_TREE_SWEEP_MS;
      const controller = new AbortController();
      let stoppedBy: string | undefined;
      const stop = (why: string): void => {
        stoppedBy ??= why;
        controller.abort();
      };
      const onAbort = (): void => stop("the sweep was aborted");
      if (opts.signal?.aborted === true) onAbort();
      else opts.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => stop(`the sweep did not finish within ${timeoutMs} ms`), timeoutMs);
      timer.unref?.();
      const stopped = new Promise<"stopped">((res) => {
        if (controller.signal.aborted) res("stopped");
        else controller.signal.addEventListener("abort", () => res("stopped"), { once: true });
      });
      let result: RecordedTreeKill | Error | "stopped";
      try {
        result = await Promise.race([
          kill({ groups: candidates.map((c) => c.group), until: startedAtMs, signal: controller.signal, timeoutMs }),
          stopped,
        ]);
      } catch (e) {
        result = e instanceof Error ? e : new Error(String(e));
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      }
      for (const [i, c] of candidates.entries()) {
        const parkWith = (pids: readonly number[], reason: string, late?: readonly number[], after?: readonly number[]): void => {
          const base = { slot: c.record.slot.name, taskId: c.record.taskId, n: c.record.n, serverPid: c.record.server.pid, pids, reason };
          alive.push({
            ...base, ...(late === undefined || late.length === 0 ? {} : { late }), ...(after === undefined || after.length === 0 ? {} : { after }),
          });
        };
        const roots = c.record.roots.map((r) => r.pid);
        if (stoppedBy !== undefined) {
          parkWith(roots, stoppedBy);
          continue;
        }
        if (result === "stopped") continue; // unreachable: stopping sets the reason first
        if (result instanceof Error) {
          parkWith(roots, result.message);
          continue;
        }
        const g = result.groups[i];
        if (g === undefined) {
          parkWith(roots, "the kill reported nothing for this journal");
          continue;
        }
        // A live server's journal is its own: kept, not acted on.
        if (g.serverAlive) continue;
        killed.push(...g.killed);
        if (g.killed.length > 0) {
          log("info", `ended ${g.killed.length} process tree(s) a dead server's verification of ${c.record.taskId}#${c.record.n} left in slot ${c.record.slot.name}: pid ${g.killed.join(", ")}`);
        }
        if (g.alive.length === 0) {
          await remove(c.path);
          cleared += 1;
          continue;
        }
        parkWith(g.alive, g.reason ?? "the kill could not be confirmed", g.late, g.after);
      }
      return { alive, killed, cleared, refused };
    },

    async purge(planId) {
      let dir: string;
      try {
        dir = dirOf(planId);
      } catch {
        return;
      }
      for (const path of [...files.keys()]) if (dirname(path) === dir) files.delete(path);
      syncBeat();
      try {
        await rm(dir, { recursive: true, force: true });
      } catch (e) {
        log("warn", `the verification process journals of plan ${planId} could not be removed`, errorText(e));
      }
    },

    dispose() {
      disposed = true;
      syncBeat();
    },
  };
}
