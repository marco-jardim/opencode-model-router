import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { constants as osConstants } from "node:os";
import { execGit, GitExitError, gitExitCode, snapshotTree, SNAPSHOT_GIT_MAX_BUFFER, SNAPSHOT_GIT_TIMEOUT_MS, type SnapshotGitOptions } from "../../src/verify/tree";

const state = vi.hoisted(() => ({
  head: "head1", status: "", diff: "", index: "", untracked: "", content: "", stage: "", error: false,
  /** Line 2 of `rev-parse HEAD --symbolic-full-name HEAD` (`HEAD` when detached); null = no second line. */
  branchRef: "refs/heads/main" as string | null,
  calls: [] as string[][], directories: [] as string[], binaries: [] as string[],
  priorities: [] as [number, number][], priorityThrows: false,
  hashError: null as Error | null,
  realpathError: null as Error | null,
}));
/** git's own subcommand and arguments: the argv after the global options (`--no-pager`, `--no-optional-locks`, `-c k=v`). */
const { subcommand } = vi.hoisted(() => ({
  subcommand: (args: readonly string[]): string[] => {
    let i = 0;
    while (i < args.length) {
      if (args[i] === "-c") i += 2;
      else if (args[i] === "--no-pager" || args[i] === "--no-optional-locks") i += 1;
      else break;
    }
    return args.slice(i);
  },
}));
vi.mock("node:os", async importOriginal => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: (await import("../setup/home-guard")).guardedHomedir, // keep the global home guard (QA-1.1-22)
  tmpdir: (await import("../setup/home-guard")).guardedTmpdir, // and the temp guard (QA-2.1-4)
  setPriority: (pid: number, priority: number) => {
    state.priorities.push([pid, priority]);
    if (state.priorityThrows) throw new Error("ESRCH");
  },
}));
vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    spawn: (binary: string, rawArgs: string[], options: { cwd: string }) => {
      state.binaries.push(binary);
      // POSIX low priority: `nice -n 10 -- git …`; record git's own argv either way.
      const args = binary === "nice" ? rawArgs.slice(4) : rawArgs;
      state.calls.push(args);
      state.directories.push(options.cwd);
      const command = subcommand(args).join(" ");
      const output = command === "rev-parse --show-toplevel" ? process.cwd()
        : command === "rev-parse HEAD" ? state.head
        : command === "rev-parse HEAD --symbolic-full-name HEAD" ? state.head + (state.branchRef === null ? "" : `\n${state.branchRef}\n`)
        : command.startsWith("status") ? state.status
        : command.startsWith("diff HEAD") ? state.diff
        : command.startsWith("diff --cached") ? state.index
        : command === "ls-files --stage" ? state.stage : state.untracked;
      const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter() });
      setImmediate(() => {
        if (output) child.stdout.emit("data", Buffer.from(output));
        child.emit("close", state.error ? 1 : 0, null);
      });
      return child;
    },
  };
});
vi.mock("node:fs/promises", () => ({
  realpath: async (path: string) => {
    if (state.realpathError) throw state.realpathError;
    return path;
  },
  lstat: async () => ({ mode: 33188, size: 4, isFile: () => true, isSymbolicLink: () => false }),
  readFile: async () => {
    if (state.hashError) throw state.hashError;
    return state.content;
  },
  readlink: async () => "target",
}));
/** QA-1 F4: the hardening a `hardened` snapshot takes from git-tools.ts (loaded only then), pinned here. */
const HARDENED = vi.hoisted(() => ({
  prefix: ["--no-optional-locks", "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=NUL"],
  trusted: ["-c", "safe.directory=D:/trusted"],
  /** Cross-repo QA round 2: the inherited line-ending settings (git-tools.ts inheritedConfigArgs), passed after `trusted`. */
  inherited: ["-c", "core.autocrlf=true", "-c", "core.eol=crlf"],
  inheritedCalls: [] as { executable: string; root: string; base: string[] }[],
  env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" },
  executable: "C:/Program Files/Git/cmd/git.exe",
  /** #141: the directories workRootGuards was asked for, and the guards gitExecutable was given, in call order. */
  guardRoots: [] as string[],
  executableGuards: [] as string[][],
  /** #141: when set, gitExecutable refuses (a planted git inside the guards, or none found) by throwing this. */
  refuse: undefined as string | undefined,
  /** The repository-only driver blanking (git-tools repositoryDriverArgs) the snapshot is given, and the calls it made. */
  drivers: [] as string[],
  driverCalls: [] as { root: string; executable: string | undefined; timeoutMs: number | undefined; env: NodeJS.ProcessEnv | undefined; required: boolean | undefined }[],
  /** When set, repositoryDriverArgs rejects with this (an unreadable listing). */
  driversFail: undefined as string | undefined,
}));
vi.mock("../../src/router/git-tools", async importOriginal => ({
  ...(await importOriginal<typeof import("../../src/router/git-tools")>()),
  hardeningArgs: () => [...HARDENED.prefix],
  inheritedSafeDirectoryArgs: async () => [...HARDENED.trusted],
  inheritedConfigArgs: async (executable: string, root: string, base: readonly string[]) => {
    HARDENED.inheritedCalls.push({ executable, root, base: [...base] });
    return [...HARDENED.inherited];
  },
  gitEnvironment: () => ({ ...HARDENED.env }),
  gitExecutable: (guards: readonly string[] = []) => {
    HARDENED.executableGuards.push([...guards]);
    if (HARDENED.refuse !== undefined) throw new Error(HARDENED.refuse);
    return HARDENED.executable;
  },
  workRootGuards: (root: string) => {
    HARDENED.guardRoots.push(root);
    return [root, `${root}/.guard`];
  },
  repositoryDriverArgs: async (root: string, options: { executable?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; required?: boolean } = {}) => {
    HARDENED.driverCalls.push({ root, executable: options.executable, timeoutMs: options.timeoutMs, env: options.env, required: options.required });
    if (HARDENED.driversFail !== undefined) throw new Error(HARDENED.driversFail);
    return [...HARDENED.drivers];
  },
}));
beforeEach(() => Object.assign(HARDENED, { guardRoots: [], executableGuards: [], refuse: undefined, drivers: [], driverCalls: [], driversFail: undefined }));
beforeEach(() => Object.assign(state, {
  head: "head1", status: "", diff: "", index: "", untracked: "", content: "", stage: "", error: false,
  branchRef: "refs/heads/main",
  calls: [], directories: [], binaries: [], priorities: [], priorityThrows: false,
  hashError: null, realpathError: null,
}));
const capture = () => snapshotTree(process.cwd(), new AbortController().signal);
describe("Git tree fingerprint adapter", () => {
  it("fingerprints the whole repository even when tests run in a subdirectory", async () => {
    const cwd = resolve("packages/app");
    const snapshot = await snapshotTree(cwd, new AbortController().signal);
    expect(snapshot?.cwd).toBe(cwd);
    expect(state.directories[0]).toBe(cwd);
    expect(state.directories.slice(1).every(dir => dir === process.cwd())).toBe(true);
  });
  it.each(["diff", "index", "status", "content"] as const)("hash changes with %s, including same-path untracked content edits", async field => {
    state.untracked = "untracked.txt\0";
    const first = await capture(); state[field] = "changed";
    expect((await capture())?.fingerprint).not.toBe(first?.fingerprint);
    expect(state.calls.every(args => args[0] === "--no-pager")).toBe(true);
  });
  it("retains HEAD, dirty flag, and absolute changed paths including rename destinations", async () => {
    state.status = " M old.ts\0R  new.ts\0before.ts\0?? untracked.txt\0";
    const snapshot = await capture();
    expect(snapshot).toMatchObject({ head: "head1", dirty: true });
    expect(snapshot?.files.map(f => f.path)).toEqual([resolve("old.ts"), resolve("new.ts"), resolve("untracked.txt")]);
  });
  it("returns unavailable for Git errors, aborted captures, and submodules", async () => {
    state.error = true; expect(await capture()).toBeUndefined();
    state.error = false; state.stage = "160000 commit 0\tsubmodule";
    expect(await capture()).toBeUndefined(); state.stage = "";
    const controller = new AbortController(); controller.abort();
    expect(await snapshotTree(process.cwd(), controller.signal)).toBeUndefined();
  });
  it("reports a failing git call's reason while still returning undefined", async () => {
    state.error = true;
    const onError = vi.fn();
    await expect(snapshotTree(process.cwd(), new AbortController().signal, { onError })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("root: git exited with code 1");
  });
  it("reports git timeout and spawn errors, with bounded, single-line, scrubbed diagnostics", async () => {
    const timeout = `git timed out after ${SNAPSHOT_GIT_TIMEOUT_MS} ms`;
    for (const [error, expected] of [
      [new Error(timeout), timeout],
      [Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }), "ENOENT: spawn git ENOENT"],
      ["plain git failure", "plain git failure"],
    ] as const) {
      const onError = vi.fn();
      const git = async () => { throw error; };
      expect(await snapshotTree(process.cwd(), new AbortController().signal, { git, onError })).toBeUndefined();
      expect(onError).toHaveBeenCalledWith(`root: ${expected}`);
    }
    const onError = vi.fn();
    const git = async () => { throw new Error(`git failed\nghp_${"s".repeat(30)} ${"y".repeat(300)}`); };
    expect(await snapshotTree(process.cwd(), new AbortController().signal, { git, onError })).toBeUndefined();
    const reason = onError.mock.calls[0]![0] as string;
    expect(reason).toHaveLength(200);
    expect(reason).not.toMatch(/[\r\n]|ghp_/);
    expect(reason).toContain("[REDACTED]");
  });
  it.each(["root", "head", "index", "status", "diff-worktree", "diff-index", "untracked-list"])(
    "labels timeout and spawn failures at %s without retrying or returning a snapshot", async stage => {
      // The gitlink check (`ls-files --stage`) runs before status and the diffs.
      const commands = [
        "rev-parse --show-toplevel", "rev-parse HEAD --symbolic-full-name HEAD", "ls-files --stage",
        "status --porcelain=v1 -z --untracked-files=all", "diff HEAD --binary --no-ext-diff --no-textconv",
        "diff --cached --binary --no-ext-diff --no-textconv",
        "ls-files --others --exclude-standard --full-name -z",
      ];
      const index = ["root", "head", "index", "status", "diff-worktree", "diff-index", "untracked-list"].indexOf(stage);
      const timeout = `git timed out after ${SNAPSHOT_GIT_TIMEOUT_MS} ms`;
      for (const [error, expected] of [
        [new Error(timeout), `${stage}: ${timeout}`],
        [Object.assign(new Error(`spawn git ENOENT\ntoken=secret-123456 ${"x".repeat(300)}`), { code: "ENOENT" }),
          `${stage}: ENOENT: spawn git ENOENT token=[REDACTED] ${"x".repeat(300)}`.slice(0, 200)],
      ] as const) {
        const onError = vi.fn();
        const git = vi.fn(async (args: readonly string[], opts: SnapshotGitOptions) => {
          expect(opts.timeoutMs).toBe(10_000);
          if (subcommand(args).join(" ") === commands[index]) throw error;
          return execGit(args, opts);
        });
        expect(await snapshotTree(process.cwd(), new AbortController().signal, { git, onError })).toBeUndefined();
        expect(git).toHaveBeenCalledTimes(index + 1);
        expect(git.mock.calls.map(([args]) => subcommand(args).join(" "))).toEqual(commands.slice(0, index + 1));
        expect(onError).toHaveBeenCalledExactlyOnceWith(expected);
        expect(expected.length).toBeLessThanOrEqual(200);
        expect(expected).not.toMatch(/[\r\n]|secret-123456/);
      }
    },
  );
  it.each(["-v", "--ignored"])("keeps optional ignored-digest listing failures (%s) nonfatal", async flag => {
    const onError = vi.fn();
    const git = async (args: readonly string[], opts: SnapshotGitOptions) => {
      if (args.includes(flag)) throw new Error("git timed out after 10000 ms");
      return execGit(args, opts);
    };
    const snapshot = await snapshotTree(process.cwd(), new AbortController().signal, { git, onError, ignoredDigest: true });
    expect(snapshot).toBeDefined();
    expect(snapshot?.ignored).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });
  it("labels untracked content-read failures as hash rather than the last git listing", async () => {
    state.untracked = "untracked.txt\0";
    state.hashError = new Error("read failed token=secret-123456");
    const onError = vi.fn();
    expect(await snapshotTree(process.cwd(), new AbortController().signal, { onError })).toBeUndefined();
    expect(onError).toHaveBeenCalledExactlyOnceWith("hash: read failed token=[REDACTED]");
    expect(state.calls).toHaveLength(7);
  });
  it("#194 (R2-7): a hardened snapshot's setup failure is labelled `harden`, not `root`; nothing is spawned", async () => {
    HARDENED.refuse = "Refusing git executable inside the session repository: D:/w/git.exe";
    const onError = vi.fn();
    expect(await snapshotTree(process.cwd(), new AbortController().signal, { onError, hardened: true })).toBeUndefined();
    expect(onError).toHaveBeenCalledExactlyOnceWith("harden: Refusing git executable inside the session repository: D:/w/git.exe");
    expect(state.calls).toEqual([]);
  });
  it("#194 (R2-7): a failure resolving the result's paths after every git call is labelled `finalize`", async () => {
    state.realpathError = Object.assign(new Error("lstat failed token=secret-123456"), { code: "ENOENT" });
    const onError = vi.fn();
    expect(await snapshotTree(process.cwd(), new AbortController().signal, { onError })).toBeUndefined();
    expect(onError).toHaveBeenCalledExactlyOnceWith("finalize: ENOENT: lstat failed token=[REDACTED]");
    expect(state.calls).toHaveLength(7);
  });
  it("ignores a throwing diagnostic callback and does not report errors on success", async () => {
    const onError = vi.fn(() => { throw new Error("diagnostic failed"); });
    expect(await snapshotTree(process.cwd(), new AbortController().signal, { onError })).toBeDefined();
    expect(onError).not.toHaveBeenCalled();
    state.error = true;
    await expect(snapshotTree(process.cwd(), new AbortController().signal, { onError })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });
  it("QA-3.1-8: every git process of a snapshot gets lowPriority through the seam (default off)", async () => {
    const seen: SnapshotGitOptions[] = [];
    const git = async (args: readonly string[], opts: SnapshotGitOptions) => {
      seen.push(opts);
      return execGit(args, opts);
    };
    const signal = new AbortController().signal;
    expect(await snapshotTree(process.cwd(), signal, { lowPriority: true, git })).toBeDefined();
    // rev-parse --show-toplevel, rev-parse HEAD --symbolic-full-name HEAD (head and branch in one process), status, diff x2,
    // ls-files --stage, ls-files --others.
    expect(seen).toHaveLength(7);
    for (const opts of seen) {
      expect(opts).toMatchObject({ lowPriority: true, timeoutMs: SNAPSHOT_GIT_TIMEOUT_MS, maxBuffer: SNAPSHOT_GIT_MAX_BUFFER });
      expect(opts.signal).toBe(signal);
    }
    seen.length = 0;
    expect(await snapshotTree(process.cwd(), signal, { git })).toBeDefined();
    expect(seen.map(o => o.lowPriority)).toEqual(Array(7).fill(false));
  });
  it("QA-1 F4: hardened (opt-in) runs every git process hardened, by path, in the hardened environment; the default is unchanged", async () => {
    const prefix = [...HARDENED.prefix, ...HARDENED.trusted, ...HARDENED.inherited];
    HARDENED.inheritedCalls.length = 0;
    const seen: { args: readonly string[]; opts: SnapshotGitOptions }[] = [];
    // The child_process mock answers by the arguments after `--no-pager`: hand it the command without the hardening.
    const git = async (args: readonly string[], opts: SnapshotGitOptions) => {
      seen.push({ args, opts });
      const hardened = args.slice(0, prefix.length).join("\0") === prefix.join("\0");
      return execGit(["--no-pager", ...args.slice(hardened ? prefix.length : 1)], opts);
    };
    const signal = new AbortController().signal;
    expect(await snapshotTree(process.cwd(), signal, { hardened: true, git })).toBeDefined();
    expect(seen).toHaveLength(7);
    for (const { args, opts } of seen) {
      expect(args.slice(0, prefix.length)).toEqual(prefix);
      expect(opts.env).toEqual(HARDENED.env);
      expect(opts.executable).toBe(HARDENED.executable);
    }
    expect(state.binaries).toEqual(Array(7).fill(HARDENED.executable));
    // Cross-repo QA round 2: the inherited settings are read once per snapshot, for the snapshotted directory, with the
    // hardening and the trusted safe.directory values as the query's base; the default snapshot never reads them.
    expect(HARDENED.inheritedCalls).toEqual([{
      executable: HARDENED.executable, root: process.cwd(), base: [...HARDENED.prefix, ...HARDENED.trusted],
    }]);
    // Default (W's snapshot): `--no-pager` first, the process's own environment, as before; #141: the seam's default
    // executable is still the router's git outside the work-root guards, never a bare `git`.
    seen.length = 0;
    state.binaries = [];
    expect(await snapshotTree(process.cwd(), signal, { git })).toBeDefined();
    expect(seen).toHaveLength(7);
    for (const { args, opts } of seen) {
      expect(args[0]).toBe("--no-pager");
      expect(args).toContain("core.fsmonitor=false");
      expect("env" in opts || "executable" in opts).toBe(false);
    }
    expect(state.binaries).toEqual(Array(7).fill(HARDENED.executable));
    expect(HARDENED.inheritedCalls).toHaveLength(1);
  });

  it("the default snapshot runs work-root read args (no fsmonitor, no hooks, no ssh key command, no transport), never hardeningArgs()", async () => {
    const seen: (readonly string[])[] = [];
    const git = async (args: readonly string[], opts: SnapshotGitOptions) => {
      seen.push(args);
      return execGit(args, opts);
    };
    expect(await snapshotTree(process.cwd(), new AbortController().signal, { git, ignoredDigest: true })).toBeDefined();
    expect(seen.length).toBeGreaterThanOrEqual(7);
    const nul = process.platform === "win32" ? "NUL" : "/dev/null";
    for (const args of seen) {
      const globals = args.slice(0, args.length - subcommand(args).length);
      expect(globals.slice(0, 1)).toEqual(["--no-pager"]);
      for (const setting of ["core.fsmonitor=false", `core.hooksPath=${nul}`, "gpg.ssh.defaultKeyCommand=", "protocol.allow=never",
        "protocol.ext.allow=never", "protocol.file.allow=never", "protocol.ssh.allow=never"]) {
        expect(globals[globals.indexOf(setting) - 1], setting).toBe("-c");
      }
      // Pin: the fingerprint depends on git's index refresh (stat-only dirty files would show in `diff HEAD --binary`).
      expect(args).not.toContain("diff.autoRefreshIndex=false");
      expect(args.some(arg => arg.startsWith("diff.autoRefreshIndex"))).toBe(false);
      // Only `status` takes --no-optional-locks (it never rewrites the user's index); the diffs keep git's own refresh.
      expect(globals.includes("--no-optional-locks")).toBe(subcommand(args)[0] === "status");
    }
    expect(seen.filter(args => subcommand(args)[0] === "status")).toHaveLength(1);
  });

  it("a gitlink is refused before `status` or `diff` runs (they would run git inside a populated submodule)", async () => {
    state.stage = "160000 commit 0\tsubmodule";
    expect(await capture()).toBeUndefined();
    expect(state.calls.map(args => subcommand(args)[0])).toEqual(["rev-parse", "rev-parse", "ls-files"]);
  });

  it("repository-only drivers are blanked after root, in both modes, before every later process; none for a plain repository", async () => {
    HARDENED.drivers = ["-c", "filter.evil.clean=", "-c", "filter.evil.required=false"];
    const seen: (readonly string[])[] = [];
    const git = async (args: readonly string[], opts: SnapshotGitOptions) => {
      seen.push(args);
      return execGit(args, opts);
    };
    const signal = new AbortController().signal;
    for (const hardened of [false, true]) {
      seen.length = 0;
      HARDENED.driverCalls = [];
      expect(await snapshotTree(resolve("packages/app"), signal, { git, hardened })).toBeDefined();
      expect(seen).toHaveLength(7);
      // Read once, for the toplevel, with the snapshot's executable and environment (the hardened ones; the default resolves its
      // own executable and runs in this process's environment), never required (a read stores nothing).
      expect(HARDENED.driverCalls).toEqual([{
        root: process.cwd(), executable: hardened ? HARDENED.executable : undefined, timeoutMs: SNAPSHOT_GIT_TIMEOUT_MS,
        env: hardened ? HARDENED.env : undefined, required: undefined,
      }]);
      // `rev-parse --show-toplevel` runs before they are known (it runs no filter); every later process carries them, right before
      // the subcommand, so they follow (and win over) the mode's own prefix.
      expect(subcommand(seen[0]!)).toEqual(["rev-parse", "--show-toplevel"]);
      expect(seen[0]).not.toContain("filter.evil.clean=");
      for (const args of seen.slice(1)) {
        const sub = subcommand(args);
        const at = args.indexOf("filter.evil.clean=") - 1;
        expect(args.slice(at, at + HARDENED.drivers.length)).toEqual(HARDENED.drivers);
        // After the mode's prefix (so they win over it), before the subcommand (status's own --no-optional-locks may follow).
        expect(args.slice(at + HARDENED.drivers.length, args.length - sub.length).every(arg => arg === "--no-optional-locks")).toBe(true);
      }
    }
    // A repository without its own drivers: no extra argument.
    HARDENED.drivers = [];
    seen.length = 0;
    expect(await snapshotTree(process.cwd(), signal, { git })).toBeDefined();
    for (const args of seen) expect(args.some(arg => arg.startsWith("filter.") || arg.startsWith("merge."))).toBe(false);
  });

  it("an unreadable driver listing leaves no snapshot (fail closed), labelled `drivers`", async () => {
    HARDENED.driversFail = "Cannot read the repository's driver configuration (128): fatal";
    const onError = vi.fn();
    expect(await snapshotTree(process.cwd(), new AbortController().signal, { onError })).toBeUndefined();
    expect(onError).toHaveBeenCalledExactlyOnceWith("drivers: Cannot read the repository's driver configuration (128): fatal");
    expect(state.calls.map(args => subcommand(args).join(" "))).toEqual(["rev-parse --show-toplevel"]);
  });
  it("#141: the default seam runs git by absolute path from outside the work-root guards of its cwd, never a bare `git`", async () => {
    const cwd = resolve("packages/app");
    expect(await snapshotTree(cwd, new AbortController().signal)).toBeDefined();
    expect(state.binaries).toHaveLength(7);
    expect(state.binaries).toEqual(Array(7).fill(HARDENED.executable));
    expect(state.binaries).not.toContain("git");
    // Each process asks for the guards of the directory it runs in (the first one in cwd, the rest at the toplevel)
    // and takes the executable chosen outside them.
    expect(HARDENED.guardRoots).toEqual(state.directories);
    expect(HARDENED.guardRoots[0]).toBe(cwd);
    expect(HARDENED.executableGuards).toEqual(state.directories.map(dir => [dir, `${dir}/.guard`]));
    // An explicit executable (the hardened snapshot's) is used as given: no second lookup.
    state.binaries = []; HARDENED.guardRoots = []; HARDENED.executableGuards = [];
    const opts = { cwd, signal: new AbortController().signal, timeoutMs: 30_000, maxBuffer: 1024, lowPriority: false };
    expect(await execGit(["--no-pager", "rev-parse", "HEAD"], { ...opts, executable: "D:/elsewhere/git.exe" })).toBe("head1");
    expect(state.binaries).toEqual(["D:/elsewhere/git.exe"]);
    expect(HARDENED.executableGuards).toEqual([]);
    // A refused executable (a planted git inside the guards, or none at all) rejects like a spawn error, with nothing spawned.
    state.binaries = [];
    HARDENED.refuse = "Refusing git executable inside the session repository: D:/w/git.exe";
    await expect(execGit(["--no-pager", "rev-parse", "HEAD"], opts)).rejects.toThrow(/Refusing git executable/);
    expect(state.binaries).toEqual([]);
    const onError = vi.fn();
    expect(await snapshotTree(cwd, new AbortController().signal, { onError })).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/^root: Refusing git executable/));
    expect(state.binaries).toEqual([]);
  });
  it("QA-3.1-8: the default git seam lowers the process's priority as exec.ts does", async () => {
    // Generous timeout: this test is about priority, and a 5 ms timer could fire on a slow
    // runner before the fake child closes, reaching the unmocked taskkill path.
    const opts = { cwd: process.cwd(), signal: new AbortController().signal, timeoutMs: 30_000, maxBuffer: 5, lowPriority: true };
    expect(await execGit(["--no-pager", "rev-parse", "HEAD"], opts)).toBe("head1");
    if (process.platform === "win32") {
      // The child is spawned as git (#141: by absolute path) and lowered right after the spawn.
      expect(state.binaries).toEqual([HARDENED.executable]);
      expect(state.priorities).toEqual([[4242, osConstants.priority.PRIORITY_BELOW_NORMAL]]);
      // A child that already exited cannot be lowered: the run itself is unaffected.
      state.priorityThrows = true;
      expect(await execGit(["--no-pager", "rev-parse", "HEAD"], opts)).toBe("head1");
    } else {
      expect(state.binaries).toEqual(["nice"]);
      expect(state.priorities).toEqual([]);
    }
    expect(state.calls[0]).toEqual(["--no-pager", "rev-parse", "HEAD"]);
    // Normal priority: plain git, nothing lowered.
    state.binaries = []; state.priorities = [];
    expect(await execGit(["--no-pager", "rev-parse", "HEAD"], { ...opts, lowPriority: false })).toBe("head1");
    expect(state.binaries).toEqual([HARDENED.executable]);
    expect(state.priorities).toEqual([]);
  });

  describe("the checked-out branch (I7, P0.2)", () => {
    const headCalls = () => state.calls.filter(args => subcommand(args).join(" ") === "rev-parse HEAD --symbolic-full-name HEAD");

    it("attached: the short name of refs/heads/<name>, from the one rev-parse process", async () => {
      state.branchRef = "refs/heads/feat/x";
      const snapshot = await capture();
      expect(snapshot?.head).toBe("head1");
      expect(snapshot?.branch).toBe("feat/x");
      expect(headCalls()).toHaveLength(1);
      expect(state.calls.some(args => args.includes("symbolic-ref"))).toBe(false);
    });

    it("detached (line 2 is HEAD): null, and the snapshot is kept", async () => {
      state.branchRef = "HEAD";
      const snapshot = await capture();
      expect(snapshot).toBeDefined();
      expect(snapshot?.head).toBe("head1");
      expect(snapshot?.branch).toBeNull();
    });

    it("unparsable line 2 (missing or empty): undefined, and the snapshot is kept", async () => {
      for (const ref of [null, ""]) {
        state.branchRef = ref;
        const snapshot = await capture();
        expect(snapshot).toBeDefined();
        expect(snapshot?.head).toBe("head1");
        expect(snapshot?.branch).toBeUndefined();
      }
    });

    it("another ref is kept whole", async () => {
      state.branchRef = "refs/remotes/origin/x";
      expect((await capture())?.branch).toBe("refs/remotes/origin/x");
    });

    it("through the seam: line 2 is read from the git output", async () => {
      const seam = (out: string) => async (args: readonly string[], opts: SnapshotGitOptions) =>
        args.includes("--symbolic-full-name") ? out : execGit(args, opts);
      const signal = new AbortController().signal;
      expect((await snapshotTree(process.cwd(), signal, { git: seam("abc\nHEAD\n") }))?.branch).toBeNull();
      expect((await snapshotTree(process.cwd(), signal, { git: seam("abc\r\nrefs/heads/a/b\r\n") }))?.branch).toBe("a/b");
      expect((await snapshotTree(process.cwd(), signal, { git: seam("abc\n") }))?.branch).toBeUndefined();
    });

    it("execGit rejects a non-zero exit with a GitExitError carrying the code, with the same message as before", async () => {
      state.error = true;
      const opts = { cwd: process.cwd(), signal: new AbortController().signal, timeoutMs: 30_000, maxBuffer: 1024, lowPriority: false };
      const err = await execGit(["--no-pager", "rev-parse", "HEAD"], opts).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GitExitError);
      expect(err).toMatchObject({ exitCode: 1, message: "git exited with code 1" });
      expect(gitExitCode(err)).toBe(1);
      // The message is never parsed as the contract.
      expect(gitExitCode(new Error("git exited with code 1"))).toBeUndefined();
    });
  });
});

