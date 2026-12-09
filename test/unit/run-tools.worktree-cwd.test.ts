/**
 * `router_run` in a linked worktree of the dispatch's own repository (the `worktrees` dependency, set in OpenCode v2 roles mode).
 * Real `git worktree add` directories in a temp dir. The cwd is admitted when it is the top level of another LINKED worktree of
 * the bound work root's repository (same common git directory) that neither holds nor lies inside the work root, is not locked,
 * is not the orchestrator's checkout, does not overlap another dispatch's work root, and passes the work-root admission a
 * dispatch's `root=` passes. Everything else keeps the answer it had: refused as "not this dispatch's work root".
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnvironment, gitExecutable } from "../../src/router/git-tools";
import type { RunConfig } from "../../src/router/roles";
import {
  authorizeCwd, authorizeRunCwd, defaultWorktreeFs, planRun, routerRunTool, type RunToolDeps, type WorktreeFs,
} from "../../src/router/run-tools";
import { bindPlanChild, otherWorkRoots, registerPending, resetBindingRegistryForTests } from "../../src/routing/roles/binding";
import { siblingWorkRootRefusal } from "../../src/routing/roles/run-cwd-admission";
import type { AdmissionService } from "../../src/routing/roles/admission";
import { gitWorktreeList } from "../../src/routing/wire/dispatch";
import { RUN_UNCHANGED_NOTE } from "../../src/router/answer-dedup";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const WIN = process.platform === "win32";
const SEP = WIN ? "\\" : "/";
const SPAWN_TIMEOUT = 90_000;
const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 } as const;
const fold = (path: string) => (WIN ? path.toLowerCase() : path);
const REFUSED_FOREIGN = /cwd is not this dispatch's work root/;
const REFUSED_OTHER = /cwd is the work root of another dispatch \(/;

function git(dir: string, ...args: string[]): string {
  return execFileSync(gitExecutable(), ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd: dir, env: gitEnvironment(), encoding: "utf8" });
}
/** A package.json whose scripts run probe.js; probe.js records the cwd and arguments it saw in ran.json. */
function project(dir: string, scripts: Record<string, string> = { test: "node probe.js" }) {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "probe", version: "1.0.0", private: true, scripts }));
  writeFileSync(join(dir, "probe.js"), [
    "const fs = require('fs');",
    "fs.writeFileSync(require('path').join(process.cwd(), 'ran.json'), JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));",
    "console.log('PROBE-OK ' + process.argv.slice(2).join(' '));",
  ].join("\n"));
}

let base: string;
let home: string;
let main: string;
let wtA: string; // the dispatch's work root
let wtB: string; // a clean sibling worktree (the baseline of an A/B check)
let foreign: string; // another repository, with its own worktree
let foreignWt: string;
let plain: string; // not a git repository

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "router-run-wt-")));
  home = join(base, "home");
  main = join(base, "main");
  wtA = join(base, "wt-a");
  wtB = join(base, "wt-b");
  foreign = join(base, "foreign");
  foreignWt = join(base, "foreign-wt");
  plain = join(base, "plain");
  for (const dir of [home, main, foreign, plain]) mkdirSync(dir, { recursive: true });
  for (const repo of [main, foreign]) {
    project(repo);
    writeFileSync(join(repo, ".gitignore"), "ran.json\npkg/\nbin/\ninner/\n");
    for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "t"], ["config", "commit.gpgsign", "false"]]) git(repo, ...args);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
  }
  git(main, "worktree", "add", "-q", "--detach", wtA);
  git(main, "worktree", "add", "-q", "--detach", wtB);
  git(foreign, "worktree", "add", "-q", "--detach", foreignWt);
  project(plain);
  for (const dir of [wtA, wtB, main, foreign, foreignWt, plain]) mkdirSync(join(dir, "sub"), { recursive: true });
  // The sibling's own scripts: `onlyb` exists in wt-b's package.json and nowhere else.
  project(wtB, { test: "node probe.js", onlyb: "node probe.js", big: "node -e \"console.log('x'.repeat(700))\"" });
  project(wtA, { test: "node probe.js", big: "node -e \"console.log('x'.repeat(700))\"" });
}, SPAWN_TIMEOUT); // about 15 git processes: seconds under load
afterAll(() => { rmSync(base, RM); }, SPAWN_TIMEOUT);
beforeEach(() => {
  vi.mocked(childProcess.spawn).mockClear();
  for (const dir of [wtA, wtB, main, foreign, foreignWt, plain]) rmSync(join(dir, "ran.json"), { force: true });
});
afterEach(() => { resetBindingRegistryForTests(); });

