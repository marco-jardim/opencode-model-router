import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as childProcess from "node:child_process";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative } from "node:path";
import {
  dropPartialCredential, errorMessage, quoteGitPath, GIT_OPERATIONS, gitArgv, gitCandidates, gitEnvironment, gitExecutable, gitTools, hardeningArgs, inspectGit,
  linkedTrackedDirectories, numstatNames, parseInheritedConfig, PROTOCOL_HARDENING, repositoryDriverArgs, repositoryOnlyDriverArgs, runBoundedProcess,
  selectGitExecutable, stripUrlUserinfo, validatePath, validateRef, workRootReadArgs, driverListingEnvironment, collectRepositoryDriverArgs,
  DRIVER_SCOPE_ARGS, HOOK_SCOPE_ARGS, realGitExecutable, type DriverQuery, type GitInput, type GitInspectOptions, type GitOperation,
} from "../../src/router/git-tools";
import { sensitiveGitPathspecs, SENSITIVE_PATH_PATTERNS } from "../../src/router/sensitive-paths";
import { createGitRunner, withRepositoryDrivers } from "../../src/executor/git";
import { setTreeKillSnapshotForTests } from "../../src/verify/exec";
import { claimAsChild } from "../helpers/reused-parent";
import { removeDirWhenReleased, waitUntil } from "../helpers/remove-dir";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
// Pass-through: one test holds the include-target check (an async stat) past the listing's deadline.
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

const WIN = process.platform === "win32";
const INHERITED_ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"] as const;
let root: string;
let outside: string;
let savedEnv: Partial<Record<typeof INHERITED_ENV[number], string>>;

