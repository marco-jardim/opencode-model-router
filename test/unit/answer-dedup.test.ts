/**
 * #108 slice 4: dedup of identical repeated answers, with `force` (OpenCode v2 roles mode, role sessions only). The store
 * itself, then real git through router_git_* and real runs through router_run. A3: an identical repeat against an unchanged
 * repository is a short stub, `force: true` returns the full answer byte-identical to the first, any change the full new answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ANSWER_WINDOW_CALLS, canonicalArgs, DEDUP_MIN_BYTES, dedupeAnswer, disableAnswerDedup, forgetAnswer, forgetAnswers, forgetToolAnswers, gitUnchangedStub,
  MAX_ANSWERS, MAX_ANSWERS_PER_SESSION, noteToolCall, resetAnswerDedupForTests, RUN_UNCHANGED_NOTE, storedAnswerCount, withoutRunDuration, type AnswerKey,
} from "../../src/router/answer-dedup";
import { gitEnvironment, gitExecutable, gitTools, type GitRootResolver, type GitToolsOptions, type WorkRootAnswer } from "../../src/router/git-tools";
import { guardAfterCall, guardBeforeCall } from "../../src/guard/enforce";
import { createGuardStore } from "../../src/guard/store";
import type { RouterConfig } from "../../src/router/config";
import type { GuardProfile } from "../../src/router/guard-profile";
import type { RunConfig } from "../../src/router/roles";
import { routerRunTool, type RunRecord, type RunToolDeps } from "../../src/router/run-tools";

const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 } as const;
const SPAWN_TIMEOUT = 90_000;
const bytes = (text: string) => Buffer.byteLength(text);
/** Every session a test here may leave entries for (the store is process-wide). */
const used = new Set<string>();
afterEach(() => {
  vi.restoreAllMocks();
  for (const sessionID of used) forgetAnswers(sessionID);
  used.clear();
});

