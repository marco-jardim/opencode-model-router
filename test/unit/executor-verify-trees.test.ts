import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createVerifyTrees,
  JOURNAL_HEARTBEAT_MS,
  JOURNAL_HEARTBEAT_SLACK_MS,
  parseVerifyTreeRecord,
  VERIFY_TREES_DIRNAME,
} from "../../src/executor/verify-trees";
import { isPlanId } from "../../src/executor/paths";
import type { RecordedTreeKill, RecordedTreeKillInput } from "../../src/verify/exec";

// #189 R2-pre-2: the per-attempt process journal and the activation sweep over it (the kill itself is a seam here; see
// exec-recorded-trees.test.ts and test/integration/verify-tree-sweep.test.ts).

const PLAN = "p-20261128-abcdef";
const WIN = { platform: "win32" as const };
const self = { pid: 100, hostname: "host-a", token: "tok-self" };
const dead = { pid: 4242, hostname: "host-a", token: "tok-dead" };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function env() {
  const h = mkdtempSync(join(tmpdir(), "omr-vt-"));
  dirs.push(h);
  const slotsDir = join(h, "slots");
  return { h, slotsDir, slot: { name: "slot-1", path: join(slotsDir, "slot-1") } };
}
type Env = ReturnType<typeof env>;

const root = (pid: number) => ({ pid, startedAtMs: 1000 + pid, pgid: null, deadlineMs: 30_000 });
const recorded = (pid: number, command = `cmd-${pid}`) => ({ ...root(pid), command, exitedAtMs: null, startTicks: null });
const planDir = (h: string): string => join(h, VERIFY_TREES_DIRNAME, PLAN);
const fileOf = (h: string, name = "T1#2.json"): string => join(planDir(h), name);

/** A journal file left by the dead server (written through its own instance, which then "dies"). */
function leftByDeadServer(e: Env, roots = [root(11), root(12)], server = dead, taskId = "T1", n = 2, slot = e.slot): void {
  const vt = createVerifyTrees({ home: e.h, self: server, selfStartedAtMs: 7, isAlive: () => true, ...WIN });
  const j = vt.journal(PLAN, taskId, n, slot);
  for (const r of roots) j.spawned(r, `cmd-${r.pid}`);
  vt.dispose?.(); // the server "dies": its heartbeat stops
}

/** A kill seam answering each group with `answer(group index)`. */
function killer(answer: (i: number) => RecordedTreeKill["groups"][number] | Error) {
  return vi.fn(async (input: RecordedTreeKillInput): Promise<RecordedTreeKill> => {
    const groups = input.groups.map((_g, i) => answer(i));
    const thrown = groups.find((g) => g instanceof Error);
    if (thrown instanceof Error) throw thrown;
    return { groups: groups.filter((g): g is RecordedTreeKill["groups"][number] => !(g instanceof Error)) };
  });
}
const clear = { serverAlive: false, killed: [], alive: [] };

