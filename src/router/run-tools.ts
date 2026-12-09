/**
 * `router_run`: the structured run tool of roles mode (plan P1.3, #84). It runs one
 * allowlisted entry in the dispatch's work root and reports the exit code; it is the
 * only exec-class action a role is ever granted (§2.2).
 *
 * Trust model (T1.3.2).
 * - The tool never spawns a shell itself: every spawn is `shell: false` with a fixed
 *   argv (`spawnBounded`), and a caller only picks an entry name, plus arguments when
 *   the entry declares them (each one allowlisted and confined to the work root, never
 *   interpreted by the tool).
 * - npm script bodies (`package.json` `scripts`, including the `pre<name>`/`post<name>`
 *   hooks npm runs with them) are TRUSTED REPOSITORY CONTENT, executed by npm's script
 *   shell exactly as `npm run <name>` would. The tool pins WHICH npm, node and shell run
 *   them (none may come from the repository or the plugin's checkout, #77 G4) and the
 *   npm settings that would change that: `--script-shell`, `--node-options=`,
 *   `--workspaces=false`, `--update-notifier=false`, `--logs-max=0` and `--userconfig`
 *   on the command line outrank every npmrc file and the environment. `--globalconfig`
 *   does NOT: npm keeps the command-line value in its default layer, so any npmrc that
 *   sets `globalconfig` wins over it (QA-P13-3-3). A work-root `.npmrc` is therefore
 *   refused when it selects workspaces (`workspace`, `workspaces`,
 *   `include-workspace-root`: npm would run another package's scripts) or moves npm's
 *   config files (`globalconfig`, `userconfig`, `prefix`: a repository file could then
 *   select a workspace unchecked). The user's own `~/.npmrc` may still set
 *   `globalconfig`; that file is user-owned, outside every work root. Other repository
 *   `.npmrc` settings (cache, registry, …) still apply to npm itself. The tool does not
 *   and cannot make a script safe.
 * - Because an edit can change what a script does, a grant holding both write and exec
 *   is floored at medium/heavy by the §2.3 floor table: write + exec is as strong as
 *   running code the agent wrote.
 *
 * Authority (S11, P-10, P-12, I9). No `evaluate` hook fires for plugin tools, so the tool
 * checks its own authority: the session must be bound to a work root (resolver injected
 * by P2.1), and `cwd` must name that root after canonicalisation. With the `worktrees`
 * dependency (always set in OpenCode v2 roles mode) `cwd` may instead be the top level of
 * another LINKED worktree of the same repository ({@link authorizeRunCwd}: same common git
 * directory; never the main checkout, another repository, the work root's own tree, a locked
 * worktree, the orchestrator's checkout or another dispatch's work root; and only one a
 * dispatch's `root=` could bind); the run then uses that worktree's own package.json and
 * `.npmrc`, and the dispatch's work root is guarded like the sibling itself. The tool never reads
 * `context.directory`, `context.worktree` or the session location: under the v2 bridge
 * they name the main checkout, not a sibling worktree.
 *
 * Residual risks (documented, not defended; QA-P13-1-12):
 * - The work root itself may be replaced (a junction or symlink swapped in) between the
 *   check and the spawn; the agent only writes inside the root, not its parent.
 * - POSIX: the run's process group is killed when the call settles, but a process that
 *   left the group (`setsid`, a double fork into a new session) escapes it.
 * - win32: there is no process tree once the parent has exited, so a background process
 *   a script started and left running survives a normal exit (the tree kill only reaches
 *   the tree while the parent lives, i.e. on timeout or abort).
 * - win32 cmd.exe searches the current directory before PATH; the run sets
 *   `NoDefaultCurrentDirectoryInExePath=1`, which cmd.exe honours, but a script can unset it.
 * - npm puts `node_modules/.bin` of the work root on PATH for scripts (npm's behaviour,
 *   repository content by the trust model above); the inherited PATH is stripped of
 *   relative entries and entries inside the guarded directories.
 * - Credential redaction of the output is best effort (URL userinfo and credential-like
 *   query parameters), not a secret scanner; credential-like environment variables are
 *   not passed to the run.
 * - Agents and credential stores stay reachable (QA-P13-2-6): the ssh-agent socket
 *   (SSH_AUTH_SOCK), git credential helpers and the OS keychain, cloud CLI caches under
 *   the home directory (~/.aws, ~/.config/gcloud, ~/.azure, ~/.docker/config.json, …),
 *   and environment variables whose values carry credentials under other names (for
 *   example a URL with userinfo). A script can use them as the user can.
 * - Argument confinement is lexical (QA-P13-2-1): a caller argument never names an
 *   absolute, drive, UNC or URL path or a `..` segment, but a symlink or junction inside
 *   the work root, and the contents of an `@response` file, are repository content.
 */
import { lstatSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { tool } from "@opencode-ai/plugin";
import { applySlotEnv, slotEnvFor, type SlotBin, type SlotEnv } from "../executor/slots/env";
import type { RunConfig } from "./roles";
import {
  canonicalArgs, dedupeAnswer, forgetAnswer, forgetToolAnswers, FORCE_ARG_DESCRIPTION, RUN_UNCHANGED_NOTE, withoutRunDuration, type AnswerKey,
} from "./answer-dedup";
import {
  checkWorkRootAnswer, dropPartialCredential, envLookup, errorMessage, firstOutside, gitPointers, isFullPath, isNetworkOrDevicePath,
  readBoundedRegularFile as readBounded, realFileOrUndefined, repositoryIdentity, spawnBounded, stripUrlUserinfo, workRootGuards,
  type BoundedLabel, type BoundedResult, type GitPointers, type WorkRootAnswer,
} from "./git-tools";
import {
  newRunReportPath, parseVitestReport, renderFailureSummary, renderSummaryUnavailable, REPORTER_OPTION_RE, RUN_REPORT_MAX_BYTES, runReportPathAllowed,
  vitestScriptRefusal,
} from "./run-summary";

export { isFullPath } from "./git-tools";
export type { WorkRootAnswer } from "./git-tools";

export const RUN_TOOL_NAME = "router_run";
/** Every caller argument must match this allowlist (no spaces, quotes or shell metacharacters on any platform). */
export const RUN_ARG_RE = /^[A-Za-z0-9_./:=@+-]{1,200}$/;
/** An entry name: never option-like (it is an npm argv element). */
export const RUN_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:@+-]{0,199}$/;
export const RUN_MAX_ARGS = 50;
/**
 * Output bound (raw bytes): the first RUN_HEAD_BYTES and the last RUN_TAIL_BYTES of
 * stdout+stderr in arrival order, plus the last RUN_STDERR_TAIL_BYTES of stderr on their
 * own when the output was cut and they are not already shown. stdout and stderr are
 * separate pipes without a relative order, so a script's final stderr lines (a test
 * runner's failure summary) can arrive before the last stdout bytes and fall out of the
 * merged tail; the stderr tail keeps them.
 */
export const RUN_OUTPUT_BYTES = 64 * 1024;
export const RUN_HEAD_BYTES = 16 * 1024;
export const RUN_STDERR_TAIL_BYTES = 8 * 1024;
export const RUN_TAIL_BYTES = RUN_OUTPUT_BYTES - RUN_HEAD_BYTES - RUN_STDERR_TAIL_BYTES;
/**
 * Bound of the rendered text in UTF-8 bytes (QA-P13-1-13): invalid UTF-8 decodes to
 * U+FFFD (3 bytes per invalid byte), so the decoded text is capped again.
 */