const config = (over: Partial<RunConfig> = {}): RunConfig => ({
  scripts: ["test", "onlyb", "big"], commands: {}, timeoutMs: 60_000, ...over,
});
const testEnv = (): NodeJS.ProcessEnv => ({
  ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"),
  XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
});
type Execute = (args: unknown, context: unknown) => Promise<string>;
type Worktrees = NonNullable<RunToolDeps["worktrees"]>;
function makeTool(over: Partial<RunToolDeps> = {}, bound: string = wtA) {
  const t = routerRunTool({ config: () => config(), resolveWorkRoot: () => ({ role: true, root: bound }), env: testEnv(), ...over });
  return (args: unknown, sessionID = "child") => (t.execute as unknown as Execute)(args, {
    sessionID, messageID: "m", agent: "runner", directory: bound, worktree: bound, abort: new AbortController().signal,
    metadata: () => undefined, ask: async () => undefined,
  });
}
const withWorktrees = (others: readonly string[] = [], over: Partial<Worktrees> = {}): Partial<RunToolDeps> => ({
  worktrees: { otherWorkRoots: () => others, admitWorkRoot: async () => undefined, orchestratorDirectory: main, ...over },
});
const ranIn = (dir: string) => JSON.parse(readFileSync(join(dir, "ran.json"), "utf8")) as { cwd: string; args: string[] };
/** The default filesystem seam, recording every call (method and first argument). */
function countingFs(): { fs: WorktreeFs; calls: Array<[string, string]> } {
  const calls: Array<[string, string]> = [];
  const fs: WorktreeFs = {
    realpath: (path) => { calls.push(["realpath", path]); return defaultWorktreeFs.realpath(path); },
    readdir: (path) => { calls.push(["readdir", path]); return defaultWorktreeFs.readdir(path); },
    readFile: (path, max, label) => { calls.push(["readFile", path]); return defaultWorktreeFs.readFile(path, max, label); },
    pointers: (checkout) => { calls.push(["pointers", checkout]); return defaultWorktreeFs.pointers(checkout); },
    repository: (dir) => { calls.push(["repository", dir]); return defaultWorktreeFs.repository(dir); },
    exists: (path) => { calls.push(["exists", path]); return defaultWorktreeFs.exists(path); },
  };
  return { fs, calls };
}

