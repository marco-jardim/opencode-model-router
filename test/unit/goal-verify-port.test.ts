/**
 * P2 router goal mode: the hard-gate adapter (src/goal/verify-port.ts). The paths changed since the goal's base ref (tracked
 * diff plus untracked files) feed one deterministic testsPass run; its raw scoped outcome is judged for the goal (a failing
 * affected test is a fail, whether or not it predates the goal). Git, file reads and the testsPass engine are fakes.
 */
import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import {
  GOAL_DIGEST_MAX_FILE_BYTES,
  GOAL_DIGEST_MAX_FILES,
  GOAL_DIGEST_MAX_ROUND_BYTES,
  createGoalHardGate,
  goalDigestOpenFlags,
  readGoalBaseRef,
  type GoalFileInfo,
  type GoalHardGateDeps,
  type GoalOpenFile,
  type GoalTestsOutcome,
} from "../../src/goal/verify-port";
import type { ChangedFile } from "../../src/verify/dispatch";
import type { RunResult } from "../../src/verify/runner";

const TOP = resolve("/repo");
const BASE = "0123456789abcdef0123456789abcdef01234567";

type GitAnswer = { code: number | null; stdout: string; stderr: string };
const ok = (stdout: string): GitAnswer => ({ code: 0, stdout, stderr: "" });

/** A fake hardened git: answers by the argument list (hardening args are the caller's business, not this fake's). */
function fakeGit(overrides: Record<string, GitAnswer> = {}) {
  const answers: Record<string, GitAnswer> = {
    "rev-parse --show-toplevel": ok(`${TOP.replace(/\\/g, "/")}\n`),
    [`rev-parse --verify --quiet --end-of-options ${BASE}^{commit}`]: ok(`${BASE}\n`),
    [`diff --name-status -z -M ${BASE} --`]: ok(""),
    "ls-files --others --exclude-standard -z": ok(""),
    "rev-parse --verify --quiet HEAD^{commit}": ok(`${BASE}\n`),
    ...overrides,
  };
  const calls: string[] = [];
  const git = vi.fn(async (args: readonly string[], _cwd: string, _timeoutMs: number): Promise<GitAnswer> => {
    const key = args.join(" ");
    calls.push(key);
    return answers[key] ?? { code: 128, stdout: "", stderr: `unexpected git ${key}` };
  });
  return { git, calls };
}

function result(over: Partial<RunResult> = {}): RunResult {
  return { failingIds: [], failingFiles: [], collectionError: false, total: 3, complete: true, source: "report", ...over };
}

function gate(over: Partial<GoalHardGateDeps> & { files?: Record<string, string> } = {}) {
  const files = over.files ?? {};
  const seen: Array<readonly ChangedFile[]> = [];
  const testsPass = over.testsPass ?? vi.fn(async (input: { changedFiles: readonly ChangedFile[] }): Promise<GoalTestsOutcome> => {
    seen.push(input.changedFiles);
    return { kind: "ran", scoped: { kind: "ran", result: result(), exitCode: 0, notes: [] } };
  });
  const deps: GoalHardGateDeps = {
    git: over.git ?? fakeGit().git,
    // By default every file of `files` is a small regular file; any other path does not exist.
    lstat: over.lstat ?? (async (path: string) => {
      const text = files[path];
      return text === undefined ? null : { kind: "file", size: text.length, mtimeMs: 1 };
    }),
    readlink: over.readlink ?? (async () => null),
    openRead: over.openRead ?? (async (path: string) => {
      const text = files[path];
      if (text === undefined) return null;
      const content = new TextEncoder().encode(text);
      return { stat: { kind: "file", size: content.length, mtimeMs: 1 }, read: async (maxBytes) => content.subarray(0, maxBytes), close: async () => {} };
    }),
    testsPass,
  };
  return { run: createGoalHardGate(deps), seen, testsPass };
}

const signal = new AbortController().signal;

