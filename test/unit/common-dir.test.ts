/**
 * #192, QA-62C-15 (OpenCode v2 roles mode): the git common directories found on disk without git (src/router/common-dir.ts)
 * and their use by role agent registration. Off win32 a bare repository, or under WSL a `.git` / `commondir` naming a Windows
 * drive path (`gitdir: D:/…`), resolved no common directory, so the executor-home deny failed open. Now the walk follows
 * git's order (`.git`, a bare repository with a valid `HEAD`, parent) and goes on past a bare repository to the enclosing
 * one (a bare shape can be committed), a drive pointer is mapped under WSL to its automount path, a repository whose home
 * cannot be denied fails closed (one warning, no `external_directory` allow at all), and on a Windows drive under WSL the
 * allows that reach a home in another letter case are withheld. win32 keeps its behaviour. Platform, WSL detection,
 * wsl.conf and the filesystem calls are injected, so every case also runs on Windows.
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  asciiPath, DEFAULT_AUTOMOUNT_ROOT, foldedDenyPattern, homeFoldsBelow, insideFolded, namesFoldCase, onDrvfs, reachesFolded,
  resolveCommonDirOnDisk, respelledBelow, UNKNOWN_DRVFS_ROOT, wslConfRoot, wslDrvfsRoot, type CommonDirDeps,
} from "../../src/router/common-dir";
import { invalidateConfigCache, loadConfig, overridePath, type RouterConfig } from "../../src/router/config";
import { evaluatePermission, permissionMatches, permissionRules, type PermissionMap } from "../../src/router/read-only";
import { registerRoleAgents, type RoleRegistrationOptions } from "../../src/router/role-agents";
import * as gitTools from "../../src/router/git-tools";

const temps: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  invalidateConfigCache();
});

function temp(prefix = "omr-common-dir-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

/** Writes `text` at `path`, creating its parent directories. */
function put(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** A directory with git's bare repository shape: a `HEAD` file (valid unless `head` says otherwise), `objects` and `refs`. */
function bare(dir: string, head = "ref: refs/heads/main\n"): string {
  put(join(dir, "HEAD"), head);
  mkdirSync(join(dir, "objects"), { recursive: true });
  mkdirSync(join(dir, "refs"), { recursive: true });
  return dir;
}

/** The admin directory of linked worktree `wt` of the repository at `<root>/d/x` (drive D: under the automount root). */
function driveRepository(root: string): { admin: string; common: string } {
  const common = join(root, "d", "x", ".git");
  const admin = join(common, "worktrees", "wt");
  put(join(admin, "commondir"), "../..\n");
  return { admin, common };
}

/** Linux, not WSL: results carry no automount root whatever the test host is. */
const linux: CommonDirDeps = { platform: "linux", isWsl: () => false };
/**
 * WSL with `/etc/wsl.conf` setting the automount root `root` (registration passes the platform itself). #246: Linux asks
 * the volume of a home off the Windows drives whether it folds case; these seams answer as a case-sensitive ext4 volume
 * does, whatever the test host's own volume is (NTFS and default APFS fold).
 */
const wslSeams = (root: string) => ({ isWsl: () => true, readWslConf: () => `# wsl.conf\n[automount]\nroot = ${root}/\n`, foldsCase: () => false });
const wsl = (root: string): CommonDirDeps => ({ platform: "linux", ...wslSeams(root) });
const resolved = (commons: string[], drvfsRoot?: string) => ({ kind: "resolved", commons, ...(drvfsRoot === undefined ? {} : { drvfsRoot }) });

const linkStats = { isSymbolicLink: () => true, isDirectory: () => false };
const fileStats = { isSymbolicLink: () => false, isDirectory: () => false };

describe("#192 resolveCommonDirOnDisk", () => {
  it("finds a checkout's .git directory from below it, with the real filesystem and platform", () => {
    const main = join(temp(), "main");
    mkdirSync(join(main, ".git"), { recursive: true });
    const src = join(main, "src");
    mkdirSync(src);
    expect(resolveCommonDirOnDisk(src)).toMatchObject(resolved([join(main, ".git")]));
    // A file used as a directory (ENOTDIR off win32) is a missing `.git`: the walk goes on to the parent.
    expect(resolveCommonDirOnDisk(put(join(main, "README.md"), "x"))).toMatchObject(resolved([join(main, ".git")]));
  });

  it("finds nothing up to the filesystem root", () => {
    expect(resolveCommonDirOnDisk(temp(), linux)).toEqual({ kind: "none" });
    const seen: string[] = [];
    const deps: CommonDirDeps = { lstat: (path) => { seen.push(path); return undefined; }, bareShaped: () => false };
    expect(resolveCommonDirOnDisk(join(temp(), "a", "b"), deps)).toEqual({ kind: "none" });
    expect(seen.length).toBeGreaterThan(3);
  });

  it.each(["linux", "win32"] as const)("follows a linked worktree's .git file and commondir (%s)", (platform) => {
    const base = temp(), main = join(base, "main"), wt = join(base, "wt");
    const deps: CommonDirDeps = { ...linux, platform };
    put(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
    put(join(wt, ".git"), "gitdir: ../main/.git/worktrees/wt\n");
    expect(resolveCommonDirOnDisk(wt, deps)).toEqual(resolved([join(main, ".git")]));
    // A submodule's (or relocated) git directory without commondir is its own common directory; an empty commondir too.
    put(join(base, "sub", ".git"), "gitdir: ../main/.git/modules/sub\n");
    mkdirSync(join(main, ".git", "modules", "sub"), { recursive: true });
    expect(resolveCommonDirOnDisk(join(base, "sub"), deps)).toEqual(resolved([join(main, ".git", "modules", "sub")]));
    put(join(main, ".git", "modules", "sub", "commondir"), "  \n");
    expect(resolveCommonDirOnDisk(join(base, "sub"), deps)).toEqual(resolved([join(main, ".git", "modules", "sub")]));
  });

  it("resolves a bare starting directory, and a bare repository from a directory inside it", () => {
    const repo = bare(join(temp(), "proj.git"));
    expect(resolveCommonDirOnDisk(repo, linux)).toEqual(resolved([repo]));
    expect(resolveCommonDirOnDisk(join(repo, "refs"), linux)).toEqual(resolved([repo]));
  });

  it("resolves a bare repository nested inside a checkout and goes on to the checkout's .git", () => {
    const main = join(temp(), "main");
    mkdirSync(join(main, ".git"), { recursive: true });
    const inner = bare(join(main, "vendor", "inner.git"));
    expect(resolveCommonDirOnDisk(inner, linux)).toEqual(resolved([inner, join(main, ".git")]));
    expect(resolveCommonDirOnDisk(join(main, "vendor"), linux)).toEqual(resolved([join(main, ".git")]));
  });

  it("does not let a committed bare shape hide the enclosing repository (fake bare directory, started below it)", () => {
    const main = join(temp(), "main");
    mkdirSync(join(main, ".git"), { recursive: true });
    const pkg = bare(join(main, "pkg"));
    put(join(pkg, "commondir"), "../.git\n"); // naming the real common directory: listed once
    mkdirSync(join(pkg, "sub"));
    expect(resolveCommonDirOnDisk(join(pkg, "sub"), linux)).toEqual(resolved([join(main, ".git")]));
    put(join(pkg, "commondir"), "elsewhere\n");
    expect(resolveCommonDirOnDisk(join(pkg, "sub"), linux)).toEqual(resolved([join(pkg, "elsewhere"), join(main, ".git")]));
    // Two nested bare shapes and the checkout around them: all three.
    const outer = bare(join(main, "outer.git"));
    const nested = bare(join(outer, "nested.git"));
    expect(resolveCommonDirOnDisk(nested, linux)).toEqual(resolved([nested, outer, join(main, ".git")]));
  });

  it("fails when the repository enclosing a bare one cannot be read", () => {
    const main = join(temp(), "main");
    put(join(main, ".git"), "garbage\n");
    const inner = bare(join(main, "inner.git"));
    expect(resolveCommonDirOnDisk(inner, linux)).toEqual({ kind: "unresolved", reason: "its .git file has no gitdir: line" });
  });

  it.each([
    ["a symbolic ref", "ref: refs/heads/main\n", true],
    ["a symbolic ref without a space", "ref:refs/heads/x", true],
    ["a SHA-1 object id", "0123456789abcdef0123456789abcdef01234567\n", true],
    ["a SHA-256 object id", `${"A".repeat(64)}\n`, true],
    ["text", "not a head\n", false],
    ["a ref outside refs/", "ref: HEAD\n", false],
    ["a short object id", "0123456789abcdef\n", false],
    ["an empty file", "", false],
  ])("accepts a bare shape whose HEAD is %s: %s", (_label, head, valid) => {
    const repo = bare(join(temp(), "repo"), head);
    expect(resolveCommonDirOnDisk(repo, linux)).toEqual(valid ? resolved([repo]) : { kind: "none" });
  });

  it("reads HEAD bounded: a HEAD over 4 KiB fails, a vanished one is no repository", () => {
    const repo = bare(join(temp(), "repo"), `ref: refs/heads/main\n${"#".repeat(5000)}`);
    expect(resolveCommonDirOnDisk(repo, linux)).toEqual({ kind: "unresolved", reason: "HEAD is larger than 4096 bytes" });
    // The injected reader: HEAD and commondir are read through it, each bounded to 4 KiB.
    const reads: string[] = [];
    const readFile = (path: string, max: number, label: string): string | undefined => {
      reads.push(`${label}:${max}`);
      return label === "HEAD" && path === join(repo, "HEAD") ? "ref: refs/heads/main\n" : undefined;
    };
    const deps: CommonDirDeps = { ...linux, lstat: () => undefined, bareShaped: (dir) => dir === repo, readFile };
    expect(resolveCommonDirOnDisk(repo, deps)).toEqual(resolved([repo]));
    expect(reads).toEqual(["HEAD:4096", "commondir:4096"]);
    expect(resolveCommonDirOnDisk(repo, { ...deps, readFile: () => undefined })).toEqual({ kind: "none" });
  });

  it("checks .git before the bare shape at the same level, as git does", () => {
    const dir = bare(join(temp(), "both"));
    mkdirSync(join(dir, ".git"));
    expect(resolveCommonDirOnDisk(dir, linux)).toEqual(resolved([join(dir, ".git")]));
  });

  it.each([
    ["no gitdir line", "not a pointer\n"],
    ["an empty gitdir", "gitdir:    \n"],
    ["an empty file", ""],
  ])("does not resolve an unparsable .git file (%s)", (_label, text) => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), text);
    expect(resolveCommonDirOnDisk(wt, linux)).toEqual({ kind: "unresolved", reason: "its .git file has no gitdir: line" });
  });

  it("does not resolve a .git that vanishes after lstat, that is a link, or that is not a regular file", () => {
    const wt = join(temp(), "wt");
    mkdirSync(wt);
    expect(resolveCommonDirOnDisk(wt, { ...linux, lstat: () => fileStats }))
      .toEqual({ kind: "unresolved", reason: "its .git file has no gitdir: line" });
    expect(resolveCommonDirOnDisk(wt, { ...linux, lstat: () => linkStats }))
      .toEqual({ kind: "unresolved", reason: "Refusing repository: its .git is a link" });
    // A directory reported as a file reaches the hardened reader, which refuses every non-regular file.
    mkdirSync(join(wt, ".git"));
    const result = resolveCommonDirOnDisk(wt, { ...linux, lstat: (path) => (path.endsWith(".git") ? fileStats : undefined) });
    expect(result).toMatchObject({ kind: "unresolved", reason: expect.stringMatching(/^\.git is not (?:a regular file|readable)/) });
  });

  it("does not resolve a .git file over 4 KiB, and reports a failing lstat", () => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), `gitdir: ../main/.git\n${"#".repeat(5000)}`);
    expect(resolveCommonDirOnDisk(wt, linux)).toEqual({ kind: "unresolved", reason: ".git is larger than 4096 bytes" });
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    expect(resolveCommonDirOnDisk(wt, { ...linux, lstat: () => { throw denied; } }))
      .toEqual({ kind: "unresolved", reason: "EACCES: permission denied" });
    // The default lstat rethrows what is not a missing entry (an invalid path never reaches the filesystem).
    expect(resolveCommonDirOnDisk(join(wt, "bad\u0000name"), linux)).toMatchObject({ kind: "unresolved" });
  });

  it("refuses a gitdir or commondir that names a network or device path", () => {
    const base = temp();
    put(join(base, "a", ".git"), "gitdir: //server/share/repo/.git\n");
    expect(resolveCommonDirOnDisk(join(base, "a"), linux))
      .toEqual({ kind: "unresolved", reason: "Refusing repository: its .git file points to a network or device path" });
    put(join(base, "b", ".git"), "gitdir: ../admin\n");
    put(join(base, "admin", "commondir"), "\\\\server\\share\\repo\n");
    expect(resolveCommonDirOnDisk(join(base, "b"), linux))
      .toEqual({ kind: "unresolved", reason: "Refusing repository: its commondir points to a network or device path" });
  });

  it.each([
    "D:/x/.git/worktrees/wt",
    "d:\\x\\.git\\worktrees\\wt",
    "D://x//.git/worktrees/wt/",
    "D:/../../x/.git/worktrees/wt",
  ])("maps gitdir: %s under WSL to the automount root of wsl.conf", (pointer) => {
    const base = temp(), auto = join(base, "auto"), wt = join(base, "wt");
    const { common } = driveRepository(auto);
    put(join(wt, ".git"), `gitdir: ${pointer}\n`);
    expect(resolveCommonDirOnDisk(wt, wsl(auto))).toEqual(resolved([resolve(common)], `${auto}/`));
  });

  it("maps an absolute drive-path commondir under WSL", () => {
    const base = temp(), auto = join(base, "auto"), wt = join(base, "wt");
    driveRepository(auto);
    put(join(wt, ".git"), "gitdir: ../admin\n");
    put(join(base, "admin", "commondir"), "D:\\x\\.git\n");
    expect(resolveCommonDirOnDisk(wt, wsl(auto))).toEqual(resolved([[auto, "d", "x", ".git"].join("/")], `${auto}/`));
  });

  it.each([
    ["no wsl.conf", undefined],
    ["no [automount] section", "[network]\nhostname = box\nroot = /elsewhere/\n"],
    ["an empty root", "[automount]\nroot =\n"],
  ])("maps under the default /mnt/ root with %s", (_label, conf) => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), "gitdir: Q:/omr-192-absent/.git/worktrees/wt\n");
    const seen: string[] = [];
    const deps: CommonDirDeps = { platform: "linux", isWsl: () => true, readWslConf: () => conf, realpath: (path) => { seen.push(path); return path; } };
    const mapped = `${DEFAULT_AUTOMOUNT_ROOT}q/omr-192-absent/.git/worktrees/wt`;
    expect(resolveCommonDirOnDisk(wt, deps)).toEqual(resolved([mapped], DEFAULT_AUTOMOUNT_ROOT));
    expect(seen).toEqual([mapped]);
  });

  it("reports the WSL automount root with any repository, the unknown root when wsl.conf names an unusable one, none off WSL", () => {
    const base = temp(), auto = join(base, "auto"), main = join(auto, "d", "repo");
    mkdirSync(join(main, ".git"), { recursive: true });
    expect(resolveCommonDirOnDisk(main, wsl(auto))).toEqual(resolved([join(main, ".git")], `${auto}/`));
    const unusable: CommonDirDeps = { platform: "linux", isWsl: () => true, readWslConf: () => "[automount]\nroot = relative/\n" };
    expect(resolveCommonDirOnDisk(main, unusable)).toEqual(resolved([join(main, ".git")], UNKNOWN_DRVFS_ROOT));
    expect(resolveCommonDirOnDisk(main, linux)).toEqual(resolved([join(main, ".git")]));
  });

  it("does not resolve a drive path outside WSL, or one missing under the automount root", () => {
    const base = temp(), auto = join(base, "auto"), wt = join(base, "wt");
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    expect(resolveCommonDirOnDisk(wt, { ...wsl(auto), isWsl: () => false })).toEqual({
      kind: "unresolved", reason: "its .git file names a Windows drive path, which cannot be read outside Windows or WSL",
    });
    expect(resolveCommonDirOnDisk(wt, wsl(auto))).toEqual({
      kind: "unresolved", reason: "its .git file names a Windows drive path that is not found under the WSL automount root (ENOENT)",
    });
  });

  it.each([
    ["a plain Error", new Error("gone")],
    ["a string", "gone"],
    ["null", null],
    ["a numeric code", { code: 5 }],
  ])("names no code for a realpath failure that is %s", (_label, thrown) => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    const deps: CommonDirDeps = { ...wsl("/mnt"), realpath: () => { throw thrown; } };
    expect(resolveCommonDirOnDisk(wt, deps)).toEqual({
      kind: "unresolved", reason: "its .git file names a Windows drive path that is not found under the WSL automount root (error)",
    });
  });

  it("refuses a mapped drive path that resolves to a network or device path", () => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    expect(resolveCommonDirOnDisk(wt, { ...wsl("/mnt"), realpath: () => "//server/share/x" })).toEqual({
      kind: "unresolved", reason: "Refusing repository: its .git file names a Windows drive path that resolves to a network or device path",
    });
  });

  it.each(["mnt/", "//server/share/", "/mnt/\u0001x/"])("refuses the wsl.conf automount root %j", (root) => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    const deps: CommonDirDeps = { platform: "linux", isWsl: () => true, readWslConf: () => `[automount]\nroot = ${root}\n`, realpath: (path) => path };
    expect(resolveCommonDirOnDisk(wt, deps)).toEqual({ kind: "unresolved", reason: "the [automount] root of /etc/wsl.conf is not a local absolute path" });
  });

  it("does not map a drive path on win32, and never asks for WSL there", () => {
    const wt = join(temp(), "wt");
    const pointer = "D:/omr-192-absent/.git/worktrees/wt";
    put(join(wt, ".git"), `gitdir: ${pointer}\n`);
    const deps: CommonDirDeps = { platform: "win32", isWsl: () => { throw new Error("WSL asked on win32"); } };
    expect(resolveCommonDirOnDisk(wt, deps)).toEqual(resolved([resolve(wt, pointer)]));
  });

  it("detects WSL from os.release() by default", () => {
    const base = temp(), auto = join(base, "auto"), wt = join(base, "wt");
    driveRepository(auto);
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    const deps: CommonDirDeps = { platform: "linux", readWslConf: wslSeams(auto).readWslConf };
    expect(resolveCommonDirOnDisk(wt, deps).kind).toBe(/microsoft/i.test(release()) ? "resolved" : "unresolved");
  });

  it("reads /etc/wsl.conf by default (a missing drive directory never resolves)", () => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), "gitdir: Q:/omr-192-absent-0c7f/.git/worktrees/wt\n");
    expect(resolveCommonDirOnDisk(wt, { platform: "linux", isWsl: () => true })).toMatchObject({ kind: "unresolved" });
  });
});