describe("authorizeRunCwd: linked worktrees of the bound work root's repository", () => {
  it("returns the work root for the work root, as authorizeCwd does", () => {
    expect(authorizeRunCwd(wtA, wtA)).toMatchObject({ root: wtA, cwd: wtA });
    expect(authorizeRunCwd(wtA, `${wtA}${SEP}`)).toMatchObject({ root: wtA, cwd: wtA });
    expect(authorizeCwd(wtA, wtA)).toBe(wtA);
  });

  it("admits the top level of another linked worktree of the same repository and names it", () => {
    expect(authorizeRunCwd(wtA, wtB)).toMatchObject({ root: wtA, cwd: wtB });
    expect(authorizeRunCwd(wtB, wtA)).toMatchObject({ root: wtB, cwd: wtA });
    // The main checkout may itself be the work root: a linked worktree is then a sibling.
    expect(authorizeRunCwd(main, wtB)).toMatchObject({ root: main, cwd: wtB });
    // authorizeCwd (the work-root-only check) still refuses it.
    expect(() => authorizeCwd(wtA, wtB)).toThrow(REFUSED_FOREIGN);
  });

  it("resolves case, junction and trailing-separator spellings to the same real worktree", () => {
    const link = join(home, "link-to-b");
    symlinkSync(wtB, link, WIN ? "junction" : "dir");
    expect(authorizeRunCwd(wtA, link)).toMatchObject({ root: wtA, cwd: wtB });
    expect(authorizeRunCwd(wtA, `${wtB}${SEP}`)).toMatchObject({ root: wtA, cwd: wtB });
    const linkA = join(home, "link-to-a");
    symlinkSync(wtA, linkA, WIN ? "junction" : "dir");
    expect(authorizeRunCwd(linkA, wtB)).toMatchObject({ root: wtA, cwd: wtB });
    if (WIN) {
      expect(authorizeRunCwd(wtA, wtB.toUpperCase())).toMatchObject({ root: wtA, cwd: wtB });
      expect(authorizeRunCwd(wtA.toLowerCase(), wtB.replace(/^./, c => c.toLowerCase()))).toMatchObject({ root: wtA, cwd: wtB });
    }
  });

  it("refuses another repository, its worktree, the main checkout, a non-git directory and a missing one", () => {
    for (const cwd of [foreign, foreignWt, main, plain, join(base, "missing")]) {
      expect(() => authorizeRunCwd(wtA, cwd), cwd).toThrow(REFUSED_FOREIGN);
    }
    // A work root outside any repository has no siblings.
    expect(() => authorizeRunCwd(plain, wtB)).toThrow(REFUSED_FOREIGN);
    // And a work root in another repository admits that repository's worktrees only.
    expect(authorizeRunCwd(foreign, foreignWt)).toMatchObject({ root: foreign, cwd: foreignWt });
    expect(() => authorizeRunCwd(foreign, wtB)).toThrow(REFUSED_FOREIGN);
  });

  it("refuses a directory that is not a worktree top level: below the work root, below the sibling, `..` spellings", () => {
    for (const cwd of [join(wtA, "sub"), join(wtB, "sub"), `${wtA}${SEP}..${SEP}wt-b`, `${wtB}${SEP}..`, base]) {
      expect(() => authorizeRunCwd(wtA, cwd), cwd).toThrow(REFUSED_FOREIGN);
    }
    // Today's answers for non-absolute cwds are unchanged.
    expect(() => authorizeRunCwd(wtA, ".")).toThrow(/cwd must be the absolute path/);
    expect(() => authorizeRunCwd("relative", wtB)).toThrow("not an absolute path");
  });

  it("refuses a forged directory that only claims to be a worktree of the repository", () => {
    const admin = realpathSync.native(join(main, ".git", "worktrees", "wt-b"));
    const forged = join(base, "forged");
    mkdirSync(forged);
    writeFileSync(join(forged, ".git"), `gitdir: ${admin}\n`);
    expect(() => authorizeRunCwd(wtA, forged)).toThrow(REFUSED_FOREIGN);
    // A copy of wt-b's `.git` file inside the work root is no worktree either.
    const inside = join(wtA, "sub", "copy");
    mkdirSync(inside);
    writeFileSync(join(inside, ".git"), `gitdir: ${admin}\n`);
    expect(() => authorizeRunCwd(wtA, inside)).toThrow(REFUSED_FOREIGN);
  });

  it("refuses a worktree whose directory was deleted (a prunable entry)", () => {
    const gone = join(base, "wt-gone");
    git(main, "worktree", "add", "-q", "--detach", gone);
    expect(authorizeRunCwd(wtA, gone)).toMatchObject({ root: wtA, cwd: gone });
    rmSync(gone, RM);
    expect(() => authorizeRunCwd(wtA, gone)).toThrow(REFUSED_FOREIGN);
    git(main, "worktree", "prune");
  }, SPAWN_TIMEOUT);

  // M1
  it("never admits the worktree that holds a work root below its top level, nor a worktree nested in the work root", () => {
    const pkg = join(wtA, "pkg");
    mkdirSync(pkg, { recursive: true });
    expect(() => authorizeRunCwd(pkg, wtA)).toThrow(REFUSED_FOREIGN);
    expect(() => authorizeRunCwd(pkg, `${wtA}${SEP}`)).toThrow(REFUSED_FOREIGN);
    if (WIN) expect(() => authorizeRunCwd(pkg, wtA.toUpperCase())).toThrow(REFUSED_FOREIGN);
    expect(authorizeRunCwd(pkg, wtB)).toMatchObject({ root: realpathSync.native(pkg), cwd: wtB });
    const inner = join(wtA, "inner");
    git(main, "worktree", "add", "-q", "--detach", inner);
    try {
      expect(() => authorizeRunCwd(wtA, inner)).toThrow(REFUSED_FOREIGN);
      expect(authorizeRunCwd(wtB, inner)).toMatchObject({ root: wtB, cwd: realpathSync.native(inner) });
    } finally {
      git(main, "worktree", "remove", "--force", inner);
    }
  }, SPAWN_TIMEOUT);

  // M2, L2
  it("refuses a sibling that is, holds or lies inside another dispatch's work root, by any spelling", () => {
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { otherWorkRoots: [wtB] })).toThrow(REFUSED_OTHER);
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { otherWorkRoots: [join(wtB, "pkg")] })).toThrow(REFUSED_OTHER); // holds it
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { otherWorkRoots: [base] })).toThrow(REFUSED_OTHER); // lies inside it
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { otherWorkRoots: [`${wtB}${SEP}`] })).toThrow(REFUSED_OTHER);
    expect(authorizeRunCwd(wtA, wtB, undefined, { otherWorkRoots: [wtA, join(wtA, "pkg"), foreign, main, "relative", ""] })).toMatchObject({ root: wtA, cwd: wtB });
    const link = join(home, "other-link");
    symlinkSync(wtB, link, WIN ? "junction" : "dir");
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { otherWorkRoots: [link] })).toThrow(REFUSED_OTHER);
    expect(() => authorizeRunCwd(wtA, link, undefined, { otherWorkRoots: [wtB] })).toThrow(REFUSED_OTHER);
    if (WIN) expect(() => authorizeRunCwd(wtA, wtB, undefined, { otherWorkRoots: [wtB.toUpperCase()] })).toThrow(REFUSED_OTHER);
    // The message points to a fresh worktree for an A/B baseline.
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { otherWorkRoots: [wtB] })).toThrow(/fresh worktree/);
    // The work root itself is never "another dispatch's".
    expect(authorizeRunCwd(wtA, wtA, undefined, { otherWorkRoots: [wtA] })).toMatchObject({ root: wtA, cwd: wtA });
  });

  it("compares other work roots as text first and resolves only plausible ones (L2)", () => {
    const { fs, calls } = countingFs();
    const far = WIN ? `${base[0]!.toUpperCase() === "Z" ? "Y" : "Z"}:\\elsewhere\\root` : "/nonexistent-far/elsewhere/root";
    const network = WIN ? "\\\\host\\share\\root" : "//host/share/root";
    expect(authorizeRunCwd(wtA, wtB, undefined, { fs, otherWorkRoots: [wtA, far, network, wtA, `${base}${SEP}..${SEP}x`] }))
      .toEqual({ root: wtA, cwd: wtB, listed: wtB });
    const resolved = calls.filter(([method]) => method === "realpath").map(([, path]) => fold(path));
    for (const skipped of [wtA, far, network]) expect(resolved, skipped).not.toContain(fold(skipped));
    // A text match refuses without resolving the entry.
    const second = countingFs();
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { fs: second.fs, otherWorkRoots: [wtB] })).toThrow(REFUSED_OTHER);
    expect(second.calls.filter(([method, path]) => method === "realpath" && fold(path) === fold(wtB)).length).toBe(1); // the sibling itself, once
  });

  // M3
  it("refuses a network or device cwd before any call on the filesystem seam", () => {
    const tail = wtB.replace(/^[A-Za-z]:[\\/]|^\//, "").replace(/\\/g, "/");
    const forms = ["//localhost/share/" + tail, "//?/" + wtB.replace(/\\/g, "/"), ...(WIN ? [`\\\\localhost\\c$\\${tail}`, `\\\\?\\${wtB}`, `\\\\.\\${wtB}`] : [])];
    for (const cwd of forms) {
      const { fs, calls } = countingFs();
      expect(() => authorizeRunCwd(wtA, cwd, undefined, { fs, otherWorkRoots: () => { throw new Error("never asked"); } }), cwd).toThrow(REFUSED_FOREIGN);
      expect(calls, cwd).toEqual([]);
    }
  });

  it("never resolves a cwd that matches no listed worktree as text and lies far from the work root", () => {
    const far = WIN ? `${base[0]!.toUpperCase() === "Z" ? "Y" : "Z"}:\\far\\wt-b` : "/nonexistent-far/wt-b";
    const { fs, calls } = countingFs();
    expect(() => authorizeRunCwd(wtA, far, undefined, { fs })).toThrow(REFUSED_FOREIGN);
    expect(calls.filter(([method, path]) => method === "realpath" && fold(path) === fold(far))).toEqual([]);
    expect(calls.filter(([method]) => method === "pointers")).toEqual([]);
  });

  // L1 (a)
  it("refuses a locked worktree (git worktree add --lock, as executor slots are)", () => {
    const slot = join(base, "wt-locked");
    git(main, "worktree", "add", "-q", "--lock", "--detach", slot);
    try {
      expect(() => authorizeRunCwd(wtA, slot)).toThrow(/^cwd is a locked worktree \(/);
      git(main, "worktree", "unlock", slot);
      expect(authorizeRunCwd(wtA, slot)).toMatchObject({ root: wtA, cwd: realpathSync.native(slot) });
    } finally {
      git(main, "worktree", "remove", "-f", "-f", slot); // -f twice: also when the lock is still in place
    }
  }, SPAWN_TIMEOUT);

  // L1 (b)
  it("refuses the orchestrator's checkout, also when OpenCode runs in a linked worktree or below its top level", () => {
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { orchestratorDirectory: wtB })).toThrow(/^cwd is the orchestrator's checkout \(/);
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { orchestratorDirectory: join(wtB, "sub") })).toThrow(/orchestrator's checkout/);
    const link = join(home, "orchestrator-link");
    symlinkSync(wtB, link, WIN ? "junction" : "dir");
    expect(() => authorizeRunCwd(wtA, wtB, undefined, { orchestratorDirectory: link })).toThrow(/orchestrator's checkout/);
    // The main checkout as the orchestrator's: every linked worktree stays a sibling.
    expect(authorizeRunCwd(wtA, wtB, undefined, { orchestratorDirectory: main })).toMatchObject({ root: wtA, cwd: wtB });
  });

  it("checks a network or device orchestrator directory as text, never resolving it (nit)", () => {
    const { fs, calls } = countingFs();
    const resolvedAs = (path: string) => calls.filter(([method, at]) => method === "realpath" && at === path);
    const unc = WIN ? "\\\\host\\share\\wt-b" : "//host/share/wt-b";
    expect(authorizeRunCwd(wtA, wtB, undefined, { fs, orchestratorDirectory: unc })).toMatchObject({ root: wtA, cwd: wtB });
    expect(resolvedAs(unc)).toEqual([]);
    if (WIN) {
      // A device spelling of a local path names that path: refused as text, still without a filesystem call on it.
      for (const device of [`\\\\?\\${wtB}`, `\\\\.\\${join(wtB, "sub")}`]) {
        expect(() => authorizeRunCwd(wtA, wtB, undefined, { fs, orchestratorDirectory: device }), device).toThrow(/^cwd is the orchestrator's checkout \(/);
        expect(resolvedAs(device), device).toEqual([]);
      }
    }
  });

  it("keeps scanning past a stale admin entry that names the same path (nit)", () => {
    const admins = join(main, ".git", "worktrees");
    const stale = join(admins, "aaa-stale");
    mkdirSync(stale);
    writeFileSync(join(stale, "gitdir"), `${wtB.replace(/\\/g, "/")}/.git\n`);
    writeFileSync(join(stale, "commondir"), "../..\n");
    const { fs } = countingFs();
    const staleFirst: WorktreeFs = { ...fs, readdir: (path) => {
      const names = fs.readdir(path);
      return fold(path) === fold(admins) ? ["aaa-stale", ...names.filter(name => name !== "aaa-stale")] : names;
    } };
    try {
      expect(authorizeRunCwd(wtA, wtB, undefined, { fs: staleFirst })).toEqual({ root: wtA, cwd: wtB, listed: wtB });
      // The stale entry is not wt-b's own: a lock there does not lock wt-b.
      writeFileSync(join(stale, "locked"), "stale\n");
      expect(authorizeRunCwd(wtA, wtB, undefined, { fs: staleFirst })).toEqual({ root: wtA, cwd: wtB, listed: wtB });
    } finally {
      rmSync(stale, RM);
    }
  });

  // L-B
  it("names git's recorded spelling of a sibling as `listed`, also when it is not the real path", () => {
    const parent = join(home, "jparent"); // a link to the fixture's directory: git records the worktree through it
    symlinkSync(base, parent, WIN ? "junction" : "dir");
    const wtJ = join(base, "wt-j");
    git(main, "worktree", "add", "-q", "--detach", wtJ);
    const recorded = join(parent, "wt-j");
    writeFileSync(join(main, ".git", "worktrees", "wt-j", "gitdir"), `${recorded.replace(/\\/g, "/")}/.git\n`);
    try {
      expect(authorizeRunCwd(wtA, recorded)).toEqual({ root: wtA, cwd: wtJ, listed: recorded });
      expect(authorizeRunCwd(wtA, wtJ)).toEqual({ root: wtA, cwd: wtJ, listed: recorded });
      expect(authorizeRunCwd(wtA, wtA)).toEqual({ root: wtA, cwd: wtA });
    } finally {
      git(main, "worktree", "remove", "--force", wtJ);
    }
  }, SPAWN_TIMEOUT);
});

