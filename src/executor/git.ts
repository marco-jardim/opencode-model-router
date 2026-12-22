// src/executor/git.ts
// Phase 2.4.2: hardened git operations for the executor (design memo 2.4.1 §2 in
// docs/qa/critical-path-execution/phase-2.4.md). Every git call goes through an injected `GitRunner`, which never
// spawns a shell; hooks never run (`core.hooksPath` is an empty regular file), signing and editors are off, and an in-slot call
// never trusts the slot's own `.git` (explicit `--git-dir`/`--work-tree` after `verifySlotPointers`).

import { randomUUID } from "node:crypto";
import { open, readFile, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  gitEnvironment, gitExecutable, gitPointers, hardeningArgs, isNetworkOrDevicePath, quoteGitPath, realGitExecutable, repositoryDriverArgs,
  spawnBounded, stripUrlUserinfo, workRootGuards,
} from "../router/git-tools";
import {
  lfsRestoreTarget, restoreLocalLfsObjects, type LfsPointersLeft, type LfsRestoreGit, type LfsRestoreResult, type LfsRestoreTarget,
} from "./lfs-restore";
import {
  ExecutorError, GIT_ID_PATTERN, PLAN_ID_PATTERN, WIP_TRAILER,
  type FileSystem, type GitRunner, type JsonValue, type PhaseId, type PlanId, type ProcessResult, type ProcOpts,
  type TaskId, type TaskNode,
} from "./types";

// ---------------------------------------------------------------------------------------------------------------
// §2.1 Runner and argv
// ---------------------------------------------------------------------------------------------------------------

export const MIN_GIT_VERSION = [2, 33, 0] as const;
export const GIT_OP_TIMEOUT_MS = 120_000;
export const GIT_WORKTREE_ADD_TIMEOUT_MS = 600_000;
export const GIT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Bytes of stderr kept in an `E_GIT` detail. */
const GIT_STDERR_TAIL_BYTES = 2048;

/** Error a production `GitRunner` throws; `code` is `ETIMEDOUT`, `EOUTPUT` or `ABORT_ERR`. */
class GitRunnerError extends Error {
  readonly code: "ETIMEDOUT" | "EOUTPUT" | "ABORT_ERR";
  constructor(code: "ETIMEDOUT" | "EOUTPUT" | "ABORT_ERR", message: string) {
    super(message);
    this.name = "GitRunnerError";
    this.code = code;
  }
}

/** Variables that would redirect a "user" mode git call to another repository, object store or namespace. */
const USER_MODE_DROPPED_ENV: ReadonlySet<string> = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES",
]);

function userEnvironment(extra: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(extra ?? {}) };
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(merged)) {
    if (!USER_MODE_DROPPED_ENV.has(key.toUpperCase())) out[key] = value;
  }
  out.GIT_TERMINAL_PROMPT = "0";
  return out;
}

/**
 * Hardened env: `gitEnvironment(extra)` with the C locale forced (`LC_ALL=C`, `LANGUAGE=`), so the git messages the
 * executor parses (`Would remove ...`) are never translated.
 */
export function hardenedEnvironment(extra: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...gitEnvironment({ ...(extra ?? {}) }) };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === "LC_ALL" || upper === "LANGUAGE") delete env[key];
  }
  env.LC_ALL = "C";
  env.LANGUAGE = "";
  return env;
}

/**
 * The git executable of the executor's runners for `toplevel`, resolved on first use and then kept (as the runners kept it
 * before): {@link gitExecutable} outside the work-root guards, and on Windows, for a Git for Windows `cmd\git.exe` redirector,
 * the `git.exe` it starts ({@link realGitExecutable}, same trust checks), which saves a process per call. A call and the driver
 * listing before it ({@link withRepositoryDrivers}) take it from one such function (`create.ts` shares it), so they run one binary.
 */
export function executorGitExecutable(toplevel: string): () => string {
  let resolved: string | undefined;
  return () => {
    if (resolved === undefined) {
      const guards = workRootGuards(toplevel);
      resolved = realGitExecutable(gitExecutable(guards), guards);
    }
    return resolved;
  };
}

/**
 * Production GitRunner: `spawnBounded(<executorGitExecutable(toplevel)>, args, cwd, {env, timeoutMs, maxBytes, signal})`.
 * mode "hardened": env = `gitEnvironment(o.env ?? {})` (`o.env` is EXTRA, never a replacement) with `LC_ALL=C` and an
 * empty `LANGUAGE` forced.
 * mode "user": the process environment minus GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_INDEX_FILE,
 * GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_NAMESPACE and GIT_CEILING_DIRECTORIES, plus
 * GIT_TERMINAL_PROMPT=0; used for the identity read only.
 * A timeout throws `{code: "ETIMEDOUT"}`, truncated output `{code: "EOUTPUT"}`, an abort `{code: "ABORT_ERR"}`.
 * Never a shell (git-tools `spawnBounded` spawns with `shell: false`).
 */
export function createGitRunner(o: { mode: "hardened" | "user"; toplevel: string; executable?: () => string }): GitRunner {
  const executable = o.executable ?? executorGitExecutable(o.toplevel);
  return {
    async run(args: readonly string[], p: ProcOpts): Promise<ProcessResult> {
      try { p.service?.prepare(); } catch { /* Diagnostics only. */ }
      try {
        if (p.stdin !== undefined) throw new Error("the git runner does not support stdin");
        const file = executable();
        const env = o.mode === "hardened" ? hardenedEnvironment(p.env) : userEnvironment(p.env);
        const started = Date.now();
        const bounds = { env, timeoutMs: p.timeoutMs, maxBytes: p.maxOutputBytes ?? GIT_MAX_OUTPUT_BYTES, settleOnFailure: true,
          ...(p.service === undefined ? {} : { service: p.service }) };
        const result = await spawnBounded(file, args, p.cwd, p.signal === undefined ? bounds : { ...bounds, signal: p.signal });
        if (result.failure !== undefined) {
          throw new GitRunnerError(result.failure.endsWith("timed out") ? "ETIMEDOUT" : "ABORT_ERR", result.failure);
        }
        if (result.truncated) throw new GitRunnerError("EOUTPUT", `git output exceeds ${bounds.maxBytes} bytes`);
        return {
          code: result.code, signal: null, stdout: result.output.toString("utf8"), stderr: result.stderr.toString("utf8"),
          truncated: false, durationMs: Date.now() - started,
        };
      } finally {
        // Preparation can throw before spawnBounded owns the hook. Its completed child is already closed here.
        try { p.service?.end("error"); } catch { /* Diagnostics only. */ }
      }
    },
  };
}

export interface GitContext {
  /**
   * `<home>\git\hooks-off`: an empty regular file created by the executor. Git looks for `<file>/<hook>` and finds none, and
   * Git LFS, which installs its hooks into `core.hooksPath` whenever it runs a filter, cannot create them under a file (#215).
   */
  hooksPath: string;
  /** `<home>\git\slot-excludes`. */
  excludesFile: string;
  /** DV6 snapshot of the user's line-ending configuration. */
  conversion: { autocrlf: string | null; eol: string | null };
}

function slotExcludesPath(executorHome: string): string {
  return join(executorHome, "git", "slot-excludes");
}

function slotViewGitArgs(excludesFile: string): string[] {
  return ["-c", "core.longpaths=true", "-c", `core.excludesFile=${excludesFile}`, "-c", "submodule.recurse=false"];
}

/**
 * `hardeningArgs()` (git-tools) then, in this order (a later `-c` wins over the NUL hooksPath it sets):
 * the slot view, core.hooksPath, core.editor, sequence.editor, the signing switches, the
 * rebase/merge switches, rerere, advice.detachedHead, user.useConfigOnly, then core.autocrlf and
 * core.eol when the snapshot has them. The repository-only driver blanking is the runner's ({@link withRepositoryDrivers}).
 */
export function executorGitArgs(c: GitContext): string[] {
  const args = [
    ...hardeningArgs(),
    ...slotViewGitArgs(c.excludesFile),
    "-c", `core.hooksPath=${c.hooksPath}`,
    "-c", "core.editor=:", "-c", "sequence.editor=:",
    "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", "-c", "tag.forceSignAnnotated=false",
    "-c", "rebase.updateRefs=false", "-c", "rebase.autoStash=false", "-c", "rebase.autoSquash=false",
    "-c", "merge.autoStash=false",
    "-c", "rerere.enabled=false", "-c", "advice.detachedHead=false",
    "-c", "user.useConfigOnly=true",
  ];
  if (c.conversion.autocrlf !== null) args.push("-c", `core.autocrlf=${c.conversion.autocrlf}`);
  if (c.conversion.eol !== null) args.push("-c", `core.eol=${c.conversion.eol}`);
  return args;
}

/** Bound of one driver listing (its include reads included) before an executor git call. */
const DRIVER_LISTING_TIMEOUT_MS = 15_000;

/** #208: the local LFS restore's warnings, each distinct message once per process. */
const lfsRestoreWarnings = new Set<string>();
function warnOnce(message: string): void {
  if (lfsRestoreWarnings.has(message)) return;
  lfsRestoreWarnings.add(message);
  console.warn(`[model-router] executor: ${message}`);
}

/**
 * #208: set on every executor git call, over a caller's own value. Git LFS skips its smudge, so it never downloads an object:
 * no endpoint is asked (not even one a `.lfsconfig` written by the same checkout names) and no transfer program the
 * repository's configuration names (`lfs.customtransfer.*`) is started. Git writes every LFS file as its pointer file;
 * {@link withRepositoryDrivers} then restores, offline, those whose object is in the local LFS store (executor/lfs-restore.ts).
 * The clean filter (commit) is unchanged.
 */
export const EXECUTOR_GIT_ENV: Readonly<Record<string, string>> = Object.freeze({ GIT_LFS_SKIP_SMUDGE: "1" });

/**
 * Where an executor git call runs: `cwd` after a leading `-C <dir>`, and the `--git-dir=`/`--work-tree=` options it passes
 * (in-slot calls), read from the global options before the subcommand. A bare `--git-dir`/`--work-tree` (the value as the
 * next argument) throws `E_GIT`: only the `=` form is located.
 */
export function gitCallLocation(args: readonly string[], cwd: string): { cwd: string; location: string[] } {
  let at = cwd;
  const location: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "-c") { index++; continue; }
    if (arg === "-C") { at = resolve(at, args[++index] ?? ""); continue; }
    if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=")) { location.push(arg); continue; }
    // The separate-value form would be skipped as a flag and its value read as the subcommand: the listing would run elsewhere.
    if (arg === "--git-dir" || arg === "--work-tree") {
      throw new ExecutorError("E_GIT", `git ${arg} must carry its value after '=' (${arg}=<path>)`, { op: "config", code: null, stderr: "" });
    }
    if (arg.startsWith("-")) continue; // another global option (--no-pager, --no-optional-locks, --literal-pathspecs)
    break;
  }
  return { cwd: at, location };
}