describe("router goal hard gate (verify-port)", () => {
  it("feeds the paths changed since the base ref (tracked diff and untracked files) to testsPass, and a failing affected test fails", async () => {
    const { git } = fakeGit({
      [`diff --name-status -z -M ${BASE} --`]: ok("M\0src/a.ts\0A\0test/a.test.ts\0R100\0old.ts\0moved.ts\0"),
      "ls-files --others --exclude-standard -z": ok("notes/new.ts\0"),
    });
    const received: Array<readonly ChangedFile[]> = [];
    const { run } = gate({
      git,
      files: { [resolve(TOP, "src/a.ts")]: "a", [resolve(TOP, "test/a.test.ts")]: "t", [resolve(TOP, "moved.ts")]: "m", [resolve(TOP, "notes/new.ts")]: "n" },
      testsPass: async (input) => {
        received.push(input.changedFiles);
        expect(input.cwd).toBe(TOP);
        return { kind: "ran", scoped: { kind: "ran", result: result({ failingIds: ["test/a.test.ts > adds"], failingFiles: [resolve(TOP, "test/a.test.ts")], total: 2 }), exitCode: 1, notes: [] } };
      },
    });
    const verdict = await run({ cwd: TOP, baseRef: BASE, signal });
    expect(verdict.outcome).toBe("fail");
    expect(verdict.reasons).toContain("failing test: test/a.test.ts > adds");
    expect(verdict.changedPaths).toEqual(["moved.ts", "notes/new.ts", "src/a.ts", "test/a.test.ts"]);
    expect(verdict.changedDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(received).toHaveLength(1);
    expect(received[0]!.map((file) => file.path).sort()).toEqual(
      [resolve(TOP, "moved.ts"), resolve(TOP, "notes/new.ts"), resolve(TOP, "src/a.ts"), resolve(TOP, "test/a.test.ts")].sort(),
    );
    expect(received[0]!.find((file) => file.path === resolve(TOP, "moved.ts"))).toEqual({ path: resolve(TOP, "moved.ts"), status: "R", previousPath: resolve(TOP, "old.ts") });
    expect(received[0]!.find((file) => file.path === resolve(TOP, "notes/new.ts"))?.status).toBe("??");
  });

  it("no file changed since the base ref: pass with no changed path, and no test runs", async () => {
    const { run, testsPass } = gate();
    const verdict = await run({ cwd: TOP, baseRef: BASE, signal });
    expect(verdict.outcome).toBe("pass");
    expect(verdict.changedPaths).toEqual([]);
    expect(verdict.reasons).toEqual(["no files changed since the goal's base ref"]);
    expect(testsPass).not.toHaveBeenCalled();
    // The digest of "no change" is stable from round to round (the loop counts it as no progress).
    expect((await run({ cwd: TOP, baseRef: BASE, signal })).changedDigest).toBe(verdict.changedDigest);
  });

  it("green affected tests pass; nothing affected passes with the planner's note", async () => {
    const { git } = fakeGit({ [`diff --name-status -z -M ${BASE} --`]: ok("M\0src/a.ts\0") });
    const green = gate({ git, files: { [resolve(TOP, "src/a.ts")]: "a" } });
    const passed = await green.run({ cwd: TOP, baseRef: BASE, signal });
    expect(passed.outcome).toBe("pass");
    expect(passed.changedPaths).toEqual(["src/a.ts"]);
    const none = gate({ git, testsPass: async () => ({ kind: "ran", scoped: { kind: "no-affected", note: "no test imports the change" } }) });
    const noAffected = await none.run({ cwd: TOP, baseRef: BASE, signal });
    expect(noAffected.outcome).toBe("pass");
    expect(noAffected.reasons).toEqual(["testsPass: no test imports the change"]);
  });

  it("the changed-file digest follows the files' content", async () => {
    const { git } = fakeGit({ [`diff --name-status -z -M ${BASE} --`]: ok("M\0src/a.ts\0") });
    const path = resolve(TOP, "src/a.ts");
    const first = await gate({ git, files: { [path]: "one" } }).run({ cwd: TOP, baseRef: BASE, signal });
    const same = await gate({ git, files: { [path]: "one" } }).run({ cwd: TOP, baseRef: BASE, signal });
    const edited = await gate({ git, files: { [path]: "two" } }).run({ cwd: TOP, baseRef: BASE, signal });
    expect(same.changedDigest).toBe(first.changedDigest);
    expect(edited.changedDigest).not.toBe(first.changedDigest);
  });

  it("a collection error fails; a run that could not be judged or did not run is unavailable", async () => {
    const { git } = fakeGit({ [`diff --name-status -z -M ${BASE} --`]: ok("M\0src/a.ts\0") });
    const collection = await gate({
      git, testsPass: async () => ({ kind: "ran", scoped: { kind: "ran", result: result({ collectionError: true, complete: false, note: "SyntaxError" }), exitCode: 1, notes: [] } }),
    }).run({ cwd: TOP, baseRef: BASE, signal });
    expect(collection.outcome).toBe("fail");
    expect(collection.reasons.join("\n")).toContain("SyntaxError");
    const busy = await gate({
      git, testsPass: async () => ({ kind: "ran", scoped: { kind: "slot-busy", waitedMs: 5, deadlineCut: false } }),
    }).run({ cwd: TOP, baseRef: BASE, signal });
    expect(busy.outcome).toBe("unavailable");
    expect(busy.reasons.join("\n")).toContain("verification slot busy");
    const refused = await gate({ git, testsPass: async () => ({ kind: "not-run", reasons: ["command not allowlisted: make test"] }) })
      .run({ cwd: TOP, baseRef: BASE, signal });
    expect(refused).toMatchObject({ outcome: "unavailable", reasons: ["command not allowlisted: make test"], changedPaths: ["src/a.ts"] });
  });

  it("a git failure or an unknown base ref is unavailable, never a pass", async () => {
    const notRepo = await gate({ git: fakeGit({ "rev-parse --show-toplevel": { code: 128, stdout: "", stderr: "not a git repository" } }).git })
      .run({ cwd: TOP, baseRef: BASE, signal });
    expect(notRepo.outcome).toBe("unavailable");
    expect(notRepo.reasons.join("\n")).toContain("not a git repository");
    const gone = await gate({ git: fakeGit({ [`rev-parse --verify --quiet --end-of-options ${BASE}^{commit}`]: { code: 1, stdout: "", stderr: "" } }).git })
      .run({ cwd: TOP, baseRef: BASE, signal });
    expect(gone.outcome).toBe("unavailable");
    expect(gone.reasons.join("\n")).toContain(BASE);
  });

  it("a base ref that is not a commit id never reaches git", async () => {
    const fake = fakeGit();
    for (const baseRef of ["--output=/tmp/x", "main", `${BASE}\n--exec`, ""]) {
      const verdict = await gate({ git: fake.git }).run({ cwd: TOP, baseRef, signal });
      expect(verdict.outcome).toBe("unavailable");
      expect(verdict.reasons.join("\n")).toContain("base ref");
    }
    expect(fake.git).not.toHaveBeenCalled();
  });

  it("git is told where options end before the base ref", async () => {
    const fake = fakeGit();
    await gate({ git: fake.git }).run({ cwd: TOP, baseRef: BASE, signal });
    expect(fake.calls).toContain(`rev-parse --verify --quiet --end-of-options ${BASE}^{commit}`);
  });

  it("readGoalBaseRef is HEAD's commit in the directory, or null", async () => {
    await expect(readGoalBaseRef(fakeGit().git, TOP)).resolves.toBe(BASE);
    await expect(readGoalBaseRef(fakeGit({ "rev-parse --verify --quiet HEAD^{commit}": { code: 1, stdout: "", stderr: "" } }).git, TOP)).resolves.toBeNull();
    const throwing = vi.fn(async () => { throw new Error("spawn failed"); });
    await expect(readGoalBaseRef(throwing, TOP)).resolves.toBeNull();
  });
});

describe("router goal hard gate: the change digest is bounded and never reads a special file", () => {
  const A = resolve(TOP, "src/a.ts");
  const B = resolve(TOP, "src/b.ts");
  const diffOf = (...paths: string[]) => fakeGit({ [`diff --name-status -z -M ${BASE} --`]: ok(paths.map((path) => `M\0${path}\0`).join("")) }).git;
  const untracked = (paths: readonly string[]) => fakeGit({ "ls-files --others --exclude-standard -z": ok(`${paths.join("\0")}\0`) }).git;
  const bytes = (text: string) => new TextEncoder().encode(text);
  const file = (size: number, mtimeMs = 1): GoalFileInfo => ({ kind: "file", size, mtimeMs });
  const FIFO: GoalFileInfo = { kind: "other", size: 0, mtimeMs: 5 };
  const CAP_READ = GOAL_DIGEST_MAX_FILE_BYTES + 1;

  /** What the open descriptor shows (its `fstat`) and how a read of it answers; null: the open is refused (gone, or ELOOP on a symlink). */
  type Opened = { stat: GoalFileInfo; read?: (maxBytes: number) => Promise<Uint8Array | null> } | null;
  /** A fake `openRead`: every open, read (with its byte bound) and close is logged. A missing `read` answers null (a failed read). */
  function fakeOpen(log: string[], opened: (path: string) => Opened): GoalHardGateDeps["openRead"] {
    return async (path) => {
      log.push(`open ${path}`);
      const entry = opened(path);
      if (entry === null) return null;
      const handle: GoalOpenFile = {
        stat: entry.stat,
        read: async (maxBytes) => {
          log.push(`read ${path} ${maxBytes}`);
          return entry.read === undefined ? null : entry.read(maxBytes);
        },
        close: async () => { log.push(`close ${path}`); },
      };
      return handle;
    };
  }
  const only = (log: readonly string[], op: "open" | "read" | "close") => log.filter((line) => line.startsWith(`${op} `));

  /** One changed file `src/a.ts`: `info` is what lstat says, `opened` what the open finds there (it may have been swapped since). */
  async function digestOf(entry: { info: GoalFileInfo | null; opened?: Opened; link?: string | null }) {
    const log: string[] = [];
    const links: string[] = [];
    const { run } = gate({
      git: diffOf("src/a.ts"),
      lstat: async () => entry.info,
      readlink: async (path) => { links.push(path); return entry.link ?? null; },
      openRead: fakeOpen(log, () => entry.opened ?? null),
    });
    const verdict = await run({ cwd: TOP, baseRef: BASE, signal });
    return { digest: verdict.changedDigest, log, opens: only(log, "open"), reads: only(log, "read"), closes: only(log, "close"), links, verdict };
  }
  /** A regular file that the open finds unchanged, with `content`. */
  const regular = (content: string, mtimeMs = 1) => ({
    info: file(content.length, mtimeMs),
    opened: { stat: file(content.length, mtimeMs), read: async (max: number) => bytes(content).subarray(0, max) },
  });

  it("a FIFO, device or socket is never opened: it is hashed by its kind", async () => {
    const special = await digestOf({ info: FIFO, opened: { stat: FIFO, read: async () => bytes("would block forever") } });
    expect(special.log).toEqual([]);
    expect(special.links).toEqual([]);
    expect(special.verdict.outcome).toBe("pass");
    const absent = await digestOf({ info: null });
    expect(special.digest).not.toBe(absent.digest);
    expect(absent.log).toEqual([]);
  });

  it("a regular file is opened once with the gate's abort signal, read at most cap+1 bytes, then closed", async () => {
    const passed: unknown[] = [];
    const log: string[] = [];
    const controller = new AbortController();
    const open = fakeOpen(log, () => ({ stat: file(3), read: async () => bytes("abc") }));
    const { run } = gate({
      git: diffOf("src/a.ts"),
      lstat: async () => file(3),
      openRead: async (path, options) => { passed.push(options); return open(path, options); },
    });
    await run({ cwd: TOP, baseRef: BASE, signal: controller.signal });
    expect(passed).toEqual([{ signal: controller.signal }]);
    expect(log).toEqual([`open ${A}`, `read ${A} ${CAP_READ}`, `close ${A}`]);
  });

  it("the open flags: O_RDONLY | O_NOFOLLOW | O_NONBLOCK where the platform defines them, plain O_RDONLY where it does not (Windows)", () => {
    expect(goalDigestOpenFlags({ O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 })).toBe(0x20800);
    expect(goalDigestOpenFlags({ O_RDONLY: 0, O_NOFOLLOW: 0x100, O_NONBLOCK: 0x4 })).toBe(0x104);
    expect(goalDigestOpenFlags({ O_RDONLY: 0, O_NONBLOCK: 0x800 })).toBe(0x800);
    expect(goalDigestOpenFlags({ O_RDONLY: 0 })).toBe(0);
  });

  it("a symlink is not followed: its target string is hashed, never its content", async () => {
    const link: GoalFileInfo = { kind: "symlink", size: 9, mtimeMs: 1 };
    const one = await digestOf({ info: link, link: "../secret", opened: { stat: file(14), read: async () => bytes("TARGET CONTENT") } });
    expect(one.log).toEqual([]);
    expect(one.links).toEqual([A]);
    const same = await digestOf({ info: link, link: "../secret", opened: { stat: file(13), read: async () => bytes("OTHER CONTENT") } });
    const retargeted = await digestOf({ info: link, link: "../other" });
    expect(same.digest).toBe(one.digest);
    expect(retargeted.digest).not.toBe(one.digest);
    expect(retargeted.log).toEqual([]);
  });

  it("a file swapped for a FIFO between lstat and open is not read: the open descriptor's kind decides, and it is closed", async () => {
    const swapped = await digestOf({ info: file(3), opened: { stat: FIFO, read: async () => bytes("would block forever") } });
    expect(swapped.opens).toEqual([`open ${A}`]);
    expect(swapped.reads).toEqual([]);
    expect(swapped.closes).toEqual([`close ${A}`]);
    // It digests as the special file it now is, not as the regular file lstat saw.
    expect(swapped.digest).toBe((await digestOf({ info: FIFO })).digest);
    expect(swapped.digest).not.toBe((await digestOf(regular("abc"))).digest);
  });

  it("a file swapped for a symlink between lstat and open is not read: the open refuses to follow it (O_NOFOLLOW)", async () => {
    // The open fails with ELOOP, so the port answers null: the digest records the file as absent, nothing is read.
    const swapped = await digestOf({ info: file(3), opened: null });
    expect(swapped.opens).toEqual([`open ${A}`]);
    expect(swapped.reads).toEqual([]);
    expect(swapped.digest).toBe((await digestOf({ info: null })).digest);
  });

  it("a file that grew beyond the cap after lstat is not read: the open descriptor's size decides", async () => {
    // Also what a platform without O_NOFOLLOW (Windows) shows when the swapped-in symlink's target is large: fstat of the target.
    const grown = await digestOf({ info: file(3), opened: { stat: file(CAP_READ, 7), read: async () => bytes("never read") } });
    expect(grown.opens).toEqual([`open ${A}`]);
    expect(grown.reads).toEqual([]);
    expect(grown.closes).toEqual([`close ${A}`]);
    // Hashed by the size and mtime the descriptor shows, as a file over the cap is.
    expect(grown.digest).toBe((await digestOf({ info: file(CAP_READ, 7) })).digest);
  });

  it("a file that grows past the cap while it is read: the read stops at cap+1 bytes and the file is hashed by size and mtime", async () => {
    const overflowing = (fill: number) => digestOf({ info: file(3), opened: { stat: file(3, 9), read: async (max: number) => new Uint8Array(max).fill(fill) } });
    const one = await overflowing(1);
    expect(one.reads).toEqual([`read ${A} ${CAP_READ}`]);
    expect(one.closes).toEqual([`close ${A}`]);
    // Not its content: other bytes past the cap give the same digest.
    expect((await overflowing(2)).digest).toBe(one.digest);
    expect(one.digest).not.toBe((await digestOf(regular("abc", 9))).digest);
  });

  it("the descriptor is closed on every path: read, not a regular file, over the cap, a failed read, a throwing read", async () => {
    const throwing: Opened = { stat: file(3), read: async () => { throw new Error("EIO: i/o error"); } };
    const failing: Opened = { stat: file(3) };
    const cases: Opened[] = [{ stat: file(3), read: async () => bytes("abc") }, { stat: FIFO }, { stat: file(CAP_READ) }, failing, throwing];
    for (const opened of cases) {
      const round = await digestOf({ info: file(3), opened });
      expect(round.opens, JSON.stringify(opened?.stat)).toEqual([`open ${A}`]);
      expect(round.closes, JSON.stringify(opened?.stat)).toEqual([`close ${A}`]);
      expect(round.log.at(-1)).toBe(`close ${A}`);
      expect(round.verdict.outcome).toBe("pass");
    }
    // A read that failed or threw digests as an unreadable file: absent.
    const absent = (await digestOf({ info: null })).digest;
    expect((await digestOf({ info: file(3), opened: failing })).digest).toBe(absent);
    expect((await digestOf({ info: file(3), opened: throwing })).digest).toBe(absent);
  });

  it("a file over the size cap is hashed by size and mtime, never opened", async () => {
    expect(GOAL_DIGEST_MAX_FILE_BYTES).toBe(8 * 1024 * 1024);
    const big = file(GOAL_DIGEST_MAX_FILE_BYTES + 1, 1000);
    const first = await digestOf({ info: big, opened: { stat: big, read: async () => bytes("never read") } });
    expect(first.log).toEqual([]);
    expect((await digestOf({ info: big })).digest).toBe(first.digest);
    expect((await digestOf({ info: file(GOAL_DIGEST_MAX_FILE_BYTES + 1, 1001) })).digest).not.toBe(first.digest);
    expect((await digestOf({ info: file(GOAL_DIGEST_MAX_FILE_BYTES + 2, 1000) })).digest).not.toBe(first.digest);
    // At the cap itself the content is read and hashed.
    const atCap = await digestOf({ info: file(GOAL_DIGEST_MAX_FILE_BYTES), opened: { stat: file(GOAL_DIGEST_MAX_FILE_BYTES), read: async () => bytes("x") } });
    expect(atCap.reads).toEqual([`read ${A} ${CAP_READ}`]);
  });

  it("an unreadable regular file digests as absent, and the content of a small one drives the digest", async () => {
    const gone = await digestOf({ info: file(3), opened: null });
    expect(gone.digest).toBe((await digestOf({ info: null })).digest);
    const abc = (await digestOf(regular("abc"))).digest;
    expect(abc).not.toBe(gone.digest);
    expect((await digestOf(regular("abd"))).digest).not.toBe(abc);
  });

  it("an abort during hashing stops it: the open descriptor is closed, no further file is touched, and the gate throws", async () => {
    const controller = new AbortController();
    const log: string[] = [];
    const { run, testsPass } = gate({
      git: diffOf("src/a.ts", "src/b.ts"),
      lstat: async (path) => { log.push(`lstat ${path}`); return file(1); },
      openRead: fakeOpen(log, () => ({ stat: file(1), read: async () => { controller.abort(); return null; } })),
    });
    await expect(run({ cwd: TOP, baseRef: BASE, signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(log).toEqual([`lstat ${A}`, `open ${A}`, `read ${A} ${CAP_READ}`, `close ${A}`]);
    expect(log.join("\n")).not.toContain(B);
    expect(testsPass).not.toHaveBeenCalled();
    // An abort that lands while the file is being opened: the descriptor is closed unread.
    const late = new AbortController();
    const lateLog: string[] = [];
    const open = fakeOpen(lateLog, () => ({ stat: file(1), read: async () => bytes("x") }));
    const second = gate({ git: diffOf("src/a.ts"), lstat: async () => file(1), openRead: async (path, options) => { late.abort(); return open(path, options); } });
    await expect(second.run({ cwd: TOP, baseRef: BASE, signal: late.signal })).rejects.toThrow(/aborted/);
    expect(lateLog).toEqual([`open ${A}`, `close ${A}`]);
  });

  it("a round reads at most GOAL_DIGEST_MAX_ROUND_BYTES: once spent, a file that no longer fits is hashed by lstat size and mtime, never opened", async () => {
    expect(GOAL_DIGEST_MAX_ROUND_BYTES).toBe(64 * 1024 * 1024);
    const MiB = 1024 * 1024;
    const blob = new Uint8Array(GOAL_DIGEST_MAX_FILE_BYTES);
    // 7 × 8 MiB + 4 MiB = 60 MiB read; then 8 MiB no longer fits the 4 MiB left, 1 MiB does, and 4 MiB no longer fits the 3 MiB left.
    const sizes = [8, 8, 8, 8, 8, 8, 8, 4, 8, 1, 4].map((n) => n * MiB);
    const names = sizes.map((_, i) => `gen/f${String(i).padStart(2, "0")}.bin`);
    const paths = names.map((name) => resolve(TOP, name));
    const round = async (mtimeOf: (i: number) => number = () => 1) => {
      const log: string[] = [];
      const infoOf = (path: string): GoalFileInfo => { const i = paths.indexOf(path); return file(sizes[i]!, mtimeOf(i)); };
      const { run } = gate({
        git: untracked(names),
        lstat: async (path) => infoOf(path),
        openRead: fakeOpen(log, (path) => ({ stat: infoOf(path), read: async (max) => blob.subarray(0, Math.min(max, infoOf(path).size)) })),
      });
      const verdict = await run({ cwd: TOP, baseRef: BASE, signal });
      return { digest: verdict.changedDigest, log };
    };
    const first = await round();
    const read = [0, 1, 2, 3, 4, 5, 6, 7, 9];
    expect(only(first.log, "open")).toEqual(read.map((i) => `open ${paths[i]}`));
    expect(only(first.log, "close")).toEqual(read.map((i) => `close ${paths[i]}`));
    // Each read is bounded by what is left of the round's budget (plus one byte to see growth), never more than the file cap.
    expect(only(first.log, "read")).toEqual([...read.slice(0, 8).map((i) => `read ${paths[i]} ${CAP_READ}`), `read ${paths[9]} ${4 * MiB + 1}`]);
    expect((await round()).digest).toBe(first.digest);
    // The files past the budget still move the digest through their lstat size and mtime.
    expect((await round((i) => (i === 8 ? 2 : 1))).digest).not.toBe(first.digest);
    expect((await round((i) => (i === 10 ? 2 : 1))).digest).not.toBe(first.digest);
  });

  it("at most GOAL_DIGEST_MAX_FILES files are opened; the rest still go to testsPass, and their lstat size and mtime move the digest", async () => {
    expect(GOAL_DIGEST_MAX_FILES).toBe(2000);
    const total = GOAL_DIGEST_MAX_FILES + 5;
    const names = Array.from({ length: total }, (_, i) => `gen/f${String(i).padStart(5, "0")}.ts`);
    const inspect = async (list: readonly string[], infoOf: (path: string) => GoalFileInfo = () => file(1)) => {
      const lstats: string[] = [];
      const log: string[] = [];
      const { run, seen } = gate({
        git: untracked(list),
        lstat: async (path) => { lstats.push(path); return infoOf(path); },
        openRead: fakeOpen(log, () => ({ stat: file(1), read: async () => bytes("x") })),
      });
      const verdict = await run({ cwd: TOP, baseRef: BASE, signal });
      return { verdict, lstats, opens: only(log, "open"), closes: only(log, "close"), seen };
    };
    const full = await inspect(names);
    expect(full.opens).toHaveLength(GOAL_DIGEST_MAX_FILES);
    expect(full.closes).toHaveLength(GOAL_DIGEST_MAX_FILES);
    expect(full.lstats).toHaveLength(total);
    expect(full.seen[0]).toHaveLength(total);
    expect(full.verdict.changedPaths).toHaveLength(total);
    expect((await inspect(names)).verdict.changedDigest).toBe(full.verdict.changedDigest);
    // An edit to file #2001 (beyond the cap, never opened) changes the digest through its lstat mtime or size.
    const file2001 = resolve(TOP, names[GOAL_DIGEST_MAX_FILES]!);
    const touched = await inspect(names, (path) => (path === file2001 ? file(1, 2) : file(1)));
    expect(touched.opens).toHaveLength(GOAL_DIGEST_MAX_FILES);
    expect(touched.opens).not.toContain(`open ${file2001}`);
    expect(touched.verdict.changedDigest).not.toBe(full.verdict.changedDigest);
    expect((await inspect(names, (path) => (path === file2001 ? file(2) : file(1)))).verdict.changedDigest).not.toBe(full.verdict.changedDigest);
    // One more file beyond the cap changes the digest too, though none of the extra files is opened.
    const more = await inspect([...names, "gen/f99999.ts"]);
    expect(more.opens).toHaveLength(GOAL_DIGEST_MAX_FILES);
    expect(more.verdict.changedDigest).not.toBe(full.verdict.changedDigest);
    // Under the cap every file is opened.
    const few = await inspect(names.slice(0, 3));
    expect(few.opens).toHaveLength(3);
  });
});