// L1 (c): the same work-root admission a dispatch's `root=` passes (resolveRoleWorkRoot, routing.workRoots).
describe("siblingWorkRootRefusal (a sibling must be an admissible root=)", () => {
  const deps = { listWorktrees: gitWorktreeList, realpath: (path: string) => realpathSync.native(path), platform: process.platform };
  it("admits a worktree the session repository lists, inside routing.workRoots when set", async () => {
    expect(await siblingWorkRootRefusal({ sibling: wtB, sessionDirectory: main, workRoots: [] }, deps)).toBeUndefined();
    expect(await siblingWorkRootRefusal({ sibling: wtB, sessionDirectory: main, workRoots: [join(base, "wt-*")] }, deps)).toBeUndefined();
  }, SPAWN_TIMEOUT);
  it("refuses one outside routing.workRoots, one the session repository does not list, and one admission refuses", async () => {
    expect(await siblingWorkRootRefusal({ sibling: wtB, sessionDirectory: main, workRoots: [wtA] }, deps)).toMatch(/outside routing\.workRoots/);
    expect(await siblingWorkRootRefusal({ sibling: wtB, sessionDirectory: foreign, workRoots: [] }, deps))
      .toMatch(/is neither the session directory nor a worktree listed by `git worktree list --porcelain`/);
    const admission: Pick<AdmissionService, "admit" | "resolve"> = {
      admit: async () => ({ ok: false, reason: `root=${wtB} is excluded by routing.repoExclude (x): no work root.` }),
      resolve: async () => ({ ok: false, reason: "unused" }),
    };
    expect(await siblingWorkRootRefusal({ sibling: wtB, sessionDirectory: main, workRoots: [], cross: { admission, sessionRepository: main, known: [main] } }, deps))
      .toMatch(/excluded by routing\.repoExclude/);
  }, SPAWN_TIMEOUT);
  // L-B
  it("admits a sibling git lists under another spelling than its real path, and keeps the real-path check", async () => {
    const parent = join(home, "listed-parent");
    symlinkSync(base, parent, WIN ? "junction" : "dir");
    const head = `HEAD ${"0".repeat(40)}\ndetached\n`;
    const porcelain = (...paths: string[]) => paths.map(path => `worktree ${path.replace(/\\/g, "/")}\n${head}`).join("\n");
    const listing = { ...deps, listWorktrees: async () => porcelain(main, join(parent, "wt-b"), join(parent, "wt-a")) };
    // Matched by its real path only, git's spelling is not found: refused (the false refusal).
    expect(await siblingWorkRootRefusal({ sibling: wtB, sessionDirectory: main, workRoots: [] }, listing))
      .toMatch(/is neither the session directory nor a worktree listed/);
    expect(await siblingWorkRootRefusal({ sibling: wtB, listed: join(parent, "wt-b"), sessionDirectory: main, workRoots: [] }, listing)).toBeUndefined();
    // The bound root must still be the sibling's real path: a listed spelling of another worktree is refused.
    expect(await siblingWorkRootRefusal({ sibling: wtB, listed: join(parent, "wt-a"), sessionDirectory: main, workRoots: [] }, listing))
      .toMatch(/binds .*wt-a instead/);
  });
});