/**
 * A hardened `GitRunner` (`createGitRunner({ mode: "hardened" })`, possibly with a hardening prefix) whose every call first
 * blanks the filter/merge drivers only the repository's own configuration names and sets its own `protocol.<name>.allow` to
 * `never` (git-tools `repositoryDriverArgs`, include targets of any condition included), placed before the call's own
 * arguments. The configuration is read again for every call (one `git config` process, plus one per include target, plus, with a filter
 * or merge program configured, the `.lfsconfig` reads, started together: `rev-parse` and two blob queries): a
 * driver added or changed mid-plan (a hook-less `git config` in a slot, a checkout that switches an `onbranch:` include) is
 * never missed, and it costs far less than the call it protects. The listing runs where the call runs (its `-C`, `--git-dir`,
 * `--work-tree`) in the call's own environment with the user's system/global configuration visible, so a global LFS filter
 * and its `git lfs install --local` copy are kept. `filter.<name>.required=true`: a blanked filter makes git refuse
 * (commit, cherry-pick, checkout, reset, clean) instead of writing unfiltered content. The hardened environment hides the
 * system and global configuration, so every filter clean/smudge/process/required and merge driver whose effective value is
 * the user's (system, global, command line) is passed on with `-c` (`forwardUser`, #162): a filter set only globally (Git
 * LFS, git-crypt) applies as with plain git. A user value `-c` cannot carry as git read it (a line break, a byte that is not
 * UTF-8) is not passed on: that filter is blanked and required, so only calls that use it fail. A forwarded filter program
 * (git-lfs) reads the repository's configuration and `.lfsconfig` itself, line by line, so every key it would derive there as
 * an extension command, a custom transfer agent, the standalone agent, `core.sshCommand`, `core.askPass` or `lfs.storage` is
 * blanked, and a credential helper resets the helper list (#184, git-tools `repositoryOnlyDriverArgs`). A configuration that
 * cannot be read, a user driver name with a `=`, such a key `-c` cannot name, a repository include target inside a work tree
 * (the call itself may write it before git-lfs reads it), a `.lfsconfig` that is a link, not a regular file or includes
 * another file, or a config-based hook (`hook.<name>.command|event`, which the hooks-off `core.hooksPath` does not disable)
 * in the repository's configuration, is `E_GIT`, and the call does not run. Not covered: a `.lfsconfig` the call itself
 * writes (a checkout, cherry-pick or rebase) before git-lfs starts, though under {@link EXECUTOR_GIT_ENV} that git-lfs asks
 * no server it names. Every call (and its listing) carries {@link EXECUTOR_GIT_ENV} in its environment: Git LFS never
 * smudges, so it never downloads (#208). After a successful call that can write a work tree (checkout, switch, restore,
 * `reset --hard`, cherry-pick, rebase, revert, merge …), the LFS files whose object is in the local LFS store are restored
 * there through this runner (`restoreLocalLfsObjects`; GitOps asks for the new work tree of `worktree add` with
 * `restoreLocalLfs`), so the restore's own git calls get the same blanking and `hook.*` refusal. A restore never changes the
 * call's outcome: what it leaves as pointer files is one warning (each distinct message once per process), and (#227) the
 * call's result carries them as `lfsLeft`, from which a land raises its inbox item.
 */
export function withRepositoryDrivers(inner: GitRunner, toplevel: string, executableOf: () => string = executorGitExecutable(toplevel)): GitRunner {
  const restore = async (target: LfsRestoreTarget, o: { timeoutMs: number; env?: Readonly<Record<string, string>>; signal?: AbortSignal }):
    Promise<LfsPointersLeft[]> => {
    const call: LfsRestoreGit = (args, extra) => runner.run(args, {
      cwd: target.cwd, timeoutMs: o.timeoutMs, ...(extra?.maxOutputBytes === undefined ? {} : { maxOutputBytes: extra.maxOutputBytes }),
      ...(o.env === undefined ? {} : { env: o.env }), ...(o.signal === undefined ? {} : { signal: o.signal }),
    });
    let result: LfsRestoreResult;
    try {
      result = await restoreLocalLfsObjects(call, target, o.signal === undefined ? {} : { signal: o.signal });
    } catch (error) {
      const reason = errorText(error);
      result = { restored: [], warning: `local LFS restore in ${target.cwd}: ${reason}`, left: [{ reason: "error", count: null, paths: [], detail: reason }] };
    }
    if (result.warning !== undefined) warnOnce(result.warning);
    return result.left ?? [];
  };
  const runner: GitRunner = {
    async restoreLocalLfs(prefix: readonly string[], cwd: string, o: { timeoutMs: number; signal?: AbortSignal }): Promise<void> {
      await restore({ prefix: [...prefix], cwd }, o);
    },
    async run(args: readonly string[], p: ProcOpts): Promise<ProcessResult> {
      // The driver listing is this call's preparation: claim it first (ServiceExecution.prepare is idempotent, the inner
      // runner's claim is then a no-op). Claimed after the listing, the preparation row carries the call's earlier start
      // clock but lands after the rows other operations wrote meanwhile, and the stream's service clock goes backwards.
      try { p.service?.prepare(); } catch { /* Diagnostics only. */ }
      const { cwd, location } = gitCallLocation(args, p.cwd);
      const env = { ...(p.env ?? {}), ...EXECUTOR_GIT_ENV };
      let drivers: string[];
      try {
        drivers = await repositoryDriverArgs(cwd, {
          executable: executableOf(), env: hardenedEnvironment(env), required: true, forwardUser: true, location,
          timeoutMs: Math.min(p.timeoutMs, DRIVER_LISTING_TIMEOUT_MS), ...(p.signal === undefined ? {} : { signal: p.signal }),
        });
      } catch (error) {
        throw new ExecutorError("E_GIT", `git driver configuration could not be read: ${stripUrlUserinfo(errorText(error)).slice(0, 300)}`,
          { op: "config", code: null, stderr: "" });
      }
      const result = await inner.run([...drivers, ...args], { ...p, env });
      const target = result.code === 0 ? lfsRestoreTarget(args, p.cwd) : undefined;
      if (target === undefined) return result;
      const lfsLeft = await restore(target, p);
      return lfsLeft.length === 0 ? result : { ...result, lfsLeft };
    },
  };
  return runner;
}

/**
 * Fixed content of `slot-excludes` (DV5): ignore rules never affect tracked files. `.omr-lfs-*` (#208): a temporary or
 * pointer backup file the local LFS restore could not remove is never staged by a slot's `add -A`.
 */
const DEPENDENCY_EXCLUDES = [
  "node_modules/", "/.venv/", "/.yarn/cache/", "/.yarn/unplugged/", "/.yarn/install-state.gz", "/.pnp.*", "*.egg-info/",
];
export const SLOT_EXCLUDES_CONTENT = [...DEPENDENCY_EXCLUDES, ".omr-lfs-*"].join("\n") + "\n";

/** core.excludesFile replaces Git's default ignore file, even when global config is disabled. */
async function defaultIgnores(opts: ProcOpts): Promise<string> {
  const env = hardenedEnvironment(opts.env);
  const home = env.HOME || (process.platform === "win32" &&
    (env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : env.USERPROFILE));
  const config = env.XDG_CONFIG_HOME || (home && join(home, ".config"));
  if (!config) return "";
  try {
    const rules = await readFile(resolve(opts.cwd, config, "git", "ignore"), "utf8");
    return rules.replace(/^\uFEFF/, "") + (rules.endsWith("\n") ? "" : "\n");
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return "";
    throw error;
  }
}

/** Only the fixed dependency patterns above: leading / anchors the path, * stays within a component. */
function trackedDirectories(files: string, ignoreCase: boolean): string[] {
  const patterns = DEPENDENCY_EXCLUDES.map(rule => (rule.startsWith("/") ? "^" : "/") +
    rule.replace(/\/$/, "").replace(/\./g, "\\.").replace(/\*/g, "[^/]*") + "$");
  const flags = ignoreCase ? "i" : "";
  const matches = new RegExp(patterns.join("|"), flags);
  const lfs = new RegExp("(^|/)\\.omr-lfs-", flags);
  const dirs = new Set<string>();
  for (const file of splitNul(files)) {
    for (let i = file.indexOf("/"); i !== -1; i = file.indexOf("/", i + 1)) {
      const dir = file.slice(0, i);
      if (!matches.test("/" + dir) || lfs.test(dir)) continue;
      if (/[\r\n]/.test(dir)) throw new ExecutorError("E_GIT", "cannot represent a tracked directory with a line break in git excludes");
      dirs.add(dir);
    }
  }
  return [...dirs].sort();
}

async function saveExcludes(git: GitRunner, opts: ProcOpts): Promise<string> {
  let rules = (await defaultIgnores(opts)) + SLOT_EXCLUDES_CONTENT;
  const query = async (op: string, ...args: string[]) => {
    const r = await git.run(["-c", "core.quotePath=true", "-c", "core.longpaths=true", op, ...args], opts);
    if (r.truncated) throw new ExecutorError("E_GIT", "git " + op + " output truncated");
    if (r.code !== 0 && !(op === "check-ignore" && r.code === 1)) throw gitFailure(op, r);
    return r.stdout;
  };
  const files = await query("ls-files", "--cached", "--full-name", "-z");
  const ignoreCase = await query("config", "--type=bool", "--default=false", "--get", "core.ignoreCase");
  const dirs = trackedDirectories(files, ignoreCase.trim() === "true");
  // The runner has no stdin. Bound argv for Windows and prefix ./ so a leading colon stays literal.
  for (let i = 0; i < dirs.length;) {
    const batch: string[] = [];
    let size = 0;
    while (i < dirs.length && size < 16_000) {
      const path = "./" + dirs[i++] + "/";
      batch.push(path);
      size += path.length + 3;
    }
    const ignored = new Set((await query("check-ignore", "--no-index", "--", ...batch)).split("\n"));
    for (const path of batch) {
      // Reopen this directory only. A recursive negation would also admit ignored children.
      if (!ignored.has(quoteGitPath(path))) rules += "!" + path.slice(1).replace(/[\\*?[\]]/g, "\\$&") + "\n";
    }
  }
  return rules;
}