describe("#192 wslConfRoot", () => {
  it.each([
    ["[automount]\nroot = /windir/\n", "/windir/"],
    ["[AutoMount]\r\nRoot=/c-drives/\r\n", "/c-drives/"],
    ["[automount]\nroot = \"/quoted/\"  # trailing comment\n", "/quoted/"],
    ["[automount]\nroot = /first/\nroot = /second/\n", "/second/"],
    ["[automount]\n# root = /commented/\noptions = metadata\n", undefined],
    ["[boot]\nroot = /boot-root/\n[ automount ]\nenabled = true\n", undefined],
    ["root = /no-section/\n", undefined],
    ["[automount]\nroot = /a/\n[network]\nroot = /b/\n", "/a/"],
    ["[automount]\nroot = \"\"\n", undefined],
  ])("reads %j as %j", (text, root) => {
    expect(wslConfRoot(text)).toBe(root);
  });
});

describe("#192 Windows drive names under WSL (case-insensitive)", () => {
  it.each([
    ["/mnt/d/x", "/mnt/", true],
    ["/mnt/d", "/mnt/", true],
    ["/mnt/D/x", "/mnt", true],
    // Narrowed: the automount root lives on the Linux filesystem, so it is compared as written, and only a one-letter
    // drive mount below it is a Windows drive (not the root itself, WSLg's /mnt/wslg or a user mount such as /mnt/data).
    ["/MNT/d/x", "/mnt/", false],
    ["/mnt", "/mnt/", false],
    ["/mnt/", "/mnt/", false],
    ["/mnt/wslg/runtime-dir", "/mnt/", false],
    ["/mnt/wsl", "/mnt/", false],
    ["/mnt/data/repo", "/mnt/", false],
    ["/mnt/dd/x", "/mnt/", false],
    ["/mntx/d", "/mnt/", false],
    ["/home/u/repo", "/mnt/", false],
    // wsl.conf `root = /`: the drives are /c, /d, …
    ["/c/x", "/", true],
    ["/home/u/repo", "/", false],
    // An unusable wsl.conf root: any path may be on a Windows drive (fail closed).
    ["/home/u/repo", UNKNOWN_DRVFS_ROOT, true],
    ["C:\\T\\auto\\d\\x", "C:\\T\\auto/", true],
    ["C:\\T\\Auto\\d\\x", "C:\\T\\auto/", false],
  ])("onDrvfs(%j, %j) is %s", (path, root, expected) => {
    expect(onDrvfs(path, root)).toBe(expected);
  });

  it("wslDrvfsRoot: the automount root under WSL off win32, the unknown root for an unusable wsl.conf, else none", () => {
    const conf = (text: string | undefined) => () => text;
    expect(wslDrvfsRoot({ platform: "linux", isWsl: () => true, readWslConf: conf(undefined) })).toBe(DEFAULT_AUTOMOUNT_ROOT);
    expect(wslDrvfsRoot({ platform: "linux", isWsl: () => true, readWslConf: conf("[automount]\nroot = /win/\n") })).toBe("/win/");
    expect(wslDrvfsRoot({ platform: "linux", isWsl: () => true, readWslConf: conf("[automount]\nroot = rel/\n") })).toBe(UNKNOWN_DRVFS_ROOT);
    const isWsl = vi.fn(() => true);
    expect(wslDrvfsRoot({ platform: "win32", isWsl })).toBeUndefined();
    expect(isWsl).not.toHaveBeenCalled();
    expect(wslDrvfsRoot({ platform: "linux", isWsl: () => false })).toBeUndefined();
    // The default seams: this host's platform and release (a Windows or plain Linux CI host is not WSL).
    const host = process.platform !== "win32" && /microsoft/i.test(release());
    expect(wslDrvfsRoot() !== undefined).toBe(host);
  });

  const home = "/mnt/d/x/.git/omr-executor";
  it.each([
    ["/mnt/d/x/*", true],
    ["/mnt/d/X/*", true],
    ["/MNT/D/GIT/omr-*", false],
    ["/mnt/d/*", true],
    ["/mnt/d/x/.git/omr-executor/sub/*", true],
    ["/mnt/d/x/.GIT/OMR-EXECUTOR/*", true],
    ["/mnt/d/x/.git/omr-executorx/*", false],
    ["/mnt/d/y/*", false],
    ["/home/u/*", false],
    ["/mnt/d/x", true],
    ["/mnt/d/other", false],
  ])("reachesFolded(%j) into the home is %s", (pattern, expected) => {
    expect(reachesFolded(pattern, home)).toBe(expected);
  });

  it("a glob prefix in another case reaches the home of a repository it matches", () => {
    expect(reachesFolded("/mnt/d/git/omr-*", "/mnt/d/Git/omr-wt/.git/omr-executor")).toBe(true);
    expect(reachesFolded("C:\\T\\AUTO\\*", "C:\\T\\auto\\d\\x\\.git\\omr-executor")).toBe(true);
  });
});

