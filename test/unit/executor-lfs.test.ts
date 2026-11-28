// #184 (security review): real git-lfs checks that the plan executor's git never lets git-lfs run, register or store
// anything the repository's configuration or its .lfsconfig names. Every case first shows, with the forwarded filter alone
// (the control), whether git-lfs acts on the setting, then that the executor's runner (withRepositoryDrivers) neutralizes it.
// A control a newer git or git-lfs no longer reproduces is recorded (`controlled`), never failed; the executor's assertions
// always run. Skipped without git-lfs, like the #162 git-lfs test in git-tools.test.ts (the config-hook case needs only git).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnvironment, gitExecutable, hardeningArgs, repositoryDriverArgs } from "../../src/router/git-tools";
import { createGitRunner, withRepositoryDrivers } from "../../src/executor/git";

const INHERITED_ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"] as const;
let root: string;
let outside: string;
let savedEnv: Partial<Record<typeof INHERITED_ENV[number], string>>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "router-lfs-"));
  outside = mkdtempSync(join(tmpdir(), "router-lfs-outside-"));
  savedEnv = {};
  for (const name of INHERITED_ENV) if (process.env[name] !== undefined) savedEnv[name] = process.env[name];
  // The user's global configuration: an isolated file holding only the Git LFS filter (as `git lfs install` writes it).
  writeFileSync(join(outside, "global.gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(outside, "global.gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_CONFIG_SYSTEM;
});
afterEach(() => {
  for (const name of INHERITED_ENV) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const slash = (path: string) => path.replaceAll("\\", "/");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** Fixture git: the user's configuration hidden (no LFS filter), maintenance off. */
function git(...args: string[]): string {
  return execFileSync(gitExecutable(), ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd: root, env: gitEnvironment(), encoding: "utf8" });
}
/** `git lfs version` (empty without git-lfs: the git-lfs cases are skipped). */
const LFS_VERSION = (() => {
  try {
    return execFileSync(gitExecutable(), ["lfs", "version"], { env: gitEnvironment(), encoding: "utf8", timeout: 30_000 }).trim();
  } catch {
    return "";
  }
})();
const HAS_GIT_LFS = LFS_VERSION !== "";
/**
 * A control shows that the attack works on the installed git or git-lfs. One that does not reproduce there (a later
 * version may no longer act on the setting) is recorded, never failed: the executor's assertions run either way.
 */
function controlled(reproduced: boolean, what: string, version = LFS_VERSION): boolean {
  if (!reproduced) console.warn(`[#184] control not reproducible on ${version}: ${what}`);
  return reproduced;
}
function repository(): void {
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["gc.auto", "0"], ["maintenance.auto", "false"], ["gc.autoDetach", "false"],
    ["user.email", "test@example.invalid"], ["user.name", "Test"]] as const) git("config", key, value);
  writeFileSync(join(root, "file.txt"), "first\n");
  git("add", "file.txt"); git("commit", "-qm", "initial");
}
/** A repository whose `*.bin` files use Git LFS, configured only in the user's global configuration (#162 forwards it). */
function lfsRepository(): void {
  repository();
  writeFileSync(join(root, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
  git("add", ".gitattributes"); git("commit", "-qm", "attributes");
  for (const [key, value] of [["filter.lfs.clean", "git-lfs clean -- %f"], ["filter.lfs.smudge", "git-lfs smudge -- %f"],
    ["filter.lfs.process", "git-lfs filter-process"], ["filter.lfs.required", "true"]] as const) {
    execFileSync(gitExecutable(), ["config", "--file", process.env.GIT_CONFIG_GLOBAL ?? "", key, value], { cwd: outside, env: gitEnvironment() });
  }
}
const call = (env?: Record<string, string>) => ({ cwd: root, timeoutMs: 60_000, ...(env === undefined ? {} : { env }) });
/** The control: the forwarded Git LFS filter with none of the #184 neutralization. */
const FORWARDED = ["-c", "filter.lfs.process=git-lfs filter-process", "-c", "filter.lfs.required=true"];
const control = () => createGitRunner({ mode: "hardened", toplevel: root });
const executor = () => withRepositoryDrivers(createGitRunner({ mode: "hardened", toplevel: root }), root);
/** An extension command; git-lfs splits it at spaces and runs it without a shell, so git itself writes the marker. */
const writes = (marker: string) => `git config --file ${slash(marker)} omr.ran true`;
const unstage = (name: string) => git("rm", "-q", "-f", "--cached", "--ignore-unmatch", name);
/** The pointer of an object no local store has: its smudge downloads it. */
const pointer = (content: string) => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(content)}\nsize ${content.length}\n`;
/** A custom transfer agent (run by git-lfs through `sh -c`) that only writes `marker`. */
function agentScript(marker: string): string {
  const agent = join(outside, "agent.sh");
  writeFileSync(agent, `#!/bin/sh\n: > '${slash(marker)}'\n`, { mode: 0o755 });
  return slash(agent);
}
/** Calls that reach the local server directly, with one transfer attempt. */
const LOCAL = () => call({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
const RETRIES = ["-c", "lfs.transfer.maxretries=1"];
/**
 * A Git LFS server on 127.0.0.1 (the repository's, as `lfs.url` names it): its batch answer picks `transfer` whatever the
 * client offers, and `/object` serves `content`. `offered` holds every batch request body.
 */
async function lfsServer(content: string, transfer: string): Promise<{ url: string; offered: string[]; close: () => Promise<void> }> {
  const offered: string[] = [];
  let port = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => {
      if (request.method === "GET") {
        response.writeHead(200, { "Content-Type": "application/octet-stream" });
        response.end(content);
        return;
      }
      offered.push(body);
      response.writeHead(200, { "Content-Type": "application/vnd.git-lfs+json" });
      response.end(JSON.stringify({ transfer, objects: [{ oid: sha256(content), size: content.length, authenticated: true,
        actions: { download: { href: `http://127.0.0.1:${port}/object` } } }] }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/lfs`, offered,
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

describe.skipIf(!HAS_GIT_LFS)("executor git-lfs neutralization (#184, real git-lfs)", () => {
  beforeEach((ctx) => {
    // An extension command is split at spaces: a marker path holding whitespace cannot be named.
    if (/\s/.test(outside)) ctx.skip("the temporary directory holds whitespace");
  });

  /**
   * Control then executor for one repository extension setting: the control shows whether git-lfs runs it (recorded when it
   * does not), the executor never does. With `refused` (the blank names a real `lfs.extension.<name>.clean`, whatever the
   * control did) the blanked extension, an empty command, fails git-lfs's clean and the required filter makes git refuse the
   * write; without it (a blank git-lfs does not read as an extension) only the executor's marker is checked.
   */
  async function extensionNeverRuns(marker: string, what: string, refused = true): Promise<void> {
    writeFileSync(join(root, "a.bin"), "a\n");
    await control().run([...hardeningArgs(), ...FORWARDED, "add", "a.bin"], call());
    controlled(existsSync(marker), what);
    rmSync(marker, { force: true });
    unstage("a.bin");
    const added = await executor().run([...hardeningArgs(), "add", "a.bin"], call());
    expect(existsSync(marker), "executor: the extension never runs").toBe(false);
    if (!refused) return;
    expect(added.code, added.stderr).not.toBe(0);
    expect(added.stderr).toMatch(/Error cleaning Git LFS object: executable file not found/);
    expect(added.stderr).toMatch(/clean filter 'lfs' failed/);
    expect(git("ls-files", "--", "a.bin")).toBe("");
  }

  it("finding 1: an extension key a lowercasing git-lfs would fold from Unicode (lfs.extens\u0130on.x.clean) never runs", async () => {
    lfsRepository();
    const marker = join(outside, "UNICODE_RAN");
    git("config", "lfs.extens\u0130on.x.clean", writes(marker));
    // Not reproducible on git-lfs 3.7.0, which takes keys as git prints them (no fold). The executor blanks the key anyway,
    // folded as Go's strings.ToLower would fold it (a cheap superset); git-lfs does not read that blank as an extension.
    await extensionNeverRuns(marker, "git-lfs folds lfs.extens\u0130on.x.clean to an extension", false);
  }, 120_000);

  it("finding 2a: a key holding '=' (git -l prints a forged `lfs.extension.x.clean=` line) never runs", async () => {
    lfsRepository();
    const marker = join(outside, "EQUALS_RAN");
    // git -l prints `lfs.extension.x.clean=git config --file <marker> omr.ran true .v=1`; git-lfs splits at the first '='.
    git("config", `lfs.extension.x.clean=${writes(marker)} .v`, "1");
    await extensionNeverRuns(marker, "git-lfs reads the forged line of a key holding '=' (it may list with -z)");
  }, 120_000);

  it("finding 2b: a value holding a line break (a forged `lfs.extension.x.clean=` line) never runs", async () => {
    lfsRepository();
    const marker = join(outside, "NEWLINE_RAN");
    git("config", "omr.v", `x\nlfs.extension.x.clean=${writes(marker)}`);
    await extensionNeverRuns(marker, "git-lfs reads the forged line of a value holding a line break (it may list with -z)");
  }, 120_000);

  it("finding 3: a .lfsconfig custom transfer agent (lfs.customtransfer.t.path.access) never runs", async () => {
    lfsRepository();
    // A committed pointer whose object is not stored locally: the checkout's smudge downloads it.
    const content = "an object only the server has\n";
    writeFileSync(join(root, "data.bin"), pointer(content));
    git("add", "data.bin"); git("commit", "-qm", "pointer");
    const marker = join(outside, "AGENT_RAN");
    const agent = agentScript(marker);
    // The repository's LFS server (lfs.url is a key .lfsconfig may set) picks agent t.
    const server = await lfsServer(content, "t");
    try {
      writeFileSync(join(root, ".lfsconfig"), `[lfs]\n\turl = ${server.url}\n[lfs "customtransfer.t.path"]\n\taccess = ${agent}\n`);
      // git-lfs 3.7.0 registers agent t from that key (its unanchored `lfs.customtransfer.([^.]+).path` match) and runs it.
      const env = await control().run([...hardeningArgs(), ...FORWARDED, "lfs", "env"], LOCAL());
      if (controlled(/DownloadTransfers=[^\n]*\bt\b/.test(env.stdout), "git-lfs registers agent t from lfs.customtransfer.t.path.access")) {
        rmSync(join(root, "data.bin"));
        await control().run([...hardeningArgs(), ...FORWARDED, ...RETRIES, "checkout", "HEAD", "--", "data.bin"], LOCAL());
        controlled(existsSync(marker) && server.offered.some(body => body.includes("\"t\"")), "git-lfs runs the .lfsconfig agent t");
        rmSync(marker, { force: true });
        git("checkout", "-q", "-f", "HEAD", "--", "data.bin"); // the pointer again (fixture git, no filter)
      }
      rmSync(join(root, "data.bin"));
      server.offered.length = 0;
      await executor().run([...hardeningArgs(), ...RETRIES, "checkout", "HEAD", "--", "data.bin"], LOCAL());
      expect(existsSync(marker), "executor: the agent never runs").toBe(false);
      // Not vacuous: the executor's checkout did ask the server for the object.
      expect(server.offered.length, "executor: the download reached the server").toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  }, 180_000);

  it("re-review 1: a repository include target in the work tree, missing until the call's own checkout writes it, refuses the call", async () => {
    lfsRepository();
    const marker = join(outside, "INCLUDE_RAN");
    const agent = agentScript(marker);
    // `.aa.cfg` sorts before `data.bin`: the checkout writes it before git-lfs starts for the smudge.
    const target = join(root, ".aa.cfg");
    git("config", "include.path", slash(target));
    git("checkout", "-q", "-b", "side");
    writeFileSync(target, `[lfs]\n\tstandalonetransferagent = t\n[lfs "customtransfer.t"]\n\tpath = ${agent}\n`);
    writeFileSync(join(root, "data.bin"), pointer("an object no store has\n"));
    git("add", ".aa.cfg", "data.bin"); git("commit", "-qm", "side");
    git("checkout", "-q", "main");
    expect(existsSync(target), "missing when the call starts").toBe(false);
    // Control: git-lfs reads the configuration (includes followed) when it starts, after the checkout wrote the target.
    await control().run([...hardeningArgs(), ...FORWARDED, ...RETRIES, "checkout", "-q", "side"], call());
    controlled(existsSync(marker), "git-lfs runs the standalone agent an include its checkout just wrote names");
    rmSync(marker, { force: true });
    git("checkout", "-q", "-f", "main"); git("clean", "-fdq");
    expect(existsSync(target)).toBe(false);
    await expect(executor().run([...hardeningArgs(), ...RETRIES, "checkout", "-q", "side"], call()))
      .rejects.toThrow(/config include .* is inside the work tree/);
    expect(existsSync(marker), "executor: the agent never runs").toBe(false);
    expect(git("rev-parse", "--abbrev-ref", "HEAD").trim(), "the call did not run").toBe("main");
  }, 180_000);

  // OPEN (follow-up issue): the executor neutralizes the .lfsconfig present when the call starts, not one its own checkout,
  // cherry-pick or rebase writes before the first smudge. This reproduction fails today (the agent runs); kept skipped for the
  // follow-up. `-c lfs.basictransfersonly=true` was tried and does not help: git-lfs 3.7.0 still honours the server's `t`.
  it.skip("re-review 2 (open): a .lfsconfig the call's own checkout writes before the smudge cannot select an agent", async () => {
    lfsRepository();
    const content = "an object only the server has\n";
    const marker = join(outside, "AGENT_RAN");
    const agent = agentScript(marker);
    const server = await lfsServer(content, "t");
    try {
      git("checkout", "-q", "-b", "side");
      writeFileSync(join(root, ".lfsconfig"), `[lfs]\n\turl = ${server.url}\n[lfs "customtransfer.t.path"]\n\taccess = ${agent}\n`);
      writeFileSync(join(root, "data.bin"), pointer(content));
      git("add", ".lfsconfig", "data.bin"); git("commit", "-qm", "side");
      git("checkout", "-q", "main"); // no .lfsconfig in the work tree, the index or HEAD when the call starts
      // Control: the checkout writes .lfsconfig (it sorts first); git-lfs starts for data.bin's smudge and reads it.
      await control().run([...hardeningArgs(), ...FORWARDED, ...RETRIES, "checkout", "-q", "side"], LOCAL());
      expect(existsSync(marker), "control: git-lfs runs the agent of the .lfsconfig its checkout wrote").toBe(true);
      rmSync(marker);
      git("checkout", "-q", "-f", "main"); git("clean", "-fdq");
      server.offered.length = 0;
      await executor().run([...hardeningArgs(), ...RETRIES, "checkout", "-q", "side"], LOCAL());
      expect(existsSync(marker), "executor: the agent never runs").toBe(false);
      expect(server.offered.length, "executor: the download reached the server").toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  }, 180_000);

  it("a basic LFS download (the object from the repository's server) works under the executor", async () => {
    lfsRepository();
    const content = "an object only the server has\n";
    writeFileSync(join(root, "data.bin"), pointer(content));
    git("add", "data.bin"); git("commit", "-qm", "pointer");
    const server = await lfsServer(content, "basic");
    try {
      writeFileSync(join(root, ".lfsconfig"), `[lfs]\n\turl = ${server.url}\n`);
      rmSync(join(root, "data.bin"));
      const restored = await executor().run([...hardeningArgs(), ...RETRIES, "checkout", "HEAD", "--", "data.bin"], LOCAL());
      expect(restored.code, restored.stderr).toBe(0);
      expect(readFileSync(join(root, "data.bin"), "utf8")).toBe(content);
      expect(server.offered.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  }, 180_000);

  it("re-review 3: a forged key -c would canonicalize (lfs.customtransfer.t.path.X) refuses the call", async () => {
    lfsRepository();
    const content = "an object only the server has\n";
    writeFileSync(join(root, "data.bin"), pointer(content));
    git("add", "data.bin"); git("commit", "-qm", "pointer");
    const marker = join(outside, "AGENT_RAN");
    const agent = agentScript(marker);
    const server = await lfsServer(content, "t");
    try {
      git("config", "lfs.url", server.url);
      git("config", "omr.v", `x\nlfs.customtransfer.t.path.X=${agent}`);
      rmSync(join(root, "data.bin"));
      // Not reproducible on git-lfs 3.7.0: the control does not run the agent (the forged key's uppercase variable is not
      // found by git-lfs's lookup). `-c lfs.customtransfer.t.path.X=` would still blank another key (`…path.x`, git
      // lowercases the variable), so the executor refuses such a key (a cheap defensive check).
      await control().run([...hardeningArgs(), ...FORWARDED, ...RETRIES, "checkout", "HEAD", "--", "data.bin"], LOCAL());
      controlled(existsSync(marker), "git-lfs runs the agent of a forged lfs.customtransfer.t.path.X line");
      rmSync(marker, { force: true });
      await expect(executor().run([...hardeningArgs(), ...RETRIES, "checkout", "HEAD", "--", "data.bin"], LOCAL()))
        .rejects.toThrow(/cannot be passed with -c/);
      expect(existsSync(marker), "executor: the agent never runs").toBe(false);
    } finally {
      await server.close();
    }
  }, 240_000);

  it("a .lfsconfig extension command: git-lfs drops it, so the executor leaves it alone and the write succeeds", async () => {
    lfsRepository();
    const marker = join(outside, "LFSCONFIG_RAN");
    writeFileSync(join(root, ".lfsconfig"), `[lfs "extension.y"]\n\tclean = ${writes(marker)}\n`);
    writeFileSync(join(root, "a.bin"), "a\n");
    const added0 = await control().run([...hardeningArgs(), ...FORWARDED, "add", "a.bin"], call());
    // git-lfs-config(5) "LFSCONFIG": an extension's command is not among the keys git-lfs takes from .lfsconfig. (Were a
    // git-lfs to run it, the executor's marker assertion below would fail: the executor leaves this key alone.)
    controlled(!existsSync(marker) && /unsafe '\.lfsconfig' keys were ignored:\s+lfs\.extension\.y\.clean/.test(added0.stderr),
      "git-lfs ignores an extension command in .lfsconfig, with its warning");
    rmSync(marker, { force: true });
    unstage("a.bin");
    // Blanking it would register an extension y with no command in git's configuration and fail every LFS write.
    const added = await executor().run([...hardeningArgs(), "add", "a.bin"], call());
    expect(existsSync(marker)).toBe(false);
    expect(added.code, added.stderr).toBe(0);
    expect(git("cat-file", "blob", ":a.bin")).toMatch(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/);
  }, 120_000);

  it("finding 4: a .lfsconfig that includes another file refuses the executor call", async () => {
    lfsRepository();
    const included = join(outside, "included.lfsconfig");
    writeFileSync(included, "[lfs]\n\turl = https://included.invalid/lfs\n");
    writeFileSync(join(root, ".lfsconfig"), `[include]\n\tpath = ${slash(included)}\n`);
    const env = await control().run([...hardeningArgs(), ...FORWARDED, "lfs", "env"], call());
    controlled(/^Endpoint=https:\/\/included\.invalid\/lfs\b/m.test(env.stdout), "git follows a .lfsconfig include for git-lfs");
    await expect(executor().run([...hardeningArgs(), "lfs", "env"], call())).rejects.toThrow(/\.lfsconfig.*include/);
  }, 120_000);

  it("extra 5a: a repository lfs.storage outside the repository is not used", async () => {
    lfsRepository();
    const store = join(outside, "store");
    git("config", "lfs.storage", slash(store));
    writeFileSync(join(root, "a.bin"), "a\n");
    await control().run([...hardeningArgs(), ...FORWARDED, "add", "a.bin"], call());
    controlled(existsSync(join(store, "objects")), "git-lfs stores objects in a repository lfs.storage");
    rmSync(store, { recursive: true, force: true });
    unstage("a.bin");
    writeFileSync(join(root, "b.bin"), "b\n");
    const added = await executor().run([...hardeningArgs(), "add", "b.bin"], call());
    expect(added.code, added.stderr).toBe(0);
    expect(existsSync(store), "executor: nothing outside").toBe(false);
    const oid = sha256("b\n");
    expect(existsSync(join(root, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid)), "the default store").toBe(true);
  }, 120_000);
});

describe("config-based hooks under the executor's git (#184 review, extra 5b)", () => {
  it("a repository hook.<name>.command refuses every executor call and the verification listing; it never runs", async () => {
    repository();
    const version = execFileSync(gitExecutable(), ["--version"], { env: gitEnvironment(), encoding: "utf8" }).trim();
    const marker = join(outside, "HOOK_RAN");
    git("config", "hook.omr.command", `: > '${slash(marker)}'`);
    git("config", "hook.omr.event", "pre-commit");
    // Whatever this git does with config-based hooks: the executor refuses (no -c setting is verified to disable them; the
    // empty core.hooksPath does not), and so does the verification snapshot's and reference's listing.
    await expect(executor().run([...hardeningArgs(), "commit", "--allow-empty", "-qm", "executor"], call()))
      .rejects.toThrow(/repository config defines git hooks \(hook\.<name>\.\*\); the plan executor does not run repository hooks/);
    await expect(repositoryDriverArgs(root)).rejects.toThrow(/repository config defines git hooks \(hook\.<name>\.\*\); verification does not/);
    expect(existsSync(marker), "executor: the configured hook never runs").toBe(false);
    expect(git("rev-list", "--count", "HEAD").trim(), "the executor's commit did not run").toBe("1");
    // Control: git 2.56 runs the hook on a plain commit; git 2.51 does not (recorded).
    git("commit", "--allow-empty", "-qm", "control");
    controlled(existsSync(marker), "git runs hook.<name>.command from repository config", version);
  }, 60_000);
});