// Cross-repo P2.6 (SD11, F8). Real git in a real temp repository: the file-wide mocks above (child_process, fs/promises and
// git-tools) are lifted for this block, which is last in the file, and tree.ts is loaded afresh without them.
describe("snapshotTree — ignored-files digest (P2.6)", () => {
  type TreeModule = typeof import("../../src/verify/tree");
  let tree: TreeModule;
  let repo: string;
  let write: (rel: string, content: string) => Promise<void>;
  let gitIn: (...args: string[]) => void = () => undefined;
  const signal = new AbortController().signal;
  let cleanup: (() => Promise<void>) | undefined;

  afterAll(async () => {
    await cleanup?.();
  });

  beforeAll(async () => {
    vi.doUnmock("node:fs/promises");
    vi.doUnmock("node:child_process");
    vi.doUnmock("../../src/router/git-tools");
    vi.resetModules();
    tree = await import("../../src/verify/tree");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const cp = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const os = await vi.importActual<typeof import("node:os")>("node:os");
    const path = await vi.importActual<typeof import("node:path")>("node:path");
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "omr-ignored-"));
    write = async (rel, content) => {
      const file = path.join(repo, rel);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    };
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const git = (...args: string[]) => cp.execFileSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env, stdio: "ignore" });
    gitIn = git;
    await write(".gitignore", "dist/\nnode_modules/\n");
    await write("src/a.ts", "export const a = 1;\n");
    cleanup = () => fs.rm(repo, { recursive: true, force: true });
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
  }, 60_000);

  const ignoredOf = async (options: import("../../src/verify/tree").SnapshotOptions = {}) =>
    (await tree.snapshotTree(repo, signal, { ignoredDigest: true, ...options }))?.ignored;

  it("(a) editing an ignored dist file changes the digest", async () => {
    await write("dist/index.js", "one");
    const before = await ignoredOf();
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(await ignoredOf()).toBe(before); // stable while nothing changes
    await write("dist/index.js", "two");
    const after = await ignoredOf();
    expect(after).toMatch(/^[0-9a-f]{64}$/);
    expect(after).not.toBe(before);
  }, 60_000);

  it("(b) editing a file under node_modules does not change the digest", async () => {
    await write("node_modules/x/y.js", "one");
    const before = await ignoredOf();
    await write("node_modules/x/y.js", "a different and longer content");
    await write("node_modules/x/z.js", "new");
    expect(await ignoredOf()).toBe(before);
  }, 60_000);

  it("(c) editing a tracked file does not change `ignored`", async () => {
    const before = await ignoredOf();
    await write("src/a.ts", "export const a = 2;\n");
    expect(await ignoredOf()).toBe(before);
  }, 60_000);

  it("(d) more ignored files or bytes than a bound is \"over-bounds\" (node_modules not counted)", async () => {
    await write("dist/index.js", "12345");
    await write("dist/other.js", "67890");
    for (let i = 0; i < 5; i++) await write(`node_modules/n/${i}.js`, "x".repeat(100));
    expect(await ignoredOf({ maxIgnoredFiles: 2, maxIgnoredBytes: 10 })).toMatch(/^[0-9a-f]{64}$/); // exactly at the bounds
    expect(await ignoredOf({ maxIgnoredFiles: 1 })).toBe("over-bounds");
    expect(await ignoredOf({ maxIgnoredBytes: 9 })).toBe("over-bounds");
  }, 60_000);

  it("(e) the ignored listing goes through the hardened runner when hardened", async () => {
    const seen: { args: readonly string[]; opts: import("../../src/verify/tree").SnapshotGitOptions }[] = [];
    const git = async (args: readonly string[], opts: import("../../src/verify/tree").SnapshotGitOptions) => {
      seen.push({ args, opts });
      return tree.execGit(args, opts);
    };
    const snapshot = await tree.snapshotTree(repo, signal, { hardened: true, ignoredDigest: true, git });
    expect(snapshot?.ignored).toMatch(/^[0-9a-f]{64}$/);
    const listing = seen.filter(c => c.args.includes("--ignored"));
    expect(listing).toHaveLength(1);
    expect(listing[0]?.args).toEqual(expect.arrayContaining(["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "core.fsmonitor=false"]));
    expect(listing[0]?.opts.env).toBeDefined();
    expect(listing[0]?.opts.executable).toBeDefined();
    // Every process of the snapshot carried the hardening, the listing included.
    for (const c of seen) expect(c.args).toContain("core.fsmonitor=false");
  }, 60_000);

  it("a failing listing leaves `ignored` absent and the snapshot intact; it never throws", async () => {
    const git = async (args: readonly string[], opts: import("../../src/verify/tree").SnapshotGitOptions) => {
      if (args.includes("--ignored")) throw new Error("boom");
      return tree.execGit(args, opts);
    };
    const snapshot = await tree.snapshotTree(repo, signal, { ignoredDigest: true, git });
    expect(snapshot).toBeDefined();
    expect(snapshot && "ignored" in snapshot).toBe(false);
  }, 60_000);

  it("(f) without the option `ignored` is absent and git is not asked for the ignored files", async () => {
    const seen: (readonly string[])[] = [];
    const git = async (args: readonly string[], opts: import("../../src/verify/tree").SnapshotGitOptions) => {
      seen.push(args);
      return tree.execGit(args, opts);
    };
    const snapshot = await tree.snapshotTree(repo, signal, { git });
    expect(snapshot).toBeDefined();
    expect(snapshot && "ignored" in snapshot).toBe(false);
    expect(seen.some(a => a.includes("--ignored"))).toBe(false);
    expect(seen.some(a => a.includes("-v"))).toBe(false); // nor for the index tags (QA-2 #9b)
  }, 60_000);

  it("(g) QA-2 #4: git never lists inside node_modules (--directory, node_modules pathspec excludes); ignored directories are walked", async () => {
    await write("node_modules/x/y.js", "one");
    await write("dist/sub/deep.js", "one");
    const seen: (readonly string[])[] = [];
    const git = async (args: readonly string[], opts: import("../../src/verify/tree").SnapshotGitOptions) => {
      seen.push(args);
      return tree.execGit(args, opts);
    };
    const before = (await tree.snapshotTree(repo, signal, { ignoredDigest: true, git }))?.ignored;
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    const listing = seen.filter(a => a.includes("--ignored"));
    expect(listing).toHaveLength(1);
    const args = listing[0] ?? [];
    expect(args).toContain("--directory");
    // The pathspec follows `--`: everything, minus every node_modules (top-level and nested) and its contents.
    expect(args.slice(args.indexOf("--"))).toEqual(["--", ".", ":(exclude,glob)**/node_modules", ":(exclude,glob)**/node_modules/**"]);
    expect([...tree.IGNORED_LIST_ARGS]).toEqual(args.slice(args.indexOf("ls-files")));
    // What git itself prints for that listing never names a path inside node_modules (git did not walk it): at most the bare
    // ignored directory, which the digest drops. dist/ is reported whole too, and walked by the digest.
    const raw = (await tree.execGit([...tree.IGNORED_LIST_ARGS], {
      cwd: repo, signal, timeoutMs: tree.SNAPSHOT_GIT_TIMEOUT_MS, maxBuffer: tree.SNAPSHOT_GIT_MAX_BUFFER, lowPriority: false,
    })).split("\0").filter(Boolean);
    expect(raw.filter(p => p.includes("node_modules") && p !== "node_modules/")).toEqual([]);
    expect(raw).toContain("dist/");
    expect(raw.some(p => p.startsWith("dist/") && p !== "dist/")).toBe(false);
    // The walk of an ignored directory sees nested files, and skips a node_modules inside it.
    await write("dist/sub/deep.js", "two");
    const after = await ignoredOf();
    expect(after).toMatch(/^[0-9a-f]{64}$/);
    expect(after).not.toBe(before);
    await write("dist/node_modules/k.js", "one");
    expect(await ignoredOf()).toBe(after);
    await write("dist/node_modules/k.js", "a different and longer content");
    expect(await ignoredOf()).toBe(after);
  }, 60_000);

  it("(h) QA-2 #9b: a skip-worktree entry makes the digest \"over-bounds\" (the fingerprint cannot see its edits)", async () => {
    expect(await ignoredOf()).toMatch(/^[0-9a-f]{64}$/);
    gitIn("update-index", "--skip-worktree", "src/a.ts");
    try {
      expect(await ignoredOf()).toBe("over-bounds");
    } finally {
      gitIn("update-index", "--no-skip-worktree", "src/a.ts");
    }
    expect(await ignoredOf()).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);

  it("(i) QA-2 #9b: an assume-unchanged entry makes the digest \"over-bounds\"", async () => {
    gitIn("update-index", "--assume-unchanged", "src/a.ts");
    try {
      expect(await ignoredOf()).toBe("over-bounds");
    } finally {
      gitIn("update-index", "--no-assume-unchanged", "src/a.ts");
    }
    expect(await ignoredOf()).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);

  it("(j) QA-2 #9b: the index tags are read only when the digest is asked for, through the same runner", async () => {
    const seen: (readonly string[])[] = [];
    const git = async (args: readonly string[], opts: import("../../src/verify/tree").SnapshotGitOptions) => {
      seen.push(args);
      return tree.execGit(args, opts);
    };
    await tree.snapshotTree(repo, signal, { ignoredDigest: true, git });
    expect(seen.filter(a => a.join(" ").endsWith(tree.INDEX_TAGS_ARGS.join(" ")))).toHaveLength(1);
  }, 60_000);

  it("(k) QA-2 #9b: a failing index-tags listing leaves `ignored` absent and the snapshot intact; it never throws", async () => {
    const git = async (args: readonly string[], opts: import("../../src/verify/tree").SnapshotGitOptions) => {
      if (args.join(" ").endsWith(tree.INDEX_TAGS_ARGS.join(" "))) throw new Error("boom");
      return tree.execGit(args, opts);
    };
    const snapshot = await tree.snapshotTree(repo, signal, { ignoredDigest: true, git });
    expect(snapshot).toBeDefined();
    expect(snapshot && "ignored" in snapshot).toBe(false);
  }, 60_000);
});

// Cross-repo P3a (D23, OD-P3a-2 b, finding X6): the linked repository's git-ignored modules (its build output) a cross-link
// run adds to its related inputs. Real git in real temp directories, without the file-wide mocks (as the block above).
describe("listIgnoredModules — the linked repository's ignored modules (cross-repo P3a, D23)", () => {
  type TreeModule = typeof import("../../src/verify/tree");
  type GitOptions = import("../../src/verify/tree").SnapshotGitOptions;
  let tree: TreeModule;
  let repo: string;
  let outside: string;
  let write: (rel: string, content: string) => Promise<void>;
  /** Sets a fixture file's own atime and mtime (fs.utimesSync). */
  let touch: (rel: string, at: Date) => void;
  let readIndex: () => Promise<Buffer>;
  const signal = new AbortController().signal;
  let cleanup: (() => Promise<void>) | undefined;
  /** The module files the fixture writes, relative to the repository (sorted as the lister sorts absolute paths). */
  const MODULES = [
    "dist/a.cts", "dist/a.mts", "dist/c.tsx", "dist/cjs/index.cjs", "dist/d.jsx", "dist/esm/index.mjs",
    "dist/index.js", "dist/package.json", "generated.json",
  ];
  /** QA M4: declaration files the fixture writes under the ignored `dist/`: never listed. */
  const DECLARATIONS = ["dist/index.d.ts", "dist/esm/index.d.mts", "dist/cjs/index.d.cts", "dist/upper.D.TS"];
  /** QA M4: modules inside a nested repository (`.git` directory) and a worktree (`.git` file) under `dist/`: never listed. */
  const NESTED = ["dist/nested/x.js", "dist/nested/deep/y.js", "dist/wt/z.js", "dist/wt/sub/w.json"];
  /** QA round 2 M-A: modules in tool-state directories a check run earlier by the gate can write: never listed. */
  const TOOL_STATE = [
    "coverage/lcov-report/prettify.js", ".nyc_output/out.json", ".vitest/results.json", ".cache/x.js",
    "dist/.cache/y.js", "dist/coverage/z.json", "node_modules/.vite/deps/chunk.js",
  ];

  afterAll(async () => {
    await cleanup?.();
  });

  beforeAll(async () => {
    vi.doUnmock("node:fs/promises");
    vi.doUnmock("node:child_process");
    vi.doUnmock("../../src/router/git-tools");
    vi.resetModules();
    tree = await import("../../src/verify/tree");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const cp = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const os = await vi.importActual<typeof import("node:os")>("node:os");
    const path = await vi.importActual<typeof import("node:path")>("node:path");
    const fsSync = await vi.importActual<typeof import("node:fs")>("node:fs");
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "omr-ignored-modules-"));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "omr-not-a-repo-"));
    write = async (rel, content) => {
      const file = path.join(repo, rel);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    };
    touch = (rel, at) => fsSync.utimesSync(path.join(repo, rel), at, at);
    readIndex = () => fs.readFile(path.join(repo, ".git", "index"));
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const git = (...args: string[]) => cp.execFileSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env, stdio: "ignore" });
    await write(".gitignore", "dist/\nnode_modules/\ngenerated.json\n*.log\ncoverage/\n.nyc_output/\n.vitest/\n.cache/\n");
    await write("src/a.ts", "export const a = 1;\n");
    await write("package.json", "{}\n");
    cleanup = async () => {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    };
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    for (const rel of MODULES) await write(rel, "x");
    // Ignored, but not modules: never listed.
    for (const rel of ["dist/index.js.map", "dist/README.md", "dist/style.css", "debug.log"]) await write(rel, "x");
    // Modules under a node_modules segment (top-level and inside an ignored directory): never listed.
    for (const rel of ["node_modules/x/y.js", "node_modules/x/package.json", "dist/node_modules/k/index.js"]) await write(rel, "x");
    // Untracked but not ignored, and tracked: not the lister's (W's change set already holds them).
    await write("src/new.ts", "export const n = 1;\n");
    // QA M4: declaration files are never loaded modules.
    for (const rel of DECLARATIONS) await write(rel, "x");
    // QA M4: a nested repository (a `.git` directory) and a worktree (a `.git` file) under the ignored `dist/`: skipped whole.
    await write("dist/nested/.git/HEAD", "ref: refs/heads/main\n");
    await write("dist/wt/.git", "gitdir: ../../.git/worktrees/wt\n");
    for (const rel of NESTED) await write(rel, "x");
    // QA round 2 M-A: tool-state modules (top level and inside the ignored `dist/`): never listed, never walked.
    for (const rel of TOOL_STATE) await write(rel, "x");
  }, 60_000);

  const abs = (rels: readonly string[]) => rels.map(rel => resolve(repo, rel)).sort();

  it("lists the ignored .js/.cjs/.mjs/.ts/.cts/.mts/.tsx/.jsx/.json files under the root as absolute paths, never under node_modules", async () => {
    expect([...tree.IGNORED_MODULE_EXTENSIONS].sort()).toEqual([".cjs", ".cts", ".js", ".json", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
    const result = await tree.listIgnoredModules(repo, { signal });
    expect(result).toMatchObject({ files: abs(MODULES) });
    const files = "files" in result ? result.files : [];
    expect(files.every(file => !file.split(/[\\/]/).includes("node_modules"))).toBe(true);
    expect(files).not.toContain(resolve(repo, "src/a.ts")); // tracked
    expect(files).not.toContain(resolve(repo, "src/new.ts")); // untracked, not ignored
    expect(files).not.toContain(resolve(repo, "dist/index.js.map"));
  }, 60_000);

  it("is bounded by file count, total path bytes and walked entries (exported constants); over a bound → overBounds, never truncated", async () => {
    expect(tree.MAX_IGNORED_MODULES).toBe(2_000);
    expect(tree.MAX_IGNORED_MODULE_PATH_BYTES).toBe(256 * 1024);
    expect(tree.MAX_IGNORED_WALK_ENTRIES).toBe(50_000);
    const bytes = abs(MODULES).reduce((sum, file) => sum + Buffer.byteLength(file, "utf8"), 0);
    // Exactly at the bounds (node_modules and non-module files not counted): the whole list.
    expect(await tree.listIgnoredModules(repo, { signal, maxFiles: MODULES.length, maxPathBytes: bytes })).toMatchObject({ files: abs(MODULES) });
    expect(await tree.listIgnoredModules(repo, { signal, maxFiles: MODULES.length - 1 })).toEqual({ overBounds: true });
    expect(await tree.listIgnoredModules(repo, { signal, maxPathBytes: bytes - 1 })).toEqual({ overBounds: true });
    expect(await tree.listIgnoredModules(repo, { signal, maxWalkEntries: 1 })).toEqual({ overBounds: true });
  }, 60_000);

  it("runs the ignored listing (IGNORED_LIST_ARGS) hardened, once, and leaves the index untouched", async () => {
    const seen: { args: readonly string[]; opts: GitOptions }[] = [];
    const git = async (args: readonly string[], opts: GitOptions) => {
      seen.push({ args, opts });
      return tree.execGit(args, opts);
    };
    const index = await readIndex();
    expect(await tree.listIgnoredModules(repo, { signal, git, lowPriority: true })).toMatchObject({ files: abs(MODULES) });
    expect(seen).toHaveLength(1);
    const { args, opts } = seen[0] as { args: readonly string[]; opts: GitOptions };
    expect(args.slice(args.indexOf("ls-files"))).toEqual([...tree.IGNORED_LIST_ARGS]);
    expect(args.slice(0, args.indexOf("ls-files"))).toEqual(expect.arrayContaining(["--no-optional-locks", "core.fsmonitor=false"]));
    expect(args.some(arg => arg.startsWith("core.hooksPath="))).toBe(true);
    expect(opts).toMatchObject({ cwd: repo, lowPriority: true, timeoutMs: tree.SNAPSHOT_GIT_TIMEOUT_MS, maxBuffer: tree.SNAPSHOT_GIT_MAX_BUFFER });
    expect(opts.env).toBeDefined();
    expect(opts.executable).toBeDefined();
    expect((await readIndex()).equals(index)).toBe(true);
  }, 60_000);

  it("fails closed: a non-repository, a git failure or an abort → unavailable, never a throw", async () => {
    expect(await tree.listIgnoredModules(outside, { signal })).toEqual({ unavailable: true });
    const failing = async () => {
      throw new Error("boom");
    };
    expect(await tree.listIgnoredModules(repo, { signal, git: failing })).toEqual({ unavailable: true });
    const aborted = new AbortController();
    aborted.abort();
    expect(await tree.listIgnoredModules(repo, { signal: aborted.signal })).toEqual({ unavailable: true });
  }, 60_000);

  it("drops declaration files (.d.ts, .d.mts, .d.cts, any case) — QA M4", async () => {
    const result = await tree.listIgnoredModules(repo, { signal });
    const files = "files" in result ? result.files : [];
    expect(files.length).toBeGreaterThan(0);
    for (const declaration of abs(DECLARATIONS)) expect(files).not.toContain(declaration);
    expect(files.some(file => /\.d\.[cm]?ts$/i.test(file))).toBe(false);
    // Not a declaration: an ordinary .ts/.mts/.cts module is still listed.
    expect(files).toContain(resolve(repo, "dist/a.mts"));
    expect(files).toContain(resolve(repo, "dist/a.cts"));
  }, 60_000);

  it("skips a directory holding a .git entry (nested repository or worktree) entirely, its subtree included — QA M4", async () => {
    const result = await tree.listIgnoredModules(repo, { signal });
    expect(result).toMatchObject({ files: abs(MODULES) });
    const files = "files" in result ? result.files : [];
    for (const nested of abs(NESTED)) expect(files).not.toContain(nested);
    expect(files.some(file => file.split(/[\\/]/).includes(".git"))).toBe(false);
  }, 60_000);

  it("with since: keeps only the files whose own mtime is at or after it (fs.utimesSync) — QA C1, D23 as amended", async () => {
    const since = new Date(Date.UTC(2020, 0, 1, 0, 0, 0));
    const old = new Date(Date.UTC(2001, 0, 1, 0, 0, 0));
    const fresh = new Date(Date.UTC(2021, 0, 1, 0, 0, 0));
    const stale = ["dist/index.js", "dist/esm/index.mjs", "generated.json"];
    for (const rel of stale) touch(rel, old);
    for (const rel of MODULES.filter(rel => !stale.includes(rel))) touch(rel, fresh);
    touch("dist/d.jsx", since); // exactly at `since`: kept (>=)
    const kept = MODULES.filter(rel => !stale.includes(rel));
    expect(await tree.listIgnoredModules(repo, { signal, since: since.getTime() })).toMatchObject({ files: abs(kept) });
    // An old build output is excluded, a fresh one included; nothing at all when every file predates `since`.
    expect(await tree.listIgnoredModules(repo, { signal, since: fresh.getTime() + 1_000 })).toEqual({ files: [], newestMtimeByDir: {} });
    // Without since: no mtime filter (the hook never calls without one).
    expect(await tree.listIgnoredModules(repo, { signal })).toMatchObject({ files: abs(MODULES) });
    // The bounds count only the kept files.
    expect(await tree.listIgnoredModules(repo, { signal, since: since.getTime(), maxFiles: kept.length })).toMatchObject({ files: abs(kept) });
  }, 60_000);

  it("returns the newest own mtime of the listed files per ignored directory (git's `dist`, `.` for a root file) — QA round 2 M-A", async () => {
    const t1 = new Date(Date.UTC(2022, 0, 1, 0, 0, 0));
    const t2 = new Date(Date.UTC(2022, 1, 1, 0, 0, 0));
    const t3 = new Date(Date.UTC(2022, 2, 1, 0, 0, 0));
    const t4 = new Date(Date.UTC(2022, 3, 1, 0, 0, 0));
    for (const rel of MODULES) touch(rel, t1);
    touch("dist/esm/index.mjs", t3); // the newest of `dist`, deep in it
    touch("generated.json", t2); // listed on its own at the root: key `.`
    // Never listed, so never counted, however fresh: declarations, nested repositories, tool state, non-modules.
    for (const rel of [...DECLARATIONS, ...NESTED, ...TOOL_STATE, "dist/index.js.map"]) touch(rel, t4);
    expect(await tree.listIgnoredModules(repo, { signal }))
      .toEqual({ files: abs(MODULES), newestMtimeByDir: { ".": t2.getTime(), dist: t3.getTime() } });
    // With since: only the kept files count.
    expect(await tree.listIgnoredModules(repo, { signal, since: t2.getTime() })).toEqual({
      files: abs(["dist/esm/index.mjs", "generated.json"]),
      newestMtimeByDir: { ".": t2.getTime(), dist: t3.getTime() },
    });
    expect(await tree.listIgnoredModules(repo, { signal, since: t3.getTime() }))
      .toEqual({ files: abs(["dist/esm/index.mjs"]), newestMtimeByDir: { dist: t3.getTime() } });
  }, 60_000);

  it("never lists nor walks the tool-state directories (coverage/, .nyc_output/, .vitest/, .cache/, node_modules/.vite), at any depth — QA round 2 M-A", async () => {
    expect([...tree.IGNORED_TOOL_STATE_DIRS].sort()).toEqual([".cache", ".nyc_output", ".vitest", "coverage"]);
    const now = new Date();
    for (const rel of TOOL_STATE) touch(rel, now); // fresh: a W check run earlier by the gate wrote them
    const result = await tree.listIgnoredModules(repo, { signal, since: now.getTime() - 60_000 });
    const files = "files" in result ? result.files : [];
    for (const file of abs(TOOL_STATE)) expect(files).not.toContain(file);
    const dirs = "newestMtimeByDir" in result ? Object.keys(result.newestMtimeByDir) : [];
    expect(dirs.filter(dir => /(^|\/)(coverage|\.nyc_output|\.vitest|\.cache|node_modules)(\/|$)/.test(dir))).toEqual([]);
    // Without since, too: only the modules.
    expect(await tree.listIgnoredModules(repo, { signal })).toMatchObject({ files: abs(MODULES) });
  }, 60_000);

  it("fileMtimeMs: a file's mtime (fs.utimesSync), undefined when it does not exist — QA round 2 M-A", async () => {
    const at = new Date(Date.UTC(2023, 4, 5, 6, 7, 8));
    touch("src/a.ts", at);
    expect(await tree.fileMtimeMs(resolve(repo, "src/a.ts"))).toBe(at.getTime());
    expect(await tree.fileMtimeMs(resolve(repo, "src/missing.ts"))).toBeUndefined();
    expect(await tree.fileMtimeMs(resolve(repo, "src/a.ts/child.ts"))).toBeUndefined(); // ENOTDIR (ENOENT on Windows)
  }, 60_000);
});