describe("otherWorkRoots (the binding registry's work roots of the other dispatches)", () => {
  const grantOf = (workRoot: string | null) => ({ actions: new Set<never>(), notes: [] as string[], workRoot });
  it("lists the work roots of other bound children and of pending dispatches, never the caller's own", () => {
    bindPlanChild({ childSessionID: "mine", role: "runner", agent: "runner", workRoot: wtA, grant: ["router_run"], planId: "p", taskId: "t1", attempt: 1 });
    bindPlanChild({ childSessionID: "theirs", role: "implementer", agent: "implementer", workRoot: wtB, grant: ["edit"], planId: "p", taskId: "t2", attempt: 1 });
    registerPending({
      parentSessionID: "root", callID: "call-1", agent: "runner", description: "d", nonce: "nonce-aaaaaaaaaaaaaaaa", grant: grantOf(foreignWt),
      budget: 10, decisionID: null, registeredAt: Date.now(),
    });
    registerPending({
      parentSessionID: "root", callID: "call-2", agent: "explorer", description: "d", nonce: "nonce-bbbbbbbbbbbbbbbb", grant: grantOf(null),
      budget: 10, decisionID: null, registeredAt: Date.now(),
    });
    expect(otherWorkRoots("mine").sort()).toEqual([foreignWt, wtB].sort());
    expect(otherWorkRoots("theirs").sort()).toEqual([foreignWt, wtA].sort());
    expect(otherWorkRoots("nobody").sort()).toEqual([foreignWt, wtA, wtB].sort());
  });
});