describe("#192 PR4 namesFoldCase (a macOS volume that ignores letter case)", () => {
  // temp() is a native real path: on macOS /var/folders/… is canonicalised to /private/var/folders/….
  it("answers as this volume's own lookup does: the same entry in another case, an entry of its own, or none", () => {
    const dir = temp();
    const probe = join(dir, "Probe");
    mkdirSync(probe);
    // The oracle: whether this volume finds `pROBE` (true on Windows and on a default APFS volume, false on ext4).
    const folds = existsSync(join(dir, "pROBE"));
    expect(namesFoldCase(probe)).toBe(folds);
    // A path that does not exist yet is decided at its nearest existing entry whose name has a letter.
    expect(namesFoldCase(join(probe, "123", "missing"))).toBe(folds);
    if (!folds) {
      // A case-sensitive volume may hold both spellings: two entries, so names do not fold.
      mkdirSync(join(dir, "pROBE"));
      expect(namesFoldCase(probe)).toBe(false);
    }
  });

  it("fails closed when it cannot tell: no name with a letter up to the root, or a lookup error", () => {
    expect(namesFoldCase("/")).toBe(true);
    expect(namesFoldCase(join(temp(), "a\0b"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Role agent registration (src/router/role-agents.ts)
// ---------------------------------------------------------------------------

/** Roles mode from a temp HOME's global override, with enforced leases and verification; `workRoots` when given. */
function rolesConfig(workRoots?: string[], slotsDir?: string): RouterConfig {
  const home = temp("omr-common-dir-home-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  put(overridePath(), JSON.stringify({}));
  invalidateConfigCache();
  const cfg = loadConfig();
  const routing: Record<string, unknown> = { ...(cfg.routing ?? {}), delegation: "roles", leases: { mode: "enforce" } };
  if (workRoots !== undefined) routing.workRoots = workRoots;
  if (slotsDir !== undefined) routing.executor = { slotsDir };
  return { ...cfg, routing, enforcement: { ...cfg.enforcement, verify: { require: "always" } } } as RouterConfig;
}

type Options = RoleRegistrationOptions & { warn: Mock<(key: string, message: string) => void> };

function options(directory: string, worktrees: string[], extra: Omit<Partial<RoleRegistrationOptions>, "warn"> = {}): Options {
  const warn = vi.fn<(key: string, message: string) => void>();
  return { context7: false, directory, seed: {}, listWorktrees: vi.fn(async () => worktrees), ...extra, warn };
}

/** The `external_directory` rules of the registered implementer. */
function externalRules(agents: Record<string, Record<string, unknown>>) {
  return permissionRules(agents.implementer!.permission as PermissionMap).filter((rule) => rule.action === "external_directory");
}

const slash = (path: string): string => path.replaceAll("\\", "/");
const noGit = () => vi.spyOn(gitTools, "spawnBounded").mockRejectedValue(new Error("unexpected git"));
/** Not WSL, on a case-sensitive volume (#246: Linux asks; see wslSeams). */
const notWsl = { isWsl: () => false, foldsCase: () => false };

describe("#192 role agent registration off Windows (executor inert: the home is found on disk)", () => {
  it("denies the executor home of a bare starting directory", async () => {
    const repo = bare(join(temp(), "proj.git"));
    const opts = options(repo, [], { executorPlatform: false, platform: "linux", commonDir: notWsl });
    const spawn = noGit();
    const result = await registerRoleAgents({}, rolesConfig(), opts);
    expect(result.failed).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(result.externalDirectoryDenied).toEqual([join(repo, "omr-executor", "*")]);
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it("denies the homes of a bare repository nested inside a checkout and of the checkout", async () => {
    const main = join(temp(), "main");
    mkdirSync(join(main, ".git"), { recursive: true });
    const inner = bare(join(main, "vendor", "inner.git"));
    const opts = options(inner, [], { executorPlatform: false, platform: "linux", commonDir: notWsl });
    const result = await registerRoleAgents({}, rolesConfig(), opts);
    expect(result.externalDirectoryDenied).toEqual([join(inner, "omr-executor", "*"), join(main, ".git", "omr-executor", "*")]);
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it("a fake bare directory committed to a WSL worktree does not hide the shared home: both homes are denied", async () => {
    const base = temp(), auto = join(base, "auto"), wt = join(base, "wt");
    const { common } = driveRepository(auto);
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    const pkg = bare(join(wt, "pkg"));
    mkdirSync(join(pkg, "src"));
    // The worktree listing failed (git cannot read the worktree): the lookup starts in the directory OpenCode was started in.
    const opts = options(join(pkg, "src"), [], { executorPlatform: false, platform: "linux", commonDir: wslSeams(auto) });
    opts.listWorktrees = vi.fn(async (): Promise<string[]> => { throw new Error("git worktree list failed (exit 128)"); });
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig(), opts);
    // The shared home is on the Windows drive: also denied in every letter case (H1); the fake bare one is not.
    expect(result.externalDirectoryDenied).toEqual([join(pkg, "omr-executor", "*"), join(common, "omr-executor", "*"), foldedDenyPattern(join(common, "omr-executor"))]);
    expect(evaluatePermission(permissionRules(agents.implementer!.permission as PermissionMap), "external_directory",
      join(common, "omr-executor", "ledger.json"))).toBe("deny");
    expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:worktrees", expect.stringContaining("could not be listed"));
  });

  it("denies the shared home of a Git for Windows worktree (gitdir: D:/…) read under WSL", async () => {
    const base = temp(), auto = join(base, "auto"), wt = join(base, "wt");
    const { common } = driveRepository(auto);
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    const opts = options(wt, [wt], { executorPlatform: false, platform: "linux", commonDir: wslSeams(auto) });
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig(), opts);
    expect(result.externalDirectory).toEqual([join(wt, "*")]);
    expect(result.externalDirectoryDenied).toEqual([join(common, "omr-executor", "*"), foldedDenyPattern(join(common, "omr-executor"))]);
    const policy = permissionRules(agents.implementer!.permission as PermissionMap);
    expect(evaluatePermission(policy, "external_directory", join(wt, "src", "x.ts"))).toBe("allow");
    expect(evaluatePermission(policy, "external_directory", join(common, "omr-executor", "ledger.json"))).toBe("deny");
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it("H1: denies a home on a Windows drive under WSL in every letter case and keeps the allows that reach it, silently", async () => {
    const base = temp(), auto = join(base, "auto"), wt = join(base, "wt");
    const { common } = driveRepository(auto);
    const main = dirname(common);
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    const variant = `${slash(auto)}/D/*`; // `/mnt/D/*`: the same drive in another case
    // The host's spelling of each entry is kept (identity realpath), as a case-insensitive drive may report it.
    const extra = { executorPlatform: false, platform: "linux", realpath: (path: string) => path } as const;
    const opts = options(main, [main, wt], { ...extra, commonDir: wslSeams(auto) });
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig([variant]), opts);
    const home = join(common, "omr-executor");
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    expect(result.externalDirectory).toEqual([join(main, "*"), join(wt, "*"), variant]);
    expect(opts.warn).not.toHaveBeenCalled();
    const policy = permissionRules(agents.implementer!.permission as PermissionMap);
    expect(evaluatePermission(policy, "external_directory", join(main, ".GIT", "omr-executor", "ledger.json"))).toBe("deny");
    expect(evaluatePermission(policy, "external_directory", `${slash(auto)}/D/X/.Git/OMR-executor/ledger.json`)).toBe("deny");
    expect(evaluatePermission(policy, "external_directory", join(main, "src", "x.ts"))).toBe("allow");
    // Off WSL the same repository keeps its allows: no drive is case-insensitive there.
    const plain = options(main, [main, wt], { ...extra, commonDir: { ...wslSeams(auto), isWsl: () => false } });
    const kept = await registerRoleAgents({}, rolesConfig([variant]), plain);
    expect(kept.externalDirectory).toEqual([join(main, "*"), join(wt, "*"), variant]);
    expect(plain.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["outside WSL", false],
    ["missing under the automount root", true],
  ])("fails closed on an unmappable drive pointer (%s): one warning, every allow withheld", async (_label, isWsl) => {
    const base = temp(), wt = join(base, "omr-wt");
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    const commonDir = { isWsl: () => isWsl, readWslConf: () => `[automount]\nroot = ${join(base, "auto")}\n` };
    const opts = options(wt, [wt], { executorPlatform: false, platform: "linux", commonDir });
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig([`${slash(base)}/omr-*`]), opts);
    expect(result.failed).toBe(false);
    expect(result.externalDirectory).toEqual([]);
    expect(result.externalDirectoryDenied).toEqual([]);
    expect(externalRules(agents)).toEqual([]);
    expect(evaluatePermission(permissionRules(agents.implementer!.permission as PermissionMap), "external_directory", join(wt, "x.ts"))).toBe("deny");
    expect(opts.warn).toHaveBeenCalledTimes(1);
    expect(opts.warn).toHaveBeenCalledWith("roles:executor-home", expect.stringMatching(
      /the git common directory could not be read \(its \.git file names a Windows drive path.*\); the executor home is not denied, so role agents get no external_directory rule \(fail closed\)$/,
    ));
  });

  it("fails closed on an unparsable .git off win32, and only warns on win32 as before", async () => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), "garbage\n");
    const posix = options(wt, [wt], { executorPlatform: false, platform: "linux" });
    const closed = await registerRoleAgents({}, rolesConfig(), posix);
    expect(closed.externalDirectory).toEqual([]);
    expect(closed.externalDirectoryDenied).toEqual([]);
    expect(posix.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", expect.stringContaining(
      "the git common directory could not be read (its .git file has no gitdir: line); the executor home is not denied, so role agents get no external_directory rule (fail closed)",
    ));
    const windows = options(wt, [wt], { executorPlatform: false, platform: "win32" });
    const warned = await registerRoleAgents({}, rolesConfig(), windows);
    expect(warned.externalDirectory).toEqual([join(wt, "*")]);
    expect(warned.externalDirectoryDenied).toEqual([]);
    expect(windows.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home",
      "roles mode (OpenCode v2 only): the git common directory could not be read (its .git file has no gitdir: line); the executor home is not denied");
  });

  it("fails closed when the found home has no canonical form off win32, and only warns on win32", async () => {
    const base = temp(), main = join(base, "repo~1");
    mkdirSync(join(main, ".git"), { recursive: true });
    const home = join(main, ".git", "omr-executor");
    const cases = [
      ["linux", [], "; the executor home is not denied, so role agents get no external_directory rule (fail closed)"],
      ["win32", [join(base, "*")], "; the executor home is not denied"],
    ] as const;
    for (const [platform, allows, tail] of cases) {
      const opts = options(main, [], { executorPlatform: false, platform, commonDir: notWsl });
      const result = await registerRoleAgents({}, rolesConfig([slash(base)]), opts);
      expect(result.externalDirectory).toEqual(allows);
      expect(result.externalDirectoryDenied).toEqual([]);
      expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", "roles mode (OpenCode v2 only): the executor home "
        + `${home} contains an 8.3 short-name component; use the long form of the path${tail}`);
    }
  });
});

describe("#192 role agent registration through git, off win32 (git fails)", () => {
  /** git's answer for `rev-parse --git-common-dir`: exit 128 with `stderr`. */
  function gitFails(stderr: string) {
    vi.spyOn(gitTools, "gitExecutable").mockReturnValue("git");
    vi.spyOn(gitTools, "inheritedSafeDirectoryArgs").mockResolvedValue([]);
    return vi.spyOn(gitTools, "spawnBounded").mockResolvedValue({
      code: 128, output: Buffer.alloc(0), stderr: Buffer.from(`${stderr}\n`), truncated: false,
    });
  }

  it("denies the home found on disk when git cannot read the worktree's gitdir: D:/… (no slots grant)", async () => {
    const base = temp(), auto = join(base, "auto"), wt = join(base, "wt"), slots = temp("omr-common-dir-slots-");
    const { common } = driveRepository(auto);
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    const spawn = gitFails("fatal: not a git repository: /mnt/d/x/.git/worktrees/wt");
    const opts = options(wt, [wt], { platform: "linux", commonDir: wslSeams(auto) });
    const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
    expect(spawn).toHaveBeenCalledWith("git", expect.arrayContaining(["rev-parse", "--git-common-dir"]), wt, expect.any(Object));
    expect(result.externalDirectoryDenied).toEqual([join(common, "omr-executor", "*"), foldedDenyPattern(join(common, "omr-executor"))]);
    expect(result.externalDirectory).toEqual([join(wt, "*")]);
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it("fails closed when git reports no repository but the .git on disk cannot be read", async () => {
    const wt = join(temp(), "wt"), slots = temp("omr-common-dir-slots-");
    put(join(wt, ".git"), "gitdir: D:/x/.git/worktrees/wt\n");
    gitFails("fatal: not a git repository: /mnt/d/x/.git/worktrees/wt");
    const opts = options(wt, [wt], { platform: "linux", commonDir: notWsl });
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig(undefined, slots), opts);
    expect(result.externalDirectory).toEqual([]);
    expect(result.externalDirectoryDenied).toEqual([]);
    expect(externalRules(agents)).toEqual([]);
    expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", expect.stringContaining("(fail closed)"));
  });

  it("fails closed on any other git failure when the .git on disk cannot be read (invalid gitfile format)", async () => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), "garbage\n");
    gitFails(`fatal: invalid gitfile format: ${wt}/.git`);
    const opts = options(wt, [wt], { platform: "linux", commonDir: notWsl });
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig(), opts);
    expect(result.externalDirectory).toEqual([]);
    expect(result.externalDirectoryDenied).toEqual([]);
    expect(externalRules(agents)).toEqual([]);
    expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", "roles mode (OpenCode v2 only): the git common directory could not be read "
      + "(its .git file has no gitdir: line); the executor home is not denied, so role agents get no external_directory rule (fail closed)");
  });

  it("denies the home found on disk on any other git failure (dubious ownership), with one warning and no slots grant", async () => {
    const main = join(temp(), "main"), slots = temp("omr-common-dir-slots-");
    mkdirSync(join(main, ".git"), { recursive: true });
    gitFails(`fatal: detected dubious ownership in repository at '${slash(main)}'`);
    const opts = options(main, [main], { platform: "linux", commonDir: notWsl });
    const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
    expect(result.externalDirectoryDenied).toEqual([join(main, ".git", "omr-executor", "*")]);
    expect(result.externalDirectory).toEqual([join(main, "*")]);
    expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", expect.stringMatching(
      /\(128\): fatal: detected dubious ownership in repository at .*\); it is denied as found on disk and role agents get no slots external_directory rule$/,
    ));
  });

  it("H1: a home found on disk on a Windows drive after a git failure is denied in every case: one home warning, allows kept", async () => {
    const base = temp(), auto = join(base, "auto"), main = join(auto, "d", "x"), slots = temp("omr-common-dir-slots-");
    mkdirSync(join(main, ".git"), { recursive: true });
    gitFails(`fatal: detected dubious ownership in repository at '${slash(main)}'`);
    const opts = options(main, [main], { platform: "linux", commonDir: wslSeams(auto) });
    const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
    const home = join(main, ".git", "omr-executor");
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    expect(result.externalDirectory).toEqual([join(main, "*")]);
    expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", expect.stringContaining("it is denied as found on disk"));
  });

  it("keeps git's warning on any other git failure when no repository is on disk", async () => {
    const dir = temp();
    const opts = options(dir, [dir], {
      platform: "linux",
      executorHome: vi.fn(async (): Promise<string> => { throw new Error("fatal: detected dubious ownership in repository"); }),
      commonDir: { ...notWsl, lstat: () => undefined, bareShaped: () => false },
    });
    const result = await registerRoleAgents({}, rolesConfig(), opts);
    expect(result.externalDirectory).toEqual([join(dir, "*")]);
    expect(result.externalDirectoryDenied).toEqual([]);
    expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", "roles mode (OpenCode v2 only): the executor home could not be resolved "
      + "(fatal: detected dubious ownership in repository); the executor home is not denied and role agents get no slots external_directory rule");
  });

  it("stays silent when git reports no repository and none is on disk (D7)", async () => {
    const dir = temp();
    const opts = options(dir, [], {
      platform: "linux",
      executorHome: vi.fn(async (): Promise<string> => { throw new Error(`Cannot resolve the git common directory of ${dir} (128): fatal: not a git repository (or any of the parent directories): .git`); }),
      commonDir: { lstat: () => undefined, bareShaped: () => false },
    });
    const result = await registerRoleAgents({}, rolesConfig(), opts);
    expect(result.externalDirectoryDenied).toEqual([]);
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it("keeps git's answer on win32: no on-disk lookup, allows kept, the same warning as before", async () => {
    const wt = join(temp(), "wt");
    put(join(wt, ".git"), "garbage\n");
    const lstat = vi.fn(() => undefined);
    for (const [message, warned] of [[`fatal: not a git repository: ${wt}`, false], ["fatal: detected dubious ownership in repository", true]] as const) {
      const opts = options(wt, [wt], {
        platform: "win32",
        executorHome: vi.fn(async (): Promise<string> => { throw new Error(`Cannot resolve the git common directory of ${wt} (128): ${message}`); }),
        commonDir: { lstat },
      });
      const result = await registerRoleAgents({}, rolesConfig(), opts);
      expect(result.externalDirectory).toEqual([join(wt, "*")]);
      expect(result.externalDirectoryDenied).toEqual([]);
      if (warned) {
        expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", `roles mode (OpenCode v2 only): the executor home could not be resolved `
          + `(Cannot resolve the git common directory of ${wt} (128): ${message}); the executor home is not denied and role agents get no slots external_directory rule`);
      } else {
        expect(opts.warn).not.toHaveBeenCalled();
      }
    }
    expect(lstat).not.toHaveBeenCalled();
  });
});