describe("process journal (one file per attempt)", () => {
  it("records the platform, the server identity, the slot and each root with its deadline and exit; removes the file with the last root", () => {
    const e = env();
    const vt = createVerifyTrees({ home: e.h, self, selfStartedAtMs: 5, isAlive: () => true, ...WIN });
    const j = vt.journal(PLAN, "T1", 2, e.slot);
    j.spawned(root(11), "npm test");
    j.spawned(root(12), "/usr/bin/node");
    j.exited(root(11), 1500);
    expect(JSON.parse(readFileSync(fileOf(e.h), "utf8"))).toEqual({
      version: 1, platform: "win32", server: { ...self, startedAtMs: 5, startTicks: null }, heartbeatMs: 2000, planId: PLAN, taskId: "T1", n: 2, slot: e.slot,
      roots: [{ ...recorded(11, "npm test"), exitedAtMs: 1500 }, recorded(12, "/usr/bin/node")],
    });
    j.settled(root(11));
    j.settled(root(11)); // twice: a no-op
    j.exited({ ...root(12), startedAtMs: 1 }, 9); // not this root (another start): a no-op
    expect(JSON.parse(readFileSync(fileOf(e.h), "utf8")).roots).toEqual([recorded(12, "/usr/bin/node")]);
    // Another journal object of the same attempt shares the file.
    vt.journal(PLAN, "T1", 2, e.slot).settled(root(12));
    expect(existsSync(fileOf(e.h))).toBe(false);
    expect(readdirSync(planDir(e.h))).toEqual([]); // no temp file left behind
    vt.journal(PLAN, "T1", 3, e.slot).settled(root(1)); // nothing journaled: nothing to do
  });

  it("L5: on POSIX the server's and each root's /proc start ticks are recorded at spawn", () => {
    const e = env();
    const stat = (pid: number, ticks: number): string => `${pid} (node) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0\n`;
    const procs: Record<string, string> = { [`/proc/${process.pid}/stat`]: stat(process.pid, 55), "/proc/11/stat": stat(11, 777) };
    const readProc = (path: string): string => {
      const text = procs[path];
      if (text === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return text;
    };
    const j = createVerifyTrees({ home: e.h, self, selfStartedAtMs: 5, isAlive: () => true, platform: "linux", readProc }).journal(PLAN, "T1", 2, e.slot);
    j.spawned({ ...root(11), pgid: 11 }, "npm test");
    j.spawned({ ...root(12), pgid: 12 }, "npm test"); // already reaped: no ticks
    const rec = JSON.parse(readFileSync(fileOf(e.h), "utf8"));
    expect(rec.platform).toBe("linux");
    expect(rec.server.startTicks).toBe(55);
    expect(rec.roots.map((r: { startTicks: number | null }) => r.startTicks)).toEqual([777, null]);
  });

  it("#192 PR4: on macOS (no /proc) the starts are read from ps, in whole seconds; a failing ps records none", async () => {
    const e = env();
    const S = Date.UTC(2026, 10, 28, 22, 57, 3) / 1000;
    const out: Record<number, string> = { [process.pid]: `${process.pid} Sat Nov 28 22:57:03 2026\n`, 11: "11 Sat Nov 28 22:57:04 2026\n" };
    const ps = (pid: number): string | null => {
      if (pid === 13) throw new Error("ps could not run");
      return out[pid] ?? null;
    };
    const readProc = (): string => { throw new Error("no /proc on macOS"); };
    const j = createVerifyTrees({ home: e.h, self, selfStartedAtMs: 5, isAlive: () => true, platform: "darwin", readProc, ps }).journal(PLAN, "T1", 2, e.slot);
    j.spawned({ ...root(11), pgid: 11 }, "npm test");
    j.spawned({ ...root(12), pgid: 12 }, "npm test"); // already gone: ps knows no such process
    j.spawned({ ...root(13), pgid: 13 }, "npm test"); // ps fails: no start, so the sweep can only park its group
    const starts = (): Array<number | null> => JSON.parse(readFileSync(fileOf(e.h), "utf8")).roots.map((r: { startTicks: number | null }) => r.startTicks);
    // #246: the roots' starts are filled in after the spawn hook returned.
    await vi.waitFor(() => expect(starts()).toEqual([S + 1, null, null]));
    const rec = JSON.parse(readFileSync(fileOf(e.h), "utf8"));
    expect(rec.platform).toBe("darwin");
    expect(rec.server.startTicks).toBe(S);
  });

  it("#246: on macOS the spawn hook never waits for ps: the root is journaled without a start, which is filled in once ps answers", async () => {
    const e = env();
    const S = Date.UTC(2026, 10, 28, 22, 57, 3) / 1000;
    const calls: number[] = [];
    const answers = new Map<number, { resolve: (out: string | null) => void; reject: (e: Error) => void }>();
    // The server's own start is read once, synchronously, at creation; each root's through a pending answer.
    const ps = (pid: number): string | null | Promise<string | null> => {
      if (pid === process.pid) return `${pid} Sat Nov 28 22:57:03 2026\n`;
      calls.push(pid);
      return new Promise((resolve, reject) => answers.set(pid, { resolve, reject }));
    };
    const readProc = (): string => { throw new Error("no /proc on macOS"); };
    const j = createVerifyTrees({ home: e.h, self, selfStartedAtMs: 5, isAlive: () => true, platform: "darwin", readProc, ps }).journal(PLAN, "T1", 2, e.slot);
    const read = () => JSON.parse(readFileSync(fileOf(e.h), "utf8")) as { server: { startTicks: number | null }; roots: Array<{ pid: number; startTicks: number | null; exitedAtMs: number | null }> };
    j.spawned({ ...root(11), pgid: 11 }, "npm test");
    // The hook returned with the root journaled, start unknown, and without ps even having been started.
    expect(calls).toEqual([]);
    expect(read().roots).toMatchObject([{ pid: 11, startTicks: null, exitedAtMs: null }]);
    expect(read().server.startTicks).toBe(S);
    j.spawned({ ...root(12), pgid: 12 }, "npm test");
    j.spawned({ ...root(13), pgid: 13 }, "npm test");
    j.spawned({ ...root(14), pgid: 14 }, "npm test");
    await vi.waitFor(() => expect(calls).toEqual([11, 12, 13, 14]));
    // Still unanswered: nothing filled yet.
    expect(read().roots.map((r) => r.startTicks)).toEqual([null, null, null, null]);
    // 11: ps answers while it runs, leading its recorded group: the start is written.
    answers.get(11)?.resolve("11 Sat Nov 28 22:57:04 2026\n");
    await vi.waitFor(() => expect(read().roots.find((r) => r.pid === 11)).toMatchObject({ startTicks: S + 1, exitedAtMs: null }));
    // 12 settles before ps answers: the late answer never writes the settled root back.
    j.settled({ ...root(12), pgid: 12 });
    answers.get(12)?.resolve("12 Sat Nov 28 22:57:05 2026\n");
    // 13: ps fails; 14: ps prints no start. Both stay null, so a sweep can only park their groups.
    answers.get(13)?.reject(new Error("ps could not run"));
    answers.get(14)?.resolve("garbage\n");
    await new Promise((r) => setTimeout(r, 50));
    expect(read().roots.map((r) => [r.pid, r.startTicks])).toEqual([[11, S + 1], [13, null], [14, null]]);
  });

  it("#246 L1: on macOS a start ps reads after the root exited, or for a process not leading the recorded group, is never written", async () => {
    const e = env();
    const S = Date.UTC(2026, 10, 28, 22, 57, 3) / 1000;
    const answers = new Map<number, (out: string | null) => void>();
    const ps = (pid: number): string | null | Promise<string | null> =>
      (pid === process.pid ? `${pid} Sat Nov 28 22:57:03 2026\n` : new Promise((resolve) => answers.set(pid, resolve)));
    const readProc = (): string => { throw new Error("no /proc on macOS"); };
    const j = createVerifyTrees({ home: e.h, self, selfStartedAtMs: 5, isAlive: () => true, platform: "darwin", readProc, ps }).journal(PLAN, "T1", 2, e.slot);
    const read = () => JSON.parse(readFileSync(fileOf(e.h), "utf8")) as { roots: Array<{ pid: number; startTicks: number | null; exitedAtMs: number | null }> };
    j.spawned({ ...root(11), pgid: 11 }, "npm test");
    j.spawned({ ...root(12), pgid: 12 }, "npm test");
    j.spawned({ ...root(13), pgid: 13 }, "npm test");
    await vi.waitFor(() => expect([...answers.keys()].sort()).toEqual([11, 12, 13]));
    // Exit guard: 11 exits before ps answers (its pid may name another process by then): the exit is journaled, the
    // start stays null, so a sweep parks the group rather than trust it.
    j.exited({ ...root(11), pgid: 11 }, 1500);
    answers.get(11)?.("11 Sat Nov 28 22:57:04 2026\n");
    // Group guard: ps shows 12 in another process group than the recorded one: no start.
    answers.get(12)?.("99 Sat Nov 28 22:57:05 2026\n");
    // Control: 13 still runs and leads its recorded group.
    answers.get(13)?.("13 Sat Nov 28 22:57:06 2026\n");
    await vi.waitFor(() => expect(read().roots.find((r) => r.pid === 13)?.startTicks).toBe(S + 3));
    await new Promise((r) => setTimeout(r, 50));
    expect(read().roots.map((r) => [r.pid, r.startTicks, r.exitedAtMs])).toEqual([[11, null, 1500], [12, null, null], [13, S + 3, null]]);
  });

  it("refuses an id that is not a valid path segment", () => {
    const e = env();
    const vt = createVerifyTrees({ home: e.h, self, isAlive: () => true, ...WIN });
    expect(() => vt.journal(PLAN, "bad id", 1, e.slot)).toThrow(/invalid verification journal id/);
    expect(() => vt.journal(PLAN, "T1", 0, e.slot)).toThrow(/invalid verification journal id/);
    expect(() => vt.journal("../x", "T1", 1, e.slot)).toThrow(/Invalid plan id/);
  });

  it("a write that fails is logged once per file and never throws into the verification", () => {
    const e = env();
    writeFileSync(join(e.h, VERIFY_TREES_DIRNAME), "a file where the directory should be");
    const log = vi.fn();
    const j = createVerifyTrees({ home: e.h, self, isAlive: () => true, log, ...WIN }).journal(PLAN, "T1", 2, e.slot);
    j.spawned(root(11), "npm test");
    j.spawned(root(12), "npm test");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toBe("warn");
    expect(String(log.mock.calls[0]?.[1])).toContain("a restart cannot end what this verification leaves running");
  });

  it("nit: an entry whose file could not be removed is kept, so this process never sweeps its own journal", async () => {
    const e = env();
    const kill = killer(() => clear);
    const vt = createVerifyTrees({ home: e.h, self: dead, isAlive: () => false, kill, log: () => {}, ...WIN });
    const j = vt.journal(PLAN, "T1", 2, e.slot);
    j.spawned(root(11), "x");
    rmSync(fileOf(e.h));
    mkdirSync(fileOf(e.h));
    writeFileSync(join(fileOf(e.h), "held"), "");
    j.settled(root(11)); // the removal fails (a directory)
    expect(await vt.sweep(PLAN, { slotsDir: e.slotsDir })).toEqual({ alive: [], killed: [], cleared: 0, refused: [] });
    expect(kill).not.toHaveBeenCalled();
  });

  it("defaults the server start to this process's start", () => {
    const e = env();
    const before = Date.now();
    createVerifyTrees({ home: e.h, self, isAlive: () => true, ...WIN }).journal(PLAN, "T1", 2, e.slot).spawned(root(11), "x");
    const start = JSON.parse(readFileSync(fileOf(e.h), "utf8")).server.startedAtMs as number;
    expect(start).toBeLessThanOrEqual(before);
    expect(start).toBeGreaterThan(before - process.uptime() * 1000 - 1000);
  });

  it("re-review 1: the heartbeat touches a journal while roots are in flight and stops with the last root, on purge and on dispose", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const e = env();
      const old = new Date(Date.UTC(2020, 0, 1));
      const vt = createVerifyTrees({ home: e.h, self, isAlive: () => true, heartbeatMs: 1000, ...WIN });
      const j = vt.journal(PLAN, "T1", 2, e.slot);
      expect(vi.getTimerCount()).toBe(0); // nothing in flight: no heartbeat
      j.spawned(root(11), "x");
      j.spawned(root(12), "y");
      expect(vi.getTimerCount()).toBe(1); // one timer for every journal
      utimesSync(fileOf(e.h), old, old);
      vi.advanceTimersByTime(1000);
      expect(statSync(fileOf(e.h)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
      j.settled(root(11));
      expect(vi.getTimerCount()).toBe(1); // a root is still in flight
      j.settled(root(12));
      expect(existsSync(fileOf(e.h))).toBe(false);
      expect(vi.getTimerCount()).toBe(0); // the last root settled: stopped

      j.spawned(root(13), "z");
      expect(vi.getTimerCount()).toBe(1);
      await vt.purge(PLAN);
      expect(vi.getTimerCount()).toBe(0); // purged: stopped

      j.spawned(root(14), "w");
      expect(vi.getTimerCount()).toBe(1);
      vt.dispose?.();
      expect(vi.getTimerCount()).toBe(0); // disposed: stopped, the journal stays for the next sweep
      utimesSync(fileOf(e.h), old, old);
      vi.advanceTimersByTime(10_000);
      expect(statSync(fileOf(e.h)).mtimeMs).toBe(old.getTime());
      j.spawned(root(15), "v"); // a late spawn after dispose is still journaled, without a heartbeat
      expect(JSON.parse(readFileSync(fileOf(e.h), "utf8")).roots).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("nit: the journal directory name is never a plan id", () => {
    expect(isPlanId(VERIFY_TREES_DIRNAME)).toBe(false);
    expect(isPlanId(VERIFY_TREES_DIRNAME.toUpperCase())).toBe(false);
  });
});

describe("sweep (activation)", () => {
  it("no journal directory: nothing to sweep", async () => {
    const e = env();
    const kill = killer(() => clear);
    expect(await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir }))
      .toEqual({ alive: [], killed: [], cleared: 0, refused: [] });
    expect(kill).not.toHaveBeenCalled();
  });

  it("M2: every dead server's journal of the plan goes to ONE kill, bounded by this process's start; proven gone, each file goes", async () => {
    const e = env();
    leftByDeadServer(e);
    const slot2 = { name: "slot-2", path: join(e.slotsDir, "slot-2") };
    leftByDeadServer(e, [root(21)], { ...dead, pid: 4343 }, "T2", 1, slot2);
    const kill = killer((i) => ({ serverAlive: false, killed: i === 0 ? [11, 31] : [21], alive: [] }));
    const log = vi.fn();
    const isAlive = vi.fn(() => false);
    const r = await createVerifyTrees({ home: e.h, self, selfStartedAtMs: 99, isAlive, kill, log, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r).toEqual({ alive: [], killed: [11, 31, 21], cleared: 2, refused: [] });
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill.mock.calls[0]?.[0]).toMatchObject({
      until: 99,
      groups: [
        { serverPid: 4242, serverStartedAtMs: 7, serverStartTicks: null, serverPidLive: false, slotPath: e.slot.path, roots: [recorded(11), recorded(12)] },
        { serverPid: 4343, serverPidLive: false, slotPath: slot2.path, roots: [recorded(21)] },
      ],
    });
    expect(existsSync(fileOf(e.h))).toBe(false);
    expect(existsSync(fileOf(e.h, "T2#1.json"))).toBe(false);
    expect(log).toHaveBeenCalledWith("info", expect.stringContaining("ended 2 process tree(s)"), undefined);
  });

  it.each([
    ["another case", (e: Env): string => e.slot.path.toUpperCase()],
    ["a junction (a directory symlink on POSIX) to the slots directory", (e: Env): string => {
      mkdirSync(e.slot.path, { recursive: true });
      const alias = join(e.h, "alias");
      symlinkSync(e.slotsDir, alias, process.platform === "win32" ? "junction" : "dir");
      return join(alias, "slot-1");
    }],
  ])("#229: a slot recorded through %s is matched as the pool's path of the slot, never as the recorded text", async (_name, spelling) => {
    const e = env();
    const recordedPath = spelling(e);
    expect(recordedPath).not.toBe(e.slot.path);
    leftByDeadServer(e, [root(11)], dead, "T1", 2, { name: "slot-1", path: recordedPath });
    expect(JSON.parse(readFileSync(fileOf(e.h), "utf8")).slot.path).toBe(recordedPath);
    const kill = killer(() => clear);
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r).toEqual({ alive: [], killed: [], cleared: 1, refused: [] });
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill.mock.calls[0]?.[0].groups[0]?.slotPath).toBe(join(e.slotsDir, "slot-1"));
  });

  it("a kill that is not confirmed is reported with the PIDs that may still run; the file stays for the next sweep", async () => {
    const e = env();
    leftByDeadServer(e);
    const kill = killer(() => ({ serverAlive: false, killed: [], alive: [12, 40], reason: "pid 40 started by a recorded root does not name the slot" }));
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r.alive).toEqual([{ slot: "slot-1", taskId: "T1", n: 2, serverPid: 4242, pids: [12, 40], reason: "pid 40 started by a recorded root does not name the slot" }]);
    expect(existsSync(fileOf(e.h))).toBe(true);
  });

  it("re-review 5: the processes started after the recorded run could start any are reported apart (`late`)", async () => {
    const e = env();
    leftByDeadServer(e);
    const kill = killer(() => ({ serverAlive: false, killed: [11], alive: [12, 40], late: [40], reason: "r" }));
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, log: () => {}, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r.alive).toEqual([{ slot: "slot-1", taskId: "T1", n: 2, serverPid: 4242, pids: [12, 40], late: [40], reason: "r" }]);
    expect(r.killed).toEqual([11]);
  });

  it("#229: the processes started after this process started are reported apart too (`after`)", async () => {
    const e = env();
    leftByDeadServer(e);
    const kill = killer(() => ({ serverAlive: false, killed: [], alive: [12, 40, 41], late: [40], after: [41], reason: "r" }));
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, log: () => {}, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r.alive).toEqual([{ slot: "slot-1", taskId: "T1", n: 2, serverPid: 4242, pids: [12, 40, 41], late: [40], after: [41], reason: "r" }]);
    expect(existsSync(fileOf(e.h))).toBe(true);
  });

  it("#229: a journal whose root starts before the epoch is never acted on (refused as no journal record)", async () => {
    const e = env();
    mkdirSync(planDir(e.h), { recursive: true });
    writeFileSync(fileOf(e.h), JSON.stringify({
      version: 1, platform: "win32", server: { pid: 4242, token: "tok-dead", hostname: "host-a", startedAtMs: 7, startTicks: null },
      heartbeatMs: 2000, planId: PLAN, taskId: "T1", n: 2, slot: e.slot, roots: [{ ...recorded(11), startedAtMs: -1000 }],
    }));
    const kill = killer(() => ({ serverAlive: false, killed: [11], alive: [] }));
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, log: () => {}, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(kill).not.toHaveBeenCalled();
    expect(r.refused).toEqual([{ file: "T1#2.json", reason: "not a journal record; removed" }]);
  });

  it("a kill that throws, or reports no reason, still parks with the recorded roots", async () => {
    const e = env();
    leftByDeadServer(e);
    const thrown = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill: killer(() => new Error("sweeper exploded")), ...WIN })
      .sweep(PLAN, { slotsDir: e.slotsDir });
    expect(thrown.alive).toEqual([expect.objectContaining({ pids: [11, 12], reason: "sweeper exploded" })]);
    const silent = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill: killer(() => ({ serverAlive: false, killed: [], alive: [11] })), ...WIN })
      .sweep(PLAN, { slotsDir: e.slotsDir });
    expect(silent.alive).toEqual([expect.objectContaining({ pids: [11], reason: "the kill could not be confirmed" })]);
  });

  it("L8: a server pid that answers is checked by its start, not trusted: a reused pid is dead and swept; a live server is left alone", async () => {
    const e = env();
    leftByDeadServer(e);
    const reused = killer(() => ({ serverAlive: false, killed: [11], alive: [] }));
    expect((await createVerifyTrees({ home: e.h, self, isAlive: () => true, kill: reused, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir })).cleared).toBe(1);
    expect(reused.mock.calls[0]?.[0].groups[0]).toMatchObject({ serverPid: 4242, serverStartedAtMs: 7, serverPidLive: true });
    leftByDeadServer(e);
    const live = killer(() => ({ serverAlive: true, killed: [], alive: [] }));
    expect(await createVerifyTrees({ home: e.h, self, isAlive: () => true, kill: live, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir }))
      .toEqual({ alive: [], killed: [], cleared: 0, refused: [] });
    expect(existsSync(fileOf(e.h))).toBe(true);
  });

  it.each([
    ["a server on another host", { ...dead, hostname: "host-b" }],
    ["this very process (same pid and token)", self],
  ])("never sweeps the trees of %s", async (_name, server) => {
    const e = env();
    leftByDeadServer(e, [root(11)], server);
    const kill = killer(() => ({ serverAlive: false, killed: [11], alive: [] }));
    expect(await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir }))
      .toEqual({ alive: [], killed: [], cleared: 0, refused: [] });
    expect(kill).not.toHaveBeenCalled();
    expect(existsSync(fileOf(e.h))).toBe(true);
  });

  it("a server that had this pid with another token is dead (the pid was reused), without a liveness probe", async () => {
    const e = env();
    leftByDeadServer(e, [root(11)], { ...self, token: "tok-earlier" });
    const isAlive = vi.fn(() => true);
    const kill = killer(() => clear);
    expect((await createVerifyTrees({ home: e.h, self, selfStartedAtMs: 99, isAlive, kill, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir })).cleared).toBe(1);
    expect(isAlive).not.toHaveBeenCalled();
    expect(kill.mock.calls[0]?.[0].groups[0]?.serverPidLive).toBe(false);
    // Re-review 2: no process created after this one's start is the dead server's child.
    expect(kill.mock.calls[0]?.[0].groups[0]?.serverPidHeldSinceMs).toBe(99);
  });

  it("re-review 1: the journal's mtime (the server's last heartbeat) plus the interval and slack bounds the dead roots' children", async () => {
    const e = env();
    leftByDeadServer(e);
    leftByDeadServer(e, [root(21)], { ...dead, pid: 4343 }, "T2", 1, { name: "slot-2", path: join(e.slotsDir, "slot-2") });
    const beat = Date.UTC(2026, 10, 28, 10, 0, 0);
    utimesSync(fileOf(e.h), new Date(beat), new Date(beat));
    const kill = killer(() => clear);
    await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    const groups = kill.mock.calls[0]?.[0].groups ?? [];
    const byPid = new Map(groups.map((g) => [g.serverPid, g]));
    expect(byPid.get(4242)).toMatchObject({ recordedUntilMs: beat + JOURNAL_HEARTBEAT_MS + JOURNAL_HEARTBEAT_SLACK_MS, serverPidHeldSinceMs: null });
    // Just written: its heartbeat is now.
    const fresh = byPid.get(4343)?.recordedUntilMs ?? 0;
    expect(fresh).toBeGreaterThan(Date.now() - 60_000);
    // An mtime has sub-millisecond precision (ext4, NTFS) and Date.now() does not: compare whole milliseconds.
    expect(Math.floor(fresh)).toBeLessThanOrEqual(Date.now() + JOURNAL_HEARTBEAT_MS + JOURNAL_HEARTBEAT_SLACK_MS);
  });

  it("this instance's own journal with roots in flight is skipped", async () => {
    const e = env();
    const kill = killer(() => clear);
    const vt = createVerifyTrees({ home: e.h, self: dead, isAlive: () => false, kill, ...WIN });
    vt.journal(PLAN, "T1", 2, e.slot).spawned(root(11), "x");
    expect(await vt.sweep(PLAN, { slotsDir: e.slotsDir })).toEqual({ alive: [], killed: [], cleared: 0, refused: [] });
    expect(kill).not.toHaveBeenCalled();
  });

  it("M3: a journal that cannot be read (not ENOENT) is kept and parks its task, never deleted", async () => {
    const e = env();
    mkdirSync(fileOf(e.h), { recursive: true }); // reading a directory fails with EISDIR, as EBUSY/EPERM/EACCES would
    const kill = killer(() => clear);
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, log: () => {}, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r.alive).toEqual([expect.objectContaining({ slot: "", taskId: "T1", n: 2, serverPid: null, pids: [] })]);
    expect(r.alive[0]?.reason).toMatch(/^the journal T1#2\.json could not be read: /);
    expect(existsSync(fileOf(e.h))).toBe(true);
    expect(kill).not.toHaveBeenCalled();
  });

  it("a file that does not parse is removed and reported; other files are not journals", async () => {
    const e = env();
    mkdirSync(planDir(e.h), { recursive: true });
    writeFileSync(fileOf(e.h, "T1#1.json"), "{not json");
    writeFileSync(fileOf(e.h, "T1#2.json.123.tmp"), "{}");
    const log = vi.fn();
    const kill = killer(() => clear);
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, log, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r).toEqual({ alive: [], killed: [], cleared: 0, refused: [{ file: "T1#1.json", reason: "not a journal record; removed" }] });
    expect(existsSync(fileOf(e.h, "T1#1.json"))).toBe(false);
    expect(existsSync(fileOf(e.h, "T1#2.json.123.tmp"))).toBe(true);
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("T1#1.json"), undefined);
    expect(kill).not.toHaveBeenCalled();
  });

  describe("L8: a crafted record is refused (reported, its task parked, never acted on)", () => {
    const valid = (e: Env) => ({
      version: 1, platform: "win32", server: { pid: 4242, token: "tok-dead", hostname: "host-a", startedAtMs: 7, startTicks: null },
      heartbeatMs: 2000, planId: PLAN, taskId: "T1", n: 2, slot: e.slot, roots: [recorded(11)],
    });
    const craft = (e: Env, name: string, rec: object): void => {
      mkdirSync(planDir(e.h), { recursive: true });
      writeFileSync(fileOf(e.h, name), JSON.stringify(rec));
    };

    it.each([
      ["a filesystem root as the slot", (e: Env) => ({ slot: { name: "slot-1", path: parse(e.h).root } }), "the slot path is not"],
      ["a slot path whose name is another slot's", (e: Env) => ({ slot: { name: "slot-1", path: join(e.slotsDir, "slot-2") } }), "the slot path is not"],
      ["a slot outside the plan's slots directory", (e: Env) => ({ slot: { name: "slot-1", path: join(e.h, "elsewhere", "slot-1") } }), "the slot path is not"],
      ["a name that is no slot name", (e: Env) => ({ slot: { name: "evil", path: join(e.slotsDir, "evil") } }), "the slot path is not"],
      // #229: the sweep matches `resolve(slotsDir, name)`, so a name that is not a plain slot name is refused, even with
      // the path that name gives.
      ["a traversal-shaped name ..\\slot-1", (e: Env) => ({ slot: { name: "..\\slot-1", path: join(e.slotsDir, "..\\slot-1") } }), "the slot path is not"],
      ["an absolute name C:\\x", (e: Env) => ({ slot: { name: "C:\\x", path: join(e.slotsDir, "C:\\x") } }), "the slot path is not"],
      ["a traversal-shaped name slot-1/..", (e: Env) => ({ slot: { name: "slot-1/..", path: join(e.slotsDir, "slot-1/..") } }), "the slot path is not"],
      ["a server that started after its own root", () => ({ server: { pid: 4242, token: "tok-dead", hostname: "host-a", startedAtMs: 5000, startTicks: null } }), "started after"],
    ])("%s", async (_name, over, why) => {
      const e = env();
      craft(e, "T1#2.json", { ...valid(e), ...over(e) });
      const kill = killer(() => ({ serverAlive: false, killed: [11], alive: [] }));
      const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, log: () => {}, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
      expect(kill).not.toHaveBeenCalled();
      expect(r.refused).toEqual([{ file: "T1#2.json", reason: expect.stringContaining(why) }]);
      expect(r.alive).toEqual([expect.objectContaining({ slot: "", taskId: "T1", n: 2, pids: [] })]);
      expect(r.alive[0]?.reason).toContain("was refused");
      expect(existsSync(fileOf(e.h))).toBe(true);
    });

    it("a file whose name is not its record's attempt parks the attempt the name gives", async () => {
      const e = env();
      craft(e, "T9#1.json", valid(e));
      const kill = killer(() => clear);
      const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, log: () => {}, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
      expect(kill).not.toHaveBeenCalled();
      expect(r.refused).toEqual([{ file: "T9#1.json", reason: expect.stringContaining("the file name is not") }]);
      expect(r.alive).toEqual([expect.objectContaining({ slot: "", taskId: "T9", n: 1 })]);
    });

    it("a record of another platform (same host name, another system) is reported, never acted on nor parked", async () => {
      const e = env();
      craft(e, "T1#2.json", { ...valid(e), platform: "linux" });
      const kill = killer(() => clear);
      const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, log: () => {}, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
      expect(kill).not.toHaveBeenCalled();
      expect(r.refused).toEqual([{ file: "T1#2.json", reason: "recorded on linux, swept on win32" }]);
      expect(r.alive).toEqual([]);
      expect(existsSync(fileOf(e.h))).toBe(true);
    });
  });

  it("a journal directory that cannot be read parks every recovered verification (fail closed)", async () => {
    const e = env();
    mkdirSync(join(e.h, VERIFY_TREES_DIRNAME), { recursive: true });
    writeFileSync(planDir(e.h), "not a directory");
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r.alive).toEqual([expect.objectContaining({ slot: "", taskId: null, n: null, serverPid: null, pids: [] })]);
    expect(r.alive[0]?.reason).toMatch(/^the journal directory could not be read: /);
  });

  it("an invalid plan id is never taken as an empty journal (fail closed)", async () => {
    const e = env();
    expect(await createVerifyTrees({ home: e.h, self, isAlive: () => false, ...WIN }).sweep("../x", { slotsDir: e.slotsDir }))
      .toMatchObject({ alive: [expect.objectContaining({ slot: "" })] });
  });

  it("M2: the whole sweep is bounded: at its deadline the kill is aborted and every journal parks with the reason", async () => {
    const e = env();
    leftByDeadServer(e);
    const signals: AbortSignal[] = [];
    const kill = vi.fn((input: RecordedTreeKillInput) => new Promise<RecordedTreeKill>((resolve) => {
      if (input.signal !== undefined) signals.push(input.signal);
      input.signal?.addEventListener("abort", () => resolve({ groups: input.groups.map(() => ({ serverAlive: false, killed: [], alive: [] })) }));
    }));
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, sweepTimeoutMs: 50, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir });
    expect(r.alive).toEqual([{ slot: "slot-1", taskId: "T1", n: 2, serverPid: 4242, pids: [11, 12], reason: "the sweep did not finish within 50 ms" }]);
    expect(signals[0]?.aborted).toBe(true);
    expect(existsSync(fileOf(e.h))).toBe(true);
  }, 5000);

  it("M2: an aborted sweep (dispose) aborts the kill and confirms nothing", async () => {
    const e = env();
    leftByDeadServer(e);
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    const kill = vi.fn((input: RecordedTreeKillInput) => new Promise<RecordedTreeKill>((resolve) => {
      if (input.signal !== undefined) signals.push(input.signal);
      setTimeout(() => controller.abort(), 10);
      input.signal?.addEventListener("abort", () => resolve({ groups: input.groups.map(() => ({ serverAlive: false, killed: [], alive: [] })) }));
    }));
    const r = await createVerifyTrees({ home: e.h, self, isAlive: () => false, kill, ...WIN }).sweep(PLAN, { slotsDir: e.slotsDir, signal: controller.signal });
    expect(r.alive).toEqual([expect.objectContaining({ taskId: "T1", pids: [11, 12], reason: "the sweep was aborted" })]);
    expect(signals[0]?.aborted).toBe(true);
    expect(existsSync(fileOf(e.h))).toBe(true);
  }, 5000);

  it("nit: purge removes the plan's journal directory", async () => {
    const e = env();
    leftByDeadServer(e);
    await createVerifyTrees({ home: e.h, self, isAlive: () => false, ...WIN }).purge(PLAN);
    expect(existsSync(planDir(e.h))).toBe(false);
  });
});

