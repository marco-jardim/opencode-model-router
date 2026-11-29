// Coverage tests for `commitTaskInSlot` in src/executor/runtime.ts: index.lock recovery (`removeIndexLock`), the
// identity error and the D11 clean-tree arms. Every git answer is scripted (`ScriptedGit`); no runtime is built. The
// runtime's own arms are covered by executor-runtime-coverage-a.test.ts and executor-runtime-coverage-b.test.ts, which
// keep the lists of the arms left uncovered on purpose.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { commitTaskInSlot } from "../../src/executor/runtime.js";
import { ExecutorError, type GitRunner, type ProcOpts, type ProcessResult, type SlotLease } from "../../src/executor/types.js";
import { PLAN_ID } from "../fixtures/cpx/ledger/builders.js";

vi.setConfig({ testTimeout: 30_000 });

const SHA = "c".repeat(40);

// ---------------------------------------------------------------------------------------------------------------
// commitTaskInSlot: index.lock recovery (removeIndexLock), identity errors and the D11 clean-tree arms
// ---------------------------------------------------------------------------------------------------------------

/** A GitRunner scripted per call: each answer is consumed in order (a function answer may throw). */
class ScriptedGit implements GitRunner {
  readonly calls: string[] = [];
  constructor(private readonly answers: Array<Partial<ProcessResult> | (() => Partial<ProcessResult>)>) {}
  async run(args: readonly string[], _o: ProcOpts): Promise<ProcessResult> {
    this.calls.push(args.join(" "));
    const next = this.answers.shift();
    const a = typeof next === "function" ? next() : (next ?? {});
    return { code: 0, signal: null, stdout: "", stderr: "", truncated: false, durationMs: 0, ...a };
  }
}

const LOCK_ERR = { code: 128, stderr: "fatal: Unable to create '.git/index.lock': File exists." };