describe("answer-dedup store (#108 slice 4)", () => {
  const big = (tag: string) => `${tag}\n${"x".repeat(DEDUP_MIN_BYTES)}\n`;
  const key = (over: Partial<AnswerKey> = {}): AnswerKey => {
    const k = { sessionID: "dedup-unit", tool: "router_git_diff", via: { kind: "workRoot" }, root: "/r", args: { path: null }, ...over };
    used.add(k.sessionID);
    return k;
  };
  const stub = (n: number) => `STUB ${n}`;
  const give = (k: AnswerKey, answer: string, force = false) => dedupeAnswer(k, answer, { force, stub });

  it("identical → stub with the answer's byte length; force → the full answer, stored again; a change → the full new answer", () => {
    const k = key();
    const a = big("a");
    const b = big("b");
    expect(give(k, a)).toBe(a);
    expect(give(k, a)).toBe(`STUB ${bytes(a)}`);
    expect(give(k, a, true)).toBe(a);
    expect(give(k, a)).toBe(`STUB ${bytes(a)}`);
    expect(give(k, b)).toBe(b);
    expect(give(k, a)).toBe(a); // the previous identical call answered b
    expect(give(k, a)).toBe(`STUB ${bytes(a)}`);
    expect(storedAnswerCount("dedup-unit")).toBe(1); // the last answer per key only
  });

  it("the session, the tool, the way the repository was reached, the root and the arguments are all part of the key", () => {
    const a = big("a");
    give(key(), a);
    for (const other of [key({ sessionID: "dedup-unit-other" }), key({ tool: "router_git_status" }), key({ via: { kind: "root", value: "lib" } }),
      key({ root: "/q" }), key({ args: { path: "src" } })]) {
      expect(give(other, a)).toBe(a);
    }
    expect(give(key(), a)).toBe(`STUB ${bytes(a)}`);
  });

  it("answers of at most 512 bytes and error answers are never stubbed, and forget the key", () => {
    const k = key();
    const a = big("a");
    const small = "s".repeat(DEDUP_MIN_BYTES);
    expect(give(k, small)).toBe(small);
    expect(give(k, small)).toBe(small);
    give(k, a);
    expect(give(k, small)).toBe(small);
    expect(give(k, a)).toBe(a); // the previous identical call answered `small`
    for (const error of [`[router_git] error: ${"e".repeat(600)}`, `[router_run] error: refused: ${"e".repeat(600)}`]) {
      expect(give(k, error)).toBe(error);
      expect(give(k, error)).toBe(error);
      expect(give(k, a)).toBe(a);
      expect(give(k, a)).toBe(`STUB ${bytes(a)}`);
    }
    forgetAnswer(k);
    expect(give(k, a)).toBe(a);
  });

  it("router_run answers are compared without the duration of their status line", () => {
    expect(withoutRunDuration('[router_run] command "x": exit code: 0; duration 1.2 s\nout; duration 3 s\n'))
      .toBe('[router_run] command "x": exit code: 0\nout; duration 3 s\n');
    expect(withoutRunDuration('[router_run] package.json script "t": timed out after 5 ms, process tree killed; exit code: none; duration 0.0 s'))
      .toBe('[router_run] package.json script "t": timed out after 5 ms, process tree killed; exit code: none');
    expect(withoutRunDuration("no status line\n")).toBe("no status line\n");
    const k = key({ tool: "router_run" });
    const status = (s: string) => `[router_run] command "x": exit code: 0; duration ${s}\n${"o".repeat(600)}\n`;
    const options = (answer: string) => ({ force: false, stub: () => "STUB", compared: withoutRunDuration(answer) });
    expect(dedupeAnswer(k, status("1.0 s"), options(status("1.0 s")))).toBe(status("1.0 s"));
    expect(dedupeAnswer(k, status("2.5 s"), options(status("2.5 s")))).toBe("STUB");
  });

  it("at most 128 answers per session and 4096 overall, least recently used first; forgetAnswers clears one session", () => {
    const k = (sessionID: string, i: number) => key({ sessionID, args: { i } });
    for (let i = 0; i < MAX_ANSWERS_PER_SESSION; i++) give(k("dedup-cap", i), big(`a${i}`));
    expect(storedAnswerCount("dedup-cap")).toBe(128);
    expect(give(k("dedup-cap", 0), big("a0"))).toBe(`STUB ${bytes(big("a0"))}`); // 0 is now the most recently used
    give(k("dedup-cap", 128), big("a128")); // evicts 1, the least recently used
    expect(storedAnswerCount("dedup-cap")).toBe(128);
    expect(give(k("dedup-cap", 0), big("a0"))).toBe(`STUB ${bytes(big("a0"))}`);
    expect(give(k("dedup-cap", 1), big("a1"))).toBe(big("a1"));
    forgetAnswers("dedup-cap");
    expect(storedAnswerCount("dedup-cap")).toBe(0);
    expect(storedAnswerCount()).toBe(0);
    const sessions = MAX_ANSWERS / MAX_ANSWERS_PER_SESSION;
    for (let s = 0; s < sessions; s++) for (let i = 0; i < MAX_ANSWERS_PER_SESSION; i++) give(k(`dedup-cap-${s}`, i), big(`${s}-${i}`));
    expect(storedAnswerCount()).toBe(4096);
    give(k("dedup-cap-new", 0), big("new"));
    expect(storedAnswerCount()).toBe(4096);
    expect(storedAnswerCount("dedup-cap-0")).toBe(127); // the oldest entry overall went
    expect(give(k("dedup-cap-0", 0), big("0-0"))).toBe(big("0-0"));
    forgetAnswers(`dedup-cap-5`);
    expect(storedAnswerCount("dedup-cap-5")).toBe(0);
    expect(storedAnswerCount()).toBe(4096 - 128);
  });

  it("the stub texts", () => {
    expect(gitUnchangedStub("router_git_diff", 1834)).toBe("[router_git] unchanged: this router_git_diff call returns exactly the answer of your previous identical call in this session (1834 bytes). Pass force: true to get it again.");
    expect(RUN_UNCHANGED_NOTE).toBe("[router_run] unchanged: the output is exactly that of your previous identical run in this session. Pass force: true to see it again.");
  });

  it("F1 window: a stub only while fewer than 20 tool calls of the session completed since the full answer; a stub does not renew it", () => {
    expect(ANSWER_WINDOW_CALLS).toBe(20);
    const k = key();
    const a = big("a");
    const calls = (n: number, sessionID = "dedup-unit") => { for (let i = 0; i < n; i++) noteToolCall(sessionID); };
    give(k, a);
    calls(19);
    calls(50, "dedup-unit-elsewhere"); // another session's calls do not count (and it has no entries to count for)
    expect(storedAnswerCount("dedup-unit-elsewhere")).toBe(0);
    expect(give(k, a)).toBe(`STUB ${bytes(a)}`);
    calls(1); // 20 completed calls since the full answer
    expect(give(k, a)).toBe(a); // full again, and a new window
    calls(19);
    expect(give(k, a)).toBe(`STUB ${bytes(a)}`);
    calls(1);
    expect(give(k, a)).toBe(a);
  });

  it("F1 abort: an answer given after the call was aborted is never stored or stubbed, and forgets the key", () => {
    const k = key();
    const a = big("a");
    give(k, a);
    expect(dedupeAnswer(k, a, { force: false, stub, aborted: true })).toBe(a);
    expect(give(k, a)).toBe(a);
    expect(dedupeAnswer(k, a, { force: false, stub, aborted: false })).toBe(`STUB ${bytes(a)}`);
  });

  it("F2: once disabled, every answer is given in full and nothing is stored, for the whole process", () => {
    const k = key();
    const a = big("a");
    give(k, a);
    try {
      expect(disableAnswerDedup()).toBe(true);
      expect(disableAnswerDedup()).toBe(false); // log once
      expect(storedAnswerCount()).toBe(0);
      expect(give(k, a)).toBe(a);
      expect(give(k, a)).toBe(a);
      expect(storedAnswerCount()).toBe(0);
    } finally {
      resetAnswerDedupForTests();
    }
    give(k, a);
    expect(give(k, a)).toBe(`STUB ${bytes(a)}`);
  });

  it("F3: forgetToolAnswers drops one tool's entries of one session only", () => {
    const a = big("a");
    for (const k of [key(), key({ args: { path: "x" } }), key({ tool: "router_git_status" }), key({ sessionID: "dedup-unit-other" })]) give(k, a);
    forgetToolAnswers("dedup-unit", "router_git_diff");
    expect(storedAnswerCount("dedup-unit")).toBe(1);
    expect(give(key({ tool: "router_git_status" }), a)).toBe(`STUB ${bytes(a)}`);
    expect(give(key({ sessionID: "dedup-unit-other" }), a)).toBe(`STUB ${bytes(a)}`);
    expect(give(key(), a)).toBe(a);
  });

  it("F4: canonical arguments drop force and undefined values, fill defaults and sort keys at every depth", () => {
    expect(JSON.stringify(canonicalArgs({ ref: "HEAD~1", force: true, path: undefined, mode: "stat" }, { mode: "patch" })))
      .toBe('{"mode":"stat","ref":"HEAD~1"}');
    expect(JSON.stringify(canonicalArgs({}, { mode: "patch" }))).toBe(JSON.stringify(canonicalArgs({ mode: "patch", force: false }, { mode: "patch" })));
    expect(JSON.stringify(canonicalArgs({ z: { b: 1, a: [{ d: 2, c: 1 }] }, handle: "gd_0123456789", lines: "1-9" })))
      .toBe('{"handle":"gd_0123456789","lines":"1-9","z":{"a":[{"c":1,"d":2}],"b":1}}');
    expect(canonicalArgs({ script: "t", cwd: "D:\\w", args: ["b", "a"] }, { args: [] }, ["cwd"])).toEqual({ args: ["b", "a"], script: "t" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// router_git_* (real git)
// ---------------------------------------------------------------------------------------------------------------------------

const INHERITED_ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"] as const;
const SESSION = "dedup-child";
let root: string;
let outside: string;
let savedEnv: Partial<Record<typeof INHERITED_ENV[number], string>>;

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync(gitExecutable(), ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd, env: gitEnvironment(), encoding: "utf8" });
}
function init(dir: string): void {
  gitIn(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@example.invalid"], ["user.name", "t"], ["commit.gpgsign", "false"], ["gc.auto", "0"], ["core.autocrlf", "false"]] as const) {
    gitIn(dir, "config", k, v);
  }
}
function write(path: string, text: string, base = root) {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), text);
}
function commit(message: string, base = root) { gitIn(base, "add", "-A"); gitIn(base, "commit", "-qm", message); }
const lines = (prefix: string, count: number) => `${Array.from({ length: count }, (_, i) => `${prefix} line ${i} ${"x".repeat(24)}`).join("\n")}\n`;
/** Twenty-five untracked files with long names: a status listing well above 512 bytes. */
function untracked(prefix: string, base = root) {
  for (let i = 0; i < 25; i++) write(`${prefix}-untracked-file-${String(i).padStart(2, "0")}-with-a-long-name.txt`, "u\n", base);
}

type Execute = (args: unknown, context: unknown) => Promise<string>;
const context = (sessionID: string, directory = root) => ({ sessionID, messageID: "m", agent: "explorer", directory, worktree: directory,
  abort: new AbortController().signal, metadata: () => undefined, ask: async () => undefined });
/** OpenCode v2 roles mode at start, for a role session bound to `root`. */
const ROLE: GitToolsOptions = { resolveWorkRoot: (): WorkRootAnswer => ({ role: true, root }), summarizeDiffs: true, dedupe: true };
function call(name: string, args: Record<string, unknown> = {}, options: GitToolsOptions = ROLE, sessionID = SESSION): Promise<string> {
  used.add(sessionID);
  return (gitTools(options)[name]!.execute as unknown as Execute)(args, context(sessionID));
}
const unchanged = (tool: string, answer: string) =>
  `[router_git] unchanged: this ${tool} call returns exactly the answer of your previous identical call in this session (${bytes(answer)} bytes). Pass force: true to get it again.`;

describe("router_git_* dedup (real git, #108 slice 4)", () => {
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "router-dedup-")));
    outside = realpathSync.native(mkdtempSync(join(tmpdir(), "router-dedup-outside-")));
    savedEnv = {};
    for (const name of INHERITED_ENV) if (process.env[name] !== undefined) savedEnv[name] = process.env[name];
    writeFileSync(join(outside, "empty.gitconfig"), "");
    process.env.GIT_CONFIG_GLOBAL = join(outside, "empty.gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    delete process.env.GIT_CONFIG_SYSTEM;
    init(root);
    write("README.md", "readme\n");
    write("src/a.ts", lines("old", 30));
    commit("init");
  });
  afterEach(() => {
    for (const name of INHERITED_ENV) {
      const value = savedEnv[name];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, RM);
    rmSync(outside, RM);
  });

  it("A3 router_git_diff: identical → stub; force → byte-identical; defaults filled; a working-tree edit with equal counts → full", async () => {
    write("src/a.ts", lines("new", 30));
    const first = await call("router_git_diff");
    expect(bytes(first)).toBeGreaterThan(DEDUP_MIN_BYTES);
    expect(first).toContain("+new line 0");
    const second = await call("router_git_diff");
    expect(second).toBe(unchanged("router_git_diff", first));
    expect(bytes(second)).toBeLessThan(256);
    expect(await call("router_git_diff", { force: true })).toBe(first);
    expect(await call("router_git_diff", { mode: "patch" })).toBe(second); // mode ?? "patch": the same call
    expect(await call("router_git_diff", { force: false })).toBe(second);
    // The same counts (+30 -30), other content: the full new answer, then a stub for it.
    write("src/a.ts", lines("NEW", 30));
    const third = await call("router_git_diff");
    expect(third).not.toBe(first);
    expect(third).toContain("+NEW line 0");
    expect(await call("router_git_diff")).toBe(unchanged("router_git_diff", third));
    // Back to the first content: compared with the last answer, so full again.
    write("src/a.ts", lines("new", 30));
    expect(await call("router_git_diff")).toBe(first);
  }, 60_000);

  it("status, show and log: identical → stub, force → full, defaults filled; a commit changes them", async () => {
    untracked("st");
    const status = await call("router_git_status");
    expect(bytes(status)).toBeGreaterThan(DEDUP_MIN_BYTES);
    expect(await call("router_git_status")).toBe(unchanged("router_git_status", status));
    expect(await call("router_git_status", { force: true })).toBe(status);
    const show = await call("router_git_show");
    expect(show).toContain("+old line 0");
    expect(await call("router_git_show")).toBe(unchanged("router_git_show", show));
    expect(await call("router_git_show", { ref: "HEAD" })).toBe(unchanged("router_git_show", show)); // ref ?? "HEAD"
    expect(await call("router_git_show", { force: true })).toBe(show);
    const log = await call("router_git_log");
    expect(await call("router_git_log")).toBe(unchanged("router_git_log", log));
    expect(await call("router_git_log", { limit: 20 })).toBe(unchanged("router_git_log", log)); // limit ?? 20
    expect(await call("router_git_log", { limit: 1 })).toBe(log); // another call (one commit only here)
    expect(await call("router_git_log", { force: true })).toBe(log);
    write("src/b.ts", lines("b", 30));
    gitIn(root, "add", "--", "src/b.ts");
    gitIn(root, "commit", "-qm", "second");
    const show2 = await call("router_git_show");
    expect(show2).not.toBe(show);
    expect(show2).toContain("+b line 0");
    expect(await call("router_git_log")).not.toMatch(/unchanged/);
    // The commit left the untracked listing as it was: still the same answer.
    expect(await call("router_git_status")).toBe(unchanged("router_git_status", status));
    write("late.txt", "late\n");
    const status2 = await call("router_git_status");
    expect(status2).toContain("late.txt");
    expect(await call("router_git_status")).toBe(unchanged("router_git_status", status2));
  }, 60_000);

  it("answers of at most 512 bytes and errors are never stubbed; blame and ls_files take no force and are never deduplicated", async () => {
    write("README.md", "readme two\n");
    const small = await call("router_git_diff", { path: "README.md" });
    expect(bytes(small)).toBeLessThanOrEqual(DEDUP_MIN_BYTES);
    expect(await call("router_git_diff", { path: "README.md" })).toBe(small);
    const error = await call("router_git_show", { ref: "no-such-ref" });
    expect(error).toMatch(/^\[router_git\] error: /);
    expect(await call("router_git_show", { ref: "no-such-ref" })).toBe(error);
    expect(await call("router_git_diff", { force: "yes" })).toBe("[router_git] error: force must be true or false");
    for (const name of ["router_git_blame", "router_git_ls_files"]) {
      expect(await call(name, { path: "README.md", force: true })).toMatch(/^\[router_git\] error: /);
    }
    untracked("ls");
    commit("tracked");
    const listing = await call("router_git_ls_files");
    expect(bytes(listing)).toBeGreaterThan(DEDUP_MIN_BYTES);
    expect(await call("router_git_ls_files")).toBe(listing);
    const blame = await call("router_git_blame", { path: "src/a.ts" });
    expect(bytes(blame)).toBeGreaterThan(DEDUP_MIN_BYTES);
    expect(await call("router_git_blame", { path: "src/a.ts" })).toBe(blame);
  }, 60_000);

  it("role sessions only: another session gets its own first answer; a non-role session and tools without dedupe never get a stub", async () => {
    write("src/a.ts", lines("new", 30));
    const first = await call("router_git_diff");
    expect(await call("router_git_diff", {}, ROLE, "dedup-other")).toBe(first);
    expect(await call("router_git_diff", {}, ROLE, "dedup-other")).toBe(unchanged("router_git_diff", first));
    // A non-role session in roles mode: force is accepted and ignored, every answer is full.
    const plain: GitToolsOptions = { ...ROLE, resolveWorkRoot: () => ({ role: false }) };
    const own = await call("router_git_diff", {}, plain, "dedup-plain");
    expect(bytes(own)).toBeGreaterThan(DEDUP_MIN_BYTES);
    expect(await call("router_git_diff", {}, plain, "dedup-plain")).toBe(own);
    expect(await call("router_git_diff", { force: true }, plain, "dedup-plain")).toBe(own);
    expect(storedAnswerCount("dedup-plain")).toBe(0);
    // Without dedupe (tiers mode, OpenCode v1): repeats are full and force is refused by the strict parse.
    for (const options of [{ resolveWorkRoot: ROLE.resolveWorkRoot, summarizeDiffs: true }, {}] as GitToolsOptions[]) {
      const answer = await call("router_git_diff", {}, options, "dedup-off");
      expect(bytes(answer)).toBeGreaterThan(DEDUP_MIN_BYTES);
      expect(await call("router_git_diff", {}, options, "dedup-off")).toBe(answer);
      expect(await call("router_git_diff", { force: true }, options, "dedup-off")).toMatch(/^\[router_git\] error: /);
    }
    expect(storedAnswerCount("dedup-off")).toBe(0);
  }, 60_000);

  it("root: the other repository's answers are keyed apart from the work root's; identical → stub, force → full, a change → full", async () => {
    const target = realpathSync.native(mkdtempSync(join(tmpdir(), "router-dedup-target-")));
    try {
      init(target);
      write("lib.txt", "lib\n", target);
      commit("lib", target);
      untracked("lib", target);
      untracked("work");
      const provenance = `[router: read from lib (main) at ${target} — read-only in this dispatch]`;
      const resolveRoot: GitRootResolver = async () => ({ ok: true, inWorkRoot: false, root: target, repository: target, name: "lib", branch: "main", workRoot: root, provenance });
      const options: GitToolsOptions = { ...ROLE, resolveRoot };
      const first = await call("router_git_status", { root: "lib" }, options);
      expect(first.startsWith(`${provenance}\n`)).toBe(true);
      expect(first).toContain("lib-untracked-file-00");
      expect(await call("router_git_status", { root: "lib" }, options)).toBe(unchanged("router_git_status", first));
      expect(await call("router_git_status", { root: "lib", force: true }, options)).toBe(first);
      const own = await call("router_git_status", {}, options);
      expect(own).toContain("work-untracked-file-00");
      expect(await call("router_git_status", {}, options)).toBe(unchanged("router_git_status", own));
      write("lib-late.txt", "late\n", target);
      const changed = await call("router_git_status", { root: "lib" }, options);
      expect(changed).toContain("lib-late.txt");
      expect(await call("router_git_status", { root: "lib" }, options)).toBe(unchanged("router_git_status", changed));
      // F6: an error after root resolved (the target's .git is no longer its own directory) forgets that key, through done().
      renameSync(join(target, ".git"), join(target, ".git-away"));
      writeFileSync(join(target, ".git"), "gitdir: elsewhere\n");
      expect(await call("router_git_status", { root: "lib" }, options)).toMatch(/^\[router_git\] error: refused: root=lib: .* is not the repository's own git directory; nothing ran$/);
      rmSync(join(target, ".git"));
      renameSync(join(target, ".git-away"), join(target, ".git"));
      expect(await call("router_git_status", { root: "lib" }, options)).toBe(changed);
      expect(await call("router_git_status", {}, options)).toBe(unchanged("router_git_status", own)); // the work root's entry is another key
    } finally {
      rmSync(target, RM);
    }
  }, 60_000);

  it("F3: a refusal before the key is known (resolver error, no bound work root, root refused) forgets the session's entries of that tool", async () => {
    write("src/a.ts", lines("new", 30));
    untracked("st");
    let answer: () => WorkRootAnswer = () => ({ role: true, root });
    const options: GitToolsOptions = {
      ...ROLE, resolveWorkRoot: () => answer(), resolveRoot: async () => ({ ok: false, reason: "root=lib: not in this dispatch's read set" }),
    };
    const first = await call("router_git_diff", {}, options);
    const status = await call("router_git_status", {}, options);
    expect(await call("router_git_diff", {}, options)).toBe(unchanged("router_git_diff", first));
    // full → resolver error → identical → full
    answer = () => { throw new Error("binding lookup failed"); };
    expect(await call("router_git_diff", {}, options)).toBe("[router_git] error: binding lookup failed");
    answer = () => ({ role: true, root });
    expect(await call("router_git_diff", {}, options)).toBe(first);
    expect(await call("router_git_status", {}, options)).toBe(unchanged("router_git_status", status)); // another tool's entry stays
    // full → no bound work root → identical → full
    expect(await call("router_git_diff", {}, options)).toBe(unchanged("router_git_diff", first));
    answer = () => ({ role: true, root: null });
    expect(await call("router_git_diff", {}, options)).toBe("[router_git] error: refused: this role session has no bound work root (I9)");
    answer = () => ({ role: true, root });
    expect(await call("router_git_diff", {}, options)).toBe(first);
    // full → root refused by the resolver → identical → full
    expect(await call("router_git_diff", {}, options)).toBe(unchanged("router_git_diff", first));
    expect(await call("router_git_diff", { root: "lib" }, options)).toBe("[router_git] error: refused: root=lib: not in this dispatch's read set");
    expect(await call("router_git_diff", {}, options)).toBe(first);
  }, 60_000);

  describe("with slice 3's gd_ handles", () => {
    /** The roles options of index.ts: handles and dedup. */
    const HANDLES: GitToolsOptions = { ...ROLE, handles: true };
    /** A committed range whose summary carries handles: 17 rewritten fillers (above 8 KiB) and a 60-line src/a.ts. */
    function committedRange(): void {
      for (let i = 0; i < 17; i++) write(`fill/f${i}.ts`, lines(`old ${i}`, 12));
      write("src/a.ts", lines("old a", 60));
      commit("base");
      for (let i = 0; i < 17; i++) write(`fill/f${i}.ts`, lines(`new ${i}`, 12));
      write("src/a.ts", lines("new a", 60));
      commit("change");
    }
    /** src/a.ts's handle in the range's summary as `sessionID` lists it (a handle belongs to the session that listed it). */
    async function handleOfA(sessionID = SESSION): Promise<string> {
      const summary = await call("router_git_diff", { ref: "HEAD~1..HEAD" }, HANDLES, sessionID);
      const handle = /^src\/a\.ts \| \+60 -60 \| (gd_[0-9a-f]{10})$/m.exec(summary)?.[1];
      if (handle === undefined) throw new Error(`no handle in:\n${summary}`);
      return handle;
    }

    it("an expansion is keyed by handle, lines and side: identical → stub; force → byte-identical (not refused); any other → full", async () => {
      committedRange();
      const handle = await handleOfA();
      const first = await call("router_git_show", { handle, lines: "10-40" }, HANDLES);
      expect(first).toMatch(new RegExp(`^\\[router_git\\] ${handle} new src/a\\.ts @ [0-9a-f]{12}, lines 10-40 of 60\\n`));
      expect(bytes(first)).toBeGreaterThan(DEDUP_MIN_BYTES);
      expect(await call("router_git_show", { handle, lines: "10-40" }, HANDLES)).toBe(unchanged("router_git_show", first));
      expect(await call("router_git_show", { lines: "10-40", handle }, HANDLES)).toBe(unchanged("router_git_show", first)); // argument order
      expect(await call("router_git_show", { handle, lines: "10-40", force: true }, HANDLES)).toBe(first);
      const longer = await call("router_git_show", { handle, lines: "10-41" }, HANDLES);
      expect(longer).toContain("lines 10-41 of 60");
      const old = await call("router_git_show", { handle, lines: "10-40", side: "old" }, HANDLES);
      expect(old).toContain(`${handle} old src/a.ts`);
      expect(await call("router_git_show", { handle, lines: "10-40", side: "new" }, HANDLES)).toBe(first); // explicit default side: another call
      // A commit show is keyed apart from the expansions; a refused expansion is never stubbed.
      const commitShow = await call("router_git_show", {}, HANDLES);
      expect(commitShow).toMatch(/^commit [0-9a-f]{40}\n/);
      const unknown = await call("router_git_show", { handle: "gd_0000000000", lines: "1-5" }, HANDLES);
      expect(unknown).toMatch(/^\[router_git\] error: refused: unknown handle gd_0000000000 /);
      expect(await call("router_git_show", { handle: "gd_0000000000", lines: "1-5" }, HANDLES)).toBe(unknown);
      expect(await call("router_git_show", { handle, path: "src/a.ts", force: true }, HANDLES)).toMatch(/cannot be combined with ref, path or root/);
    }, 60_000);

    it("guards: the decision comes before the tool and the count after it, so a stub never hides either; force is one more read", async () => {
      committedRange();
      const tiers = { fast: { model: "p/f", description: "f", whenToUse: [] }, medium: { model: "p/m", description: "m", whenToUse: [] }, heavy: { model: "p/h", description: "h", whenToUse: [] } };
      const cfgOf = (mode: "enforced" | "advisory") =>
        ({ activePreset: "default", presets: { default: tiers }, rules: [], defaultTier: "medium", enforcement: { mode, guard: {} } }) as unknown as RouterConfig;
      const reader: GuardProfile = { kind: "reader", budget: 40, cumulative: 120 };
      const store = createGuardStore();
      /** One expansion through the guard hooks around the real tool, as index.ts runs them; undefined output: refused before the tool. */
      const guarded = async (mode: "enforced" | "advisory", sessionID: string, args: Record<string, unknown>) => {
        const cfg = cfgOf(mode);
        const before = guardBeforeCall({ cfg, tier: "medium", sessionID, tool: "router_git_show", toolArgs: args, store, env: {}, profile: reader });
        if (before.block) return { before, raw: undefined, output: undefined };
        const raw = await call("router_git_show", args, HANDLES, sessionID);
        const output = { output: raw as unknown };
        guardAfterCall({ cfg, tier: "medium", sessionID, tool: "router_git_show", toolArgs: args, output, store, profile: reader });
        return { before, raw, output: String(output.output) };
      };
      // advisory: the identical repeat runs, its answer is the stub, and the guard's flag rides on it.
      const advisory = "dedup-guard-advisory";
      let handle = await handleOfA(advisory);
      const full = await guarded("advisory", advisory, { handle, lines: "1-30" });
      expect(full.output).toContain(`${handle} new src/a.ts`);
      const repeat = await guarded("advisory", advisory, { handle, lines: "1-30" });
      expect(repeat.before).toMatchObject({ block: false, guard: "redundant_read" });
      expect(repeat.raw).toBe(unchanged("router_git_show", full.raw!));
      expect(repeat.output?.startsWith(repeat.raw!)).toBe(true);
      expect(repeat.output).toContain("[\u26a0 GUARD:redundant_read]");
      expect(store.get(advisory)?.readCount).toBe(2); // the stubbed expansion counted as a read too
      // enforced: the identical repeat is refused before the tool runs (no answer, no stub); force is one more read, once.
      const enforced = "dedup-guard-enforced";
      handle = await handleOfA(enforced);
      const first = await guarded("enforced", enforced, { handle, lines: "1-30" });
      expect(first.output).toContain(`${handle} new src/a.ts`);
      expect((await guarded("enforced", enforced, { handle, lines: "1-30" })).before).toMatchObject({ block: true, guard: "redundant_read" });
      const forced = await guarded("enforced", enforced, { handle, lines: "1-30", force: true });
      expect(forced.before.block).toBe(false);
      expect(forced.raw).toBe(first.raw); // the full answer again, byte for byte
      expect((await guarded("enforced", enforced, { handle, lines: "1-30", force: true })).before).toMatchObject({ block: true, guard: "redundant_read" });
      expect(store.get(enforced)?.readCount).toBe(2);
    }, 60_000);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// router_run (real runs of a node command)
// ---------------------------------------------------------------------------------------------------------------------------

describe("router_run dedup (#108 slice 4)", () => {
  let runRoot: string;
  let home: string;
  beforeEach(() => {
    runRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "router-dedup-run-")));
    home = realpathSync.native(mkdtempSync(join(tmpdir(), "router-dedup-run-home-")));
    // Prints 20 lines from state.txt ("<word> <exit code>") and exits with that code.
    writeFileSync(join(runRoot, "big.js"), [
      "const fs = require('fs');",
      "const [word, code] = fs.readFileSync('state.txt', 'utf8').trim().split(' ');",
      "for (let i = 0; i < 20; i++) console.log(`${word} line ${i} ${'x'.repeat(40)}`);",
      "process.exit(Number(code));",
    ].join("\n"));
  });
  afterEach(() => { for (const dir of [runRoot, home]) rmSync(dir, RM); });

  const config = (): RunConfig => ({ scripts: [], commands: { big: { argv: ["node", "big.js"] } }, timeoutMs: 60_000 });
  const testEnv = (): NodeJS.ProcessEnv => ({
    ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
  });
  /** The run's measured duration grows by 5 s: every `performance.now()` after the first (the run's start) is 5000 ms later. */
  function slowClock(): void {
    const real = performance.now.bind(performance);
    let calls = 0;
    vi.spyOn(performance, "now").mockImplementation(() => real() + (calls++ === 0 ? 0 : 5000));
  }
  function runTool(over: Partial<RunToolDeps> = {}, records: RunRecord[] = []) {
    const t = routerRunTool({ config, resolveWorkRoot: () => ({ role: true, root: runRoot }), recordRun: e => { records.push(e); }, env: testEnv(), dedupe: true, ...over });
    return (args: Record<string, unknown>, sessionID = SESSION) => {
      used.add(sessionID);
      return (t.execute as unknown as Execute)({ script: "big", cwd: runRoot, ...args }, context(sessionID, runRoot));
    };
  }
  const state = (text: string) => writeFileSync(join(runRoot, "state.txt"), text);
  const STATUS = /^\[router_run\] command "big": exit code: (\d+); duration \d+\.\d s$/;
  const statusOf = (answer: string) => answer.slice(0, answer.indexOf("\n"));

  it("a run that differs only in its duration → its status line, then the stub; it still runs and is recorded; force → full", async () => {
    state("alpha 0");
    const records: RunRecord[] = [];
    const run = runTool({}, records);
    const first = await run({});
    expect(statusOf(first)).toMatch(STATUS);
    expect(first).toContain("alpha line 19");
    expect(bytes(withoutRunDuration(first))).toBeGreaterThan(DEDUP_MIN_BYTES);
    slowClock();
    const second = await run({});
    vi.mocked(performance.now).mockRestore();
    expect(statusOf(second)).toMatch(STATUS);
    expect(Number(/duration (\d+\.\d) s$/.exec(statusOf(second))![1])).toBeGreaterThanOrEqual(5); // only the duration differs
    expect(statusOf(second)).not.toBe(statusOf(first));
    expect(second).toBe(`${statusOf(second)}\n${RUN_UNCHANGED_NOTE}\n`);
    expect(records.map(r => [r.sessionID, r.script, r.exitCode])).toEqual([[SESSION, "big", 0], [SESSION, "big", 0]]);
    const forced = await run({ force: true });
    expect(withoutRunDuration(forced)).toBe(withoutRunDuration(first));
    expect(records).toHaveLength(3);
    // Another session's identical run is its own first one.
    expect(withoutRunDuration(await run({}, "dedup-run-other"))).toBe(withoutRunDuration(first));
  }, SPAWN_TIMEOUT);

  it("a different exit code or output for the same call → the full answer", async () => {
    state("alpha 0");
    const run = runTool();
    const first = await run({});
    state("alpha 3");
    const failed = await run({});
    expect(STATUS.exec(statusOf(failed))?.[1]).toBe("3");
    expect(failed).toContain("alpha line 19");
    const again = await run({});
    expect(again).toBe(`${statusOf(again)}\n${RUN_UNCHANGED_NOTE}\n`);
    expect(STATUS.exec(statusOf(again))?.[1]).toBe("3");
    state("beta 3");
    const other = await run({});
    expect(other).toContain("beta line 0");
    state("alpha 0");
    expect(withoutRunDuration(await run({}))).toBe(withoutRunDuration(first));
  }, SPAWN_TIMEOUT);

  it("F3: full → a refusal before the key is known (resolver error) → identical → full", async () => {
    state("alpha 0");
    let fail = false;
    const run = runTool({ resolveWorkRoot: () => { if (fail) throw new Error("binding lookup failed"); return { role: true, root: runRoot }; } });
    const first = await run({});
    const second = await run({});
    expect(second).toBe(`${statusOf(second)}\n${RUN_UNCHANGED_NOTE}\n`);
    fail = true;
    expect(await run({})).toBe("[router_run] error: binding lookup failed");
    fail = false;
    const third = await run({});
    expect(third).not.toContain("unchanged");
    expect(withoutRunDuration(third)).toBe(withoutRunDuration(first));
  }, SPAWN_TIMEOUT);

  it("summary failures: an identical summary → the status line, then the stub; another failure → the full summary", async () => {
    // A stand-in `vitest` on npm's script PATH: it copies report.json to --outputFile and exits 1 (run-summary.test.ts pattern).
    writeFileSync(join(runRoot, "package.json"), JSON.stringify({ name: "probe", version: "1.0.0", private: true, scripts: { test: "vitest run" } }));
    const bin = join(runRoot, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(runRoot, "fake-vitest.js"), [
      "const fs = require('fs');",
      "const out = process.argv.slice(2).find(a => a.startsWith('--outputFile='));",
      "console.log('RUN v5 fake');",
      "if (out) fs.copyFileSync('report.json', out.slice('--outputFile='.length));",
      "process.exit(1);",
    ].join("\n"));
    writeFileSync(join(bin, "vitest.cmd"), "@node \"%~dp0\\..\\..\\fake-vitest.js\" %*\r\n");
    writeFileSync(join(bin, "vitest"), "#!/bin/sh\nexec node \"$(dirname \"$0\")/../../fake-vitest.js\" \"$@\"\n", { mode: 0o755 });
    const report = (titles: string[]) => JSON.stringify({
      numTotalTests: titles.length + 3, numPassedTests: 3, numFailedTests: titles.length, numPendingTests: 0, numTodoTests: 0,
      numTotalTestSuites: 2, numFailedTestSuites: 1,
      testResults: [{
        name: join(runRoot, "test", "a.test.ts"), status: "failed", message: "",
        assertionResults: titles.map(title => ({ status: "failed", title, ancestorTitles: ["suite"],
          failureMessages: [`AssertionError: expected ${title} to pass\n\n- Expected\n+ Received\n    at test/a.test.ts:3:7`] })),
      }],
    });
    writeFileSync(join(runRoot, "report.json"), report(["one", "two", "three", "four", "five", "six"]));
    const run = runTool({ config: () => ({ scripts: ["test"], commands: {}, timeoutMs: 60_000 }) });
    const first = await run({ script: "test", summary: "failures" });
    expect(first).toMatch(/^\[router_run\] package\.json script "test": exit code: 1; duration \d+\.\d s\n\[router_run\] vitest: 6 failed, 3 passed/);
    expect(bytes(withoutRunDuration(first))).toBeGreaterThan(DEDUP_MIN_BYTES);
    const second = await run({ script: "test", summary: "failures" });
    expect(second).toBe(`${statusOf(second)}\n${RUN_UNCHANGED_NOTE}\n`);
    expect(statusOf(second)).toMatch(/exit code: 1; duration/);
    expect(await run({ script: "test" })).not.toContain("unchanged"); // without summary: another call
    writeFileSync(join(runRoot, "report.json"), report(["one", "two", "three", "four", "five", "six", "seven"]));
    const third = await run({ script: "test", summary: "failures" });
    expect(third).toContain("vitest: 7 failed");
    expect(third).toContain("seven");
    expect(withoutRunDuration(await run({ script: "test", summary: "failures", force: true }))).toBe(withoutRunDuration(third));
  }, SPAWN_TIMEOUT);

  it("without dedupe, force is refused and repeated runs are full", async () => {
    state("alpha 0");
    const run = runTool({ dedupe: undefined });
    expect(await run({ force: true })).toMatch(/^\[router_run\] error: /);
    const a = await run({});
    const b = await run({});
    expect(withoutRunDuration(b)).toBe(withoutRunDuration(a));
    expect(b).not.toContain("unchanged");
    expect(storedAnswerCount(SESSION)).toBe(0);
  }, SPAWN_TIMEOUT);
});
