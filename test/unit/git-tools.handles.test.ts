/**
 * #108 slice 3, real git: the `gd_` handles of a role's router_git_diff summary and their expansion through
 * `router_git_show({ handle, lines?, side? })`. A2 (exact lines of `git show <blob>` on the chosen side), cached and range diffs,
 * the working tree never read, renames, deletions, additions, binary and symlink entries without a handle, the line cap, a
 * scoped work root, isolation (session, role, work root), and the refusals that run nothing. Only the stored blob id reaches git.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";

// git spawns are counted (a pass-through spy; nothing else changes).
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mintHandle } from "../../src/router/diff-handles";
import { gitEnvironment, gitExecutable, gitTools, type GitRootAnswer, type GitToolsOptions, type WorkRootAnswer } from "../../src/router/git-tools";

const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 } as const;
const INHERITED_ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"] as const;
const WORKTREE = "Handles expand the old side; read the working-tree side with read.";
const REFUSED = "[router_git] error: refused: ";

let root: string;
let outside: string;
let savedEnv: Partial<Record<typeof INHERITED_ENV[number], string>>;

function git(...args: string[]): string {
  return execFileSync(gitExecutable(), ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd: root, env: gitEnvironment(), encoding: "utf8" });
}
function gitInput(input: string | Buffer, args: string[]): string {
  return execFileSync(gitExecutable(), ["-c", "gc.auto=0", ...args], { cwd: root, env: gitEnvironment(), encoding: "utf8", input });
}
function write(path: string, text: string | Buffer) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const lines = (prefix: string, count: number) => `${Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1} ${"x".repeat(24)}`).join("\n")}\n`;
/** Seventeen sources under `dir`, rewritten with `tag`: enough patch to pass 8 KiB, so the answer is a summary. */
function filler(tag: string, dir = "fill") {
  for (let i = 0; i < 17; i++) write(`${dir}/f${i}.ts`, lines(`${tag} ${i}`, 12));
}
/** The lines of a blob as git numbers them. */
function blobLines(spec: string): string[] {
  const text = git("show", spec);
  const all = text.split("\n");
  if (all.at(-1) === "") all.pop();
  return all;
}
const blobId = (spec: string) => git("rev-parse", spec).trim();
const body = (rows: readonly string[]) => rows.map(row => `${row}\n`).join("");

type Execute = (args: unknown, context: unknown) => Promise<string>;
const context = (sessionID = "child") => ({ sessionID, messageID: "m", agent: "explorer", directory: root, worktree: root,
  abort: new AbortController().signal, metadata: () => undefined, ask: async () => undefined });
const roleAt = (workRoot: () => string): GitToolsOptions => ({ resolveWorkRoot: (): WorkRootAnswer => ({ role: true, root: workRoot() }), summarizeDiffs: true, handles: true });
const ROLE = roleAt(() => root);
const run = (name: string, args: Record<string, unknown>, options: GitToolsOptions = ROLE, sessionID = "child") =>
  ((gitTools(options) as Record<string, { execute: unknown }>)[name]!.execute as Execute)(args, context(sessionID));
const diff = (args: Record<string, unknown> = {}, options: GitToolsOptions = ROLE, sessionID = "child") => run("router_git_diff", args, options, sessionID);
const show = (args: Record<string, unknown>, options: GitToolsOptions = ROLE, sessionID = "child") => run("router_git_show", args, options, sessionID);

/** The handle at the end of the summary line naming `name` (its new path). */
function handleOf(text: string, name: string): string {
  const line = text.split("\n").find(row => row.startsWith(`${name} | `) || row.includes(` => ${name} | `));
  const handle = /\| (gd_[0-9a-f]{10})$/.exec(line ?? "")?.[1];
  if (handle === undefined) throw new Error(`no handle for ${name} in:\n${text}`);
  return handle;
}
/** The argv of every git process spawned since the last reset. */
const gitSpawns = (): string[][] => vi.mocked(childProcess.spawn).mock.calls.map(call => [...(call[1] as readonly string[])]);
const resetSpawns = () => vi.mocked(childProcess.spawn).mockClear();

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "router-handles-")));
  outside = realpathSync.native(mkdtempSync(join(tmpdir(), "router-handles-outside-")));
  savedEnv = {};
  for (const name of INHERITED_ENV) if (process.env[name] !== undefined) savedEnv[name] = process.env[name];
  writeFileSync(join(outside, "empty.gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(outside, "empty.gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_SYSTEM;
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.email", "t@example.invalid"], ["user.name", "t"], ["commit.gpgsign", "false"], ["gc.auto", "0"], ["core.autocrlf", "false"]]) {
    git("config", key!, value!);
  }
  write("README.md", "readme\n");
  git("add", "-A"); git("commit", "-qm", "init");
});
afterEach(() => {
  for (const name of INHERITED_ENV) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(root, RM);
  rmSync(outside, RM);
});