describe("commitTaskInSlot: index.lock and error arms", () => {
  const lease = (path: string): SlotLease => ({ slot: "slot-1", path, planId: PLAN_ID, owner: "o", commit: SHA });

  it("removes a relative index.lock under the slot and retries the step once (removeIndexLock relative arm)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omr-rt-lock-"));
    await mkdir(join(dir, ".git"), { recursive: true });
    await writeFile(join(dir, ".git", "index.lock"), "");
    const git = new ScriptedGit([LOCK_ERR, { stdout: ".git/index.lock\n" }, { stdout: "" }]);
    const out = await commitTaskInSlot(git, { slot: lease(dir), branch: "b", message: "m", timeoutMs: 1000 });
    expect(out).toEqual({ changed: false });
    expect(git.calls).toEqual(["status --porcelain", "rev-parse --git-path index.lock", "status --porcelain"]);
    expect(existsSync(join(dir, ".git", "index.lock"))).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it("removes an absolute index.lock path as given (removeIndexLock absolute arm)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omr-rt-lock-"));
    const lockPath = join(dir, "index.lock");
    await writeFile(lockPath, "");
    // #229: git quotes the absolute lock path, and only that lock is removed.
    const lockErr = { code: 128, stderr: `fatal: Unable to create '${lockPath}': File exists.` };
    const git = new ScriptedGit([lockErr, { stdout: `${lockPath}\n` }, { stdout: " M a.ts\n" }, {}, {}, {}, { stdout: `${SHA}\n` }]);
    const out = await commitTaskInSlot(git, { slot: lease("C:/elsewhere"), branch: "b", message: "m", timeoutMs: 1000 });
    expect(out).toEqual({ changed: true, commit: SHA });
    expect(existsSync(lockPath)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it("does not retry when the lock path is unknown (rev-parse fails or prints nothing) and throws E_GIT (removeIndexLock unknown-path arms)", async () => {
    for (const lockAnswer of [{ code: 1, stdout: "x" }, { stdout: "  \n" }]) {
      const git = new ScriptedGit([LOCK_ERR, lockAnswer]);
      const err = await commitTaskInSlot(git, { slot: lease("C:/s"), branch: "b", message: "m", timeoutMs: 1000 }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ExecutorError);
      expect(err instanceof ExecutorError ? err.code : null).toBe("E_GIT");
      expect(git.calls).toEqual(["status --porcelain", "rev-parse --git-path index.lock"]);
    }
  });

  it("swallows a throwing rev-parse inside the lock removal (removeIndexLock catch) and removes a lock only once", async () => {
    const git = new ScriptedGit([
      LOCK_ERR,
      () => {
        throw new Error("spawn failed");
      },
    ]);
    const err = await commitTaskInSlot(git, { slot: lease("C:/s"), branch: "b", message: "m", timeoutMs: 1000 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err instanceof ExecutorError ? err.code : null).toBe("E_GIT");
    // A second lock failure after one removal is not retried again (the `!lockRemoved` arm of commitTaskInSlot's step).
    const dir = await mkdtemp(join(tmpdir(), "omr-rt-lock-"));
    const git2 = new ScriptedGit([LOCK_ERR, { stdout: ".git/index.lock" }, LOCK_ERR]);
    const err2 = await commitTaskInSlot(git2, { slot: lease(dir), branch: "b", message: "m", timeoutMs: 1000 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err2 instanceof ExecutorError ? err2.code : null).toBe("E_GIT");
    expect(git2.calls).toEqual(["status --porcelain", "rev-parse --git-path index.lock", "status --porcelain"]);
    await rm(dir, { recursive: true, force: true });
  });

  it("#229: a ref lock git names `…/t/index.lock` (a task id `index`), or `…/search-index.lock`, never removes the slot's index.lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omr-rt-lock-"));
    try {
      await mkdir(join(dir, ".git"), { recursive: true });
      const slotLock = join(dir, ".git", "index.lock");
      await writeFile(slotLock, "");
      for (const ref of ["index", "search-index"]) {
        const refLock = `${join(dir, ".git", "refs", "heads", "omr", PLAN_ID, "t", ref).replace(/\\/g, "/")}.lock`;
        const git = new ScriptedGit([{ code: 128, stderr: `fatal: Unable to create '${refLock}': File exists.` }, { stdout: ".git/index.lock\n" }]);
        const err = await commitTaskInSlot(git, { slot: lease(dir), branch: "b", message: "m", timeoutMs: 1000 }).then(() => null, (e: unknown) => e);
        expect(err instanceof ExecutorError ? err.code : null).toBe("E_GIT");
        // `index`: git's wording, so the slot's lock path is asked, but it is not the lock git named: no removal, no retry.
        // `search-index`: not `index.lock` as a whole segment, so the lock is not even looked up.
        expect(git.calls).toEqual(ref === "index" ? ["status --porcelain", "rev-parse --git-path index.lock"] : ["status --porcelain"]);
        expect(existsSync(slotLock)).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("#239 (L7): a given removeIndexLock decides the removal: a refusal (or a throw) keeps the lock and never retries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omr-rt-lock-"));
    try {
      await mkdir(join(dir, ".git"), { recursive: true });
      const slotLock = join(dir, ".git", "index.lock");
      await writeFile(slotLock, "");
      const refusals: Array<() => Promise<boolean>> = [
        async () => false,
        // A rejected promise, and (L5) a callback that throws before returning one: both refuse.
        async () => { throw new Error("guard down"); },
        () => { throw new Error("guard down (sync)"); },
      ];
      for (const refuse of refusals) {
        const seen: string[] = [];
        const git = new ScriptedGit([LOCK_ERR]);
        const err = await commitTaskInSlot(git, {
          slot: lease(dir), branch: "b", message: "m", timeoutMs: 1000,
          removeIndexLock: (failure) => { seen.push(failure); return refuse(); },
        }).then(() => null, (e: unknown) => e);
        expect(err instanceof ExecutorError ? err.code : null).toBe("E_GIT");
        // git's own failure text reaches the guard; the slot's lock path is never even asked, and nothing is retried.
        expect(seen).toEqual([`${LOCK_ERR.stderr}\n`]);
        expect(git.calls).toEqual(["status --porcelain"]);
        expect(existsSync(slotLock)).toBe(true);
      }
      // A guard that removed it: the step is retried once.
      const git = new ScriptedGit([LOCK_ERR, { stdout: "" }]);
      const out = await commitTaskInSlot(git, { slot: lease(dir), branch: "b", message: "m", timeoutMs: 1000, removeIndexLock: async () => true });
      expect(out).toEqual({ changed: false });
      expect(git.calls).toEqual(["status --porcelain", "status --porcelain"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("classifies a missing identity as E_IDENTITY (commitTaskInSlot step: identity arm)", async () => {
    const git = new ScriptedGit([{ stdout: " M a.ts\n" }, {}, {}, { code: 128, stderr: "Author identity unknown\n" }]);
    const err = await commitTaskInSlot(git, { slot: lease("C:/s"), branch: "b", message: "m", timeoutMs: 1000 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err instanceof ExecutorError ? err.code : null).toBe("E_IDENTITY");
  });

  it("a clean tree with the trailer on HEAD but a failing or empty rev-parse is unchanged (commitTaskInSlot D11 clean-tree arms)", async () => {
    const trailer = "Omr-Attempt: plan-one/T1/1/abc";
    const body = { stdout: `subject\n\n${trailer}\n` };
    for (const head of [{ code: 1, stdout: SHA }, { stdout: "\n" }]) {
      const git = new ScriptedGit([{ stdout: "" }, body, head]);
      expect(await commitTaskInSlot(git, { slot: lease("C:/s"), branch: "b", message: "m", timeoutMs: 1000, trailer })).toEqual({
        changed: false,
      });
    }
    const failedLog = new ScriptedGit([{ stdout: "" }, { code: 1, stdout: trailer }]);
    expect(await commitTaskInSlot(failedLog, { slot: lease("C:/s"), branch: "b", message: "m", timeoutMs: 1000, trailer })).toEqual({
      changed: false,
    });
    expect(failedLog.calls).toEqual(["status --porcelain", "log -1 --format=%B"]);
  });
});