export const RUN_RENDERED_MAX_BYTES = RUN_OUTPUT_BYTES + 1024;
export const DEFAULT_RUN_TIMEOUT_MS = 600_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_CONFIG_FILE_BYTES = 4 * 1024 * 1024;
const RUN_LABEL: BoundedLabel = { message: "router_run", tag: "router_run", program: "the run" };
/** Who stops a run: the only abort `router_run` honours is the host's, through the tool call's signal (`context.abort`). */
const RUN_ABORTED_BY_HOST = "aborted by OpenCode";
const RUN_ABORT_SOURCE = "the tool call's abort signal: the turn was interrupted or the call cancelled";
/** Whether the call's signal is aborted at this moment (read afresh: it can change across an await). */
function abortedNow(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
/** The answer of a call whose signal was aborted before the spawn (spawnBounded refuses it): nothing ran. */
export const RUN_ABORTED_BEFORE_START = `${RUN_ABORTED_BY_HOST} (${RUN_ABORT_SOURCE}) before the command started; nothing ran`;
/** Bun's temporary node directory (`bun run` puts a node link to bun first on PATH; see verify/runner.ts F.1). */
const BUN_NODE_DIR_RE = /^bun-node-[0-9a-f]+$/i;
/** Command executables refused outright: a shell (or `env`) would make the fixed argv a script. */
const SHELL_RE = /^(cmd|command|powershell|pwsh|sh|bash|dash|zsh|ksh|mksh|ash|csh|tcsh|fish|busybox|toybox|wsl|wscript|cscript|mshta|env)$/i;
/** Package-manager front ends that read repository config (`.npmrc` `script-shell`, `node-options`) themselves. */
const SHIM_RE = /^(npx|pnpm|pnpx|yarn|yarnpkg|corepack|bun|bunx)$/i;
/** npm commands a `commands` entry may run: script runners only (never `exec`, `install`, …). Exact names. */
export const NPM_RUN_COMMANDS: ReadonlySet<string> = new Set(["run", "run-script", "test", "start", "stop", "restart"]);
/** npm flags a `commands` entry may fix before `--` (exact spellings; npm accepts abbreviations, so nothing else). */
const NPM_SAFE_FLAGS: ReadonlySet<string> = new Set(["--silent", "-s", "--quiet", "-q", "--if-present"]);
/** `.npmrc` keys that make npm run another package's scripts. */
const NPMRC_WORKSPACE_KEYS: ReadonlySet<string> = new Set(["workspace", "workspaces", "include-workspace-root"]);
/** `.npmrc` keys that move npm's config files out of the tool's checks (QA-P13-3-3). */
const NPMRC_LOCATION_KEYS: ReadonlySet<string> = new Set(["globalconfig", "userconfig", "prefix"]);
/**
 * Credential-bearing environment variable names (QA-P13-1-9). QA-G-A2-6: PASSWORD/PASSWD match
 * anywhere and PWD before the end or a `_`, without a leading `_` (`PGPASSWORD`, `MYSQL_PWD`);
 * the working-directory variables `PWD`/`OLDPWD` are exempt ({@link WORKING_DIRECTORY_ENV}).
 */
export const CREDENTIAL_ENV_RE = /(^|_)(TOKEN|SECRET|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?)($|_)|PASSW(OR)?D|PWD($|_)/i;
/** The POSIX working directory and the previous one: never credentials, kept as they are. */
const WORKING_DIRECTORY_ENV = /^(OLD)?PWD$/i;
/** Provider credentials whose names the pattern above does not match. */
const PROVIDER_ENV: ReadonlySet<string> = new Set(["OPENAI_KEY", "AZURE_OPENAI_KEY", "COHERE_KEY", "GROQ_KEY", "MISTRAL_KEY",
  "OPENROUTER_KEY", "DEEPSEEK_KEY", "XAI_KEY", "GEMINI_KEY", "GOOGLE_KEY", "DATABASE_URL"]);

/** What the outcome store receives after every run that was spawned (P1.4 `run` signal). */
export interface RunRecord {
  sessionID: string;
  /** The entry name the caller asked for. */
  script: string;
  /** null: no exit code (timed out, aborted or killed by a signal). */
  exitCode: number | null;
  /** When the run STARTED (ms since epoch): a run that started before an edit never counts as after it. */
  at: number;
  /** Where it ran: the work root, or the sibling worktree it was admitted in (#291); the gate attributes perimeter changes by it. */
  cwd?: string;
}

export interface RunToolDeps {
  /** Effective `routing.run` (global layer only, P1.1). Read on every call. */
  config: () => RunConfig;
  /**
   * The session's work-root answer (P2.1 wires it to the dispatch binding; the type is
   * shared with router_git_*, QA-P13-2-8). `{ role: false }` → refused (router_run is
   * for role sessions only); `{ role: true, root: null }` → refused (I9); `{ role: true,
   * root }` → `cwd` must name that root. Any other answer is reported as an error.
   */
  resolveWorkRoot: (sessionID: string) => WorkRootAnswer;
  /** P1.4 `run` signal. A throwing recorder never hides the run's result. */
  recordRun?: (e: RunRecord) => void;
  /** Test seam: the node executable (absolute; still refused inside the guarded directories). Default: F.1 lookup. */
  nodeExecPath?: string;
  /** Test seam for platform-dependent resolution (shell, PATH lookup, path comparison). Default: process.platform. */
  platform?: NodeJS.Platform;
  /** Test seam: the environment the run inherits (hardened). Default: process.env at call time. */
  env?: NodeJS.ProcessEnv;
  /**
   * #108 slice 4 (OpenCode v2, roles mode at start): declare `force`, and answer a run whose output (status line without its
   * duration, then the output or summary) equals the previous identical run's with a stub (answer-dedup.ts). The run still
   * executes and is recorded. Absent: schema and behaviour are unchanged.
   */
  dedupe?: boolean;
  /**
   * Sibling worktrees. The plugin always sets this when roles mode is selected at start (OpenCode v2); there is no configuration key
   * for it. Then `cwd` may also be the top level of another LINKED worktree of the work root's repository ({@link authorizeRunCwd}),
   * for example a clean baseline to run the same check in. Absent (tiers mode never registers the tool; unit tests of the work-root
   * rule): `cwd` must name the work root, and the schema and answers are those of that rule.
   * - `otherWorkRoots`: the work roots the router holds for the dispatches other than `sessionID`'s (bound or pending); a sibling that
   *   overlaps one is refused.
   * - `admitWorkRoot`: why the sibling (`cwd`: its real top level; `listed`: its top level as git recorded it, which may be another
   *   spelling) would not pass the work-root admission a dispatch's `root=` passes, or undefined when it would. The sibling checks run
   *   again after it answers.
   * - `orchestratorDirectory`: the plugin's directory; the worktree that holds it is refused.
   * A throw of either callback refuses the run (fail closed). A run in the work root asks neither.
   */
  worktrees?: {
    otherWorkRoots: (sessionID: string) => readonly string[];
    admitWorkRoot: (cwd: string, sessionID: string, listed: string) => Promise<string | undefined>;
    orchestratorDirectory?: string;
    /** Test seam of {@link authorizeRunCwd}. */
    fs?: WorktreeFs;
  };
}

export interface RunInput { script: string; args?: readonly string[]; cwd: string }

/** Options of {@link planRun} beyond the call itself. */
export interface RunPlanOptions {
  /**
   * #108 `summary: "failures"`: the vitest JSON report the run writes (absolute, router-named, in the OS temp directory). The
   * entry must run a vitest npm script; `--reporter=json --outputFile=<path>` is appended to the script's arguments. Absent
   * (every other caller, the plan executor's checks included): the plan is unchanged.
   */
  failuresReport?: string;
  /**
   * The dispatch's own work root when the run is in a sibling worktree (`root`): no executable may come from it either (it is agent
   * writable), and the path-argument refusal names the cwd's worktree. Absent: the run is in the work root and the plan is unchanged.
   */
  dispatchRoot?: string;
}

/** A resolved, spawnable run. `executable` is absolute; argv never passes through a shell. */
export interface RunPlan {
  kind: "script" | "command";
  name: string;
  executable: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

/**
 * QA-G-A2-6: there is no credential passthrough. The `envPassthrough` option was never wired to
 * any configuration, so it was removed rather than kept as a dead knob: credential-like
 * variables are always dropped.
 */
export interface RunHost {
  platform: NodeJS.Platform; env: NodeJS.ProcessEnv; nodeExecPath?: string;
  /** The executor-slot environment for a work root (default: the slot registry); null outside a slot. */
  slotEnv?: (cwd: string, p: NodeJS.Platform) => SlotEnv | null;
}

class RunRefused extends Error {}
const refuse = (message: string) => new RunRefused(message);

function pathApi(platform: NodeJS.Platform) { return platform === "win32" ? win32 : posix; }

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function nativeRealpath(path: string): string | undefined {
  try { return realpathSync.native(path); } catch { return undefined; }
}

/**
 * Text form of a path for comparison WITHOUT touching the filesystem (QA-G-A2-1): separators
 * unified (win32: `\`), repeated separators and `.` segments dropped (a leading `\\` is kept),
 * no trailing separator except a root's; case folded on win32.
 */
function pathText(path: string, platform: NodeJS.Platform): string {
  const win = platform === "win32";
  const sep = win ? "\\" : "/";
  const text = win ? path.replace(/\//g, "\\") : path;
  const lead = win && text.startsWith("\\\\") ? "\\\\" : text.startsWith(sep) ? sep : "";
  let out = lead + text.split(sep).filter(part => part !== "" && part !== ".").join(sep);
  if (win && /^[A-Za-z]:$/.test(out)) out += sep;
  return win ? out.toLowerCase() : out;
}

/**
 * win32: the `host\share` (lower case) a network path names, `"device"` for any other `\\`/`//`
 * path (`\\?\C:\…`, `\\.\pipe\…`), undefined for a local path. POSIX: always undefined.
 */
function networkShare(path: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32" || !/^[\\/]{2}/.test(path)) return undefined;
  const parts = path.replace(/\//g, "\\").split("\\").filter(part => part !== "");
  const unc = parts[0] === "?" || parts[0] === "." ? (parts[1]?.toLowerCase() === "unc" ? parts.slice(2) : undefined) : parts;
  return unc !== undefined && unc.length >= 2 ? `${unc[0]}\\${unc[1]}`.toLowerCase() : "device";
}

/**
 * QA-G-A2 round 2 (nit 1): may a LOCAL cwd that differs from the root as text be resolved?
 * Never with a `..` segment. POSIX: only at or below the parent directory of the bound root or
 * of its real path (elsewhere, an automounter path such as `/net/<host>/…` would make realpath
 * contact that host). win32: only on the drive of the bound root or of its real path (another
 * drive may be a mapped network drive); the same-drive rule keeps junction and 8.3 spellings.
 */
function resolvableNearRoot(cwd: string, bound: string, root: string, platform: NodeJS.Platform): boolean {
  const sep = platform === "win32" ? "\\" : "/";
  const text = pathText(cwd, platform);
  if (text.split(sep).includes("..")) return false;
  if (platform === "win32") {
    const drive = (path: string) => (/^[a-z]:/.test(path) ? path.slice(0, 2) : undefined);
    const own = drive(text);
    return own !== undefined && [bound, root].some(base => drive(pathText(base, platform)) === own);
  }
  return [bound, root].some(base => {
    const parent = pathText(posix.dirname(base), platform);
    return text === parent || text.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
  });
}

/**
 * The canonical work root a call may run in (P-10, I9): the session must be bound, and
 * `cwd` must name the same directory as the bound root, case-insensitively on win32.
 * QA-G-A2-1: the cwd is first compared as TEXT with the bound root and its real path; only
 * when that fails is it resolved (realpathSync.native: links, junctions and 8.3 names
 * expanded). A network or device cwd (`\\host\share\…`, `//host/…`, `\\?\…`, `\\.\…`) is
 * never resolved unless the bound root itself lies on that same `\\host\share`: no
 * filesystem call reaches a host the work root is not on. A local cwd is resolved only near
 * the root ({@link resolvableNearRoot}: POSIX below the root's parent, win32 on its drive).
 */
export function authorizeCwd(bound: unknown, cwd: unknown, platform: NodeJS.Platform = process.platform): string {
  const found = locateCwd(bound, cwd, platform);
  if (!found.same) throw refuse(notWorkRoot(found.root));
  return found.root;
}

const notWorkRoot = (root: string): string => `cwd is not this dispatch's work root (${root})`;

/**
 * {@link authorizeCwd} up to its verdict: the bound root as given and canonical, and whether `cwd` names it. Malformed input still
 * throws.
 */
function locateCwd(bound: unknown, cwd: unknown, platform: NodeJS.Platform): { bound: string; root: string; same: boolean } {
  if (typeof bound !== "string" || bound === "") throw refuse("this session has no bound work root (I9); router_run only runs in a dispatch's work root");
  if (!isFullPath(bound, platform)) throw refuse("the bound work root is not an absolute path");
  const root = nativeRealpath(bound);
  if (root === undefined || !statSync(root).isDirectory()) throw refuse(`the bound work root does not exist: ${bound}`);
  if (typeof cwd !== "string" || !isFullPath(cwd, platform)) throw refuse(`cwd must be the absolute path of this dispatch's work root (${root})`);
  const text = pathText(cwd, platform);
  if (text === pathText(bound, platform) || text === pathText(root, platform)) return { bound, root, same: true };
  const share = networkShare(cwd, platform);
  if (share !== undefined && (share === "device" || (share !== networkShare(bound, platform) && share !== networkShare(root, platform)))) {
    return { bound, root, same: false };
  }
  if (share === undefined && !resolvableNearRoot(cwd, bound, root, platform)) return { bound, root, same: false };
  const real = nativeRealpath(cwd);
  return { bound, root, same: real !== undefined && samePath(real, root, platform) };
}

/** `child` is `parent` or lies below it, as text ({@link pathText}: no filesystem call; case folded on win32). */
function within(parent: string, child: string, platform: NodeJS.Platform): boolean {
  const p = pathText(parent, platform);
  const c = pathText(child, platform);
  const sep = platform === "win32" ? "\\" : "/";
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`);
}

/** One path holds the other (or they are the same), as text. */
function overlaps(a: string, b: string, platform: NodeJS.Platform): boolean {
  return within(a, b, platform) || within(b, a, platform);
}

/** Bounds of the admin entries {@link siblingWorktree} reads from the common git directory. */
const WORKTREES_MAX = 256;
const GITDIR_FILE_BYTES = 4 * 1024;

/**
 * The filesystem calls of the sibling-worktree check ({@link authorizeRunCwd}); a test seam, {@link defaultWorktreeFs} otherwise. A
 * network or device cwd reaches none of them.
 */
export interface WorktreeFs {
  /** `realpathSync.native`; undefined when the path does not resolve. */
  realpath(path: string): string | undefined;
  /** The entry names of a directory; throws when it cannot be read. */
  readdir(path: string): string[];
  /**
   * A bounded regular file ({@link readBoundedRegularFile}, which follows links: the file a link names is read); undefined when missing;
   * throws when what it opens is not a regular file, is larger than `max` or cannot be read.
   */
  readFile(path: string, max: number, label: string): string | undefined;
  /** {@link gitPointers}: throws on a `.git` link and on a network/device pointer. */
  pointers(checkout: string): GitPointers | undefined;
  /** The real common git directory of the repository holding `dir` ({@link repositoryIdentity}); undefined outside one. */
  repository(dir: string): string | undefined;
  /** An entry exists at `path` (`lstat`: not followed). */
  exists(path: string): boolean;
}

export const defaultWorktreeFs: WorktreeFs = {
  realpath: nativeRealpath,
  readdir: (path) => readdirSync(path),
  readFile: (path, max, label) => readBounded(path, max, label),
  pointers: (checkout) => gitPointers(checkout),
  repository: (dir) => repositoryIdentity(dir)?.repo,
  exists: (path) => {
    try { lstatSync(path); return true; } catch { return false; /* missing or unreadable: no entry */ }
  },
};

/**
 * A linked worktree of the work root's repository: its top level as the cwd matched it (git's spelling, or the cwd's real path), its
 * real path, its real admin directory, and its top level as git recorded it (the admin entry's `gitdir`, which `git worktree list`
 * prints; not always the real path: a symlinked parent, an 8.3 name or a `subst` drive stay as written).
 */
interface LinkedWorktree { path: string; real: string; admin: string; listed: string }

/**
 * `path` is the top level of a LINKED worktree of the repository whose real common git directory is `common`: its `.git` is a file
 * (not a link, and not naming a network/device path: {@link gitPointers}) naming an admin directory `<common>/worktrees/<id>` whose
 * `commondir` is `common` and whose `gitdir` points back to this `.git`, as `verifyRoleRepository` requires of a work root. So a
 * directory that merely copies a `.git` file, the main checkout and a deleted worktree are none. With `entry`, that admin directory
 * must be `entry` itself: a stale entry that names the same path is not the worktree's own.
 */
function linkedWorktree(path: string, common: string, platform: NodeJS.Platform, fs: WorktreeFs, entry?: string): LinkedWorktree | undefined {
  const P = pathApi(platform);
  try {
    const real = fs.realpath(path);
    const back = real === undefined ? undefined : fs.pointers(real);
    if (real === undefined || back === undefined || !back.file || !back.linked) return undefined;
    const admin = fs.realpath(back.gitdir);
    const backCommon = fs.realpath(back.common);
    const admins = fs.realpath(P.join(common, "worktrees"));
    if (admin === undefined || backCommon === undefined || admins === undefined) return undefined;
    if (!samePath(backCommon, common, platform) || !samePath(P.dirname(admin), admins, platform)) return undefined;
    if (entry !== undefined) {
      const own = fs.realpath(entry);
      if (own === undefined || !samePath(own, admin, platform)) return undefined;
    }
    const pointer = fs.readFile(P.join(admin, "gitdir"), GITDIR_FILE_BYTES, "gitdir")?.trim() ?? "";
    if (pointer === "" || isNetworkOrDevicePath(pointer)) return undefined;
    const recorded = P.resolve(admin, pointer);
    const listed = fs.realpath(recorded);
    const dotGit = fs.realpath(P.join(real, ".git"));
    return listed !== undefined && dotGit !== undefined && samePath(listed, dotGit, platform)
      ? { path, real, admin, listed: P.dirname(recorded) } : undefined;
  } catch {
    // gitPointers refused the `.git` (a link, a network/device pointer, an oversized pointer) or a pointer could not be read.
    return undefined;
  }
}

/**
 * The linked worktree of `root`'s repository whose top level `cwd` names, decided before the cwd itself is touched (M3):
 * 1. a network or device cwd (`\\host\…`, `//host/…`, `\\?\…`, `\\.\…`) is none, before any filesystem call;
 * 2. the admin entries `<common>/worktrees/<id>/gitdir` (at most {@link WORKTREES_MAX}, 4 KiB each) are compared with the cwd as
 *    TEXT, and only a match is resolved and verified as that entry's worktree ({@link linkedWorktree}); a match that does not verify
 *    (a stale entry) does not end the scan;
 * 3. otherwise the cwd is resolved only when it lies near the bound root ({@link resolvableNearRoot}: never with `..`; POSIX below
 *    the root's parent, win32 on its drive), and then its own `.git` must name the worktree.
 */
function siblingWorktree(bound: string, root: string, cwd: string, platform: NodeJS.Platform, fs: WorktreeFs): LinkedWorktree | undefined {
  if (isNetworkOrDevicePath(cwd) || networkShare(cwd, platform) !== undefined) return undefined;
  const common = fs.repository(root);
  if (common === undefined) return undefined;
  const P = pathApi(platform);
  const admins = P.join(common, "worktrees");
  let names: string[];
  try {
    names = fs.readdir(admins).slice(0, WORKTREES_MAX);
  } catch {
    names = []; // no linked worktree was ever added (or the directory cannot be read): nothing matches as text
  }
  const text = pathText(cwd, platform);
  for (const name of names) {
    let pointer: string;
    try {
      pointer = fs.readFile(P.join(admins, name, "gitdir"), GITDIR_FILE_BYTES, "gitdir")?.trim() ?? "";
    } catch {
      continue; // an entry whose `gitdir` is not a readable regular file of at most 4 KiB names no worktree
    }
    if (pointer === "" || isNetworkOrDevicePath(pointer)) continue;
    const dotGit = P.resolve(admins, name, pointer);
    if (P.basename(dotGit) !== ".git") continue;
    const path = P.dirname(dotGit);
    if (pathText(path, platform) !== text) continue;
    const found = linkedWorktree(path, common, platform, fs, P.join(admins, name));
    if (found !== undefined) return found;
  }
  if (!resolvableNearRoot(cwd, bound, root, platform)) return undefined;
  const real = fs.realpath(cwd);
  return real === undefined ? undefined : linkedWorktree(real, common, platform, fs);
}

/**
 * What a call runs in: the canonical bound work root, and the directory (the root, or the real top level of a sibling worktree). For a
 * sibling, `listed` is its top level as git recorded it (what `git worktree list` prints), for the `root=` admission (L-B).
 */
export interface RunCwd { root: string; cwd: string; listed?: string }

/** `\\?\C:\…` and `\\.\C:\…` name the local path `C:\…` (win32); any other path is returned as given. No filesystem call. */
function localSpelling(path: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return path;
  return /^[\\/]{2}[?.][\\/]([A-Za-z]:(?:[\\/].*)?)$/.exec(path)?.[1] ?? path;
}

export interface RunCwdOptions {
  /**
   * The work roots of the OTHER dispatches (absolute paths, asked only once a sibling matched). A sibling that is, holds or lies inside
   * one of them is refused.
   */
  otherWorkRoots?: readonly string[] | (() => readonly string[]);
  /** The orchestrator's directory (the plugin's `ctx.directory`): the worktree that holds it is never a sibling. */
  orchestratorDirectory?: string;
  /** Test seam: the filesystem calls of the sibling check. Default {@link defaultWorktreeFs}. */
  fs?: WorktreeFs;
}

/** The refusal of a sibling that overlaps another dispatch's work root `other` (`otherReal`: its real path, when it was resolved). */
function anotherDispatch(sibling: LinkedWorktree, other: string, otherReal: string | undefined, platform: NodeJS.Platform): RunRefused {
  const same = [other, otherReal].some(path => path !== undefined && (pathText(path, platform) === pathText(sibling.real, platform)
    || pathText(path, platform) === pathText(sibling.path, platform)));
  return refuse(`cwd is the work root of another dispatch (${same ? sibling.real : `${sibling.real}, which overlaps ${other}`}): another agent `
    + "may be editing that worktree. For an A/B baseline, add a fresh worktree that no dispatch uses (git worktree add --detach <path> <commit>) "
    + "and run there");
}

/**
 * {@link authorizeCwd}, plus (OpenCode v2 roles mode, the `worktrees` dependency of the tool) the top level of ANOTHER LINKED worktree
 * of the bound work root's repository ({@link siblingWorktree}: the same common git directory, decided as text before the cwd is
 * touched). Refused with the answer {@link authorizeCwd} gives: the main checkout, a directory below a worktree, another repository
 * (also one in the read set), a network or device path, and the work root's own tree (M1: the worktree that holds a work root below
 * its top level, or a worktree nested in the work root). Refused with their own answers: a locked worktree (`git worktree lock`, as
 * executor slots are), the worktree that holds the orchestrator's directory, and one that is, holds or lies inside another dispatch's
 * work root ({@link RunCwdOptions.otherWorkRoots}: compared as text first, L2). The tool adds the `root=` admission (L1 (c)).
 */
export function authorizeRunCwd(bound: unknown, cwd: unknown, platform: NodeJS.Platform = process.platform, options: RunCwdOptions = {}): RunCwd {
  const found = locateCwd(bound, cwd, platform);
  if (found.same) return { root: found.root, cwd: found.root };
  const fs = options.fs ?? defaultWorktreeFs;
  const sibling = siblingWorktree(found.bound, found.root, cwd as string, platform, fs);
  if (sibling === undefined || overlaps(sibling.real, found.root, platform)) throw refuse(notWorkRoot(found.root));
  if (fs.exists(pathApi(platform).join(sibling.admin, "locked"))) {
    throw refuse(`cwd is a locked worktree (${sibling.real}): \`git worktree lock\` reserves it (an executor slot, for example), so router_run does not run there`);
  }
  const orchestrator = options.orchestratorDirectory;
  if (typeof orchestrator === "string" && isFullPath(orchestrator, platform)) {
    const holds = (dir: string) => [sibling.real, sibling.path, sibling.listed].some(top => within(top, dir, platform));
    // Text first, for every spelling (a device spelling `\\?\C:\…` names a local path); resolved only when it is no network or device path.
    let held = holds(orchestrator) || holds(localSpelling(orchestrator, platform));
    if (!held && !isNetworkOrDevicePath(orchestrator)) {
      const real = fs.realpath(orchestrator);
      held = real !== undefined && holds(real);
    }
    if (held) throw refuse(`cwd is the orchestrator's checkout (${sibling.real}): router_run does not run in the worktree OpenCode was started in`);
  }
  const others = typeof options.otherWorkRoots === "function" ? options.otherWorkRoots() : options.otherWorkRoots ?? [];
  const seen = new Set<string>();
  const own = [pathText(found.root, platform), pathText(found.bound, platform)];
  for (const other of others) {
    if (typeof other !== "string" || !isFullPath(other, platform)) continue;
    const key = pathText(other, platform);
    if (seen.has(key) || own.includes(key)) continue; // the work root's own tree is disjoint from the sibling (M1)
    seen.add(key);
    if ([sibling.real, sibling.path, sibling.listed].some(top => overlaps(other, top, platform))) throw anotherDispatch(sibling, other, undefined, platform);
    // L2: resolved only when another spelling of the sibling is plausible: never a network or device path or `..`, only near it.
    if (isNetworkOrDevicePath(other) || !resolvableNearRoot(other, sibling.path, sibling.real, platform)) continue;
    const real = fs.realpath(other);
    if (real !== undefined && overlaps(real, sibling.real, platform)) throw anotherDispatch(sibling, other, real, platform);
  }
  return { root: found.root, cwd: sibling.real, listed: sibling.listed };
}

/**
 * Plan amendment R9: `routing.run.scripts` names scripts exactly (the config sanitiser admits no wildcard), so an entry
 * matches only the identical name.
 */
export function scriptAllowed(scripts: readonly string[], name: string): boolean {
  return scripts.some(entry => typeof entry === "string" && entry === name);
}

/** The option-like lead of an argument (`-x`, `@responsefile`, `+opt`), or undefined. */
export function optionLead(arg: string): string | undefined {
  return /^[-@+]/.test(arg) ? arg[0] : undefined;
}

/**
 * The argument may name a path outside the work root (QA-P13-1-1, QA-P13-2-1). Lexical:
 * - a piece starting with `/`, `\` or a drive (`X:`), where pieces start at the
 *   argument, after its option lead, after a two-character short option (`-o/abs`,
 *   `-I../x`) and after every `=`, `:`, `@` or `+` (`--define=K=/abs`, `pkg@/abs`);
 * - `:/` or `//` anywhere (URLs such as `file:///D:/x`, UNC, `--alias=x:/abs`);
 * - a `..` segment bounded by `/`, `\`, `=`, `:`, `@`, `+` or the ends, also right
 *   after a two-character short option (`-r../x.js`).
 * - a single-dash argument (`/^-[^-]/`) with any `/`, `\` or `..` (QA-P13-3-1): yargs
 *   and minimist read `-br../evil.js` as `-b -r ../evil.js` and `-ofoo/abs` as
 *   `-o foo/abs`, so a short-option cluster can carry a path at any offset. Paths stay
 *   available through checked `--long=value` arguments.
 * On win32 a leading `/switch` is refused by the same rule. Symlinks inside the work
 * root and the contents of `@response` files are repository content (not checked).
 */
export function escapesWorkRoot(arg: string): boolean {
  if (/^-[^-]/.test(arg) && /[\\/]|\.\./.test(arg)) return true;
  if (/:[\\/]|[\\/]{2}/.test(arg)) return true;
  const short = /^-[^-]/.test(arg) ? arg.slice(2) : undefined;
  const starts = [arg, arg.replace(/^[-@+]+/, ""), ...(short !== undefined ? [short] : [])];
  for (let index = 0; index < arg.length; index++) if ("=:@+".includes(arg[index]!)) starts.push(arg.slice(index + 1));
  if (starts.some(start => /^([\\/]|[A-Za-z]:)/.test(start))) return true;
  const dots = /(^|[\\/=:@+])\.\.($|[\\/=:@+])/;
  return dots.test(arg) || (short !== undefined && dots.test(short));
}

/**
 * `commands.<name>.args` lists the caller arguments an entry accepts: an exact string,
 * or a prefix ending in `*` (`test/*`, `--reporter=*`). An option-like caller argument
 * (leading `-`, `@` or `+`) matches only a pattern with the same leading character, so
 * `*` never admits `--output`, `@file` or `+opt`. Absent or empty: no caller arguments.
 * Path confinement (escapesWorkRoot) is checked separately and always applies.
 */
export function argAllowed(patterns: readonly string[], arg: string): boolean {
  const lead = optionLead(arg);
  return patterns.some(pattern => {
    if (typeof pattern !== "string" || pattern === "") return false;
    if (lead !== undefined && pattern[0] !== lead) return false;
    if (!pattern.endsWith("*")) return pattern === arg;
    return arg.startsWith(pattern.slice(0, -1));
  });
}

/** Validate caller arguments against the allowlist; the message names the argument's position, never its text. */
export function validateRunArgs(args: readonly unknown[]): string[] {
  if (args.length > RUN_MAX_ARGS) throw refuse(`at most ${RUN_MAX_ARGS} arguments`);
  return args.map((arg, index) => {
    if (typeof arg !== "string" || !RUN_ARG_RE.test(arg)) {
      throw refuse(`argument ${index + 1} refused: 1-200 characters from [A-Za-z0-9_./:=@+-] only (no spaces, quotes or shell metacharacters)`);
    }
    return arg;
  });
}

/** A credential-bearing environment variable name (QA-P13-1-9). */
export function isCredentialEnv(name: string): boolean {
  if (WORKING_DIRECTORY_ENV.test(name)) return false;
  return CREDENTIAL_ENV_RE.test(name) || PROVIDER_ENV.has(name.toUpperCase());
}

function insideAny(path: string, guards: readonly string[]): boolean {
  return firstOutside([path], guards) === undefined;
}

/**
 * The hardened environment of a run:
 * - dropped: every `npm_*` variable (any case: npm_config_*, NPM_CONFIG_*, inherited
 *   npm_lifecycle_* and npm_package_*), NODE_OPTIONS, PREFIX (npm's global-config
 *   location) and credential-like variables (isCredentialEnv; no passthrough, QA-G-A2-6);
 * - PATH: relative entries and entries inside the guarded directories removed, so a
 *   `#!/usr/bin/env node` tool or a bare name cannot resolve into the repository; each
 *   entry is tested as written and by its real path (a link into the repository counts
 *   as inside, QA-P13-2-3e);
 * - set: CI=1; on win32 ComSpec (the validated shell) and NoDefaultCurrentDirectoryInExePath=1.
 */
export function runEnvironment(base: NodeJS.ProcessEnv, platform: NodeJS.Platform, shell?: string,
  options: { guards?: readonly string[] } = {}): NodeJS.ProcessEnv {
  const guards = options.guards ?? [];
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || /^npm_/i.test(key) || /^(NODE_OPTIONS|PREFIX)$/i.test(key)) continue;
    if (isCredentialEnv(key)) continue;
    if (/^PATH$/i.test(key)) {
      const separator = platform === "win32" ? ";" : ":";
      env[key] = value.split(separator).filter(entry => {
        const dir = entry.replace(/^"|"$/g, "");
        if (dir === "" || !isFullPath(dir, platform) || insideAny(dir, guards)) return false;
        const real = guards.length > 0 ? nativeRealpath(dir) : undefined;
        return real === undefined || !insideAny(real, guards);
      }).join(separator);
      continue;
    }
    env[key] = value;
  }
  const set = (name: string, value: string) => {
    if (platform === "win32") for (const key of Object.keys(env)) if (key.toUpperCase() === name.toUpperCase()) delete env[key];
    env[name] = value;
  };
  set("CI", "1");
  if (platform === "win32") {
    set("NoDefaultCurrentDirectoryInExePath", "1");
    if (shell !== undefined) set("ComSpec", shell);
  }
  return env;
}

function pathEntries(host: RunHost): string[] {
  const raw = envLookup(host.env, "PATH") ?? "";
  return raw.split(host.platform === "win32" ? ";" : ":").map(entry => entry.replace(/^"|"$/g, ""))
    .filter(entry => entry !== "" && isFullPath(entry, host.platform));
}

function sameFile(a: string, b: string): boolean {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    return x.ino !== 0n && x.ino === y.ino && x.dev === y.dev;
  } catch { return false; }
}

/** An existing file as found, with its real path (QA-P13-1-3: spawn the found path, guard both spellings). */
interface Found { found: string; real: string }

function foundFile(path: string, platform: NodeJS.Platform): Found | undefined {
  if (!isFullPath(path, platform)) return undefined;
  const real = realFileOrUndefined(path);
  return real === undefined ? undefined : { found: pathApi(platform).normalize(path), real };
}

/** An operator-given executable path with a `..` segment is refused, never normalised (QA-P13-2-7). */
function refuseDotDot(path: string, what: string): void {
  if (/(^|[\\/])\.\.([\\/]|$)/.test(path)) throw refuse(`${what} must not contain a ".." segment: ${path}`);
}

/** Both the found spelling and the real path are outside every guarded directory (G4). */
function outside(file: Found, guards: readonly string[]): boolean {
  return !insideAny(file.real, guards) && !insideAny(file.found, guards);
}

/** The program name without a Windows extension; both separators count, so a Windows path is named on POSIX too. */
function stemOf(path: string): string {
  return win32.basename(path).replace(/\.(exe|com|cmd|bat|ps1|js)$/i, "").toLowerCase();
}

/** The file is one of the recorded executables: same path (folded on win32), size and mtime as at provisioning (QA-2.4-27). */
function matchesSnapshot(found: string, bins: readonly SlotBin[], platform: NodeJS.Platform): boolean {
  const key = (p: string): string => (platform === "win32" ? p.replace(/\//g, "\\").toLowerCase() : p);
  const wanted = key(pathApi(platform).normalize(found));
  const recorded = bins.find((bin) => key(pathApi(platform).normalize(bin.path)) === wanted);
  if (recorded === undefined) return false;
  try {
    const st = lstatSync(found);
    return st.size === recorded.size && st.mtimeMs === recorded.mtimeMs;
  } catch { return false; }
}

/**
 * The one narrow exception to "no executable inside the work root" (QA-2.4-6): when the work root is an
 * executor slot, a BARE name is looked up first in the slot's own tool directories (`.venv\Scripts` / `.venv/bin`,
 * `node_modules/.bin`), so `pytest` or `vitest` runs the slot's install. The file must match the snapshot (path, size,
 * mtime) the pool recorded right after provisioning (`SlotEnv.bins`): anything an agent wrote there later falls back to
 * PATH. It must be a regular file whose real path is inside the slot root; a virtualenv interpreter may instead be a
 * link to one outside every guarded directory. The same name rules apply as everywhere (no shells, node or npm,
 * `.exe`/`.com` only on win32). On Windows the Node tools in `node_modules\.bin` are `.cmd`/`.ps1` shims, which are not
 * executables here, so only Python `.exe` files (the virtualenv's `Scripts`) are taken from the slot on that platform;
 * on POSIX the `.bin` entries are links to the package scripts and are taken. Absolute paths, names not found there, and every work root that is not
 * a slot fall through unchanged. The integration checks' pytest interpreter uses the same lookup (QA N-A).
 */
export function slotToolExecutable(program: string, slotEnv: SlotEnv | null, host: RunHost, guards: () => readonly string[]): string | undefined {
  if (slotEnv === null || !/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,99}$/.test(program)) return undefined;
  const win = host.platform === "win32";
  if (win && /\.(cmd|bat|ps1)$/i.test(program)) return undefined;
  const P = pathApi(host.platform);
  const name = win && !/\.(exe|com)$/i.test(program) ? `${program}.exe` : program;
  for (const dir of slotEnv.prependPath) {
    const file = foundFile(P.join(dir, name), host.platform);
    if (file === undefined) continue;
    const inSlot = insideAny(file.real, [slotEnv.root]);
    const linkedOut = !inSlot && P.basename(dir).toLowerCase() !== ".bin" && !insideAny(file.real, guards());
    if (!inSlot && !linkedOut) continue;
    if (!insideAny(file.found, [slotEnv.root])) continue;
    if (!matchesSnapshot(file.found, slotEnv.bins, host.platform)) continue;
    refuseProgramStem(stemOf(program), program);
    refuseProgramStem(stemOf(file.real), program);
    if (win && (!/\.(exe|com)$/i.test(file.found) || !/\.(exe|com)$/i.test(file.real))) continue;
    return file.found;
  }
  return undefined;
}

/**
 * The node that runs npm-cli.js (verify/runner.ts F.1 rules): the explicit seam; else
 * process.execPath when the runtime really is node (opencode hosts plugins in Bun);
 * else the first node on an absolute PATH entry that is not Bun's temporary link. The
 * first candidate outside the guarded directories wins (G4). The path is returned as
 * found (a version-manager shim keeps its argv[0]); the real path is only checked.
 */
export function resolveNodeExecutable(host: RunHost, guards: readonly string[]): string {
  const P = pathApi(host.platform);
  if (host.nodeExecPath !== undefined) {
    refuseDotDot(host.nodeExecPath, "node executable");
    const file = foundFile(host.nodeExecPath, host.platform);
    if (file === undefined) throw refuse(`node executable is not an absolute path to a file: ${host.nodeExecPath}`);
    if (!outside(file, guards)) throw refuse(`refusing a node executable inside the work root: ${file.found}`);
    return file.found;
  }
  const candidates: Found[] = [];
  const add = (file: Found | undefined) => { if (file !== undefined && !candidates.some(known => known.found === file.found)) candidates.push(file); };
  const runtimeIsNode = process.versions.bun === undefined && /^node(\.exe)?$/i.test(P.basename(process.execPath))
    && !BUN_NODE_DIR_RE.test(P.basename(P.dirname(process.execPath)));
  if (runtimeIsNode) add(foundFile(process.execPath, host.platform));
  for (const dir of pathEntries(host)) {
    if (BUN_NODE_DIR_RE.test(P.basename(dir))) continue;
    const file = foundFile(P.join(dir, host.platform === "win32" ? "node.exe" : "node"), host.platform);
    if (file === undefined || /^bun(\.exe)?$/i.test(P.basename(file.real))) continue;
    if (!runtimeIsNode && sameFile(file.real, process.execPath)) continue; // Bun's win32 hard link
    add(file);
  }
  const selected = candidates.find(file => outside(file, guards));
  if (selected !== undefined) return selected.found;
  throw refuse(candidates.length === 0 ? "node executable not found (no node runtime and no node on an absolute PATH entry)"
    : `refusing a node executable inside the work root: ${candidates[0]!.found}`);
}

/**
 * npm-cli.js of the node install (never a .cmd/.ps1 shim, never from a guarded
 * directory), looked up beside the node as found AND beside its real path:
 * `<dir>/node_modules/npm/bin/npm-cli.js`, and on POSIX `<dir>/../lib/node_modules/npm/…`
 * (Homebrew links `bin/node` into the Cellar while npm lives under `lib`).
 */
export function resolveNpmCli(node: string, platform: NodeJS.Platform, guards: readonly string[]): string {
  const P = pathApi(platform);
  const dirs = [P.dirname(node)];
  const real = realFileOrUndefined(node);
  if (real !== undefined && !dirs.includes(P.dirname(real))) dirs.push(P.dirname(real));
  const candidates = dirs.flatMap(dir => [P.join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    ...(platform === "win32" ? [] : [P.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")])])
    .map(path => foundFile(path, platform)).filter((file): file is Found => file !== undefined);
  const selected = candidates.find(file => outside(file, guards));
  if (selected !== undefined) return selected.found;
  throw refuse(candidates.length === 0 ? `npm-cli.js not found in the node install of ${node}`
    : `refusing npm-cli.js inside the work root: ${candidates[0]!.found}`);
}

/**
 * npm's script shell, as found (never a realpath: busybox and bash pick their mode from
 * argv[0]): on win32 %ComSpec% only when its basename is cmd.exe, else
 * %SystemRoot%\System32\cmd.exe; `/bin/sh` on POSIX. Absolute, existing, outside the guards.
 */
export function resolveSystemShell(host: RunHost, guards: readonly string[]): string {
  const P = pathApi(host.platform);
  const comspec = envLookup(host.env, "ComSpec");
  const wanted = host.platform === "win32"
    ? [...(comspec !== undefined && P.basename(comspec).toLowerCase() === "cmd.exe" ? [comspec] : []),
      P.join(envLookup(host.env, "SystemRoot") ?? "C:\\Windows", "System32", "cmd.exe")]
    : ["/bin/sh"];
  const selected = wanted.map(path => foundFile(path, host.platform)).find(file => file !== undefined && outside(file, guards));
  if (selected === undefined) throw refuse("no absolute system shell outside the work root (ComSpec cmd.exe / System32\\cmd.exe / /bin/sh)");
  return selected.found;
}

function refuseProgramStem(stem: string, program: string): void {
  if (SHELL_RE.test(stem)) throw refuse(`command executable "${stem}" is a shell; router_run never spawns a shell (use a package.json script)`);
  if (SHIM_RE.test(stem)) throw refuse(`command executable "${stem}" reads repository configuration itself; use an "npm" command or a package.json script`);
  if (stem === "node" || stem === "nodejs" || stem === "npm" || stem === "npm-cli") {
    throw refuse(`command executable ${program} is node or npm: write the bare name "node" or "npm" so the pinned install is used`);
  }
}

/**
 * A configured command's executable (argv[0]): an absolute path to a file outside the
 * guarded directories, or a bare name found on an absolute PATH entry outside them
 * (`.exe`/`.com` only on win32: `.cmd`/`.bat` need a shell). Shells, `env`,
 * package-manager front ends and a node/npm reached by another name or path are
 * refused (by the name and by the real file's name). Returned as found.
 */
export function resolveCommandExecutable(program: string, host: RunHost, guards: readonly string[]): string {
  const P = pathApi(host.platform);
  refuseProgramStem(stemOf(program), program);
  const runnable = (path: string) => host.platform !== "win32" || /\.(exe|com)$/i.test(path);
  if (host.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(program)) throw refuse(`command executable must be a .exe or .com on Windows: ${program}`);
  const accept = (file: Found) => {
    if (!runnable(file.found) || !runnable(file.real)) throw refuse(`command executable must be a .exe or .com on Windows: ${program}`);
    refuseProgramStem(stemOf(file.real), program);
    return file.found;
  };
  if (isFullPath(program, host.platform)) {
    refuseDotDot(program, "command executable");
    const file = foundFile(program, host.platform);
    if (file === undefined) throw refuse(`command executable not found: ${program}`);
    if (!outside(file, guards)) throw refuse(`refusing a command executable inside the work root: ${file.found}`);
    return accept(file);
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,99}$/.test(program)) throw refuse(`command executable must be absolute or a bare name: ${program}`);
  const name = host.platform === "win32" && !/\.(exe|com)$/i.test(program) ? `${program}.exe` : program;
  const candidates = pathEntries(host).map(dir => foundFile(P.join(dir, name), host.platform))
    .filter((file): file is Found => file !== undefined);
  const selected = candidates.find(file => outside(file, guards));
  if (selected !== undefined) return accept(selected);
  throw refuse(candidates.length === 0 ? `command executable "${program}" not found on an absolute PATH entry`
    : `refusing a command executable inside the work root: ${candidates[0]!.found}`);
}

/** Where npm reads its user and global config files; pinned on the command line (QA-P13-2-2). */
export interface NpmConfigPins { userconfig: string; globalconfig: string }

/**
 * Flags that pin npm's script shell and node options, keep npm in the work root's
 * package, write no npm log file, and pin the user and global config files. Command
 * line flags outrank npmrc files and the environment except `--globalconfig`: npm keeps
 * that value in its default layer, so any npmrc setting `globalconfig` beats it
 * (`config ls -l`: "overridden by user"/"project"). The project `.npmrc` keys that move
 * config files are refused by checkNpmrc (QA-P13-3-3); the user's own `~/.npmrc` may
 * still set `globalconfig` (user-owned, outside every work root).
 */
export function npmHardeningFlags(shell: string, pins: NpmConfigPins): string[] {
  return [`--script-shell=${shell}`, "--node-options=", "--workspaces=false", "--update-notifier=false", "--logs-max=0",
    `--userconfig=${pins.userconfig}`, `--globalconfig=${pins.globalconfig}`];
}

export { readBoundedRegularFile } from "./git-tools";

/** A config file of the work root, bounded and regular; failures are refusals. */
function readConfigFile(path: string, label: string): string | undefined {
  try { return readBounded(path, MAX_CONFIG_FILE_BYTES, label); } catch (error) { throw refuse(errorMessage(error)); }
}

/** npm's `${VAR}` / `${VAR?}` substitution (@npmcli/config env-replace), with the environment the npm child sees. */
export function npmEnvReplace(text: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  return text.replace(/(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/g, (original, escapes: string, name: string, modifier: string | undefined) => {
    const value = platform === "win32" ? envLookup(env, name) : env[name];
    if (escapes.length % 2) return original.slice((escapes.length + 1) / 2);
    return escapes.slice(escapes.length / 2) + (value ?? (modifier === "?" ? "" : `\${${name}}`));
  });
}

type IniDecode = (text: string) => Record<string, unknown>;
const iniCache = new Map<string, IniDecode>();

/**
 * npm's own ini parser, loaded from the resolved npm install (never from the repository):
 * the `.npmrc` checks must read keys exactly as npm does (`\r` line breaks, comments
 * cutting unquoted keys at `;`/`#`, JSON-decoded quoted keys, `key[]` arrays).
 */
export function loadNpmIni(npmCli: string, platform: NodeJS.Platform, guards: readonly string[]): IniDecode {
  const P = pathApi(platform);
  const dir = P.join(P.dirname(P.dirname(npmCli)), "node_modules", "ini");
  const cached = iniCache.get(dir);
  if (cached !== undefined) return cached;
  const real = nativeRealpath(dir);
  if (real === undefined) throw refuse(`npm's ini parser is missing from the npm install (${dir})`);
  if (insideAny(real, guards) || insideAny(dir, guards)) throw refuse(`refusing npm's ini parser inside the work root: ${dir}`);
  let loaded: { decode?: unknown; parse?: unknown };
  try { loaded = createRequire(npmCli)(dir) as typeof loaded; } catch (error) {
    throw refuse(`cannot load npm's ini parser from ${dir} (${errorMessage(error)})`);
  }
  const decode = typeof loaded.decode === "function" ? loaded.decode : loaded.parse;
  if (typeof decode !== "function") throw refuse(`npm's ini parser at ${dir} has no decode function`);
  const bound: IniDecode = text => (decode as IniDecode)(text);
  iniCache.set(dir, bound);
  return bound;
}

/**
 * The config files npm would use by default, for the npm child's environment: the user
 * config `<HOME | USERPROFILE | homedir>/.npmrc`, and the global config
 * `<prefix>/etc/npmrc` with the prefix of npm's builtin `npmrc` (env-substituted), else
 * npm's default (win32: the node directory; POSIX: its parent; DESTDIR prepended).
 */
export function npmConfigPins(node: string, npmCli: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, guards: readonly string[]): NpmConfigPins {
  const P = pathApi(platform);
  const get = (name: string) => (platform === "win32" ? envLookup(env, name) : env[name]) || undefined;
  const home = get("HOME") ?? (platform === "win32" ? get("USERPROFILE") : undefined) ?? homedir();
  const builtin = readConfigFile(P.join(P.dirname(P.dirname(npmCli)), "npmrc"), "npm's builtin npmrc");
  let prefix: string | undefined;
  if (builtin !== undefined) {
    const value = loadNpmIni(npmCli, platform, guards)(builtin).prefix;
    if (typeof value === "string" && value !== "") prefix = P.resolve(npmEnvReplace(value, env, platform));
  }
  if (prefix === undefined) {
    const execPath = platform === "win32" ? node : (realFileOrUndefined(node) ?? node);
    prefix = platform === "win32" ? P.dirname(execPath) : P.dirname(P.dirname(execPath));
    const destdir = get("DESTDIR");
    if (destdir !== undefined) prefix = P.join(destdir, prefix);
  }
  return { userconfig: P.resolve(home, ".npmrc"), globalconfig: P.resolve(prefix, "etc", "npmrc") };
}

/** The work root's package.json scripts (QA-P13-1-4: every npm plan needs one in the root itself). */
function packageScripts(root: string, platform: NodeJS.Platform): Record<string, unknown> {
  const text = readConfigFile(pathApi(platform).join(root, "package.json"), "package.json");
  if (text === undefined) throw refuse("no readable package.json in the work root (npm would walk up to another package)");
  let pkg: unknown;
  try { pkg = JSON.parse(text); } catch {
    throw refuse("no readable package.json in the work root (not valid JSON)");
  }
  const scripts = typeof pkg === "object" && pkg !== null ? (pkg as { scripts?: unknown }).scripts : undefined;
  return typeof scripts === "object" && scripts !== null ? scripts as Record<string, unknown> : {};
}

function requireScript(scripts: Record<string, unknown>, name: string): void {
  if (!Object.hasOwn(scripts, name) || typeof scripts[name] !== "string") throw refuse(`package.json has no script "${name}"`);
}

/**
 * Refuse a work-root .npmrc that selects workspaces (npm would run another package's
 * scripts, QA-P13-1-4) or moves npm's config files (`globalconfig` beats the pinned
 * `--globalconfig`, and a planted global or user file could select a workspace
 * unchecked, QA-P13-3-3). Keys are read with npm's own ini parser (QA-P13-2-2) and
 * compared case-insensitively; a key using `${…}` substitution is refused outright
 * (npm substitutes keys too, so `work${X}space` can be `workspace`). `owner` names the
 * directory in the refusals: "the work root's", or "the cwd's" in a sibling worktree.
 */
function checkNpmrc(root: string, platform: NodeJS.Platform, decode: IniDecode, owner: NpmrcOwner): void {
  const text = readConfigFile(pathApi(platform).join(root, ".npmrc"), ".npmrc");
  if (text === undefined) return;
  let parsed: Record<string, unknown>;
  try { parsed = decode(text); } catch { throw refuse(`${owner} .npmrc cannot be parsed`); }
  for (const key of Object.keys(parsed)) {
    if (key.includes("${")) throw refuse(`${owner} .npmrc has a key with environment substitution: npm would rewrite it`);
    if (NPMRC_WORKSPACE_KEYS.has(key.toLowerCase())) throw refuse(`${owner} .npmrc sets "${key}": npm would run another package's scripts`);
    if (NPMRC_LOCATION_KEYS.has(key.toLowerCase())) throw refuse(`${owner} .npmrc sets "${key}": npm would load config files the tool does not check`);
  }
}

/** Whose `.npmrc` a refusal names: the work root's, or (a sibling worktree run) the cwd's. */
type NpmrcOwner = "the work root's" | "the cwd's";

/** node, npm-cli.js, the shell and the hardening flags of an npm plan, after the config checks of the directory it runs in. */
function npmLaunch(root: string, host: RunHost, guards: readonly string[], owner: NpmrcOwner): { node: string; flags: string[]; cli: string; shell: string } {
  const node = resolveNodeExecutable(host, guards);
  const shell = resolveSystemShell(host, guards);
  const cli = resolveNpmCli(node, host.platform, guards);
  checkNpmrc(root, host.platform, loadNpmIni(cli, host.platform, guards), owner);
  const env = runEnvironment(host.env, host.platform, shell, { guards });
  return { node, cli, shell, flags: npmHardeningFlags(shell, npmConfigPins(node, cli, env, host.platform, guards)) };
}

function effectiveTimeout(ms: unknown): number {
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.min(Math.floor(ms), MAX_TIMER_MS) : DEFAULT_RUN_TIMEOUT_MS;
}

function assertArgv(executable: string, argv: readonly string[], platform: NodeJS.Platform): void {
  if (!isFullPath(executable, platform)) throw new Error("router_run internal error: executable is not absolute");
  for (const arg of argv) {
    if (typeof arg !== "string" || /[\0\r\n]/.test(arg)) throw refuse("command argv elements must be strings without NUL or line breaks");
  }
}

/** cmd.exe cannot use a UNC current directory (it falls back to %SystemRoot%): refuse it for anything npm runs (QA-P13-1-7). */
function refuseUncForShell(root: string, platform: NodeJS.Platform): void {
  if (platform === "win32" && /^[\\/]{2}/.test(root)) {
    throw refuse("the work root is a UNC path: cmd.exe cannot run scripts there (it would use %SystemRoot%); map a drive letter");
  }
}

/** The bare name `node`/`npm` (with an optional Windows extension) routes to the pinned install. */
function pinnedProgram(program: string): "node" | "npm" | undefined {
  const match = /^(node|npm)(\.exe|\.cmd)?$/i.exec(program);
  return match ? match[1]!.toLowerCase() as "node" | "npm" : undefined;
}

/** Discoverability only: this does not validate or authorise a command or its arguments. */
function argumentCommands(config: RunConfig, script?: string) {
  const sameScript = (argv: readonly string[]): boolean => {
    const [program, command, name] = argv;
    if (program === undefined || pinnedProgram(program) !== "npm") return false;
    if (command === "run" || command === "run-script") return name === script && argv.slice(3).includes("--");
    return script === "test" && command === "test" && argv.slice(2).includes("--");
  };
  return Object.entries(config.commands ?? {})
    .filter(([, command]) => (command.args?.length ?? 0) > 0)
    .sort(([, a], [, b]) => Number(sameScript(b.argv)) - Number(sameScript(a.argv)));
}

function scriptArgumentsHint(config: RunConfig, script: string): string {
  const commands = argumentCommands(config, script);
  return commands.length === 0
    ? `declare a routing.run.commands entry with "args" for "${script}"`
    : `use ${commands.map(([name, command]) => `script "${name}" (args: ${command.args!.join(", ")})`).join("; or ")}`;
}

/** Registration-time summary; execution still reads the current config on every call. */
function argumentCommandsDescription(config: RunConfig): string {
  const commands = argumentCommands(config);
  if (commands.length === 0) return "";
  const bounded = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
  const entries = commands.slice(0, 5).map(([name, command]) => `${bounded(name, 64)} (args: ${bounded(command.args!.join(", "), 100)})`);
  return ` Commands accepting arguments: ${entries.join("; ")}${commands.length > 5 ? "; …" : ""}.`;
}

/**
 * The fixed npm argv of a `commands` entry (QA-P13-1-5): it starts with an allowed
 * script-running command (exact name), `run`/`run-script` name a script of the work
 * root's package.json, and options before `--` are limited to NPM_SAFE_FLAGS.
 */
function checkNpmArgv(fixed: readonly string[], scripts: Record<string, unknown>, name: string): void {
  const command = fixed[0];
  if (command === undefined || !NPM_RUN_COMMANDS.has(command)) {
    throw refuse(`npm command "${name}" must start with one of ${[...NPM_RUN_COMMANDS].join(", ")}`);
  }
  const end = fixed.indexOf("--") === -1 ? fixed.length : fixed.indexOf("--");
  for (const part of fixed.slice(1, end)) {
    if (part.startsWith("-") && !NPM_SAFE_FLAGS.has(part)) throw refuse(`npm command "${name}" fixes the npm option ${part}; only ${[...NPM_SAFE_FLAGS].join(", ")} are allowed`);
  }
  if (command === "run" || command === "run-script") {
    const script = fixed[1];
    if (script === undefined || script === "--" || script.startsWith("-") || !RUN_NAME_RE.test(script)) {
      throw refuse(`npm command "${name}" must name its script right after "${command}"`);
    }
    requireScript(scripts, script);
  } else {
    requireScript(scripts, command);
  }
}

/**
 * #108: the arguments `summary: "failures"` appends to an npm run of `script` (undefined: the entry runs npm start, stop or
 * restart, which name no single script). The script must be a vitest command ({@link vitestScriptRefusal}), and neither the
 * entry's fixed arguments after `--` nor the caller's (`passed`) may set the reporter or output file. A `--` is added first
 * when the argv has none, so npm hands the options to the script.
 */
function failuresReportArgs(report: string, scripts: Record<string, unknown>, script: string | undefined, name: string,
  passed: readonly string[], separated: boolean): string[] {
  const needs = 'summary "failures" needs a vitest npm script';
  if (script === undefined) throw refuse(`${needs}; "${name}" does not run one package.json script`);
  const why = vitestScriptRefusal(String(scripts[script]));
  if (why !== undefined) throw refuse(`${needs}: script "${script}" ${why}`);
  const set = passed.find(arg => REPORTER_OPTION_RE.test(arg));
  if (set !== undefined) throw refuse(`summary "failures" sets vitest's reporter and output file itself; ${set} is not accepted with it`);
  if (passed.includes("--")) throw refuse('summary "failures" does not accept a "--" argument (vitest would read the appended options as file filters)');
  return [...(separated ? [] : ["--"]), "--reporter=json", `--outputFile=${report}`];
}

/** The directories no executable may come from: the run's tree, and the dispatch's work root when the run is in a sibling worktree. */
function guardsOf(root: string, dispatchRoot: string | undefined, platform: NodeJS.Platform): string[] {
  const own = workRootGuards(root);
  if (dispatchRoot === undefined) return own;
  return [...own, ...workRootGuards(dispatchRoot).filter(dir => !own.some(known => samePath(known, dir, platform)))];
}

/**
 * Resolve a call into a spawnable plan. `root` must come from authorizeCwd (or, in a sibling worktree, `cwd` of authorizeRunCwd). Commands
 * win over scripts of the same name. Package.json scripts take no caller arguments
 * (`RunConfig` has no per-script knob): parameterised runs need a `commands` entry
 * declaring `args`, e.g. `{ "argv": ["npm", "run", "test", "--"], "args": ["test/*"] }`.
 * Caller arguments never name a path outside the work root, and an option-like one
 * (`-`, `@`, `+`) needs a pattern with the same lead; a `node` entry takes option-like
 * caller arguments only when its fixed argv starts with the script (QA-P13-1-1). `options.failuresReport` (#108): see
 * {@link RunPlanOptions}; any other entry is refused.
 */
export function planRun(input: RunInput, root: string, config: RunConfig, host: RunHost, options: RunPlanOptions = {}): RunPlan {
  const name = input.script;
  if (typeof name !== "string" || !RUN_NAME_RE.test(name)) throw refuse("invalid entry name");
  const args = validateRunArgs(input.args ?? []);
  const timeoutMs = effectiveTimeout(config.timeoutMs);
  const commands = config.commands ?? {};
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  let executable: string;
  let argv: string[];
  let shell: string | undefined;
  let guards: string[] | undefined;
  const guarded = () => (guards ??= guardsOf(root, options.dispatchRoot, host.platform));
  const npmrcOwner: NpmrcOwner = options.dispatchRoot === undefined ? "the work root's" : "the cwd's";
  const slotEnv = (host.slotEnv ?? slotEnvFor)(root, host.platform);
  if (command !== undefined) {
    if (!Array.isArray(command.argv) || command.argv.length === 0 || command.argv.some(part => typeof part !== "string" || part === "")) {
      throw refuse(`routing.run.commands.${name} has no valid argv`);
    }
    const patterns = command.args ?? [];
    if (args.length > 0 && patterns.length === 0) throw refuse(`"${name}" takes no caller arguments (its entry declares no args)`);
    args.forEach((arg, index) => {
      if (escapesWorkRoot(arg)) {
        throw refuse(`argument ${index + 1} names a path outside the ${options.dispatchRoot === undefined ? "work root" : "cwd's worktree"} (absolute, drive or "..")`);
      }
      if (!argAllowed(patterns, arg)) throw refuse(`argument ${index + 1} is not among the arguments "${name}" declares`);
    });
    const [program, ...fixed] = command.argv as string[];
    const pinned = pinnedProgram(program!);
    if (options.failuresReport !== undefined && pinned !== "npm") {
      throw refuse(`summary "failures" needs a vitest npm script; "${name}" is not an npm entry`);
    }
    if (pinned === "node") {
      if (args.some(arg => optionLead(arg) !== undefined) && (fixed.length === 0 || optionLead(fixed[0]!) !== undefined)) {
        throw refuse(`option-like arguments to the node command "${name}" need a fixed script first in its argv`);
      }
      executable = resolveNodeExecutable(host, guarded());
      argv = [...fixed, ...args];
    } else if (pinned === "npm") {
      refuseUncForShell(root, host.platform);
      const scripts = packageScripts(root, host.platform);
      checkNpmArgv(fixed, scripts, name);
      // Caller options before `--` would be npm flags and could undo the hardening flags.
      if (!fixed.includes("--") && args.some(arg => arg.startsWith("-"))) throw refuse(`option-like arguments to the npm command "${name}" need a "--" in its argv`);
      const separator = fixed.indexOf("--");
      const report = options.failuresReport === undefined ? [] : failuresReportArgs(options.failuresReport, scripts,
        fixed[0] === "run" || fixed[0] === "run-script" ? fixed[1] : fixed[0] === "test" ? "test" : undefined, name,
        [...(separator === -1 ? [] : fixed.slice(separator + 1)), ...args], separator !== -1);
      const launch = npmLaunch(root, host, guarded(), npmrcOwner);
      executable = launch.node;
      shell = launch.shell;
      argv = [launch.cli, ...launch.flags, ...fixed, ...args, ...report];
    } else {
      executable = slotToolExecutable(program!, slotEnv, host, guarded) ?? resolveCommandExecutable(program!, host, guarded());
      argv = [...fixed, ...args];
    }
  } else if (scriptAllowed(config.scripts ?? [], name)) {
    if (args.length > 0) throw refuse(`package.json scripts take no caller arguments; ${scriptArgumentsHint(config, name)}`);
    refuseUncForShell(root, host.platform);
    const scripts = packageScripts(root, host.platform);
    requireScript(scripts, name);
    const report = options.failuresReport === undefined ? [] : failuresReportArgs(options.failuresReport, scripts, name, name, [], false);
    const launch = npmLaunch(root, host, guarded(), npmrcOwner);
    executable = launch.node;
    shell = launch.shell;
    argv = [launch.cli, ...launch.flags, "run", name, ...report];
  } else {
    throw refuse(`"${name}" is not in routing.run.scripts or routing.run.commands`);
  }
  assertArgv(executable, argv, host.platform);
  if (shell === undefined && host.platform === "win32") {
    // ComSpec for anything the command starts: the validated system shell when one exists.
    try { shell = resolveSystemShell(host, guarded()); } catch { shell = undefined; }
  }
  return {
    kind: command !== undefined ? "command" : "script", name, executable, argv, cwd: root,
    env: applySlotEnv(runEnvironment(host.env, host.platform, shell, { guards: guarded() }), slotEnv, host.platform), timeoutMs,
  };
}

/** Drop the leading partial line (or token) of a tail window: the cut may fall inside a credential. */
export function dropLeadingPartial(text: string): string {
  const newline = text.indexOf("\n");
  if (newline !== -1) return text.slice(newline + 1);
  const space = text.search(/\s/);
  return space === -1 ? "" : text.slice(space + 1);
}

/** Cap decoded text at RUN_RENDERED_MAX_BYTES of UTF-8 (U+FFFD expansion, QA-P13-1-13). */
export function capRendered(text: string, max = RUN_RENDERED_MAX_BYTES): string {
  if (Buffer.byteLength(text) <= max) return text;
  const notice = `\n[router_run] rendered output capped at ${max} bytes (undecodable bytes expand when decoded)\n`;
  const kept = Buffer.from(text).subarray(0, Math.max(0, max - Buffer.byteLength(notice))).toString("utf8").replace(/\uFFFD+$/, "");
  return `${dropPartialCredential(kept)}${notice}`;
}

/**
 * Bounded, credential-redacted output: at each cut point the partial token is dropped
 * first (dropPartialCredential at the head's end, dropLeadingPartial at the tail's
 * start), then complete credentials are redacted (stripUrlUserinfo), then the notice.
 * When bytes were omitted, the stderr tail follows unless the shown text already holds
 * it (stdout and stderr have no relative order, see RUN_OUTPUT_BYTES). The decoded text
 * is capped again (capRendered).
 */
export function renderRunOutput(result: Pick<BoundedResult, "output" | "truncated" | "tail" | "omitted" | "stderrTail" | "stderrTotal">): string {
  const tail = result.tail ?? Buffer.alloc(0);
  const omitted = result.omitted ?? 0;
  if (!result.truncated || (omitted === 0 && result.tail !== undefined)) {
    return capRendered(stripUrlUserinfo(Buffer.concat([result.output, tail]).toString("utf8")));
  }
  const head = stripUrlUserinfo(dropPartialCredential(result.output.toString("utf8")));
  const rest = result.tail === undefined ? "" : stripUrlUserinfo(dropLeadingPartial(tail.toString("utf8")));
  const notice = `[router_run] output truncated: ${omitted > 0 ? `${omitted} bytes omitted; ` : ""}showing at most the first ${RUN_HEAD_BYTES} and the last ${RUN_TAIL_BYTES} bytes, `
    + `plus the last ${RUN_STDERR_TAIL_BYTES} bytes of stderr when not shown (bound ${RUN_OUTPUT_BYTES} bytes)`;
  const body = `${head}${head.endsWith("\n") || head === "" ? "" : "\n"}${notice}\n${rest}`;
  return capRendered(`${body}${stderrSection(result, body)}`);
}

/** The stderr tail of a cut run, unless the shown text already holds it. */
function stderrSection(result: Pick<BoundedResult, "omitted" | "stderrTail" | "stderrTotal">, shown: string): string {
  const raw = result.stderrTail;
  if (raw === undefined || raw.length === 0 || (result.omitted ?? 0) === 0) return "";
  let text = raw.toString("utf8");
  if ((result.stderrTotal ?? raw.length) > raw.length) text = dropLeadingPartial(text); // the window may start inside a credential
  text = stripUrlUserinfo(text);
  const trimmed = text.trim();
  if (trimmed === "" || shown.includes(trimmed)) return "";
  const label = `[router_run] stderr tail (last ${Buffer.byteLength(text)} bytes; stdout and stderr are separate pipes, so these lines may appear above out of order or have been omitted):`;
  return `${shown.endsWith("\n") || shown === "" ? "" : "\n"}${label}\n${text}${text.endsWith("\n") ? "" : "\n"}`;
}

function statusLine(plan: RunPlan, result: BoundedResult, ms: number): string {
  const duration = `${(ms / 1000).toFixed(1)} s`;
  const what = `${plan.kind === "script" ? "package.json script" : "command"} "${plan.name}"`;
  if (result.failure?.endsWith("timed out")) return `[router_run] ${what}: timed out after ${plan.timeoutMs} ms, process tree killed; exit code: none; duration ${duration}`;
  if (result.failure !== undefined) return `[router_run] ${what}: ${RUN_ABORTED_BY_HOST} after the command started (${RUN_ABORT_SOURCE}), process tree killed; exit code: none; duration ${duration}`;
  return `[router_run] ${what}: exit code: ${result.code ?? "none (killed by a signal)"}; duration ${duration}`;
}

/**
 * Spawn a plan (shell: false), bounded by time, abort and 64 KiB of output; never rejects on a timeout or abort. `text` is the
 * tool's answer; `status` (its first line) and `output` (the bounded output) are its parts, for a summary (#108).
 */
export async function executeRunPlan(plan: RunPlan, signal?: AbortSignal): Promise<{ result: BoundedResult; text: string; ms: number; status: string; output: string }> {
  const started = performance.now();
  const result = await spawnBounded(plan.executable, plan.argv, plan.cwd, {
    env: plan.env, timeoutMs: plan.timeoutMs, signal, maxBytes: RUN_HEAD_BYTES, tailBytes: RUN_TAIL_BYTES,
    mergeStderr: true, stderrTailBytes: RUN_STDERR_TAIL_BYTES, settleOnFailure: true, label: RUN_LABEL, killGroupOnSettle: true,
  });
  const ms = performance.now() - started;
  const output = renderRunOutput(result);
  const status = statusLine(plan, result, ms);
  return { result, ms, status, output, text: `${status}\n${output}${output.endsWith("\n") || output === "" ? "" : "\n"}` };
}

/** #108: a `summary: "failures"` report: its path and the OS temp directory read once for it (`os.tmpdir()` at the call). */
interface RunReport { readonly path: string; readonly tmp: string }

/**
 * #108: the answer of a `summary: "failures"` run: the report (only when the guard admits its path; its size is checked before
 * it is read, at most {@link RUN_REPORT_MAX_BYTES}) summarized, or why it could not be, with the output's last lines. The caller
 * deletes the report.
 */
function failuresAnswer(report: RunReport, cwd: string, run: { result: BoundedResult; status: string; output: string }): string {
  let text: string | undefined;
  let reason = "vitest wrote no report (it did not start, was stopped, or failed before reporting)";
  if (!runReportPathAllowed(report.path, report.tmp)) reason = "the report path was rejected";
  else {
    try {
      const size = statSync(report.path, { throwIfNoEntry: false })?.size;
      if (size !== undefined && size > RUN_REPORT_MAX_BYTES) reason = `the vitest report is larger than ${RUN_REPORT_MAX_BYTES / (1024 * 1024)} MiB`;
      else if (size !== undefined) text = readBounded(report.path, Math.max(1, size), "the vitest report");
    } catch (error) {
      reason = errorMessage(error);
    }
  }
  const parsed = text === undefined ? undefined : parseVitestReport(text, cwd);
  if (parsed !== undefined) return renderFailureSummary(run.status, parsed, run.result.failure === undefined ? run.result.code : null, run.output);
  return renderSummaryUnavailable(run.status, text === undefined ? reason : "the vitest report is not a vitest JSON report", run.output);
}

/**
 * Where a call with the `worktrees` dependency runs: the work root, or a sibling worktree that passed {@link authorizeRunCwd}, then the
 * `root=` admission (`admitWorkRoot`, handed git's recorded spelling too, L-B), then {@link authorizeRunCwd} again (L-A): a dispatch
 * bound to the sibling, or a lock taken on it, while the admission ran (it runs git) refuses the run, and so does a cwd that now names
 * another directory.
 */
async function runDirectory(worktrees: NonNullable<RunToolDeps["worktrees"]>, bound: string, asked: unknown, platform: NodeJS.Platform,
  sessionID: string): Promise<{ root: string; sibling?: string }> {
  const authorize = (): RunCwd => authorizeRunCwd(bound, asked, platform, {
    otherWorkRoots: () => worktrees.otherWorkRoots(sessionID),
    ...(worktrees.orchestratorDirectory === undefined ? {} : { orchestratorDirectory: worktrees.orchestratorDirectory }),
    ...(worktrees.fs === undefined ? {} : { fs: worktrees.fs }),
  });
  const first = authorize();
  if (first.cwd === first.root) return { root: first.root };
  // L1 (c): only a directory a dispatch's `root=` could bind (routing.workRoots, the worktree list, cross-repo admission).
  const why = await worktrees.admitWorkRoot(first.cwd, sessionID, first.listed ?? first.cwd);
  if (why !== undefined) throw refuse(`cwd is not an admissible work root (${first.cwd}): ${why}`);
  const again = authorize();
  if (again.root !== first.root || again.cwd !== first.cwd) throw refuse(notWorkRoot(again.root));
  return { root: first.root, sibling: first.cwd };
}

/** The line naming the sibling worktree a run was admitted in: first in its answer, last in an error after the admission. */
function siblingCwdLine(cwd: string): string {
  return `[router_run] cwd: ${cwd} (linked worktree of this dispatch's repository)`;
}

/** The tool description's sentence about `cwd`: the work root only, or (the `worktrees` opt-in) a sibling worktree too. */
const CWD_DESCRIPTION = "cwd must be the dispatch's work root.";
const CWD_WORKTREES_DESCRIPTION = "cwd must be the dispatch's work root or the top level of another linked worktree of the same repository "
  + "(never the main checkout, another repository, a locked worktree or another dispatch's work root). In a worktree the run uses that worktree's own package.json, "
  + "arguments stay inside it, and the answer starts with a cwd line.";

/**
 * The `router_run` tool (not registered here: P2.1 registers it for roles whose grant
 * holds exec, with the bound work-root resolver). Errors and refusals are returned as
 * `[router_run] error: …` text, redacted, never thrown into the session; a non-zero exit
 * is a normal result.
 */
export function routerRunTool(deps: RunToolDeps) {
  const shape = {
    script: tool.schema.string().min(1).max(200),
    args: tool.schema.array(tool.schema.string().max(200)).max(RUN_MAX_ARGS).optional(),
    cwd: tool.schema.string().min(1).max(4096),
    summary: tool.schema.enum(["failures"]).optional(),
  };
  // #108 slice 4: `force` is accepted only where it is declared (answers deduplicated).
  const inputSchema = deps.dedupe === true
    ? tool.schema.object({ ...shape, force: tool.schema.boolean().optional() }).strict()
    : tool.schema.object(shape).strict();
  return tool({
    description: "Run one allowlisted package.json script or configured command in this dispatch's work root and report its exit code. "
      + "No shell is spawned by the tool; arguments are accepted only when the entry declares them, each 1-200 characters of [A-Za-z0-9_./:=@+-], never a path outside the work root. "
      + (deps.worktrees === undefined ? CWD_DESCRIPTION : CWD_WORKTREES_DESCRIPTION)
      + " Output (stdout and stderr) is bounded to 64 KiB; URL credentials in it are redacted (best effort, not a secret scanner) "
      + "and credential-like environment variables are not passed to the run; agents and credential stores (ssh-agent, git credential helpers, "
      + "cloud CLI caches in the home directory) stay reachable to scripts. The run is time-limited."
      + " With summary \"failures\" (vitest npm scripts only) the answer is the test counts and the failing tests grouped by file, within 4 KiB."
      + argumentCommandsDescription(deps.config()),
    args: {
      script: tool.schema.string().describe("Entry name: a script listed in routing.run.scripts (e.g. test, typecheck) or a routing.run.commands entry"),
      args: tool.schema.array(tool.schema.string()).optional().describe("Arguments, only for command entries that declare them"),
      cwd: tool.schema.string().describe(deps.worktrees === undefined ? "Absolute path of the dispatch's work root"
        : "Absolute path of the dispatch's work root, or of the top level of another linked worktree of the same repository"),
      summary: tool.schema.enum(["failures"]).optional()
        .describe("failures: for an entry running a vitest npm script, return the counts and each failing test (first error block) instead of the raw output"),
      ...(deps.dedupe === true ? { force: tool.schema.boolean().optional().describe(FORCE_ARG_DESCRIPTION) } : {}),
    },
    async execute(input, context) {
      // #108 slice 4: the call's dedup key, once known; an error answer forgets it, a refusal before it is known forgets the
      // session's router_run entries.
      let dedupKey: AnswerKey | undefined;
      // A sibling worktree once admitted: an error after that names it too (its first line stays `[router_run] error: …`).
      let admittedSibling: string | undefined;
      try {
        const platform = deps.platform ?? process.platform;
        // Authority first (P-10, I9, QA-P13-2-8): nothing else is looked at for an unbound session.
        const answer = checkWorkRootAnswer(deps.resolveWorkRoot(context.sessionID));
        if (!answer.role) throw refuse("router_run is only available to role sessions (this session is not one)");
        if (answer.root === null) throw refuse("this session has no bound work root (I9); router_run only runs in a dispatch's work root");
        const asked = (input as { cwd?: unknown } | undefined)?.cwd;
        const worktrees = deps.worktrees;
        // Without `worktrees`: the work root only. With it: or the top level of another linked worktree of its repository.
        const placed: { root: string; sibling?: string } = worktrees === undefined
          ? { root: authorizeCwd(answer.root, asked, platform) }
          : await runDirectory(worktrees, answer.root, asked, platform, context.sessionID);
        const { root, sibling } = placed;
        admittedSibling = sibling;
        // A sibling worktree's runs name it first: the agent sees where the command ran (the work root's answers are unchanged).
        const where = sibling === undefined ? "" : `${siblingCwdLine(sibling)}\n`;
        const parsed = inputSchema.parse(input);
        if (deps.dedupe === true) {
          // `cwd` names `sibling ?? root` (authorizeRunCwd), whose real path is in the key; however it was spelled, it is the same call.
          dedupKey = { sessionID: context.sessionID, tool: RUN_TOOL_NAME, via: { kind: "workRoot" }, root: sibling ?? root, args: canonicalArgs(parsed, { args: [] }, ["cwd"]) };
        }
        // #108: opt-in; the report path is router-named in the OS temp directory (read once) and deleted once the run settles. A path
        // the guard would not admit (a relative TEMP/TMPDIR) is refused before planning, so no report can land in the work root.
        let report: RunReport | undefined;
        if (parsed.summary === "failures") {
          const tmp = tmpdir();
          report = { path: newRunReportPath(tmp), tmp };
          if (!runReportPathAllowed(report.path, tmp)) {
            throw refuse(`summary "failures" needs an absolute OS temp directory for its report (it is "${tmp}"; check TEMP, TMP or TMPDIR)`);
          }
        }
        try {
          const plan = planRun(parsed, sibling ?? root, deps.config(), {
            platform, env: deps.env ?? process.env,
            ...(deps.nodeExecPath !== undefined ? { nodeExecPath: deps.nodeExecPath } : {}),
          }, { ...(report === undefined ? {} : { failuresReport: report.path }), ...(sibling === undefined ? {} : { dispatchRoot: root }) });
          const at = Date.now();
          // Checked synchronously right before the spawn (spawnBounded checks it again at once): who aborted, and that nothing ran.
          if (abortedNow(context.abort)) throw new Error(RUN_ABORTED_BEFORE_START);
          const run = await executeRunPlan(plan, context.abort);
          const exitCode = run.result.failure === undefined ? run.result.code : null;
          try { deps.recordRun?.({ sessionID: context.sessionID, script: plan.name, exitCode, at, cwd: sibling ?? root }); } catch (error) {
            console.warn(`[model-router] router_run: could not record the run (${errorMessage(error)})`);
          }
          const body = report === undefined ? run.text : failuresAnswer(report, plan.cwd, run);
          const text = `${where}${body}`;
          // #108 slice 4: compared without the status line's duration; the stub keeps this run's status line (and the cwd line of a
          // sibling worktree). An answer given after the call was aborted may never reach the model: it is not stored.
          return dedupKey === undefined ? text : dedupeAnswer(dedupKey, text, {
            force: "force" in parsed && parsed.force === true, compared: `${where}${withoutRunDuration(body)}`,
            stub: () => `${where}${run.status}\n${RUN_UNCHANGED_NOTE}\n`,
            aborted: abortedNow(context.abort),
          });
        } finally {
          if (report !== undefined && runReportPathAllowed(report.path, report.tmp)) {
            try { unlinkSync(report.path); } catch { /* missing (no report written) or already gone */ }
          }
        }
      } catch (error) {
        if (dedupKey !== undefined) forgetAnswer(dedupKey);
        else if (deps.dedupe === true) forgetToolAnswers(context.sessionID, RUN_TOOL_NAME);
        const prefix = error instanceof RunRefused ? "refused: " : "";
        const where = admittedSibling === undefined ? "" : `\n${siblingCwdLine(admittedSibling)}`;
        return `[router_run] error: ${prefix}${stripUrlUserinfo(errorMessage(error))}${where}`;
      }
    },
  });
}