// Real git, without the file-wide mocks (as the blocks above): a filter only the repository's own configuration names never runs
// from a snapshot, default or hardened; a global filter's identical repository copy (`git lfs install --local`) still does.
describe("snapshotTree — repository-only drivers (real git)", () => {
  type TreeModule = typeof import("../../src/verify/tree");
  type GitOptions = import("../../src/verify/tree").SnapshotGitOptions;
  let tree: TreeModule;
  let repo: string;
  let outside: string;
  let gitIn: (...args: string[]) => string = () => "";
  let write: (rel: string, content: string) => Promise<void>;
  let exists: (path: string) => boolean = () => false;
  let remove: (path: string) => Promise<void>;
  /** A filter command that appends to `marker` and passes its input through. */
  let filter: (marker: string) => string = () => "";
  const signal = new AbortController().signal;
  const saved: Record<string, string | undefined> = {};
  let cleanup: (() => Promise<void>) | undefined;

  afterAll(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await cleanup?.();
  });

  beforeAll(async () => {
    vi.doUnmock("node:fs/promises");
    vi.doUnmock("node:child_process");
    vi.doUnmock("../../src/router/git-tools");
    vi.resetModules();
    tree = await import("../../src/verify/tree");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const fsSync = await vi.importActual<typeof import("node:fs")>("node:fs");
    const cp = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const os = await vi.importActual<typeof import("node:os")>("node:os");
    const path = await vi.importActual<typeof import("node:path")>("node:path");
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "omr-drivers-"));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "omr-drivers-out-"));
    cleanup = async () => {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    };
    write = async (rel, content) => fs.writeFile(path.join(repo, rel), content);
    exists = (file) => fsSync.existsSync(file);
    remove = (file) => fs.rm(file, { force: true });
    const slash = (file: string) => file.replaceAll("\\", "/");
    const script = path.join(outside, "filter.js");
    await fs.writeFile(script, "require('node:fs').appendFileSync(process.argv[2], 'ran\\n'); process.stdin.pipe(process.stdout);\n");
    filter = (marker) => `"${slash(process.execPath)}" "${slash(script)}" "${slash(marker)}"`;
    // The user's global configuration: a filter the repository also sets, identically (as `git lfs install --local` does).
    const global = path.join(outside, "global.gitconfig");
    await fs.writeFile(global, "");
    for (const name of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"]) saved[name] = process.env[name];
    process.env.GIT_CONFIG_GLOBAL = global;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    delete process.env.GIT_CONFIG_SYSTEM;
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    };
    gitIn = (...args) => cp.execFileSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env, encoding: "utf8" });
    // `git config --file` writes the value exactly as `git config` writes the repository's copy (quotes escaped alike).
    gitIn("config", "--file", global, "filter.dup.clean", filter(path.join(outside, "DUP_RAN")));
    await write(".gitattributes", "*.txt filter=evil\n*.dat filter=dup\n");
    await write("a.txt", "one\n");
    await write("b.dat", "one\n");
    gitIn("init", "-q");
    gitIn("add", ".");
    gitIn("commit", "-q", "-m", "init");
    gitIn("config", "filter.evil.clean", filter(path.join(outside, "EVIL_RAN")));
    gitIn("config", "filter.dup.clean", filter(path.join(outside, "DUP_RAN")));
    gitIn("config", "merge.evil.driver", `${filter(path.join(outside, "MERGE_RAN"))} %O %A %B`);
  }, 60_000);

  it("blanks the repository-only filter and merge driver in both modes; keeps the global filter's repository copy", async () => {
    const evil = resolve(outside, "EVIL_RAN");
    const dup = resolve(outside, "DUP_RAN");
    await write("a.txt", "two, a modified tracked file\n");
    await write("b.dat", "two, a modified tracked file\n");
    for (const hardened of [false, true]) {
      await remove(evil);
      await remove(dup);
      const seen: (readonly string[])[] = [];
      const git = async (args: readonly string[], opts: GitOptions) => {
        seen.push(args);
        return tree.execGit(args, opts);
      };
      const snapshot = await tree.snapshotTree(repo, signal, { git, hardened, digestPaths: [] });
      expect(snapshot?.dirty, `hardened=${hardened}`).toBe(true);
      expect(exists(evil), `hardened=${hardened}: the repository-only filter ran`).toBe(false);
      expect(exists(dup), `hardened=${hardened}: the global filter's copy did not run`).toBe(true);
      const status = seen.find(args => args.includes("status")) ?? [];
      for (const setting of ["filter.evil.clean=", "filter.evil.required=false", "merge.evil.driver="]) expect(status).toContain(setting);
      expect(status.some(arg => arg.startsWith("filter.dup."))).toBe(false);
    }
    // Control: plain git runs the repository's filter.
    gitIn("diff", "HEAD");
    expect(exists(evil)).toBe(true);
  }, 60_000);

  it("a repository without its own drivers gets no driver arguments", async () => {
    gitIn("config", "--unset", "filter.evil.clean");
    gitIn("config", "--unset", "merge.evil.driver");
    const seen: (readonly string[])[] = [];
    const git = async (args: readonly string[], opts: GitOptions) => {
      seen.push(args);
      return tree.execGit(args, opts);
    };
    expect(await tree.snapshotTree(repo, signal, { git, digestPaths: [] })).toBeDefined();
    expect(seen.length).toBeGreaterThan(1);
    for (const args of seen) expect(args.some(arg => arg.startsWith("filter.") || arg.startsWith("merge."))).toBe(false);
  }, 60_000);
});