describe("#192 role agent registration through git, off win32 (git resolves the home)", () => {
  /** A repository at `main` whose home git reports; `realpath` keeps the host's spelling of each entry. */
  function viaGit(main: string, commonDir: Omit<CommonDirDeps, "platform">, platform: NodeJS.Platform = "linux") {
    const home = join(main, ".git", "omr-executor");
    const executorHome = vi.fn(async () => home);
    return { home, opts: options(main, [main], { platform, commonDir, executorHome, realpath: (path: string) => path }) };
  }

  it("H1: denies the home git returns on a Windows drive under WSL in every case and keeps the allows that reach it", async () => {
    const base = temp(), auto = join(base, "auto"), main = join(auto, "d", "x"), slots = temp("omr-common-dir-slots-");
    const { home, opts } = viaGit(main, wslSeams(auto));
    const spawn = noGit();
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig(undefined, slots), opts);
    expect(spawn).not.toHaveBeenCalled();
    expect(opts.executorHome).toHaveBeenCalledWith(main);
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    // The worktree allow reaches the home in another letter case (`.GIT`): kept, the deny in every case answers for it.
    expect(result.externalDirectory).toEqual([join(main, "*"), join(slots, "*")]);
    expect(opts.warn).not.toHaveBeenCalled();
    const policy = permissionRules(agents.implementer!.permission as PermissionMap);
    expect(evaluatePermission(policy, "external_directory", join(main, ".GIT", "omr-executor", "ledger.json"))).toBe("deny");
    expect(evaluatePermission(policy, "external_directory", join(main, "src", "x.ts"))).toBe("allow");
  });

  it.each([
    ["a Linux-side repository under WSL", true, "home"],
    ["the automount root's own directories (WSLg)", true, "wslg"],
    ["a drive path outside WSL", false, "d"],
  ])("keeps the allows of %s", async (_label, isWsl, where) => {
    const base = temp(), auto = join(base, "auto"), slots = temp("omr-common-dir-slots-");
    const main = where === "home" ? join(base, "home", "x") : join(auto, where, "x");
    const { home, opts } = viaGit(main, { ...wslSeams(auto), isWsl: () => isWsl });
    const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
    expect(result.externalDirectoryDenied).toEqual([join(home, "*")]);
    expect(result.externalDirectory).toEqual([join(main, "*"), join(slots, "*")]);
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it("asks nothing of WSL on win32, where the deny already matches case-blind", async () => {
    const base = temp(), auto = join(base, "auto"), main = join(auto, "d", "x"), slots = temp("omr-common-dir-slots-");
    const isWsl = vi.fn(() => true), readWslConf = vi.fn(() => undefined);
    const { opts } = viaGit(main, { isWsl, readWslConf }, "win32");
    const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
    expect(result.externalDirectory).toEqual([join(main, "*"), join(slots, "*")]);
    expect(isWsl).not.toHaveBeenCalled();
    expect(readWslConf).not.toHaveBeenCalled();
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it("#192 PR4 H1: on macOS a home on a volume that ignores case is denied in every case; the allows stay, no warning", async () => {
    const base = temp(), main = join(base, "x"), slots = temp("omr-common-dir-slots-");
    const foldsCase = vi.fn(() => true);
    const { home, opts } = viaGit(main, { ...notWsl, foldsCase }, "darwin");
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig(undefined, slots), opts);
    expect(foldsCase).toHaveBeenCalledWith(home);
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    expect(result.externalDirectory).toEqual([join(main, "*"), join(slots, "*")]);
    expect(opts.warn).not.toHaveBeenCalled();
    const policy = permissionRules(agents.implementer!.permission as PermissionMap);
    expect(evaluatePermission(policy, "external_directory", join(main, ".GIT", "omr-executor", "ledger.json"))).toBe("deny");
    expect(evaluatePermission(policy, "external_directory", join(main, ".git", "OMR-Executor", "ledger.json"))).toBe("deny");
    expect(evaluatePermission(policy, "external_directory", join(main, "src", "x.ts"))).toBe("allow");
  });

  it("#192 PR4 H1: routing.repoParents, routing.workRoots and approved-root allows that cover the home survive on such a volume", async () => {
    const base = temp(), parents = join(base, "git"), main = join(parents, "repo"), approved = join(base, "approved");
    const slots = temp("omr-common-dir-slots-");
    const { home, opts } = viaGit(main, { ...notWsl, foldsCase: () => true }, "darwin");
    const now = Date.now();
    const cfg = rolesConfig([`${slash(base)}/*`], slots);
    (cfg.routing as Record<string, unknown>).repoParents = [parents];
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, cfg, {
      ...opts, approvedRoots: [{ path: approved, approvedAt: now - 1000, lastUsedAt: now }], now: () => now,
    });
    // Each of these reaches the home once case is ignored, or lies beside it; none is withheld (before H1 all three were).
    expect(result.externalDirectory.map(slash).sort()).toEqual(
      [join(main, "*"), `${base}/*`, join(parents, "*"), join(approved, "*"), join(slots, "*")].map(slash).sort());
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    expect(opts.warn).not.toHaveBeenCalled();
    const policy = permissionRules(agents.implementer!.permission as PermissionMap);
    // A sibling repository under the parent is still readable; the home is not, in any letter case.
    expect(evaluatePermission(policy, "external_directory", join(parents, "sibling", "README.md"))).toBe("allow");
    expect(evaluatePermission(policy, "external_directory", join(parents, "REPO", ".GIT", "omr-executor", "x"))).toBe("deny");
  });

  it("#192 PR4 H1: a home whose path is not ASCII still withholds the allows that reach it, with one warning", async () => {
    const base = temp(), main = join(base, "caf\u00e9"), slots = temp("omr-common-dir-slots-");
    const { home, opts } = viaGit(main, { ...notWsl, foldsCase: () => true }, "darwin");
    const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
    expect(result.externalDirectory).toEqual([join(slots, "*")]);
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home-case", `roles mode (OpenCode v2 only): the executor home ${home} `
      + "is on a volume that ignores letter case, but the deny matches case-sensitively, and its deny in every letter case does not "
      + `cover a path that is not ASCII; role agents do not get the external_directory rules that reach it (${join(main, "*")})`);
  });

  it("#192 PR4, #246: keeps the allows and adds no deny on a case-sensitive macOS or Linux volume; never asks on win32", async () => {
    // win32 matches case-blind already: nothing to ask, even of a volume that would say it folds.
    for (const [platform, folds, asked] of [["darwin", false, true], ["linux", false, true], ["win32", true, false]] as const) {
      const base = temp(), main = join(base, "x"), slots = temp("omr-common-dir-slots-");
      const foldsCase = vi.fn(() => folds);
      const { home, opts } = viaGit(main, { ...notWsl, foldsCase }, platform);
      const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
      expect(result.externalDirectory, platform).toEqual([join(main, "*"), join(slots, "*")]);
      expect(result.externalDirectoryDenied, platform).toEqual([join(home, "*")]);
      expect(foldsCase.mock.calls.length > 0, platform).toBe(asked);
      expect(opts.warn).not.toHaveBeenCalled();
    }
  });

  it("#192 PR4: a home found on disk on macOS is folded the same way (git failed: only the home warning)", async () => {
    const base = temp(), main = join(base, "main"), wt = join(base, "elsewhere", "wt");
    mkdirSync(join(main, ".git"), { recursive: true });
    mkdirSync(wt, { recursive: true });
    vi.spyOn(gitTools, "gitExecutable").mockReturnValue("git");
    vi.spyOn(gitTools, "inheritedSafeDirectoryArgs").mockResolvedValue([]);
    vi.spyOn(gitTools, "spawnBounded").mockResolvedValue({
      code: 128, output: Buffer.alloc(0), stderr: Buffer.from(`fatal: detected dubious ownership in repository at '${slash(main)}'\n`), truncated: false,
    });
    const home = join(main, ".git", "omr-executor");
    const opts = options(main, [main, wt], { platform: "darwin", commonDir: { ...notWsl, foldsCase: () => true } });
    const result = await registerRoleAgents({}, rolesConfig(), opts);
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    expect(result.externalDirectory).toEqual([join(main, "*"), join(wt, "*")]);
    expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", expect.stringContaining("it is denied as found on disk"));
  });

  it("#246: on Linux a home on a volume that ignores case (exFAT/vfat, CIFS, ext4 casefold) is denied in every case; the allows stay", async () => {
    const base = temp(), main = join(base, "x"), slots = temp("omr-common-dir-slots-");
    const foldsCase = vi.fn(() => true);
    const { home, opts } = viaGit(main, { ...notWsl, foldsCase }, "linux");
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, rolesConfig(undefined, slots), opts);
    expect(foldsCase).toHaveBeenCalledWith(home);
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    expect(result.externalDirectory).toEqual([join(main, "*"), join(slots, "*")]);
    expect(opts.warn).not.toHaveBeenCalled();
    const policy = permissionRules(agents.implementer!.permission as PermissionMap);
    // Sentinels: the home in other letter cases is denied; the repository, a sibling entry of the home and the slots
    // root stay reachable.
    expect(evaluatePermission(policy, "external_directory", join(main, ".GIT", "omr-executor", "ledger.json"))).toBe("deny");
    expect(evaluatePermission(policy, "external_directory", join(main, ".git", "OMR-Executor", "ledger.json"))).toBe("deny");
    expect(evaluatePermission(policy, "external_directory", join(main, "src", "x.ts"))).toBe("allow");
    expect(evaluatePermission(policy, "external_directory", join(main, ".git", "omr-executorx", "x"))).toBe("allow");
    expect(evaluatePermission(policy, "external_directory", join(slots, "slot-1", "x.ts"))).toBe("allow");
  });

  it("#246: a home found on disk on Linux is folded the same way when its volume ignores case (git failed: only the home warning)", async () => {
    const base = temp(), main = join(base, "main"), wt = join(base, "elsewhere", "wt");
    mkdirSync(join(main, ".git"), { recursive: true });
    mkdirSync(wt, { recursive: true });
    vi.spyOn(gitTools, "gitExecutable").mockReturnValue("git");
    vi.spyOn(gitTools, "inheritedSafeDirectoryArgs").mockResolvedValue([]);
    vi.spyOn(gitTools, "spawnBounded").mockResolvedValue({
      code: 128, output: Buffer.alloc(0), stderr: Buffer.from(`fatal: detected dubious ownership in repository at '${slash(main)}'\n`), truncated: false,
    });
    const home = join(main, ".git", "omr-executor");
    for (const folds of [true, false]) {
      const opts = options(main, [main, wt], { platform: "linux", commonDir: { ...notWsl, foldsCase: () => folds } });
      const result = await registerRoleAgents({}, rolesConfig(), opts);
      // A case-sensitive volume gets exactly what it got before #246: the literal deny only.
      expect(result.externalDirectoryDenied, String(folds)).toEqual(folds ? [join(home, "*"), foldedDenyPattern(home)] : [join(home, "*")]);
      expect(result.externalDirectory, String(folds)).toEqual([join(main, "*"), join(wt, "*")]);
      expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home", expect.stringContaining("it is denied as found on disk"));
    }
  });

  it("#246: on Linux a non-ASCII home folds by its volume only: nothing new on a case-sensitive one, the allows withheld on a folding one", async () => {
    for (const folds of [false, true]) {
      const base = temp(), main = join(base, "caf\u00e9"), slots = temp("omr-common-dir-slots-");
      const { home, opts } = viaGit(main, { ...notWsl, foldsCase: () => folds }, "linux");
      const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
      if (!folds) {
        // ext4 without casefold matches names byte for byte: the non-ASCII segment alone does not fold (unlike macOS).
        expect(result.externalDirectory).toEqual([join(main, "*"), join(slots, "*")]);
        expect(result.externalDirectoryDenied).toEqual([join(home, "*")]);
        expect(opts.warn).not.toHaveBeenCalled();
        continue;
      }
      expect(result.externalDirectory).toEqual([join(slots, "*")]);
      expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
      expect(opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home-case", `roles mode (OpenCode v2 only): the executor home ${home} `
        + "is on a volume that ignores letter case, but the deny matches case-sensitively, and its deny in every letter case does not "
        + `cover a path that is not ASCII; role agents do not get the external_directory rules that reach it (${join(main, "*")})`);
    }
  });

  /** A repository `name` under a `routing.repoParents` parent, its home git resolves, on a `platform` volume that folds. */
  async function underRepoParent(name: string, platform: NodeJS.Platform) {
    const base = temp(), parents = join(base, "git"), main = join(parents, name), slots = temp("omr-common-dir-slots-");
    const { home, opts } = viaGit(main, { ...notWsl, foldsCase: () => true }, platform);
    const cfg = rolesConfig(undefined, slots);
    (cfg.routing as Record<string, unknown>).repoParents = [parents];
    const agents: Record<string, Record<string, unknown>> = {};
    const result = await registerRoleAgents(agents, cfg, opts);
    return { home, main, parents, slots, opts, result, policy: permissionRules(agents.implementer!.permission as PermissionMap) };
  }

  it("#246 M1: on a Linux casefold volume an allow above a home segment holding a letter pair one character folds to is withheld", async () => {
    const r = await underRepoParent("config", "linux");
    // ext4/f2fs casefold folds one code point into `fi` (and ss, st, ff, fl): the deny with one `?` per letter cannot
    // answer for that spelling below the repoParents rule, so that rule is not granted. The worktree rule spells
    // `config` itself (the host matches it case-sensitively) and is kept, as is the slots root.
    expect(r.result.externalDirectory.map(slash).sort()).toEqual([join(r.main, "*"), join(r.slots, "*")].map(slash).sort());
    expect(r.result.externalDirectoryDenied).toEqual([join(r.home, "*"), foldedDenyPattern(r.home)]);
    expect(r.opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home-case", `roles mode (OpenCode v2 only): the executor home ${r.home} `
      + "is on a volume that ignores letter case, but the deny matches case-sensitively, and its deny in every letter case does not "
      + `cover a spelling its volume folds from one other character (ss, st, ff, fi, fl, ; or \`); role agents do not get the external_directory rules that reach it (${r.parents}/*)`);
    // Sentinels: the home stays denied, the repository readable through its own rule.
    expect(evaluatePermission(r.policy, "external_directory", join(r.main, ".GIT", "omr-executor", "x"))).toBe("deny");
    expect(evaluatePermission(r.policy, "external_directory", join(r.main, "src", "x.ts"))).toBe("allow");
  });

  it("#246 M1: a home without those letter pairs keeps the repoParents allow on a Linux casefold volume, silently", async () => {
    const r = await underRepoParent("repo", "linux");
    expect(r.result.externalDirectory.map(slash).sort()).toEqual([join(r.main, "*"), join(r.parents, "*"), join(r.slots, "*")].map(slash).sort());
    expect(r.result.externalDirectoryDenied).toEqual([join(r.home, "*"), foldedDenyPattern(r.home)]);
    expect(r.opts.warn).not.toHaveBeenCalled();
    expect(evaluatePermission(r.policy, "external_directory", join(r.parents, "REPO", ".GIT", "omr-executor", "x"))).toBe("deny");
    expect(evaluatePermission(r.policy, "external_directory", join(r.parents, "sibling", "README.md"))).toBe("allow");
  });

  it("#246 M1: on macOS only the NFD singletons withhold: a `;` below the allow does, a letter pair does not (known limit)", async () => {
    const semi = await underRepoParent("a;b", "darwin");
    expect(semi.result.externalDirectory.map(slash).sort()).toEqual([join(semi.main, "*"), join(semi.slots, "*")].map(slash).sort());
    expect(semi.opts.warn).toHaveBeenCalledExactlyOnceWith("roles:executor-home-case", expect.stringContaining(
      `does not cover a spelling its volume folds from one other character (; or \`); role agents do not get the external_directory rules that reach it (${semi.parents}/*)`));
    const pair = await underRepoParent("config", "darwin");
    expect(pair.result.externalDirectory.map(slash).sort()).toEqual([join(pair.main, "*"), join(pair.parents, "*"), join(pair.slots, "*")].map(slash).sort());
    expect(pair.opts.warn).not.toHaveBeenCalled();
  });

  it("#246 M1: a home on a Windows drive under WSL keeps the allow above a letter pair (NTFS folds one character to one)", async () => {
    const base = temp(), auto = join(base, "auto"), main = join(auto, "d", "config"), slots = temp("omr-common-dir-slots-");
    const { home, opts } = viaGit(main, wslSeams(auto));
    const cfg = rolesConfig([`${slash(auto)}/d/*`], slots);
    const result = await registerRoleAgents({}, cfg, opts);
    expect(result.externalDirectory.map(slash).sort()).toEqual([join(main, "*"), join(slots, "*"), `${slash(auto)}/d/*`].map(slash).sort());
    expect(result.externalDirectoryDenied).toEqual([join(home, "*"), foldedDenyPattern(home)]);
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it("#246: under WSL a Linux-side home is asked too; a home on a Windows drive is folded without asking", async () => {
    const base = temp(), auto = join(base, "auto"), slots = temp("omr-common-dir-slots-");
    for (const [main, onDrive] of [[join(base, "home", "x"), false], [join(auto, "d", "x"), true]] as const) {
      const foldsCase = vi.fn(() => true);
      const { home, opts } = viaGit(main, { ...wslSeams(auto), foldsCase });
      const result = await registerRoleAgents({}, rolesConfig(undefined, slots), opts);
      expect(result.externalDirectoryDenied, main).toEqual([join(home, "*"), foldedDenyPattern(home)]);
      expect(result.externalDirectory, main).toEqual([join(main, "*"), join(slots, "*")]);
      expect(foldsCase.mock.calls.length > 0, main).toBe(!onDrive);
      expect(opts.warn).not.toHaveBeenCalled();
    }
  });
});

describe("#192 PR4 H1/L1: the deny in every letter case and where a home folds", () => {
  const home = "/Users/me/git/repo/.git/omr-executor";

  it("the folded deny matches every ASCII case variant through the host matcher; the literal deny does not off win32", () => {
    const folded = foldedDenyPattern(home);
    expect(slash(folded)).toBe("/?????/??/???/????/.???/???-????????/*");
    for (const variant of ["/USERS/ME/GIT/REPO/.GIT/OMR-EXECUTOR/ledger.json", "/users/me/Git/repo/.Git/omr-Executor/x/y", `${home}/ledger.json`]) {
      expect(permissionMatches(variant, folded), variant).toBe(true);
    }
    expect(permissionMatches("/Users/me/git/repo/.git/omr-executorx/ledger.json", folded)).toBe(false);
    expect(permissionMatches("/Users/me/git/repo/src/x.ts", folded)).toBe(false);
    if (process.platform !== "win32") expect(permissionMatches("/USERS/me/git/repo/.git/omr-executor/ledger.json", join(home, "*"))).toBe(false);
  });

  it("asciiPath and insideFolded: what the folded deny cannot answer for", () => {
    expect(asciiPath(home)).toBe(true);
    expect(asciiPath("/Users/me/caf\u00e9/.git/omr-executor")).toBe(false);
    expect(insideFolded("/users/me/git/repo/.GIT/omr-executor/*", home)).toBe(true);
    expect(insideFolded("/Users/me/git/repo/.git/omr-executor/sub/*", home)).toBe(true);
    expect(insideFolded("/Users/me/git/repo/*", home)).toBe(false);
    expect(insideFolded("/Users/me/git/repo/.git/omr-*", home)).toBe(false);
  });

  it("#246 M1: respelledBelow looks at the home's segments from the allow's last complete prefix segment down", () => {
    const config = "/home/me/config/.git/omr-executor";
    // Linux (full case folding): a letter pair one code point folds to, below the prefix.
    expect(respelledBelow("/home/me/*", config, true)).toBe(true);
    expect(respelledBelow("/home/me/*", "/home/me/repo/.git/omr-executor", true)).toBe(false);
    for (const name of ["mass", "first", "stuff", "flow", "dist", "OFFICE"]) expect(respelledBelow("/home/me/*", `/home/me/${name}/.git/omr-executor`, true), name).toBe(true);
    // The allow spells `config` itself (matched case-sensitively): nothing below it folds that way.
    expect(respelledBelow("/home/me/config/*", config, true)).toBe(false);
    // A glob inside a segment leaves that segment to the volume.
    expect(respelledBelow("/home/me/con*", config, true)).toBe(true);
    // A pair above the prefix does not count.
    expect(respelledBelow("/home/stuff/repo/*", "/home/stuff/repo/.git/omr-executor", true)).toBe(false);
    // NFD singletons, on either platform; macOS is not given the pairs.
    expect(respelledBelow("/Users/me/*", "/Users/me/a;b/.git/omr-executor", false)).toBe(true);
    expect(respelledBelow("/Users/me/*", "/Users/me/a`b/.git/omr-executor", false)).toBe(true);
    expect(respelledBelow("/Users/me/*", "/Users/me/config/.git/omr-executor", false)).toBe(false);
    // Why: the deny writes one `?` per letter, so a spelling with one code point for two letters is one unit short.
    expect(permissionMatches("/home/me/con\uFB01g/.git/omr-executor/x", foldedDenyPattern(config))).toBe(false);
    expect(permissionMatches("/home/me/CONFIG/.git/omr-executor/x", foldedDenyPattern(config))).toBe(true);
  });

  it("L1: asks each entry from the home up to the highest allow that reaches it, and counts a non-ASCII segment there", () => {
    const asked: string[] = [];
    const only = (folding: string) => (path: string): boolean => {
      asked.push(slash(path));
      return slash(path) === folding;
    };
    // A case-sensitive repository volume mounted below a folding /Users/me: `git` folds, below the allow /Users/me/*.
    expect(homeFoldsBelow(home, ["/Users/me/*", "/Users/me/git/repo/*"], only("/Users/me/git"))).toBe(true);
    asked.length = 0;
    // Folding above the highest allow does not count, and nothing above it is asked.
    expect(homeFoldsBelow(home, ["/Users/me/git/repo/*"], only("/Users/me/git"))).toBe(false);
    expect(asked).toEqual(["/Users/me/git/repo/.git/omr-executor", "/Users/me/git/repo/.git"]);
    // A glob prefix ending inside a segment counts that segment (`/Users/me/git/re*`: `repo` is below its directory).
    expect(homeFoldsBelow(home, ["/Users/me/git/re*"], only("/Users/me/git/repo"))).toBe(true);
    // An NFD or NFC spelling below the allow folds; one above it is literal in the allow too.
    const nfd = "/Users/me/cafe\u0301/repo/.git/omr-executor";
    expect(homeFoldsBelow(nfd, ["/Users/me/*"], () => false)).toBe(true);
    expect(homeFoldsBelow(nfd, ["/Users/me/cafe\u0301/repo/*"], () => false)).toBe(false);
    // #246 (Linux): without `nonAsciiFolds` the segment counts only by its volume's answer.
    expect(homeFoldsBelow(nfd, ["/Users/me/*"], () => false, false)).toBe(false);
    expect(homeFoldsBelow(nfd, ["/Users/me/*"], only("/Users/me/cafe\u0301"), false)).toBe(true);
    // The home's own entry is always asked, even for an allow inside it.
    asked.length = 0;
    expect(homeFoldsBelow(home, [`${home}/sub/*`], only(home))).toBe(true);
    expect(asked).toEqual([home]);
  });
});