describe("parseVerifyTreeRecord (shape)", () => {
  const valid = {
    version: 1, platform: "win32", server: { pid: 4242, token: "t", hostname: "h", startedAtMs: 1, startTicks: null }, heartbeatMs: 2000, planId: PLAN, taskId: "T1", n: 1,
    slot: { name: "slot-1", path: "C:/s/slot-1" }, roots: [{ pid: 5, startedAtMs: 2, pgid: null, command: "c", deadlineMs: null, exitedAtMs: 3, startTicks: 9 }],
  };

  it("accepts a well-formed record of the plan", () => {
    expect(parseVerifyTreeRecord(JSON.stringify(valid), PLAN)).toEqual(valid);
  });

  it.each([
    ["another plan", { ...valid, planId: "p-other-plan" }],
    ["another version", { ...valid, version: 2 }],
    ["no platform", { ...valid, platform: "" }],
    ["no server", { ...valid, server: null }],
    ["a server without a token", { ...valid, server: { ...valid.server, token: "" } }],
    ["a server without a start", { ...valid, server: { ...valid.server, startedAtMs: "x" } }],
    ["a server with bad ticks", { ...valid, server: { ...valid.server, startTicks: -1 } }],
    ["no heartbeat interval", { ...valid, heartbeatMs: undefined }],
    ["a heartbeat interval that is not positive", { ...valid, heartbeatMs: 0 }],
    ["a bad task id", { ...valid, taskId: "a b" }],
    ["no slot path", { ...valid, slot: { name: "slot-1", path: "" } }],
    ["roots that are not an array", { ...valid, roots: {} }],
    ["a root without a command", { ...valid, roots: [{ pid: 5, startedAtMs: 2, pgid: null, deadlineMs: null, exitedAtMs: null, startTicks: null }] }],
    ["a root with a bad group", { ...valid, roots: [{ ...valid.roots[0], pgid: 0 }] }],
    ["a root with a bad deadline", { ...valid, roots: [{ ...valid.roots[0], deadlineMs: -1 }] }],
    ["a root with a bad exit", { ...valid, roots: [{ ...valid.roots[0], exitedAtMs: "soon" }] }],
    // #229: a root's start is a time (never before the epoch).
    ["a root with a negative start", { ...valid, roots: [{ ...valid.roots[0], startedAtMs: -1 }] }],
    ["a root with a start that is not a number", { ...valid, roots: [{ ...valid.roots[0], startedAtMs: "2" }] }],
    ["a root that is not an object", { ...valid, roots: [5] }],
  ])("rejects %s", (_name, record) => {
    expect(parseVerifyTreeRecord(JSON.stringify(record), PLAN)).toBeNull();
  });

  it("rejects text that is not a JSON object", () => {
    expect(parseVerifyTreeRecord("[", PLAN)).toBeNull();
    expect(parseVerifyTreeRecord("7", PLAN)).toBeNull();
  });
});