/** Only status and add discover untracked work. Never change the shared reset file or the owner's Git view. */
export function withSlotGitView(git: GitRunner, executorHome: string): GitRunner {
  const prefix = slotViewGitArgs(slotExcludesPath(executorHome));
  return {
    async run(args, opts) {
      if (args[0] !== "status" && args[0] !== "add") return git.run([...prefix, ...args], opts);
      const rules = await saveExcludes(git, opts);
      const path = resolve(executorHome, "git", "save-excludes-" + randomUUID());
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(rules).finally(() => file.close());
        return await git.run([...slotViewGitArgs(path), ...args], opts);
      } finally {
        await unlink(path);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

function invalid(message: string, detail: JsonValue = null): ExecutorError {
  return new ExecutorError("E_INVALID_INPUT", message, detail);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function foldCase(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function tailBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= max ? text : bytes.subarray(bytes.length - max).toString("utf8").replace(/^\uFFFD+/, "");
}

function splitNul(text: string): string[] {
  return text.split("\0").filter(part => part !== "");
}

/** Sanitize before clipping, so a clipped credential cannot lose the marker identifying it. */
export function sanitizeGitDiagnostic(text: string): string {
  let clean = stripUrlUserinfo(text)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted key]")
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 ***")
    .replace(/\b([\w.-]{0,64}(?:token|password|passwd|secret|api[_-]?key|credential)[\w.-]{0,64}\s{0,64}[=:]\s{0,64})(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, "$1***");
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && value.length >= 4 && /token|password|passwd|secret|api[_-]?key|credential/i.test(key)) clean = clean.split(value).join("***");
  }
  return clean.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
}

export function gitStderrTail(text: string): string {
  return sanitizeGitDiagnostic(text).slice(-500);
}

const IDENTITY_FAILURE = /please tell me who you are|unable to auto-detect|empty ident|(?:author|committer) identity unknown|no email was given/i;
const IDENTITY_HINT = "git has no commit identity in the executor's environment (global config is not read by hardened git): " +
  "set user.name/user.email in the repository, or configure them in your user/global config for the executor's identity resolver. The executor never invents one.";

function gitFailure(op: string, r: ProcessResult): ExecutorError {
  const stderr = tailBytes(stripUrlUserinfo(r.stderr), GIT_STDERR_TAIL_BYTES);
  return new ExecutorError("E_GIT", `git ${op} failed (exit ${r.code ?? r.signal ?? "unknown"})`, { op, code: r.code, stderr });
}

export function gitCommitFailure(op: string, r: ProcessResult): ExecutorError {
  const stderr = gitStderrTail(r.stderr);
  const identity = IDENTITY_FAILURE.test(r.stderr);
  return new ExecutorError(identity ? "E_IDENTITY" : "E_GIT",
    `git ${op} failed (exit ${r.code ?? r.signal ?? "unknown"})${identity ? `; ${IDENTITY_HINT}` : ""}${stderr === "" ? "" : `; stderr: ${stderr}`}`,
    { op, code: r.code, stderr });
}

function requireCommit(value: string, what: string): string {
  if (!GIT_ID_PATTERN.test(value)) throw invalid(`${what} is not a full git object id`, { value: value.slice(0, 80) });
  return value;
}

// ---------------------------------------------------------------------------------------------------------------
// §2.3 Identity
// ---------------------------------------------------------------------------------------------------------------

export interface CommitIdentity { name: string; email: string }

/** The same explicit identity injection used by GitOps.commit and the runtime's two commit paths. */
function commitIdentityArgs(identity: CommitIdentity): string[] {
  return ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`];
}

export type ResolveCommitIdentity = () => Promise<CommitIdentity>;

export async function slotCommitIdentityArgs(
  git: GitRunner, o: { cwd: string; timeoutMs: number }, identity: ResolveCommitIdentity | undefined,
): Promise<string[]> {
  if (identity === undefined) return []; // Injected test runners may already supply their own identity.
  try {
    return commitIdentityArgs(await identity());
  } catch (error) {
    if (!(error instanceof ExecutorError) || error.code !== "E_IDENTITY") throw error;
    // Read-only probe: retain git's actual exit/stderr without attempting a commit with a guessed identity.
    const r = await git.run(["-c", "user.useConfigOnly=true", "var", "GIT_COMMITTER_IDENT"], o);
    const stderr = gitStderrTail(r.stderr);
    const resolverMessage = sanitizeGitDiagnostic(error.message).slice(0, 1200);
    throw new ExecutorError("E_IDENTITY", `${resolverMessage}; ${IDENTITY_HINT} (git identity probe exit ${r.code ?? "unknown"})${stderr === "" ? "" : `; stderr: ${stderr}`}`,
      { op: "identity", code: r.code, stderr, resolverMessage });
  }
}

/**
 * The user's `core.autocrlf` / `core.eol` (the DV6 snapshot) as `-c` arguments, from the same read GitOps takes its own
 * conversion from ({@link readConversion}, cached per runner and toplevel, shared with {@link readCommitIdentity}). The runtime's
 * own slot work (the work-in-progress save, the task commit) runs on the bare hardened runner, and a hardened git ignores the
 * user's configuration: a checkout GitOps made with `core.autocrlf=true` has CRLF files that the bare runner reads as CRLF
 * content, which it does for a file whose stat git does not trust (a file written in the same second as the index, on a git
 * built without sub-second times), and the save or the commit takes the converted checkout as a change of its own. The runner
 * of that work carries the same conversion as GitOps. It fails closed: a read that fails, or a value GitOps would refuse, rejects
 * the call for every caller (as GitOps' own read does) and is not kept, so the next call reads again.
 */
export function lineEndingArgs(userGit: GitRunner, toplevel: string): () => Promise<string[]> {
  return async () => {
    const conversion = await readConversion(userGit, toplevel);
    return [
      ...(conversion.autocrlf === null ? [] : ["-c", `core.autocrlf=${conversion.autocrlf}`]),
      ...(conversion.eol === null ? [] : ["-c", `core.eol=${conversion.eol}`]),
    ];
  };
}

const identityCache = new WeakMap<GitRunner, Map<string, Promise<CommitIdentity & { conversion: GitContext["conversion"] }>>>();
const conversionCache = new WeakMap<GitRunner, Map<string, Promise<GitContext["conversion"]>>>();

/** Once per runner and toplevel (cached, a failed read is not): `core.autocrlf` / `core.eol`, each value validated. */
function readConversion(userGit: GitRunner, toplevel: string): Promise<GitContext["conversion"]> {
  let perRunner = conversionCache.get(userGit);
  if (perRunner === undefined) { perRunner = new Map(); conversionCache.set(userGit, perRunner); }
  const key = foldCase(toplevel);
  const cached = perRunner.get(key);
  if (cached !== undefined) return cached;
  const pending = (async () => {
    const [autocrlf, eol] = await Promise.all([readConfig(userGit, toplevel, "core.autocrlf"), readConfig(userGit, toplevel, "core.eol")]);
    return { autocrlf: conversionValue(autocrlf, "core.autocrlf"), eol: conversionValue(eol, "core.eol") };
  })();
  perRunner.set(key, pending);
  // The callers see the rejection; this handler only forgets the failed read (nothing replaces the entry before it runs).
  pending.catch(() => { perRunner.delete(key); });
  return pending;
}

async function readConfig(userGit: GitRunner, toplevel: string, key: string): Promise<string | null> {
  const r = await userGit.run(["config", "--includes", "--get", key], { cwd: toplevel, timeoutMs: GIT_OP_TIMEOUT_MS, maxOutputBytes: 64 * 1024 });
  if (r.code === 1) return null;
  if (r.code !== 0) throw gitFailure(`config ${key}`, r);
  return r.stdout.replace(/\r?\n$/, "");
}

function identityValue(raw: string | null, key: string, toplevel: string): string {
  const missing = () => new ExecutorError("E_IDENTITY",
    `No git commit identity for ${toplevel}: run git config user.name "…" and git config user.email "…" (repository or global). ` +
    "The executor never invents one.", { toplevel, key });
  if (raw === null) throw missing();
  if (/[\0\r\n<>]/.test(raw)) throw new ExecutorError("E_IDENTITY", `${key} contains a character that is not allowed in a commit identity`, { toplevel, key });
  const value = raw.trim();
  if (value === "") throw missing();
  return value;
}

function conversionValue(raw: string | null, key: string): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (value === "") return null;
  if (!/^[A-Za-z0-9_-]{1,16}$/.test(value)) throw new ExecutorError("E_GIT", `unsupported ${key} value`, { key });
  return value;
}

/**
 * Once per runner and toplevel (cached): the user's effective `user.name`/`user.email`
 * (`config --includes --get`, cwd = toplevel). A missing or empty value is `E_IDENTITY`; a value with NUL, CR, LF, `<` or
 * `>` is `E_IDENTITY`. Never `git var` (it can synthesise an identity). The same read snapshots `core.autocrlf`/`core.eol`
 * (DV6). A failed read is not cached.
 */
export function readCommitIdentity(userGit: GitRunner, toplevel: string): Promise<CommitIdentity & { conversion: GitContext["conversion"] }> {
  let perRunner = identityCache.get(userGit);
  if (perRunner === undefined) { perRunner = new Map(); identityCache.set(userGit, perRunner); }
  const key = foldCase(toplevel);
  const cached = perRunner.get(key);
  if (cached !== undefined) return cached;
  const pending = (async () => {
    const [name, email, conversion] = await Promise.all([
      readConfig(userGit, toplevel, "user.name"), readConfig(userGit, toplevel, "user.email"), readConversion(userGit, toplevel),
    ]);
    return { name: identityValue(name, "user.name", toplevel), email: identityValue(email, "user.email", toplevel), conversion };
  })();
  perRunner.set(key, pending);
  pending.catch(() => { perRunner.delete(key); });
  return pending;
}

// ---------------------------------------------------------------------------------------------------------------
// §2.4 Commit messages
// ---------------------------------------------------------------------------------------------------------------

export type CommitType = "feat" | "fix" | "test" | "docs" | "revert";
export const COMMIT_TITLE_MAX = 72;
/** Plan 2.4.2.b pattern, applied to the whole subject; `.{1,72}` bounds the TITLE. */
export const COMMIT_SUBJECT_PATTERN =
  /^(feat|fix|test|docs|revert)\(([\w.-]+)\): (.{1,72}) \[([a-z0-9][a-z0-9-]{2,40}):([A-Za-z0-9][A-Za-z0-9._-]{0,63})\]$/;

/**
 * task -> feat, or docs when `footprint.writes` is non-empty and every path ends in `.md` or starts with `docs/`;
 * fix -> fix; tests -> test; qa -> docs; manual/preflight -> E_INVALID_INPUT (they never commit).
 */
export function commitTypeFor(t: Pick<TaskNode, "kind" | "footprint">): Exclude<CommitType, "revert"> {
  switch (t.kind) {
    case "task": {
      const writes = t.footprint.writes;
      return writes.length > 0 && writes.every(w => w.endsWith(".md") || w.startsWith("docs/")) ? "docs" : "feat";
    }
    case "fix": return "fix";
    case "tests": return "test";
    case "qa": return "docs";
    default: throw invalid(`a ${t.kind} task never commits`, { kind: t.kind });
  }
}

/**
 * `<type>(<scope>): <title> [<planId>:<taskId>]`. The title has C0/C1 controls replaced by spaces, whitespace collapsed
 * and is trimmed; if empty it becomes the task id. Longer than 72: cut at the last space at or before 72 when that
 * leaves at least 20 chars, else a hard cut at 72, then trimmed. One line, no body, no trailers. Throws
 * E_INVALID_INPUT when the result fails `COMMIT_SUBJECT_PATTERN`.
 */
export function formatCommitMessage(i: { type: CommitType; scope: string; title: string; planId: PlanId; taskId: TaskId }): string {
  let title = i.title.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (title === "") title = i.taskId;
  if (title.length > COMMIT_TITLE_MAX) {
    const space = title.lastIndexOf(" ", COMMIT_TITLE_MAX);
    title = space >= 20 ? title.slice(0, space) : title.slice(0, COMMIT_TITLE_MAX);
    if (/[\ud800-\udbff]$/.test(title)) title = title.slice(0, -1);
    title = title.trimEnd();
  }
  const subject = `${i.type}(${i.scope}): ${title} [${i.planId}:${i.taskId}]`;
  if (!COMMIT_SUBJECT_PATTERN.test(subject)) throw invalid("commit subject does not match the executor pattern", { subject: subject.slice(0, 200) });
  return subject;
}

// ---------------------------------------------------------------------------------------------------------------
// §2.5 Ref names
// ---------------------------------------------------------------------------------------------------------------

const REF_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Injective, case-fold-safe encoding of an id into one ref component. Accepts `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` only
 * (anything else is E_INVALID_INPUT). Per char: `[a-z0-9-]` kept; `[A-Z]` lower-cased; `_` -> `__`; `.` kept unless the
 * next char is `.` or it is the last char, then `_0`. With any uppercase, `_u` + the lowercase hex of the bitmask of
 * uppercase positions is appended. If the result ends in `.lock`, that `.` becomes `_0`.
 * `1.1.1` -> `1.1.1`; `2.4.QA` -> `2.4.qa_u30`; `a..b` -> `a_0.b`; `x.lock` -> `x_0lock`; `t_1` -> `t__1`.
 */
export function encodeRefId(id: string): string {
  if (typeof id !== "string" || !REF_ID_PATTERN.test(id)) throw invalid("id cannot be encoded into a ref name", { id: String(id).slice(0, 80) });
  let out = "";
  let mask = 0n;
  for (let n = 0; n < id.length; n++) {
    const c = id.charAt(n);
    if (c >= "A" && c <= "Z") { out += c.toLowerCase(); mask |= 1n << BigInt(n); }
    else if (c === "_") out += "__";
    else if (c === ".") out += n === id.length - 1 || id.charAt(n + 1) === "." ? "_0" : ".";
    else out += c;
  }
  if (mask !== 0n) out += `_u${mask.toString(16)}`;
  if (out.endsWith(".lock")) out = `${out.slice(0, -5)}_0lock`;
  return out;
}

export function planRefPrefix(planId: PlanId): string {
  if (typeof planId !== "string" || !PLAN_ID_PATTERN.test(planId)) throw invalid("invalid plan id", { planId: String(planId).slice(0, 80) });
  return `omr/${planId}/`;
}
/** `omr/<planId>/t/<encoded taskId>`. */
export function taskBranchName(planId: PlanId, taskId: TaskId): string {
  return `${planRefPrefix(planId)}t/${encodeRefId(taskId)}`;
}
/** `omr/<planId>/integration`. */
export function integrationBranchName(planId: PlanId): string {
  return `${planRefPrefix(planId)}integration`;
}
/** `omr/<planId>/phase/<encoded phaseId>`. */
export function phaseTagName(planId: PlanId, phaseId: PhaseId): string {
  return `${planRefPrefix(planId)}phase/${encodeRefId(phaseId)}`;
}
/** pdf2-1 (b): `omr/<planId>/wip/<encoded taskId>`, the saved work of the task's interrupted attempts. */
export function wipRefName(planId: PlanId, taskId: TaskId): string {
  return `${planRefPrefix(planId)}wip/${encodeRefId(taskId)}`;
}
/**
 * pdf2-1 (b): `omr/<planId>/orphan/<encoded slot>-<ms>[-<nonce>]`, a dirty slot no task of the plan holds any more, or a
 * WIP commit whose own ref could not be written. QA-PDF21-10: `nonce` (lower-case letters and digits, others dropped)
 * keeps two names of the same slot within the same millisecond apart.
 */
export function orphanRefName(planId: PlanId, slot: string, ms: number, nonce?: string): string {
  let name: string;
  try {
    name = encodeRefId(slot);
  } catch {
    name = "slot";
  }
  const tag = typeof nonce === "string" ? nonce.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 32) : "";
  return `${planRefPrefix(planId)}orphan/${name}-${Math.max(0, Math.floor(ms))}${tag === "" ? "" : `-${tag}`}`;
}
/** pdf2-1 (b): `Omr-Wip: <planId>/<taskId>/<n>/<nonce>`; a WIP commit never carries `Omr-Attempt`. */
export function wipTrailer(planId: PlanId, taskId: TaskId, n: number, nonce: string): string {
  return `${WIP_TRAILER}: ${planId}/${taskId}/${n}/${nonce}`;
}

// ---------------------------------------------------------------------------------------------------------------
// pdf2-1 (b) Work-in-progress snapshot and restore (slot cwd, the runtime's hardened runner)
// ---------------------------------------------------------------------------------------------------------------

export type WipSnapshot =
  | { saved: false; reason: "clean" | "unchanged" }
  | { saved: true; commit: string; ref: string; files: number };

export type WipRestore =
  | { kind: "none" }
  | { kind: "restored"; commit: string; attempt: number; files: number }
  | { kind: "conflict"; commit: string; conflicts: string[] };

interface SlotCall { cwd: string; timeoutMs: number }

async function slotRun(git: GitRunner, o: SlotCall, op: string, args: readonly string[]): Promise<ProcessResult> {
  try {
    return await git.run(args, { cwd: o.cwd, timeoutMs: o.timeoutMs, maxOutputBytes: GIT_MAX_OUTPUT_BYTES });
  } catch (error) {
    if (error instanceof ExecutorError) throw error;
    throw new ExecutorError("E_GIT", `git ${op} could not run: ${gitStderrTail(errorText(error))}`,
      { op, code: errorCode(error) ?? null, stderr: "" });
  }
}

async function slotMust(git: GitRunner, o: SlotCall, op: string, args: readonly string[]): Promise<string> {
  const r = await slotRun(git, o, op, args);
  if (r.code !== 0) throw gitFailure(op, r);
  return r.stdout;
}

/** The commit `refs/heads/<ref>` names, or null when it does not exist. */
async function refCommit(git: GitRunner, o: SlotCall, ref: string): Promise<string | null> {
  const r = await slotRun(git, o, "rev-parse", ["rev-parse", "--verify", "--quiet", `refs/heads/${ref}^{commit}`]);
  const oid = r.stdout.trim();
  return r.code === 0 && GIT_ID_PATTERN.test(oid) ? oid : null;
}

/**
 * QA-PDF21-3, #189 L7: a step that failed on a leftover `index.lock`, as git reports it (`Unable to create
 * '<path>/index.lock': File exists.`; executor git runs with LC_ALL=C). Any other failure that merely mentions the lock
 * never removes it. #229: the quoted path may itself contain an apostrophe, so it runs to the `': File exists` that ends
 * git's line, and `index.lock` must be its whole last segment (`…/search-index.lock` is another lock). A ref lock that is
 * named `index.lock` (`…/refs/heads/…/t/index.lock`, for a task id `index`) still matches: the caller removes the slot's
 * lock only when the quoted path (`staleIndexLockPath`) is that lock.
 */
export const STALE_INDEX_LOCK_PATTERN = /Unable to create '((?:[^\r\n]*[\\/])?index\.lock)': File exists\.?$/im;
const SLOT_INDEX_LOCK_PATTERN = STALE_INDEX_LOCK_PATTERN;

/** #229: the lock path a STALE_INDEX_LOCK_PATTERN failure quotes, as git printed it; null for any other failure. */
export function staleIndexLockPath(text: string): string | null {
  return STALE_INDEX_LOCK_PATTERN.exec(text)?.[1] ?? null;
}

/**
 * pdf2-1 (b): saves the slot's work (tracked changes and untracked, non-ignored files) at `refs/heads/<ref>` without
 * leaving a trace on the slot's HEAD: `add -A`, `write-tree`, `commit-tree -p <base>` (message, then the trailer as its
 * own paragraph), a compare-and-swap `update-ref`, then `reset --hard <HEAD>`.
 * QA-PDF21-6: the commit is parented at `base` (the lease's reset commit; default HEAD) and its tree is the worktree, so
 * work the attempt already committed on top of `base` is saved with the uncommitted rest. Nothing to save (the worktree
 * equals `base`): `clean`; a tree equal to the ref's tree: `unchanged` (the slot is still reset to HEAD).
 * QA-PDF21-3: a step that fails on a leftover `index.lock` is retried once after `removeIndexLock` (given git's failure
 * text, #229: it removes only the lock git named) removed it. A failed
 * `update-ref` is retried once; when it fails again the commit is written to `fallbackRef` (a unique name, create-only),
 * the slot is NOT reset and `E_GIT` is thrown with `details.commit` and `details.keptAt` (the fallback ref or null).
 * Throws `E_GIT`; the slot is reset only after the work has a ref.
 */
export async function snapshotSlotWork(
  git: GitRunner,
  i: {
    cwd: string; ref: string; message: string; trailer: string; timeoutMs: number;
    base?: string; fallbackRef?: string; removeIndexLock?: (failure: string) => Promise<boolean>; identity?: ResolveCommitIdentity;
  },
): Promise<WipSnapshot> {
  const o: SlotCall = { cwd: i.cwd, timeoutMs: i.timeoutMs };
  let lockRemoved = false;
  const must = async (op: string, args: readonly string[]): Promise<string> => {
    let r = await slotRun(git, o, op, args);
    const failure = `${r.stderr}\n${r.stdout}`;
    if (r.code !== 0 && !lockRemoved && i.removeIndexLock !== undefined && SLOT_INDEX_LOCK_PATTERN.test(failure)) {
      lockRemoved = true;
      if (await i.removeIndexLock(failure)) r = await slotRun(git, o, op, args);
    }
    if (r.code !== 0) throw gitCommitFailure(op, r);
    return r.stdout;
  };
  const status = await must("status", ["status", "--porcelain", "--untracked-files=all"]);
  const clean = status.trim() === "";
  if (clean && i.base === undefined) return { saved: false, reason: "clean" };
  if (clean) {
    // Only committed work can be left: a HEAD that cannot be read leaves nothing to compare with the base.
    const h = await slotRun(git, o, "rev-parse", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (h.code !== 0 || !GIT_ID_PATTERN.test(h.stdout.trim())) return { saved: false, reason: "clean" };
  }
  const head = (await must("rev-parse", ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  requireCommit(head, "HEAD");
  let parent = head;
  if (i.base !== undefined && i.base !== head) {
    const b = await slotRun(git, o, "rev-parse", ["rev-parse", "--verify", "--quiet", `${i.base}^{commit}`]);
    const oid = b.stdout.trim();
    if (b.code === 0 && GIT_ID_PATTERN.test(oid)) parent = oid;
  }
  if (status.trim() === "" && parent === head) return { saved: false, reason: "clean" };
  await must("add", ["add", "-A"]);
  const tree = (await must("write-tree", ["write-tree"])).trim();
  const parentTree = (await must("rev-parse", ["rev-parse", "--verify", `${parent}^{tree}`])).trim();
  if (tree === parentTree) {
    if (status.trim() !== "") await must("reset", ["reset", "--hard", "--quiet", head]);
    return { saved: false, reason: "clean" };
  }
  const old = await refCommit(git, o, i.ref);
  if (old !== null) {
    const oldTree = (await must("rev-parse", ["rev-parse", "--verify", `${old}^{tree}`])).trim();
    if (oldTree === tree) {
      await must("reset", ["reset", "--hard", "--quiet", head]);
      return { saved: false, reason: "unchanged" };
    }
  }
  const files = splitNul(await must("diff", ["diff", "--cached", "--name-only", "-z", "--no-renames", parent])).length;
  const identity = await slotCommitIdentityArgs(git, o, i.identity);
  const commit = (await must("commit-tree", [...identity, "commit-tree", "--no-gpg-sign", tree, "-p", parent, "-m", i.message, "-m", i.trailer])).trim();
  requireCommit(commit, "WIP commit");
  const zero = "0".repeat(commit.length);
  const update = ["update-ref", "--no-deref", `refs/heads/${i.ref}`, commit, old ?? zero];
  let r = await slotRun(git, o, "update-ref", update);
  if (r.code !== 0 && (await refCommit(git, o, i.ref).catch(() => null)) !== commit) {
    r = await slotRun(git, o, "update-ref", update);
    if (r.code !== 0 && (await refCommit(git, o, i.ref).catch(() => null)) !== commit) {
      let keptAt: string | null = null;
      if (i.fallbackRef !== undefined) {
        try {
          const f = await slotRun(git, o, "update-ref", ["update-ref", "--no-deref", `refs/heads/${i.fallbackRef}`, commit, zero]);
          if (f.code === 0) keptAt = i.fallbackRef;
        } catch {
          keptAt = null;
        }
      }
      throw new ExecutorError("E_GIT", `git update-ref failed twice; WIP commit ${commit} ${keptAt === null ? "has no ref" : `kept at ${keptAt}`}`, {
        op: "update-ref", code: r.code, stderr: gitStderrTail(r.stderr), commit, keptAt,
      });
    }
  }
  await must("reset", ["reset", "--hard", "--quiet", head]);
  return { saved: true, commit, ref: i.ref, files };
}

/** The attempt number of an `Omr-Wip:` trailer in `body`, or null. */
function wipAttemptOf(body: string): number | null {
  for (const line of body.split(/\r?\n/)) {
    const m = new RegExp(`^${WIP_TRAILER}:\\s*[^/\\s]+/[^/\\s]+/(\\d+)/\\S+$`).exec(line.trim());
    if (m !== null && m[1] !== undefined) return Number(m[1]);
  }
  return null;
}

/**
 * pdf2-1 (b): restores `refs/heads/<ref>` into a freshly reset slot with `cherry-pick --no-commit`: HEAD stays where it is
 * and the saved work becomes uncommitted changes. `none` when the ref does not exist or adds nothing to HEAD. A conflict
 * aborts the pick and resets the slot to HEAD again; the ref is kept. Throws `E_GIT`.
 */
export async function restoreSlotWork(git: GitRunner, i: { cwd: string; ref: string; timeoutMs: number }): Promise<WipRestore> {
  const o: SlotCall = { cwd: i.cwd, timeoutMs: i.timeoutMs };
  const commit = await refCommit(git, o, i.ref);
  if (commit === null) return { kind: "none" };
  const head = (await slotMust(git, o, "rev-parse", ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const [wipTree, headTree] = [
    (await slotMust(git, o, "rev-parse", ["rev-parse", "--verify", `${commit}^{tree}`])).trim(),
    (await slotMust(git, o, "rev-parse", ["rev-parse", "--verify", `${head}^{tree}`])).trim(),
  ];
  if (wipTree === headTree) return { kind: "none" };
  const picked = await slotRun(git, o, "cherry-pick", ["cherry-pick", "--no-commit", commit]);
  if (picked.code !== 0) {
    const listed = await slotRun(git, o, "diff", ["diff", "--name-only", "--diff-filter=U", "-z"]);
    const conflicts = listed.code === 0 ? [...new Set(splitNul(listed.stdout))] : [];
    await slotRun(git, o, "cherry-pick --abort", ["cherry-pick", "--abort"]);
    await slotMust(git, o, "reset", ["reset", "--hard", "--quiet", head]);
    return { kind: "conflict", commit, conflicts };
  }
  const files = splitNul(await slotMust(git, o, "diff", ["diff", "--cached", "--name-only", "-z", "--no-renames", head])).length;
  const body = await slotRun(git, o, "log", ["log", "-1", "--format=%B", commit]);
  const attempt = body.code === 0 ? (wipAttemptOf(body.stdout) ?? 0) : 0;
  return { kind: "restored", commit, attempt, files };
}

/** pdf2-1 (b): deletes `refs/heads/<ref>`; a missing ref is a no-op. Throws `E_GIT`. */
export async function deleteSlotRef(git: GitRunner, i: { cwd: string; ref: string; timeoutMs: number }): Promise<boolean> {
  const o: SlotCall = { cwd: i.cwd, timeoutMs: i.timeoutMs };
  const old = await refCommit(git, o, i.ref);
  if (old === null) return false;
  await slotMust(git, o, "update-ref -d", ["update-ref", "-d", "--no-deref", `refs/heads/${i.ref}`, old]);
  return true;
}

/** pdf2-1 (b): the branch names under `refs/heads/<prefix>` (`prefix` ends in "/"), without `refs/heads/`. Throws `E_GIT`. */
export async function listSlotRefs(git: GitRunner, i: { cwd: string; prefix: string; timeoutMs: number }): Promise<string[]> {
  const out = await slotMust(git, { cwd: i.cwd, timeoutMs: i.timeoutMs }, "for-each-ref", ["for-each-ref", "--format=%(refname)", `refs/heads/${i.prefix}`]);
  const names: string[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith(`refs/heads/${i.prefix}`)) names.push(line.slice("refs/heads/".length));
  }
  return names;
}

/** pdf2-1 (b): whether `refs/heads/<ref>` exists. Throws `E_GIT` when git cannot run. */
export async function slotRefExists(git: GitRunner, i: { cwd: string; ref: string; timeoutMs: number }): Promise<boolean> {
  return (await refCommit(git, { cwd: i.cwd, timeoutMs: i.timeoutMs }, i.ref)) !== null;
}

// ---------------------------------------------------------------------------------------------------------------
// §2.6 Operations
// ---------------------------------------------------------------------------------------------------------------

export interface GitOpsDeps {
  git: GitRunner; userGit: GitRunner; fs: FileSystem; planId: PlanId;
  toplevel: string; executorHome: string; timeoutMs?: number;
}
export type Conflict = { ok: false; conflicts: string[] };
export interface WorktreeEntry { path: string; head: string | null; /** Full ref, e.g. `refs/heads/x`. */ branch: string | null; /** Lock reason ("" for none given). */ locked: string | null }
export interface StatusEntry { xy: string; path: string; orig: string | null }

/**
 * The in-progress operations `checkoutDetach` quits before it checks out: the entries of the worktree's git directory that
 * show each one, and the command that ends it. `git status --porcelain` shows none of them.
 */
export const GIT_OPERATION_STATES: ReadonlyArray<{ readonly files: readonly string[]; readonly quit: readonly string[] }> = [
  { files: ["rebase-merge", "rebase-apply"], quit: ["rebase", "--quit"] },
  { files: ["CHERRY_PICK_HEAD", "sequencer"], quit: ["cherry-pick", "--quit"] },
  { files: ["REVERT_HEAD", "sequencer"], quit: ["revert", "--quit"] },
  { files: ["MERGE_HEAD"], quit: ["merge", "--quit"] },
];

export interface GitOps {
  readonly planId: PlanId;
  /** The git version as `major.minor.patch`; E_GIT if it is below MIN_GIT_VERSION. */
  version(): Promise<string>;
  /** `git check-ref-format refs/heads/<name>`, cached per name; E_INVALID_INPUT when invalid. */
  checkRefFormat(name: string): Promise<void>;
  /** Throws E_SLOT_BROKEN unless the slot's `.git` is a linked-worktree pointer into this repository (memo §2.2). */
  verifySlotPointers(slot: string): Promise<{ gitdir: string; common: string }>;
  // cwd = toplevel
  /** `worktree add --detach --lock --reason <lockReason> <path> <commit>`. */
  worktreeAdd(path: string, commit: string, lockReason: string): Promise<void>;
  /**
   * pre: lstat(path) is ENOENT (else E_GIT, never runs). Unlocks when locked with exactly `lockReason`, then
   * `worktree remove --force <path>` (drops the admin entry only). Never `worktree prune`. A path git does not list is a no-op.
   */
  worktreeRemove(path: string, lockReason: string): Promise<void>;
  worktreeList(): Promise<WorktreeEntry[]>;
  // cwd = slot, explicit --git-dir/--work-tree
  checkoutDetach(slot: string, commit: string): Promise<void>;
  /** `clean -q -ffdx -e <keep>...`: ignored files of the previous owner go too; only `keep` survives. */
  cleanTracked(slot: string, keep: readonly string[]): Promise<void>;
  /**
   * `checkout --force HEAD -- .`, `clean -q -ffdx -e <keep>...`, then nothing may remain to clean and `statusPorcelain` must
   * be empty (E_GIT listing the dirty paths otherwise). Tracked changes are reverted: 3.1 commits before it calls this.
   */
  cleanForChecks(slot: string, keep: readonly string[]): Promise<void>;
  /** The paths `clean -ffndx -e <keep>...` would remove (same vector as the real clean), "/"-separated, directories end in "/". */
  cleanPreview(slot: string, keep: readonly string[]): Promise<string[]>;
  /** `ls-files -z --cached` (index), optionally limited to literal pathspecs. */
  lsFiles(slot: string, pathspecs?: readonly string[]): Promise<string[]>;
  /** Index entries of mode 120000. */
  trackedLinks(slot: string): Promise<string[]>;
  statusPorcelain(slot: string): Promise<StatusEntry[]>;
  addAll(slot: string): Promise<void>;
  /** Validates `message` against COMMIT_SUBJECT_PATTERN; returns the new HEAD. */
  commit(slot: string, message: string): Promise<string>;
  /** `cwd` is the toplevel or a slot. */
  revParse(cwd: string, rev: string): Promise<string>;
  diffNames(cwd: string, from: string, to: string): Promise<string[]>;
  rebaseOnto(slot: string, onto: string, upstream: string, observation?: ServiceObservation): Promise<{ ok: true; head: string } | Conflict>;
  rebaseAbort(slot: string): Promise<void>;
  cherryPick(slot: string, commits: readonly string[]): Promise<{ ok: true; head: string } | Conflict>;
  revert(slot: string, commit: string, message: string): Promise<{ ok: true; head: string } | Conflict>;
  /** `lfsLeft` (#227): the LFS files the local restore after the merge left as pointer files there (absent: none). */
  mergeFfOnly(cwd: string, commit: string, observation?: ServiceObservation): Promise<{ ok: boolean; head: string; lfsLeft?: readonly LfsPointersLeft[] }>;
  isAncestor(a: string, b: string): Promise<boolean>;
  tag(name: string, commit: string): Promise<void>;
  deleteRefs(prefix: string): Promise<string[]>;
  /**
   * Compare-and-swap move of `refs/heads/<name>` (`update-ref --no-deref`); `expectedOld` is required, `null` meaning the
   * branch must not exist. Refuses a symbolic ref and a branch checked out in any worktree.
   */
  branchForce(name: string, commit: string, expectedOld: string | null, observation?: ServiceObservation): Promise<void>;
}

interface OpsContext { args: string[]; identity: CommitIdentity }
type ServiceObservation = import("./observations").ServiceObservation;
interface GitService {
  observation: ServiceObservation; stage: string; preparation: ReturnType<ServiceObservation["start"]>;
}
interface Call { op: string; args: readonly string[]; timeoutMs?: number; identity?: boolean; service?: GitService }

const LOCK_REASON_PATTERN = /^[\x20\x21\x23-\x5b\x5d-\x7e]{1,200}$/;

export function createGitOps(d: GitOpsDeps): GitOps {
  const planPrefix = planRefPrefix(d.planId);
  const timeoutMs = d.timeoutMs ?? GIT_OP_TIMEOUT_MS;
  const toplevel = d.toplevel;
  const gitHome = join(d.executorHome, "git");
  // #215: a regular file, not the former `no-hooks` directory (an old home keeps that one, unused).
  const hooksPath = join(gitHome, "hooks-off");
  const excludesFile = slotExcludesPath(d.executorHome);
  const refFormatCache = new Map<string, boolean>();
  let versionCache: string | undefined;
  let contextPromise: Promise<OpsContext> | undefined;
  let commonCache: string | undefined;

  // ---- context: hooks path, excludes file, identity and conversion snapshot ----

  async function ensureDir(p: string): Promise<void> {
    const st = await d.fs.lstat(p);
    if (st !== null) {
      if (st.kind !== "dir") throw new ExecutorError("E_GIT", "executor git directory is not a real directory", { path: p });
      return;
    }
    try { await d.fs.mkdir(p); } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
  }

  async function prepareFiles(): Promise<void> {
    await ensureDir(d.executorHome);
    await ensureDir(gitHome);
    if ((await d.fs.lstat(hooksPath)) === null) {
      try { await d.fs.writeText(hooksPath, "", { exclusive: true, fsync: true }); } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
    }
    await assertHooksOff();
    const existing = await d.fs.lstat(excludesFile);
    if (existing !== null && existing.kind !== "file") throw new ExecutorError("E_GIT", "slot excludes path is not a file", { path: excludesFile });
    if (existing === null || (await d.fs.readText(excludesFile)) !== SLOT_EXCLUDES_CONTENT) {
      await d.fs.writeText(excludesFile, SLOT_EXCLUDES_CONTENT, { fsync: true });
    }
  }

  function context(): Promise<OpsContext> {
    if (contextPromise !== undefined) return contextPromise;
    const pending = (async (): Promise<OpsContext> => {
      await prepareFiles();
      const { conversion, ...identity } = await readCommitIdentity(d.userGit, toplevel);
      return { args: executorGitArgs({ hooksPath, excludesFile, conversion }), identity };
    })();
    contextPromise = pending;
    pending.catch(() => { if (contextPromise === pending) contextPromise = undefined; });
    return pending;
  }

  // ---- running ----

  function gitService(observation: ServiceObservation | undefined, stage: string): GitService | undefined {
    return observation === undefined ? undefined : { observation, stage, preparation: observation.start("service-prep", "git-preparation") };
  }

  async function exec(op: string, cwd: string, args: readonly string[], limit: number, diagnostic?: GitService): Promise<ProcessResult> {
    let result: ProcessResult;
    diagnostic?.preparation?.end("completed");
    const service = diagnostic?.observation.execution(diagnostic.stage);
    try {
      result = await d.git.run(args, { cwd, timeoutMs: limit, maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
        ...(service === undefined ? {} : { service }) });
      service?.end(result.code === 0 && !result.truncated ? "pass" : "fail");
    } catch (error) {
      if (error instanceof ExecutorError) throw error;
      throw new ExecutorError("E_GIT", `git ${op} could not run: ${stripUrlUserinfo(errorText(error)).slice(0, 300)}`,
        { op, code: errorCode(error) ?? null, stderr: "" });
    } finally {
      service?.end("error");
      if (diagnostic !== undefined) diagnostic.preparation = diagnostic.observation.start("service-prep", "git-result");
    }
    if (result.truncated) throw new ExecutorError("E_GIT", `git ${op} output was truncated`, { op, code: result.code, stderr: "" });
    return result;
  }

  function identityArgs(x: OpsContext, wanted: boolean | undefined): string[] {
    return wanted === true ? commitIdentityArgs(x.identity) : [];
  }

  /**
   * The hooks path is re-checked before every call: an op could run a hook only if it were replaced by a directory. Not a link,
   * not a directory, zero bytes.
   */
  async function assertHooksOff(): Promise<void> {
    const st = await d.fs.lstat(hooksPath);
    if (st === null || st.kind !== "file" || st.size !== 0) throw new ExecutorError("E_GIT", "hooks path is not an empty regular file", { path: hooksPath });
  }

  /** cwd = toplevel. */
  async function inRepo(c: Call): Promise<ProcessResult> {
    const x = await context();
    await assertHooksOff();
    return exec(c.op, toplevel, [...x.args, ...identityArgs(x, c.identity), ...c.args], c.timeoutMs ?? timeoutMs, c.service);
  }

  /** cwd = slot, after the pointer check, with explicit --git-dir/--work-tree. */
  async function inSlot(slot: string, c: Call): Promise<ProcessResult> {
    const { gitdir } = await verifySlotPointers(slot);
    const x = await context();
    await assertHooksOff();
    const scope = [`--git-dir=${gitdir}`, `--work-tree=${slot}`];
    return exec(c.op, slot, [...x.args, ...identityArgs(x, c.identity), ...scope, ...c.args], c.timeoutMs ?? timeoutMs, c.service);
  }

  /** The toplevel itself, otherwise a slot. */
  function inDir(cwd: string, c: Call): Promise<ProcessResult> {
    return foldCase(resolve(cwd)) === foldCase(resolve(toplevel)) ? inRepo(c) : inSlot(cwd, c);
  }

  async function ok(result: Promise<ProcessResult>, op: string): Promise<ProcessResult> {
    const r = await result;
    if (r.code !== 0) throw gitFailure(op, r);
    return r;
  }

  // ---- version and ref names ----

  async function version(): Promise<string> {
    if (versionCache !== undefined) return versionCache;
    const r = await ok(exec("version", toplevel, ["--version"], timeoutMs), "version");
    const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(r.stdout);
    if (m === null) throw new ExecutorError("E_GIT", "cannot parse the git version", { op: "version", code: r.code, stderr: "" });
    const found = [Number(m[1]), Number(m[2]), Number(m[3] ?? "0")];
    const text = found.join(".");
    for (let n = 0; n < MIN_GIT_VERSION.length; n++) {
      const have = found[n] ?? 0;
      const need = MIN_GIT_VERSION[n] ?? 0;
      if (have > need) break;
      if (have < need) throw new ExecutorError("E_GIT", `git ${text} is older than the required ${MIN_GIT_VERSION.join(".")}`, { op: "version", code: 0, stderr: text });
    }
    versionCache = text;
    return text;
  }

  async function checkRefFormat(name: string): Promise<void> {
    const known = refFormatCache.get(name);
    if (known === true) return;
    if (known === false) throw invalid("invalid ref name", { name: name.slice(0, 120) });
    const wellFormed = typeof name === "string" && name !== "" && name.length <= 250 && !name.startsWith("-") && !/[\u0000-\u001f\u007f]/.test(name);
    if (!wellFormed) { refFormatCache.set(String(name), false); throw invalid("invalid ref name", { name: String(name).slice(0, 120) }); }
    const r = await exec("check-ref-format", toplevel, [...hardeningArgs(), "check-ref-format", `refs/heads/${name}`], timeoutMs);
    if (r.code === 0) { refFormatCache.set(name, true); return; }
    if (r.code === 1) { refFormatCache.set(name, false); throw invalid("invalid ref name", { name: name.slice(0, 120) }); }
    throw gitFailure("check-ref-format", r);
  }

  async function planRef(name: string, what: string): Promise<string> {
    if (typeof name !== "string" || !name.startsWith(planPrefix) || name.length === planPrefix.length) {
      throw invalid(`${what} must be under ${planPrefix}`, { name: String(name).slice(0, 120) });
    }
    await checkRefFormat(name);
    return name;
  }

  // ---- slot pointers (memo §2.2) ----

  async function samePath(a: string, b: string): Promise<boolean> {
    if (foldCase(resolve(a)) === foldCase(resolve(b))) return true;
    try {
      return foldCase(await d.fs.realpath(a)) === foldCase(await d.fs.realpath(b));
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  }

  function repoCommonDir(): string {
    if (commonCache !== undefined) return commonCache;
    let pointers;
    try { pointers = gitPointers(toplevel); } catch (error) {
      throw new ExecutorError("E_GIT", `cannot read the repository pointers: ${errorText(error)}`, { toplevel });
    }
    if (pointers === undefined) throw new ExecutorError("E_GIT", "the toplevel is not a git checkout", { toplevel });
    commonCache = pointers.common;
    return pointers.common;
  }

  async function verifySlotPointers(slot: string): Promise<{ gitdir: string; common: string }> {
    if (typeof slot !== "string" || !isAbsolute(slot)) throw invalid("slot path must be absolute", { slot: String(slot).slice(0, 200) });
    const broken = (why: string) => new ExecutorError("E_SLOT_BROKEN", `slot ${slot}: ${why}`, { slot, why });
    const slotStat = await d.fs.lstat(slot);
    if (slotStat === null) throw broken("the slot directory does not exist");
    if (slotStat.kind !== "dir") throw broken(`the slot is not a real directory (${slotStat.kind})`);
    try {
      // The slot itself must not be a link: its real path is its parent's real path plus its own name.
      const parentReal = await d.fs.realpath(dirname(slot));
      if (foldCase(await d.fs.realpath(slot)) !== foldCase(join(parentReal, basename(slot)))) throw broken("the slot resolves through a link");
    } catch (error) {
      if (error instanceof ExecutorError) throw error;
      throw broken(`cannot resolve the slot (${errorText(error)})`);
    }
    let pointers;
    try { pointers = gitPointers(slot); } catch (error) { throw broken(errorText(error)); }
    if (pointers === undefined) throw broken(".git is missing or names no git directory");
    if (!pointers.file) throw broken(".git is not a regular file");
    if (!pointers.linked) throw broken(".git does not name a linked worktree");
    const common = repoCommonDir();
    if (!(await samePath(pointers.common, common))) throw broken("its common directory is not the repository's");
    if (!(await samePath(dirname(pointers.gitdir), join(common, "worktrees"))) || basename(pointers.gitdir) === "") {
      throw broken("its git directory is not under <common>/worktrees");
    }
    let back: string;
    try { back = await d.fs.readText(join(pointers.gitdir, "gitdir")); } catch (error) {
      throw broken(`cannot read the worktree back-pointer (${errorText(error)})`);
    }
    const target = (back.split(/\r?\n/, 1)[0] ?? "").trim();
    if (target === "" || back.length > 4096 || isNetworkOrDevicePath(target)) throw broken("its back-pointer is unusable");
    // Lexical on purpose: a realpath would follow a link planted at the slot's `.git` or at the back-pointer's target.
    if (foldCase(resolve(pointers.gitdir, target)) !== foldCase(resolve(join(slot, ".git")))) throw broken("its back-pointer does not return to the slot");
    return { gitdir: pointers.gitdir, common };
  }

  // ---- worktrees ----

  async function worktreeList(): Promise<WorktreeEntry[]> {
    const r = await ok(inRepo({ op: "worktree list", args: ["worktree", "list", "--porcelain"] }), "worktree list");
    const entries: WorktreeEntry[] = [];
    let current: WorktreeEntry | undefined;
    for (const raw of r.stdout.split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (line.startsWith("worktree ")) {
        current = { path: resolve(line.slice("worktree ".length)), head: null, branch: null, locked: null };
        entries.push(current);
      } else if (current === undefined) continue;
      else if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
      else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length);
      else if (line === "locked") current.locked = "";
      else if (line.startsWith("locked ")) current.locked = line.slice("locked ".length);
    }
    return entries;
  }

  function requireLockReason(reason: string): string {
    if (typeof reason !== "string" || !LOCK_REASON_PATTERN.test(reason)) throw invalid("invalid worktree lock reason", { reason: String(reason).slice(0, 80) });
    return reason;
  }

  async function worktreeAdd(path: string, commit: string, lockReason: string): Promise<void> {
    if (typeof path !== "string" || !isAbsolute(path)) throw invalid("worktree path must be absolute", { path: String(path).slice(0, 200) });
    requireCommit(commit, "commit");
    requireLockReason(lockReason);
    await version();
    await ok(inRepo({
      op: "worktree add", timeoutMs: GIT_WORKTREE_ADD_TIMEOUT_MS, identity: true,
      args: ["worktree", "add", "--detach", "--lock", "--reason", lockReason, path, commit],
    }), "worktree add");
    // #208: the new work tree's local LFS objects, restored through its explicit --git-dir/--work-tree (as inSlot), never
    // repository discovery. A slot whose pointers do not verify is left to the checks that report it, with one warning.
    if (d.git.restoreLocalLfs === undefined) return;
    let gitdir: string;
    try { ({ gitdir } = await verifySlotPointers(path)); } catch (error) {
      warnOnce(`local LFS restore in ${path}: skipped, its git pointers do not verify (${stripUrlUserinfo(errorText(error)).slice(0, 300)}); `
        + "its LFS files stay pointer files (`git lfs checkout` there restores them)");
      return;
    }
    const x = await context();
    await assertHooksOff();
    await d.git.restoreLocalLfs([...x.args, `--git-dir=${gitdir}`, `--work-tree=${path}`], path, { timeoutMs: GIT_WORKTREE_ADD_TIMEOUT_MS });
  }

  async function worktreeRemove(path: string, lockReason: string): Promise<void> {
    if (typeof path !== "string" || !isAbsolute(path)) throw invalid("worktree path must be absolute", { path: String(path).slice(0, 200) });
    requireLockReason(lockReason);
    if ((await d.fs.lstat(path)) !== null) {
      throw new ExecutorError("E_GIT", "worktree directory still exists; remove it before dropping the worktree entry", { op: "worktree remove", path });
    }
    const entry = (await worktreeList()).find(w => foldCase(w.path) === foldCase(resolve(path)));
    if (entry === undefined) return;
    if (entry.locked !== null) {
      if (entry.locked !== lockReason) {
        throw new ExecutorError("E_GIT", "worktree is locked by someone else", { op: "worktree remove", path, reason: entry.locked.slice(0, 200) });
      }
      await ok(inRepo({ op: "worktree unlock", args: ["worktree", "unlock", path] }), "worktree unlock");
    }
    await ok(inRepo({ op: "worktree remove", args: ["worktree", "remove", "--force", path] }), "worktree remove");
  }

  // ---- working tree ----

  async function exists(p: string): Promise<boolean> {
    return (await d.fs.lstat(p)) !== null;
  }

  async function checkoutDetach(slot: string, commit: string): Promise<void> {
    requireCommit(commit, "commit");
    const { gitdir } = await verifySlotPointers(slot);
    for (const state of GIT_OPERATION_STATES) {
      let present = false;
      for (const file of state.files) present = present || await exists(join(gitdir, file));
      if (present) await ok(inSlot(slot, { op: state.quit.join(" "), args: [...state.quit] }), state.quit.join(" "));
    }
    await ok(inSlot(slot, { op: "checkout", identity: true, args: ["checkout", "--detach", "--force", commit, "--"] }), "checkout");
  }

  function cleanExcludes(keep: readonly string[]): string[] {
    const excludes: string[] = [];
    for (const k of keep) {
      if (typeof k !== "string" || k === "" || k.length > 400 || /[\u0000-\u001f\u007f]/.test(k)) throw invalid("invalid clean exclusion", { keep: String(k).slice(0, 80) });
      excludes.push("-e", k);
    }
    return excludes;
  }

  /** Reads one git C-quoted path (`"a\tb"`, octal escapes are UTF-8 bytes) or returns the text unchanged. */
  function unquoteGitPath(text: string): string {
    if (text.length < 2 || !text.startsWith("\"") || !text.endsWith("\"")) return text;
    const bytes: number[] = [];
    const body = text.slice(1, -1);
    const simple: Readonly<Record<string, number>> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, "\"": 34 };
    for (let n = 0; n < body.length; n++) {
      const c = body.charAt(n);
      if (c !== "\\") { bytes.push(...Buffer.from(c, "utf8")); continue; }
      const next = body.charAt(n + 1);
      const octal = /^[0-3][0-7]{2}$/.exec(body.slice(n + 1, n + 4));
      if (octal !== null) { bytes.push(parseInt(octal[0], 8)); n += 3; continue; }
      const code = simple[next];
      if (code === undefined) { bytes.push(92); continue; }
      bytes.push(code);
      n += 1;
    }
    return Buffer.from(bytes).toString("utf8");
  }

  /**
   * The paths `git clean -ffndx -e <keep>` would delete, relative to the slot with "/" separators (a directory ends in "/").
   * The same argument vector as the real clean (`cleanTracked`, `cleanForChecks`), so the caller can sweep exactly what git deletes.
   */
  async function cleanPreview(slot: string, keep: readonly string[]): Promise<string[]> {
    const r = await ok(inSlot(slot, { op: "clean -n", args: ["-c", "core.quotePath=false", "clean", "-ffndx", ...cleanExcludes(keep)] }), "clean -n");
    const out: string[] = [];
    for (const raw of r.stdout.split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (line === "") continue;
      const prefix = line.startsWith("Would remove ") ? "Would remove " : line.startsWith("Would skip repository ") ? "Would skip repository " : null;
      if (prefix === null) throw new ExecutorError("E_GIT", "unparseable git clean preview line", { op: "clean -n", code: 0, stderr: line.slice(0, 200) });
      out.push(unquoteGitPath(line.slice(prefix.length)));
    }
    return out;
  }

  /** Reset-time clean: `-x` so ignored files of the previous owner do not carry over; only `keep` survives. */
  async function cleanTracked(slot: string, keep: readonly string[]): Promise<void> {
    await ok(inSlot(slot, { op: "clean", args: ["clean", "-q", "-ffdx", ...cleanExcludes(keep)] }), "clean");
  }

  /**
   * Before the clean: `checkout --force HEAD -- .` restores every tracked file the agent changed or deleted (the 3.1 task
   * runner commits before it calls this, so nothing worth keeping is reverted). After it the status must be empty.
   */
  async function cleanForChecks(slot: string, keep: readonly string[]): Promise<void> {
    const excludes = cleanExcludes(keep);
    await ok(inSlot(slot, { op: "checkout", identity: true, args: ["checkout", "--force", "HEAD", "--", "."] }), "checkout");
    await ok(inSlot(slot, { op: "clean", args: ["clean", "-q", "-ffdx", ...excludes] }), "clean");
    const left = await ok(inSlot(slot, { op: "clean -n", args: ["clean", "-ffndx", ...excludes] }), "clean -n");
    if (left.stdout.trim() !== "") {
      throw new ExecutorError("E_GIT", "files remain after clean", { op: "clean -n", code: 0, stderr: tailBytes(left.stdout, GIT_STDERR_TAIL_BYTES) });
    }
    const dirty = await statusPorcelain(slot);
    if (dirty.length !== 0) {
      throw new ExecutorError("E_GIT", `${dirty.length} path(s) still differ from HEAD after the clean`, {
        op: "status", code: 0, stderr: dirty.slice(0, 20).map(e => `${e.xy} ${e.path}`).join("\n").slice(0, GIT_STDERR_TAIL_BYTES),
      });
    }
  }

  /** The tracked paths of the index (pathspec-limited with `pathspecs`, matched literally), "/"-separated. */
  async function lsFiles(slot: string, pathspecs: readonly string[] = []): Promise<string[]> {
    for (const p of pathspecs) if (typeof p !== "string" || p === "" || /[\u0000-\u001f\u007f]/.test(p)) throw invalid("invalid pathspec", { pathspec: String(p).slice(0, 80) });
    const r = await ok(inSlot(slot, {
      op: "ls-files", args: ["ls-files", "-z", "--cached", "--full-name", ...(pathspecs.length === 0 ? [] : ["--", ...pathspecs.map(p => `:(literal)${p}`)])],
    }), "ls-files");
    return splitNul(r.stdout);
  }

  /** The tracked paths whose index mode is 120000 (symlinks): the only links a sweep must leave in place. */
  async function trackedLinks(slot: string): Promise<string[]> {
    const r = await ok(inSlot(slot, { op: "ls-files -s", args: ["ls-files", "-s", "-z", "--full-name"] }), "ls-files -s");
    const out: string[] = [];
    for (const entry of splitNul(r.stdout)) {
      const tab = entry.indexOf("\t");
      if (tab > 0 && entry.startsWith("120000 ")) out.push(entry.slice(tab + 1));
    }
    return out;
  }

  async function statusPorcelain(slot: string): Promise<StatusEntry[]> {
    const r = await ok(inSlot(slot, {
      op: "status", args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"],
    }), "status");
    const parts = r.stdout.split("\0");
    const out: StatusEntry[] = [];
    for (let n = 0; n < parts.length; n++) {
      const entry = parts[n] ?? "";
      if (entry === "") continue;
      if (entry.length < 4 || entry.charAt(2) !== " ") throw new ExecutorError("E_GIT", "unparseable git status entry", { op: "status", code: 0, stderr: "" });
      const xy = entry.slice(0, 2);
      const renamed = xy.includes("R") || xy.includes("C");
      out.push({ xy, path: entry.slice(3), orig: renamed ? (parts[++n] ?? null) : null });
    }
    return out;
  }

  // ---- commits ----

  async function addAll(slot: string): Promise<void> {
    await ok(inSlot(slot, { op: "add", args: ["add", "--all"] }), "add");
  }

  function requireMessage(message: string): string {
    if (typeof message !== "string" || !COMMIT_SUBJECT_PATTERN.test(message)) throw invalid("commit message does not match the executor pattern", { message: String(message).slice(0, 200) });
    return message;
  }

  function commitArgs(message: string): string[] {
    return ["commit", "--no-verify", "--no-gpg-sign", "--cleanup=verbatim", "-m", message];
  }

  async function revParse(cwd: string, rev: string): Promise<string> {
    if (typeof rev !== "string" || rev === "" || rev.length > 300 || /[\u0000-\u001f\u007f]/.test(rev)) throw invalid("invalid revision", { rev: String(rev).slice(0, 120) });
    const r = await ok(inDir(cwd, { op: "rev-parse", args: ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`] }), "rev-parse");
    const oid = r.stdout.trim();
    if (!GIT_ID_PATTERN.test(oid)) throw new ExecutorError("E_GIT", "rev-parse did not print an object id", { op: "rev-parse", code: r.code, stderr: "" });
    return oid;
  }

  async function commit(slot: string, message: string): Promise<string> {
    requireMessage(message);
    await ok(inSlot(slot, { op: "commit", identity: true, args: commitArgs(message) }), "commit");
    return revParse(slot, "HEAD");
  }

  async function diffNames(cwd: string, from: string, to: string): Promise<string[]> {
    requireCommit(from, "from");
    requireCommit(to, "to");
    const r = await ok(inDir(cwd, { op: "diff", args: ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", from, to, "--"] }), "diff");
    return splitNul(r.stdout);
  }

  /** After a failed cherry-pick/revert: read the conflicted paths, abort, and report them. */
  async function conflictOutcome(op: string, slot: string, failed: ProcessResult, abort: readonly string[], resetFallback: boolean): Promise<Conflict> {
    const listed = await ok(inSlot(slot, { op: `${op} conflicts`, args: ["diff", "--name-only", "--diff-filter=U", "-z"] }), `${op} conflicts`);
    const conflicts = [...new Set(splitNul(listed.stdout))];
    const aborted = await inSlot(slot, { op: `${op} --abort`, args: abort });
    if (aborted.code !== 0) {
      if (!resetFallback) throw gitFailure(`${op} --abort`, aborted);
      await ok(inSlot(slot, { op: "reset", args: ["reset", "--hard", "--quiet", "HEAD"] }), "reset");
    }
    if (conflicts.length === 0) throw gitFailure(op, failed);
    return { ok: false, conflicts };
  }

  async function rebaseOnto(slot: string, onto: string, upstream: string, observation?: ServiceObservation): Promise<{ ok: true; head: string } | Conflict> {
    const diagnostic = gitService(observation, "rebase");
    try {
      requireCommit(onto, "onto");
      requireCommit(upstream, "upstream");
      const r = await inSlot(slot, { op: "rebase", identity: true, args: ["rebase", "--onto", onto, upstream], service: diagnostic });
      if (r.code === 0) return { ok: true, head: await revParse(slot, "HEAD") };
      const failed = gitFailure("rebase", r);
      let conflicts: string[] = [];
      try {
        // Git can refuse before starting a rebase. An abort then only masks the initiating failure.
        if (await rebaseInProgress(slot)) {
          const listed = await ok(inSlot(slot, { op: "rebase conflicts", args: ["diff", "--name-only", "--diff-filter=U", "-z"] }), "rebase conflicts");
          conflicts = [...new Set(splitNul(listed.stdout))];
          await rebaseAbort(slot);
        }
      } catch (cleanup) {
        throw new ExecutorError(cleanup instanceof ExecutorError ? cleanup.code : "E_GIT",
          `${failed.message}; rebase cleanup failed: ${tailBytes(stripUrlUserinfo(errorText(cleanup)), GIT_STDERR_TAIL_BYTES)}`,
          { original: failed.detail, cleanup: cleanup instanceof ExecutorError ? cleanup.detail : null });
      }
      if (conflicts.length === 0) throw failed;
      return { ok: false, conflicts };
    } catch (error) { diagnostic?.preparation?.end("error"); throw error; }
    finally { diagnostic?.preparation?.end("completed"); }
  }

  async function rebaseInProgress(slot: string): Promise<boolean> {
    const { gitdir } = await verifySlotPointers(slot);
    return await exists(join(gitdir, "rebase-merge")) || await exists(join(gitdir, "rebase-apply"));
  }

  async function rebaseAbort(slot: string): Promise<void> {
    if (!(await rebaseInProgress(slot))) return;
    await ok(inSlot(slot, { op: "rebase --abort", args: ["rebase", "--abort"] }), "rebase --abort");
  }

  async function cherryPick(slot: string, commits: readonly string[]): Promise<{ ok: true; head: string } | Conflict> {
    if (commits.length === 0) throw invalid("no commits to cherry-pick");
    for (const c of commits) requireCommit(c, "commit");
    const r = await inSlot(slot, { op: "cherry-pick", identity: true, args: ["cherry-pick", "--no-edit", ...commits] });
    if (r.code === 0) return { ok: true, head: await revParse(slot, "HEAD") };
    return conflictOutcome("cherry-pick", slot, r, ["cherry-pick", "--abort"], false);
  }

  async function revert(slot: string, commitId: string, message: string): Promise<{ ok: true; head: string } | Conflict> {
    requireCommit(commitId, "commit");
    requireMessage(message);
    const r = await inSlot(slot, { op: "revert", identity: true, args: ["revert", "--no-commit", commitId] });
    if (r.code !== 0) return conflictOutcome("revert", slot, r, ["revert", "--abort"], true);
    await ok(inSlot(slot, { op: "commit", identity: true, args: commitArgs(message) }), "commit");
    return { ok: true, head: await revParse(slot, "HEAD") };
  }

  async function isAncestor(a: string, b: string): Promise<boolean> {
    requireCommit(a, "a");
    requireCommit(b, "b");
    const r = await inRepo({ op: "merge-base", args: ["merge-base", "--is-ancestor", a, b] });
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw gitFailure("merge-base", r);
  }

  async function mergeFfOnly(cwd: string, commitId: string, observation?: ServiceObservation):
    Promise<{ ok: boolean; head: string; lfsLeft?: readonly LfsPointersLeft[] }> {
    const diagnostic = gitService(observation, "merge");
    try {
      requireCommit(commitId, "commit");
      const before = await revParse(cwd, "HEAD");
      if (!(await isAncestor(before, commitId))) return { ok: false, head: before };
      const merged = await ok(inDir(cwd, { op: "merge", identity: true, args: ["merge", "--ff-only", "--no-edit", commitId], service: diagnostic }), "merge");
      const head = await revParse(cwd, "HEAD");
      return merged.lfsLeft === undefined ? { ok: true, head } : { ok: true, head, lfsLeft: merged.lfsLeft };
    } catch (error) { diagnostic?.preparation?.end("error"); throw error; }
    finally { diagnostic?.preparation?.end("completed"); }
  }

  // ---- refs ----

  async function tag(name: string, commitId: string): Promise<void> {
    requireCommit(commitId, "commit");
    await planRef(name, "tag name");
    await ok(inRepo({ op: "tag", identity: true, args: ["tag", name, commitId] }), "tag");
  }

  async function deleteRefs(prefix: string): Promise<string[]> {
    if (typeof prefix !== "string" || !prefix.startsWith(planPrefix) || !prefix.endsWith("/")) {
      throw invalid(`prefix must be ${planPrefix} or a deeper "/"-terminated prefix of it`, { prefix: String(prefix).slice(0, 120) });
    }
    if (prefix.slice(0, -1).split("/").some(segment => segment === "" || segment.includes(".."))) {
      throw invalid("prefix has an empty or '..' segment", { prefix: prefix.slice(0, 120) });
    }
    await checkRefFormat(`${prefix}x`);
    const listed = await ok(inRepo({
      op: "for-each-ref",
      args: ["for-each-ref", "--format=%(refname)%00%(objectname)", `refs/heads/${prefix}`, `refs/tags/${prefix}`],
    }), "for-each-ref");
    const found: Array<{ ref: string; oid: string }> = [];
    for (const line of listed.stdout.split("\n")) {
      if (line === "") continue;
      const [ref = "", oid = ""] = line.replace(/\r$/, "").split("\0");
      const under = ref.startsWith(`refs/heads/${prefix}`) || ref.startsWith(`refs/tags/${prefix}`);
      if (!under || !GIT_ID_PATTERN.test(oid)) continue;
      found.push({ ref, oid });
    }
    const checkedOut = new Set((await worktreeList()).map(w => w.branch).filter((b): b is string => b !== null));
    const deleted: string[] = [];
    for (const { ref, oid } of found) {
      if (checkedOut.has(ref)) continue;
      await ok(inRepo({ op: "update-ref -d", identity: true, args: ["update-ref", "-d", "--no-deref", ref, oid] }), "update-ref -d");
      deleted.push(ref);
    }
    return deleted;
  }

  async function branchForce(name: string, commitId: string, expectedOld: string | null, observation?: ServiceObservation): Promise<void> {
    const diagnostic = gitService(observation, "cas");
    try {
      requireCommit(commitId, "commit");
      await planRef(name, "branch name");
      if (expectedOld !== null && (typeof expectedOld !== "string" || expectedOld === "")) throw invalid("expectedOld is required: a full object id, or null for a branch that must not exist");
      const old = expectedOld === null ? "0".repeat(commitId.length) : requireCommit(expectedOld, "expectedOld");
      const ref = `refs/heads/${name}`;
      if ((await worktreeList()).some(w => w.branch === ref)) {
        throw new ExecutorError("E_GIT", "branch is checked out in a worktree", { op: "update-ref", code: null, stderr: name.slice(0, 200) });
      }
      const symbolic = await inRepo({ op: "symbolic-ref", args: ["symbolic-ref", "-q", ref] });
      if (symbolic.code === 0) throw new ExecutorError("E_GIT", "branch is a symbolic ref", { op: "symbolic-ref", code: 0, stderr: name.slice(0, 200) });
      if (symbolic.code !== 1) throw gitFailure("symbolic-ref", symbolic);
      await ok(inRepo({ op: "update-ref", identity: true, args: ["update-ref", "--no-deref", ref, commitId, old], service: diagnostic }), "update-ref");
    } catch (error) { diagnostic?.preparation?.end("error"); throw error; }
    finally { diagnostic?.preparation?.end("completed"); }
  }

  return {
    planId: d.planId, version, checkRefFormat, verifySlotPointers, worktreeAdd, worktreeRemove, worktreeList,
    checkoutDetach, cleanTracked, cleanForChecks, cleanPreview, lsFiles, trackedLinks, statusPorcelain, addAll, commit, revParse, diffNames,
    rebaseOnto, rebaseAbort, cherryPick, revert, mergeFfOnly, isAncestor, tag, deleteRefs, branchForce,
  };
}
