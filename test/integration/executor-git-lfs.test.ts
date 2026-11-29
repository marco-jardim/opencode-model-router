/**
 * #208: the executor's git never downloads a Git LFS object, so no LFS transfer program is ever started by it.
 *
 * Real git and real git-lfs (skipped when `git lfs version` fails). The LFS filter is the user's (global configuration,
 * passed on by `withRepositoryDrivers`, #162). One commit adds a `.lfsconfig` naming a local HTTP test server as the LFS
 * endpoint, a pointer to an object that is not in the local LFS store and a pointer to one that is. A custom transfer
 * adapter (a node script that only writes a sentinel file) is configured, and the server's batch response picks it
 * whenever git-lfs offers it. Git LFS 2.x and later ignore `lfs.customtransfer.*` in a `.lfsconfig` (3.7.0: "These unsafe
 * '.lfsconfig' keys were ignored"), so the adapter is set either there (the endpoint is still asked) or in the
 * repository's own configuration (a hook-less `git config` in a slot can write it; the adapter starts).
 * The control (hardened git with the LFS filter, without the executor's runner) asks the endpoint, and starts the adapter
 * when the repository configures it: the trap is real. A second control shows #215: under a hooks directory the LFS filter
 * process installs its four hooks. Checkout, cherry-pick, rebase, the fast-forward merge, a commit, worktree add and landing
 * in the owner checkout then run through the executor's production runner and GitOps: the adapter never starts, the server
 * is never asked (the local restore included), the missing object stays a pointer file, the object in the local store is
 * restored as content, git sees no change, and the executor's hooks path stays an empty regular file.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
  writeSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitOps, createGitRunner, formatCommitMessage, withRepositoryDrivers } from "../../src/executor/git";
import { restoreLocalLfsObjects, type LfsRestoreGit } from "../../src/executor/lfs-restore";
import { ExecutorError, type FileSystem, type FsStat, type GitRunner } from "../../src/executor/types";
import { gitEnvironment, gitExecutable, hardeningArgs } from "../../src/router/git-tools";

const WIN = process.platform === "win32";
const PLAN = "p-20261128-lfs208";
const REASON = "omr lfs test";
const ADAPTER = "omrsentinel";
const slash = (path: string) => path.replaceAll("\\", "/");

/** Real Git LFS on this machine; the file is skipped otherwise. */
const HAS_GIT_LFS = (() => {
  try {
    execFileSync(gitExecutable(), ["lfs", "version"], { env: gitEnvironment(), stdio: "ignore", timeout: 30_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

function code(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(Reflect.get(error, "code")) : undefined;
}

/** The executor FileSystem over node:fs. */
function nodeFs(): FileSystem {
  return {
    readText: (p) => fsp.readFile(p, "utf8"),
    async writeText(p, data, o) {
      const fd = openSync(p, o?.exclusive === true ? "wx" : "w");
      try {
        writeSync(fd, data);
        if (o?.fsync === true) fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
    appendText: (p, data) => fsp.appendFile(p, data, "utf8"),
    rename: (a, b) => fsp.rename(a, b),
    async rm(p, o) {
      await fsp.rm(p, { recursive: o.recursive, force: false });
    },
    mkdir: async (p) => { await fsp.mkdir(p); },
    readdir: (p) => fsp.readdir(p),
    async lstat(p): Promise<FsStat | null> {
      try {
        const st = await fsp.lstat(p);
        const kind = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
        return { kind, size: st.size, mtimeMs: st.mtimeMs };
      } catch (error) {
        if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return null;
        throw error;
      }
    },
    realpath: (p) => fsp.realpath(p),
    async fsyncDir(p) {
      if (WIN) return;
      const fd = openSync(p, "r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    },
  };
}

/** An LFS pointer to `content` (Git LFS spec v1). */
function lfsPointer(content: Buffer): { oid: string; text: string } {
  const oid = createHash("sha256").update(content).digest("hex");
  return { oid, text: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n` };
}

interface LfsServer { url: string; requests: string[]; close(): Promise<void> }

/**
 * A local LFS endpoint. Its batch response picks the custom adapter when git-lfs offers it, else answers every object
 * with a 404 error (git-lfs gives up at once instead of retrying a download). It never serves an object.
 */
async function lfsServer(): Promise<LfsServer> {
  const requests: string[] = [];
  let origin = "";
  const answer = (req: IncomingMessage, res: ServerResponse, body: string) => {
    requests.push(`${req.method ?? ""} ${req.url ?? ""}`);
    if (req.method !== "POST" || !(req.url ?? "").endsWith("/objects/batch")) {
      res.writeHead(404);
      res.end();
      return;
    }
    let parsed: unknown = null;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    const field = (name: string): unknown => typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, name) : undefined;
    const transfers = field("transfers");
    const offered = Array.isArray(transfers) && transfers.includes(ADAPTER);
    const listed = field("objects");
    const objects = (Array.isArray(listed) ? listed : []).map((o: unknown) => {
      const oid = typeof o === "object" && o !== null ? String(Reflect.get(o, "oid")) : "";
      const size = typeof o === "object" && o !== null ? Number(Reflect.get(o, "size")) : 0;
      return offered
        ? { oid, size, authenticated: true, actions: { download: { href: `${origin}/objects/${oid}`, expires_in: 3600 } } }
        : { oid, size, error: { code: 404, message: "not found" } };
    });
    res.writeHead(200, { "Content-Type": "application/vnd.git-lfs+json" });
    res.end(JSON.stringify({ transfer: offered ? ADAPTER : "basic", objects }));
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => answer(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: origin, requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const SAVED_ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM", "NO_PROXY"] as const;
let saved: Partial<Record<typeof SAVED_ENV[number], string>> = {};
let base = "";
let server: LfsServer | undefined;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-lfs-")));
  saved = {};
  for (const name of SAVED_ENV) if (process.env[name] !== undefined) saved[name] = process.env[name];
  // The user's configuration is this test's: Git LFS's filter only, set globally, nothing from the system.
  const global = join(base, "global.gitconfig");
  writeFileSync(global, "");
  for (const [key, value] of [["filter.lfs.clean", "git-lfs clean -- %f"], ["filter.lfs.smudge", "git-lfs smudge -- %f"],
    ["filter.lfs.process", "git-lfs filter-process"], ["filter.lfs.required", "true"]] as const) {
    execFileSync(gitExecutable(), ["config", "--file", global, key, value], { cwd: base, env: gitEnvironment(), windowsHide: true });
  }
  process.env.GIT_CONFIG_GLOBAL = global;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_SYSTEM;
  // The test server is local: never through a proxy of the machine.
  process.env.NO_PROXY = "127.0.0.1,localhost";
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  for (const name of SAVED_ENV) {
    const value = saved[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Fixture git: no system or global configuration, so no LFS filter: pointers are committed as they are written. */
function setup(cwd: string, ...args: string[]): string {
  return execFileSync(gitExecutable(), ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args],
    { cwd, env: gitEnvironment(), encoding: "utf8", windowsHide: true }).trim();
}

function commitAll(repo: string, message: string): string {
  setup(repo, "add", "--all");
  setup(repo, "-c", "user.name=Setup", "-c", "user.email=setup@example.test", "-c", "commit.gpgSign=false", "commit", "-q", "--no-verify", "-m", message);
  return setup(repo, "rev-parse", "HEAD");
}

function readOr(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "<missing>";
}

function failureText(error: unknown): string {
  const detail = error instanceof ExecutorError ? ` ${JSON.stringify(error.detail)}` : "";
  return `${error instanceof Error ? error.message : String(error)}${detail}`.slice(0, 1200);
}

describe.skipIf(!HAS_GIT_LFS)("executor git and Git LFS (#208, real git-lfs)", () => {
  it.each(["lfsconfig", "repository"] as const)("a missing LFS object is never downloaded: no transfer program starts (adapter set in the %s config)", async (placement) => {
    server = await lfsServer();
    const sentinel = join(base, "ADAPTER_STARTED");
    const adapter = join(base, "adapter.cjs");
    writeFileSync(adapter, `require("node:fs").appendFileSync(${JSON.stringify(sentinel)}, "started\\n");\n`);
    const repo = join(base, "repo");
    mkdirSync(repo);
    setup(repo, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "LFS Tester"], ["user.email", "lfs.tester@example.test"], ["core.autocrlf", "false"],
      ["gc.auto", "0"], ["maintenance.auto", "false"]] as const) setup(repo, "config", key, value);
    const configureAdapter = (scope: readonly string[]) => {
      setup(repo, "config", ...scope, `lfs.customtransfer.${ADAPTER}.path`, slash(process.execPath));
      setup(repo, "config", ...scope, `lfs.customtransfer.${ADAPTER}.args`, `'${slash(adapter)}'`);
      setup(repo, "config", ...scope, `lfs.customtransfer.${ADAPTER}.direction`, "download");
      setup(repo, "config", ...scope, `lfs.customtransfer.${ADAPTER}.concurrent`, "false");
    };
    writeFileSync(join(repo, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    writeFileSync(join(repo, "file.txt"), "base\n");
    const c0 = commitAll(repo, "c0");
    // One commit brings the endpoint (.lfsconfig) and both pointers: the configuration changes in the middle of the call.
    const missing = lfsPointer(randomBytes(64));
    const presentContent = "an object already in the local LFS store\n";
    const present = lfsPointer(Buffer.from(presentContent));
    const lfsConfig = join(repo, ".lfsconfig");
    setup(repo, "config", "--file", lfsConfig, "lfs.url", `${server.url}/repo.git/info/lfs`);
    if (placement === "lfsconfig") configureAdapter(["--file", lfsConfig]);
    writeFileSync(join(repo, "missing.bin"), missing.text);
    writeFileSync(join(repo, "present.bin"), present.text);
    const lfs = commitAll(repo, "lfs");
    setup(repo, "reset", "-q", "--hard", c0);
    writeFileSync(join(repo, "side.txt"), "side\n");
    const side = commitAll(repo, "side");
    setup(repo, "reset", "-q", "--hard", c0);
    setup(repo, "update-ref", "refs/heads/lfs", lfs);
    setup(repo, "update-ref", "refs/heads/side", side);
    // A hook-less `git config` in the repository (an agent in a slot can run one) names the program.
    if (placement === "repository") configureAdapter([]);
    const store = join(repo, ".git", "lfs", "objects", present.oid.slice(0, 2), present.oid.slice(2, 4));
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, present.oid), presentContent);

    const rawGit = createGitRunner({ mode: "hardened", toplevel: repo });
    // Control: hardened git with the LFS filter but without the executor's runner asks the endpoint the checkout's own
    // `.lfsconfig` names, and starts the adapter the repository configures.
    const control = join(base, "control");
    setup(repo, "worktree", "add", "-q", "--detach", control, c0);
    const lfsFilter = ["-c", "filter.lfs.process=git-lfs filter-process", "-c", "filter.lfs.required=true"];
    const controlled = await rawGit.run([...hardeningArgs(), ...lfsFilter, "checkout", "--detach", "--force", lfs, "--"], { cwd: control, timeoutMs: 120_000 });
    const asked = server.requests.some(r => r.startsWith("POST ") && r.endsWith("/objects/batch"));
    if (placement === "repository") {
      expect({ started: existsSync(sentinel), asked }, `control: ${controlled.code} ${controlled.stderr}`).toEqual({ started: true, asked: true });
    } else {
      expect(asked, `control: ${controlled.code} ${controlled.stderr}`).toBe(true);
    }
    rmSync(sentinel, { force: true });
    server.requests.length = 0;

    // #215 control: under a hooks directory, the LFS filter process installs its four hooks there (and git runs post-checkout
    // in the same call), smudge skipped or not.
    const hooksControl = join(base, "hooks-control");
    mkdirSync(hooksControl);
    const controlTree = join(base, "control-hooks");
    setup(repo, "worktree", "add", "-q", "--detach", controlTree, c0);
    const hooked = await rawGit.run([...hardeningArgs(), "-c", `core.hooksPath=${hooksControl}`, ...lfsFilter, "checkout", "--detach", "--force", lfs, "--"],
      { cwd: controlTree, timeoutMs: 120_000, env: { GIT_LFS_SKIP_SMUDGE: "1" } });
    expect(readdirSync(hooksControl).sort(), `control: ${hooked.code} ${hooked.stderr}`).toEqual(["post-checkout", "post-commit", "post-merge", "pre-push"]);

    // The executor's production runner (executor/create.ts): the hardening, then withRepositoryDrivers (each call recorded).
    const recorded: string[][] = [];
    const git: GitRunner = withRepositoryDrivers({ run: (args, opts) => { recorded.push([...args]); return rawGit.run([...hardeningArgs(), ...args], opts); } }, repo);
    const home = join(base, "home");
    const ops = createGitOps({
      git, userGit: createGitRunner({ mode: "user", toplevel: repo }), fs: nodeFs(), planId: PLAN, toplevel: repo,
      executorHome: home, timeoutMs: 120_000,
    });
    const slot = join(base, "slot");
    const second = join(base, "slot-2");
    await ops.worktreeAdd(slot, c0, REASON);
    // Each step starts from a reset slot (checkout and clean, as the pool resets one), so it reaches its own smudge.
    const reset = async (commit: string) => { await ops.checkoutDetach(slot, commit); await ops.cleanTracked(slot, []); };
    const newContent = "committed through the executor\n";
    const message = formatCommitMessage({ type: "feat", scope: "lfs", title: "add new.bin", planId: PLAN, taskId: "1.1" });
    const steps: ReadonlyArray<readonly [string, string, () => Promise<unknown>]> = [
      ["checkout", slot, () => ops.checkoutDetach(slot, lfs)],
      ["cherry-pick", slot, async () => { await reset(c0); return ops.cherryPick(slot, [lfs]); }],
      ["rebase", slot, async () => { await reset(side); return ops.rebaseOnto(slot, lfs, c0); }],
      ["ff-merge", slot, async () => { await reset(c0); return ops.mergeFfOnly(slot, lfs); }],
      // The clean filter runs too; the next executor call (commit's own rev-parse) must still be allowed (#215).
      ["commit", slot, async () => { writeFileSync(join(slot, "new.bin"), newContent); await ops.addAll(slot); return ops.commit(slot, message); }],
      ["worktree add", second, () => ops.worktreeAdd(second, lfs, REASON)],
      // Landing: the fast-forward of the owner checkout itself.
      ["landing", repo, () => ops.mergeFfOnly(repo, lfs)],
    ];
    const statusOf = async (dir: string): Promise<string[]> => {
      const r = await git.run(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: dir, timeoutMs: 120_000 });
      return r.code === 0 ? r.stdout.split(/\r?\n/).filter(line => line !== "") : [`exit ${r.code}: ${r.stderr}`];
    };
    const results: unknown[] = [];
    const lfsLeft = new Map<string, unknown>();
    for (const [op, dir, run] of steps) {
      rmSync(sentinel, { force: true });
      server.requests.length = 0;
      let outcome: string;
      try {
        const result = await run();
        if (typeof result === "object" && result !== null) lfsLeft.set(op, Reflect.get(result, "lfsLeft"));
        const ok = typeof result !== "object" || result === null || Reflect.get(result, "ok") !== false;
        outcome = ok ? "ok" : `not ok: ${JSON.stringify(result)}`;
      } catch (error) {
        outcome = failureText(error);
      }
      results.push({ op, outcome, adapterStarted: existsSync(sentinel), lfsRequests: [...server.requests],
        missing: readOr(join(dir, "missing.bin")), present: readOr(join(dir, "present.bin")), status: await statusOf(dir) });
    }
    // The object in the local store is restored as content, offline; the missing one stays a pointer file.
    expect(results).toEqual(steps.map(([op]) => ({
      op, outcome: "ok", adapterStarted: false, lfsRequests: [], missing: missing.text, present: presentContent, status: [],
    })));
    // #227: the fast-forward's result names the pointer file its restore left (the land's inbox item is raised from it).
    for (const op of ["ff-merge", "landing"]) expect(lfsLeft.get(op), op).toEqual([{ reason: "missing", count: 1, paths: ["missing.bin"] }]);
    // L5: the new work tree of `worktree add` was restored through its explicit --git-dir/--work-tree.
    expect(recorded.some(a => a.includes("ls-files") && a.includes(`--work-tree=${second}`) && a.some(x => x.startsWith("--git-dir=")))).toBe(true);
    expect(setup(slot, "cat-file", "blob", "HEAD:new.bin")).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize 31$/);
    expect(readFileSync(join(slot, "new.bin"), "utf8")).toBe(newContent);
    // #215: git-lfs ran in every step, and nothing was installed: the hooks path is still an empty regular file.
    expect(readdirSync(join(home, "git")).sort()).toEqual(["hooks-off", "slot-excludes"]);
    const hooksOff = statSync(join(home, "git", "hooks-off"));
    expect({ file: hooksOff.isFile(), size: hooksOff.size }).toEqual({ file: true, size: 0 });
    expect(readFileSync(join(store, present.oid), "utf8")).toBe(presentContent);
  }, 600_000);

  it("M1: with a Git LFS extension configured, the restore leaves the pointers and never runs the extension", async () => {
    const sentinel = join(base, "EXTENSION_RAN");
    const repo = join(base, "repo-ext");
    mkdirSync(repo);
    setup(repo, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "LFS Tester"], ["user.email", "lfs.tester@example.test"], ["core.autocrlf", "false"],
      ["gc.auto", "0"], ["maintenance.auto", "false"]] as const) setup(repo, "config", key, value);
    writeFileSync(join(repo, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    writeFileSync(join(repo, "file.txt"), "base\n");
    const c0 = commitAll(repo, "c0");
    const content = "an object already in the local LFS store\n";
    const pointer = lfsPointer(Buffer.from(content));
    writeFileSync(join(repo, "present.bin"), pointer.text);
    const c1 = commitAll(repo, "lfs");
    setup(repo, "reset", "-q", "--hard", c0);
    setup(repo, "update-ref", "refs/heads/lfs", c1);
    const store = join(repo, ".git", "lfs", "objects", pointer.oid.slice(0, 2), pointer.oid.slice(2, 4));
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, pointer.oid), content);
    // The repository's own configuration names an extension: Git LFS's clean filter runs it for every file it cleans.
    for (const kind of ["clean", "smudge"]) setup(repo, "config", `lfs.extension.sentinel.${kind}`, `git config --file ${slash(sentinel)} sentinel.${kind} true`);
    setup(repo, "config", "lfs.extension.sentinel.priority", "0");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const rawGit = createGitRunner({ mode: "hardened", toplevel: repo });
      const git: GitRunner = withRepositoryDrivers({ run: (args, opts) => rawGit.run([...hardeningArgs(), ...args], opts) }, repo);
      const ops = createGitOps({
        git, userGit: createGitRunner({ mode: "user", toplevel: repo }), fs: nodeFs(), planId: PLAN, toplevel: repo,
        executorHome: join(base, "home-ext"), timeoutMs: 120_000,
      });
      const slot = join(base, "slot-ext");
      const fresh = join(base, "slot-ext-2");
      await ops.worktreeAdd(slot, c0, REASON);
      await ops.checkoutDetach(slot, c1);
      await ops.worktreeAdd(fresh, c1, REASON);
      expect([readFileSync(join(slot, "present.bin"), "utf8"), readFileSync(join(fresh, "present.bin"), "utf8")]).toEqual([pointer.text, pointer.text]);
      expect(existsSync(sentinel)).toBe(false);
      expect(warn.mock.calls.map(c => String(c[0])).filter(m => m.includes("names Git LFS extensions (sentinel)")).length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
  }, 300_000);

  // Review L1. The restore runs on its own here, with the LFS filter passed on as forwarding passes it but without the executor
  // runner's #184 blanking, so only the restore's own extension check stands between the configured clean command and the
  // re-hash (`update-index`, where Git LFS's clean filter would run it). git lists a subsection in the case it was written.
  it.each(["extension.sentinel", "Extension.Sentinel", "EXTENSION.SENTINEL"])(
    "review L1: an extension configured as lfs.%s is caught as the lowercase key is; its clean command never runs",
    async (subsection) => {
      const sentinel = join(base, "EXTENSION_RAN");
      const repo = join(base, "repo-ext-case");
      mkdirSync(repo);
      setup(repo, "init", "-q", "-b", "main");
      for (const [key, value] of [["user.name", "LFS Tester"], ["user.email", "lfs.tester@example.test"], ["core.autocrlf", "false"],
        ["gc.auto", "0"], ["maintenance.auto", "false"]] as const) setup(repo, "config", key, value);
      writeFileSync(join(repo, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      const content = "an object already in the local LFS store\n";
      const pointer = lfsPointer(Buffer.from(content));
      writeFileSync(join(repo, "present.bin"), pointer.text);
      commitAll(repo, "lfs");
      const store = join(repo, ".git", "lfs", "objects", pointer.oid.slice(0, 2), pointer.oid.slice(2, 4));
      mkdirSync(store, { recursive: true });
      writeFileSync(join(store, pointer.oid), content);
      // A command that would write the sentinel file if Git LFS's clean filter ran it.
      setup(repo, "config", `lfs.${subsection}.clean`, `git config --file ${slash(sentinel)} sentinel.clean true`);
      setup(repo, "config", `lfs.${subsection}.priority`, "0");
      expect(setup(repo, "config", "--get-regexp", "^lfs\\.")).toContain(`lfs.${subsection}.clean`);
      const hooksOff = join(base, "hooks-off-l1");
      writeFileSync(hooksOff, "");
      const prefix = [...hardeningArgs(), "-c", `core.hooksPath=${hooksOff}`, "-c", "filter.lfs.process=git-lfs filter-process",
        "-c", "filter.lfs.clean=git-lfs clean -- %f", "-c", "filter.lfs.smudge=git-lfs smudge -- %f", "-c", "filter.lfs.required=true"];
      const rawGit = createGitRunner({ mode: "hardened", toplevel: repo });
      const git: LfsRestoreGit = (args, o) => rawGit.run(args, {
        cwd: repo, timeoutMs: 120_000, ...(o?.maxOutputBytes === undefined ? {} : { maxOutputBytes: o.maxOutputBytes }),
      });
      const result = await restoreLocalLfsObjects(git, { prefix, cwd: repo });
      expect(result.restored).toEqual([]);
      expect(result.warning).toMatch(/names Git LFS extensions \(sentinel\), whose programs git's clean filter would run/);
      expect(readFileSync(join(repo, "present.bin"), "utf8")).toBe(pointer.text);
      expect(setup(repo, "status", "--porcelain")).toBe("");
      expect(existsSync(sentinel)).toBe(false);
    }, 120_000);
});