beforeEach(() => {
  vi.mocked(childProcess.spawn).mockReset();
  root = mkdtempSync(join(tmpdir(), "router-git-"));
  outside = mkdtempSync(join(tmpdir(), "router-git-outside-"));
  savedEnv = {};
  for (const name of INHERITED_ENV) if (process.env[name] !== undefined) savedEnv[name] = process.env[name];
  // System/global settings the tools inherit (G9) are isolated; G9 tests opt in.
  writeFileSync(join(outside, "empty.gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(outside, "empty.gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_SYSTEM;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const name of INHERITED_ENV) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  // Windows frees a directory only once the processes that had it as their cwd are really gone, which on a loaded runner can
  // outlast `rmSync`'s own ~2 s of retries (EBUSY/EPERM on rmdir, windows-latest): retry within a 20 s budget, name the path.
  await removeDirWhenReleased(root, { deadlineMs: 20_000 });
  await removeDirWhenReleased(outside, { deadlineMs: 20_000 });
}, 60_000);

const slash = (path: string) => path.replaceAll("\\", "/");
function gitIn(cwd: string, ...args: string[]): string {
  // Fixture writes must not leave detached maintenance racing the .git snapshots.
  // Command-line overrides also protect commits in tests that alter repository config.
  const run = (argv: string[]) => execFileSync(gitExecutable(), ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...argv],
    { cwd, env: gitEnvironment(), encoding: "utf8" });
  const output = run(args);
  if (args[0] === "init") {
    for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"], ["gc.autoDetach", "false"]] as const) {
      run(["config", key, value]);
    }
  }
  return output;
}
const git = (...args: string[]) => gitIn(root, ...args);
/** Plain git with no read-only hardening: the positive control for every vector. */
function plain(cwd: string, ...args: string[]): string {
  const env = gitEnvironment();
  for (const name of ["GIT_OPTIONAL_LOCKS", "GIT_PAGER", "PAGER", "GIT_ATTR_NOSYSTEM"]) delete env[name];
  try {
    return execFileSync(gitExecutable(), args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  } catch (error) {
    return `failed: ${String(error)}`;
  }
}
function repository(dir = root) {
  gitIn(dir, "init", "-q", "-b", "main");
  gitIn(dir, "config", "user.email", "test@example.invalid"); gitIn(dir, "config", "user.name", "Test");
  writeFileSync(join(dir, "file.txt"), "first\n");
  gitIn(dir, "add", "file.txt"); gitIn(dir, "commit", "-qm", "initial");
}
/** Content, size and mtime of every file under .git, plus the set of entries. */
function gitDirDigest(repo: string, readContents: (path: string) => Buffer = readFileSync): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { hash.update(`${relative(repo, path)}\0`); walk(path); continue; }
      try {
        const stats = statSync(path);
        const contents = readContents(path);
        // Hash only after both reads succeed, so a disappearing lock leaves no partial entry.
        hash.update(`${relative(repo, path)}\0${stats.size}:${stats.mtimeMs}\0`).update(contents);
      } catch (error) {
        if (entry.name.endsWith(".lock") && error instanceof Error && "code" in error && error.code === "ENOENT") continue;
        throw error;
      }
    }
  };
  walk(join(repo, ".git"));
  return hash.digest("hex");
}
/** Every tool call is wrapped in a .git hash check: inspection must never write. */
async function inspect(operation: GitOperation, input: GitInput = {}, at: { dir?: string; repo?: string; options?: GitInspectOptions } = {}): Promise<string> {
  const repo = at.repo ?? root;
  const before = gitDirDigest(repo);
  try {
    return await inspectGit(operation, input, at.dir ?? root, undefined, at.options);
  } finally {
    expect(gitDirDigest(repo), `${operation} ${JSON.stringify(input)} changed .git`).toBe(before);
  }
}
const markerCommand = (marker: string) => `: > '${slash(marker)}'`;
function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return slash(path);
}
function isZombieProcStat(stat: string): boolean {
  // /proc's comm field is parenthesized and may itself contain spaces or parentheses.
  return /^\s+Z(?:\s|$)/.test(stat.slice(stat.lastIndexOf(")") + 1));
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (process.platform === "linux") {
    try {
      // kill(pid, 0) succeeds for zombies; CI container init may reap them much later.
      return !isZombieProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch (error) {
      // It may have been reaped between kill(0) and readFile. Other errors do not prove death.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    }
  }
  return true;
}
const OLD = new Date(Date.now() - 86_400_000);
/** Real Git LFS on this machine (`git lfs version` succeeds); the test that needs it is skipped otherwise. */
const HAS_GIT_LFS = (() => {
  try {
    execFileSync(gitExecutable(), ["lfs", "version"], { env: gitEnvironment(), stdio: "ignore", timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
})();

/** On Windows with a Git for Windows redirector selected: the git.exe it starts (the executor's runner uses it); else undefined. */
const REAL_GIT_EXE = (() => {
  if (!WIN) return undefined;
  const selected = gitExecutable();
  const real = realGitExecutable(selected, []);
  return real === selected ? undefined : real;
})();

/** Deterministic transport faults without executing a replacement Git binary. */
function fakeGit(reply: (args: readonly string[]) => { code?: number; stdout?: string | Buffer; stderr?: string }) {
  return vi.mocked(childProcess.spawn).mockImplementation((_executable, args) => {
    const child = Object.assign(new childProcess.ChildProcess(), { pid: undefined, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
    const result = reply(Array.isArray(args) ? args : []);
    queueMicrotask(() => {
      if (result.stdout) child.stdout.emit("data", Buffer.from(result.stdout));
      if (result.stderr) child.stderr.emit("data", Buffer.from(result.stderr));
      child.emit("exit", result.code ?? 0);
      child.emit("close", result.code ?? 0);
    });
    return child;
  });
}

function metadataReply(args: readonly string[]) {
  if (args.includes("--show-toplevel")) return { stdout: `${root}\n` };
  if (args.includes("config")) return { code: 1 };
  return { stdout: "" };
}

describe("shell-free git inspection", () => {
  it("recognizes Linux zombies without confusing the process name with the state", () => {
    expect(isZombieProcStat("123 (node) Z 1 123 123 0")).toBe(true);
    expect(isZombieProcStat("123 (worker (nested) name)) Z 1 123 123 0")).toBe(true);
    expect(isZombieProcStat("123 (worker Z) S 1 123 123 0")).toBe(false);
    expect(isZombieProcStat("123 (node) R 1 123 123 0")).toBe(false);
  });
  it("disables maintenance in every initialized fixture and preserves plain Git output", async () => {
    repository();
    gitIn(outside, "init", "-q", "-b", "main");
    for (const dir of [root, outside]) {
      for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"], ["gc.autoDetach", "false"]] as const) {
        expect(plain(dir, "config", "--get", key).trim()).toBe(value);
      }
    }
    writeFileSync(join(root, "file.txt"), "changed\n");
    expect(await inspect("status")).toBe(plain(root, "--no-optional-locks", "status", "--porcelain=v1"));
    expect(await inspect("diff")).toBe(plain(root, "diff"));
  }, 30_000);
  it("tolerates only vanished lock files in .git snapshots, never missing or changed real files", () => {
    repository();
    const baseline = gitDirDigest(root);
    const lock = join(root, ".git", "maintenance.lock");
    writeFileSync(lock, "temporary lock");
    expect(gitDirDigest(root)).not.toBe(baseline); // Existing locks are still included.
    const removeBeforeReading = (target: string) => (path: string) => {
      if (path === target) rmSync(path);
      return readFileSync(path);
    };
    expect(gitDirDigest(root, removeBeforeReading(lock))).toBe(baseline);
    const real = join(root, ".git", "fixture-data");
    writeFileSync(real, "real data");
    const before = gitDirDigest(root);
    writeFileSync(real, "different real data");
    expect(gitDirDigest(root)).not.toBe(before);
    expect(() => gitDirDigest(root, removeBeforeReading(real))).toThrow(/ENOENT/);
  });
  it.each(["-o", "--output=x", "a b", "a;b", "a|b", "$(whoami)", "`whoami`", "x".repeat(201), ""])("rejects ref %s", ref => {
    expect(() => validateRef(ref)).toThrow();
  });
  it.each(["-o", "--output=x", "../secret", "a/../../secret", "a\\..\\secret", "/outside", "C:\\outside", "\\\\host\\share", "x".repeat(4097), "", "file.txt::$DATA", "C:foo"])("rejects path %s", path => {
    expect(() => validatePath(root, path)).toThrow();
  });
  it("accepts refs, ranges and literal relative paths; rejects invalid limits and modes", () => {
    expect(validateRef("HEAD~2..origin/main")).toBe("HEAD~2..origin/main");
    expect(validatePath(root, "folder/file name.ts")).toBe("folder/file name.ts");
    for (const limit of [0, -1, 51, 1.5, NaN]) expect(() => gitArgv("log", { limit }, root)).toThrow();
    expect(() => gitTools().router_git_diff!.args.mode?.parse("--output=x")).toThrow();
    expect(() => gitArgv("blame", {}, root)).toThrow("requires path");
  });
  it("rejects escaping directory symlinks/junctions and absolute paths inside the repo too", () => {
    symlinkSync(outside, join(root, "escape"), WIN ? "junction" : "dir");
    expect(() => validatePath(root, "escape/new.txt")).toThrow("escapes");
    expect(() => validatePath(root, join(root, "file.txt"))).toThrow("relative path");
  });
  it("rejects paths through a link even when it points inside the repository (G5)", () => {
    repository();
    symlinkSync(join(root, ".git"), join(root, "gitlink"), WIN ? "junction" : "dir");
    expect(() => validatePath(root, "gitlink/config")).toThrow("junction");
    expect(() => validatePath(root, "gitlink")).toThrow("junction");
    expect(validatePath(root, "file.txt")).toBe("file.txt");
  });
  it.each(["CON", "nul", "aux.txt", "COM1", "lpt9.log", "CONIN$", "conout$.x", "con/x", "dir/PRN", "COM\u00b9", "file.txt.", "file.txt ", "dir./x", "a\u00a0b", "x\u202e", "\u2066x", "x\u200f"])(
    "rejects Windows-unsafe path %j on win32 (G13)", path => {
      expect(() => validatePath(root, path, "win32")).toThrow("Invalid git path");
    });
  it("accepts names that only resemble Windows device names (G13)", () => {
    for (const path of ["CONFIG.md", "console/x.ts", "auxiliary.txt", "com10.txt", "lpt.txt", ".env.example", "./file.txt"]) {
      expect(validatePath(root, path, "win32")).toBe(path);
    }
    expect(validatePath(root, "CON", "linux")).toBe("CON");
  });
  it.each(GIT_OPERATIONS)("hardens %s argv and environment", operation => {
    const args = gitArgv(operation, { path: "file.txt" }, root);
    expect(args.slice(0, hardeningArgs().length)).toEqual(hardeningArgs());
    for (const flag of ["--no-optional-locks", "--no-pager", "core.pager=cat", "core.fsmonitor=false", "diff.external=", "protocol.allow=never",
      "log.showSignature=false", "gpg.program=", "gpg.ssh.program=", "gpg.ssh.defaultKeyCommand=", "diff.autoRefreshIndex=false", "core.splitIndex=false", "index.threads=1",
      "gc.auto=0", "maintenance.auto=false",
      // Phase 4 QA (m5): every transport refused on the command line, so a repository's protocol.<name>.allow cannot re-enable one.
      "protocol.ext.allow=never", "protocol.file.allow=never", "protocol.ssh.allow=never", "protocol.git.allow=never",
      "protocol.http.allow=never", "protocol.https.allow=never"]) expect(args).toContain(flag);
    // Each refusal is a `-c` value.
    for (const name of ["ext", "file", "ssh", "git", "http", "https"]) {
      expect(args[args.indexOf(`protocol.${name}.allow=never`) - 1]).toBe("-c");
    }
    expect(args.some(a => a.startsWith("core.hooksPath="))).toBe(true);
    if (["diff", "show", "log"].includes(operation)) {
      expect(args).toContain("--no-ext-diff"); expect(args).toContain("--no-textconv");
    }
    if (["show", "log"].includes(operation)) expect(args).toContain("--no-show-signature");
    if (operation === "blame") {
      expect(args).toContain("--no-ignore-revs-file");
      expect(args.slice(-2)).toEqual(["--", "file.txt"]);
    } else {
      expect(args.slice(args.indexOf("--"))).toEqual(["--", ":(literal)file.txt",
        ...(["show", "diff", "log"].includes(operation) ? sensitiveGitPathspecs() : [])]);
    }
    expect(gitArgv(operation, { path: "file.txt" }, root, { config: ["-c", "x.y=z"], exclude: ["linked"] }).join(" "))
      .toMatch(operation === "blame" ? /x\.y=z.* -- file\.txt$/ : /x\.y=z.* -- :\(literal\)file\.txt .*:\(exclude,literal\)linked$/);
    expect(gitEnvironment()).toMatchObject({ GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat" });
  });
  it("withholds committed sensitive content from patch tools and refuses explicit paths/blob refs (G8)", async () => {
    repository();
    mkdirSync(join(root, "nested")); mkdirSync(join(root, ".aws"));
    const secrets = [".env", "id_rsa", "nested/cert.pem", ".aws/credentials", ".env.e", ".env.exampl", ".env.example2",
      ...SENSITIVE_PATH_PATTERNS.map(pattern => `nested/${pattern.replaceAll("*", "fixture")}`)];
    for (const path of secrets) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "SECRET_G8_ORIGINAL\n");
    }
    writeFileSync(join(root, ".env.example"), "PUBLIC_EXAMPLE\n");
    writeFileSync(join(root, "file.txt"), "PUBLIC_ORDINARY\n");
    git("add", "."); git("commit", "-qm", "fixture");
    const blob = git("rev-parse", "HEAD:.env").trim();
    expect(git("show", "HEAD:.env")).toContain("SECRET_G8_ORIGINAL");
    for (const path of secrets) writeFileSync(join(root, path), "SECRET_G8_MODIFIED\n");
    writeFileSync(join(root, "file.txt"), "PUBLIC_CHANGED\n");
    for (const operation of ["show", "diff", "log"] as const) {
      const output = await inspect(operation);
      expect(output, operation).not.toContain("SECRET_G8");
      expect(output, operation).toContain("PUBLIC_");
      if (operation !== "diff") expect(output).toContain("PUBLIC_EXAMPLE");
    }
    expect(await inspect("blame", { path: "file.txt" })).toContain("PUBLIC_CHANGED");
    for (const operation of ["show", "diff", "log", "blame"] as const) {
      for (const path of [...secrets, ".aws/./credentials"]) await expect(inspect(operation, { path })).rejects.toThrow("use read");
    }
    for (const ref of ["HEAD:.env", ":0:.env", blob]) await expect(inspect("show", { ref })).rejects.toThrow("use read");
    if (WIN) {
      writeFileSync(join(root, "UPPER.PEM"), "SECRET_G8_UPPER\n");
      git("add", "UPPER.PEM"); git("commit", "-qm", "uppercase");
      expect(await inspect("show")).not.toContain("SECRET_G8");
    }
  }, 30_000);
  it("preserves in-tree text/eol/binary attributes without running drivers (R2-1)", async () => {
    repository(); git("config", "core.autocrlf", "false");
    writeFileSync(join(root, ".gitattributes"), "* text=auto\n*.bat text eol=crlf\n*.bin binary\npackage-lock.json -diff\n");
    for (const name of ["a.bat", "b.txt", "x.bin", "package-lock.json"]) writeFileSync(join(root, name), "one\ntwo\n");
    git("add", "-A"); git("commit", "-qm", "attributes");
    rmSync(join(root, "a.bat")); git("checkout", "--", "a.bat");
    expect(readFileSync(join(root, "a.bat"), "utf8")).toContain("\r\n");
    for (const name of ["a.bat", "b.txt"]) {
      utimesSync(join(root, name), OLD, OLD);
      expect(await inspect("blame", { path: name })).toBe(plain(root, "blame", "--", name));
    }
    expect(await inspect("status")).toBe(plain(root, "--no-optional-locks", "status", "--porcelain=v1"));
    for (const name of ["x.bin", "package-lock.json"]) writeFileSync(join(root, name), "changed\n");
    expect((await inspect("diff")).split("[router_git stderr]\n")[0]).toBe(plain(root, "diff"));
    expect(await inspect("diff")).toContain("Binary files");
  }, 30_000);
  it("retains sensitive-only history and annotated tag messages, rejecting non-commit targets and show ranges (R2-2/4)", async () => {
    repository();
    writeFileSync(join(root, "app.ts"), "a\n"); git("add", "app.ts"); git("commit", "-qm", "A");
    writeFileSync(join(root, ".env"), "SECRET_ONLY\n"); git("add", ".env"); git("commit", "-qm", "B");
    writeFileSync(join(root, "app.ts"), "c\n"); git("commit", "-qam", "C");
    const log = await inspect("log", { limit: 3 });
    expect([...log.matchAll(/^    (.+)$/gm)].map(match => match[1])).toEqual(["C", "B", "A"]);
    expect(log).toContain("changes to sensitive files withheld");
    expect(log).not.toContain("SECRET_ONLY");
    expect(await inspect("show", { ref: "HEAD~1" })).toContain("changes to sensitive files withheld");
    git("tag", "-a", "v1", "-m", "release notes");
    expect(await inspect("show", { ref: "v1" })).toContain("release notes");
    git("tag", "-a", "blob-tag", git("rev-parse", "HEAD:app.ts").trim(), "-m", "not a commit");
    for (const ref of ["blob-tag", "HEAD^{tree}", "missing"]) await expect(inspect("show", { ref })).rejects.toThrow("use read");
    await expect(inspect("show", { ref: "HEAD~2..HEAD" })).rejects.toThrow("not ranges");
    git("commit", "--allow-empty", "-qm", "empty");
    expect(await inspect("show")).not.toContain("withheld");
  }, 30_000);

  it("keeps path-limited log subjects equal to plain Git despite unrelated sensitive-only commits (R3-1)", async () => {
    repository();
    for (const [subject, path] of [["A", "app.ts"], ["B", "other.ts"], ["C", "app.ts"], ["D", ".env"], ["E", "app.ts"]] as const) {
      writeFileSync(join(root, path), `${subject}\n`);
      git("add", "--", path); git("commit", "-qm", subject);
    }
    for (const path of ["app.ts", "other.ts"]) {
      for (const limit of [1, 20]) {
        const output = await inspect("log", { path, limit });
        const subjects = [...output.matchAll(/^    (.+)$/gm)].map(match => match[1]);
        expect(subjects).toEqual(plain(root, "log", `--max-count=${limit}`, "--format=%s", "--", path).trim().split("\n"));
        expect(output).not.toContain("withheld");
      }
    }
  }, 30_000);

  describe("marker matrix: repository-configured programs never run (G1, G2, G14)", () => {
    /** Two commits, a signed tip, .gitattributes naming every driver, stale worktree changes. */
    function vectorRepository() {
      repository();
      writeFileSync(join(root, "b.dat"), "data one\n");
      writeFileSync(join(root, ".gitattributes"), "*.txt filter=evil diff=evil\n*.dat filter=proc diff=evcmd\n");
      git("add", "-A"); git("commit", "-qm", "attributes");
      const tree = git("rev-parse", "HEAD^{tree}").trim();
      const parent = git("rev-parse", "HEAD").trim();
      const body = `tree ${tree}\nparent ${parent}\nauthor T <t@example.invalid> 1700000000 +0000\ncommitter T <t@example.invalid> 1700000000 +0000\n`
        + "gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEEAAAA\n -----END PGP SIGNATURE-----\n\nsigned\n";
      const signed = execFileSync(gitExecutable(), ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: root, env: gitEnvironment(), input: body, encoding: "utf8" }).trim();
      git("update-ref", "refs/heads/main", signed);
      writeFileSync(join(root, "file.txt"), "worktree change\n");
      writeFileSync(join(root, "b.dat"), "data two\n");
      for (const name of ["file.txt", "b.dat", ".gitattributes"]) utimesSync(join(root, name), OLD, OLD);
    }
    function includeFile(marker: string): string {
      const gpg = script(join(root, ".git", "include-gpg.sh"), `${markerCommand(marker)}\nexit 1`);
      const file = join(root, ".git", "included.config");
      writeFileSync(file, `[log]\n\tshowSignature = true\n[gpg]\n\tprogram = "${gpg}"\n[filter "evil"]\n\tclean = "${markerCommand(marker)}; cat"\n`);
      return slash(file);
    }
    const ran = (...commands: string[][]) => (marker: string) => { for (const command of commands) plain(root, ...command); return existsSync(marker); };
    const vectors: Array<{ name: string; setup: (marker: string) => void; control: (marker: string) => boolean }> = [
      { name: "fsmonitor hook", setup: m => git("config", "core.fsmonitor", script(join(root, ".git", "fsmonitor.sh"), markerCommand(m))), control: ran(["status", "--porcelain"]) },
      { name: "hooks", setup: m => {
        const hooks = join(root, ".git", "evilhooks"); mkdirSync(hooks);
        for (const hook of ["post-index-change", "reference-transaction", "post-checkout", "pre-auto-gc"]) script(join(hooks, hook), markerCommand(m));
        git("config", "core.hooksPath", slash(hooks));
      }, control: ran(["status", "--porcelain"]) },
      // A pager only runs on a terminal, so the control proves the configuration is live.
      { name: "pager", setup: m => {
        git("config", "core.pager", `${markerCommand(m)}; cat`);
        for (const command of ["log", "show", "diff", "blame", "status"]) git("config", `pager.${command}`, `${markerCommand(m)}; cat`);
      }, control: m => plain(root, "var", "GIT_PAGER").includes(basename(m)) },
      { name: "external diff", setup: m => git("config", "diff.external", `${markerCommand(m)}; true`), control: ran(["diff"]) },
      { name: "textconv", setup: m => git("config", "diff.evil.textconv", `${markerCommand(m)}; cat`), control: ran(["diff"]) },
      { name: "diff driver command", setup: m => git("config", "diff.evcmd.command", `${markerCommand(m)}; true`), control: ran(["diff"]) },
      { name: "filter clean", setup: m => git("config", "filter.evil.clean", `${markerCommand(m)}; cat`), control: ran(["diff"]) },
      { name: "filter process", setup: m => { git("config", "filter.proc.process", markerCommand(m)); git("config", "filter.proc.required", "false"); }, control: ran(["diff"]) },
      { name: "filter smudge", setup: m => git("config", "filter.evil.smudge", `${markerCommand(m)}; cat`), control: ran(["cat-file", "--filters", "HEAD:file.txt"]) },
      // Both worktree and .git/info/attributes stay active; driver blanking stops these.
      { name: "filter clean via .git/info/attributes", setup: m => {
        mkdirSync(join(root, ".git", "info"), { recursive: true });
        writeFileSync(join(root, ".git", "info", "attributes"), "*.txt filter=infof diff=infod\n");
        git("config", "filter.infof.clean", `${markerCommand(m)}; cat`);
        git("config", "diff.infod.textconv", `${markerCommand(m)}; cat`);
      }, control: ran(["diff"]) },
      { name: "gpg.program via log.showSignature", setup: m => {
        git("config", "log.showSignature", "true");
        git("config", "gpg.program", script(join(root, ".git", "gpg.sh"), `${markerCommand(m)}\nexit 1`));
      }, control: ran(["log", "-1"]) },
      { name: "includeIf onbranch", setup: m => git("config", "includeIf.onbranch:main.path", includeFile(m)), control: ran(["log", "-1"], ["diff"]) },
      { name: "includeIf gitdir", setup: m => git("config", `includeIf.gitdir/i:**/${basename(root)}/.git.path`, includeFile(m)), control: ran(["log", "-1"], ["diff"]) },
      { name: "include.path", setup: m => git("config", "include.path", includeFile(m)), control: ran(["log", "-1"], ["diff"]) },
    ];
    const operations: Array<[GitOperation, GitInput]> = [
      ["status", {}], ["log", { limit: 3 }], ["diff", {}], ["diff", { mode: "stat" }], ["diff", { ref: "HEAD~1" }],
      ["show", {}], ["blame", { path: "file.txt" }], ["blame", { path: "b.dat" }], ["ls_files", {}],
    ];
    it.each(vectors)("$name: no marker from any tool, marker from plain git", async ({ setup, control }) => {
      vectorRepository();
      const marker = join(outside, "EXECUTED");
      setup(marker);
      for (const [operation, input] of operations) await inspect(operation, input);
      expect(existsSync(marker)).toBe(false);
      expect(control(marker)).toBe(true);
    }, 90_000);
  });

  it("status leaves a stale index's hash and mtime unchanged", async () => {
    repository();
    utimesSync(join(root, "file.txt"), new Date(0), new Date(0));
    const index = join(root, ".git", "index");
    const digest = () => createHash("sha256").update(readFileSync(index)).digest("hex");
    const before = { hash: digest(), mtime: statSync(index).mtimeMs };
    expect(await inspect("status")).toBe("");
    expect({ hash: digest(), mtime: statSync(index).mtimeMs }).toEqual(before);
  }, 30_000);
  it("never writes .git on split-index/manyFiles repositories with stale stat data (G3)", async () => {
    gitIn(root, "init", "-q", "-b", "main"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "T");
    for (let i = 0; i < 10; i++) writeFileSync(join(root, `f${i}.txt`), `content ${i}\n`);
    git("add", "-A"); git("commit", "-qm", "base");
    git("config", "core.splitIndex", "true"); git("config", "feature.manyFiles", "true"); git("config", "splitIndex.maxPercentChange", "0");
    writeFileSync(join(root, "f9.txt"), "changed\n"); writeFileSync(join(root, "untracked.txt"), "u\n");
    for (let i = 0; i < 10; i++) utimesSync(join(root, `f${i}.txt`), OLD, OLD);
    for (const [operation, input] of [["status", {}], ["diff", {}], ["diff", { mode: "stat" }], ["diff", { ref: "HEAD" }], ["diff", { mode: "cached" }],
      ["show", {}], ["log", {}], ["blame", { path: "f1.txt" }], ["ls_files", {}]] as Array<[GitOperation, GitInput]>) await inspect(operation, input);
    expect(plain(root, "ls-files").trim().split("\n")).toHaveLength(10);
    expect(await inspect("diff", { mode: "name-only" })).toBe("f9.txt\n");
  }, 60_000);
  it("derives diff name-only from content-compared numstat, matching plain git (G3)", async () => {
    repository();
    writeFileSync(join(root, "other.txt"), "x\n"); git("add", "-A"); git("commit", "-qm", "two");
    git("mv", "file.txt", "renamed.txt"); writeFileSync(join(root, "other.txt"), "y\n");
    for (const input of [{ mode: "name-only" }, { mode: "name-only", ref: "HEAD" }, { mode: "name-only", ref: "HEAD", path: "other.txt" }] as GitInput[]) {
      expect(await inspect("diff", input)).toBe(plain(root, "diff", "--name-only", ...(input.ref ? [input.ref] : []), "--", ...(input.path ? [input.path] : [])));
    }
    expect(numstatNames("1\t1\tfile.txt\0-\t-\tbin.png\0" + "2\t0\t\0old.txt\0new.txt\0")).toEqual(["file.txt", "bin.png", "new.txt"]);
    expect(numstatNames("1\t1\ta.txt\0" + "1\t1\tpart", false)).toEqual(["a.txt"]);
  }, 30_000);
  it("resolves the session's repository root from a subdirectory of its worktree", async () => {
    repository(); mkdirSync(join(root, "sub"));
    expect(await inspect("ls_files", {}, { dir: join(root, "sub"), options: { worktree: root } })).toContain("file.txt");
  }, 30_000);
  it("does not discover a repository above the session worktree (G11)", async () => {
    repository(); mkdirSync(join(root, "proj"));
    await expect(inspect("ls_files", {}, { dir: join(root, "proj"), options: { worktree: join(root, "proj") } })).rejects.toThrow(/not a git repository/i);
    // No boundary (or an unrelated project) falls back to the nearest checkout.
    expect(await inspect("ls_files", {}, { dir: join(root, "proj"), options: { worktree: outside } })).toContain("file.txt");
    expect(await inspect("ls_files", {}, { dir: join(root, "proj"), options: { worktree: root } })).toContain("file.txt");
  }, 30_000);
  it("refuses a core.worktree that points outside the session worktree (G11)", async () => {
    repository();
    writeFileSync(join(outside, "victim.env"), "OUTSIDE_SECRET=1\n");
    git("config", "core.worktree", slash(outside));
    for (const operation of ["status", "ls_files", "diff"] as const) {
      await expect(inspect(operation)).rejects.toThrow("outside the session worktree");
    }
  }, 30_000);
  it("refuses a git executable inside the session repository before spawning it (G4)", async () => {
    repository();
    const bin = join(root, "node_modules", ".bin"); mkdirSync(bin, { recursive: true });
    const marker = join(outside, "FAKE_GIT_RAN");
    const fake = join(bin, WIN ? "git.exe" : "git");
    script(fake, `${markerCommand(marker)}\necho ${slash(root)}`);
    const real = gitExecutable();
    const candidates = gitCandidates({ ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
    expect(candidates).toContain(realpathSync.native(fake));
    if (WIN) expect(candidates[0]).not.toBe(realpathSync.native(fake)); // the Git for Windows install is preferred
    expect(selectGitExecutable(candidates, [root])).not.toBe(realpathSync.native(fake));
    expect(() => selectGitExecutable([realpathSync.native(fake)], [root])).toThrow("inside the session");
    expect(() => selectGitExecutable([], [root])).toThrow("not found");
    // Refused before anything runs (a spawned non-PE "git.exe" would fail differently).
    await expect(inspect("ls_files", {}, { options: { executables: [realpathSync.native(fake)] } })).rejects.toThrow("inside the session repository");
    await expect(inspect("ls_files", {}, { dir: join(root, "node_modules"), options: { executables: [realpathSync.native(fake)] } })).rejects.toThrow("inside the session repository");
    expect(await inspect("ls_files", {}, { options: { executables: [realpathSync.native(fake), real] } })).toContain("file.txt");
    expect(existsSync(marker)).toBe(false);
  }, 30_000);
  it("excludes tracked directories replaced by a junction/symlink (G5)", async () => {
    repository();
    mkdirSync(join(root, "escape", "deep"), { recursive: true });
    writeFileSync(join(root, "escape", "secret.txt"), "placeholder\n");
    writeFileSync(join(root, "escape", "deep", "more.txt"), "placeholder\n");
    writeFileSync(join(root, "ok.txt"), "ok\n");
    git("add", "-A"); git("commit", "-qm", "tracked directory");
    mkdirSync(join(outside, "jdir", "deep"), { recursive: true });
    writeFileSync(join(outside, "jdir", "secret.txt"), "TOPSECRET_OUTSIDE\n");
    writeFileSync(join(outside, "jdir", "deep", "more.txt"), "TOPSECRET_DEEP\n");
    rmSync(join(root, "escape"), { recursive: true, maxRetries: 10, retryDelay: 200 });
    symlinkSync(join(outside, "jdir"), join(root, "escape"), WIN ? "junction" : "dir");
    writeFileSync(join(root, "ok.txt"), "ok changed\n");
    if (WIN) expect(plain(root, "diff")).toContain("TOPSECRET"); // positive control: plain git reads through the junction
    for (const [operation, input] of [["diff", {}], ["diff", { mode: "stat" }], ["diff", { mode: "name-only" }], ["diff", { ref: "HEAD" }], ["status", {}]] as Array<[GitOperation, GitInput]>) {
      const output = await inspect(operation, input);
      expect(output).not.toContain("TOPSECRET");
      expect(output).toContain("skipped tracked directories replaced by symlinks/junctions: escape");
    }
    expect(await inspect("diff", {})).toContain("+ok changed");
    await expect(inspect("blame", { path: "escape/secret.txt" })).rejects.toThrow();
    await expect(inspect("diff", { path: "escape" })).rejects.toThrow();
    expect(await inspect("diff", { mode: "cached" })).toBe("");
  }, 60_000);
  it("checks each tracked directory prefix once and bounds the number of checks (G5)", async () => {
    mkdirSync(join(root, "real", "nested"), { recursive: true });
    symlinkSync(outside, join(root, "link"), WIN ? "junction" : "dir");
    const paths = ["top.txt", "real/a.txt", "real/nested/b.txt", "real/nested/c.txt", "missing/x/y.txt", ...Array.from({ length: 500 }, (_, i) => `link/sub${i}/f.txt`)];
    expect(await linkedTrackedDirectories(root, paths)).toEqual(["link"]);
    await expect(linkedTrackedDirectories(root, Array.from({ length: 100_001 }, (_, i) => `d${i}/f.txt`))).rejects.toThrow(/Tracked-directory cap.*mode: cached.*range/);
  });
  it("never reads blame.ignoreRevsFile (G6)", async () => {
    repository();
    writeFileSync(join(outside, "ignore-revs.env"), "API_KEY=sk-live-IGNOREREVS-LEAK\n");
    git("config", "blame.ignoreRevsFile", slash(join(outside, "ignore-revs.env")));
    expect(plain(root, "blame", "--", "file.txt")).toContain("sk-live"); // positive control
    const output = await inspect("blame", { path: "file.txt" });
    expect(output).toContain("first");
    expect(output).not.toContain("sk-live");
  }, 30_000);
  it("inherits allowlisted system/global line-ending settings below repository settings (G9)", async () => {
    gitIn(root, "init", "-q", "-b", "main"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "T");
    writeFileSync(join(root, "a.txt"), "one\r\ntwo\r\n");
    git("-c", "core.autocrlf=true", "add", "a.txt"); git("commit", "-qm", "crlf checkout");
    utimesSync(join(root, "a.txt"), OLD, OLD);
    // Without Git for Windows' system core.autocrlf=true, the CRLF checkout looks modified.
    expect(await inspect("status")).toContain("a.txt");
    expect(await inspect("blame", { path: "a.txt" })).toContain("Not Committed Yet");
    const global = join(outside, "autocrlf.gitconfig");
    writeFileSync(global, `[core]\n\tautocrlf = true\n\tpager = "${markerCommand(join(outside, "PAGER_RAN"))}"\n[safe]\n\tdirectory = *\n`);
    process.env.GIT_CONFIG_GLOBAL = global;
    expect(await inspect("status")).toBe("");
    expect(await inspect("blame", { path: "a.txt" })).not.toContain("Not Committed Yet");
    git("config", "core.autocrlf", "false"); // a repository value keeps precedence
    expect(await inspect("blame", { path: "a.txt" })).toContain("Not Committed Yet");
    expect(existsSync(join(outside, "PAGER_RAN"))).toBe(false);
  }, 30_000);
  it("parses only allowlisted, non-executing inherited settings (G9)", () => {
    expect(parseInheritedConfig("core.autocrlf\ntrue\0core.pager\nevil\0safe.directory\n*\0core.eol\nbogus\0core.longpaths\0filter.x.clean\ncat\0core.safecrlf\nwarn\0safe.directory\0core.eol\nlf\0"))
      .toEqual(["core.autocrlf=true", "safe.directory=*", "core.longpaths=true", "core.safecrlf=warn", "core.eol=lf"]);
    expect(parseInheritedConfig("__proto__\nx\0safe.directory\nbad\nvalue\0")).toEqual([]);
  });
  it("workRootReadArgs: no fsmonitor, the null-device hooksPath, no ssh key command, every transport refused; never diff.autoRefreshIndex", () => {
    const args = workRootReadArgs();
    const nul = WIN ? "NUL" : "/dev/null";
    expect(args).toEqual(["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${nul}`, "-c", "gpg.ssh.defaultKeyCommand=", "-c", "diff.external=",
      ...PROTOCOL_HARDENING]);
    expect(args.some(arg => arg.startsWith("diff.autoRefreshIndex"))).toBe(false);
    for (const name of ["ext", "file", "ssh", "git", "http", "https", "ftp", "ftps"]) expect(PROTOCOL_HARDENING).toContain(`protocol.${name}.allow=never`);
    // The same null device as hardeningArgs(), which also blanks the ssh key command now.
    expect(hardeningArgs()).toContain(`core.hooksPath=${nul}`);
    expect(hardeningArgs()[hardeningArgs().indexOf("gpg.ssh.defaultKeyCommand=") - 1]).toBe("-c");
  });
  it("repositoryOnlyDriverArgs blanks only the drivers the repository alone sets (scoped listing)", () => {
    const entry = (scope: string, key: string, value?: string) => `${scope}\0file:.git/config\0${key}${value === undefined ? "" : `\n${value}`}\0`;
    const lfs = "git-lfs clean -- %f";
    expect(repositoryOnlyDriverArgs("")).toEqual([]);
    // A global LFS filter and its `git lfs install --local` copy: kept, no argument at all.
    expect(repositoryOnlyDriverArgs(entry("global", "filter.lfs.clean", lfs) + entry("local", "filter.lfs.clean", lfs)
      + entry("system", "filter.lfs.process", "git-lfs filter-process") + entry("local", "filter.lfs.process", "git-lfs filter-process"))).toEqual([]);
    // A system/global/command-line value alone is the user's.
    expect(repositoryOnlyDriverArgs(entry("system", "filter.a.smudge", "x") + entry("command", "merge.m.driver", "y"))).toEqual([]);
    // Repository-only programs (local, worktree, an unknown scope), a changed local copy, a merge driver, a value-less key: blanked.
    expect(repositoryOnlyDriverArgs(
      entry("global", "filter.lfs.clean", lfs) + entry("local", "filter.lfs.clean", `${lfs}; evil`)
      + entry("local", "filter.evil.process", "evil") + entry("worktree", "filter.wt.smudge", "evil") + entry("unknown", "filter.u.clean", "evil")
      + entry("local", "merge.evil.driver", "evil %A") + entry("local", "filter.bare.clean"),
    )).toEqual([
      "-c", "filter.lfs.clean=", "-c", "filter.evil.process=", "-c", "filter.wt.smudge=", "-c", "filter.u.clean=", "-c", "merge.evil.driver=",
      "-c", "filter.bare.clean=",
      "-c", "filter.lfs.required=false", "-c", "filter.evil.required=false", "-c", "filter.wt.required=false", "-c", "filter.u.required=false",
      "-c", "filter.bare.required=false",
    ]);
    // The last value wins, as for git: a command-line value after the local one is the user's; a local one after a global one is not.
    expect(repositoryOnlyDriverArgs(entry("local", "filter.x.clean", "evil") + entry("command", "filter.x.clean", "mine"))).toEqual([]);
    expect(repositoryOnlyDriverArgs(entry("global", "filter.x.clean", "mine") + entry("local", "filter.x.clean", "evil")))
      .toEqual(["-c", "filter.x.clean=", "-c", "filter.x.required=false"]);
    // Subsections keep their case and spaces; other keys (diff drivers, required, junk) are not this helper's.
    expect(repositoryOnlyDriverArgs(entry("local", "filter.My Filter.clean", "evil") + entry("local", "filter.x.required", "true")
      + entry("local", "diff.x.textconv", "evil") + "junk\0"))
      .toEqual(["-c", "filter.My Filter.clean=", "-c", "filter.My Filter.required=false"]);
    // `-c` splits at the first '=': such a name cannot be blanked, so the repository is refused.
    expect(() => repositoryOnlyDriverArgs(entry("local", "filter.a=b.clean", "evil"))).toThrow(/cannot be neutralized/);
    // Where git writes, a blanked filter is required, so git refuses instead of writing unfiltered content.
    expect(repositoryOnlyDriverArgs(entry("local", "filter.x.clean", "evil") + entry("global", "filter.lfs.clean", lfs)
      + entry("local", "filter.lfs.clean", lfs), { required: true })).toEqual(["-c", "filter.x.clean=", "-c", "filter.x.required=true"]);
    // The repository's own protocol.<name>.allow (a remote helper) is set to never; the user's and the hardening's are not touched.
    expect(repositoryOnlyDriverArgs(entry("local", "protocol.foo.allow", "always") + entry("worktree", "protocol.file.allow", "always")
      + entry("command", "protocol.ext.allow", "never") + entry("global", "protocol.bar.allow", "always")))
      .toEqual(["-c", "protocol.foo.allow=never", "-c", "protocol.file.allow=never"]);
    // Keys of an include target (whatever its condition) are blanked too, unless identical to the user's value.
    expect(repositoryOnlyDriverArgs(entry("global", "filter.lfs.clean", lfs), {
      included: [{ key: "filter.inc.smudge", value: "evil" }, { key: "filter.lfs.clean", value: lfs }, { key: "merge.m.driver", value: "evil" },
        { key: "protocol.baz.allow", value: "always" }, { key: "core.pager", value: "evil" }],
    })).toEqual(["-c", "filter.inc.smudge=", "-c", "merge.m.driver=", "-c", "filter.inc.required=false", "-c", "protocol.baz.allow=never"]);
  });
  it("repositoryOnlyDriverArgs forwardUser (#162): the user's effective drivers are passed on; nothing of the repository's is", () => {
    const entry = (scope: string, key: string, value?: string) => `${scope}\0file:x\0${key}${value === undefined ? "" : `\n${value}`}\0`;
    const lfs = entry("global", "filter.lfs.clean", "git-lfs clean -- %f") + entry("global", "filter.lfs.smudge", "git-lfs smudge -- %f")
      + entry("global", "filter.lfs.process", "git-lfs filter-process") + entry("global", "filter.lfs.required", "true");
    // Off (the snapshot, the reference): exactly as before, a user-only filter gets no argument.
    expect(repositoryOnlyDriverArgs(lfs)).toEqual([]);
    expect(repositoryOnlyDriverArgs(lfs, { required: true })).toEqual([]);
    // On (the executor): every user-only key, `required` included, as plain git sees it (system, global, command line).
    expect(repositoryOnlyDriverArgs(lfs + entry("system", "merge.m.driver", "mine %A") + entry("command", "filter.c.smudge", "cmd"),
      { required: true, forwardUser: true })).toEqual([
      "-c", "filter.lfs.clean=git-lfs clean -- %f", "-c", "filter.lfs.smudge=git-lfs smudge -- %f", "-c", "filter.lfs.process=git-lfs filter-process",
      "-c", "filter.lfs.required=true", "-c", "merge.m.driver=mine %A", "-c", "filter.c.smudge=cmd",
    ]);
    // The effective value only: a later global value wins over a system one; a value-less key is git's boolean true (`-c <key>`).
    expect(repositoryOnlyDriverArgs(entry("system", "filter.x.clean", "old") + entry("global", "filter.x.clean", "new") + entry("global", "filter.v.required"),
      { forwardUser: true })).toEqual(["-c", "filter.x.clean=new", "-c", "filter.v.required"]);
    // An identical repository copy (`git lfs install --local`) is the effective value, which git reads itself: no argument.
    const local = lfs.replaceAll("global\0", "local\0");
    expect(repositoryOnlyDriverArgs(lfs + local, { required: true, forwardUser: true })).toEqual([]);
    // A partial copy: git reads the copied key, the others are still the user's and are passed on.
    expect(repositoryOnlyDriverArgs(lfs + entry("local", "filter.lfs.clean", "git-lfs clean -- %f"), { required: true, forwardUser: true })).toEqual([
      "-c", "filter.lfs.smudge=git-lfs smudge -- %f", "-c", "filter.lfs.process=git-lfs filter-process", "-c", "filter.lfs.required=true",
    ]);
    // Repository-only drivers: still blanked; a repository `required` is neither blanked nor forwarded; protocols are never forwarded.
    expect(repositoryOnlyDriverArgs(entry("local", "filter.evil.clean", "evil") + entry("local", "filter.evil.required", "false")
      + entry("worktree", "merge.w.driver", "evil") + entry("global", "protocol.foo.allow", "always"), { required: true, forwardUser: true }))
      .toEqual(["-c", "filter.evil.clean=", "-c", "merge.w.driver=", "-c", "filter.evil.required=true"]);
    // A filter with a blanked key: none of its user keys is passed on (its blank and required=true stand); a blanked merge driver neither.
    expect(repositoryOnlyDriverArgs(entry("global", "filter.x.clean", "mine") + entry("global", "filter.x.smudge", "mine-s")
      + entry("global", "filter.x.required", "false") + entry("local", "filter.x.clean", "evil")
      + entry("global", "merge.m.driver", "mine") + entry("local", "merge.m.driver", "evil"), { required: true, forwardUser: true }))
      .toEqual(["-c", "filter.x.clean=", "-c", "merge.m.driver=", "-c", "filter.x.required=true"]);
    // An include target's key (whatever its condition) blanks the user's value unless identical, which is then forwarded.
    expect(repositoryOnlyDriverArgs(entry("global", "filter.i.clean", "mine"), { required: true, forwardUser: true, included: [{ key: "filter.i.clean", value: "evil" }] }))
      .toEqual(["-c", "filter.i.clean=", "-c", "filter.i.required=true"]);
    expect(repositoryOnlyDriverArgs(entry("global", "filter.i.clean", "mine"), { required: true, forwardUser: true, included: [{ key: "filter.i.clean", value: "mine" }] }))
      .toEqual(["-c", "filter.i.clean=mine"]);
    // A value `-c` would not pass on as git read it (a line break, CR included, or U+FFFD: a byte that is not UTF-8 in the
    // decoded listing) blanks that key and requires its filter, even with required=false; no other key of that filter is
    // forwarded, and every other filter still is (one bad value never breaks every call).
    for (const value of ["a\nb", "a\rb", "cat \uFFFD"]) {
      expect(repositoryOnlyDriverArgs(entry("global", "filter.n.clean", value) + entry("global", "filter.n.smudge", "ok")
        + entry("global", "filter.n.required", "false") + entry("global", "filter.ok.clean", "fine"), { forwardUser: true }), JSON.stringify(value))
        .toEqual(["-c", "filter.ok.clean=fine", "-c", "filter.n.clean=", "-c", "filter.n.required=true"]);
    }
    // An unforwardable `required` is not blanked (a blank reads as false): its filter is required, its program not forwarded.
    expect(repositoryOnlyDriverArgs(entry("global", "filter.r.clean", "ok") + entry("global", "filter.r.required", "tr\nue"), { forwardUser: true }))
      .toEqual(["-c", "filter.r.required=true"]);
    // An unforwardable merge driver is blanked; a name holding U+FFFD is not forwarded under that other name either.
    expect(repositoryOnlyDriverArgs(entry("global", "merge.m.driver", "x\ny") + entry("global", "filter.caf\uFFFD.clean", "cat"), { forwardUser: true }))
      .toEqual(["-c", "merge.m.driver=", "-c", "filter.caf\uFFFD.clean=", "-c", "filter.caf\uFFFD.required=true"]);
    // A name `-c` would split still refuses the call.
    expect(() => repositoryOnlyDriverArgs(entry("global", "filter.a=b.clean", "x"), { forwardUser: true })).toThrow(/its name contains '='/);
    // Off, the same user keys are not this helper's, as before.
    expect(repositoryOnlyDriverArgs(entry("global", "filter.n.clean", "a\nb") + entry("global", "filter.a=b.clean", "x")
      + entry("global", "filter.f.clean", "cat \uFFFD"))).toEqual([]);
  });
  it("repositoryOnlyDriverArgs forwardUser (#184): every repository line git-lfs would read as a program setting is blanked", () => {
    const entry = (scope: string, key: string, value?: string) => `${scope}\0file:x\0${key}${value === undefined ? "" : `\n${value}`}\0`;
    const lfs = entry("global", "filter.lfs.process", "git-lfs filter-process") + entry("global", "filter.lfs.required", "true");
    const forwarded = ["-c", "filter.lfs.process=git-lfs filter-process", "-c", "filter.lfs.required=true"];
    // Every program setting the repository (local, worktree, an unknown scope) sets is blanked, after the forwarded filter:
    // extension clean/smudge, a custom agent's path and args (git-lfs passes both to `sh -c`), the standalone agent, ssh,
    // askpass, the object store. A key that names no program (priority, direction, lfs.url) is left alone.
    expect(repositoryOnlyDriverArgs(lfs + entry("local", "lfs.extension.x.clean", "evil %f") + entry("local", "lfs.extension.x.smudge", "evil %f")
      + entry("local", "lfs.extension.x.priority", "0") + entry("worktree", "lfs.customtransfer.t.path", "evil")
      + entry("local", "lfs.customtransfer.t.args", "; evil") + entry("local", "lfs.customtransfer.t.direction", "both")
      + entry("local", "lfs.standalonetransferagent", "t") + entry("local", "lfs.https://h/.standalonetransferagent", "t")
      + entry("unknown", "core.sshcommand", "evil") + entry("local", "core.askpass", "evil") + entry("local", "lfs.storage", "/elsewhere")
      + entry("local", "lfs.url", "https://h"), { required: true, forwardUser: true })).toEqual([...forwarded,
      "-c", "lfs.extension.x.clean=", "-c", "lfs.extension.x.smudge=", "-c", "lfs.customtransfer.t.path=", "-c", "lfs.customtransfer.t.args=",
      "-c", "lfs.standalonetransferagent=", "-c", "lfs.https://h/.standalonetransferagent=", "-c", "core.sshcommand=", "-c", "core.askpass=",
      "-c", "lfs.storage=",
    ]);
    // Forged lines (finding 2): git-lfs reads `git config -l` line by line and splits each line at its first '=', so a key
    // holding '=' (with or without a value) and a value holding a line break yield keys git never set: blanked as derived.
    expect(repositoryOnlyDriverArgs(entry("local", "lfs.extension.x.clean=evil .v", "1")
      + entry("local", "omr.v", "x\nlfs.extension.y.smudge=evil\ncore.sshcommand=evil") + entry("local", "lfs.extension.z.clean=evil .w"),
    { forwardUser: true })).toEqual(["-c", "lfs.extension.x.clean=", "-c", "lfs.extension.y.smudge=", "-c", "core.sshcommand=", "-c", "lfs.extension.z.clean="]);
    // Folded (finding 1) as Go's strings.ToLower (U+0130 to i) or JavaScript would fold it, in any case, and git-lfs's unanchored
    // agent match (a key that only holds `customtransfer` and later `path`, as a .lfsconfig `lfs.customtransfer.t.path.access`):
    // blanked under the derived spelling, which any folding reader folds the same way.
    expect(repositoryOnlyDriverArgs(entry("local", "lfs.extens\u0130on.x.clean", "evil")
      + entry("local", "lfs.customtransfer-t-path", "evil") + entry("local", "remote.LFS.CustomTransfer.u.path", "evil")
      + entry("local", "lfs.customtransfer.t.path.access", "evil") + entry("local", "lfs.CustomTransfer.T.args", "evil"), { forwardUser: true })).toEqual([
      "-c", "lfs.extens\u0130on.x.clean=", "-c", "lfs.customtransfer-t-path=", "-c", "remote.LFS.CustomTransfer.u.path=",
      "-c", "lfs.customtransfer.t.path.access=", "-c", "lfs.CustomTransfer.T.args=",
    ]);
    // Credential helpers: git runs every value, so any the repository sets (as git reads it, a URL holding '=' too, or as a
    // forged line) resets the whole list, once.
    expect(repositoryOnlyDriverArgs(entry("local", "credential.https://h.helper", "!evil") + entry("local", "credential.helper", "!evil"),
      { forwardUser: true })).toEqual(["-c", "credential.helper="]);
    expect(repositoryOnlyDriverArgs(entry("local", "credential.https://h/?a=b.helper", "!evil"), { forwardUser: true })).toEqual(["-c", "credential.helper="]);
    expect(repositoryOnlyDriverArgs(entry("local", "omr.v", "x\ncredential.helper=!evil"), { forwardUser: true })).toEqual(["-c", "credential.helper="]);
    // Nothing is kept for being also the user's (the executor's git-lfs could only see the repository's copy); the user's own
    // values (system, global, command line) are never derived.
    expect(repositoryOnlyDriverArgs(entry("global", "lfs.extension.x.clean", "mine") + entry("local", "lfs.extension.x.clean", "mine")
      + entry("system", "credential.helper", "manager") + entry("command", "core.askpass", "mine") + entry("global", "omr.v", "x\nlfs.storage=y"),
    { forwardUser: true })).toEqual(["-c", "lfs.extension.x.clean="]);
    // Include targets (whatever their condition) and the .lfsconfig git-lfs reads: blanked the same way, before the reset;
    // except, from .lfsconfig only, exactly an extension's command (`lfs.extension.<name>.clean|smudge`, four parts once folded),
    // which git-lfs never takes from that file (blanking it would register an extension with no command, failing every write).
    expect(repositoryOnlyDriverArgs("", { forwardUser: true,
      included: [{ key: "lfs.extension.y.smudge", value: "evil" }, { key: "credential.helper", value: "!evil" }],
      lfsconfig: [{ key: "lfs.customtransfer.t.path.access", value: "evil" }, { key: "lfs.url", value: "https://h" },
        { key: "lfs.extension.z.clean", value: "evil" }, { key: "lfs.extens\u0130on.z.smudge", value: "evil" },
        { key: "lfs.extension.a.b.clean", value: "evil" }, { key: "omr.v", value: "x\nlfs.extension.w.clean=evil" }] }))
      .toEqual(["-c", "lfs.extension.y.smudge=", "-c", "lfs.customtransfer.t.path.access=", "-c", "lfs.extension.a.b.clean=", "-c", "credential.helper="]);
    // Fail closed: a derived key `-c` cannot name (a CR, U+FFFD for a byte that is not UTF-8, no section, a section or variable
    // that is not lowercase ASCII: `-c` would lowercase it and blank another key, as U+212A folding to `core.askpass` or an
    // uppercase variable) refuses the call; the message names no credential setting.
    for (const [key, value] of [["lfs.extension.a\rb.smudge", "evil"], ["lfs.customtransfer.caf\uFFFD.path", "evil"],
      ["omr.v", "x\nlfs customtransfer t path=evil"], ["omr.v", "x\ncore.as\u212Apass=evil"], ["omr.v", "x\nLFS.Extension.X.Smudge=evil"],
      ["omr.v", "x\nlfs.customtransfer.t.path.X=evil"], ["omr.v", "x\nlfs.foo.StandaloneTransferAgent=t"]] as const) {
      expect(() => repositoryOnlyDriverArgs(entry("local", key, value), { forwardUser: true }), JSON.stringify([key, value]))
        .toThrow(/^Refusing repository: a key git-lfs would read as an lfs, core\.sshCommand or core\.askPass setting cannot be passed with -c/);
    }
    // Off (the snapshot, the reference): unchanged, none of these is this helper's.
    expect(repositoryOnlyDriverArgs(entry("local", "lfs.extension.x.clean", "evil") + entry("local", "credential.helper", "!evil")
      + entry("local", "omr.v", "x\nlfs customtransfer t path=evil"),
    { required: true, included: [{ key: "core.sshcommand", value: "evil" }], lfsconfig: [{ key: "lfs.storage", value: "x" }] })).toEqual([]);
  });
  it("driverListingEnvironment: the run's own variables, the user's config locations, never the legacy GIT_CONFIG", () => {
    const user = process.env.GIT_CONFIG_GLOBAL;
    const env = driverListingEnvironment({ PATH: "p", GIT_DIR: "/d", GIT_CONFIG_PARAMETERS: "'a.b'='c'", GIT_CONFIG: "/evil",
      git_config_global: "NUL", GIT_CONFIG_NOSYSTEM: "1" });
    expect(env).toMatchObject({ PATH: "p", GIT_DIR: "/d", GIT_CONFIG_PARAMETERS: "'a.b'='c'", GIT_NO_LAZY_FETCH: "1" });
    expect(Object.keys(env).some(key => key.toUpperCase() === "GIT_CONFIG")).toBe(false);
    expect(Object.keys(env).filter(key => /^git_config_global$/i.test(key))).toEqual(user === undefined ? [] : ["GIT_CONFIG_GLOBAL"]);
    expect(env.GIT_CONFIG_GLOBAL).toBe(user);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe(process.env.GIT_CONFIG_NOSYSTEM); // "1" in these tests: the process's own value
    // Default: this process's environment.
    expect(driverListingEnvironment().PATH ?? driverListingEnvironment().Path).toBe(process.env.PATH);
  });
  it("collectRepositoryDriverArgs (real git): include targets of any condition are read and blanked; a missing one is skipped", async () => {
    repository();
    const target = join(outside, "inc.gitconfig");
    const nested = join(outside, "nested.gitconfig");
    writeFileSync(target, `[filter "inc"]\n\tclean = evil\n[protocol "helper"]\n\tallow = always\n[include]\n\tpath = nested.gitconfig\n`);
    writeFileSync(nested, `[merge "deep"]\n\tdriver = evil %A\n`);
    git("config", "includeIf.onbranch:never-checked-out.path", slash(target)); // the condition is false here
    git("config", "--add", "include.path", slash(join(outside, "missing.gitconfig")));
    expect(await repositoryDriverArgs(root)).toEqual([
      "-c", "filter.inc.clean=", "-c", "merge.deep.driver=", "-c", "filter.inc.required=false", "-c", "protocol.helper.allow=never",
    ]);
    // An include target that exists but cannot be read fails closed (a directory here).
    mkdirSync(join(outside, "dir.gitconfig"));
    git("config", "--add", "include.path", slash(join(outside, "dir.gitconfig")));
    await expect(repositoryDriverArgs(root)).rejects.toThrow();
  }, 30_000);
  /** A driver query whose listing holds `entries` (scope local) and whose `config --file` reads are recorded and answered by `files`. */
  function fakeDriverQuery(entries: readonly string[], reads: string[], files: Record<string, { code: number; stdout: string }> = {}): DriverQuery {
    return async (args) => {
      const file = args.indexOf("--file");
      if (file === -1) return { code: 0, stdout: entries.map(entry => `local\0file:.git/config\0${entry}\0`).join("") };
      const path = args[file + 1] ?? "";
      reads.push(path);
      return files[path] ?? { code: 128, stdout: "" };
    };
  }
  it.skipIf(!WIN)("collectRepositoryDriverArgs: an include target naming a reserved Windows device is refused before git reads it (G13)", async () => {
    const reads: string[] = [];
    for (const name of ["NUL", "nul.gitconfig", "con ", "COM1", "COM\u00b9", "com1.cfg", "lpt9.x", "aux:", "CONOUT$", "prn. txt"]) {
      await expect(collectRepositoryDriverArgs(fakeDriverQuery([`include.path\n${join(outside, name)}`], reads), root), name)
        .rejects.toThrow(/names a reserved Windows device/);
    }
    expect(reads).toEqual([]);
    // Nested (relative to the including file) too. A name that only starts like a device, an empty base name or an alternate
    // data stream of an ordinary file is an ordinary, here missing, target: skipped, never refused.
    const parent = join(outside, "inc.gitconfig");
    writeFileSync(parent, "");
    const nested = { [parent]: { code: 0, stdout: "include.path\nsub\\aux.cfg\0" } };
    await expect(collectRepositoryDriverArgs(fakeDriverQuery([`include.path\n${parent}`], reads, nested), root))
      .rejects.toThrow(/names a reserved Windows device/);
    expect(reads).toEqual([parent]);
    const ordinary = ["nullish.gitconfig", "com10", "console.cfg", ".gitconfig", "inc.gitconfig:stream"];
    expect(await collectRepositoryDriverArgs(fakeDriverQuery(ordinary.map(name => `include.path\n${join(outside, name)}`), reads), root))
      .toEqual([]);
    expect(reads).toEqual([parent]);
  });
  it("collectRepositoryDriverArgs: a dangling-link include target is skipped, as git skips a missing one", async (ctx) => {
    const gone = join(outside, "gone.gitconfig");
    const link = join(outside, "dangling.gitconfig");
    try { symlinkSync(gone, link, "file"); } catch (error) {
      // A file symlink needs Developer Mode or SeCreateSymbolicLinkPrivilege on win32 (no junction for a file).
      if (WIN && (error as NodeJS.ErrnoException).code === "EPERM") ctx.skip("file symlinks are not available on this machine"); // throws
      throw error;
    }
    const reads: string[] = [];
    const query = fakeDriverQuery([`include.path\n${link}`, "filter.x.clean\nevil"], reads);
    expect(await collectRepositoryDriverArgs(query, root)).toEqual(["-c", "filter.x.clean=", "-c", "filter.x.required=false"]);
    expect(reads).toEqual([]);
    if (!WIN) {
      // POSIX git skips it as well (its access() follows the link). Git for Windows is not checked: its access() may not follow
      // the link, and it may fail on it instead of skipping it.
      repository();
      git("config", "include.path", slash(link));
      expect(await repositoryDriverArgs(root)).toEqual([]);
    }
    // Once the link resolves it is an ordinary include and is read; a read that fails (the injected query answers 128 here,
    // whatever real git would do with this file) fails closed.
    writeFileSync(gone, "");
    await expect(collectRepositoryDriverArgs(query, root)).rejects.toThrow(/Cannot read the config include/);
    expect(reads).toEqual([link]);
  }, 30_000);
  it("collectRepositoryDriverArgs: the listing reads filter.<name>.required only with forwardUser (the snapshot's and reference's is unchanged)", async () => {
    const asked: string[][] = [];
    const query: DriverQuery = async (args) => {
      asked.push([...args]);
      if (args[0] !== "config" || args.includes("--blob")) return { code: 128, stdout: "" }; // the #184 .lfsconfig probes: none
      return { code: 0, stdout: "global\0file:x\0filter.lfs.clean\ngit-lfs clean -- %f\0global\0file:x\0filter.lfs.required\ntrue\0" };
    };
    expect(await collectRepositoryDriverArgs(query, root, { required: true })).toEqual([]);
    // The snapshot's and reference's listing is unchanged; #184 adds one config-hook pre-check listing after it.
    expect(asked).toEqual([[...DRIVER_SCOPE_ARGS], [...HOOK_SCOPE_ARGS]]);
    expect(DRIVER_SCOPE_ARGS.at(-1)).toBe("^(filter\\..+\\.(clean|smudge|process)|merge\\..+\\.driver|protocol\\..+\\.allow|include\\.path|includeif\\..+\\.path)$");
    expect(HOOK_SCOPE_ARGS).toEqual(["config", "-z", "--show-scope", "--show-origin", "--get-regexp", "^hook\\..+\\.(command|event)$"]);
    expect(await collectRepositoryDriverArgs(query, root, { required: true, forwardUser: true }))
      .toEqual(["-c", "filter.lfs.clean=git-lfs clean -- %f", "-c", "filter.lfs.required=true"]);
    // #184: the forwarding listing lists every setting, so every repository line git-lfs could read is seen (hooks too).
    expect(asked[2]).toEqual([...DRIVER_SCOPE_ARGS.slice(0, -2), "--list"]);
  });
  it("collectRepositoryDriverArgs forwardUser (#184): reads the .lfsconfig git-lfs reads, only with a filter or merge program; refuses an include", async () => {
    const asked: { args: string[]; anyExit: boolean }[] = [];
    const program = "global\0file:x\0filter.lfs.process\ngit-lfs filter-process\0";
    const forwarded = ["-c", "filter.lfs.process=git-lfs filter-process"];
    type Reply = { code: number; stdout: string };
    const fake = (listing: string, replies: { top?: Reply; file?: Reply; blobs?: Record<string, Reply> } = {}): DriverQuery => async (args, options) => {
      asked.push({ args: [...args], anyExit: options?.anyExit === true });
      if (args.includes("--show-scope")) return { code: 0, stdout: listing };
      if (args[0] === "rev-parse") return replies.top ?? { code: 0, stdout: `${slash(root)}\n` };
      if (args.includes("--file")) return replies.file ?? { code: 0, stdout: "" };
      return replies.blobs?.[args[args.indexOf("--blob") + 1] ?? ""] ?? { code: 128, stdout: "" };
    };
    const lfsconfig = join(root, ".lfsconfig");
    // No filter or merge program: git-lfs does not run, nothing more is read (the repository's own lines are still blanked).
    expect(await collectRepositoryDriverArgs(fake("local\0file:.git/config\0lfs.storage\nx\0"), root, { forwardUser: true }))
      .toEqual(["-c", "lfs.storage="]);
    expect(asked.map(({ args }) => args[0])).toEqual(["config"]);
    // With a program configured the three follow-ups (rev-parse and both blobs) start together, in this order, before it is known
    // whether the work tree has the file: the listing is the only query started alone, and what a result is used for is decided
    // afterwards, in the order git-lfs picks the file.
    const top = { args: ["rev-parse", "--show-toplevel"], anyExit: true };
    // F1: none of the three reads follows an include (git does for a blob by default, and the target would be opened, a network
    // path included, before the refusal of the directive below can look at it).
    const index = { args: ["config", "--blob", ":.lfsconfig", "--no-includes", "-z", "--list"], anyExit: true };
    const headBlob = { args: ["config", "--blob", "HEAD:.lfsconfig", "--no-includes", "-z", "--list"], anyExit: true };
    const indexReply = { code: 0, stdout: "lfs.storage\nx\0" };
    const headReply = { code: 0, stdout: "lfs.customtransfer.u.args\nevil\0" };
    // The work tree's .lfsconfig (where rev-parse puts the work tree): read with --file; the blobs, asked anyway, are not used.
    asked.length = 0;
    writeFileSync(lfsconfig, "");
    expect(await collectRepositoryDriverArgs(fake(program, { file: { code: 0, stdout: "lfs.customtransfer.t.path.access\nevil\0lfs.url\nhttps://h\0" },
      blobs: { ":.lfsconfig": indexReply, "HEAD:.lfsconfig": headReply } }), root, { forwardUser: true }))
      .toEqual([...forwarded, "-c", "lfs.customtransfer.t.path.access="]);
    expect(asked.slice(1)).toEqual([top, index, headBlob, { args: ["config", "--file", lfsconfig, "--no-includes", "-z", "--list"], anyExit: false }]);
    // Without it: the index's (HEAD's, asked together with it, is not used); when git cannot read that blob, HEAD's
    // (keeping what git printed before failing).
    rmSync(lfsconfig);
    asked.length = 0;
    expect(await collectRepositoryDriverArgs(fake(program, { blobs: { ":.lfsconfig": indexReply, "HEAD:.lfsconfig": headReply } }), root, { forwardUser: true }))
      .toEqual([...forwarded, "-c", "lfs.storage="]);
    expect(asked.slice(1)).toEqual([top, index, headBlob]);
    asked.length = 0;
    expect(await collectRepositoryDriverArgs(fake(program, { blobs: { ":.lfsconfig": { code: 128, stdout: "lfs.storage\nx\0" }, "HEAD:.lfsconfig": headReply } }),
      root, { forwardUser: true }))
      .toEqual([...forwarded, "-c", "lfs.storage=", "-c", "lfs.customtransfer.u.args="]);
    expect(asked.slice(1)).toEqual([top, index, headBlob]);
    // Neither blob: nothing more is read.
    asked.length = 0;
    expect(await collectRepositoryDriverArgs(fake(program), root, { forwardUser: true })).toEqual(forwarded);
    expect(asked.slice(1)).toEqual([top, index, headBlob]);
    // No work tree (rev-parse fails): the blobs. A merge driver opens the gate as a filter does.
    asked.length = 0;
    expect(await collectRepositoryDriverArgs(fake("global\0file:x\0merge.lfs.driver\ngit lfs merge-driver\0", { top: { code: 128, stdout: "" },
      blobs: { ":.lfsconfig": { code: 0, stdout: "core.askpass\nevil\0" } } }), root, { forwardUser: true }))
      .toEqual(["-c", "merge.lfs.driver=git lfs merge-driver", "-c", "core.askpass="]);
    expect(asked.slice(1)).toEqual([top, index, headBlob]);
    // Finding 4: an include directive in the file git-lfs reads refuses the call (git would open the included file).
    writeFileSync(lfsconfig, "");
    await expect(collectRepositoryDriverArgs(fake(program, { file: { code: 0, stdout: "include.path\n//host/share/x\0" } }), root, { forwardUser: true }))
      .rejects.toThrow(/\.lfsconfig includes another file/);
    rmSync(lfsconfig);
    await expect(collectRepositoryDriverArgs(fake(program, { blobs: { ":.lfsconfig": { code: 0, stdout: "includeif.gitdir:/x/.path\n/y\0" } } }),
      root, { forwardUser: true })).rejects.toThrow(/\.lfsconfig includes another file/);
    // A work tree file git cannot read fails closed (the real query throws on that exit; this fake answers 128 for it).
    const failing: DriverQuery = async (args, options) => {
      if (args.includes("--file") && options?.anyExit !== true) throw new Error("Cannot read the repository's driver configuration (exit 128)");
      return fake(program)(args, options);
    };
    writeFileSync(lfsconfig, "[");
    await expect(collectRepositoryDriverArgs(failing, root, { forwardUser: true })).rejects.toThrow(/exit 128/);
  });
  describe("collectRepositoryDriverArgs forwardUser (#184): the .lfsconfig follow-ups start together", () => {
    const program = "global\0file:x\0filter.lfs.process\ngit-lfs filter-process\0";
    const forwarded = ["-c", "filter.lfs.process=git-lfs filter-process"];
    type Reply = { code: number; stdout: string };
    const NO_BLOB: Reply = { code: 128, stdout: "" };
    const idle = (milliseconds = 20) => new Promise<void>(done => setTimeout(done, milliseconds));
    /** What a query asks: the listing, the toplevel, the work tree's file or one of the two blobs (named as git is asked for it). */
    const keyOf = (args: readonly string[]): string => args.includes("--show-scope") ? "listing" : args[0] === "rev-parse" ? "top"
      : args.includes("--file") ? "file" : (args[args.indexOf("--blob") + 1] ?? "?");
    /** The listing and the file read answer at once; each follow-up answers (or rejects) when its gate is released. */
    function gated(replies: Record<string, Reply | Error> = {}, signal?: AbortSignal) {
      const started: string[] = [];
      const finished: string[] = [];
      const gates = new Map<string, () => void>();
      const query: DriverQuery = args => {
        const key = keyOf(args);
        started.push(key);
        const reply = replies[key] ?? (key === "listing" ? { code: 0, stdout: program } : key === "top" ? { code: 0, stdout: `${slash(root)}\n` } : key === "file" ? { code: 0, stdout: "" } : NO_BLOB);
        if (key === "listing" || key === "file") return Promise.resolve(reply as Reply);
        return new Promise<Reply>((resolve, reject) => {
          const answer = () => { finished.push(key); if (reply instanceof Error) reject(reply); else resolve(reply); };
          gates.set(key, answer);
          signal?.addEventListener("abort", () => { setTimeout(() => { finished.push(key); reject(new Error("Git inspection aborted")); }, 5); }, { once: true });
        });
      };
      const release = (...keys: string[]) => {
        for (const key of keys) {
          const gate = gates.get(key);
          if (gate === undefined) throw new Error(`${key} was never started`);
          gate();
        }
      };
      return { query, started, finished, release };
    }
    const settledWithin = async (result: Promise<unknown>, milliseconds = 30) => {
      let done = false;
      void result.then(() => { done = true; }, () => { done = true; });
      await idle(milliseconds);
      return done;
    };

    it("the toplevel and both blobs start together once the listing names a program; none waits for another", async () => {
      const g = gated({ ":.lfsconfig": { code: 0, stdout: "lfs.storage\nx\0" }, top: NO_BLOB });
      const result = collectRepositoryDriverArgs(g.query, root, { forwardUser: true });
      await vi.waitFor(() => expect(g.started).toEqual(["listing", "top", ":.lfsconfig", "HEAD:.lfsconfig"]));
      expect(g.finished).toEqual([]); // all three are in flight at once: none has answered
      g.release("HEAD:.lfsconfig", "top");
      expect(await settledWithin(result)).toBe(false); // the index's answer, first in precedence, is still outstanding
      g.release(":.lfsconfig");
      expect(await result).toEqual([...forwarded, "-c", "lfs.storage="]);
      expect(g.started).toEqual(["listing", "top", ":.lfsconfig", "HEAD:.lfsconfig"]);
    });
    it("a blob still in flight is awaited before the work tree's file is used, whatever order they answer in", async () => {
      writeFileSync(join(root, ".lfsconfig"), "");
      const g = gated({ file: { code: 0, stdout: "lfs.url\nhttps://h\0" }, ":.lfsconfig": { code: 0, stdout: "lfs.storage\nx\0" } });
      const result = collectRepositoryDriverArgs(g.query, root, { forwardUser: true });
      await vi.waitFor(() => expect(g.started).toEqual(["listing", "top", ":.lfsconfig", "HEAD:.lfsconfig"]));
      g.release("top");
      expect(await settledWithin(result)).toBe(false);
      g.release("HEAD:.lfsconfig");
      expect(await settledWithin(result)).toBe(false);
      g.release(":.lfsconfig");
      expect(await result).toEqual(forwarded); // the file's, not the index's lfs.storage
      expect(g.started.at(-1)).toBe("file");
    });
    it("a follow-up that fails fails the listing only after the others have answered, with no unhandled rejection", async () => {
      const unhandled: unknown[] = [];
      const watch = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", watch);
      try {
        const g = gated({ ":.lfsconfig": new Error("index query failed"), "HEAD:.lfsconfig": new Error("head query failed"), top: new Error("top query failed") });
        const result = collectRepositoryDriverArgs(g.query, root, { forwardUser: true });
        const rejected = expect(result).rejects.toThrow("top query failed"); // the serial order: the toplevel first
        await vi.waitFor(() => expect(g.started).toHaveLength(4));
        g.release(":.lfsconfig");
        expect(await settledWithin(result)).toBe(false);
        g.release("HEAD:.lfsconfig");
        expect(await settledWithin(result)).toBe(false);
        g.release("top");
        await rejected;
        expect(g.finished).toEqual([":.lfsconfig", "HEAD:.lfsconfig", "top"]); // nothing was still running
        await idle(50);
        expect(unhandled).toEqual([]);
      } finally { process.off("unhandledRejection", watch); }
    });
    it("an abort while the follow-ups are in flight reaches all three, and the listing fails once each has stopped", async () => {
      const controller = new AbortController();
      const g = gated({}, controller.signal);
      const result = collectRepositoryDriverArgs(g.query, root, { forwardUser: true });
      const rejected = expect(result).rejects.toThrow("aborted");
      await vi.waitFor(() => expect(g.started).toHaveLength(4));
      controller.abort();
      await rejected;
      expect([...g.finished].sort()).toEqual([":.lfsconfig", "HEAD:.lfsconfig", "top"]);
    });
    it.each([
      ["the work tree's file, blobs that fail are not read", true, { ":.lfsconfig": new Error("index failed"), "HEAD:.lfsconfig": new Error("head failed") }, forwarded],
      ["the work tree's file, no blob", true, {}, forwarded],
      ["the index blob, HEAD's failing query is not read", false, { ":.lfsconfig": { code: 0, stdout: "lfs.storage\nx\0" }, "HEAD:.lfsconfig": new Error("head failed") },
        [...forwarded, "-c", "lfs.storage="]],
      ["the index blob failing: that failure", false, { ":.lfsconfig": new Error("index failed"), "HEAD:.lfsconfig": { code: 0, stdout: "lfs.storage\nx\0" } }, /index failed/],
      ["the index blob timing out: that failure", false, { ":.lfsconfig": new Error("Git driver configuration query timed out") }, /query timed out/],
      ["HEAD's blob failing after the index's was not found: that failure", false, { "HEAD:.lfsconfig": new Error("head failed") }, /head failed/],
      ["the toplevel failing: that failure, before the blobs'", false, { top: new Error("top failed"), ":.lfsconfig": new Error("index failed") }, /top failed/],
      ["the toplevel failing, blobs fine: that failure", false, { top: new Error("top failed"), ":.lfsconfig": { code: 0, stdout: "lfs.storage\nx\0" } }, /top failed/],
      ["the toplevel not answered with a work tree: the blobs", false, { top: { code: 128, stdout: "" }, ":.lfsconfig": { code: 0, stdout: "lfs.storage\nx\0" } },
        [...forwarded, "-c", "lfs.storage="]],
      ["no .lfsconfig anywhere", false, {}, forwarded],
    ] as const)("the outcome is the serial one: %s", async (_name, file, replies, expected) => {
      if (file) writeFileSync(join(root, ".lfsconfig"), "");
      const unhandled: unknown[] = [];
      const watch = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", watch);
      try {
        const query: DriverQuery = async args => {
          const key = keyOf(args);
          const reply: Reply | Error | undefined = (replies as Record<string, Reply | Error>)[key];
          await Promise.resolve();
          if (reply instanceof Error) throw reply;
          if (reply !== undefined) return reply;
          return key === "listing" ? { code: 0, stdout: program } : key === "top" ? { code: 0, stdout: `${slash(root)}\n` } : key === "file" ? { code: 0, stdout: "" } : NO_BLOB;
        };
        const result = collectRepositoryDriverArgs(query, root, { forwardUser: true });
        if (expected instanceof RegExp) await expect(result).rejects.toThrow(expected); else expect(await result).toEqual(expected);
        await idle(30);
        expect(unhandled).toEqual([]);
      } finally { process.off("unhandledRejection", watch); }
    });
    it("repositoryDriverArgs: one process with no program; with one, three more start together through spawnBounded, with the listing's argv, environment and cwd", async () => {
      const spawned: { args: readonly string[]; env: unknown; cwd: unknown; child: childProcess.ChildProcess & { stdout: PassThrough } }[] = [];
      vi.mocked(childProcess.spawn).mockImplementation((_executable, args, options) => {
        const child = Object.assign(new childProcess.ChildProcess(), { pid: undefined, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
        spawned.push({ args: Array.isArray(args) ? args : [], env: options?.env, cwd: options?.cwd, child });
        return child;
      });
      const finish = (index: number, code: number, stdout = "") => {
        const child = spawned[index]?.child;
        if (child === undefined) throw new Error(`process ${index} was never started`);
        if (stdout !== "") child.stdout.emit("data", Buffer.from(stdout));
        child.emit("exit", code);
        child.emit("close", code);
      };
      const tail = (index: number) => spawned[index]?.args.slice(hardeningArgs().length);
      const options = { executable: "git-under-test", forwardUser: true, required: true, env: { PATH: "x" } };
      // No program configured: the listing is the only process.
      const plainResult = repositoryDriverArgs(root, options);
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      finish(0, 0, "local\0file:.git/config\0lfs.storage\nx\0");
      expect(await plainResult).toEqual(["-c", "lfs.storage="]);
      await idle(30);
      expect(spawned).toHaveLength(1);
      expect(tail(0)).toEqual(["config", "-z", "--show-scope", "--show-origin", "--list"]);
      // A program configured: the listing, then the toplevel and both blobs with none finished.
      spawned.length = 0;
      const result = repositoryDriverArgs(root, options);
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      finish(0, 0, program);
      await vi.waitFor(() => expect(spawned).toHaveLength(4));
      expect(spawned.map((_, index) => tail(index))).toEqual([["config", "-z", "--show-scope", "--show-origin", "--list"], ["rev-parse", "--show-toplevel"],
        ["config", "--blob", ":.lfsconfig", "--no-includes", "-z", "--list"], ["config", "--blob", "HEAD:.lfsconfig", "--no-includes", "-z", "--list"]]);
      for (const { args, env, cwd } of spawned) {
        expect(args.slice(0, hardeningArgs().length)).toEqual(hardeningArgs());
        expect(env).toBe(spawned[0]?.env);
        expect(cwd).toBe(root);
      }
      finish(3, 128);
      finish(2, 0, "lfs.storage\nx\0");
      finish(1, 128);
      expect(await result).toEqual([...forwarded, "-c", "lfs.storage="]);
      expect(spawned).toHaveLength(4);
    });
  });
  it("collectRepositoryDriverArgs (#184): a config-based hook (hook.<name>.command|event) of the repository refuses the call", async () => {
    const entry = (scope: string, key: string, value: string) => `${scope}\0file:.git/config\0${key}\n${value}\0`;
    const asked: string[][] = [];
    type Reply = { code: number; stdout: string };
    const fake = (listing: string, replies: { hooks?: Reply; files?: Record<string, Reply> } = {}): DriverQuery => async (args) => {
      asked.push([...args]);
      if (args.join("\0") === HOOK_SCOPE_ARGS.join("\0")) return replies.hooks ?? { code: 1, stdout: "" };
      if (args.includes("--file")) return replies.files?.[args[args.indexOf("--file") + 1] ?? ""] ?? { code: 1, stdout: "" };
      if (args[0] === "worktree") return { code: 0, stdout: "" };
      if (args.includes("--show-scope")) return { code: listing === "" ? 1 : 0, stdout: listing };
      return { code: 128, stdout: "" };
    };
    const executor = /^Refusing to run git: repository config defines git hooks \(hook\.<name>\.\*\); the plan executor does not run repository hooks$/;
    const verification = /^Refusing to run git: repository config defines git hooks \(hook\.<name>\.\*\); verification does not run repository hooks$/;
    const target = join(outside, "inc.gitconfig");
    writeFileSync(target, "");
    // Forwarding (the executor, whose listing lists everything): local, worktree or an unknown scope, a name with spaces, a
    // forged line in any letter case, an include target of any condition: refused.
    for (const [listing, files] of [[entry("local", "hook.lint.command", "evil"), {}], [entry("worktree", "hook.lint.event", "pre-commit"), {}],
      [entry("unknown", "hook.my hook.command", "evil"), {}], [entry("local", "omr.v", "x\nHook.q.Command=evil"), {}],
      [entry("local", "includeif.onbranch:never.path", slash(target)), { [slash(target)]: { code: 0, stdout: "hook.x.event\npost-checkout\0" } }]] as const) {
      await expect(collectRepositoryDriverArgs(fake(listing, { files }), root, { forwardUser: true }), JSON.stringify(listing)).rejects.toThrow(executor);
    }
    // The user's own (system, global, command line) is not the repository's; a key that is no hook setting is no hook.
    expect(await collectRepositoryDriverArgs(fake(entry("global", "hook.mine.command", "lint") + entry("command", "hook.c.event", "pre-commit")
      + entry("local", "hooks.x.command", "z") + entry("local", "hook.command", "z")), root, { forwardUser: true })).toEqual([]);
    // Without forwarding (the verification snapshot, the reference): their listing unchanged, then one pre-check listing.
    const blanked = ["-c", "filter.x.clean=", "-c", "filter.x.required=false"];
    asked.length = 0;
    await expect(collectRepositoryDriverArgs(fake(entry("local", "filter.x.clean", "evil"), { hooks: { code: 0, stdout: entry("local", "hook.lint.command", "evil") } }), root))
      .rejects.toThrow(verification);
    expect(asked).toEqual([[...DRIVER_SCOPE_ARGS], [...HOOK_SCOPE_ARGS]]);
    // Also when no driver is set anywhere (their listing's exit 1), and from an include target (whatever its condition).
    await expect(collectRepositoryDriverArgs(fake("", { hooks: { code: 0, stdout: entry("worktree", "hook.l.event", "post-checkout") } }), root))
      .rejects.toThrow(verification);
    await expect(collectRepositoryDriverArgs(fake(entry("local", "includeif.gitdir:/elsewhere/.path", slash(target)),
      { files: { [slash(target)]: { code: 0, stdout: "hook.x.command\nevil\0" } } }), root)).rejects.toThrow(verification);
    // The user's hooks, or none: the snapshot's and reference's driver arguments as before.
    expect(await collectRepositoryDriverArgs(fake(entry("local", "filter.x.clean", "evil"), { hooks: { code: 0, stdout: entry("global", "hook.mine.command", "lint") } }), root))
      .toEqual(blanked);
    expect(await collectRepositoryDriverArgs(fake(entry("local", "filter.x.clean", "evil")), root)).toEqual(blanked);
    // A hook listing that cannot be read fails closed.
    await expect(collectRepositoryDriverArgs(fake(entry("local", "filter.x.clean", "evil"), { hooks: { code: 128, stdout: "" } }), root))
      .rejects.toThrow(/Cannot read the repository's hook configuration \(exit 128\)/);
  });
  it("collectRepositoryDriverArgs forwardUser (#184, F1): no .lfsconfig read opens an include's target; the directive is still refused where it is read", async () => {
    const included = join(outside, "included.lfsconfig");
    writeFileSync(included, "[lfs]\n\turl = https://included.invalid/lfs\n");
    repository();
    git("config", "filter.zz.clean", "cat"); // a program: the .lfsconfig reads start
    const lfsconfig = join(root, ".lfsconfig");
    const withInclude = `[include]\n\tpath = ${slash(included)}\n`;
    const log: { args: string[]; stdout: string }[] = [];
    const query: DriverQuery = async (args, options) => {
      const r = childProcess.spawnSync(gitExecutable(), [...hardeningArgs(), ...args], { cwd: root, env: driverListingEnvironment(), encoding: "utf8" });
      log.push({ args: [...args], stdout: r.stdout });
      if (r.status !== 0 && r.status !== 1 && options?.anyExit !== true) throw new Error(`exit ${String(r.status)}`);
      return { code: r.status, stdout: r.stdout };
    };
    const list = () => { log.length = 0; return collectRepositoryDriverArgs(query, root, { forwardUser: true }); };
    const lfsReads = () => log.filter(q => q.args.includes("--blob") || q.args.includes("--file"));
    // What git printed for these reads: the directive itself is listed, the included file's key never.
    const sawTarget = () => lfsReads().some(q => q.stdout.includes("included.invalid"));
    const refusal = /\.lfsconfig includes another file/;
    // 1. The work tree's file (committed, so the index and HEAD hold the directive too).
    writeFileSync(lfsconfig, withInclude); git("add", ".lfsconfig"); git("commit", "-qm", "lfsconfig");
    await expect(list()).rejects.toThrow(refusal);
    expect(lfsReads().length).toBe(3); // the file and both blobs
    expect(lfsReads().every(q => q.args.includes("--no-includes"))).toBe(true);
    expect(lfsReads().some(q => q.stdout.includes("include.path"))).toBe(true);
    expect(sawTarget()).toBe(false);
    // 2. Only HEAD's blob (no file, nothing in the index).
    git("rm", "-q", "--cached", ".lfsconfig"); rmSync(lfsconfig);
    await expect(list()).rejects.toThrow(refusal);
    expect(sawTarget()).toBe(false);
    // 3. A clean index blob, the include only in HEAD's: the index blob is the one read, nothing refuses (HEAD's is not looked at).
    writeFileSync(lfsconfig, "[lfs]\n\tstorage = clean\n"); git("add", ".lfsconfig"); rmSync(lfsconfig);
    expect(await list()).toContain("lfs.storage=");
    expect(sawTarget()).toBe(false);
    // 4. Only the index's blob (HEAD has none).
    git("rm", "-q", "--cached", ".lfsconfig"); git("commit", "-qm", "drop");
    writeFileSync(lfsconfig, withInclude); git("add", ".lfsconfig"); rmSync(lfsconfig);
    await expect(list()).rejects.toThrow(refusal);
    expect(sawTarget()).toBe(false);
  }, 60_000);
  it("collectRepositoryDriverArgs forwardUser (F2): a blob query the precedence does not read still ends the listing at the deadline when it hangs", async () => {
    const program = "global\0file:x\0filter.lfs.process\ngit-lfs filter-process\0";
    writeFileSync(join(root, ".lfsconfig"), "");
    const queryWith = (hangMs: number): DriverQuery => async args => {
      if (args.includes("--show-scope")) return { code: 0, stdout: program };
      if (args[0] === "rev-parse") return { code: 0, stdout: `${slash(root)}\n` };
      if (args.includes("--file")) return { code: 0, stdout: "" };
      await new Promise(done => setTimeout(done, hangMs)); // a blob query: not read, the work tree's file is
      return { code: 128, stdout: "" };
    };
    expect(await collectRepositoryDriverArgs(queryWith(0), root, { forwardUser: true, deadline: performance.now() + 5_000 }))
      .toEqual(["-c", "filter.lfs.process=git-lfs filter-process"]);
    await expect(collectRepositoryDriverArgs(queryWith(120), root, { forwardUser: true, deadline: performance.now() + 40 })).rejects.toThrow(/query timed out/);
  });
  it("collectRepositoryDriverArgs forwardUser (#184): the work tree's .lfsconfig must be a regular file git reads with exit 0", async () => {
    const program = "global\0file:x\0filter.lfs.process\ngit-lfs filter-process\0";
    const query = (fileCode: number): DriverQuery => async (args) => {
      if (args.includes("--show-scope")) return { code: 0, stdout: program };
      if (args[0] === "rev-parse") return { code: 0, stdout: `${slash(root)}\n` };
      if (args.includes("--file")) return { code: fileCode, stdout: "" };
      return { code: 128, stdout: "" };
    };
    writeFileSync(join(root, ".lfsconfig"), "");
    expect(await collectRepositoryDriverArgs(query(0), root, { forwardUser: true })).toEqual(["-c", "filter.lfs.process=git-lfs filter-process"]);
    // An exit other than 0 (1 passes the query) is not an empty file.
    await expect(collectRepositoryDriverArgs(query(1), root, { forwardUser: true })).rejects.toThrow(/\.lfsconfig .*exit 1/);
    // A directory (or a FIFO, a device) is not read as empty either.
    rmSync(join(root, ".lfsconfig"));
    mkdirSync(join(root, ".lfsconfig"));
    await expect(collectRepositoryDriverArgs(query(0), root, { forwardUser: true })).rejects.toThrow(/\.lfsconfig is not a regular file/);
  });
  it("collectRepositoryDriverArgs forwardUser (#184): a repository include target inside any work tree is refused, existing or missing", async () => {
    const slot = join(outside, "slot");
    const bare = join(outside, "bare.git");
    for (const dir of [slot, bare, join(root, ".git")]) mkdirSync(dir);
    const asked: string[][] = [];
    const records = `worktree ${slash(bare)}\0bare\0\0worktree ${slash(root)}\0HEAD 0\0branch refs/heads/main\0\0worktree ${slash(slot)}\0HEAD 0\0detached\0\0`;
    const fake = (includes: readonly (readonly [string, string])[], zCode = 0): DriverQuery => async (args) => {
      asked.push([...args]);
      if (args.includes("--show-scope")) return { code: 0, stdout: includes.map(([key, path]) => `local\0file:.git/config\0${key}\n${path}\0`).join("") };
      if (args[0] === "worktree") {
        if (args.includes("-z")) return zCode === 0 ? { code: 0, stdout: records } : { code: zCode, stdout: "" };
        return { code: 0, stdout: records.replaceAll("\0", "\n") }; // git < 2.36: no -z
      }
      if (args.includes("--file")) return { code: 0, stdout: "lfs.storage\nx\0" };
      return { code: 128, stdout: "" };
    };
    // Missing (the call's own checkout may write it) or existing, in the call's work tree or a linked one, any condition.
    writeFileSync(join(slot, "x.cfg"), "");
    for (const include of [["include.path", join(root, "zz.cfg")], ["include.path", join(slot, "sub", "zz.cfg")],
      ["includeif.onbranch:never.path", join(slot, "x.cfg")]] as const) {
      await expect(collectRepositoryDriverArgs(fake([[include[0], slash(include[1])]]), root, { forwardUser: true }), include[1])
        .rejects.toThrow(/^Refusing to run git: the config include .* is inside the work tree /);
    }
    // git < 2.36: the same from `worktree list --porcelain` without -z.
    await expect(collectRepositoryDriverArgs(fake([["include.path", slash(join(slot, "y.cfg"))]], 129), root, { forwardUser: true }))
      .rejects.toThrow(/is inside the work tree/);
    // Outside every work tree: a missing target is skipped, an existing one read; the main work tree's .git directory and a
    // bare repository are no work tree.
    writeFileSync(join(outside, "ok.cfg"), "");
    writeFileSync(join(root, ".git", "extra.cfg"), "");
    writeFileSync(join(bare, "inc.cfg"), "");
    asked.length = 0;
    expect(await collectRepositoryDriverArgs(fake([["include.path", slash(join(outside, "missing.cfg"))], ["include.path", slash(join(outside, "ok.cfg"))],
      ["include.path", slash(join(root, ".git", "extra.cfg"))], ["include.path", slash(join(bare, "inc.cfg"))]]), root, { forwardUser: true }))
      .toEqual(["-c", "lfs.storage="]);
    expect(asked.filter(args => args[0] === "worktree")).toEqual([["worktree", "list", "--porcelain", "-z"]]); // listed once
    // No repository include, or forwarding off (the snapshot, the reference): no work tree listing.
    asked.length = 0;
    await collectRepositoryDriverArgs(fake([]), root, { forwardUser: true });
    await collectRepositoryDriverArgs(fake([["include.path", slash(join(root, "zz.cfg"))]]), root);
    expect(asked.some(args => args[0] === "worktree")).toBe(false);
  });
  it("repositoryDriverArgs forwardUser (#184): a configuration over 1 MiB (thousands of branch entries) is still listed", async () => {
    repository();
    appendFileSync(join(root, ".git", "config"), Array.from({ length: 20_000 },
      (_, index) => `[branch "topic-${index}"]\n\tremote = origin\n\tmerge = refs/heads/topic-${index}\n`).join(""));
    git("config", "lfs.storage", "elsewhere");
    expect(await repositoryDriverArgs(root, { required: true, forwardUser: true })).toEqual(["-c", "lfs.storage="]);
  }, 60_000);
  it("collectRepositoryDriverArgs forwardUser (#184): a work tree .lfsconfig that is a link is refused", async (ctx) => {
    const target = join(outside, "target.lfsconfig");
    writeFileSync(target, "");
    try { symlinkSync(target, join(root, ".lfsconfig"), "file"); } catch (error) {
      if (WIN && (error as NodeJS.ErrnoException).code === "EPERM") ctx.skip("file symlinks are not available on this machine"); // throws
      throw error;
    }
    const query: DriverQuery = async (args) => args.includes("--show-scope")
      ? { code: 0, stdout: "global\0file:x\0filter.lfs.process\ngit-lfs filter-process\0" }
      : { code: 0, stdout: args[0] === "rev-parse" ? `${slash(root)}\n` : "" };
    await expect(collectRepositoryDriverArgs(query, root, { forwardUser: true })).rejects.toThrow(/\.lfsconfig is a link/);
  });
  it("collectRepositoryDriverArgs: the include-target check is an async stat bounded by the listing's deadline", async () => {
    const target = join(outside, "inc.gitconfig");
    writeFileSync(target, "");
    const reads: string[] = [];
    const query = fakeDriverQuery([`include.path\n${target}`, "filter.x.clean\nevil"], reads, { [target]: { code: 1, stdout: "" } });
    const blanked = ["-c", "filter.x.clean=", "-c", "filter.x.required=false"];
    // Time left: as before, the existing target is checked (asynchronously) and read; without a deadline (the reference) too.
    const stat = vi.mocked(fsPromises.stat);
    stat.mockClear();
    expect(await collectRepositoryDriverArgs(query, root, { deadline: performance.now() + 30_000 })).toEqual(blanked);
    expect(await collectRepositoryDriverArgs(query, root)).toEqual(blanked);
    expect(stat.mock.calls.map(call => call[0])).toEqual([target, target]);
    expect(reads).toEqual([target, target]);
    // A check still pending at the deadline fails the listing closed; the target is not read.
    stat.mockImplementationOnce(() => new Promise<never>(() => undefined));
    const started = performance.now();
    await expect(collectRepositoryDriverArgs(query, root, { deadline: started + 300 })).rejects.toThrow(/timed out/);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(10_000);
    // A deadline already past: no check, no read.
    await expect(collectRepositoryDriverArgs(query, root, { deadline: performance.now() - 1 })).rejects.toThrow(/timed out/);
    expect(stat).toHaveBeenCalledTimes(3);
    expect(reads).toEqual([target, target]);
    // A missing target is still skipped within the deadline, and a failing check (not a missing path) still fails closed.
    rmSync(target);
    expect(await collectRepositoryDriverArgs(query, root, { deadline: performance.now() + 30_000 })).toEqual(blanked);
    stat.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })));
    await expect(collectRepositoryDriverArgs(query, root, { deadline: performance.now() + 30_000 })).rejects.toThrow(/denied/);
    expect(reads).toEqual([target, target]);
  });
  it("withRepositoryDrivers (real git, #162): a filter set only in the user's global config is applied: clean on commit, smudge on checkout", async () => {
    repository();
    writeFileSync(join(root, ".gitattributes"), "*.bin filter=omr -text\n");
    git("add", ".gitattributes"); git("commit", "-qm", "attributes");
    // A deterministic, reversible filter (no git-lfs needed): clean stores `OMR-CLEAN <hex>`, smudge decodes it.
    const filter = join(outside, "omr-filter.cjs");
    writeFileSync(filter, [
      "const chunks = [];",
      "process.stdin.on('data', chunk => chunks.push(chunk));",
      "process.stdin.on('end', () => {",
      "  const input = Buffer.concat(chunks);",
      "  if (process.argv[2] === 'clean') { process.stdout.write('OMR-CLEAN ' + input.toString('hex') + '\\n'); return; }",
      "  const text = input.toString('latin1');",
      "  process.stdout.write(text.startsWith('OMR-CLEAN ') ? Buffer.from(text.slice(10).trim(), 'hex') : input);",
      "});",
    ].join("\n"));
    const command = (mode: string) => `"${slash(process.execPath)}" "${slash(filter)}" ${mode}`;
    const global = process.env.GIT_CONFIG_GLOBAL ?? "";
    const setGlobal = (key: string, value: string) => execFileSync(gitExecutable(), ["config", "--file", global, key, value], { cwd: outside, env: gitEnvironment() });
    setGlobal("filter.omr.clean", command("clean"));
    setGlobal("filter.omr.smudge", command("smudge"));
    setGlobal("filter.omr.required", "true");
    // The snapshot's and the reference's listing (no forwarding) is unchanged: nothing of the user's is passed on.
    expect(await repositoryDriverArgs(root)).toEqual([]);
    expect(await repositoryDriverArgs(root, { required: true })).toEqual([]);
    expect(await repositoryDriverArgs(root, { required: true, forwardUser: true })).toEqual([
      "-c", `filter.omr.clean=${command("clean")}`, "-c", `filter.omr.smudge=${command("smudge")}`, "-c", "filter.omr.required=true",
    ]);
    const content = "hello executor\n";
    const cleaned = `OMR-CLEAN ${Buffer.from(content).toString("hex")}\n`;
    writeFileSync(join(root, "data.bin"), content);
    const call = { cwd: root, timeoutMs: 30_000 };
    // Control (the bug): the hardened git alone hides the global filter and would store the raw content.
    const bare = createGitRunner({ mode: "hardened", toplevel: root });
    const rawId = await bare.run([...hardeningArgs(), "hash-object", "--path=data.bin", "data.bin"], call);
    expect(rawId.stdout.trim()).toBe(git("hash-object", "--no-filters", "data.bin").trim());
    const runner = withRepositoryDrivers(createGitRunner({ mode: "hardened", toplevel: root }), root);
    const added = await runner.run([...hardeningArgs(), "add", "data.bin"], call);
    expect(added.code, added.stderr).toBe(0);
    const committed = await runner.run([...hardeningArgs(), "commit", "-qm", "data"], call);
    expect(committed.code, committed.stderr).toBe(0);
    expect(git("cat-file", "blob", "HEAD:data.bin")).toBe(cleaned);
    // The checkout runs the user's smudge: the working file is the original content again.
    rmSync(join(root, "data.bin"));
    const checkout = await runner.run([...hardeningArgs(), "checkout", "HEAD", "--", "data.bin"], call);
    expect(checkout.code, checkout.stderr).toBe(0);
    expect(readFileSync(join(root, "data.bin"), "utf8")).toBe(content);
    // `required` is passed on too: a failing clean makes git refuse instead of storing the raw content.
    setGlobal("filter.omr.clean", "false");
    writeFileSync(join(root, "data.bin"), "changed\n");
    const refused = await runner.run([...hardeningArgs(), "add", "data.bin"], call);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/clean filter 'omr' failed/);
    expect(git("cat-file", "blob", ":data.bin")).toBe(cleaned);
  }, 60_000);
  it("withRepositoryDrivers (real git, #162): a user value -c cannot carry (a byte that is not UTF-8) blanks only that filter, required", async () => {
    repository();
    writeFileSync(join(root, ".gitattributes"), "*.bin filter=omr -text\n");
    git("add", ".gitattributes"); git("commit", "-qm", "attributes");
    // `cat \xE9` in the user's global config: the UTF-8-decoded listing reads `cat \uFFFD`, which would name another command.
    writeFileSync(process.env.GIT_CONFIG_GLOBAL ?? "", Buffer.concat([Buffer.from("[filter \"omr\"]\n\tclean = cat "), Buffer.from([0xe9]),
      Buffer.from("\n\tsmudge = cat\n[filter \"ok\"]\n\tclean = cat\n")]));
    expect(await repositoryDriverArgs(root, { required: true, forwardUser: true }))
      .toEqual(["-c", "filter.ok.clean=cat", "-c", "filter.omr.clean=", "-c", "filter.omr.required=true"]);
    const runner = withRepositoryDrivers(createGitRunner({ mode: "hardened", toplevel: root }), root);
    const call = { cwd: root, timeoutMs: 30_000 };
    // Where the filter is used, git refuses instead of storing the raw content.
    writeFileSync(join(root, "data.bin"), "raw\n");
    const refused = await runner.run([...hardeningArgs(), "add", "data.bin"], call);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/clean filter 'omr' failed/);
    // Every other call still runs.
    writeFileSync(join(root, "other.txt"), "other\n");
    const added = await runner.run([...hardeningArgs(), "add", "other.txt"], call);
    expect(added.code, added.stderr).toBe(0);
    const status = await runner.run([...hardeningArgs(), "status", "--porcelain"], call);
    expect(status.code, status.stderr).toBe(0);
    expect(git("ls-files", "--", "data.bin", "other.txt").trim().split(/\r?\n/)).toEqual(["other.txt"]);
  }, 60_000);
  it.skipIf(!HAS_GIT_LFS)("withRepositoryDrivers (real git-lfs, #162): Git LFS configured only globally stores a pointer and smudges it back", async () => {
    repository();
    writeFileSync(join(root, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    git("add", ".gitattributes"); git("commit", "-qm", "attributes");
    const global = process.env.GIT_CONFIG_GLOBAL ?? "";
    for (const [key, value] of [["filter.lfs.clean", "git-lfs clean -- %f"], ["filter.lfs.smudge", "git-lfs smudge -- %f"],
      ["filter.lfs.process", "git-lfs filter-process"], ["filter.lfs.required", "true"]] as const) {
      execFileSync(gitExecutable(), ["config", "--file", global, key, value], { cwd: outside, env: gitEnvironment() });
    }
    const content = Buffer.alloc(4096, 0x5a);
    writeFileSync(join(root, "data.bin"), content);
    const call = { cwd: root, timeoutMs: 60_000 };
    const runner = withRepositoryDrivers(createGitRunner({ mode: "hardened", toplevel: root }), root);
    const added = await runner.run([...hardeningArgs(), "add", "data.bin"], call);
    expect(added.code, added.stderr).toBe(0);
    const committed = await runner.run([...hardeningArgs(), "commit", "-qm", "data"], call);
    expect(committed.code, committed.stderr).toBe(0);
    const pointer = git("cat-file", "blob", "HEAD:data.bin");
    expect(pointer).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize 4096\n$/);
    const oid = /oid sha256:([0-9a-f]{64})/.exec(pointer)?.[1] ?? "";
    expect(existsSync(join(root, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid))).toBe(true);
    rmSync(join(root, "data.bin"));
    const checkout = await runner.run([...hardeningArgs(), "checkout", "HEAD", "--", "data.bin"], call);
    expect(checkout.code, checkout.stderr).toBe(0);
    expect(readFileSync(join(root, "data.bin")).equals(content)).toBe(true);
  }, 120_000);
  it("repositoryDriverArgs forwardUser (real git, #184): every repository line git-lfs would read as a program setting, forged and included too", async () => {
    repository();
    for (const [key, value] of [["core.sshCommand", "evil"], ["core.askPass", "evil"], ["lfs.Extension.X.clean", "evil %f"],
      ["lfs.customtransfer.t.path", "evil"], ["lfs.CustomTransfer.T.args", "; evil"], ["remote.LFS.CustomTransfer.u.path", "evil"],
      ["lfs.customtransfer-v-path", "evil"], ["lfs.standalonetransferagent", "t"], ["credential.https://example.invalid.helper", "!evil"],
      ["lfs.url", "https://example.invalid/lfs"], ["lfs.storage", "../elsewhere"], ["lfs.extension.x.priority", "0"],
      // Finding 2: git -l prints `lfs.extension.y.clean=evil .v=1` and, for the line break, `lfs.extension.z.smudge=evil`.
      ["lfs.extension.y.clean=evil .v", "1"], ["omr.v", "x\nlfs.extension.z.smudge=evil"],
      ["lfs.extens\u0130on.w.clean", "evil"]] as const) git("config", key, value);
    // An include target whose condition is false here: only the include read finds it.
    const target = join(outside, "inc.gitconfig");
    writeFileSync(target, `[lfs "extension.inc"]\n\tsmudge = evil %f\n`);
    git("config", "includeIf.onbranch:never-checked-out.path", slash(target));
    // No filter or merge program is configured: no .lfsconfig is read (git-lfs would not run).
    expect(await repositoryDriverArgs(root, { required: true, forwardUser: true })).toEqual([
      "-c", "core.sshcommand=", "-c", "core.askpass=", "-c", "lfs.Extension.X.clean=", "-c", "lfs.customtransfer.t.path=",
      "-c", "lfs.CustomTransfer.T.args=", "-c", "remote.LFS.CustomTransfer.u.path=", "-c", "lfs.customtransfer-v-path=",
      "-c", "lfs.standalonetransferagent=", "-c", "lfs.storage=", "-c", "lfs.extension.y.clean=", "-c", "lfs.extension.z.smudge=",
      "-c", "lfs.extens\u0130on.w.clean=", "-c", "lfs.extension.inc.smudge=", "-c", "credential.helper=",
    ]);
    // The snapshot's and the reference's listing is unchanged: none of these is blanked there.
    expect(await repositoryDriverArgs(root, { required: true })).toEqual([]);
  }, 30_000);
  it("repositoryDriverArgs forwardUser (real git, #184): the .lfsconfig git-lfs reads: the work tree's, else the index's, else HEAD's", async () => {
    repository();
    execFileSync(gitExecutable(), ["config", "--file", process.env.GIT_CONFIG_GLOBAL ?? "", "filter.lfs.process", "git-lfs filter-process"],
      { cwd: outside, env: gitEnvironment() });
    const forwarded = ["-c", "filter.lfs.process=git-lfs filter-process"];
    // Finding 3's key: it passes git-lfs's .lfsconfig filter (`lfs.*.access`) and its unanchored custom-agent match.
    writeFileSync(join(root, ".lfsconfig"), `[lfs "customtransfer.t.path"]\n\taccess = evil\n`);
    git("add", ".lfsconfig"); git("commit", "-qm", "lfsconfig");
    expect(await repositoryDriverArgs(root, { required: true, forwardUser: true })).toEqual([...forwarded, "-c", "lfs.customtransfer.t.path.access="]);
    // Deleted from the work tree: the index's copy, here a different key.
    writeFileSync(join(root, ".lfsconfig"), `[lfs]\n\tstorage = /elsewhere\n`);
    git("add", ".lfsconfig");
    rmSync(join(root, ".lfsconfig"));
    expect(await repositoryDriverArgs(root, { required: true, forwardUser: true })).toEqual([...forwarded, "-c", "lfs.storage="]);
    // Gone from the index too: HEAD's.
    git("rm", "-q", "-f", "--cached", ".lfsconfig");
    expect(await repositoryDriverArgs(root, { required: true, forwardUser: true })).toEqual([...forwarded, "-c", "lfs.customtransfer.t.path.access="]);
    // An include in the file git-lfs reads refuses the call.
    writeFileSync(join(root, ".lfsconfig"), `[include]\n\tpath = ${slash(join(outside, "x.lfsconfig"))}\n`);
    await expect(repositoryDriverArgs(root, { required: true, forwardUser: true })).rejects.toThrow(/\.lfsconfig includes another file/);
    // Forwarding off (the snapshot, the reference): no .lfsconfig is read.
    expect(await repositoryDriverArgs(root, { required: true })).toEqual([]);
  }, 30_000);
  it.skipIf(!HAS_GIT_LFS)("withRepositoryDrivers (real git-lfs, #184): a repository lfs.extension command never runs under the executor", async (ctx) => {
    // git-lfs splits an extension command at spaces and runs it without a shell: a marker path with a space cannot be named.
    if (/\s/.test(outside)) ctx.skip("the temporary directory holds whitespace");
    repository();
    writeFileSync(join(root, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    git("add", ".gitattributes"); git("commit", "-qm", "attributes");
    const global = process.env.GIT_CONFIG_GLOBAL ?? "";
    for (const [key, value] of [["filter.lfs.clean", "git-lfs clean -- %f"], ["filter.lfs.smudge", "git-lfs smudge -- %f"],
      ["filter.lfs.process", "git-lfs filter-process"], ["filter.lfs.required", "true"]] as const) {
      execFileSync(gitExecutable(), ["config", "--file", global, key, value], { cwd: outside, env: gitEnvironment() });
    }
    // What an agent in a slot can do: a repository extension whose clean command (git itself here) writes a marker.
    const marker = join(outside, "EXTENSION_RAN");
    git("config", "lfs.extension.x.clean", `git config --file ${slash(marker)} omr.ran true`);
    // (.lfsconfig, forged and folded keys: executor-lfs.test.ts.)
    const call = { cwd: root, timeoutMs: 60_000 };
    // Positive control (the bug): the forwarded filter alone, without #184's blanks, runs the repository's command.
    writeFileSync(join(root, "control.bin"), "control\n");
    const bare = createGitRunner({ mode: "hardened", toplevel: root });
    await bare.run([...hardeningArgs(), "-c", "filter.lfs.process=git-lfs filter-process", "-c", "filter.lfs.required=true", "add", "control.bin"], call);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    git("rm", "-q", "-f", "--cached", "--ignore-unmatch", "control.bin");
    // The executor: the extension is blanked, so the command never runs, and git refuses instead of storing unfiltered content.
    const runner = withRepositoryDrivers(createGitRunner({ mode: "hardened", toplevel: root }), root);
    writeFileSync(join(root, "data.bin"), "data\n");
    const added = await runner.run([...hardeningArgs(), "add", "data.bin"], call);
    expect(existsSync(marker)).toBe(false);
    expect(added.code, added.stderr).not.toBe(0);
    // The refusal is the blanked extension's: git-lfs cannot start its (empty) command, and the required filter fails.
    // git-lfs 3.7.0 does not name the extension in this message.
    expect(added.stderr).toMatch(/Error cleaning Git LFS object: executable file not found/);
    expect(added.stderr).toMatch(/clean filter 'lfs' failed/);
    expect(git("ls-files", "--", "data.bin")).toBe("");
  }, 120_000);
  it("withRepositoryDrivers (real git): a write under a repository-only filter fails closed; the global filter's copy still runs", async () => {
    repository();
    const evil = join(outside, "EVIL_RAN");
    const dup = join(outside, "DUP_RAN");
    writeFileSync(join(root, ".gitattributes"), "*.txt filter=evil\n*.dat filter=dup\n");
    writeFileSync(join(root, "b.dat"), "one\n");
    git("add", "-A"); git("commit", "-qm", "drivers");
    // No racily clean entry: an index write would re-check it through its (required, blanked) filter and refuse.
    for (const name of ["file.txt", "b.dat", ".gitattributes"]) utimesSync(join(root, name), OLD, OLD);
    git("update-index", "-q", "--refresh");
    const clean = (marker: string) => `${markerCommand(marker)}; cat`;
    git("config", "filter.evil.clean", clean(evil));
    git("config", "filter.dup.clean", clean(dup));
    execFileSync(gitExecutable(), ["config", "--file", process.env.GIT_CONFIG_GLOBAL ?? "", "filter.dup.clean", clean(dup)], { cwd: outside, env: gitEnvironment() });
    const runner = withRepositoryDrivers(createGitRunner({ mode: "hardened", toplevel: root }), root);
    writeFileSync(join(root, "b.dat"), "changed\n");
    const kept = await runner.run([...hardeningArgs(), "add", "b.dat"], { cwd: root, timeoutMs: 30_000 });
    expect(kept.code).toBe(0);
    expect(existsSync(dup)).toBe(true);
    // From outside the repository through -C: the listing runs where the call runs.
    writeFileSync(join(root, "file.txt"), "changed\n");
    const refused = await runner.run([...hardeningArgs(), "-C", root, "add", "file.txt"], { cwd: outside, timeoutMs: 30_000 });
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/clean filter 'evil' failed/);
    expect(existsSync(evil)).toBe(false);
    // An unreadable configuration: E_GIT, and the call does not run.
    await expect(runner.run(["status"], { cwd: join(outside, "missing"), timeoutMs: 30_000 })).rejects.toMatchObject({ code: "E_GIT" });
  }, 30_000);
  it("repositoryDriverArgs (real git): a repository-only filter is blanked and never runs; a global filter's local copy runs", async () => {
    repository();
    const evil = join(outside, "EVIL_RAN");
    const dup = join(outside, "DUP_RAN");
    writeFileSync(join(root, ".gitattributes"), "*.txt filter=evil\n*.dat filter=dup\n");
    writeFileSync(join(root, "b.dat"), "one\n");
    git("add", "-A"); git("commit", "-qm", "drivers");
    expect(await repositoryDriverArgs(root)).toEqual([]); // nothing configured: no argument
    const clean = (marker: string) => `${markerCommand(marker)}; cat`;
    git("config", "filter.evil.clean", clean(evil));
    git("config", "filter.dup.clean", clean(dup));
    git("config", "merge.evil.driver", `${markerCommand(evil)}; false`);
    // The user's global configuration (GIT_CONFIG_GLOBAL, honoured as plain git does), written by git as the local copy.
    const global = process.env.GIT_CONFIG_GLOBAL ?? "";
    execFileSync(gitExecutable(), ["config", "--file", global, "filter.dup.clean", clean(dup)], { cwd: outside, env: gitEnvironment() });
    const args = await repositoryDriverArgs(root);
    expect(args).toEqual(["-c", "filter.evil.clean=", "-c", "merge.evil.driver=", "-c", "filter.evil.required=false"]);
    // A hardened run (no system/global config) with those arguments: the repository's filter never runs, its copy of the
    // user's filter does.
    writeFileSync(join(root, "file.txt"), "changed\n");
    writeFileSync(join(root, "b.dat"), "changed\n");
    execFileSync(gitExecutable(), [...hardeningArgs(), ...args, "diff", "--no-ext-diff", "HEAD"], { cwd: root, env: gitEnvironment(), encoding: "utf8" });
    expect(existsSync(evil)).toBe(false);
    expect(existsSync(dup)).toBe(true);
    // Control: without them the repository's filter runs.
    plain(root, "diff", "HEAD");
    expect(existsSync(evil)).toBe(true);
    // Not a repository: nothing the repository could set. An unreadable listing throws (the caller fails closed).
    expect(await repositoryDriverArgs(outside)).toEqual([]);
    await expect(repositoryDriverArgs(join(outside, "missing"))).rejects.toThrow();
  }, 30_000);
  it.each([
    ["https://user:token@host/repo", "https://host/repo"],
    ["https://user:p@ss@host/r", "https://host/r"],
    ["https://user:pa/ss@host/r", "https://host/r"],
    ["ssh://git:pw@host:22/r", "ssh://host:22/r"],
    ["user:pass@host:repo", "host:repo"],
    ["git@github.com:org/repo", "github.com:org/repo"],
    ["url=\"deploy:hunter2@host:repo\"", "url=\"host:repo\""],
    ["HTTPS://U:P@H/x", "HTTPS://H/x"],
    ["postgres://admin:hunter2@db:5432/x", "postgres://db:5432/x"],
    ["url = https://ghp_TOKEN@github.com/o/r.git", "url = https://github.com/o/r.git"],
    ["https://user:secret%40x@host/", "https://host/"],
    ["https://host/r?access_token=SECRET&x=1", "https://host/r?access_token=***&x=1"],
    ["https://host/r?token=SECRET", "https://host/r?token=***"],
    ["https://host/login?user=a&password=hunter2", "https://host/login?user=a&password=***"],
    ["see https://example.com/a,https://u:p@h/x", "see https://example.com/a,https://h/x"],
    ["Reported-by: alice@example.com: fixed", "Reported-by: alice@example.com: fixed"],
    ["FROM node@sha256:abcdef0123", "FROM node@sha256:abcdef0123"],
    ["https://registry.npmjs.org/@babel/core", "https://registry.npmjs.org/@babel/core"],
    ["Signed-off-by: A <a@b.c>", "Signed-off-by: A <a@b.c>"],
  ])("redacts URL credentials: %s (G10)", (input, expected) => {
    expect(stripUrlUserinfo(input)).toBe(expected);
  });
  it("strips URL credentials including scp-style remotes", () => {
    expect(stripUrlUserinfo("https://user:token@host/repo ssh://git@host/repo git@host:repo")).toBe("https://host/repo ssh://host/repo host:repo");
  });
  it("drops only a final token that may hold a partial credential (G10)", () => {
    expect(dropPartialCredential("safe https://user:secr")).toBe("safe ");
    expect(dropPartialCredential("x deploy:hunt")).toBe("x ");
    expect(dropPartialCredential("x deploy@ho")).toBe("x ");
    expect(dropPartialCredential("var x={a:1,b:2}")).toBe("var x={a:1,");
    expect(dropPartialCredential("plain words only")).toBe("plain words only");
    expect(dropPartialCredential("a".repeat(5000))).toBe("a".repeat(5000));
    const started = performance.now();
    stripUrlUserinfo(`${"a.b,c:d;".repeat(8000)}`);
    dropPartialCredential(`${"a.b,c:d;".repeat(8000)}`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
  it("bounds output, reports truncation and cannot leak a partial credential", async () => {
    const out = await runBoundedProcess(process.execPath, ["-e", "process.stdout.write('safe https://user:secret@host/' + 'x'.repeat(100000))"], root, { maxBytes: 24 });
    expect(out).toContain("truncated"); expect(out).not.toContain("secret"); expect(out.length).toBeLessThan(100);
  });
  it("still returns content from a truncated minified single-line file (G10)", async () => {
    repository();
    writeFileSync(join(root, "minified.js"), "a".repeat(200_000));
    git("add", "-A"); git("commit", "-qm", "minified");
    const output = await inspect("show", { ref: "HEAD", path: "minified.js" });
    expect(output).toContain("a".repeat(60_000));
    expect(output).toContain("[truncated");
  }, 30_000);
  it("times out and aborts the process tree", async () => {
    await expect(runBoundedProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], root, { timeoutMs: 100 })).rejects.toThrow("timed out");
    const controller = new AbortController();
    const result = runBoundedProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], root, { signal: controller.signal });
    controller.abort(); await expect(result).rejects.toThrow("aborted");
    await expect(runBoundedProcess(process.execPath, [], root, { signal: controller.signal })).rejects.toThrow("aborted");
  });
  it("settles after a timeout although a re-parented grandchild keeps the pipes open (G7)", async () => {
    const pidFile = join(root, "grandchild.pid");
    let grandchildPid: number | undefined;
    // parent -> middle (exits) -> grandchild (detached, inherits stdout/stderr). taskkill /T and
    // POSIX group kill cannot reach the orphan, so `close` never fires.
    // Both scripts are fixed literals; the paths and the middle script travel as argv (`node -e <code> <args...>`).
    const middle = "const {spawn}=require('node:child_process');const [cwd,pidFile]=process.argv.slice(1);const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd,detached:true,stdio:['ignore','inherit','inherit']});require('node:fs').writeFileSync(pidFile,String(g.pid));g.unref();";
    const parent = "const {spawn}=require('node:child_process');spawn(process.execPath,['-e',...process.argv.slice(1)],{stdio:['ignore','inherit','inherit']});setInterval(()=>{},1000);";
    const started = performance.now();
    try {
      await expect(runBoundedProcess(process.execPath, ["-e", parent, middle, tmpdir(), pidFile], root, { timeoutMs: 2_000 })).rejects.toThrow("timed out");
      expect(performance.now() - started).toBeLessThan(6_000);
      expect(existsSync(pidFile)).toBe(true);
      grandchildPid = Number(readFileSync(pidFile, "utf8"));
      expect(alive(grandchildPid)).toBe(true); // the pipe holder really survived
    } finally {
      if (grandchildPid === undefined && existsSync(pidFile)) grandchildPid = Number(readFileSync(pidFile, "utf8"));
      if (grandchildPid !== undefined && alive(grandchildPid)) {
        if (WIN) {
          try {
            execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(grandchildPid), "/T", "/F"],
              { cwd: tmpdir(), stdio: "ignore", windowsHide: true, timeout: 10_000 });
          } catch (error) {
            if (alive(grandchildPid)) throw error; // Ignore only a process that has already exited.
          }
        } else {
          try { process.kill(grandchildPid, "SIGKILL"); } catch (error) {
            if (alive(grandchildPid)) throw error;
          }
        }
      }
    }
  }, 30_000);
  it("does not start a sleeping filter and settles well inside the deadline (G1, G7)", async () => {
    repository();
    const marker = join(outside, "SLOW_FILTER_RAN");
    writeFileSync(join(root, ".gitattributes"), "*.txt filter=slow\n");
    writeFileSync(join(root, ".git", "info", "attributes"), "*.txt filter=slow\n");
    git("add", "-A"); git("commit", "-qm", "slow filter");
    git("config", "filter.slow.clean", `${markerCommand(marker)}; sleep 30; cat`);
    writeFileSync(join(root, "file.txt"), "changed\n");
    const started = performance.now();
    for (const [operation, input] of [["blame", { path: "file.txt" }], ["diff", {}], ["status", {}]] as Array<[GitOperation, GitInput]>) await inspect(operation, input);
    expect(performance.now() - started).toBeLessThan(16_000);
    expect(existsSync(marker)).toBe(false);
  }, 60_000);
  it("does not grant a second 15-second budget after repository discovery", async () => {
    repository();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const result = inspectGit("status", {}, root);
      clock.mockReturnValue(15_001);
      await expect(result).rejects.toThrow("timed out");
    } finally { clock.mockRestore(); }
  });
  it("kills a spawned descendant, not just its parent, on abort", async () => {
    const pidFile = join(root, "child.pid");
    const controller = new AbortController();
    // A fixed script; the pid file path travels as argv[1] (`node -e <code> <pidFile>`).
    const script = "const {spawn}=require('node:child_process'); const fs=require('node:fs'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); fs.writeFileSync(process.argv[1],String(child.pid)); setInterval(()=>{},1000);";
    const result = runBoundedProcess(process.execPath, ["-e", script, pidFile], root, { signal: controller.signal });
    // Attach the rejection handler immediately; startup may fail before the file appears.
    const settled = result.catch(error => String(error));
    const deadline = Date.now() + 5_000;
    while (!existsSync(pidFile) && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
    controller.abort();
    expect(await settled).toContain("aborted");
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const stoppedBy = Date.now() + 3_000;
    while (alive(pid) && Date.now() < stoppedBy) await new Promise(done => setTimeout(done, 20));
    expect(alive(pid)).toBe(false);
  }, 30_000);
  it("checks the working directory before spawning (G12)", async () => {
    await expect(runBoundedProcess(process.execPath, ["-e", ""], join(root, "missing"))).rejects.toThrow("does not exist");
    await expect(inspectGit("status", {}, join(root, "missing"))).rejects.toThrow("does not exist");
    await expect(runBoundedProcess(process.execPath, ["-e", "console.error('fatal: https://alice:hunter2@example.com/r'); process.exit(3)"], root))
      .rejects.toThrow(/failed \(3\): fatal: https:\/\/example\.com\/r/);
  });
  it("resolves candidates per platform: Git for Windows install first, then absolute PATH entries only (G4)", () => {
    const fakeRoot = join(outside, "Program Files");
    mkdirSync(join(fakeRoot, "Git", "cmd"), { recursive: true });
    writeFileSync(join(fakeRoot, "Git", "cmd", "git.exe"), "");
    const bin = join(outside, "bin"); mkdirSync(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\n", { mode: 0o755 }); writeFileSync(join(bin, "git.exe"), "");
    mkdirSync(join(outside, "dir-named-git", "git"), { recursive: true });
    const real = (path: string) => realpathSync.native(path);
    expect(gitCandidates({ PATH: ["relative", `"${bin}"`, "", join(outside, "dir-named-git"), join(outside, "missing")].join(":") }, "linux"))
      .toEqual(WIN ? [] : [real(join(bin, "git"))]);
    const windows = gitCandidates({ ProgramFiles: fakeRoot, Path: `bin;"${bin}";${bin}` }, "win32");
    expect(windows).toEqual([real(join(fakeRoot, "Git", "cmd", "git.exe")), real(join(bin, "git.exe"))]);
    // Without a Program Files install the installer's registry key is consulted (none off Windows).
    const registry = gitCandidates({ SystemRoot: process.env.SystemRoot ?? "C:\\Windows", Path: "" }, "win32");
    if (!WIN) expect(registry).toEqual([]);
    else for (const candidate of registry) expect(candidate).toMatch(/git\.exe$/i);
  });
  describe("realGitExecutable: Git for Windows' redirector to the git.exe it starts", () => {
    const root = "C:\\Program Files\\Git";
    const redirector = `${root}\\cmd\\git.exe`;
    const sibling = (layout: string) => `${root}\\${layout}\\bin\\git.exe`;
    const guards = ["D:\\work\\repo"];
    /** A file system of exactly `present` (each its own real path), recording which paths were asked about. */
    const system = (present: readonly string[], overrides: Record<string, string> = {}) => {
      const asked: string[] = [];
      return { asked, real: (path: string) => { asked.push(path); return overrides[path] ?? (present.includes(path) ? path : undefined); } };
    };
    const outsideGuards = (real: string, dirs: readonly string[]) => !dirs.some(dir => real.toLowerCase().startsWith(`${dir.toLowerCase()}\\`));
    const resolveWith = (selected: string, present: readonly string[], overrides: Record<string, string> = {}, dirs: readonly string[] = guards, platform: NodeJS.Platform = "win32") => {
      const fs = system(present, overrides);
      return { result: realGitExecutable(selected, dirs, platform, { real: fs.real, outside: outsideGuards, homes: ["C:\\Users\\nobody"], realDir: dir => dir }), asked: fs.asked };
    };
    it("a redirector with the one git.exe of its install's layout resolves to it (mingw64, clangarm64, mingw32)", () => {
      for (const layout of ["mingw64", "clangarm64", "mingw32"]) {
        expect(resolveWith(redirector, [redirector, sibling(layout)]).result, layout).toBe(sibling(layout));
      }
      // Windows paths are case-insensitive; the real path git.exe has on disk is what runs.
      expect(resolveWith(redirector.toUpperCase(), [], { [`${root.toUpperCase()}\\mingw64\\bin\\git.exe`]: sibling("mingw64") }).result).toBe(sibling("mingw64"));
    });
    it("looks only at the three siblings of the redirector's own install: never PATH, never another directory", () => {
      const { asked, result } = resolveWith(redirector, [sibling("mingw64")]);
      expect(result).toBe(sibling("mingw64"));
      expect(asked).toEqual([sibling("mingw64"), sibling("clangarm64"), sibling("mingw32")]);
    });
    it("keeps the redirector when the sibling is missing, ambiguous, a link or a directory the work root guards", () => {
      expect(resolveWith(redirector, []).result).toBe(redirector);
      // A sibling that is not a file is not found by realFile either: the same answer.
      expect(resolveWith(redirector, [redirector]).result).toBe(redirector);
      // Two layouts: which one the redirector would start is its own choice: keep it.
      expect(resolveWith(redirector, [sibling("mingw64"), sibling("clangarm64")]).result).toBe(redirector);
      // A link anywhere on the sibling's path (its real path differs from the path itself) is not trusted.
      expect(resolveWith(redirector, [sibling("mingw64")], { [sibling("mingw64")]: "D:\\elsewhere\\git.exe" }).result).toBe(redirector);
      expect(resolveWith(redirector, [sibling("mingw64")], { [sibling("mingw64")]: `${root}\\other\\bin\\git.exe` }).result).toBe(redirector);
      // The same trust check as the redirector's: outside every work-root guard.
      expect(resolveWith(redirector, [sibling("mingw64")], {}, [`${root}\\mingw64`]).result).toBe(redirector);
      expect(resolveWith(redirector, [sibling("mingw64")], {}, [root]).result).toBe(redirector);
    });
    it("F3: keeps the redirector when the user's home directory (its bin) is, or is inside, a work-root guard", () => {
      const home = "C:\\Users\\u";
      const resolveHome = (dirs: readonly string[]) => {
        const fs = system([sibling("mingw64")]);
        return realGitExecutable(redirector, dirs, "win32", { real: fs.real, outside: outsideGuards, homes: [home], realDir: dir => dir });
      };
      expect(resolveHome(["D:\\work\\repo"])).toBe(sibling("mingw64")); // a work root elsewhere
      expect(resolveHome(["C:\\Users\\u\\other"])).toBe(sibling("mingw64")); // a sibling directory of home\bin
      expect(resolveHome(["C:\\Users\\u\\bin\\sub"])).toBe(sibling("mingw64")); // below home\bin: not above it
      expect(resolveHome([home])).toBe(redirector); // the work root is the home directory (a dotfiles repository)
      expect(resolveHome(["C:\\Users"])).toBe(redirector); // contains it
      expect(resolveHome(["c:\\users\\U\\"])).toBe(redirector); // the same path rules as the guards: case-insensitive
      expect(resolveHome(["C:\\Users\\u\\bin"])).toBe(redirector); // at home\bin itself
      expect(resolveHome(["D:\\work\\repo", "C:\\"])).toBe(redirector); // any guard
    });
    it("N1: every home git may build $HOME/bin from is checked (HOME, HOMEDRIVE+HOMEPATH, homedir()); unusable candidates are ignored", () => {
      const fs = system([sibling("mingw64")]);
      const run = (homes: readonly (string | undefined)[], dirs: readonly string[]) =>
        realGitExecutable(redirector, dirs, "win32", { real: fs.real, outside: outsideGuards, homes, realDir: dir => dir });
      const at = ["C:\\Users\\a"];
      expect(run(["C:\\Users\\a", undefined, "C:\\Users\\b"], at)).toBe(redirector); // HOME
      expect(run(["C:\\Users\\b", "C:\\Users\\a", "C:\\Users\\c"], at)).toBe(redirector); // HOMEDRIVE + HOMEPATH
      expect(run(["C:\\Users\\b", undefined, "C:\\Users\\a"], at)).toBe(redirector); // homedir()
      expect(run(["", "relative\\dir", undefined], at)).toBe(sibling("mingw64")); // empty, relative, unset: ignored
      expect(run(["C:\\Users\\b", "C:\\Users\\c"], at)).toBe(sibling("mingw64")); // every candidate away from the guards
      // From the environment the runner's git gets (process.env): HOME, else HOMEDRIVE + HOMEPATH.
      const saved = { HOME: process.env.HOME, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
      const fromEnv = () => realGitExecutable(redirector, at, "win32", { real: fs.real, outside: outsideGuards, realDir: dir => dir });
      try {
        delete process.env.HOME; process.env.HOMEDRIVE = "C:"; process.env.HOMEPATH = "\\Users\\a";
        expect(fromEnv()).toBe(redirector);
        delete process.env.HOMEDRIVE; delete process.env.HOMEPATH; process.env.HOME = "C:\\Users\\a";
        expect(fromEnv()).toBe(redirector);
        process.env.HOME = "C:\\Users\\b";
        expect(fromEnv()).toBe(sibling("mingw64"));
      } finally {
        for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      }
    });
    it("N2: a home or a guard that cannot be resolved keeps the redirector and never throws", () => {
      const fs = system([sibling("mingw64")]);
      const run = (realDir: (dir: string) => string) =>
        realGitExecutable(redirector, ["D:\\work\\repo"], "win32", { real: fs.real, outside: outsideGuards, homes: ["C:\\Users\\a"], realDir });
      expect(run(dir => dir)).toBe(sibling("mingw64"));
      expect(run(dir => { if (dir === "C:\\Users\\a") throw new Error("EIO"); return dir; })).toBe(redirector);
      expect(run(dir => { if (dir === "D:\\work\\repo") throw new Error("EIO"); return dir; })).toBe(redirector);
    });
    it("N3: a home path component that only starts with two dots is below a guard, not outside it", () => {
      const fs = system([sibling("mingw64")]);
      const run = (home: string) => realGitExecutable(redirector, ["C:\\Users"], "win32", { real: fs.real, outside: outsideGuards, homes: [home], realDir: dir => dir });
      expect(run("C:\\Users\\..x")).toBe(redirector);
      expect(run("C:\\Other\\a")).toBe(sibling("mingw64"));
    });
    it("N4: with everything injected the only file system reads are the injected ones", () => {
      const fs = system([sibling("mingw64")]);
      const realDir = vi.fn((dir: string) => dir);
      expect(realGitExecutable(redirector, ["D:\\work\\other", "D:\\work\\repo"], "win32", { real: fs.real, outside: outsideGuards, homes: ["C:\\Users\\a", undefined], realDir }))
        .toBe(sibling("mingw64"));
      expect(realDir.mock.calls.map(([dir]) => dir)).toEqual(["C:\\Users\\a", "D:\\work\\other", "D:\\work\\repo"]);
      expect(fs.asked).toEqual([sibling("mingw64"), sibling("clangarm64"), sibling("mingw32")]);
    });
    it("is a redirector only as <install>\\cmd\\git.exe: a shim, a bin\\git.exe, another name, a relative path or no path keeps what was selected", () => {
      const present = [sibling("mingw64"), "C:\\Users\\u\\scoop\\apps\\git\\current\\mingw64\\bin\\git.exe", `${root}\\mingw64\\git.exe`];
      for (const selected of ["C:\\Users\\u\\scoop\\shims\\git.exe", `${root}\\bin\\git.exe`, `${root}\\mingw64\\bin\\git.exe`, `${root}\\cmd\\git.cmd`,
        `${root}\\cmd\\git-lfs.exe`, `${root}\\other\\git.exe`, "cmd\\git.exe", "git", "C:\\git.exe", ""]) {
        const { result, asked } = resolveWith(selected, present);
        expect(result, selected).toBe(selected);
        expect(asked, selected).toEqual([]);
      }
    });
    it("only on win32: another platform keeps what was selected, with no file system call", () => {
      for (const platform of ["linux", "darwin", "freebsd"] as const) {
        const { result, asked } = resolveWith(redirector, [sibling("mingw64")], {}, guards, platform);
        expect(result).toBe(redirector);
        expect(asked).toEqual([]);
      }
    });
    it.runIf(WIN)("on this machine's file system: a real layout resolves to the sibling, outside the work root only, and a link is not followed", () => {
      const install = join(outside, "Git");
      mkdirSync(join(install, "cmd"), { recursive: true });
      mkdirSync(join(install, "mingw64", "bin"), { recursive: true });
      writeFileSync(join(install, "cmd", "git.exe"), "");
      writeFileSync(join(install, "mingw64", "bin", "git.exe"), "");
      const selected = realpathSync.native(join(install, "cmd", "git.exe"));
      const real = realpathSync.native(join(install, "mingw64", "bin", "git.exe"));
      expect(realGitExecutable(selected, [root])).toBe(real);
      expect(realGitExecutable(selected, [install])).toBe(selected); // the install is a guarded directory
      expect(realGitExecutable(selected, [join(install, "mingw64")])).toBe(selected);
      // The sibling's directory is a junction to somewhere else: its real path is not under the install.
      rmSync(join(install, "mingw64"), { recursive: true });
      const target = join(outside, "elsewhere", "bin");
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "git.exe"), "");
      symlinkSync(join(outside, "elsewhere"), join(install, "mingw64"), "junction");
      expect(realGitExecutable(selected, [root])).toBe(selected);
    });
  });
  it.runIf(WIN && REAL_GIT_EXE !== undefined)("the executor's runner starts the install's real git.exe, and a checkout, a rebase, a filter and git-lfs work through it", async () => {
    repository();
    git("checkout", "-q", "-b", "feature"); writeFileSync(join(root, "feature.txt"), "f\n"); git("add", "feature.txt"); git("commit", "-qm", "feature");
    git("checkout", "-q", "main"); writeFileSync(join(root, "main.txt"), "m\n"); git("add", "main.txt"); git("commit", "-qm", "main");
    // The user's own filter (global configuration, forwarded by the driver listing) runs through git's sh and its coreutils.
    writeFileSync(process.env.GIT_CONFIG_GLOBAL ?? "", "[filter \"up\"]\n\tclean = tr a-z A-Z\n");
    const calls = vi.mocked(childProcess.spawn);
    calls.mockClear();
    const runner = withRepositoryDrivers(createGitRunner({ mode: "hardened", toplevel: root }), root);
    const run = async (...args: string[]) => {
      const result = await runner.run([...hardeningArgs(), "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "core.editor=:", ...args],
        { cwd: root, timeoutMs: 60_000 });
      expect(result.code, `${args.join(" ")}: ${result.stderr}`).toBe(0);
      return result.stdout;
    };
    await run("checkout", "-q", "feature");
    await run("rebase", "main");
    expect((await run("log", "--format=%s", "-3")).trim().split(/\r?\n/)).toEqual(["feature", "main", "initial"]);
    expect(existsSync(join(root, "main.txt"))).toBe(true);
    writeFileSync(join(root, ".gitattributes"), "*.up filter=up\n");
    writeFileSync(join(root, "a.up"), "hello\n");
    await run("add", ".gitattributes", "a.up");
    expect(await run("show", ":a.up")).toBe("HELLO\n");
    if (HAS_GIT_LFS) expect(await run("lfs", "version")).toMatch(/^git-lfs\//);
    const started = calls.mock.calls.map(([file]) => String(file));
    expect(started.length).toBeGreaterThanOrEqual(8); // each call and the listing before it
    expect(new Set(started)).toEqual(new Set([REAL_GIT_EXE]));
  }, 120_000);
  it("rejects a failed spawn and an aborted directory scan", async () => {
    await expect(runBoundedProcess(join(outside, "no-such-git.exe"), [], root)).rejects.toThrow();
    const aborted = new AbortController(); aborted.abort();
    await expect(linkedTrackedDirectories(root, ["a/b.txt"], { signal: aborted.signal, timeoutMs: () => 1_000 })).rejects.toThrow("aborted");
  });
  it("reads inherited settings from the system config unless GIT_CONFIG_NOSYSTEM is set (G9)", async () => {
    gitIn(root, "init", "-q", "-b", "main"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "T");
    writeFileSync(join(root, "a.txt"), "one\r\ntwo\r\n");
    git("-c", "core.autocrlf=true", "add", "a.txt"); git("commit", "-qm", "crlf checkout");
    const system = join(outside, "system.gitconfig");
    writeFileSync(system, "[core]\n\tautocrlf = true\n");
    process.env.GIT_CONFIG_SYSTEM = system;
    process.env.GIT_CONFIG_NOSYSTEM = "yes";
    expect(await inspect("blame", { path: "a.txt" })).toContain("Not Committed Yet");
    delete process.env.GIT_CONFIG_NOSYSTEM;
    expect(await inspect("blame", { path: "a.txt" })).not.toContain("Not Committed Yet");
  }, 30_000);
  it("refuses a repository whose driver name cannot be neutralized with -c (G1)", async () => {
    repository();
    git("config", "filter.a=b.clean", "cat");
    await expect(inspect("status")).rejects.toThrow("cannot be neutralized");
  }, 30_000);
  it("resolves a filesystem-root worktree to the nearest checkout (R2-5)", async () => {
    repository(); mkdirSync(join(root, "sub"));
    const fsRoot = realpathSync.native(root).slice(0, WIN ? 3 : 1);
    expect(await inspect("ls_files", {}, { dir: join(root, "sub"), options: { worktree: fsRoot } })).toBe("file.txt\n");
    expect(await inspect("ls_files", {}, { options: { worktree: fsRoot } })).toBe("file.txt\n");
  }, 30_000);
  it("execute reports redacted errors instead of throwing into the session (G12)", async () => {
    repository();
    const tools = gitTools();
    type Execute = (args: unknown, context: Parameters<typeof tools[string]["execute"]>[1]) => Promise<unknown>;
    const context = { sessionID: "s", messageID: "m", agent: "fast", directory: root, worktree: root, abort: new AbortController().signal,
      metadata: () => undefined, ask: async () => undefined };
    const run = (name: string, args: unknown, directory = root) => (tools[name]!.execute as Execute)(args, { ...context, directory });
    expect(await run("router_git_log", { ref: "--output=x" })).toBe("[router_git] error: Invalid git ref: use at most 200 ref characters, never an option or rev:path; use read for sensitive files (asks for approval)");
    const zod = String(await run("router_git_diff", { mode: "https://alice:hunter2@example.com/x" }));
    expect(zod).toMatch(/^\[router_git\] error: /); expect(zod).not.toContain("hunter2"); expect(zod).not.toMatch(/[\r\n]/);
    expect(String(await run("router_git_log", { ref: "doesnotexist" }))).toMatch(/^\[router_git\] error: Git inspection failed \(128\)/);
    expect(await run("router_git_status", {}, join(root, "missing"))).toBe("[router_git] error: Session directory does not exist");
    expect(await run("router_git_ls_files", {})).toBe("file.txt\n");
  }, 30_000);
  it("resolves linked worktrees from session subdirectories with missing, main-checkout or drive-root context (R2-5)", async () => {
    repository();
    const linked = join(outside, "linked");
    git("worktree", "add", "--detach", linked);
    mkdirSync(join(linked, "sub"));
    const before = gitDirDigest(root);
    for (const worktree of [undefined, root, linked, realpathSync.native(root).slice(0, WIN ? 3 : 1)]) {
      expect(await inspectGit("ls_files", {}, join(linked, "sub"), undefined, { worktree })).toBe("file.txt\n");
    }
    expect(gitDirDigest(root)).toBe(before);
  }, 30_000);
  it("matches Git C-style pathname quoting, including non-ASCII and newlines (R2-9)", async () => {
    repository();
    const names = ["é.txt", "space name.txt", ...(WIN ? [] : ['line\nbreak.txt', 'quote".txt'])];
    for (const name of names) writeFileSync(join(root, name), "original\n");
    git("add", "-A"); git("commit", "-qm", "names");
    for (const name of names) writeFileSync(join(root, name), "modified\n");
    for (const value of ["true", "false"]) {
      git("config", "core.quotePath", value);
      expect(await inspect("diff", { mode: "name-only" })).toBe(plain(root, "diff", "--name-only"));
    }
    expect(quoteGitPath("line\nbreak.txt")).toBe('"line\\nbreak.txt"');
    expect(quoteGitPath('é\n"\\\x01\x7f', false)).toBe('"é\\n\\"\\\\\\001\\177"');
    expect(quoteGitPath("é.txt")).toBe('"\\303\\251.txt"');
    expect(errorMessage("bad\n thing")).toBe("bad thing");
  }, 30_000);
  it("labels stderr independently of stdout (R2-10)", async () => {
    expect(await runBoundedProcess(process.execPath, ["-e", "process.stdout.write('content');process.stderr.write('warning: CRLF\\n')"], root))
      .toBe("content\n[router_git stderr]\nwarning: CRLF\n");
  });
  it("settles even when tree termination and direct kill both fail (R2-8)", async () => {
    vi.useFakeTimers();
    const child = Object.assign(new childProcess.ChildProcess(), { pid: 987654, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { throw new Error("kill denied"); }) });
    const spawn = vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
    // Windows taskkill spawn rejects; POSIX process-group kill rejects.
    spawn.mockImplementation(() => { throw new Error("tree kill denied"); });
    vi.spyOn(process, "kill").mockImplementation(() => { throw new Error("tree kill denied"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = runBoundedProcess(process.execPath, [], root, { timeoutMs: 10 });
    const rejected = expect(result).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(2_000);
    await rejected;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not kill the git process tree"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not terminate git directly"));
    expect(child.kill).toHaveBeenCalled();
  });
  it.skipIf(!WIN)("falls back when the tree kill emits an error (R2-8, #256)", async () => {
    vi.useFakeTimers();
    const child = Object.assign(new childProcess.ChildProcess(), { pid: 987654, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
    const killer = new childProcess.ChildProcess();
    vi.mocked(childProcess.spawn).mockReturnValueOnce(child).mockReturnValueOnce(killer);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = runBoundedProcess(process.execPath, [], root, { timeoutMs: 10 });
    const rejected = expect(result).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(10);
    // #256: the kill is the shared tree kill (Windows PowerShell), not taskkill; and git is not killed before it reported.
    const [file, args] = vi.mocked(childProcess.spawn).mock.calls[1] ?? [];
    expect(String(file)).toMatch(/powershell\.exe$/i);
    expect(String((args as readonly string[] | undefined)?.at(-1))).toMatch(/; Live 987654 \d+ \d+; /);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(child.kill).not.toHaveBeenCalled();
    killer.emit("error", new Error("PowerShell unavailable"));
    child.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(1_500);
    await rejected;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("router_git: the tree kill failed (spawn error: PowerShell unavailable); terminating git directly"));
    expect(child.kill).toHaveBeenCalled();
  });
  it.runIf(WIN)("#256: an abort ends the descendant through pinned handles, never taskkill /T; an older process the snapshot names as its child survives", async () => {
    const pidFile = join(root, "child.pid");
    // Created before the descendant: its parent pid can name it only through reuse of that pid.
    const older = childProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
    const controller = new AbortController();
    const script = "const {spawn}=require('node:child_process'); const fs=require('node:fs'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); fs.writeFileSync(process.argv[1],String(child.pid)); setInterval(()=>{},1000);";
    const result = runBoundedProcess(process.execPath, ["-e", script, pidFile], root, { signal: controller.signal });
    const settled = result.catch(error => String(error));
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(pidFile) && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8"));
      setTreeKillSnapshotForTests(claimAsChild(older.pid ?? 0, pid));
      controller.abort();
      expect(await settled).toContain("aborted");
      const stoppedBy = Date.now() + 15_000;
      while (alive(pid) && Date.now() < stoppedBy) await new Promise(done => setTimeout(done, 20));
      expect(alive(pid)).toBe(false);
      // `taskkill /T` would have followed its parent pid to it; the tree kill never does.
      expect(older.exitCode).toBeNull();
      expect(older.signalCode).toBeNull();
      const calls = vi.mocked(childProcess.spawn).mock.calls.map(([file, args]) => [String(file), ...((args ?? []) as readonly string[])]);
      const parent = vi.mocked(childProcess.spawn).mock.results[1]?.value as childProcess.ChildProcess | undefined;
      expect(calls.filter(call => /powershell\.exe$/i.test(call[0] ?? "")).map(call => call.at(-1))).toEqual([expect.stringMatching(new RegExp(`; Live ${parent?.pid} \\d+ \\d+; `))]);
      expect(calls.some(call => /taskkill/i.test(call.join(" ")))).toBe(false);
    } finally {
      setTreeKillSnapshotForTests(undefined);
      older.kill();
      controller.abort();
      await settled;
      // The aborted parent and the descendant had `root` as their cwd, and Windows frees a directory only once the processes
      // are really gone: `settled` and `alive(pid)` can come first (EBUSY on rmdir, windows-latest). The spawned processes
      // are awaited through their handles, and the removal retries within the shared 20 s budget, not the afterEach's ~2 s.
      const processes = vi.mocked(childProcess.spawn).mock.results
        .flatMap(result => result.type === "return" ? [result.value as childProcess.ChildProcess] : []);
      // The abort settles after SETTLE_GRACE_MS, not when the kill's PowerShell ended: its report (and the warning a failed
      // kill logs) arrives on its `close`. Wait for it here, or it lands in the next test's `console.warn` spy (#256 L1).
      const killers = processes.slice(2);
      await waitUntil(() => killers.every(killer => killer.exitCode !== null && (killer.stdout?.closed ?? true)), 20_000);
      await new Promise(done => setImmediate(done));
      await removeDirWhenReleased(root, { children: processes.slice(0, 2), deadlineMs: 20_000 });
    }
  }, 60_000);
  it.runIf(WIN)("#256 L1: a stop after the child's exit spawns no tree kill and kills nothing (its pid may be another process's)", async () => {
    const child = Object.assign(new childProcess.ChildProcess(), { pid: 987654, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
    vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const controller = new AbortController();
    const settled = runBoundedProcess(process.execPath, [], root, { signal: controller.signal }).catch(error => String(error));
    child.emit("exit", 0);
    controller.abort();
    expect(await settled).toContain("aborted");
    await new Promise(done => setTimeout(done, 100));
    expect(vi.mocked(childProcess.spawn)).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([]);
  });
  it("a second `error` of the child (a failing kill) finds a listener instead of throwing", async () => {
    const child = Object.assign(new childProcess.ChildProcess(), { pid: undefined, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
    vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
    const result = runBoundedProcess(process.execPath, [], root);
    expect(() => {
      child.emit("error", new Error("spawn failed"));
      child.emit("error", new Error("kill failed"));
    }).not.toThrow();
    await expect(result).rejects.toThrow("spawn failed");
  });
  it("reports the index listing size cap with actionable alternatives (R2-6)", async () => {
    repository();
    fakeGit(args => args.includes("ls-files") ? { stdout: Buffer.alloc(32 * 1024 * 1024 + 1, 120) } : metadataReply(args));
    await expect(inspectGit("status", {}, root)).rejects.toThrow(/Tracked-index listing size cap.*mode: cached.*range/);
  });
  it.each([
    ["configuration", "ls_files", (args: readonly string[]) => args.includes("--name-only"), "Cannot read repository configuration"],
    ["tracked listing", "status", (args: readonly string[]) => args.includes("ls-files"), "Cannot list tracked files"],
    ["path quoting", "diff", (args: readonly string[]) => args.includes("--type=bool"), "Cannot read path quoting configuration"],
    ["diff names", "diff", (args: readonly string[]) => args.includes("diff"), "Git inspection failed"],
  ] as const)("reports %s query failures with redacted stderr (R2-8)", async (_label, operation, matches, error) => {
    repository();
    fakeGit(args => matches(args) ? { code: 3, stderr: "failure https://user:password@host/repo\n" } : metadataReply(args));
    await expect(inspectGit(operation, { mode: "name-only" }, root)).rejects.toThrow(`${error} (3): failure https://host/repo`);
  });
  it("rejects oversized metadata and invalid discovery output (R2-8)", async () => {
    repository();
    const mock = fakeGit(args => args.includes("--name-only") ? { stdout: "a".repeat(1024 * 1024 + 1) } : metadataReply(args));
    await expect(inspectGit("ls_files", {}, root)).rejects.toThrow("metadata exceeds its size bound");
    mock.mockRestore();
    fakeGit(args => args.includes("--show-toplevel") ? { stdout: "not-an-absolute-path\n" } : metadataReply(args));
    await expect(inspectGit("ls_files", {}, root)).rejects.toThrow("Cannot resolve repository toplevel");
  });
  it("covers invalid programmatic inputs and incomplete numstat records (R2-8)", () => {
    expect(() => gitArgv("unknown" as GitOperation, {}, root)).toThrow("Invalid git operation");
    expect(() => gitArgv("diff", { mode: "invalid" } as unknown as GitInput, root)).toThrow("Invalid git diff mode");
    expect(numstatNames("garbage\0\t\t\0old\0")).toEqual([]);
    expect(quoteGitPath("plain.txt", false)).toBe("plain.txt");
    expect(errorMessage(new Error("line one\n  line two"))).toBe("line one line two");
  });
  it("bounds name-only output without returning a partial filename (R2-8)", async () => {
    repository();
    fakeGit(args => args.includes("diff") ? { stdout: `1\t0\tcomplete.txt\0${"1\t0\tlong-name.txt\0".repeat(5_000)}` } : metadataReply(args));
    const output = await inspectGit("diff", { mode: "name-only" }, root);
    expect(output).toContain("complete.txt\n");
    expect(output).toContain("[truncated: output exceeds 65536 bytes]");
    expect(output).not.toContain("1\t0\t");
  });
  it("reports failed hidden-change metadata and failed object typing (R2-8)", async () => {
    repository();
    const oid = "1".repeat(40);
    const mock = fakeGit(args => args.includes("log") ? { stdout: `commit ${oid}\nAuthor: T\n\n    only secrets\n` }
      : args.includes("diff-tree") ? { code: 1, stderr: "object disappeared\n" } : metadataReply(args));
    await expect(inspectGit("log", {}, root)).rejects.toThrow("Cannot inspect withheld changes (1)");
    mock.mockRestore();
    fakeGit(args => args.includes("--verify") ? { stdout: oid } : args.includes("cat-file") ? { code: 1 } : metadataReply(args));
    await expect(inspectGit("show", {}, root)).rejects.toThrow("not a blob/tree");
  });
  it("caps linked-directory exclusions and abbreviates a long skip summary (R2-6/8)", async () => {
    repository();
    const paths = Array.from({ length: 201 }, (_, index) => `link${index}/file.txt`);
    for (const path of paths) symlinkSync(outside, join(root, dirname(path)), WIN ? "junction" : "dir");
    let selected = paths.slice(0, 21);
    fakeGit(args => args.includes("ls-files") ? { stdout: selected.join("\0") + "\0" }
      : args.includes("diff") ? { stdout: "content without newline" } : metadataReply(args));
    expect(await inspectGit("diff", {}, root)).toMatch(/content without newline\n\[router_git\] skipped .*\.\.\.$/);
    selected = paths;
    await expect(inspectGit("status", {}, root)).rejects.toThrow(/too many tracked directories were replaced by links.*mode: cached/);
  });
});
