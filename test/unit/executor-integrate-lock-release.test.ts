// 3.2-m3 (#187): a repo lock whose release cannot compare-and-delete its file reports it, retries it in the background a
// bounded number of times with that lock's token, and never touches a newer lock. `rename` is wrapped (real
// implementation by default) so failures can be planted in the compare-and-delete; this file is separate from
// executor-integrate-queue.test.ts so that module mock touches nothing else.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { createRepoLockFactory, LOCK_RELEASE_RETRIES, type RepoLock, type RepoLockFactory, type RepoLockWithTakeover } from "../../src/executor/integrate/queue";
import { FakeClock } from "../fixtures/cpx/ledger/fakes.js";
import { removeDirWhenReleased } from "../helpers/remove-dir.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, rename: vi.fn(real.rename) };
});

/** The real `rename` (the module above is mocked). */
async function realRenameOf(): Promise<typeof rename> {
  return (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename;
}

const roots: string[] = [];
afterEach(async () => {
  vi.mocked(rename).mockImplementation(await realRenameOf());
  for (const root of roots.splice(0)) await removeDirWhenReleased(root, { deadlineMs: 20_000 });
});

const HOLDER = { planId: "plan-one", entryId: null };
const eperm = (path: string): Error => Object.assign(new Error(`EPERM: operation not permitted, rename '${path}'`), { code: "EPERM" });

async function env(key: string): Promise<{ root: string; file: string; clock: FakeClock; warn: Mock<(message: string) => void>; f: RepoLockFactory }> {
  const root = await mkdtemp(join(tmpdir(), "omr-integrate-lock-release-"));
  roots.push(root);
  const file = join(root, "repos", createHash("sha256").update(key, "utf8").digest("hex"), "integration.lock");
  const clock = new FakeClock();
  const warn = vi.fn<(message: string) => void>();
  const f = createRepoLockFactory({ stateRoot: root, clock, pid: 10, hostname: "h", isPidAlive: () => true, logger: { warn } });
  return { root, file, clock, warn, f };
}

/** Polls (real time) until `pred` holds: a background retry runs real file-system calls after its fake timer fired. */
async function until(pred: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await pred()) return;
    await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** An acquire whose polls sleep on held fake timers: fired until it settles. */
async function acquireFiring(f: RepoLockFactory, key: string, clock: FakeClock): Promise<RepoLock> {
  const pending = f.acquire(key, HOLDER, new AbortController().signal);
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 400 && !settled; i++) {
    clock.fire();
    await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  }
  return pending;
}

const gone = (file: string): Promise<boolean> => readFile(file, "utf8").then(() => false, () => true);

describe("createRepoLockFactory release (3.2-m3, #187)", () => {
  it("reports a failed compare-and-delete and removes the file with a background retry", async () => {
    const { file, clock, warn, f } = await env("repo-R");
    const lock = await f.acquire("repo-R", HOLDER, new AbortController().signal);
    // The compare-and-delete renames the lock aside first: that rename fails as a file held open on Windows does.
    vi.mocked(rename).mockImplementationOnce(async () => { throw eperm(file); });
    await expect(lock.release()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain(`could not remove the repo lock ${file} on release`);
    expect(warn.mock.calls[0]?.[0]).toContain("EPERM");
    expect(warn.mock.calls[0]?.[0]).toContain(`retrying up to ${LOCK_RELEASE_RETRIES} times`);
    // Fail closed: the lock file is still ours until the retry removes it.
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ pid: 10, hostname: "h" });
    expect(clock.heldCount()).toBe(1);
    clock.fire();
    await until(() => gone(file), "the retry's removal");
    expect(clock.heldCount()).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
    // The repo mutex was freed at release: a new acquire creates the lock at once.
    const again = await f.acquire("repo-R", HOLDER, new AbortController().signal);
    expect((again as RepoLockWithTakeover).takeover).toBeNull();
    await again.release();
    expect(await gone(file)).toBe(true);
  });

  it(`gives up after ${LOCK_RELEASE_RETRIES} retries and says so; this process reclaims its leftover on its next acquire`, async () => {
    const { file, clock, warn, f } = await env("repo-G");
    const lock = await f.acquire("repo-G", HOLDER, new AbortController().signal);
    const realRename = await realRenameOf();
    let failed = 0;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(from) === file) {
        failed++;
        throw eperm(file);
      }
      return realRename(from, to);
    });
    await lock.release();
    expect(failed).toBe(1);
    for (let retry = 1; retry <= LOCK_RELEASE_RETRIES; retry++) {
      expect(clock.heldCount()).toBe(1);
      clock.fire();
      await until(() => failed === retry + 1 && (retry === LOCK_RELEASE_RETRIES || clock.heldCount() === 1), `retry ${retry}`);
    }
    await until(() => warn.mock.calls.length === 2, "the give-up report");
    expect(clock.heldCount()).toBe(0);
    expect(warn.mock.calls[1]?.[0]).toContain(`gave up removing the repo lock ${file} after ${LOCK_RELEASE_RETRIES} retries`);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ pid: 10, hostname: "h" });
    vi.mocked(rename).mockImplementation(realRename);
    const again = await acquireFiring(f, "repo-G", clock);
    expect((again as RepoLockWithTakeover).takeover).toBe("dead-pid");
    await again.release();
    expect(await gone(file)).toBe(true);
  });

  it("a retry never touches a newer lock: another holder's file stays and the retries stop", async () => {
    const { file, clock, warn, f } = await env("repo-N");
    const lock = await f.acquire("repo-N", HOLDER, new AbortController().signal);
    vi.mocked(rename).mockImplementationOnce(async () => { throw eperm(file); });
    await lock.release();
    const other = JSON.stringify({ pid: 77, hostname: "h", planId: "x", entryId: null, heartbeatAt: clock.now(), token: "0123456789abcdef" });
    await unlink(file);
    await writeFile(file, other, "utf8");
    const renames = vi.mocked(rename).mock.calls.length;
    clock.fire();
    // The retry reads the file, finds another token and stops: no rename, no new timer, no report.
    await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
    expect(await readFile(file, "utf8")).toBe(other);
    expect(vi.mocked(rename).mock.calls.length).toBe(renames);
    expect(clock.heldCount()).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("stays quiet when the lock file is already gone (nothing of ours to remove)", async () => {
    const { file, clock, warn, f } = await env("repo-Q");
    const lock = await f.acquire("repo-Q", HOLDER, new AbortController().signal);
    await unlink(file);
    await lock.release();
    expect(warn).not.toHaveBeenCalled();
    expect(clock.heldCount()).toBe(0);
  });
});