describe("router_run with the worktrees dependency", () => {
  it("runs the script in a sibling worktree, with that worktree's cwd named first, and the work root stays untouched", async () => {
    const run = makeTool(withWorktrees());
    const out = await run({ script: "test", cwd: wtB });
    expect(out.split("\n")[0]).toBe(`[router_run] cwd: ${wtB} (linked worktree of this dispatch's repository)`);
    expect(out).toMatch(/exit code: 0/);
    expect(existsSync(join(wtB, "ran.json"))).toBe(true);
    expect(existsSync(join(wtA, "ran.json"))).toBe(false);
    expect(fold(ranIn(wtB).cwd)).toBe(fold(wtB));
    // The work root itself: unchanged answer, no cwd line.
    const own = await run({ script: "test", cwd: wtA });
    expect(own).toMatch(/^\[router_run\] package\.json script "test": exit code: 0/);
    expect(fold(ranIn(wtA).cwd)).toBe(fold(wtA));
  }, SPAWN_TIMEOUT);

  it("uses the sibling's own package.json scripts, with the same allowlist", async () => {
    const run = makeTool(withWorktrees());
    expect(await run({ script: "onlyb", cwd: wtB })).toMatch(/exit code: 0/);
    expect(await run({ script: "onlyb", cwd: wtA })).toBe('[router_run] error: refused: package.json has no script "onlyb"');
    // A refusal after the sibling was admitted keeps `[router_run] error:` first and names the sibling last.
    expect(await run({ script: "deploy", cwd: wtB })).toBe(`[router_run] error: refused: "deploy" is not in routing.run.scripts or routing.run.commands\n`
      + `[router_run] cwd: ${wtB} (linked worktree of this dispatch's repository)`);
  }, SPAWN_TIMEOUT);

  it("an A/B check runs the same script in the work root and in the baseline worktree", async () => {
    const run = makeTool(withWorktrees());
    const [a, b] = [await run({ script: "test", cwd: wtA }), await run({ script: "test", cwd: wtB })];
    expect(a).toMatch(/exit code: 0/);
    expect(b).toMatch(/exit code: 0/);
    expect(fold(ranIn(wtA).cwd)).toBe(fold(wtA));
    expect(fold(ranIn(wtB).cwd)).toBe(fold(wtB));
  }, SPAWN_TIMEOUT);

  it("refuses everything else exactly as before and spawns nothing", async () => {
    const run = makeTool(withWorktrees());
    for (const cwd of [foreign, foreignWt, main, plain, join(wtA, "sub"), join(wtB, "sub"), join(base, "missing")]) {
      expect(await run({ script: "test", cwd }), cwd).toMatch(/^\[router_run\] error: refused: cwd is not this dispatch's work root/);
    }
    expect(childProcess.spawn).not.toHaveBeenCalled();
    for (const dir of [foreign, foreignWt, main, plain]) expect(existsSync(join(dir, "ran.json"))).toBe(false);
  }, SPAWN_TIMEOUT);

  it("without the dependency a sibling worktree is refused as before", async () => {
    expect(await makeTool()({ script: "test", cwd: wtB })).toMatch(/^\[router_run\] error: refused: cwd is not this dispatch's work root/);
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(existsSync(join(wtB, "ran.json"))).toBe(false);
  });

  it("refuses a sibling that is another dispatch's work root, asking the registry for the caller's session", async () => {
    const asked: string[] = [];
    const run = makeTool(withWorktrees([], { otherWorkRoots: (sessionID) => { asked.push(sessionID); return [wtB]; } }));
    expect(await run({ script: "test", cwd: wtB }, "runner-1")).toMatch(/^\[router_run\] error: refused: cwd is the work root of another dispatch \(/);
    expect(asked).toEqual(["runner-1"]);
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(existsSync(join(wtB, "ran.json"))).toBe(false);
    // The work root is still runnable although the registry lists it for someone else.
    expect(await makeTool(withWorktrees([wtA]))({ script: "test", cwd: wtA })).toMatch(/exit code: 0/);
  }, SPAWN_TIMEOUT);

  it("fails closed when the registry throws", async () => {
    const run = makeTool(withWorktrees([], { otherWorkRoots: () => { throw new Error("registry unavailable"); } }));
    expect(await run({ script: "test", cwd: wtB })).toMatch(/^\[router_run\] error: .*registry unavailable/);
    expect(existsSync(join(wtB, "ran.json"))).toBe(false);
  });

  // L1 (b), (c) through the tool
  it("refuses the orchestrator's checkout and a sibling the work-root admission refuses, before anything runs", async () => {
    expect(await makeTool(withWorktrees([], { orchestratorDirectory: wtB }))({ script: "test", cwd: wtB }))
      .toMatch(/^\[router_run\] error: refused: cwd is the orchestrator's checkout \(/);
    const admitted: Array<[string, string]> = [];
    const refusing = makeTool(withWorktrees([], { admitWorkRoot: async (cwd, sessionID) => { admitted.push([cwd, sessionID]); return "it lies outside routing.workRoots"; } }));
    expect(await refusing({ script: "test", cwd: wtB }, "runner-2"))
      .toMatch(/^\[router_run\] error: refused: cwd is not an admissible work root \(.*\): it lies outside routing\.workRoots/);
    expect(admitted).toEqual([[wtB, "runner-2"]]);
    // A run in the work root never asks admission.
    expect(await refusing({ script: "test", cwd: wtA }, "runner-2")).toMatch(/exit code: 0/);
    expect(admitted.length).toBe(1);
    const throwing = makeTool(withWorktrees([], { admitWorkRoot: async () => { throw new Error("git worktree list failed"); } }));
    expect(await throwing({ script: "test", cwd: wtB })).toMatch(/^\[router_run\] error: .*git worktree list failed/);
    expect(existsSync(join(wtB, "ran.json"))).toBe(false);
  }, SPAWN_TIMEOUT);

  // L-A
  it("checks other dispatches and locks again after the admission's wait", async () => {
    const others: string[] = [];
    const binding = makeTool(withWorktrees([], { otherWorkRoots: () => others, admitWorkRoot: async () => { others.push(wtB); return undefined; } }));
    expect(await binding({ script: "test", cwd: wtB })).toMatch(/^\[router_run\] error: refused: cwd is the work root of another dispatch \(/);
    const locking = makeTool(withWorktrees([], { admitWorkRoot: async () => { git(main, "worktree", "lock", wtB); return undefined; } }));
    try {
      expect(await locking({ script: "test", cwd: wtB })).toMatch(/^\[router_run\] error: refused: cwd is a locked worktree \(/);
    } finally {
      git(main, "worktree", "unlock", wtB);
    }
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(existsSync(join(wtB, "ran.json"))).toBe(false);
  }, SPAWN_TIMEOUT);

  // L-B
  it("hands the admission git's recorded spelling of the sibling with its real path", async () => {
    const parent = join(home, "tool-parent");
    symlinkSync(base, parent, WIN ? "junction" : "dir");
    const wtK = join(base, "wt-k");
    git(main, "worktree", "add", "-q", "--detach", wtK);
    const recorded = join(parent, "wt-k");
    writeFileSync(join(main, ".git", "worktrees", "wt-k", "gitdir"), `${recorded.replace(/\\/g, "/")}/.git\n`);
    const asked: Array<[string, string, string]> = [];
    const run = makeTool(withWorktrees([], { admitWorkRoot: async (cwd, sessionID, listed) => { asked.push([cwd, sessionID, listed]); return "stop here"; } }));
    try {
      expect(await run({ script: "test", cwd: wtK }, "runner-3")).toMatch(/refused: cwd is not an admissible work root/);
      expect(asked).toEqual([[wtK, "runner-3", recorded]]);
    } finally {
      git(main, "worktree", "remove", "--force", wtK);
    }
  }, SPAWN_TIMEOUT);

  it("confines path arguments to the cwd's own worktree", async () => {
    const entries = { files: { argv: ["node", "probe.js"], args: ["data/*", "--*"] } };
    const run = makeTool({ ...withWorktrees(), config: () => config({ commands: entries }) });
    const escapes = ["data/../../wt-a/ran.json", "../wt-a/x", `${wtA.replace(/\\/g, "/")}/probe.js`, "--out=../wt-a/x", "--out=C:/x"];
    for (const arg of escapes) {
      expect(await run({ script: "files", args: [arg], cwd: wtB }), arg).toMatch(/refused: argument 1 names a path outside the cwd's worktree/);
    }
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(await run({ script: "files", args: ["data/x.txt", "--flag"], cwd: wtB })).toContain("PROBE-OK data/x.txt --flag");
    expect(ranIn(wtB).args).toEqual(["data/x.txt", "--flag"]);
    // In the work root the refusal keeps its wording.
    expect(await run({ script: "files", args: ["../wt-b/x"], cwd: wtA })).toMatch(/refused: argument 1 names a path outside the work root/);
  }, SPAWN_TIMEOUT);

  it("keys the answer dedup by the resolved cwd and keeps the cwd line in a stub", async () => {
    const run = makeTool({ ...withWorktrees(), dedupe: true });
    const inA = await run({ script: "big", cwd: wtA }, "dedup-1");
    const inB = await run({ script: "big", cwd: wtB }, "dedup-1");
    expect(inA).not.toContain(RUN_UNCHANGED_NOTE);
    expect(inB).not.toContain(RUN_UNCHANGED_NOTE); // another cwd: another key
    expect(inB.split("\n")[0]).toBe(`[router_run] cwd: ${wtB} (linked worktree of this dispatch's repository)`);
    const again = await run({ script: "big", cwd: wtB }, "dedup-1");
    expect(again.split("\n")[0]).toBe(`[router_run] cwd: ${wtB} (linked worktree of this dispatch's repository)`);
    expect(again).toContain(RUN_UNCHANGED_NOTE);
  }, SPAWN_TIMEOUT);

  it("guards the dispatch's work root as well when it runs in a sibling (no executable from the agent-writable tree)", async () => {
    const run = makeTool({ ...withWorktrees(), config: () => config({ commands: { tool: { argv: [join(wtA, WIN ? "tool.exe" : "tool")] } } }) });
    writeFileSync(join(wtA, WIN ? "tool.exe" : "tool"), "");
    expect(await run({ script: "tool", cwd: wtB })).toMatch(/refused: refusing a command executable inside the work root/);
    expect(childProcess.spawn).not.toHaveBeenCalled();
    rmSync(join(wtA, WIN ? "tool.exe" : "tool"), { force: true });
  });

  // L4
  it("refuses a sibling's .npmrc that selects workspaces, as for the work root", async () => {
    writeFileSync(join(wtB, ".npmrc"), "workspaces=true\n");
    try {
      const out = await makeTool(withWorktrees())({ script: "test", cwd: wtB });
      expect(out).toMatch(/^\[router_run\] error: refused: the cwd's \.npmrc sets "workspaces": npm would run another package's scripts/);
      // In the work root the refusal keeps its exact text.
      writeFileSync(join(wtA, ".npmrc"), "workspaces=true\n");
      expect(await makeTool(withWorktrees())({ script: "test", cwd: wtA }))
        .toBe(`[router_run] error: refused: the work root's .npmrc sets "workspaces": npm would run another package's scripts`);
      expect(out).toContain(`[router_run] cwd: ${wtB}`);
      expect(childProcess.spawn).not.toHaveBeenCalled();
      expect(existsSync(join(wtB, "ran.json"))).toBe(false);
    } finally {
      for (const dir of [wtA, wtB]) rmSync(join(dir, ".npmrc"), { force: true });
    }
  });

  it("drops PATH entries inside the dispatch's work root from a sibling run's environment", () => {
    const inRoot = join(wtA, "bin");
    const outside = join(home, "bin");
    for (const dir of [inRoot, outside]) mkdirSync(dir, { recursive: true });
    const inherited = Object.entries(testEnv()).find(([key]) => /^path$/i.test(key))?.[1] ?? "";
    const env = Object.fromEntries(Object.entries(testEnv()).filter(([key]) => !/^path$/i.test(key)));
    env.PATH = [inRoot, outside, inherited].join(WIN ? ";" : ":");
    const host = { platform: process.platform, env, slotEnv: () => null };
    const path = (plan: ReturnType<typeof planRun>) => (plan.env.PATH ?? "").split(WIN ? ";" : ":").map(fold);
    const sibling = planRun({ script: "test", cwd: wtB }, wtB, config(), host, { dispatchRoot: wtA });
    expect(path(sibling)).not.toContain(fold(inRoot));
    expect(path(sibling)).toContain(fold(outside));
    // Without the dispatch root (a run in wt-b as its own work root) the wt-a entry is not guarded.
    expect(path(planRun({ script: "test", cwd: wtB }, wtB, config(), host))).toContain(fold(inRoot));
  });
});