describe("gd_ handles through router_git_show (real git, #108 slice 3)", () => {
  it("A2: a range diff's handle gives exactly lines a..b of git show on the new and the old side; CR kept, credentials redacted; only the blob id reaches git", async () => {
    filler("old"); write("src/a.ts", lines("old a", 50)); write("src/crlf.txt", "one\r\ntwo\r\n");
    git("add", "-A"); git("commit", "-qm", "base");
    const next = lines("new a", 60).split("\n");
    next[4] = "remote https://user:hunter2@example.com/r.git";
    filler("new"); write("src/a.ts", next.join("\n")); write("src/crlf.txt", "one\r\ntwo!\r\n");
    git("add", "-A"); git("commit", "-qm", "change");
    const summary = await diff({ ref: "HEAD~1..HEAD" });
    expect(summary).toMatch(/^\[router_git\] diff summary: 19 files /);
    expect(summary).not.toContain(WORKTREE);
    const handle = handleOf(summary, "src/a.ts");

    resetSpawns();
    const fresh = await show({ handle, lines: "10-20" });
    expect(fresh).toBe(`[router_git] ${handle} new src/a.ts @ ${blobId("HEAD:src/a.ts").slice(0, 12)}, lines 10-20 of 60\n${body(blobLines("HEAD:src/a.ts").slice(9, 20))}`);
    const argv = gitSpawns();
    expect(argv.some(args => args.join(" ").endsWith(`cat-file blob ${blobId("HEAD:src/a.ts")}`))).toBe(true);
    for (const args of argv) {
      for (const arg of args) expect([handle, "10-20", "src/a.ts", "new"]).not.toContain(arg);
      expect(args.join(" ")).not.toContain("src/a.ts");
    }
    const old = await show({ handle, lines: "10-20", side: "old" });
    expect(old).toBe(`[router_git] ${handle} old src/a.ts @ ${blobId("HEAD~1:src/a.ts").slice(0, 12)}, lines 10-20 of 50\n${body(blobLines("HEAD~1:src/a.ts").slice(9, 20))}`);
    // A credential in a line is redacted; a CR stays with its line.
    const secret = await show({ handle, lines: "5-5" });
    expect(secret).toContain("\nremote https://example.com/r.git\n");
    expect(secret).not.toContain("hunter2");
    expect(await show({ handle: handleOf(summary, "src/crlf.txt") })).toMatch(/, lines 1-2 of 2\none\r\ntwo!\r\n$/);
    // A plain show (no handle arguments) is unchanged by the option.
    expect(await show({ ref: "HEAD~1" })).toBe(await show({ ref: "HEAD~1" }, { resolveWorkRoot: ROLE.resolveWorkRoot!, summarizeDiffs: true }));
  }, 60_000);

  it("cached: the new side is the index blob, not the working tree; renames, deletions and additions expand their sides", async () => {
    filler("old"); write("src/a.ts", lines("v1", 30)); write("src/old.ts", lines("moved", 30)); write("src/gone.ts", lines("gone", 20));
    git("add", "-A"); git("commit", "-qm", "base");
    filler("new"); write("src/a.ts", lines("v2", 30));
    git("mv", "src/old.ts", "src/new.ts");
    write("src/new.ts", lines("moved", 30).replace("moved line 30", "moved line 30 edited"));
    git("rm", "-q", "src/gone.ts");
    write("src/added.ts", lines("added", 7));
    git("add", "-A");
    write("src/a.ts", lines("v3 (working tree only)", 30));
    const summary = await diff({ mode: "cached" });
    expect(summary).toMatch(/^\[router_git\] diff summary: /);
    expect(summary).not.toContain(WORKTREE);

    const a = handleOf(summary, "src/a.ts");
    expect(await show({ handle: a })).toBe(`[router_git] ${a} new src/a.ts @ ${blobId(":src/a.ts").slice(0, 12)}, lines 1-30 of 30\n${body(blobLines(":src/a.ts"))}`);
    expect(await show({ handle: a })).not.toContain("working tree only");
    expect(await show({ handle: a, side: "old", lines: "3-4" })).toBe(`[router_git] ${a} old src/a.ts @ ${blobId("HEAD:src/a.ts").slice(0, 12)}, lines 3-4 of 30\n${body(blobLines("HEAD:src/a.ts").slice(2, 4))}`);

    expect(summary).toMatch(/\nsrc\/old\.ts => src\/new\.ts \| \+1 -1 \| gd_[0-9a-f]{10}\n/);
    const renamed = handleOf(summary, "src/new.ts");
    expect(await show({ handle: renamed, side: "old" })).toBe(`[router_git] ${renamed} old src/old.ts @ ${blobId("HEAD:src/old.ts").slice(0, 12)}, lines 1-30 of 30\n${body(blobLines("HEAD:src/old.ts"))}`);
    expect(await show({ handle: renamed, lines: "30" })).toBe(`[router_git] ${renamed} new src/new.ts @ ${blobId(":src/new.ts").slice(0, 12)}, lines 30-30 of 30\n${body(blobLines(":src/new.ts").slice(29))}`);

    const gone = handleOf(summary, "src/gone.ts");
    expect(await show({ handle: gone, lines: "1-2" })).toBe(`[router_git] ${gone} old src/gone.ts @ ${blobId("HEAD:src/gone.ts").slice(0, 12)}, lines 1-2 of 20\n${body(blobLines("HEAD:src/gone.ts").slice(0, 2))}`);
    expect(await show({ handle: gone, side: "new" })).toBe(`${REFUSED}${gone}: src/gone.ts was deleted; it has no new side (use side old); nothing ran`);

    const added = handleOf(summary, "src/added.ts");
    expect(await show({ handle: added })).toContain(`[router_git] ${added} new src/added.ts @ ${blobId(":src/added.ts").slice(0, 12)}, lines 1-7 of 7\n`);
    expect(await show({ handle: added, side: "old" })).toBe(`${REFUSED}${added}: src/added.ts was added; it has no old side; nothing ran`);
  }, 60_000);

  it("a diff that reads the working tree: handles expand the old (index) side; the new side is refused and points to read", async () => {
    filler("old"); write("src/a.ts", lines("v1", 30));
    git("add", "-A"); git("commit", "-qm", "base");
    write("src/a.ts", lines("v2 staged", 30)); git("add", "src/a.ts");
    filler("new"); write("src/a.ts", lines("v3 worktree", 30));
    const summary = await diff();
    expect(summary.split("\n")[0]).toContain(WORKTREE);
    const handle = handleOf(summary, "src/a.ts");
    resetSpawns();
    expect(await show({ handle })).toBe(`${REFUSED}${handle}: the new side of src/a.ts is the working tree, which router_git_show does not read; `
      + "use read with offset/limit (same line numbers), or side old; nothing ran");
    expect(gitSpawns()).toEqual([]);
    expect(await show({ handle, side: "old", lines: "1-2" })).toBe(`[router_git] ${handle} old src/a.ts @ ${blobId(":src/a.ts").slice(0, 12)}, lines 1-2 of 30\n${body(blobLines(":src/a.ts").slice(0, 2))}`);
    // Against one commit too (`ref` without a range): the old side is the commit's blob, the new side the working tree.
    const head = await diff({ ref: "HEAD" });
    const fromHead = handleOf(head, "src/a.ts");
    expect(await show({ handle: fromHead })).toContain("is the working tree, which router_git_show does not read");
    expect(await show({ handle: fromHead, side: "old", lines: "1" })).toContain(`old src/a.ts @ ${blobId("HEAD:src/a.ts").slice(0, 12)}, lines 1-30 of 30\n`);
    // An edit of the working-tree side with the same counts gives the file a new handle.
    write("src/a.ts", lines("v3 worktree", 30).replace("line 1 ", "line 1!"));
    expect(handleOf(await diff(), "src/a.ts")).not.toBe(handle);
  }, 60_000);

  it("binary and symlink entries get no handle", async () => {
    filler("old"); write("img.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
    git("add", "-A"); git("commit", "-qm", "base");
    filler("new"); write("img.bin", Buffer.from([0, 9, 9, 9, 0, 255, 7]));
    git("add", "-A");
    const target = gitInput("fill/f0.ts", ["hash-object", "-w", "--stdin"]).trim();
    git("update-index", "--add", "--cacheinfo", `120000,${target},link`);
    const summary = await diff({ mode: "cached" });
    expect(summary).toContain("\nimg.bin | binary\n");
    expect(summary).toMatch(/\nlink \| \+1 -0\n/);
    expect(summary).toMatch(/\nfill\/f0\.ts \| \+12 -12 \| gd_[0-9a-f]{10}\n/);
  }, 60_000);

  it("the line cap: at most 400 lines with where to continue; a start past the end is refused, an end past it clipped", async () => {
    write("src/big.ts", lines("old", 900));
    git("add", "-A"); git("commit", "-qm", "base");
    write("src/big.ts", lines("new", 900));
    git("add", "-A"); git("commit", "-qm", "change");
    const summary = await diff({ ref: "HEAD~1..HEAD" });
    const handle = handleOf(summary, "src/big.ts");
    const first = await show({ handle });
    expect(first.split("\n")[0]).toBe(`[router_git] ${handle} new src/big.ts @ ${blobId("HEAD:src/big.ts").slice(0, 12)}, lines 1-400 of 900`);
    expect(first.split("\n").slice(1, 401)).toEqual(blobLines("HEAD:src/big.ts").slice(0, 400));
    expect(first.endsWith("[router_git] lines 1-400 of 900 shown; call again with lines 401-900\n")).toBe(true);
    expect(await show({ handle, lines: "901-905" })).toBe(`${REFUSED}${handle}: lines 901-905 start past the end of src/big.ts (it has 900 lines)`);
    expect(await show({ handle, lines: "899-950" })).toBe(`[router_git] ${handle} new src/big.ts @ ${blobId("HEAD:src/big.ts").slice(0, 12)}, lines 899-900 of 900 (950 is past the end)\n`
      + body(blobLines("HEAD:src/big.ts").slice(898)));
  }, 60_000);

  it("a scoped work root: its handles expand with repository-relative paths; from another work root they are refused", async () => {
    filler("old", "pkg/fill"); write("pkg/a.ts", lines("old", 10)); write("other/o.ts", lines("outside old", 40));
    git("add", "-A"); git("commit", "-qm", "base");
    filler("new", "pkg/fill"); write("pkg/a.ts", lines("new", 10)); write("other/o.ts", lines("outside new", 40));
    git("add", "-A"); git("commit", "-qm", "change");
    const scoped = roleAt(() => join(root, "pkg"));
    const summary = await diff({ ref: "HEAD~1..HEAD" }, scoped);
    expect(summary).not.toContain("other/o.ts");
    const handle = handleOf(summary, "pkg/a.ts");
    expect(await show({ handle, lines: "1-1" }, scoped)).toBe(`[router_git] ${handle} new pkg/a.ts @ ${blobId("HEAD:pkg/a.ts").slice(0, 12)}, lines 1-1 of 10\n${body(blobLines("HEAD:pkg/a.ts").slice(0, 1))}`);
    resetSpawns();
    expect(await show({ handle }, ROLE)).toBe(`${REFUSED}${handle} was listed in another work root than this session's current one; call router_git_diff again; nothing ran`);
    expect(gitSpawns()).toEqual([]);
  }, 60_000);

  it("isolation: another session does not know a handle; a non-role session, a role without a work root and a changed work root are refused, nothing spawned", async () => {
    filler("old"); write("src/a.ts", lines("old", 10));
    git("add", "-A"); git("commit", "-qm", "base");
    filler("new"); write("src/a.ts", lines("new", 10));
    git("add", "-A"); git("commit", "-qm", "change");
    const handle = handleOf(await diff({ ref: "HEAD~1..HEAD" }), "src/a.ts");
    resetSpawns();
    expect(await show({ handle }, ROLE, "another-session")).toBe(`${REFUSED}unknown handle ${handle} for this session (a handle belongs to the session whose `
      + "router_git_diff summary listed it, and lasts 2 hours after its last use, at most 1024 per session); call router_git_diff again, then expand "
      + "with an explicit lines range other than this call's; nothing ran");
    const notRole = `${REFUSED}handle is for role agents in roles mode; pass ref (and path) instead; nothing ran`;
    expect(await show({ handle }, { resolveWorkRoot: () => ({ role: false }), summarizeDiffs: true, handles: true })).toBe(notRole);
    expect(await show({ handle }, { handles: true })).toBe(notRole);
    expect(await show({ handle }, { resolveWorkRoot: () => ({ role: true, root: null }), summarizeDiffs: true, handles: true }))
      .toBe("[router_git] error: refused: this role session has no bound work root (I9)");
    expect(await show({ handle }, roleAt(() => outside))).toBe(`${REFUSED}${handle} was listed in another work root than this session's current one; call router_git_diff again; nothing ran`);
    expect(gitSpawns()).toEqual([]);
    // Still the owner's.
    expect(await show({ handle, lines: "1" })).toContain(`[router_git] ${handle} new src/a.ts @ `);
  }, 60_000);

  it("refusals that run nothing: combinations, formats, lines and side without a handle, and a sensitive name checked again", async () => {
    const valid = "gd_0123456789";
    const cases: [Record<string, unknown>, string][] = [
      [{ handle: valid, ref: "HEAD" }, "handle cannot be combined with ref, path or root (the handle names its file version and repository)"],
      [{ handle: valid, path: "README.md" }, "handle cannot be combined with ref, path or root (the handle names its file version and repository)"],
      [{ handle: valid, root: outside }, "handle cannot be combined with ref, path or root (the handle names its file version and repository)"],
      [{ handle: "gd_XYZ" }, "handle must be gd_ followed by 10 lowercase hex characters"],
      [{ handle: "gd_0123456789a" }, "handle must be gd_ followed by 10 lowercase hex characters"],
      [{ handle: 7 }, "handle must be gd_ followed by 10 lowercase hex characters"],
      [{ handle: valid, lines: "0-3" }, "lines must be \"a\" or \"a-b\" with 1 <= a <= b"],
      [{ handle: valid, lines: "9-3" }, "lines must be \"a\" or \"a-b\" with 1 <= a <= b"],
      [{ handle: valid, side: "both" }, "side must be \"new\" or \"old\""],
      [{ lines: "1-2" }, "lines and side need a handle"],
      [{ side: "old", ref: "HEAD" }, "lines and side need a handle"],
    ];
    resetSpawns();
    for (const [args, reason] of cases) expect(await show(args), JSON.stringify(args)).toBe(`${REFUSED}${reason}; nothing ran`);
    // A handle never minted for a sensitive name is still refused at expansion (both names are checked again).
    const blob = gitInput("TOKEN=x\n", ["hash-object", "-w", "--stdin"]).trim();
    const sensitive = mintHandle({ sessionID: "child", via: { kind: "workRoot", workRoot: root }, toplevel: root, status: "M",
      old: { path: ".env", oid: blob, mode: "100644" }, new: { path: ".env", oid: blob, mode: "100644", worktree: false } })!;
    expect(await show({ handle: sensitive })).toBe(`${REFUSED}${sensitive} names a sensitive file; use read (asks for approval); nothing ran`);
    // A rename with only one sensitive side: refused on either side, no content.
    const renamed = mintHandle({ sessionID: "child", via: { kind: "workRoot", workRoot: root }, toplevel: root, status: "R",
      old: { path: ".env", oid: blob, mode: "100644" }, new: { path: "config/settings.txt", oid: blob, mode: "100644", worktree: false } })!;
    for (const side of [undefined, "new", "old"]) {
      const out = await show({ handle: renamed, ...(side === undefined ? {} : { side }) });
      expect(out).toBe(`${REFUSED}${renamed} names a sensitive file; use read (asks for approval); nothing ran`);
      expect(out).not.toContain("TOKEN");
    }
    expect(gitSpawns()).toEqual([]);
  }, 60_000);

  it("a failing --raw listing still gives the summary, without handles and with a note", async () => {
    filler("old");
    git("add", "-A"); git("commit", "-qm", "base");
    filler("new");
    const spawnMock = vi.mocked(childProcess.spawn);
    const real = spawnMock.getMockImplementation()!;
    // The raw listing alone fails (git exits non-zero on an unknown option); every other git call runs as given.
    spawnMock.mockImplementation(((command: string, args: readonly string[], options: childProcess.SpawnOptions) =>
      real(command, args.includes("--raw") ? ["--no-such-option-for-this-test"] : args, options)) as typeof childProcess.spawn);
    try {
      const summary = await diff();
      expect(summary).toMatch(/^\[router_git\] diff summary: 17 files \(17 changed\), \+204 -204; the patch exceeds 8 KiB/);
      expect(summary).toContain("\nfill/f0.ts | +12 -12\n");
      expect(summary).not.toMatch(/gd_[0-9a-f]{10}/);
      expect(summary).not.toContain("Expand a file's lines");
      expect(summary.endsWith("[router_git] handles unavailable: the file listing failed; call again\n")).toBe(true);
    } finally {
      spawnMock.mockImplementation(real);
    }
    expect(await diff()).toMatch(/\nfill\/f0\.ts \| \+12 -12 \| gd_[0-9a-f]{10}\n/);
  }, 60_000);

  it("a handle listed through root asks the resolver again: another root, repository or work root, the work root itself, or a refusal stops it", async () => {
    const lib = realpathSync.native(mkdtempSync(join(tmpdir(), "router-handles-lib-")));
    try {
      const inLib = (...args: string[]) => execFileSync(gitExecutable(), ["-c", "gc.auto=0", ...args], { cwd: lib, env: gitEnvironment(), encoding: "utf8" });
      inLib("init", "-q", "-b", "main");
      for (const [key, value] of [["user.email", "t@example.invalid"], ["user.name", "t"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) inLib("config", key!, value!);
      for (let i = 0; i < 17; i++) writeFileSync(join(lib, `l${i}.ts`), lines(`lib old ${i}`, 12));
      inLib("add", "-A"); inLib("commit", "-qm", "base");
      for (let i = 0; i < 17; i++) writeFileSync(join(lib, `l${i}.ts`), lines(`lib new ${i}`, 12));
      inLib("add", "-A");
      const provenance = "[router: read from lib (main) at somewhere — read-only in this dispatch]";
      const admitted: GitRootAnswer = { ok: true, inWorkRoot: false, root: lib, repository: lib, name: "lib", branch: "main", workRoot: root, provenance };
      let answer: GitRootAnswer = admitted;
      const values: string[] = [];
      const options: GitToolsOptions = { ...ROLE, resolveRoot: async (value) => { values.push(value); return answer; } };
      const summary = await diff({ root: lib, mode: "cached" }, options);
      expect(summary.startsWith(`${provenance}\n[router_git] diff summary: 17 files`)).toBe(true);
      const handle = handleOf(summary, "l3.ts");
      const blob = execFileSync(gitExecutable(), ["rev-parse", ":l3.ts"], { cwd: lib, env: gitEnvironment(), encoding: "utf8" }).trim();
      expect(await show({ handle, lines: "1-1" }, options)).toBe(`${provenance}\n[router_git] ${handle} new l3.ts @ ${blob.slice(0, 12)}, lines 1-1 of 12\n`
        + `${lines("lib new 3", 1)}`);
      expect(values).toEqual([lib, lib]); // listed once, resolved again on the expansion (its stored value, never an argument)
      const elsewhere = `${REFUSED}${handle} was listed in another repository than this session's current one; call router_git_diff again; nothing ran`;
      resetSpawns();
      for (const changed of [{ ...admitted, root: outside }, { ...admitted, repository: outside }, { ...admitted, workRoot: outside },
        { ok: true, inWorkRoot: true } as const]) {
        answer = changed;
        expect(await show({ handle, lines: "1-1" }, options), JSON.stringify(changed)).toBe(elsewhere);
      }
      answer = { ok: false, reason: "root=lib is no longer in this dispatch's read set; nothing ran" };
      expect(await show({ handle, lines: "1-1" }, options)).toBe(`${REFUSED}${handle}: root=lib is no longer in this dispatch's read set; nothing ran`);
      // Without a resolver any more (cross-repo not configured), a root handle names no repository this session can reach.
      expect(await show({ handle, lines: "1-1" }, ROLE)).toBe(elsewhere);
      expect(gitSpawns()).toEqual([]);
    } finally {
      rmSync(lib, RM);
    }
  }, 60_000);

  it("an expansion shows its path as the summary does, with the repository's core.quotePath", async () => {
    filler("old"); write("src/ação.ts", lines("old", 5));
    git("add", "-A"); git("commit", "-qm", "base");
    filler("new"); write("src/ação.ts", lines("new", 5));
    git("add", "-A"); git("commit", "-qm", "change");
    const escaped = "\"src/a\\303\\247\\303\\243o.ts\"";
    const handle = handleOf(await diff({ ref: "HEAD~1..HEAD" }), escaped);
    expect(await show({ handle, lines: "1-1" })).toContain(`[router_git] ${handle} new ${escaped} @ `);
    git("config", "core.quotePath", "false");
    const raw = await diff({ ref: "HEAD~1..HEAD" });
    expect(handleOf(raw, "src/ação.ts")).toBe(handle); // the same file version, shown unquoted
    expect(await show({ handle, lines: "1-1" })).toContain(`[router_git] ${handle} new src/ação.ts @ `);
  }, 60_000);
});
