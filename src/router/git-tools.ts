import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { tool } from "@opencode-ai/plugin";
import { canonicalArgs, dedupeAnswer, forgetAnswer, forgetToolAnswers, FORCE_ARG_DESCRIPTION, gitUnchangedStub, type AnswerKey } from "./answer-dedup";
import {
  DIFF_SUMMARY_THRESHOLD_BYTES, diffSummaryShown, entryExcludedKind, excludedListShown, pairRawEntries, parseNumstat, parseRawDiff, renderDiffSummary,
  renderExcludedList, type NumstatEntry, type RawEntry, type SummaryEntry, type SummaryHandles, type SummaryReason,
} from "./diff-summary";
import {
  expandable, HANDLE_RE, isBlobId, lookupHandle, MAX_BLOB_BYTES, mintHandle, parseLineRange, renderExpansion, sideProblem, type HandleTarget,
  type HandleVia, type WorktreeStat,
} from "./diff-handles";
import { filterSensitiveDiff, isSensitivePath, sensitiveGitPathspecs } from "./sensitive-paths";
import { endLiveTrees, liveRoot, TREE_KILL_TIMEOUT_MS, treeKillShortfall } from "../verify/exec";

export const GIT_OPERATIONS = ["status", "log", "diff", "show", "blame", "ls_files"] as const;
export type GitOperation = typeof GIT_OPERATIONS[number];
export const GIT_TOOL_NAMES = GIT_OPERATIONS.map(name => `router_git_${name}`);
export interface GitInput { path?: string; ref?: string; limit?: number; mode?: "patch" | "stat" | "name-only" | "cached" }
/** Extra inspection context: the session's project worktree (discovery boundary) and pre-resolved executables. */
export interface GitInspectOptions {
  worktree?: string; executables?: readonly string[]; guards?: readonly string[];
  /**
   * Role mode: `directory` is the bound work root. QA-G-A2-2: its `.git` pointers are checked before anything is spawned (no
   * network/device pointer), the git directories git reports must be the ones they name, a linked worktree's admin directory
   * must point back to the root, and with `dispatchRepository` (the directory whose repository listed the worktrees at
   * dispatch) the common directory must be that repository's. QA-G-A2-4: paths and output are limited to the work root.
   */
  role?: { dispatchRepository?: string };
  /**
   * Phase 2.1 (leases): a git search lists paths (`ls_files`). With this set, the listed repository-relative paths (`/`-separated, as
   * git prints them) go through it and only `kept` is shown; a non-empty `note` is appended as the last line. It runs on the
   * decoded path list (the same names `ls-files -z` reports), so a name git would quote is matched by its real spelling. A throwing
   * filter fails the call closed (nothing is listed).
   */
  filterSearch?: (root: string, paths: readonly string[]) => { kept: readonly string[]; note?: string };
  /** Absolute `Date.now()` deadline shared with the caller (a `root` resolution, SD-3b-8); without it a fresh 15 s budget starts. */
  deadlineAt?: number;
  /**
   * #108 (OpenCode v2 roles mode, role sessions only): a `diff` without `path` in mode `patch` or `cached` lists the files whose
   * content is excluded (diff-summary.ts) instead of their hunks, and is summarized when its patch exceeds 8 KiB. Absent: unchanged.
   */
  summary?: boolean;
  /**
   * #108 slice 3 (with `summary`): mints the `gd_` handle of a file version a summary or excluded list shows (diff-handles.ts),
   * bound by the caller to the session (`context.sessionID`) and the way it reached the repository. Absent: no handles.
   */
  mintHandle?: (target: HandleTarget) => string | undefined;
}

const MAX_BYTES = 64 * 1024;
const DEADLINE_MS = 15_000;
/**
 * POSIX: after a kill is requested, fall back to child.kill() if the process has not exited yet. Windows (#256): the
 * tree kill does that once it reported: a child killed first could free its pid before the kill pins it, and its tree
 * would be out of reach.
 */
const KILL_FALLBACK_MS = 500;
/** After a kill is requested: settle even if neither `exit` nor `close` arrives. */
const SETTLE_GRACE_MS = 1_000;
/** After `exit`: how long helpers that inherited the pipes may keep `close` from firing. */
const DRAIN_AFTER_KILL_MS = 200;
const DRAIN_AFTER_EXIT_MS = 1_000;
/** How long a settled call waits for the tree kill to finish removing the tree. */
const KILL_WAIT_MS = 300;
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
// Linear grouping below makes 100k directories cheap; the shared deadline still bounds I/O.
const MAX_LINK_CHECKS = 100_000;
const MAX_LINKED_EXCLUDES = 200;
const LSTAT_BATCH = 64;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const DRIVER_KEYS = /^(filter|diff)\.(.+)\.(clean|smudge|process|textconv|command)$/;
const REPOSITORY_QUERY = "^((filter|diff)\\..+\\.(clean|smudge|process|textconv|command)|core\\.(autocrlf|eol|safecrlf|longpaths|quotepath))$";
const INHERITED_QUERY = "^(core\\.(autocrlf|eol|safecrlf|longpaths|quotepath)|safe\\.directory)$";
const BOOLEAN = /^(true|false|yes|no|on|off|1|0)$/i;
/** Non-executing settings Git for Windows commonly keeps in system/global config (G9). Nothing here can name a program. */
const INHERITED_VALUES = new Map<string, RegExp>([
  ["core.autocrlf", /^(true|false|input|yes|no|on|off|1|0)$/i],
  ["core.eol", /^(lf|crlf|native)$/i],
  ["core.safecrlf", /^(true|false|warn|yes|no|on|off|1|0)$/i],
  ["core.longpaths", BOOLEAN],
  ["core.quotepath", BOOLEAN],
  ["safe.directory", /^[^\x00-\x1f\x7f]{0,4096}$/],
]);
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;
const WINDOWS_SPOOF = /[\u00a0\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

export function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+\s*/g, " ");
}

/** lstat that reports a missing path (or a file used as a directory) as undefined. */
function lstatOrUndefined(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

const DRIVER_QUERY_TIMEOUT = "Git driver configuration query timed out";

/**
 * Async stat (following links): false for a missing path, a dangling link or a file used as a directory; any other error
 * throws. With `deadline` (a `performance.now()` value) a stat still pending then, or a deadline already past, throws.
 */
async function includeTargetExists(path: string, deadline: number | undefined): Promise<boolean> {
  return (await statWithin(path, deadline, true)) !== undefined;
}

/** {@link includeTargetExists}'s bounded stat, returning the stats (undefined: missing); `follow: false` is an lstat. */
async function statWithin(path: string, deadline: number | undefined, follow: boolean): Promise<Stats | undefined> {
  const remaining = deadline === undefined ? undefined : deadline - performance.now();
  if (remaining !== undefined && remaining <= 0) throw new Error(DRIVER_QUERY_TIMEOUT);
  const found = (follow ? stat(path) : lstat(path)).then(stats => stats, (error: unknown) => {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw error;
  });
  if (remaining === undefined) return found;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(DRIVER_QUERY_TIMEOUT)), remaining); });
  try { return await Promise.race([found, expired]); } finally { clearTimeout(timer); }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
    throw error;
  }
}

function realpath(path: string): string { return realpathSync.native(path); }

export function validateRef(ref: string): string {
  if (!ref || ref.length > 200 || ref.startsWith("-") || !/^[A-Za-z0-9._/@{}~^-]+$/.test(ref)) {
    throw new Error("Invalid git ref: use at most 200 ref characters, never an option or rev:path; use read for sensitive files (asks for approval)");
  }
  return ref;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel);
}

/** A validated repository-relative path (`/`-separated) is `scope` or below it; case-insensitive on win32 (QA-G-A2-4). */
function withinScope(path: string, scope: string): boolean {
  const fold = (part: string) => (process.platform === "win32" ? part.toLowerCase() : part);
  const parts = path.split("/").filter(part => part !== "" && part !== ".");
  return scope.split("/").filter(part => part !== "").every((part, index) => parts[index] !== undefined && fold(parts[index]!) === fold(part));
}

/**
 * Literal repo-relative paths only. Existing ancestors are checked too: none may
 * resolve outside the repository or be a symlink/junction (G5), and on Windows
 * device names, trailing dots/spaces and spoofing characters are rejected (G13).
 */
export function validatePath(root: string, path: string, platform: NodeJS.Platform = process.platform): string {
  if (!path || path.length > 4096 || path.startsWith("-") || /[\x00-\x1f:]/.test(path)
    || isAbsolute(path) || win32.isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
    throw new Error("Invalid git path: expected a relative path inside the repository");
  }
  const normalized = path.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(part => part !== "" && part !== ".");
  if (platform === "win32") {
    if (WINDOWS_SPOOF.test(path)) throw new Error("Invalid git path: no-break space or bidirectional control character");
    for (const part of parts) {
      if (/[. ]$/.test(part)) throw new Error("Invalid git path: trailing dot or space in a path component");
      if (WINDOWS_DEVICE.test(part.split(".")[0]!.trimEnd())) throw new Error("Invalid git path: reserved Windows device name");
    }
  }
  const absolute = resolve(root, normalized);
  if (!inside(root, absolute)) throw new Error("Git path escapes repository");
  let ancestor = absolute;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
  if (!inside(realpath(root), realpath(ancestor))) throw new Error("Git path symlink escapes repository");
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stats = lstatOrUndefined(current);
    if (!stats) break;
    if (stats.isSymbolicLink() && (index < parts.length - 1 || isDirectory(current))) {
      throw new Error("Git path crosses a symlinked or junction directory");
    }
  }
  return normalized;
}

function strippedEnvironment(): NodeJS.ProcessEnv {
  // Inherited GIT_CONFIG_COUNT/KEY/VALUE, GIT_DIR, tracing, helpers and alternate
  // object directories must not redirect inspection or re-enable executable config.
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
}

export function gitEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  // Pathspecs carry explicit `:(literal)` magic instead of GIT_LITERAL_PATHSPECS, so
  // the tools can add `:(exclude,literal)` pathspecs for linked directories (G5).
  return { ...strippedEnvironment(), GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: NULL_DEVICE, GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat", GIT_NO_LAZY_FETCH: "1", ...extra };
}

/**
 * Every transport refused on the command line. A repository's `protocol.<name>.allow=always` beats a
 * generic `protocol.allow=never`, and GIT_NO_LAZY_FETCH is honoured only from git 2.44, so a partial
 * clone's promisor (an `ext::` command, say) could otherwise run on a lazy fetch. Command-line `-c`
 * overrides repository config; no router git call needs a transport. A repository's own `protocol.<name>.allow` for any other
 * name (a remote helper) is set to `never` by {@link repositoryOnlyDriverArgs}.
 */
export const PROTOCOL_HARDENING: readonly string[] = Object.freeze(["ext", "file", "ssh", "git", "http", "https", "ftp", "ftps"]
  .flatMap(name => ["-c", `protocol.${name}.allow=never`]).concat(["-c", "protocol.allow=never"]));

export function hardeningArgs(): string[] {
  return ["--no-optional-locks", "--no-pager", "-c", "core.pager=cat", "-c", "core.fsmonitor=false", "-c", "diff.external=",
    "-c", `core.hooksPath=${NULL_DEVICE}`, ...PROTOCOL_HARDENING,
    "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "color.ui=false",
    // G2: signature display would run gpg.program; blank every signing program too (and the ssh key lookup command).
    "-c", "log.showSignature=false", "-c", "gpg.program=", "-c", "gpg.ssh.program=", "-c", "gpg.x509.program=",
    "-c", "gpg.ssh.defaultKeyCommand=",
    // G3: diff's opportunistic index refresh writes .git even with --no-optional-locks.
    "-c", "diff.autoRefreshIndex=false", "-c", "core.splitIndex=false", "-c", "index.threads=1"];
}

/**
 * The read prefix of a router-run git in the work root that keeps git's own index semantics (the default work-root snapshot,
 * the reference runner): no fsmonitor, no hooks (the `hardeningArgs()` null-device hooksPath, so no `post-index-change` on an
 * index write), no ssh key lookup command, no external diff (defence in depth: every patch diff also passes `--no-ext-diff`),
 * no transport. Unlike `hardeningArgs()` it keeps `diff.autoRefreshIndex`: turning the refresh off would show stat-only dirty
 * files in `diff HEAD` and change the snapshot's fingerprint. A later `-c core.hooksPath=…` still wins over the null device.
 */
export function workRootReadArgs(): string[] {
  return ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${NULL_DEVICE}`, "-c", "gpg.ssh.defaultKeyCommand=", "-c", "diff.external=",
    ...PROTOCOL_HARDENING];
}

/**
 * Repository settings through which a work-root git could run a program: filter clean/smudge/process and merge drivers,
 * `protocol.<name>.allow` (a remote helper), and the include directives that can bring more of them in.
 */
const REPOSITORY_DRIVER_QUERY = "^(filter\\..+\\.(clean|smudge|process)|merge\\..+\\.driver|protocol\\..+\\.allow|include\\.path|includeif\\..+\\.path)$";
/**
 * #184: what a forwarded filter or merge program (git-lfs) runs, registers or writes to from a key it reads, matched against
 * the key as git-lfs derives it (see {@link derivedKeys}) and folded (see {@link foldings}), as a superset of git-lfs's own
 * matches: an extension's `clean`/`smudge` (any `lfs.*.clean|smudge`), a custom transfer agent's path or args (git-lfs finds
 * agents with an unanchored `lfs.customtransfer.([^.]+).path` and passes path and args to `sh -c`: any key holding
 * `customtransfer` and later `path` or `args`), the standalone agent that selects one (also per URL), `core.sshCommand`,
 * `core.askPass`, and `lfs.storage` (where git-lfs writes objects). `s`: a CR in a key still matches, and is then refused.
 */
const LFS_PROGRAM_SETTING = /^lfs\..+\.(?:clean|smudge)$|customtransfer.*(?:path|args)|standalonetransferagent|^core\.(?:sshcommand|askpass)$|^lfs\.storage$/s;
/** `credential.helper` and `credential.<url>.helper`: git runs every value, not only the last, so one `-c credential.helper=` resets them. */
const CREDENTIAL_HELPER_SETTING = /^credential\..*helper$/s;
/**
 * Exactly an extension's command as git-lfs reads it (`lfs.extension.<name>.clean|smudge`, four parts once folded): git-lfs
 * never takes one from `.lfsconfig` (its safe-key filter drops it), and blanking it there would register an extension with no
 * command in git's configuration, failing every LFS write. Only such a `.lfsconfig` key is left out of the blanking.
 */
const LFS_EXTENSION_COMMAND = /^lfs\.extension\.[^.]+\.(?:clean|smudge)$/s;
/**
 * Any include directive, any letter or byte in its condition (`s`): in a `.lfsconfig` (git-lfs has git read the file with
 * `--includes`), and in the repository's configuration when forwarding.
 */
const ANY_INCLUDE_KEY = /^(?:include|includeif\..*)\.path$/s;
/**
 * #184: config-based hooks (`hook.<name>.command`, attached to an event by `hook.<name>.event`; git 2.56 runs them), which no
 * `core.hooksPath` disables and no verified `-c` setting turns off. Matched folded; `s`: any byte in the name.
 */
const HOOK_SETTING = /^hook\..+\.(?:command|event)$/s;
/**
 * The verification snapshot's and reference's hook pre-check ({@link DRIVER_SCOPE_ARGS}' format; their own listing is
 * unchanged): every `hook.<name>.command|event`, includes followed as git follows them now. Exit 1: none.
 */
export const HOOK_SCOPE_ARGS: readonly string[] = Object.freeze(["config", "-z", "--show-scope", "--show-origin", "--get-regexp", "^hook\\..+\\.(command|event)$"]);
/** What a verification include read lists: the repository driver query's keys and every config-based hook setting. */
const INCLUDE_READ_QUERY = "^(filter\\..+\\.(clean|smudge|process)|merge\\..+\\.driver|protocol\\..+\\.allow|include\\.path|includeif\\..+\\.path|hook\\..+\\.(command|event))$";
/**
 * A key `-c <key>=` names exactly as git stores it: a lowercase section of letters, digits and `-`, an optional subsection
 * (anything but a line break, NUL or U+FFFD, checked apart), and a lowercase variable that starts with a letter. `-c`
 * lowercases a section or variable, so a key spelled otherwise would blank another key.
 */
const PASSABLE_KEY = /^[a-z0-9-]+(?:\.[^]*)?\.[a-z][a-z0-9-]*$/;
const DRIVER_KEY = /^(?:filter\.(.+)\.(?:clean|smudge|process|required)|merge\..+\.driver)$/;
/** A driver key that names a program; `filter.<name>.required` names none and is never blanked. */
const PROGRAM_KEY = /^(?:filter\.(.+)\.(?:clean|smudge|process)|merge\..+\.driver)$/;
const PROTOCOL_KEY = /^protocol\..+\.allow$/;
const INCLUDE_KEY = /^(?:include\.path|includeif\..+\.path)$/;
/** The configuration scopes the user controls; every other scope (local, worktree, an unknown one) is the repository's. */
const USER_SCOPES: ReadonlySet<string> = new Set(["system", "global", "command"]);
/** git's own include depth bound (MAX_INCLUDE_DEPTH), and the include targets one listing reads at most. */
const MAX_INCLUDE_DEPTH = 10;
const MAX_INCLUDE_TARGETS = 50;

/**
 * Every driver/protocol/include setting with the scope and origin that set it (`git config --show-scope --show-origin`, git
 * >= 2.26), NUL-separated: `<scope>\0<origin>\0<key>\n<value>\0`. Exit 1: none is set. Parsed by {@link parseDriverListing}.
 */
export const DRIVER_SCOPE_ARGS: readonly string[] = Object.freeze(["config", "-z", "--show-scope", "--show-origin", "--get-regexp", REPOSITORY_DRIVER_QUERY]);
/**
 * The listing of a call that forwards the user's drivers (`forwardUser`, see {@link repositoryOnlyDriverArgs}): every setting,
 * in {@link DRIVER_SCOPE_ARGS}'s format, so the drivers to forward (`filter.<name>.required` too) and every repository line
 * git-lfs could read (#184, any key and value) come from one listing.
 */
const FORWARD_SCOPE_ARGS: readonly string[] = Object.freeze(["config", "-z", "--show-scope", "--show-origin", "--list"]);

/** One configuration entry; `value` is undefined for a value-less key. */
export interface ConfigEntry { readonly key: string; readonly value: string | undefined }
/** One entry of a {@link DRIVER_SCOPE_ARGS} listing; `value` is undefined for a value-less key. */
export interface DriverEntry extends ConfigEntry { readonly scope: string; readonly origin: string }

function splitConfigEntry(field: string): { key: string; value: string | undefined } {
  const newline = field.indexOf("\n");
  return newline === -1 ? { key: field, value: undefined } : { key: field.slice(0, newline), value: field.slice(newline + 1) };
}

/** The entries of a {@link DRIVER_SCOPE_ARGS} listing, in git's order (a later value of a key wins). */
export function parseDriverListing(listing: string): DriverEntry[] {
  const fields = listing.split("\0");
  const entries: DriverEntry[] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    entries.push({ scope: fields[index]!, origin: fields[index + 1]!, ...splitConfigEntry(fields[index + 2]!) });
  }
  return entries;
}

/**
 * Router-run git in the work root must not run a program the repository configured. From a {@link DRIVER_SCOPE_ARGS} listing
 * (and the `included` driver/protocol keys of every repository include target, whatever its condition):
 * - `-c <key>=` for every filter clean/smudge/process and merge driver whose effective value comes from the repository's own
 *   configuration (local, worktree, or a file those include), and for every included one, unless the value is also set,
 *   identically, in the system, global or command-line configuration. A global LFS filter and its `git lfs install --local`
 *   copy are kept; a repository without its own drivers gets no arguments.
 * - a blanked filter gets `-c filter.<name>.required=<required>`: `false` for a read-only snapshot (as `inspectGit`), `true`
 *   where git writes (the executor, the reference), so git refuses instead of storing or checking out unfiltered content.
 * - `-c protocol.<name>.allow=never` for every `protocol.<name>.allow` the repository sets.
 * - with `forwardUser` (the executor, whose git hides the system and global configuration), first `-c <key>=<value>` for every
 *   filter clean/smudge/process/required and merge driver whose effective value comes from the system, global or command-line
 *   configuration, so the call runs the filter programs plain git would run (a global Git LFS filter, #162). Nothing of a
 *   filter with a blanked key, and no blanked merge driver, is forwarded; nothing is ever forwarded from the repository's
 *   configuration. A user key `-c` would not pass on as git read it (see {@link UNFORWARDABLE}) is not forwarded: it is
 *   blanked (a `required` key is not: blank reads as false) and its filter gets `required=true` whatever `required` is, so
 *   git refuses only where that filter is used; no other key of that filter is forwarded.
 * - with `forwardUser`, last, every setting of the repository's configuration (the listing's repository scopes, `included`)
 *   and of its `.lfsconfig` (`lfsconfig`) a forwarded filter program (git-lfs) would run, register or write to from is
 *   neutralized (#184, see {@link repositoryProgramArgs}).
 * Throws when a key cannot be blanked (`-c` splits at the first `=`), and when a key to forward has a `=` in its name.
 */
export function repositoryOnlyDriverArgs(listing: string, options: {
  required?: boolean; forwardUser?: boolean; included?: readonly ConfigEntry[]; lfsconfig?: readonly ConfigEntry[];
} = {}): string[] {
  const userValues = new Map<string, Set<string>>();
  const effective = new Map<string, { scope: string; value: string | undefined }>();
  const protocols = new Set<string>();
  for (const { scope, key, value } of parseDriverListing(listing)) {
    const user = USER_SCOPES.has(scope);
    if (PROTOCOL_KEY.test(key)) {
      if (!user) protocols.add(key);
      continue;
    }
    if (!DRIVER_KEY.test(key)) continue;
    // A value-less key (boolean true) names no program git could run; it never matches a user value.
    if (user && value !== undefined) {
      const values = userValues.get(key) ?? new Set<string>();
      values.add(value);
      userValues.set(key, values);
    }
    effective.set(key, { scope, value }); // the last value wins, as for git
  }
  const trusted = (key: string, value: string | undefined) => value !== undefined && userValues.get(key)?.has(value) === true;
  const blank = new Set<string>();
  for (const [key, { scope, value }] of effective) if (PROGRAM_KEY.test(key) && !USER_SCOPES.has(scope) && !trusted(key, value)) blank.add(key);
  for (const { key, value } of options.included ?? []) {
    if (PROTOCOL_KEY.test(key)) protocols.add(key);
    else if (PROGRAM_KEY.test(key) && !trusted(key, value)) blank.add(key);
  }
  const { args, refused }: { args: string[]; refused: readonly string[] } =
    options.forwardUser === true ? forwardedUserDrivers(effective, blank) : { args: [], refused: [] };
  const filters = new Set<string>();
  const refuse = () => new Error("Refusing repository: a filter/merge driver or protocol name contains '=' and cannot be neutralized");
  for (const key of blank) {
    if (key.includes("=")) throw refuse();
    args.push("-c", `${key}=`);
    const filter = /^filter\.(.+)\.(?:clean|smudge|process)$/.exec(key);
    if (filter) filters.add(`filter.${filter[1]}.required=${options.required === true}`);
  }
  for (const setting of filters) args.push("-c", setting);
  const refusedFilters = new Set<string>();
  for (const key of refused) {
    if (PROGRAM_KEY.test(key)) args.push("-c", `${key}=`);
    const name = DRIVER_KEY.exec(key)?.[1];
    if (name !== undefined) refusedFilters.add(`filter.${name}.required=true`);
  }
  for (const setting of refusedFilters) args.push("-c", setting);
  for (const key of protocols) {
    if (key.includes("=")) throw refuse();
    args.push("-c", `${key}=never`);
  }
  if (options.forwardUser === true) {
    const repository = parseDriverListing(listing).filter(({ scope }) => !USER_SCOPES.has(scope));
    args.push(...repositoryProgramArgs([...repository, ...(options.included ?? [])], options.lfsconfig ?? []));
  }
  return args;
}

/**
 * The keys git-lfs reads from one entry: it lists the configuration with `git config -l` (no `-z`), splits the output at line
 * breaks and each line at its first `=`. A key holding `=`, or a value holding a line break, so yields keys git never set.
 */
function derivedKeys(key: string, value: string | undefined): string[] {
  const keys: string[] = [];
  for (const line of (value === undefined ? key : `${key}=${value}`).split("\n")) {
    const equals = line.indexOf("=");
    if (equals !== -1) keys.push(line.slice(0, equals));
  }
  return keys;
}

/**
 * A key as a case-insensitive reader may fold it: Go's `strings.ToLower` (simple case mapping: U+0130 to `i`, U+212A to `k`,
 * as JavaScript per code point otherwise) and, as a superset, JavaScript's `toLowerCase`. git-lfs 3.7.0 takes keys as git
 * prints them; an older or later one that lowercases them is covered too.
 */
function foldings(key: string): string[] {
  return [Array.from(key, letter => (letter === "\u0130" ? "i" : letter.toLowerCase())).join(""), key.toLowerCase()];
}

/**
 * The #184 part of {@link repositoryOnlyDriverArgs} (`forwardUser`). A forwarded filter or merge program (git-lfs) runs in the
 * call's environment and reads the repository's configuration and its `.lfsconfig` itself, line by line (see
 * {@link derivedKeys}). For every key so derived from a `repository` or `lfsconfig` entry that matches
 * {@link LFS_PROGRAM_SETTING} once folded (from `lfsconfig`, not {@link LFS_EXTENSION_COMMAND}): `-c <key>=`, spelled as
 * derived (git-lfs takes a key's last value, git-lfs reads git's configuration after its
 * `.lfsconfig`, and the command line comes last, so the blank wins). A credential helper ({@link CREDENTIAL_HELPER_SETTING}, as
 * git or git-lfs reads it) gets one `-c credential.helper=`, which resets git's helper list. Nothing is kept for being also
 * the user's: the executor's git hides the user's values, so git-lfs could only see the repository's copy. Throws (fail closed)
 * for a key `-c` cannot name ({@link PASSABLE_KEY}: a CR, U+FFFD for a byte that is not UTF-8, a malformed section or name,
 * a section or variable that is not lowercase).
 */
function repositoryProgramArgs(repository: readonly ConfigEntry[], lfsconfig: readonly ConfigEntry[]): string[] {
  const blank = new Set<string>();
  let helpers = false;
  const matches = (pattern: RegExp, key: string) => foldings(key).some(folded => pattern.test(folded));
  for (const [entries, fromLfsconfig] of [[repository, false], [lfsconfig, true]] as const) {
    for (const { key, value } of entries) {
      if (matches(CREDENTIAL_HELPER_SETTING, key)) helpers = true;
      for (const derived of derivedKeys(key, value)) {
        if (matches(CREDENTIAL_HELPER_SETTING, derived)) helpers = true;
        else if (fromLfsconfig && matches(LFS_EXTENSION_COMMAND, derived)) continue;
        else if (matches(LFS_PROGRAM_SETTING, derived)) blank.add(derived);
      }
    }
  }
  const args: string[] = [];
  for (const key of blank) {
    if (UNFORWARDABLE.test(key) || !PASSABLE_KEY.test(key)) {
      throw new Error("Refusing repository: a key git-lfs would read as an lfs, core.sshCommand or core.askPass setting cannot be passed with -c to neutralize it");
    }
    args.push("-c", `${key}=`);
  }
  if (helpers) args.push("-c", "credential.helper=");
  return args;
}

/**
 * What a forwarded key or value must not hold: a line break or NUL, which `-c` would not pass on as git read it, or U+FFFD.
 * Listings are decoded as UTF-8 (`toString("utf8")`), so a byte that is not UTF-8 reads as U+FFFD, and forwarding that value
 * would name another command (a literal U+FFFD is refused the same way, fail closed).
 */
const UNFORWARDABLE = /[\0\r\n\uFFFD]/;

/**
 * The `forwardUser` part of {@link repositoryOnlyDriverArgs}. `args`: `-c <key>=<value>` (`-c <key>` for a value-less key,
 * git's boolean true) for every driver key of `effective` set last by a user scope, except the keys of a filter with a key in
 * `blank`, a merge driver in `blank`, and every key of a filter with a `refused` key. `refused`: the user keys whose key or
 * value matches {@link UNFORWARDABLE}. Throws (fail closed) for a key with a `=` in its name, which `-c` would split.
 */
function forwardedUserDrivers(effective: ReadonlyMap<string, { scope: string; value: string | undefined }>,
  blank: ReadonlySet<string>): { args: string[]; refused: string[] } {
  const blankedFilters = new Set<string>();
  for (const key of blank) {
    const name = PROGRAM_KEY.exec(key)?.[1];
    if (name !== undefined) blankedFilters.add(name);
  }
  const candidates: { key: string; value: string | undefined; filter: string | undefined }[] = [];
  const refused: string[] = [];
  const refusedFilters = new Set<string>();
  for (const [key, { scope, value }] of effective) {
    if (!USER_SCOPES.has(scope) || blank.has(key)) continue;
    const filter = DRIVER_KEY.exec(key)?.[1];
    if (filter !== undefined && blankedFilters.has(filter)) continue;
    if (key.includes("=")) throw new Error(`Refusing to run git: the user's ${key} cannot be passed with -c (its name contains '=')`);
    if (UNFORWARDABLE.test(key) || (value !== undefined && UNFORWARDABLE.test(value))) {
      refused.push(key);
      if (filter !== undefined) refusedFilters.add(filter);
      continue;
    }
    candidates.push({ key, value, filter });
  }
  const args: string[] = [];
  for (const { key, value, filter } of candidates) {
    if (filter === undefined || !refusedFilters.has(filter)) args.push("-c", value === undefined ? key : `${key}=${value}`);
  }
  return { args, refused };
}

/**
 * One `git config` (or `rev-parse`) query, run where and as the protected command runs: its exit code and stdout. An exit
 * other than 0 or 1 throws, unless `anyExit` (a probe whose failure is an answer, such as a missing `.lfsconfig` blob).
 */
export type DriverQuery = (args: readonly string[], options?: { anyExit?: boolean }) =>
  Promise<{ readonly code: number | null; readonly stdout: string }>;

/** The file an include directive names (git's rules: `~/`, absolute, else relative to the including file); undefined: none. */
function includeTarget(value: string | undefined, base: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined; // git refuses a value-less include itself
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) return join(process.env.HOME ?? homedir(), value.slice(1));
  if (value.startsWith("~") || value.startsWith("%(prefix)")) {
    throw new Error(`Refusing repository: the config include ${JSON.stringify(value)} cannot be resolved`);
  }
  if (isAbsolute(value) || win32.isAbsolute(value)) return value;
  return base === undefined ? undefined : resolve(base, value); // a relative include outside a file: git refuses it
}

/**
 * {@link repositoryOnlyDriverArgs} from `query` ({@link DRIVER_SCOPE_ARGS}, then `config --file <target>` for every include
 * directive the repository's configuration holds, nested ones too, whatever its condition: a linked worktree's `gitdir:` or a
 * slot's `onbranch:` may enable a target the listing's own context does not). `cwd`: where the listing ran (a relative origin
 * is resolved against it). A missing target is skipped, as git skips it, and so is a dangling link on every platform (as
 * POSIX git does; Git for Windows may fail on one instead); an unreadable, network or device target (on win32 also a
 * reserved device name such as `NUL` or `com1.cfg`), or more than {@link MAX_INCLUDE_TARGETS} targets or
 * {@link MAX_INCLUDE_DEPTH} levels, throws (fail closed). `deadline` (a `performance.now()` value, the queries' own) also
 * bounds the existence check of every target: one still pending then throws. `forwardUser`: the listing and every include read
 * list every setting ({@link FORWARD_SCOPE_ARGS}), and when a filter or merge program is configured (git-lfs runs as one,
 * and only then reads `.lfsconfig`) the `.lfsconfig` git-lfs would read is read too ({@link lfsconfigEntries}, #184); see
 * {@link repositoryOnlyDriverArgs}. Also with `forwardUser`, an include target (any include directive, any condition, existing
 * or missing) inside a work tree of the repository throws: git-lfs reads the configuration, includes followed, when it
 * starts, which may be after the call's own checkout, cherry-pick or rebase wrote a tracked target there. In both modes a
 * config-based hook setting (`hook.<name>.command|event`) of the repository's configuration or of an include target throws
 * ({@link refuseRepositoryHooks}): without forwarding, through one more listing ({@link HOOK_SCOPE_ARGS}) and the include reads.
 */
export async function collectRepositoryDriverArgs(query: DriverQuery, cwd: string,
  options: { required?: boolean; forwardUser?: boolean; deadline?: number } = {}): Promise<string[]> {
  const forward = options.forwardUser === true;
  const includeKey = (key: string) => (forward ? ANY_INCLUDE_KEY : INCLUDE_KEY).test(key);
  const listed = await query(forward ? FORWARD_SCOPE_ARGS : DRIVER_SCOPE_ARGS);
  if (listed.code !== 0 && listed.code !== 1) throw new Error(`Cannot read the repository's driver configuration (exit ${listed.code})`);
  const refusal = forward ? EXECUTOR_HOOK_REFUSAL : VERIFICATION_HOOK_REFUSAL;
  if (!forward) {
    // The verification snapshot and reference fire hook events too (the reference's worktree add: post-checkout; an index
    // write: post-index-change): one pre-check listing, their own listing unchanged.
    const hooks = await query(HOOK_SCOPE_ARGS);
    if (hooks.code !== 0 && hooks.code !== 1) throw new Error(`Cannot read the repository's hook configuration (exit ${hooks.code})`);
    if (hooks.code === 0) refuseRepositoryHooks(parseDriverListing(hooks.stdout).filter(({ scope }) => !USER_SCOPES.has(scope)), false, refusal);
  }
  if (listed.code === 1) return []; // nothing set anywhere
  const entries = parseDriverListing(listed.stdout);
  if (forward) refuseRepositoryHooks(entries.filter(({ scope }) => !USER_SCOPES.has(scope)), true, refusal);
  const pending: { path: string; depth: number }[] = [];
  for (const { scope, origin, key, value } of entries) {
    if (USER_SCOPES.has(scope) || !includeKey(key)) continue;
    const base = origin.startsWith("file:") ? dirname(resolve(cwd, origin.slice("file:".length))) : undefined;
    const path = includeTarget(value, base);
    if (path !== undefined) pending.push({ path, depth: 1 });
  }
  // Listed once, only for a repository with an include directive.
  const worktrees = forward && pending.length > 0 ? await worktreeRoots(query) : [];
  const included: { key: string; value: string | undefined }[] = [];
  const seen = new Set<string>();
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    const { path, depth } = next;
    if (depth > MAX_INCLUDE_DEPTH || seen.size >= MAX_INCLUDE_TARGETS) {
      throw new Error("Refusing repository: too many or too deeply nested config includes");
    }
    const id = foldCase(resolve(path));
    if (seen.has(id)) continue;
    seen.add(id);
    if (isNetworkOrDevicePath(path)) throw new Error(`Refusing repository: the config include ${path} is a network or device path`);
    // `C:\dir\NUL`, `nul.txt`, `COM1:`: Windows opens the device whatever the directory (G13, as validatePath).
    if (process.platform === "win32" && WINDOWS_DEVICE.test(win32.basename(path).split(/[.:]/)[0]!.trimEnd())) {
      throw new Error(`Refusing repository: the config include ${path} names a reserved Windows device`);
    }
    const tree = enclosingWorktree(worktrees, path);
    if (tree !== undefined) {
      throw new Error(`Refusing to run git: the config include ${path} is inside the work tree ${tree}, where git itself may write it during the call`);
    }
    // Links are followed: a dangling link is skipped like a missing include, on every platform. POSIX git skips it too (its
    // access() follows the link); Git for Windows' access() may not, so it may fail on the link instead (not tested).
    if (!(await includeTargetExists(path, options.deadline))) continue;
    const read = await query(["config", "--file", path, "-z", ...(forward ? ["--list"] : ["--get-regexp", INCLUDE_READ_QUERY])]);
    if (read.code === 1) continue;
    if (read.code !== 0) throw new Error(`Cannot read the config include ${path} (exit ${read.code})`);
    for (const field of read.stdout.split("\0")) {
      if (field === "") continue;
      const entry = splitConfigEntry(field);
      if (!includeKey(entry.key)) {
        included.push(entry);
        continue;
      }
      const target = includeTarget(entry.value, dirname(resolve(path)));
      if (target !== undefined) pending.push({ path: target, depth: depth + 1 });
    }
  }
  refuseRepositoryHooks(included, forward, refusal); // an include target's hooks, whatever its condition
  // git-lfs reads .lfsconfig only while it runs as a filter or merge program: with none configured (most repositories) the
  // call starts no further process.
  const programs = [...entries, ...included].some(({ key }) => PROGRAM_KEY.test(key));
  const lfsconfig = forward && programs ? await lfsconfigEntries(query, options.deadline) : [];
  return repositoryOnlyDriverArgs(listed.stdout, { required: options.required === true, forwardUser: forward, included, lfsconfig });
}

const EXECUTOR_HOOK_REFUSAL =
  "Refusing to run git: repository config defines git hooks (hook.<name>.*); the plan executor does not run repository hooks";
const VERIFICATION_HOOK_REFUSAL =
  "Refusing to run git: repository config defines git hooks (hook.<name>.*); verification does not run repository hooks";

/**
 * #184: throws `refusal` when an entry of the repository's configuration (its own scopes or an include target) is a
 * config-based hook setting ({@link HOOK_SETTING}, folded), or, with `derived` (forwarding), a key git-lfs would derive from it.
 * The executor's empty `core.hooksPath` disables only classic hooks, and no `-c` setting is verified to disable these.
 */
function refuseRepositoryHooks(entries: readonly ConfigEntry[], derived: boolean, refusal: string): void {
  const hook = (key: string) => foldings(key).some(folded => HOOK_SETTING.test(folded));
  for (const { key, value } of entries) {
    if (hook(key) || (derived && derivedKeys(key, value).some(hook))) throw new Error(refusal);
  }
}

/** The entries of a `git config -z --list` (or `--get-regexp`) listing without scopes. */
function configEntries(listing: string): ConfigEntry[] {
  return listing.split("\0").filter(field => field !== "").map(splitConfigEntry);
}

/** `path` with its nearest existing ancestor resolved to its real path (links and junctions followed), the rest appended. */
function canonicalPath(path: string): string {
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) {
    rest.unshift(basename(existing));
    existing = dirname(existing);
  }
  try { return join(realpath(existing), ...rest); } catch { return resolve(path); }
}

/**
 * #184: the work trees of the repository, as real paths: `git worktree list --porcelain -z` (git >= 2.36), else its line
 * format. A bare repository's entry is no work tree.
 */
async function worktreeRoots(query: DriverQuery): Promise<string[]> {
  const listed = await query(["worktree", "list", "--porcelain", "-z"], { anyExit: true });
  const fields = listed.code === 0 ? listed.stdout.split("\0") : (await query(["worktree", "list", "--porcelain"])).stdout.split("\n");
  const roots: string[] = [];
  let current: string | undefined;
  for (const field of [...fields, "worktree "]) {
    if (field.startsWith("worktree ")) {
      if (current !== undefined && current !== "") roots.push(canonicalPath(current));
      current = field.slice("worktree ".length);
    } else if (field === "bare") {
      current = undefined;
    }
  }
  return roots;
}

/**
 * The work tree of `roots` that holds `path` (both canonical), if any; the `.git` directory of a main work tree is no part of
 * it (git writes no work tree file there).
 */
function enclosingWorktree(roots: readonly string[], path: string): string | undefined {
  if (roots.length === 0) return undefined; // forwarding off, or no include: no file system call
  const target = canonicalPath(path);
  return roots.find(root => inside(root, target) && foldCase(relative(root, target).split(/[\\/]/)[0] ?? "") !== ".git");
}

/** The two blobs git-lfs reads `.lfsconfig` from when the work tree has no such file, in its order. */
const LFSCONFIG_BLOBS = [":.lfsconfig", "HEAD:.lfsconfig"] as const;

/** A query's outcome, kept apart from its promise so that a result nobody reads cannot become an unhandled rejection. */
type Settled<T> = { readonly value: T } | { readonly error: unknown };

/** Runs `run` now (a query's process starts before the first await) and never rejects: the outcome is the value. */
async function settled<T>(run: () => Promise<T>): Promise<Settled<T>> {
  try { return { value: await run() }; } catch (error) { return { error }; }
}

/** The value of a {@link Settled}, or its error thrown now: the failure serial code would have raised at this point. */
function unsettled<T>(outcome: Settled<T>): T {
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

/**
 * #184: the `.lfsconfig` entries git-lfs would read where the protected command runs, picked as git-lfs picks the file: the
 * work tree's `.lfsconfig` when it exists, else the index's (`:.lfsconfig`), else `HEAD:.lfsconfig` (a bare repository, or a
 * call outside a work tree, starts at the index). The work tree's file must be a regular file git reads with exit 0 (else
 * this fails closed); a blob git cannot read is skipped, as git-lfs skips it, keeping whatever git printed before it failed.
 * `rev-parse` and both blob queries start together (see the body). Only what the precedence reads can fail the call with
 * its own error; but all three share the listing's deadline and are awaited together, so a blob query that is not read and
 * hangs (a very large blob) delays the listing to the deadline and then fails it with the timeout error, where asking them one
 * after the other would have succeeded. Every read here passes `--no-includes`: none opens an include's target.
 * Throws for a work-tree `.lfsconfig` that is a link, and for an include directive in the file read (the `include.path` entry is
 * still listed): git-lfs has git read `.lfsconfig` with `--includes`, so git would open the included file (on Windows a network
 * path there sends the user's credentials).
 * `deadline` bounds the work tree's lstat as it bounds the include checks.
 */
async function lfsconfigEntries(query: DriverQuery, deadline: number | undefined): Promise<ConfigEntry[]> {
  // The toplevel and both blobs are started together, before it is known whether the work tree holds the file (each is a git
  // process, so asking one after the other costs three process times). All three are awaited, so none is left running and
  // none rejects unobserved; their results are then taken in the order git-lfs picks the file, and a failure of one that is
  // not read (the blobs, when the work tree's file is) is not raised. Not the same as asking them one after the other: a
  // query that hangs holds all three to the shared deadline (no cancellation).
  const [topProbe, ...blobProbes] = await Promise.all([
    settled(() => query(["rev-parse", "--show-toplevel"], { anyExit: true })),
    // `--no-includes`: git follows an include in a blob by default (not in a `--file`), and would open its target (a network path
    // sends the user's credentials) before the check below, which looks only at the listed `include.path` entry, could refuse it.
    ...LFSCONFIG_BLOBS.map(blob => settled(() => query(["config", "--blob", blob, "--no-includes", "-z", "--list"], { anyExit: true }))),
  ]);
  const top = unsettled(topProbe);
  const worktree = top.code === 0 ? top.stdout.replace(/\r?\n$/, "") : "";
  const file = worktree === "" ? undefined : join(worktree, ".lfsconfig");
  const stats = file === undefined ? undefined : await statWithin(file, deadline, false);
  if (stats?.isSymbolicLink() === true) throw new Error("Refusing to run git: the work tree's .lfsconfig is a link");
  if (stats !== undefined && !stats.isFile()) throw new Error("Refusing to run git: the work tree's .lfsconfig is not a regular file");
  const entries: ConfigEntry[] = [];
  if (file !== undefined && stats !== undefined) {
    const read = await query(["config", "--file", file, "--no-includes", "-z", "--list"]);
    if (read.code !== 0) throw new Error(`Cannot read the work tree's .lfsconfig (exit ${read.code})`);
    entries.push(...configEntries(read.stdout));
  } else {
    for (const probe of blobProbes) {
      const read = unsettled(probe);
      entries.push(...configEntries(read.stdout));
      if (read.code === 0) break;
    }
  }
  if (entries.some(({ key }) => ANY_INCLUDE_KEY.test(key))) {
    throw new Error("Refusing to run git: the repository's .lfsconfig includes another file, which git-lfs would have git read");
  }
  return entries;
}

/** The user's own configuration locations, which plain git honours (git-tools strips every other GIT_* variable). */
function userConfigVariables(): Record<string, string> {
  const passed: Record<string, string> = {};
  for (const name of ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
    const value = process.env[name];
    if (value !== undefined) passed[name] = value;
  }
  return passed;
}

/**
 * The environment of a driver listing for a command that runs with `runEnv` (default: this process's environment): the same
 * variables, so the listing sees what the command will see (GIT_DIR, GIT_CONFIG_PARAMETERS/COUNT …), except that the user's
 * own system/global configuration is visible (GIT_CONFIG_SYSTEM/GLOBAL/NOSYSTEM as this process has them: the trusted values a
 * repository copy is compared with, even for a run that hides them) and the legacy GIT_CONFIG, which only `git config`
 * honours (it would replace the repository's configuration in the listing alone), is dropped.
 */
export function driverListingEnvironment(runEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(runEnv ?? process.env)) {
    if (!/^GIT_CONFIG(?:_GLOBAL|_SYSTEM|_NOSYSTEM)?$/i.test(key)) env[key] = value;
  }
  return { ...env, ...userConfigVariables(), GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" };
}

/**
 * {@link collectRepositoryDriverArgs} for a router-run git in `root`, spawned directly: `executable` (default the router's git
 * outside the work-root guards of `root`), `location` (the command's `--git-dir=`/`--work-tree=` options), `env` (the
 * command's environment, see {@link driverListingEnvironment}), `required` and `forwardUser` (see
 * {@link repositoryOnlyDriverArgs}; `forwardUser` only for the executor). `timeoutMs` bounds the whole listing, include-target
 * checks included. Throws when the configuration cannot be read: the caller has no run (fail closed).
 */
export async function repositoryDriverArgs(root: string, options: {
  executable?: string; signal?: AbortSignal; timeoutMs?: number; required?: boolean; forwardUser?: boolean; location?: readonly string[];
  env?: NodeJS.ProcessEnv;
} = {}): Promise<string[]> {
  const executable = options.executable ?? gitExecutable(workRootGuards(root));
  const env = driverListingEnvironment(options.env);
  const deadline = performance.now() + (options.timeoutMs ?? DEADLINE_MS);
  const query: DriverQuery = async (args, queryOptions) => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(DRIVER_QUERY_TIMEOUT);
    // The forwarding listing holds every setting (thousands of branch.* or submodule.* entries in a large repository).
    const result = await spawnBounded(executable, [...hardeningArgs(), ...(options.location ?? []), ...args], root,
      { env, signal: options.signal, timeoutMs: remaining, maxBytes: (options.forwardUser === true ? 8 : 1) * 1024 * 1024 });
    if (result.truncated) throw new Error("Git driver configuration exceeds its size bound");
    if (result.code !== 0 && result.code !== 1 && queryOptions?.anyExit !== true) {
      throw queryFailure("Cannot read the repository's driver configuration", result);
    }
    return { code: result.code, stdout: result.output.toString("utf8") };
  };
  return collectRepositoryDriverArgs(query, root, { required: options.required === true, forwardUser: options.forwardUser === true, deadline });
}

function validateInput(operation: GitOperation, input: GitInput): { ref?: string } {
  if (!GIT_OPERATIONS.includes(operation)) throw new Error("Invalid git operation");
  if (input.path && isSensitivePath(input.path)) throw new Error("Sensitive git path refused; use read (asks for approval)");
  const ref = input.ref === undefined ? undefined : validateRef(input.ref);
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50)) throw new Error("Git log limit must be 1..50");
  if (input.mode !== undefined && !["patch", "stat", "name-only", "cached"].includes(input.mode)) throw new Error("Invalid git diff mode");
  if (operation === "blame" && input.path === undefined) throw new Error("Git blame requires path");
  return { ref };
}

/**
 * Fixed argv for one inspection. `config` holds additional top-level options
 * (neutralized drivers, inherited settings) placed right after
 * the hardening; `exclude` lists repository paths hidden with exclude pathspecs.
 */
export function gitArgv(operation: GitOperation, input: GitInput, root: string,
  extra: { config?: readonly string[]; exclude?: readonly string[]; scope?: string } = {}): string[] {
  const { ref } = validateInput(operation, input);
  const path = input.path === undefined ? undefined : validatePath(root, input.path);
  // QA-G-A2-4: a role work root below the top level (`scope`, repository-relative) limits the path and, without one, the pathspec.
  if (path !== undefined && extra.scope !== undefined && !withinScope(path, extra.scope)) {
    throw new Error(`Git path is outside the work root (paths are repository-relative; the work root is ${extra.scope}/)`);
  }
  const limit = path === undefined && extra.scope !== undefined ? [`:(literal)${extra.scope}`] : [];
  const args = [...hardeningArgs(), ...(extra.config ?? [])];
  switch (operation) {
    case "status": args.push("status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=all"); break;
    // Exclusion-only logs retain sensitive-only commits; explicit paths keep Git's normal file-history limiting.
    case "log": args.push("log", ...(input.path === undefined ? ["--sparse", "--full-history"] : []), "--patch", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--no-show-signature", "--no-ext-diff", "--no-textconv", `--max-count=${input.limit ?? 20}`, "--format=medium", ...(ref ? [ref] : [])); break;
    case "diff": args.push("diff", "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--submodule=short",
      ...(input.mode && input.mode !== "patch" ? [`--${input.mode}`] : []), ...(ref ? [ref] : [])); break;
    case "show": args.push("show", "--sparse", "--src-prefix=a/", "--dst-prefix=b/", "--no-show-signature", "--no-ext-diff", "--no-textconv", "--format=medium", "--submodule=short", ref ?? "HEAD"); break;
    case "blame":
      // G6: never read blame.ignoreRevsFile (it may name a file outside the repository).
      // Blame takes one literal path, not a pathspec.
      args.push("blame", "--no-textconv", "--no-ignore-revs-file", ...(ref ? [ref] : []));
      return [...args, "--", path ?? ""];
    case "ls_files": args.push("ls-files", "--cached"); break;
  }
  // Blame accepts one literal filename, not exclusion pathspecs: explicit
  // sensitive paths were refused above. Status/ls-files may list names only.
  return [...args, "--", ...(path ? [`:(literal)${path}`] : []), ...limit,
    ...(["show", "diff", "log"].includes(operation) ? sensitiveGitPathspecs() : []),
    ...(extra.exclude ?? []).map(dir => `:(exclude,literal)${dir}`)];
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function realFile(path: string): string | undefined {
  try {
    const real = realpath(path);
    return statSync(real).isFile() ? real : undefined;
  } catch (error) {
    if (errorCode(error) === undefined) throw error;
    return undefined; // missing, unreadable or a broken link: not a candidate
  }
}

function registryGitInstall(env: NodeJS.ProcessEnv): string[] {
  const reg = join(envValue(env, "SystemRoot") ?? "C:\\Windows", "System32", "reg.exe");
  const found: string[] = [];
  for (const key of ["HKLM\\SOFTWARE\\GitForWindows", "HKCU\\SOFTWARE\\GitForWindows"]) {
    const result = spawnSync(reg, ["query", key, "/v", "InstallPath"], { encoding: "utf8", windowsHide: true, timeout: 5_000, shell: false });
    const match = /InstallPath\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im.exec(result.stdout ?? "");
    if (match?.[1]) found.push(join(match[1], "cmd", "git.exe"));
  }
  return found;
}

/**
 * Every plausible git executable, best first, as real paths. On Windows the Git
 * for Windows install (Program Files, else the installer's registry key) is
 * preferred over PATH; git.cmd/git.bat, relative PATH entries and cwd lookups are
 * never considered. Callers filter candidates that live inside the session (G4).
 */
export function gitCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const found: string[] = [];
  const add = (file: string) => {
    if (!isAbsolute(file)) return;
    const real = realFile(file);
    if (real && !found.includes(real)) found.push(real);
  };
  if (platform === "win32") {
    for (const name of ["ProgramFiles", "ProgramW6432"]) {
      const base = envValue(env, name);
      if (base) add(join(base, "Git", "cmd", "git.exe"));
    }
    if (found.length === 0) registryGitInstall(env).forEach(add);
  }
  for (const entry of (envValue(env, "PATH") ?? "").split(platform === "win32" ? ";" : delimiter)) {
    const dir = entry.replace(/^"|"$/g, "");
    if (dir && isAbsolute(dir)) add(join(dir, platform === "win32" ? "git.exe" : "git"));
  }
  return found;
}

let loadedCandidates: readonly string[] | undefined;
/** Resolved once (at plugin load, when gitTools() is built) and reused for every call. */
function defaultCandidates(): readonly string[] {
  loadedCandidates ??= gitCandidates();
  return loadedCandidates;
}

/**
 * First candidate (a real path) outside every guarded directory (guards are
 * canonicalised when they exist), or undefined. Nothing is spawned (G4).
 */
export function firstOutside(candidates: readonly string[], guarded: readonly string[]): string | undefined {
  const guards = guarded.map(dir => existsSync(dir) ? realpath(dir) : dir);
  return candidates.find(candidate => !guards.some(dir => inside(dir, candidate)));
}

/** First candidate whose real path is outside every guarded directory. Nothing is spawned. */
export function selectGitExecutable(candidates: readonly string[], guarded: readonly string[]): string {
  if (candidates.length === 0) throw new Error("Git executable not found (Git for Windows install or absolute PATH entries)");
  const selected = firstOutside(candidates, guarded);
  if (selected !== undefined) return selected;
  throw new Error(`Refusing git executable inside the session repository: ${candidates[0]}`);
}

/** Where Git for Windows keeps the git.exe its `cmd\git.exe` redirector starts: one layout per install (x64, ARM64, 32-bit). */
const GIT_FOR_WINDOWS_LAYOUTS = ["mingw64", "clangarm64", "mingw32"] as const;

/**
 * The git.exe a Git for Windows redirector starts. `selected` (what {@link gitExecutable} chose, a real path that already passed
 * the work-root guards) is replaced only when it is `<install>\cmd\git.exe` and exactly one of
 * `<install>\{mingw64,clangarm64,mingw32}\bin\git.exe` exists as a regular file whose real path is that very path (no link on
 * the way: the redirector's own path is a real path, so the install directory is) and lies outside every guard, the same checks
 * as the redirector's. Nothing else is looked at (never PATH). Anything else (another platform, a scoop shim, `bin\git.exe`,
 * a missing, ambiguous, linked or guarded sibling) keeps `selected`. The redirector costs a second process per git call
 * (about 15 ms on Windows). The real executable gets the caller's environment unchanged. Probed against the redirector (with
 * and without MSYSTEM, HOME and a minimal PATH inherited): the environment of the shell git starts for an alias or a filter
 * is the same in every variable but one, the order of PATH, where git.exe puts `$HOME/bin` before `mingw64\bin` and
 * `usr\bin` and the redirector after them. Prefixing PATH like the redirector does not reproduce its order (it duplicates
 * them), so the difference stays. `sh`, `git`, `git-lfs` and the exec path resolve to the same files either way.
 */
export function realGitExecutable(selected: string, guards: readonly string[], platform: NodeJS.Platform = process.platform,
  host: { real?: (path: string) => string | undefined; outside?: (real: string, guards: readonly string[]) => boolean;
    /** Candidate homes (default: HOME, HOMEDRIVE + HOMEPATH, `homedir()`), and the real path of a home or guard directory. */
    homes?: readonly (string | undefined)[]; realDir?: (dir: string) => string } = {}): string {
  if (platform !== "win32" || !win32.isAbsolute(selected)) return selected;
  const [file, directory] = [win32.basename(selected).toLowerCase(), win32.basename(win32.dirname(selected)).toLowerCase()];
  if (file !== "git.exe" || directory !== "cmd") return selected;
  const real = host.real ?? realFile;
  const outside = host.outside ?? ((path, dirs) => firstOutside([path], dirs) !== undefined);
  const install = win32.dirname(win32.dirname(selected));
  const found: { path: string; real: string }[] = [];
  for (const layout of GIT_FOR_WINDOWS_LAYOUTS) {
    const path = win32.join(install, layout, "bin", "git.exe");
    const resolved = real(path);
    if (resolved !== undefined) found.push({ path, real: resolved });
  }
  const [only] = found;
  if (found.length !== 1 || only === undefined || only.real.toLowerCase() !== only.path.toLowerCase() || !outside(only.real, guards)) return selected;
  // The real git.exe puts `$HOME/bin` before the install's own directories in the PATH of the shells git starts (the redirector
  // after them). When a work-root guard is the home directory, contains it, or lies at or above `<home>\bin`, that directory is
  // repository content: keep the redirector. Same resolution of home and of the guards as `guardable` and `firstOutside`.
  // Git builds `$HOME/bin` from the HOME it sees, else HOMEDRIVE + HOMEPATH, else USERPROFILE (`homedir()`): all three are
  // checked, read from this process's environment (what the runner's git gets, `gitEnvironment` keeps them). A candidate that is
  // unset, empty or not absolute is ignored. Any failure to resolve a home or a guard keeps the redirector: this never throws.
  try {
    const drive = envValue(process.env, "HOMEDRIVE");
    const homePath = envValue(process.env, "HOMEPATH");
    const candidates = host.homes ?? [envValue(process.env, "HOME"), drive && homePath ? `${drive}${homePath}` : undefined, homedir()];
    const resolveDir = host.realDir ?? ((dir: string) => (existsSync(dir) ? realpath(dir) : dir));
    const homeBins = candidates.filter((home): home is string => home !== undefined && home !== "" && win32.isAbsolute(home))
      .map(home => win32.join(resolveDir(home), "bin"));
    for (const guard of guards) {
      const dir = resolveDir(guard);
      for (const homeBin of homeBins) {
        const relation = win32.relative(dir, homeBin);
        if (relation === "" || (relation !== ".." && !relation.startsWith("..\\") && !win32.isAbsolute(relation))) return selected;
      }
    }
  } catch { return selected; }
  return only.real;
}

/** `path` is `root` or below it (lexical; callers pass real paths). */
export function isInside(root: string, path: string): boolean { return inside(root, path); }

/** The real path of an existing regular file, or undefined (missing, a directory, a broken link). */
export function realFileOrUndefined(path: string): string | undefined { return realFile(path); }

/** Environment lookup by case-insensitive name (Windows semantics). */
export function envLookup(env: NodeJS.ProcessEnv, name: string): string | undefined { return envValue(env, name); }

/** The nearest directory at or above `directory` holding `.git` (a checkout or a linked worktree). */
export function nearestCheckout(directory: string): string | undefined { return nearestRepository(directory); }

/**
 * Absolute and, on win32, rooted at a drive letter or UNC host: a root-relative `\dir`
 * or a drive-relative `C:dir` names no one directory.
 */
export function isFullPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return path.startsWith("/");
  return /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]+[\\/][^\\/]/.test(path);
}

/**
 * A regular file's text, read through one descriptor (QA-P13-1-8, QA-P13-2-4): opened
 * without blocking on POSIX (a FIFO cannot hang the call), fstat-checked as a regular
 * file, and read up to `max` bytes (a larger file or a device is refused, never read
 * whole). Undefined when missing. Errors name the file, never quote its contents.
 */
export function readBoundedRegularFile(path: string, max: number, label: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (process.platform === "win32" ? 0 : (fsConstants.O_NONBLOCK ?? 0)));
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw new Error(`${label} is not readable (${errorCode(error) ?? "error"})`);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${label} is not a regular file`);
    const buffer = Buffer.alloc(max + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > max) throw new Error(`${label} is larger than ${max >= 1024 * 1024 ? `${max / (1024 * 1024)} MiB` : `${max} bytes`}`);
    return buffer.subarray(0, length).toString("utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(label)) throw error;
    throw new Error(`${label} is not readable (${errorCode(error) ?? "error"})`);
  } finally {
    closeSync(fd);
  }
}

/** Bound of the `.git` pointer and `commondir` files (QA-P13-2-4). */
const GIT_POINTER_BYTES = 4 * 1024;

/**
 * A path that names another host or a device (`\\host\share`, `//host/share`, `\\?\…`, `\\.\…`), on any platform: a git
 * pointer naming one is never followed (QA-G-A2-2), so no filesystem call or git process reaches a network host through it.
 */
export function isNetworkOrDevicePath(path: string): boolean {
  return /^[\\/]{2}/.test(path);
}

/** The git directory of a checkout and its common directory, as the checkout's `.git` pointers name them (QA-G-A2-2). */
export interface GitPointers {
  /** The git directory: `<checkout>/.git`, or what a `.git` file's `gitdir:` names. */
  gitdir: string;
  /** The common directory: what the git directory's `commondir` names, else the git directory itself. */
  common: string;
  /** `.git` is a file (a linked worktree, or a submodule's checkout). */
  file: boolean;
  /** The git directory has a non-empty `commondir` (a linked worktree's admin directory). */
  linked: boolean;
}

/**
 * Read a checkout's `.git` (a directory, or a file `gitdir: <path>`) and the git directory's `commondir`, both bounded (4 KiB,
 * regular files only), WITHOUT following a pointer that names a network or device path: such a pointer throws before any
 * filesystem call reaches it, and so does a `.git` that is a link. Undefined when `.git` is missing or names no git directory.
 */
export function gitPointers(checkout: string): GitPointers | undefined {
  const dotGit = join(checkout, ".git");
  const stats = lstatOrUndefined(dotGit);
  if (stats === undefined) return undefined;
  if (stats.isSymbolicLink()) throw new Error("Refusing repository: its .git is a link");
  const file = !stats.isDirectory();
  let gitdir = dotGit;
  if (file) {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readBoundedRegularFile(dotGit, GIT_POINTER_BYTES, ".git") ?? "")?.[1];
    if (!pointer) return undefined;
    if (isNetworkOrDevicePath(pointer)) throw new Error("Refusing repository: its .git file points to a network or device path");
    gitdir = resolve(checkout, pointer);
  }
  const commondir = readBoundedRegularFile(join(gitdir, "commondir"), GIT_POINTER_BYTES, "commondir")?.trim() ?? "";
  if (isNetworkOrDevicePath(commondir)) throw new Error("Refusing repository: its commondir points to a network or device path");
  return { gitdir, common: commondir === "" ? gitdir : resolve(gitdir, commondir), file, linked: commondir !== "" };
}

/**
 * The main worktree of the checkout at `checkout` (QA-P13-1-6): the checkout itself
 * when `.git` is a directory; for a linked worktree (`.git` file → gitdir →
 * `commondir`) the directory holding the common `.git`, or the common directory
 * itself for a bare repository (QA-P13-2-3b). Both pointer files are read bounded
 * (4 KiB, regular files only) by {@link gitPointers}. Undefined when unreadable, and
 * when a pointer names a network or device path (QA-G-A2-2: never followed).
 */
export function mainWorktree(checkout: string): string | undefined {
  try {
    const pointers = gitPointers(checkout);
    if (pointers === undefined) return undefined;
    if (!pointers.file) return checkout;
    if (!pointers.linked) return undefined;
    return basename(pointers.common).toLowerCase() === ".git" ? dirname(pointers.common) : pointers.common;
  } catch { return undefined; }
}

function foldCase(path: string): string { return process.platform === "win32" ? path.toLowerCase() : path; }

/** A derived guard (never the work root itself) must not be a filesystem root or the home directory. */
function guardable(dir: string): boolean {
  if (dirname(dir) === dir) return false; // a filesystem root would refuse every executable
  try { return foldCase(realpath(dir)) !== foldCase(realpath(homedir())); } catch { return true; }
}

/**
 * Directories no executable may come from for a run or inspection in `root` (#77 G4,
 * QA-P13-1-6, QA-P13-2-3): always the work root itself; derived from it, its checkout
 * and that checkout's main worktree (a sibling worktree's main checkout, or the bare
 * repository, is the same repository); and the checkout of the plugin's working
 * directory with its main worktree (never the working directory itself, which may be
 * System32 or the home directory). Derived guards that are a filesystem root or the
 * home directory are skipped. Deduplicated case-insensitively on win32 only.
 */
export function workRootGuards(root: string): string[] {
  const out: string[] = [];
  const add = (dir: string | undefined, derived: boolean) => {
    if (dir === undefined || (derived && !guardable(dir))) return;
    if (!out.some(known => foldCase(known) === foldCase(dir))) out.push(dir);
  };
  add(root, false);
  for (const start of [root, process.cwd()]) {
    const checkout = nearestRepository(start);
    add(checkout, true);
    if (checkout !== undefined) add(mainWorktree(checkout), true);
  }
  return out;
}

/**
 * Git executable for the plugin process: the first candidate outside `guards` (none by default: setup and tests;
 * `workRootGuards(dir)` for a run in a work root, QA-G-A2-3).
 */
export function gitExecutable(guards: readonly string[] = []): string {
  return selectGitExecutable(defaultCandidates(), guards);
}

/**
 * Remove URL credentials (G10): the whole `user:pass@` of scheme URLs (even with
 * a `/` or `@` in the password), scp-style `user[:pass]@host:path` anchored at the
 * start of a token, and credential-like query parameters. `image@sha256:` digests
 * and e-mail addresses are left alone.
 */
export function stripUrlUserinfo(text: string): string {
  // Quantifiers are bounded so minified single-line output cannot backtrack quadratically.
  return text
    .replace(/\b([a-z][a-z0-9+.-]{0,31}:\/\/)((?:(?![a-z][a-z0-9+.-]{0,31}:\/\/)\S)+)/gi, (_match, scheme: string, rest: string) => scheme + stripAuthority(rest))
    .replace(/(^|[\s"'`<>()[\]{}=,;])[^\s"'`<>()[\]{}=,;@/:]+(?::\S{0,256}?)?@(?!(?:sha|md|blake)\d*:)([A-Za-z0-9._-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\]):(?=\S)/g, "$1$2:")
    .replace(/([?&;][a-z0-9_.-]{0,64}?(?:token|password|passwd|pwd|secret|api[_-]?key|sig|signature|credential)=)[^\s&#"'<>]+/gi, "$1***");
}

function stripAuthority(rest: string): string {
  const separator = rest.search(/[/?#]/);
  const authority = separator === -1 ? rest : rest.slice(0, separator);
  // Normal case: the userinfo ends at the last @ of the authority (a password may hold @).
  const at = authority.lastIndexOf("@");
  if (at > 0) return rest.slice(at + 1);
  if (!authority.includes(":")) return rest;
  // `user:pa/ss@host`: the password itself contains a slash. Use the last @ that
  // is not a path segment such as /@scope/name (over-redaction is the safe side).
  for (let index = rest.lastIndexOf("@"); index > 0; index = rest.lastIndexOf("@", index - 1)) {
    if (rest[index - 1] !== "/") return rest.slice(index + 1);
  }
  return rest;
}

/**
 * Truncated output may end inside a credential, before the @ that identifies it.
 * Drop the final token from its last plausible credential start (a `scheme:` or
 * `user:`/`user@` at a token boundary); a token without `:`/`@` is kept, so a
 * minified single-line file still returns content.
 */
export function dropPartialCredential(text: string): string {
  let start = text.length;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
  const token = text.slice(start);
  if (!/[:@]/.test(token)) return text;
  let cut = -1;
  for (const found of token.matchAll(/(?:^|["'`<>()[\]{}=,;])(?=[^\s"'`<>()[\]{}=,;@/:]+[:@])/g)) cut = found.index + found[0].length;
  return cut === -1 ? text : text.slice(0, start + cut);
}

/** How a bounded run names itself in errors ("<message> timed out") and warnings ("<tag>: … terminating <program> directly"). */
export interface BoundedLabel { message: string; tag: string; program: string }
const GIT_LABEL: BoundedLabel = { message: "Git inspection", tag: "router_git", program: "git" };

/**
 * `spawnedFrom`/`spawnedTo`: Date.now() around the child's spawn. Windows (#256): never `taskkill /T`, which follows
 * parent PIDs at kill time, reused ones too: the child's tree through pinned handles (exec.ts `endLiveTrees`, the
 * verification kill), and the child alone through its own handle when that kill did not end it. `exited`: the child's
 * `exit` was seen (L1: then nothing is killed, its pid may be another process's; a stop after the exit is a no-op).
 * Rejects when that kill cannot be spawned.
 */
async function killTree(child: ChildProcess, label: BoundedLabel, spawnedFrom: number, spawnedTo: number, exited: () => boolean): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch (error) {
      if (errorCode(error) !== "ESRCH") throw error; // ESRCH: the group already exited
    }
    return;
  }
  await new Promise<void>((done) => {
    endLiveTrees([liveRoot(pid, spawnedFrom, spawnedTo)], TREE_KILL_TIMEOUT_MS, kill => {
      // N3: a kill that failed after the child was ended (its `ended` line, or its `exit`) did not fail to end it.
      const shortfall = treeKillShortfall(kill, pid, exited());
      if (shortfall.unavailable !== undefined) {
        console.warn(`[model-router] ${label.tag}: the tree kill failed (${shortfall.unavailable}); terminating ${label.program} directly`);
      }
      if (shortfall.incomplete.length > 0) {
        console.warn(`[model-router] ${label.tag}: the tree kill did not finish (${shortfall.incomplete.join("; ")}); part of the ${label.program} process tree may still run`);
      }
      if (kill.skipped !== true && !kill.ended.includes(pid)) killDirect(child, label);
      done();
    }, { live: () => !exited(), child });
  });
}

function killDirect(child: ChildProcess, label: BoundedLabel): void {
  try { child.kill("SIGKILL"); } catch (error) {
    console.warn(`[model-router] ${label.tag}: could not terminate ${label.program} directly (${errorMessage(error)})`);
  }
}

export interface BoundedOptions {
  /** Optional v2 process-lifetime diagnostics; never includes executable/environment/directory preparation. */
  service?: import("../executor/observations").ServiceExecution;
  signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; env?: NodeJS.ProcessEnv;
  /**
   * Keep running past `maxBytes` (the head) and retain only the last `tailBytes` of
   * the remaining output. Absent: the process tree is stopped at `maxBytes` (router_git).
   */
  tailBytes?: number;
  /** Collect stderr into the same bounded stream as stdout, in arrival order (absent: a separate 8 KiB stderr). */
  mergeStderr?: boolean;
  /**
   * With `mergeStderr`: also keep the last `stderrTailBytes` of stderr on their own.
   * stdout and stderr are separate pipes with no relative order (on Linux a large
   * stdout write can still be draining when a later stderr write arrives), so the tail
   * of the merged stream need not contain the final stderr lines.
   */
  stderrTailBytes?: number;
  /** Resolve with `failure` set, keeping the output so far, instead of rejecting on timeout or abort. */
  settleOnFailure?: boolean;
  /** Error/warning wording; default router_git's. */
  label?: BoundedLabel;
  /**
   * POSIX: SIGKILL the child's process group when the call settles, also after a
   * normal exit, so a background process left behind by the run cannot outlive it
   * (QA-P13-1-2; router_run only). Ignored on win32: once the parent has exited
   * there is no tree left to walk. Absent: router_git's behaviour (I1).
   */
  killGroupOnSettle?: boolean;
}
export interface BoundedResult {
  code: number | null; output: Buffer; stderr: Buffer; truncated: boolean;
  /** `tailBytes` mode: the last bytes after the head, and how many bytes between head and tail were dropped. */
  tail?: Buffer; omitted?: number;
  /** `settleOnFailure` mode: why the run was stopped ("<message> timed out" / "<message> aborted"). */
  failure?: string;
  /** `stderrTailBytes` mode: the last stderr bytes, and how many stderr bytes arrived in total. */
  stderrTail?: Buffer; stderrTotal?: number;
}

/** A rolling window over a byte stream: memory stays near `max` however much is pushed. */
function rollingWindow(max: number) {
  const parts: Buffer[] = [];
  let size = 0;
  let total = 0;
  return {
    push(chunk: Buffer) {
      total += chunk.length;
      parts.push(chunk);
      size += chunk.length;
      while (parts.length > 1 && size - parts[0]!.length >= max) size -= parts.shift()!.length;
    },
    value(): Buffer {
      const all = Buffer.concat(parts);
      return all.subarray(Math.max(0, all.length - max));
    },
    total: () => total,
  };
}

function observeBoundedProcess(options: BoundedOptions, event: "prepare" | "start" | "end", result = "error"): void {
  try {
    if (event === "end") options.service?.end(result);
    else options.service?.[event]();
  } catch { /* Diagnostics must never affect the process. */ }
}

/**
 * Spawn with byte, time and abort bounds. Settles on `close`, or shortly after
 * `exit` when helpers that inherited the pipes (MSYS sh/sleep re-parented away
 * from the killed tree) keep `close` from firing (G7). Never a shell.
 */
export function spawnBounded(executable: string, args: readonly string[], cwd: string, options: BoundedOptions = {}): Promise<BoundedResult> {
  observeBoundedProcess(options, "prepare");
  const label = options.label ?? GIT_LABEL;
  if (options.signal?.aborted) {
    observeBoundedProcess(options, "end", "interrupted");
    return Promise.reject(new Error(`${label.message} aborted`));
  }
  if (!isDirectory(cwd)) {
    observeBoundedProcess(options, "end");
    return Promise.reject(new Error(`${label.message} directory does not exist`));
  }
  return new Promise((resolveResult, reject) => {
    const launch = () => {
      const env = options.env ?? gitEnvironment();
      observeBoundedProcess(options, "start");
      return spawn(executable, args, { cwd, env, shell: false, windowsHide: true,
        detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    };
    let child: ReturnType<typeof launch>;
    // #256: the window of the child's creation time, which its tree kill pins it against.
    const spawnedFrom = Date.now();
    let spawnedTo = spawnedFrom;
    try { child = launch(); spawnedTo = Date.now(); }
    catch (error) {
      observeBoundedProcess(options, "end");
      reject(error);
      return;
    }
    const max = options.maxBytes ?? MAX_BYTES;
    const tailMax = options.tailBytes;
    const errorTail = options.mergeStderr && options.stderrTailBytes !== undefined ? rollingWindow(options.stderrTailBytes) : undefined;
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    const tails: Buffer[] = [];
    let bytes = 0;
    let errorBytes = 0;
    let tailBytes = 0;
    let overflow = 0;
    let truncated = false;
    let exited = false;
    let settled = false;
    let failure: string | undefined;
    let killing: Promise<void> | undefined;
    const timers = new Set<NodeJS.Timeout>();
    const later = (ms: number, run: () => void) => {
      const timer = setTimeout(() => { timers.delete(timer); run(); }, ms);
      timers.add(timer);
      return timer;
    };
    const settle = (outcome: () => void, serviceResult = "error") => {
      if (settled) return;
      settled = true;
      observeBoundedProcess(options, "end", serviceResult);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      options.signal?.removeEventListener("abort", abort);
      child.stdout.destroy(); child.stderr.destroy();
      if (options.killGroupOnSettle && process.platform !== "win32" && child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
          if (errorCode(error) !== "ESRCH") console.warn(`[model-router] ${label.tag}: could not kill the process group (${errorMessage(error)})`);
        }
      }
      outcome();
    };
    const result = (code: number | null): BoundedResult => {
      const base: BoundedResult = { code, output: Buffer.concat(chunks), stderr: Buffer.concat(errors), truncated };
      if (tailMax !== undefined) {
        const tail = Buffer.concat(tails);
        const kept = tail.subarray(Math.max(0, tail.length - tailMax));
        Object.assign(base, { tail: kept, omitted: overflow - kept.length });
      }
      if (failure !== undefined) base.failure = failure;
      if (errorTail !== undefined) Object.assign(base, { stderrTail: errorTail.value(), stderrTotal: errorTail.total() });
      return base;
    };
    const finish = (code: number | null) => {
      if (settled) return;
      const done = () => settle(() => failure && !options.settleOnFailure ? reject(new Error(failure)) : resolveResult(result(code)),
        failure !== undefined ? options.signal?.aborted ? "interrupted" : "timed-out" : truncated ? "fail" : code === 0 ? "pass" : "fail");
      if (!killing) { done(); return; }
      void Promise.race([killing, new Promise(wait => setTimeout(wait, KILL_WAIT_MS))]).then(done);
    };
    const stop = () => {
      if (killing || settled) return;
      killing = killTree(child, label, spawnedFrom, spawnedTo, () => exited).catch((error: unknown) => {
        console.warn(`[model-router] ${label.tag}: could not kill the ${label.program} process tree (${errorMessage(error)})`);
        killDirect(child, label);
      });
      if (process.platform !== "win32") later(KILL_FALLBACK_MS, () => { if (!exited) killDirect(child, label); });
      later(SETTLE_GRACE_MS, () => finish(null));
    };
    const abort = () => { failure ??= `${label.message} aborted`; stop(); };
    const deadline = later(options.timeoutMs ?? DEADLINE_MS, () => { failure ??= `${label.message} timed out`; stop(); });
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const keepTail = (rest: Buffer) => {
      // Rolling window: memory stays near tailMax however much the process prints.
      overflow += rest.length;
      tails.push(rest);
      tailBytes += rest.length;
      while (tails.length > 1 && tailBytes - tails[0]!.length >= tailMax!) tailBytes -= tails.shift()!.length;
    };
    const collect = (chunk: Buffer) => {
      const kept = chunk.subarray(0, Math.max(0, max - bytes));
      if (kept.length) chunks.push(kept);
      bytes += kept.length;
      if (kept.length < chunk.length) {
        truncated = true;
        if (tailMax === undefined) stop(); else keepTail(chunk.subarray(kept.length));
      }
    };
    const collectError = (chunk: Buffer) => {
      const kept = chunk.subarray(0, Math.max(0, 8 * 1024 - errorBytes));
      if (kept.length) errors.push(kept);
      errorBytes += kept.length;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", !options.mergeStderr ? collectError
      : errorTail === undefined ? collect : (chunk: Buffer) => { collect(chunk); errorTail.push(chunk); });
    // `on`: a second `error` (a failing kill of the child) must find a listener, or it would throw.
    child.on("error", error => settle(() => reject(error)));
    child.once("exit", code => {
      exited = true;
      clearTimeout(deadline); timers.delete(deadline);
      later(killing ? DRAIN_AFTER_KILL_MS : DRAIN_AFTER_EXIT_MS, () => finish(code));
    });
    child.once("close", code => finish(code));
  });
}

/** Internal runner; executable/argv/bounds are never exposed as tool input. */
export async function runBoundedProcess(executable: string, args: string[], cwd: string,
  options: { signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const result = await spawnBounded(executable, args, cwd, options);
  const max = options.maxBytes ?? MAX_BYTES;
  let text = result.output.toString("utf8");
  // A byte boundary must not expose part of a credential: trim BEFORE redacting.
  if (result.truncated) text = dropPartialCredential(text);
  text = stripUrlUserinfo(text);
  if (result.truncated) return withWarnings(`${text}\n[truncated: output exceeds ${max} bytes]`, result);
  if (result.code !== 0) throw queryFailure("Git inspection failed", result);
  return withWarnings(text, result);
}

function withWarnings(text: string, result: BoundedResult): string {
  const warnings = stripUrlUserinfo(dropPartialCredential(result.stderr.toString("utf8"))).trim();
  return warnings ? `${text}${text.endsWith("\n") || text === "" ? "" : "\n"}[router_git stderr]\n${warnings}\n` : text;
}

interface Budget { signal?: AbortSignal; timeoutMs: () => number }

async function query(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, budget: Budget, maxBytes = 1024 * 1024): Promise<BoundedResult> {
  const result = await spawnBounded(executable, args, cwd, { env, signal: budget.signal, timeoutMs: budget.timeoutMs(), maxBytes });
  if (result.truncated) throw new Error("Git inspection metadata exceeds its size bound");
  return result;
}

function queryFailure(label: string, result: BoundedResult): Error {
  return new Error(`${label} (${result.code}): ${stripUrlUserinfo(dropPartialCredential(result.stderr.toString("utf8"))).trim()}`);
}

/** Keep sensitive-only commits visible, without mistaking genuinely empty commits for withheld patches. */
async function annotateWithheld(output: string, executable: string, base: string[], root: string, env: NodeJS.ProcessEnv, budget: Budget,
  pathspecs: readonly string[] = []): Promise<string> {
  const sections = output.split(/(?=^commit [a-f0-9]{40,64}(?:\s|$))/m);
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index]!;
    const oid = /^commit ([a-f0-9]{40,64})(?:\s|$)/.exec(section)?.[1];
    if (!oid || /^diff --/m.test(section) || section.includes("[truncated:")) continue;
    const names = await query(executable, [...base, "diff-tree", "--root", "-m", "--no-commit-id", "--name-only", "-r", "-z", oid, "--", ...pathspecs], root, env, budget);
    if (names.code !== 0) throw queryFailure("Cannot inspect withheld changes", names);
    const paths = names.output.toString("utf8").split("\0").filter(Boolean);
    if (paths.length && paths.every(path => isSensitivePath(path))) sections[index] = `${section.trimEnd()}\n\n[router_git] changes to sensitive files withheld\n\n`;
  }
  return sections.join("");
}

/** Parse `git config -z --get-regexp` output into allowlisted `key=value` pairs (G9). */
export function parseInheritedConfig(raw: string): string[] {
  const pairs: string[] = [];
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const newline = entry.indexOf("\n");
    const key = (newline === -1 ? entry : entry.slice(0, newline)).toLowerCase();
    const allowed = INHERITED_VALUES.get(key);
    // A value-less entry is boolean true (meaningless for safe.directory).
    const value = newline === -1 ? (key === "safe.directory" ? undefined : "true") : entry.slice(newline + 1);
    if (allowed && value !== undefined && allowed.test(value)) pairs.push(`${key}=${value}`);
  }
  return pairs;
}

const inheritedCache = new Map<string, readonly string[]>();
/**
 * System and global values of the allowlist, read as plain git would see them
 * (honouring the user's GIT_CONFIG_SYSTEM/GLOBAL/NOSYSTEM). Cached per executable
 * and configuration location.
 */
async function inheritedConfig(executable: string, budget: Budget): Promise<readonly string[]> {
  const passed = userConfigVariables();
  const key = JSON.stringify([executable, passed, process.env.HOME, process.env.USERPROFILE, process.env.XDG_CONFIG_HOME]);
  const cached = inheritedCache.get(key);
  if (cached) return cached;
  const cwd = dirname(executable);
  const env: NodeJS.ProcessEnv = { ...strippedEnvironment(), ...passed, GIT_CEILING_DIRECTORIES: dirname(cwd),
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" };
  // `git config --system` ignores GIT_CONFIG_NOSYSTEM, so honour it here (git boolean: yes/on/true/non-zero).
  const nosystem = passed.GIT_CONFIG_NOSYSTEM ?? "";
  const scopes = /^(true|yes|on)$/i.test(nosystem) || (/^-?\d+$/.test(nosystem) && Number(nosystem) !== 0) ? ["--global"] : ["--system", "--global"];
  const pairs: string[] = [];
  for (const scope of scopes) {
    const result = await query(executable, [...hardeningArgs(), "config", scope, "-z", "--get-regexp", INHERITED_QUERY], cwd, env, budget, 64 * 1024);
    // 1: nothing set. Other failures (unreadable/malformed file) only lose fidelity.
    if (result.code === 0) pairs.push(...parseInheritedConfig(result.output.toString("utf8")));
  }
  inheritedCache.set(key, pairs);
  return pairs;
}

/**
 * QA-G-A2-2-1: the user's system/global `safe.directory` values (read by {@link inheritedConfig}, as `inspectGit` does) as
 * `-c safe.directory=<value>` pairs for a hardened git run, whose environment hides the system and global config
 * (`gitEnvironment()`): without them, a repository the user trusts that way fails with "dubious ownership". Only
 * `safe.directory` is passed; any failure to read the user's config yields no pairs (never a wider trust than git's default).
 */
export async function inheritedSafeDirectoryArgs(executable: string, timeoutMs: number = DEADLINE_MS): Promise<string[]> {
  const deadline = performance.now() + timeoutMs;
  const budget: Budget = { timeoutMs: () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Git configuration query timed out");
    return remaining;
  } };
  try {
    const inherited = await inheritedConfig(executable, budget);
    return inherited.filter(pair => pair.startsWith("safe.directory=")).flatMap(pair => ["-c", pair]);
  } catch {
    return [];
  }
}

/**
 * Cross-repo QA round 2: the user's inherited non-executing settings (`core.autocrlf`, `core.eol`, `core.safecrlf`,
 * `core.longpaths`, `core.quotepath`; not `safe.directory`, see {@link inheritedSafeDirectoryArgs}) as `-c key=value` pairs for a
 * hardened git run in `root`, whose environment hides the system and global config (`gitEnvironment()`). Without them a CRLF
 * checkout made under `core.autocrlf=true` reads as modified. Exactly what `inspectGit` passes: a key the repository's own
 * configuration sets is left out (a `-c` value would override it). `base` is the hardening (and trusted `safe.directory`)
 * prefix the repository query runs with. Any failure yields no pairs (the previous behaviour, never a wider setting).
 */
export async function inheritedConfigArgs(executable: string, root: string, base: readonly string[], timeoutMs: number = DEADLINE_MS): Promise<string[]> {
  const deadline = performance.now() + timeoutMs;
  const budget: Budget = { timeoutMs: () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Git configuration query timed out");
    return remaining;
  } };
  try {
    const pairs = (await inheritedConfig(executable, budget)).filter(pair => !pair.startsWith("safe.directory="));
    if (pairs.length === 0) return [];
    const repository = await repositoryConfig(executable, root, gitEnvironment(), [...base], budget);
    return pairs.filter(pair => !repository.overridden.has(pair.slice(0, pair.indexOf("=")))).flatMap(pair => ["-c", pair]);
  } catch {
    return [];
  }
}

/**
 * Repository-level (local, worktree, included) driver programs and line-ending
 * settings. Every configured filter/diff program is blanked with `-c key=` (G1);
 * filters also become optional so a blank one is not a hard failure.
 */
async function repositoryConfig(executable: string, root: string, env: NodeJS.ProcessEnv, base: string[], budget: Budget): Promise<{ neutralize: string[]; overridden: Set<string> }> {
  const result = await query(executable, [...base, "config", "-z", "--name-only", "--get-regexp", REPOSITORY_QUERY], root, env, budget);
  if (result.code !== 0 && result.code !== 1) throw queryFailure("Cannot read repository configuration", result);
  const neutralize: string[] = [];
  const overridden = new Set<string>();
  const optional = new Set<string>();
  for (const key of result.output.toString("utf8").split("\0").filter(Boolean)) {
    const driver = DRIVER_KEYS.exec(key);
    if (!driver) { overridden.add(key.toLowerCase()); continue; }
    // `-c` splits at the first '=': such a key cannot be blanked, so refuse the repository.
    if (key.includes("=")) throw new Error("Refusing repository: a filter/diff driver name contains '=' and cannot be neutralized");
    neutralize.push("-c", `${key}=`);
    if (driver[1] === "filter") optional.add(`filter.${driver[2]}.required=false`);
  }
  for (const setting of optional) neutralize.push("-c", setting);
  return { neutralize, overridden };
}

/** Operations that read working-tree files. */
function readsWorktree(operation: GitOperation, input: GitInput): boolean {
  if (operation === "status") return true;
  if (operation === "diff") return input.mode !== "cached" && !(input.ref ?? "").includes("..");
  return false;
}

/**
 * Tracked directories that are now symlinks/junctions (G5). Node reports
 * junctions as symbolic links. Prefixes are deduplicated, checked shallow-first
 * in bounded batches, and descendants of a linked/missing directory are skipped.
 */
export async function linkedTrackedDirectories(root: string, trackedPaths: Iterable<string>, budget?: Budget): Promise<string[]> {
  const dirs = new Set<string>();
  for (const path of trackedPaths) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const dir = path.slice(0, slash);
      if (dirs.has(dir)) break; // its ancestors were added with it
      dirs.add(dir);
    }
  }
  if (dirs.size > MAX_LINK_CHECKS) throw new Error(`Tracked-directory cap exceeded: too many tracked directories (${dirs.size} > ${MAX_LINK_CHECKS}); use diff mode: cached or a commit range`);
  const levels = new Map<number, string[]>();
  for (const dir of dirs) {
    const depth = dir.split("/").length;
    const level = levels.get(depth) ?? [];
    level.push(dir);
    levels.set(depth, level);
  }
  const blocked = new Set<string>();
  const linked: string[] = [];
  for (const depth of [...levels.keys()].sort((a, b) => a - b)) {
    const level: string[] = [];
    for (const dir of levels.get(depth) ?? []) {
      const parent = dir.lastIndexOf("/");
      if (parent !== -1 && blocked.has(dir.slice(0, parent))) blocked.add(dir);
      else level.push(dir);
    }
    for (let index = 0; index < level.length; index += LSTAT_BATCH) {
      if (budget?.signal?.aborted) throw new Error("Git inspection aborted");
      budget?.timeoutMs();
      await Promise.all(level.slice(index, index + LSTAT_BATCH).map(async dir => {
        let stats: Stats | undefined;
        try { stats = await lstat(join(root, dir)); } catch (error) {
          if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") throw error;
        }
        if (stats?.isDirectory()) return;
        blocked.add(dir);
        if (stats?.isSymbolicLink()) linked.push(dir);
      }));
    }
  }
  return linked.sort();
}

/** Paths named by `diff --numstat -z` records; renames/copies report the new path, as --name-only does. */
export function numstatNames(raw: string, complete = true): string[] {
  const fields = raw.split("\0");
  if (!complete) fields.pop(); // a field cut by the byte bound
  const names: string[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    const tab = field.indexOf("\t", field.indexOf("\t") + 1);
    if (field === "" || tab === -1) continue;
    const path = field.slice(tab + 1);
    if (path) { names.push(path); continue; }
    const renamed = fields[index + 2];
    if (renamed) names.push(renamed);
    index += 2;
  }
  return names;
}

/** C-style pathname display matching core.quotePath; control characters are always escaped. */
export function quoteGitPath(name: string, quoteHigh = true): string {
  // Git's C-style quoting works on UTF-8 bytes, not Unicode code points.
  const escapes: Record<number, string> = { 7: "\\a", 8: "\\b", 9: "\\t", 10: "\\n", 11: "\\v", 12: "\\f", 13: "\\r", 34: '\\"', 92: "\\\\" };
  if (!/[\x00-\x1f\x7f"\\]/.test(name) && (!quoteHigh || !/[^\x00-\x7f]/.test(name))) return name;
  const quoted = [...Buffer.from(name)].map(byte => escapes[byte] ?? (byte < 32 || byte === 127 || (quoteHigh && byte >= 128)
    ? `\\${byte.toString(8).padStart(3, "0")}` : Buffer.from([byte])));
  return `"${Buffer.concat(quoted.map(part => typeof part === "string" ? Buffer.from(part) : part)).toString("utf8")}"`;
}

/**
 * `diff --name-only` without the index auto-refresh (G3) also lists files whose
 * stat data is stale but whose content is unchanged. --numstat compares content,
 * so name-only output is derived from it instead.
 */
async function diffNames(executable: string, argv: string[], root: string, env: NodeJS.ProcessEnv, budget: Budget): Promise<string> {
  const quoteHigh = await quotePathSetting(executable, argv, root, env, budget);
  const args = argv.flatMap(arg => arg === "--name-only" ? ["--numstat", "-z"] : [arg]);
  const result = await spawnBounded(executable, args, root, { env, signal: budget.signal, timeoutMs: budget.timeoutMs() });
  if (!result.truncated && result.code !== 0) throw queryFailure("Git inspection failed", result);
  const names = numstatNames(result.output.toString("utf8"), !result.truncated);
  const text = stripUrlUserinfo(names.map(name => `${quoteGitPath(name, quoteHigh)}\n`).join(""));
  return withWarnings(result.truncated ? `${text}[truncated: output exceeds ${MAX_BYTES} bytes]` : text, result);
}

/** `core.quotePath` as git reads it for this diff argv (default true): how a name read from `-z` output is shown, as git would. */
async function quotePathSetting(executable: string, argv: readonly string[], root: string, env: NodeJS.ProcessEnv, budget: Budget): Promise<boolean> {
  return await quotePathOf(executable, argv.slice(0, argv.indexOf("diff")), root, env, budget);
}

/** `core.quotePath` as git reads it with the top-level options `prefix` (hardening and `-c` settings; default true). */
async function quotePathOf(executable: string, prefix: readonly string[], root: string, env: NodeJS.ProcessEnv, budget: Budget): Promise<boolean> {
  const quoting = await query(executable, [...prefix, "config", "--type=bool", "--get", "core.quotePath"], root, env, budget);
  if (quoting.code !== 0 && quoting.code !== 1) throw queryFailure("Cannot read path quoting configuration", quoting);
  return quoting.output.toString("utf8").trim() !== "false";
}

/** #108: bound of a summary's `--numstat -z` listing (about 40 000 files); a larger one fails the call. */
const DIFF_LISTING_BYTES = 4 * 1024 * 1024;
/** #108: at most this many paths are left out of a role's patch by literal exclude; past it, a summary. */
const MAX_EXCLUDED_PATHSPECS = 200;
/**
 * #108: bound of the patch argv with those excludes, summed as `arg.length + 1` (as the verify runner's MAX_ARGV_CHARS; Windows
 * CreateProcess takes 32767); past it, a summary instead of a spawn error.
 */
const MAX_DIFF_ARGV_CHARS = 30_000;

/** #108 P4: an entry either of whose names is sensitive (sensitive-paths.ts). */
function sensitiveEntry(entry: NumstatEntry): boolean {
  return isSensitivePath(entry.path) || (entry.from !== undefined && isSensitivePath(entry.from));
}

/** #108 P4: a sensitive entry as listed: its names only, never its counts. */
function withheldEntry(entry: NumstatEntry): SummaryEntry {
  return { path: entry.path, ...(entry.from === undefined ? {} : { from: entry.from }), sensitive: true };
}

/** A diff argv with `--numstat -z` right after the subcommand (its first `diff`: refs and pathspecs come later). */
function numstatArgv(argv: readonly string[]): string[] {
  const at = argv.indexOf("diff");
  return [...argv.slice(0, at + 1), "--numstat", "-z", ...argv.slice(at + 1)];
}

/** The listing of a summary's diff argv, parsed. */
async function diffListing(executable: string, argv: readonly string[], root: string, env: NodeJS.ProcessEnv, budget: Budget) {
  const listing = await spawnBounded(executable, numstatArgv(argv), root, { env, signal: budget.signal, timeoutMs: budget.timeoutMs(), maxBytes: DIFF_LISTING_BYTES });
  if (listing.truncated) throw new Error(`Git diff listing exceeds ${DIFF_LISTING_BYTES / (1024 * 1024)} MiB; call router_git_diff with path, or mode stat`);
  if (listing.code !== 0) throw queryFailure("Git inspection failed", listing);
  return { entries: parseNumstat(listing.output.toString("utf8")), result: listing };
}

/** #108 slice 3: bound of the `--raw -z --no-abbrev` listing handles are minted from; past it, no handles. */
const RAW_LISTING_BYTES = 4 * DIFF_LISTING_BYTES;
/** #108 slice 3: a mintable line is measured with this in place of its handle (the same length). */
const HANDLE_PLACEHOLDER = `gd_${"0".repeat(10)}`;

/** #108 slice 3: how a summary mints: the bound closure, the work-root scope, and whether the diff reads the working tree. */
interface SummaryMinting { readonly mint: (target: HandleTarget) => string | undefined; readonly scope?: string; readonly worktree: boolean }

/** Names of a listed entry, as one key. */
function namesOf(entry: { readonly path: string; readonly from?: string }): string {
  return JSON.stringify([entry.from ?? null, entry.path]);
}

/**
 * #108 slice 3: the file versions (modes, blob ids, status) of `entries`, the visible listing, from one `--raw -z --no-abbrev`
 * listing of the same argv, paired by names (pairRawEntries). `unavailable` (a note) when the listings disagree or it is too large.
 */
async function listedVersions(executable: string, argv: readonly string[], root: string, env: NodeJS.ProcessEnv, budget: Budget,
  entries: readonly NumstatEntry[]): Promise<{ versions: Map<string, RawEntry> } | { unavailable: string }> {
  const at = argv.indexOf("diff");
  const listing = await spawnBounded(executable, [...argv.slice(0, at + 1), "--raw", "-z", "--no-abbrev", ...argv.slice(at + 1)], root,
    { env, signal: budget.signal, timeoutMs: budget.timeoutMs(), maxBytes: RAW_LISTING_BYTES });
  if (listing.truncated) return { unavailable: "[router_git] handles unavailable: the file listing is too large; call router_git_diff with path" };
  if (listing.code !== 0) throw queryFailure("Git inspection failed", listing);
  const raw = parseRawDiff(listing.output.toString("utf8"));
  const paired = raw === undefined ? undefined : pairRawEntries(entries, raw);
  if (paired === undefined) return { unavailable: "[router_git] handles unavailable: the working tree changed while listing; call again" };
  const versions = new Map<string, RawEntry>();
  paired.forEach((record, index) => { if (record !== undefined) versions.set(namesOf(entries[index]!), record); });
  return { versions };
}

/**
 * #108 slice 3: the file version a listed entry names, when one of its sides can be expanded: never for an unmerged or unknown
 * pair, a sensitive name, or a pair whose sides are all binary, links, submodules, absent or the working tree.
 */
function listedVersion(entry: NumstatEntry, record: RawEntry, root: string, minting: SummaryMinting): HandleTarget | undefined {
  if (record.status === "U" || record.status === "X" || isSensitivePath(record.path) || (record.from !== undefined && isSensitivePath(record.from))) {
    return undefined;
  }
  const old = record.status === "A" || !isBlobId(record.oldOid) ? undefined : { path: record.from ?? record.path, oid: record.oldOid, mode: record.oldMode };
  const next = record.status === "D" ? undefined
    : { path: record.path, mode: record.newMode, worktree: minting.worktree, ...(minting.worktree || !isBlobId(record.newOid) ? {} : { oid: record.newOid }) };
  const target: HandleTarget = {
    toplevel: root, status: record.status, ...(minting.scope === undefined ? {} : { scope: minting.scope }),
    ...(old === undefined ? {} : { old }), ...(next === undefined ? {} : { new: next }), ...(entry.added === undefined ? { binary: true } : {}),
  };
  return expandable(target) ? target : undefined;
}

/** #108 slice 3: mint a shown version's handle; a working-tree side adds its lstat. No handle when that lstat fails. */
function mintVersion(target: HandleTarget, root: string, minting: SummaryMinting): string | undefined {
  if (target.new?.worktree !== true) return minting.mint(target);
  let worktreeStat: WorktreeStat;
  try {
    const stats = lstatSync(join(root, target.new.path), { bigint: true });
    worktreeStat = { size: String(stats.size), mtimeNs: String(stats.mtimeNs), ino: String(stats.ino) };
  } catch {
    return undefined; // the file changed or vanished since it was listed: no handle (fail closed)
  }
  return minting.mint({ ...target, worktreeStat });
}

/**
 * #108 slice 3: `entries` with the handles of the lines `shown` lets through (it measures each mintable line with a handle's
 * length in place), the list options (the expand sentence, and `limit`: that count, so that a line left without a handle is never
 * shown in its room), and the note when no handle could be minted from the listing. Sensitive entries never get one; without
 * `minting` nothing changes and nothing is spawned.
 */
async function mintedEntries(entries: readonly SummaryEntry[], visible: readonly NumstatEntry[], minting: SummaryMinting | undefined,
  run: { executable: string; argv: readonly string[]; root: string; env: NodeJS.ProcessEnv; budget: Budget },
  shown: (entries: readonly SummaryEntry[], handles: SummaryHandles) => number)
  : Promise<{ entries: readonly SummaryEntry[]; list: { handles?: SummaryHandles; limit?: number }; note: string }> {
  if (minting === undefined || entries.every(entry => entry.sensitive === true)) return { entries, list: {}, note: "" };
  let listed: Awaited<ReturnType<typeof listedVersions>>;
  try {
    listed = await listedVersions(run.executable, run.argv, run.root, run.env, run.budget, visible);
  } catch (error) {
    // The listing is optional: when it fails (a timeout, a non-zero exit) the summary is still given, without handles. An abort
    // of the call is the caller's to see.
    if (run.budget.signal?.aborted === true) throw error;
    return { entries, list: {}, note: "[router_git] handles unavailable: the file listing failed; call again" };
  }
  if ("unavailable" in listed) return { entries, list: {}, note: listed.unavailable };
  const targets = entries.map(entry => {
    const record = entry.sensitive === true ? undefined : listed.versions.get(namesOf(entry));
    return record === undefined ? undefined : listedVersion(entry, record, run.root, minting);
  });
  if (targets.every(target => target === undefined)) return { entries, list: {}, note: "" };
  const handles: SummaryHandles = { worktree: minting.worktree };
  const count = shown(entries.map((entry, index) => targets[index] === undefined ? entry : { ...entry, handle: HANDLE_PLACEHOLDER }), handles);
  const minted = entries.map((entry, index) => {
    const target = targets[index];
    const handle = target === undefined || index >= count ? undefined : mintVersion(target, run.root, minting);
    return handle === undefined ? entry : { ...entry, handle };
  });
  return { entries: minted, list: { handles, limit: count }, note: "" };
}

/** Notes, each on its own line(s). */
function joinedNotes(parts: readonly string[]): string {
  return parts.filter(part => part !== "").map(part => part.endsWith("\n") ? part : `${part}\n`).join("");
}

/**
 * #108 slice 1 (OpenCode v2 roles mode, role sessions): a `patch`/`cached` diff without `path`. `argv` is the diff's own (sensitive
 * paths, links replaced by directories and the work-root scope already excluded); `note` is the skipped-links note, if any.
 * 1. The files of the diff are listed (`--numstat -z`); those of an excluded kind (lockfiles, snapshots, goldens, fixtures, by
 *    the new path) are left out of the patch by literal pathspec (and a rename's old name, unless a listed file still has that
 *    name, as a copy's source does).
 * 2. A patch of at most 8 KiB is returned as before (credentials redacted, sensitive sections withheld), followed by the list
 *    of excluded files with their kind and counts, when there are any; an excluded file with a sensitive name is listed by name
 *    only (`sensitive: content withheld`).
 * 3. Otherwise (or with more than {@link MAX_EXCLUDED_PATHSPECS} excluded files, or a patch argv above
 *    {@link MAX_DIFF_ARGV_CHARS}) the answer is a summary: every file in git's order, its counts, excluded files marked, and
 *    sensitive files by name only. Sensitive files are found by listing the same diff without the sensitive exclusions: a file
 *    found only there, or one sensitive-paths.ts flags, is never shown with counts. At most 4 KiB, with the exact count of what
 *    it leaves out.
 * 4. Slice 3, with `minting`: every shown line of the summary or the excluded list that is not sensitive and has a side that can
 *    be expanded ends with its `gd_` handle ({@link mintedEntries}); lines the bound leaves out get none.
 */
async function summarizedDiff(executable: string, argv: string[], root: string, env: NodeJS.ProcessEnv, budget: Budget, note: string,
  minting?: SummaryMinting): Promise<string> {
  const run = { executable, argv, root, env, budget };
  const visible = await diffListing(executable, argv, root, env, budget);
  const excluded: SummaryEntry[] = visible.entries.flatMap(entry => {
    const kind = entryExcludedKind(entry);
    return kind === undefined ? [] : [sensitiveEntry(entry) ? withheldEntry(entry) : { ...entry, excluded: kind }];
  });
  const quoteHigh = await quotePathSetting(executable, argv, root, env, budget);
  const display = (path: string) => stripUrlUserinfo(quoteGitPath(path, quoteHigh));
  // An excluded entry's old name is left out too (a rename's deletion side), unless a listed file still has that name: a copy's
  // source (`diff.renames=copies`) keeps its own hunks.
  const listed = new Set(visible.entries.map(entry => entry.path));
  const pathspecs = [...new Set(excluded.flatMap(entry => entry.from === undefined || listed.has(entry.from) ? [entry.path] : [entry.from, entry.path]))]
    .map(path => `:(exclude,literal)${path}`);
  const argvChars = [...argv, ...pathspecs].reduce((sum, arg) => sum + arg.length + 1, 0);
  let reason: SummaryReason = "many-excluded";
  // The argv bound only decides for the excludes added here; a base argv that is too long by itself fails as before.
  if (pathspecs.length === 0 || (pathspecs.length <= MAX_EXCLUDED_PATHSPECS && argvChars <= MAX_DIFF_ARGV_CHARS)) {
    const patch = await spawnBounded(executable, [...argv, ...pathspecs], root,
      { env, signal: budget.signal, timeoutMs: budget.timeoutMs(), maxBytes: DIFF_SUMMARY_THRESHOLD_BYTES });
    if (!patch.truncated) {
      if (patch.code !== 0) throw queryFailure("Git inspection failed", patch);
      const output = filterSensitiveDiff(withWarnings(stripUrlUserinfo(patch.output.toString("utf8")), patch));
      const minted = await mintedEntries(excluded, visible.entries, minting, run, (list, handles) => excludedListShown(list, display, { handles }));
      const list = renderExcludedList(minted.entries, display, minted.list);
      const parts = [output, list, minted.note, note].filter(part => part !== "");
      return parts.map((part, index) => index < parts.length - 1 && !part.endsWith("\n") ? `${part}\n` : part).join("");
    }
    reason = "large";
  }
  const sensitive = new Set(sensitiveGitPathspecs());
  const dash = argv.indexOf("--");
  const everything = await diffListing(executable, argv.filter((arg, index) => index < dash || !sensitive.has(arg)), root, env, budget);
  const shown = new Set(visible.entries.map(entry => entry.path));
  const entries: SummaryEntry[] = everything.entries.map(entry => {
    if (!shown.has(entry.path) || sensitiveEntry(entry)) return withheldEntry(entry);
    const kind = entryExcludedKind(entry);
    return kind === undefined ? entry : { ...entry, excluded: kind };
  });
  const warnings = withWarnings("", visible.result);
  const footer = joinedNotes([warnings, note]);
  const minted = await mintedEntries(entries, visible.entries, minting, run, (list, handles) => diffSummaryShown(list, display, { reason, footer, handles }));
  return renderDiffSummary(minted.entries, display, { reason, footer: minted.note === "" ? footer : joinedNotes([warnings, minted.note, note]), ...minted.list });
}

/** The note appended when tracked directories replaced by links were left out of an inspection. */
function linkedNote(linked: readonly string[]): string {
  return linked.length === 0 ? ""
    : `[router_git] skipped tracked directories replaced by symlinks/junctions: ${linked.slice(0, 20).join(", ")}${linked.length > 20 ? ", ..." : ""}`;
}

/**
 * Phase 2.1: `ls-files` with its listing filtered (leases). The listing is read NUL-separated, so a name git would quote is still
 * matched by its real spelling; the filter's `kept` paths are printed one per line, then its note. A `[truncated: …]` marker the
 * bounded runner appended stays last. A throwing filter propagates: the call fails and lists nothing (fail closed).
 */
async function filteredListing(executable: string, argv: string[], root: string, env: NodeJS.ProcessEnv, budget: Budget,
  filter: NonNullable<GitInspectOptions["filterSearch"]>): Promise<string> {
  const at = argv.indexOf("ls-files");
  const run = (args: string[]) => runBoundedProcess(executable, args, root, { signal: budget.signal, timeoutMs: budget.timeoutMs(), env });
  if (at < 0) return await run(argv); // not a listing argv: nothing to filter
  const raw = await run([...argv.slice(0, at + 1), "-z", ...argv.slice(at + 1)]);
  const marker = /\n?\[truncated:[^\]]*\]\s*$/.exec(raw);
  const body = marker === null ? raw : raw.slice(0, marker.index);
  const listed = body.split("\0").filter(name => name !== "");
  const { kept, note } = filter(root, listed);
  const lines = [...kept, ...(note === undefined || note === "" ? [] : [note])];
  const text = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  return marker === null ? text : `${text}${marker[0].replace(/^\n/, "")}`;
}

export function nearestRepository(directory: string): string | undefined {
  for (let current = directory; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return current;
    if (dirname(current) === current) return undefined;
  }
}

/**
 * Phase 2.1 (`LeaseSeams.repoKeyOf`): the repository and work tree containing `dir`, or undefined outside any (and when its `.git`
 * cannot be read safely). `repo` is the common git directory, so every linked worktree of one repository shares it; `tree` is the
 * checkout. Both are real paths. Reads `.git` pointers only (bounded, never followed onto a network or device path); spawns nothing.
 */
export function repositoryIdentity(dir: string): { repo: string; tree: string } | undefined {
  try {
    const checkout = nearestRepository(dir);
    if (checkout === undefined) return undefined;
    const pointers = gitPointers(checkout);
    if (pointers === undefined) return undefined;
    return { repo: realpath(pointers.common), tree: realpath(checkout) };
  } catch {
    return undefined; // unreadable or refused (link, network/device path): outside any repository for the lease keys
  }
}

/** Honour an explicit containing worktree; otherwise discover the nearest checkout, including linked worktrees. */
function sessionBoundary(session: string, worktree: string | undefined): string {
  if (worktree && isAbsolute(worktree) && isDirectory(worktree)) {
    const real = realpath(worktree);
    if (dirname(real) !== real && inside(real, session)) return real;
  }
  return nearestRepository(session) ?? session;
}

/** Two existing paths are the same file or directory (real paths, case folded on win32); false when either does not resolve. */
function sameOnDisk(a: string, b: string): boolean {
  try { return foldCase(realpath(a)) === foldCase(realpath(b)); } catch { return false; }
}

/** A role work root's checkout and the git directories its `.git` pointers name (QA-G-A2-2). */
interface RoleRepository { checkout: string; pointers: GitPointers }

/**
 * QA-G-A2-2, before anything is spawned: the work root's checkout and its `.git` pointers (a network/device pointer throws, see
 * {@link gitPointers}); with `dispatchRepository`, the common directory must be the one of the repository the dispatch listed
 * the worktrees in.
 */
function roleRepository(session: string, dispatchRepository: string | undefined): RoleRepository {
  const checkout = nearestRepository(session);
  if (checkout === undefined) throw new Error("The bound work root is not inside a git checkout");
  const pointers = gitPointers(checkout);
  if (pointers === undefined) throw new Error("Cannot read the work root's .git");
  if (dispatchRepository !== undefined) {
    const listedCheckout = isDirectory(dispatchRepository) ? nearestRepository(realpath(dispatchRepository)) : undefined;
    const listed = listedCheckout === undefined ? undefined : gitPointers(listedCheckout);
    if (listed === undefined) throw new Error("refused: the repository listed at dispatch cannot be read");
    if (!sameOnDisk(listed.common, pointers.common)) throw new Error("refused: the work root's repository is not the repository listed at dispatch");
  }
  return { checkout, pointers };
}

/**
 * QA-G-A2-2, once git can be run: `rev-parse --absolute-git-dir --git-common-dir` in the work root must name the directories its
 * `.git` pointers name (never a network/device path); a linked worktree's git directory must be `<common>/worktrees/<id>` and its
 * `gitdir` file must point back to this checkout's `.git` — which is how `git worktree list` listed the root at dispatch.
 */
async function verifyRoleRepository(executable: string, base: string[], session: string, env: NodeJS.ProcessEnv, budget: Budget, role: RoleRepository): Promise<void> {
  const dirs = await query(executable, [...base, "rev-parse", "--absolute-git-dir", "--git-common-dir"], session, env, budget, 64 * 1024);
  if (dirs.code !== 0) throw queryFailure("Cannot resolve the repository's git directories", dirs);
  const [gitDir, commonDir] = dirs.output.toString("utf8").split(/\r?\n/).map(line => line.trim());
  if (!gitDir || !commonDir) throw new Error("Cannot resolve the repository's git directories");
  if (isNetworkOrDevicePath(gitDir) || isNetworkOrDevicePath(commonDir)) throw new Error("Refusing repository: git reports a network or device path");
  const { pointers, checkout } = role;
  if (!sameOnDisk(gitDir, pointers.gitdir) || !sameOnDisk(resolve(session, commonDir), pointers.common)) {
    throw new Error("refused: the repository git reports is not the one the work root's .git names");
  }
  if (sameOnDisk(pointers.gitdir, pointers.common)) return; // a main worktree (or a submodule's checkout): its own git directory
  if (!sameOnDisk(dirname(pointers.gitdir), join(pointers.common, "worktrees"))) {
    throw new Error("refused: the work root's git directory is not a worktree of the repository listed at dispatch");
  }
  const back = readBoundedRegularFile(join(pointers.gitdir, "gitdir"), GIT_POINTER_BYTES, "gitdir")?.trim() ?? "";
  if (back === "" || isNetworkOrDevicePath(back) || !sameOnDisk(resolve(pointers.gitdir, back), join(checkout, ".git"))) {
    throw new Error("refused: the work root's git directory does not point back to this work root (not the worktree listed at dispatch)");
  }
}

/** An open inspection: what every git call of one tool call shares once its repository is resolved and checked. */
interface Inspection {
  readonly executable: string;
  /** The user's inherited allowlisted settings (G9). */
  readonly inherited: readonly string[];
  /** `-c safe.directory=…` pairs of the user's config. */
  readonly trusted: readonly string[];
  /** Hardening plus `trusted`: the prefix of every git argv. */
  readonly base: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly budget: Budget;
  /** The repository's top level, a real path. */
  readonly root: string;
  /** A role work root below the top level (repository-relative, `/`-separated; QA-G-A2-4). */
  readonly scope?: string;
}

/**
 * The setup shared by {@link inspectGit} and a handle expansion (#108 slice 3): one tool-call deadline, a git executable outside
 * the session's tree (G4), the user's inherited settings (G9), discovery bounded by the session's worktree (G11), the top level,
 * and, for a role work root, its `.git` pointers before anything is spawned and the directories git reports after
 * (QA-G-A2-2), with the scope of a work root below the top level (QA-G-A2-4).
 */
async function openInspection(directory: string, signal: AbortSignal | undefined, options: GitInspectOptions): Promise<Inspection> {
  // Discovery and inspection share one tool-call deadline, not two 15 s waits (SD-3b-8: with a `root`, resolution shares it too).
  const deadline = performance.now() + (options.deadlineAt === undefined ? DEADLINE_MS : options.deadlineAt - Date.now());
  const budget: Budget = { signal, timeoutMs: () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Git inspection timed out");
    return remaining;
  } };
  if (!isDirectory(directory)) throw new Error("Session directory does not exist");
  const session = realpath(directory);
  const boundary = sessionBoundary(session, options.worktree);
  // QA-G-A2-2: a role work root's `.git` pointers are checked before anything is spawned.
  const role = options.role === undefined ? undefined : roleRepository(session, options.role.dispatchRepository);
  // G4: never run a git that lives in the session's tree, checked before anything is spawned.
  const nearest = nearestRepository(session);
  const executable = selectGitExecutable(options.executables ?? defaultCandidates(), [session, boundary, ...(nearest ? [nearest] : []), ...(options.guards ?? [])]);
  const inherited = await inheritedConfig(executable, budget);
  const trusted = inherited.filter(pair => pair.startsWith("safe.directory=")).flatMap(pair => ["-c", pair]);
  const base = [...hardeningArgs(), ...trusted];
  // G11: discovery cannot climb above the session's worktree.
  const env = gitEnvironment(dirname(boundary) === boundary ? {} : { GIT_CEILING_DIRECTORIES: dirname(boundary) });
  const shown = await runBoundedProcess(executable, [...base, "rev-parse", "--show-toplevel"],
    session, { signal, timeoutMs: budget.timeoutMs(), env });
  const top = shown.trim();
  if (!top || !isAbsolute(top) || !existsSync(top)) throw new Error("Cannot resolve repository toplevel");
  const root = realpath(top);
  if (!inside(boundary, root)) throw new Error("Repository toplevel is outside the session worktree");
  if (inside(root, executable)) throw new Error(`Refusing git executable inside the repository: ${executable}`);
  // QA-G-A2-4: a role work root below the top level limits every path and listing to it (`scope`, repository-relative).
  let scope: string | undefined;
  if (role !== undefined) {
    await verifyRoleRepository(executable, base, session, env, budget, role);
    if (!inside(root, session)) throw new Error("refused: the work root is not inside its repository's top level");
    const below = relative(root, session);
    scope = below === "" ? undefined : below.split(/[\\/]/).join("/");
  }
  return { executable, inherited, trusted, base, env, budget, root, ...(scope === undefined ? {} : { scope }) };
}

/**
 * The `-c` settings of an open inspection, placed after the hardening: the user's trusted `safe.directory` values, the user's
 * inherited settings the repository does not set itself (G9), and every repository driver program blanked (G1).
 */
async function inspectionConfig(inspection: Inspection): Promise<string[]> {
  const { executable, root, env, base, budget, trusted, inherited } = inspection;
  const repository = await repositoryConfig(executable, root, env, base, budget);
  return [...trusted,
    ...inherited.filter(pair => !pair.startsWith("safe.directory=") && !repository.overridden.has(pair.slice(0, pair.indexOf("=")))).flatMap(pair => ["-c", pair]),
    ...repository.neutralize];
}

export async function inspectGit(operation: GitOperation, input: GitInput, directory: string, signal?: AbortSignal, options: GitInspectOptions = {}): Promise<string> {
  validateInput(operation, input);
  const inspection = await openInspection(directory, signal, options);
  const { executable, base, env, budget, root, scope } = inspection;
  const scopeSpec = scope === undefined ? [] : [`:(literal)${scope}`];
  const config = await inspectionConfig(inspection);
  let linked: string[] = [];
  if (readsWorktree(operation, input)) {
    const index = await spawnBounded(executable, [...base, "ls-files", "-z", "--cached", ...(scope === undefined ? [] : ["--", ...scopeSpec])], root,
      { env, signal, timeoutMs: budget.timeoutMs(), maxBytes: MAX_INDEX_BYTES });
    if (index.truncated) throw new Error(`Tracked-index listing size cap exceeded (${MAX_INDEX_BYTES} bytes); use diff mode: cached or a commit range`);
    if (index.code !== 0) throw queryFailure("Cannot list tracked files", index);
    linked = await linkedTrackedDirectories(root, index.output.toString("utf8").split("\0").filter(Boolean), budget);
    if (linked.length > MAX_LINKED_EXCLUDES) throw new Error("Refusing inspection: too many tracked directories were replaced by links; use diff mode: cached or a commit range");
  }
  let inspected = input;
  if (operation === "show") {
    // Deliberately single-object only: log/diff accept ranges, show preserves tag messages.
    if (input.ref?.includes("..")) throw new Error("Git show accepts one commit or annotated tag, not ranges; use log or diff for a range");
    const object = await query(executable, [...base, "rev-parse", "--verify", "--end-of-options", input.ref ?? "HEAD"], root, env, budget);
    const oid = object.output.toString("utf8").trim();
    const refused = () => new Error("Git show requires a commit or annotated tag pointing to a commit (not a blob/tree); use read for sensitive files (asks for approval)");
    if (object.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw refused();
    const type = await query(executable, [...base, "cat-file", "-t", oid], root, env, budget);
    const kind = type.output.toString("utf8").trim();
    if (type.code !== 0 || !["commit", "tag"].includes(kind)) throw refused();
    if (kind === "tag") {
      const commit = await query(executable, [...base, "rev-parse", "--verify", `${oid}^{commit}`], root, env, budget);
      if (commit.code !== 0) throw refused();
    }
    inspected = { ...input, ref: oid };
  }
  const argv = gitArgv(operation, inspected, root, { config, exclude: linked, ...(scope === undefined ? {} : { scope }) });
  // #108 (v2 roles mode, role sessions): a patch without `path` lists excluded content and is summarized above 8 KiB.
  if (operation === "diff" && options.summary === true && input.path === undefined && (input.mode === undefined || input.mode === "patch" || input.mode === "cached")) {
    // Slice 3: the handles name blobs of this repository, bound to the session and the way the caller reached it.
    const minting: SummaryMinting | undefined = options.mintHandle === undefined ? undefined
      : { mint: options.mintHandle, ...(scope === undefined ? {} : { scope }), worktree: readsWorktree(operation, input) };
    return await summarizedDiff(executable, argv, root, env, budget, linkedNote(linked), minting);
  }
  const searchFilter = operation === "ls_files" ? options.filterSearch : undefined;
  const raw = searchFilter !== undefined
    ? await filteredListing(executable, argv, root, env, budget, searchFilter)
    : operation === "diff" && input.mode === "name-only"
      ? await diffNames(executable, argv, root, env, budget)
      : await runBoundedProcess(executable, argv, root, { signal, timeoutMs: budget.timeoutMs(), env });
  let output = ["show", "diff", "log"].includes(operation) ? filterSensitiveDiff(raw) : raw;
  if (operation === "show" || operation === "log") output = await annotateWithheld(output, executable, base, root, env, budget, scopeSpec);
  if (linked.length === 0) return output;
  return `${output}${output.endsWith("\n") || output === "" ? "" : "\n"}${linkedNote(linked)}`;
}

/**
 * A work-root resolver's answer for one session (R6/P-18, QA-P13-1-10). It is explicit
 * so that a lost binding can never read as "not a role session" (fail closed):
 * - `{ role: false }`: not a role session. The tool behaves exactly as without a
 *   resolver (`context.directory` / `context.worktree`, I1).
 * - `{ role: true, root: null }`: a role session without a binding (or with
 *   `workRoot: null`). The tool refuses and spawns nothing (I9).
 * - `{ role: true, root }`: the absolute work root bound to the session (a drive or
 *   UNC path on win32, never root-relative). The tool inspects that directory (its
 *   repository is discovered from it, never above its checkout; only paths inside the
 *   root are shown or accepted, QA-G-A2-4; its `.git` pointers are checked, QA-G-A2-2) and ignores
 *   `context.directory`/`context.worktree`, which under the v2 bridge name the main
 *   checkout rather than a sibling worktree (S11, P-10).
 * Any other answer, or a throwing resolver, is reported as a tool error; nothing is spawned.
 */
export type WorkRootAnswer = { role: false } | { role: true; root: string | null; repository?: string };
/**
 * P1.3 injects, P2.1 wires it to the dispatch binding. Shared by router_git_* and
 * router_run (QA-P13-2-8); router_run refuses `{ role: false }` (it exists for role
 * sessions only) as well as `{ role: true, root: null }`.
 */
export type GitWorkRootResolver = (sessionID: string) => WorkRootAnswer;
export interface GitToolsOptions {
  resolveWorkRoot?: GitWorkRootResolver;
  /**
   * QA-G-A2-2: the directory in whose repository role dispatches list their worktrees (the plugin's directory). In role mode the
   * bound work root's common git directory must be that repository's. Absent: only the work root's own pointers are checked.
   */
  dispatchRepository?: string;
  /**
   * Cross-repo (3b.3, OpenCode v2 roles mode only): resolves a `root` argument against the session's read set and admission.
   * Only when set do the tools declare `root` and the longer description (SD-3b-1); absent, schema and behaviour are unchanged.
   */
  resolveRoot?: GitRootResolver;
  /**
   * #108 slice 1 (OpenCode v2, roles mode at start only): a role session's `router_git_diff` (in its work root or with `root`) is
   * stat-first, see {@link GitInspectOptions.summary}. Other sessions, and every tool's schema and description, are unchanged.
   */
  summarizeDiffs?: boolean;
  /**
   * #108 slice 3 (OpenCode v2, roles mode at start only, with `summarizeDiffs`): a role session's diff summary lines carry `gd_`
   * handles, and `router_git_show` declares `handle`, `lines` and `side` to expand one. Absent: schemas and behaviour unchanged.
   */
  handles?: boolean;
  /**
   * #108 slice 4 (OpenCode v2, roles mode at start only): `router_git_diff`, `_status`, `_show` and `_log` declare `force`, and a
   * role session's identical repeated answer becomes a stub (answer-dedup.ts). Absent: schema and behaviour are unchanged.
   */
  dedupe?: boolean;
}

/**
 * A `root` resolver's answer (structurally `GitRootResolution` of `routing/roles/git-root.ts`, not imported: no cycle):
 * - `{ ok: false, reason }`: refused; the tool reports `refused: <reason>` and spawns nothing.
 * - `{ ok: true, inWorkRoot: true }`: `root` names the work root; the tool behaves exactly as without `root` (SD-3b-4).
 * - `{ ok: true, inWorkRoot: false, … }`: an admitted repository; the tool inspects `root` (the git cwd only) with the role
 *   hardening against `repository`, guards for `root` and `workRoot`, and `provenance` as its first line (SD-3b-6, SD-3b-7).
 */
export type GitRootAnswer =
  | { readonly ok: false; readonly reason: string }
  | { readonly ok: true; readonly inWorkRoot: true }
  | {
    readonly ok: true;
    readonly inWorkRoot: false;
    readonly root: string;
    readonly repository: string;
    readonly name: string;
    readonly branch: string | null;
    readonly workRoot: string;
    readonly provenance: string;
  };
/** Resolves `root` for one call; `deadlineAt` (a `Date.now()` value) is the call's single 15 s deadline (SD-3b-8). */
export type GitRootResolver = (value: string, ctx: { sessionID: string; signal?: AbortSignal; deadlineAt: number }) => Promise<GitRootAnswer>;

/** The refusal for a resolver answer that is not a {@link GitRootAnswer} (fail closed, SD-3b-11). */
const INVALID_ROOT_ANSWER = "the root resolver returned an invalid answer; nothing ran";

/** Validate a `root` resolver answer; anything malformed becomes a refusal (never an inspection). */
export function checkGitRootAnswer(answer: unknown): GitRootAnswer {
  const refused: GitRootAnswer = { ok: false, reason: INVALID_ROOT_ANSWER };
  if (typeof answer !== "object" || answer === null) return refused;
  const a = answer as Record<string, unknown>;
  if (a.ok === false) return typeof a.reason === "string" && a.reason.trim() !== "" ? { ok: false, reason: a.reason } : refused;
  if (a.ok !== true) return refused;
  if (a.inWorkRoot === true) return { ok: true, inWorkRoot: true };
  if (a.inWorkRoot !== false) return refused;
  const { root, repository, name, branch, workRoot, provenance } = a;
  const fullPath = (value: unknown): value is string => typeof value === "string" && isFullPath(value) && !isNetworkOrDevicePath(value);
  if (!fullPath(root) || !fullPath(repository) || !fullPath(workRoot)) return refused;
  if (typeof name !== "string" || name === "" || (branch !== null && typeof branch !== "string")) return refused;
  // The provenance is the output's first line: one non-empty line.
  if (typeof provenance !== "string" || provenance.trim() === "" || /[\r\n]/.test(provenance)) return refused;
  return { ok: true, inWorkRoot: false, root, repository, name, branch, workRoot, provenance };
}

/** Validate a resolver answer; throws for anything that is not a WorkRootAnswer. */
export function checkWorkRootAnswer(answer: unknown): WorkRootAnswer {
  if (typeof answer === "object" && answer !== null && "role" in answer) {
    const { role } = answer as { role: unknown };
    if (role === false) return { role: false };
    if (role === true && "root" in answer) {
      const { root } = answer as { root: unknown };
      if (root === null) return { role: true, root: null };
      if (typeof root === "string" && isFullPath(root)) {
        // Cross-repo (P1.5): the binding's repository, when the dispatch recorded one, replaces the session directory's.
        const { repository } = answer as { repository?: unknown };
        if (repository === undefined) return { role: true, root };
        if (typeof repository === "string" && isFullPath(repository)) return { role: true, root, repository };
        throw new Error("Bound repository is not an absolute path");
      }
      throw new Error("Bound work root is not an absolute path");
    }
  }
  throw new Error("Invalid work-root answer: expected { role: false } or { role: true, root }");
}

/** Phase 2.1: a process-wide filter for the listings of `router_git_ls_files` (leases); installed by the v2 adapter only. */
export type GitSearchFilter = (e: { sessionID: string; root: string; paths: readonly string[] }) => { kept: readonly string[]; note?: string };
let installedSearchFilter: GitSearchFilter | undefined;
/** Install the listing filter; the returned function removes it (only while it is still the installed one). */
export function installGitSearchFilter(filter: GitSearchFilter): () => void {
  installedSearchFilter = filter;
  return () => { if (installedSearchFilter === filter) installedSearchFilter = undefined; };
}

/** SD-3b-1: appended to every router_git_* description only when a `root` resolver is configured. */
const GIT_ROOT_DESCRIPTION_SUFFIX = " Role agents may set root to inspect another repository they may read (its absolute top-level path, or its name below routing.repoParents).";
const GIT_ROOT_ARG_DESCRIPTION = "Another repository to inspect, read-only: its absolute top-level path, or its name below routing.repoParents; path is then relative to it";
const UNSAFE_DISPLAY = /[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\u2028\u2029[\]]/u;

/** A `root` value as echoed into an error: `displaySafe` of `routing/roles/read-set.ts` (not imported: read-set imports this module). */
function displayRoot(text: string): string {
  if (!UNSAFE_DISPLAY.test(text)) return text;
  const quoted = quoteGitPath(text, true);
  return (quoted.startsWith('"') ? quoted : `"${quoted}"`).replaceAll("[", "\\133").replaceAll("]", "\\135");
}

/**
 * 3b.3: one call with `root` (SD-3b-4, SD-3b-6 to SD-3b-8). Undefined: `root` names the work root, inspect as without it.
 * `root` is only the git cwd, never a git argument; a refusal or a malformed answer spawns nothing. `filtering` (leases, Phase 2.1)
 * applies to the other repository's listing as to the work root's, and `summary` (#108) to its diff. `settle` (#108 slice 4)
 * receives every answer it gives, with the other repository's path once `root` resolved to one (undefined before).
 */
type AdmittedRootAnswer = Extract<GitRootAnswer, { inWorkRoot: false }>;

/**
 * F2, before anything is spawned: `root` is still the real path the resolver answered (no junction or link swapped in since
 * resolution), and a main worktree's `.git` is its own git directory (no gitdir file, link or junction naming another
 * repository): for a main worktree the dispatch check compares `root` with itself. The refusal reason, or undefined when admitted.
 * Shared by a `root` call and a cross-repo handle expansion (#108 slice 3), which re-resolves its `root` every time.
 */
function admittedRoot(value: string, answer: AdmittedRootAnswer): string | undefined {
  let real: string | undefined;
  try { real = realpath(answer.root); } catch { real = undefined; }
  if (real === undefined || foldCase(real) !== foldCase(answer.root)) {
    return `root=${displayRoot(value)}: ${displayRoot(answer.root)} changed since it was resolved; nothing ran`;
  }
  if (sameOnDisk(answer.repository, answer.root)) {
    const dotGit = join(answer.root, ".git");
    let own = false;
    try { const stats = lstatSync(dotGit); own = stats.isDirectory() && !stats.isSymbolicLink(); } catch { own = false; }
    if (!own) return `root=${displayRoot(value)}: ${displayRoot(dotGit)} is not the repository's own git directory; nothing ran`;
  }
  return undefined;
}

/** The inspection options of an admitted `root`: the role hardening against its repository, guards for it and the work root. */
function rootInspection(answer: AdmittedRootAnswer, executables: readonly string[], deadlineAt: number): GitInspectOptions {
  return {
    executables, guards: [...workRootGuards(answer.root), ...workRootGuards(answer.workRoot)],
    role: { dispatchRepository: answer.repository }, deadlineAt,
  };
}

async function inspectRoot(operation: GitOperation, input: GitInput, value: unknown, resolveRoot: GitRootResolver,
  executables: readonly string[], sessionID: string, signal: AbortSignal, deadlineAt: number,
  filtering: Pick<GitInspectOptions, "filterSearch" | "summary"> = {},
  mintFor?: (via: HandleVia) => Pick<GitInspectOptions, "mintHandle">,
  settle?: (root: string | undefined, text: string) => string): Promise<string | undefined> {
  let resolved: string | undefined;
  const done = (text: string): string => settle === undefined ? text : settle(resolved, text);
  if (typeof value !== "string") return done("[router_git] error: refused: root must be a string; nothing ran");
  try {
    const answer = checkGitRootAnswer(await resolveRoot(value, { sessionID, signal, deadlineAt }));
    if (!answer.ok) return done(`[router_git] error: refused: ${stripUrlUserinfo(answer.reason)}`);
    if (answer.inWorkRoot) return undefined;
    resolved = answer.root;
    const refusal = admittedRoot(value, answer);
    if (refusal !== undefined) return done(`[router_git] error: refused: ${refusal}`);
    const minting = mintFor?.({ kind: "root", value, root: answer.root, repository: answer.repository, workRoot: answer.workRoot }) ?? {};
    const output = await inspectGit(operation, input, answer.root, signal, { ...rootInspection(answer, executables, deadlineAt), ...filtering, ...minting });
    return done(`${answer.provenance}\n${output}`);
  } catch (error) {
    return done(`[router_git] error: root=${displayRoot(value)}: ${stripUrlUserinfo(errorMessage(error))}`);
  }
}

/** #108 slice 3: the arguments of a handle expansion, taken out before the strict parse (as `root` is). */
const HANDLE_ARGS: ReadonlySet<string> = new Set(["handle", "lines", "side"]);
const HANDLE_ARG_DESCRIPTION = "A gd_ handle from a router_git_diff summary line (role agents): shows that file version's lines instead of a commit; "
  + "never combined with path, ref or root";
const LINES_ARG_DESCRIPTION = "With handle: \"a\" (from line a) or \"a-b\" (lines a to b), 1-based in that side's numbering; at most 400 lines or 16 KiB per call";
const SIDE_ARG_DESCRIPTION = "With handle: the side of the diff to show, new (the default) or old (the default for a deleted file)";

/** A refusal decided before any git ran. */
function refusedBeforeGit(reason: string): string { return `[router_git] error: refused: ${reason}; nothing ran`; }
/**
 * A path as an expansion shows it: git's C-style quoting with the repository's `core.quotePath` (`quoteHigh`, as the summary
 * shows it; git's default, true, for a refusal decided before git runs), credentials redacted.
 */
function expansionPath(path: string, quoteHigh = true): string { return stripUrlUserinfo(quoteGitPath(path, quoteHigh)); }

/**
 * #108 slice 3: `router_git_show({ handle, lines?, side? })`, for a role session whose `router_git_diff` summary listed the handle.
 * The handle is looked up by the host's session id; its repository is re-resolved and compared every time (the bound work root
 * as recorded, or `root` resolved again with the same admission checks); the inspection is opened as any other (G4, hardening,
 * ceiling, QA-G-A2-2) and its top level and scope must be the recorded ones; both names are checked for sensitivity again. Only
 * the stored, validated blob id reaches git (`cat-file -t`, `-s`, `blob`): no argument of the call does.
 */
async function expandHandle(input: Record<string, unknown>, sessionID: string, signal: AbortSignal, opts: GitToolsOptions,
  executables: readonly string[]): Promise<string> {
  const { handle, lines, side, ...rest } = input;
  if (handle === undefined) return refusedBeforeGit("lines and side need a handle");
  const answer: WorkRootAnswer = opts.resolveWorkRoot === undefined ? { role: false } : checkWorkRootAnswer(opts.resolveWorkRoot(sessionID));
  if (!answer.role) return refusedBeforeGit("handle is for role agents in roles mode; pass ref (and path) instead");
  if (answer.root === null) return "[router_git] error: refused: this role session has no bound work root (I9)";
  if (Object.values(rest).some(value => value !== undefined)) {
    return refusedBeforeGit("handle cannot be combined with ref, path or root (the handle names its file version and repository)");
  }
  if (typeof handle !== "string" || !HANDLE_RE.test(handle)) return refusedBeforeGit("handle must be gd_ followed by 10 lowercase hex characters");
  const range = typeof lines === "string" ? parseLineRange(lines) : undefined;
  if (lines !== undefined && range === undefined) return refusedBeforeGit("lines must be \"a\" or \"a-b\" with 1 <= a <= b");
  const askedSide = side === "new" || side === "old" ? side : undefined;
  if (side !== undefined && askedSide === undefined) return refusedBeforeGit("side must be \"new\" or \"old\"");
  const entry = lookupHandle(sessionID, handle);
  if (entry === undefined) {
    return refusedBeforeGit(`unknown handle ${handle} for this session (a handle belongs to the session whose router_git_diff summary listed it, `
      + "and lasts 2 hours after its last use, at most 1024 per session); call router_git_diff again, then expand with an explicit lines range "
      + "other than this call's");
  }
  const elsewhere = (what: "work root" | "repository") => `${handle} was listed in another ${what} than this session's current one; call router_git_diff again`;
  // The repository, re-resolved and compared every time.
  const deadlineAt = Date.now() + DEADLINE_MS;
  let directory: string;
  let options: GitInspectOptions;
  let provenance: string | undefined;
  if (entry.via.kind === "workRoot") {
    if (foldCase(answer.root) !== foldCase(entry.via.workRoot)) return refusedBeforeGit(elsewhere("work root"));
    const expected = answer.repository ?? opts.dispatchRepository;
    directory = answer.root;
    options = { executables, guards: workRootGuards(answer.root), role: expected ? { dispatchRepository: expected } : {}, deadlineAt };
  } else {
    if (opts.resolveRoot === undefined) return refusedBeforeGit(elsewhere("repository"));
    const value = entry.via.value;
    const resolved = checkGitRootAnswer(await opts.resolveRoot(value, { sessionID, signal, deadlineAt }));
    if (!resolved.ok) return `[router_git] error: refused: ${handle}: ${stripUrlUserinfo(resolved.reason)}`;
    if (resolved.inWorkRoot || foldCase(resolved.root) !== foldCase(entry.via.root) || foldCase(resolved.repository) !== foldCase(entry.via.repository)
      || foldCase(resolved.workRoot) !== foldCase(entry.via.workRoot)) {
      return refusedBeforeGit(elsewhere("repository"));
    }
    const refusal = admittedRoot(value, resolved);
    if (refusal !== undefined) return `[router_git] error: refused: ${handle}: ${refusal}`;
    directory = resolved.root;
    provenance = resolved.provenance;
    options = rootInspection(resolved, executables, deadlineAt);
  }
  // Both names, checked again; then the side.
  if ([entry.old?.path, entry.new?.path].some(path => path !== undefined && isSensitivePath(path))) {
    return refusedBeforeGit(`${handle} names a sensitive file; use read (asks for approval)`);
  }
  const chosenSide: "new" | "old" = askedSide ?? (entry.status === "D" ? "old" : "new");
  const chosen = chosenSide === "old" ? entry.old : entry.new;
  const shown = expansionPath(chosen?.path ?? entry.new?.path ?? entry.old?.path ?? "");
  switch (sideProblem(entry, chosenSide)) {
    case "absent":
      return refusedBeforeGit(chosenSide === "old" ? `${handle}: ${shown} was added; it has no old side` : `${handle}: ${shown} was deleted; it has no new side (use side old)`);
    case "worktree":
      return refusedBeforeGit(`${handle}: the new side of ${shown} is the working tree, which router_git_show does not read; use read with offset/limit `
        + "(same line numbers), or side old");
    case "binary": return refusedBeforeGit(`${handle}: ${shown} is binary on that side; no lines to show`);
    case "symlink": return refusedBeforeGit(`${handle}: ${shown} is a symlink on that side; no lines to show`);
    case "submodule": return refusedBeforeGit(`${handle}: ${shown} is a submodule on that side; no lines to show`);
    case "not-a-file": return refusedBeforeGit(`${handle}: ${shown} is not a file on that side; no lines to show`);
    case undefined: break;
  }
  const oid = chosen?.oid;
  if (chosen === undefined || !isBlobId(oid)) return refusedBeforeGit(`${handle}: ${shown} has no blob on that side; no lines to show`);
  const inspection = await openInspection(directory, signal, options);
  const refused = (reason: string) => `[router_git] error: refused: ${reason}`;
  if (foldCase(inspection.root) !== foldCase(entry.toplevel) || foldCase(inspection.scope ?? "") !== foldCase(entry.scope ?? "")
    || (inspection.scope !== undefined && !withinScope(chosen.path, inspection.scope))) {
    return refused(elsewhere(entry.via.kind === "workRoot" ? "work root" : "repository"));
  }
  const { executable, base, root, env, budget } = inspection;
  // From here the path is shown as the summary showed it: with the repository's core.quotePath, read with the same settings.
  const quoteHigh = await quotePathOf(executable, [...hardeningArgs(), ...await inspectionConfig(inspection)], root, env, budget);
  const path = expansionPath(chosen.path, quoteHigh);
  const gone = refused(`${handle}: that version of ${path} is no longer in the repository; call router_git_diff again`);
  const tooLarge = refused(`${handle}: that version of ${path} is larger than ${MAX_BLOB_BYTES / (1024 * 1024)} MiB`);
  const type = await query(executable, [...base, "cat-file", "-t", oid], root, env, budget);
  if (type.code !== 0 || type.output.toString("utf8").trim() !== "blob") return gone;
  const sized = await query(executable, [...base, "cat-file", "-s", oid], root, env, budget);
  const size = Number(sized.output.toString("utf8").trim());
  if (sized.code !== 0 || !Number.isSafeInteger(size)) return gone;
  if (size > MAX_BLOB_BYTES) return tooLarge;
  const blob = await spawnBounded(executable, [...base, "cat-file", "blob", oid], root,
    { env, signal: budget.signal, timeoutMs: budget.timeoutMs(), maxBytes: MAX_BLOB_BYTES });
  if (blob.truncated) return tooLarge;
  if (blob.code !== 0) throw queryFailure("Git inspection failed", blob);
  // git's own test (a NUL in the first 8000 bytes): no lines of a binary blob.
  if (blob.output.subarray(0, 8000).includes(0)) return refused(`${handle}: ${path} is binary on that side; no lines to show`);
  const rendered = renderExpansion({
    handle, side: chosenSide, path, oid, text: blob.output.toString("utf8"), ...(range === undefined ? {} : { range }), redact: stripUrlUserinfo,
  });
  if (!rendered.ok) return refused(rendered.reason);
  return provenance === undefined ? rendered.text : `${provenance}\n${rendered.text}`;
}

/** #108 slice 4: the operations whose answers are deduplicated (`blame` and `ls_files` are not). */
const DEDUPED_OPERATIONS: ReadonlySet<GitOperation> = new Set(["status", "log", "diff", "show"]);

/** #108 slice 4: `force` taken out of a call before the strict parse; anything but a boolean is refused. */
function takeForce(input: unknown): { args: unknown; force: boolean } {
  if (typeof input !== "object" || input === null || !("force" in input)) return { args: input, force: false };
  const { force, ...rest } = input as { force?: unknown };
  if (force !== undefined && typeof force !== "boolean") throw new Error("force must be true or false");
  return { args: rest, force: force === true };
}

/** #108 slice 4: git's defaults for the dedup key, so `{}` and `{ mode: "patch" }` are the same call. */
const GIT_KEY_DEFAULTS: Partial<Record<GitOperation, Readonly<Record<string, unknown>>>> = { diff: { mode: "patch" }, log: { limit: 20 }, show: { ref: "HEAD" } };

/**
 * #108 slice 4: a role session's answer through the dedup store (answer-dedup.ts). An answer given after the call was aborted
 * may never reach the model: it is not stored.
 */
function dedupedGitAnswer(operation: GitOperation, key: AnswerKey, force: boolean, text: string, signal: AbortSignal | undefined): string {
  return dedupeAnswer(key, text, { force, stub: bytes => gitUnchangedStub(`router_git_${operation}`, bytes), aborted: signal?.aborted === true });
}

/**
 * #108 slice 4: a call's dedup key: the parsed arguments with git's defaults filled in ({@link canonicalArgs}); `via` tells the
 * work root from a `root`, `root` is the inspected directory's real path.
 */
function gitAnswerKey(operation: GitOperation, sessionID: string, via: unknown, root: string, input: GitInput): AnswerKey {
  let real = root;
  try { real = realpath(root); } catch { /* the inspection reports a missing directory */ }
  return { sessionID, tool: `router_git_${operation}`, via, root: real, args: canonicalArgs(input, GIT_KEY_DEFAULTS[operation]) };
}

/**
 * #108 slice 4: a handle expansion's dedup key: its own arguments (`handle`, `lines`, `side`, and anything else given, which
 * makes it a refusal), without git's defaults. The handle names the repository and the file version (an HMAC over both, per
 * session), so no root is part of the key: a different handle, range or side is a different answer.
 */
function expansionAnswerKey(sessionID: string, args: Record<string, unknown>): AnswerKey {
  return { sessionID, tool: "router_git_show", via: { kind: "handle" }, root: "", args: canonicalArgs(args) };
}

export function gitTools(opts: GitToolsOptions = {}) {
  // G4: resolve the git executable once, at plugin load.
  const executables = defaultCandidates();
  const resolveRoot = opts.resolveRoot;
  const inputSchema = tool.schema.object({
    path: tool.schema.string().optional(), ref: tool.schema.string().optional(),
    limit: tool.schema.number().int().min(1).max(50).optional(),
    mode: tool.schema.enum(["patch", "stat", "name-only", "cached"]).optional(),
  }).strict();
  return Object.fromEntries(GIT_OPERATIONS.map(operation => [`router_git_${operation}`, tool({
    description: `Read-only git ${operation.replaceAll("_", "-")} in the session repository. No shell, helpers, arbitrary options or writes. Output is bounded to 64 KiB and 15 seconds. Paths are literal and repository-relative.${resolveRoot === undefined ? "" : GIT_ROOT_DESCRIPTION_SUFFIX}`,
    args: {
      path: tool.schema.string().optional().describe("Literal repository-relative path; required for blame"),
      ...(operation === "log" || operation === "diff" || operation === "show" || operation === "blame"
        ? { ref: tool.schema.string().optional().describe(operation === "show" ? "One commit or annotated tag pointing to a commit; ranges require log or diff" : "Ref or diff range, at most 200 characters; never an option") } : {}),
      ...(operation === "log" ? { limit: tool.schema.number().int().min(1).max(50).optional() } : {}),
      ...(operation === "diff" ? { mode: tool.schema.enum(["patch", "stat", "name-only", "cached"]).optional() } : {}),
      ...(resolveRoot === undefined ? {} : { root: tool.schema.string().optional().describe(GIT_ROOT_ARG_DESCRIPTION) }),
      // #108 slice 3: declared only in roles mode at start (OpenCode v2); v1 and tiers mode keep today's schema.
      ...(operation === "show" && opts.handles === true ? {
        handle: tool.schema.string().optional().describe(HANDLE_ARG_DESCRIPTION),
        lines: tool.schema.string().optional().describe(LINES_ARG_DESCRIPTION),
        side: tool.schema.enum(["new", "old"]).optional().describe(SIDE_ARG_DESCRIPTION),
      } : {}),
      // #108 slice 4: likewise roles mode at start only.
      ...(opts.dedupe === true && DEDUPED_OPERATIONS.has(operation) ? { force: tool.schema.boolean().optional().describe(FORCE_ARG_DESCRIPTION) } : {}),
    },
    async execute(input, context) {
      // #108 slice 4: the work-root call's dedup key, once known; an error answer forgets it. A refusal before it is known forgets
      // the session's entries of this tool (`unkeyed`).
      const dedupe = opts.dedupe === true && DEDUPED_OPERATIONS.has(operation);
      let dedupKey: AnswerKey | undefined;
      const unkeyed = (text: string): string => {
        if (dedupe) forgetToolAnswers(context.sessionID, `router_git_${operation}`);
        return text;
      };
      try {
        // #108 slice 4: `force` (declared in roles mode only) is stripped first, before the expansion and `root` checks and the
        // strict parse; elsewhere it is refused by the strict parse.
        const { args: unforced, force } = dedupe ? takeForce(input) : { args: input as unknown, force: false };
        // #108 slice 3: `handle`, `lines` and `side` are stripped before the strict parse; any of them makes the call an expansion.
        let source: unknown = unforced;
        if (operation === "show" && opts.handles === true && typeof unforced === "object" && unforced !== null) {
          const record = unforced as Record<string, unknown>;
          if ([...HANDLE_ARGS].some(key => record[key] !== undefined)) {
            // #108 slice 4: an expansion is deduplicated by its handle, lines and side.
            if (dedupe) dedupKey = expansionAnswerKey(context.sessionID, record);
            const text = await expandHandle(record, context.sessionID, context.abort, opts, executables);
            return dedupKey === undefined ? text : dedupedGitAnswer(operation, dedupKey, force, text, context.abort);
          }
          source = Object.fromEntries(Object.entries(record).filter(([key]) => !HANDLE_ARGS.has(key)));
        }
        const searchFilter = installedSearchFilter;
        const filtering: Pick<GitInspectOptions, "filterSearch"> = searchFilter === undefined ? {}
          : { filterSearch: (root, paths) => searchFilter({ sessionID: context.sessionID, root, paths }) };
        // #108: role sessions only (a `root` is only ever admitted for one; the work-root branch below checks the binding).
        const roleShaping: Pick<GitInspectOptions, "filterSearch" | "summary"> = opts.summarizeDiffs === true ? { ...filtering, summary: true } : filtering;
        // #108 slice 3: a role session's diff summary mints handles bound to the host's session id and the way it reached the repository.
        const mintFor = (via: HandleVia): Pick<GitInspectOptions, "mintHandle"> => operation === "diff" && opts.handles === true && opts.summarizeDiffs === true
          ? { mintHandle: target => mintHandle({ ...target, sessionID: context.sessionID, via }) } : {};
        // 3b.3: `root` is stripped before the strict parse; without a resolver the input is parsed as given (unchanged, I9).
        let args: unknown = source;
        let deadline: { deadlineAt?: number } = {};
        if (resolveRoot !== undefined && typeof source === "object" && source !== null && "root" in source) {
          const { root, ...rest } = source as GitInput & { root?: unknown };
          args = rest;
          if (root !== undefined) {
            // SD-3b-8: one 15 s deadline covers resolution and inspection.
            const deadlineAt = Date.now() + DEADLINE_MS;
            deadline = { deadlineAt };
            const parsed = inputSchema.parse(rest);
            const other = await inspectRoot(operation, parsed, root, resolveRoot, executables, context.sessionID, context.abort, deadlineAt,
              roleShaping, mintFor,
              dedupe ? (resolved, text) => resolved === undefined ? unkeyed(text)
                : dedupedGitAnswer(operation, gitAnswerKey(operation, context.sessionID, { kind: "root", value: root }, resolved, parsed), force, text, context.abort)
                : undefined);
            if (other !== undefined) return other;
          }
        }
        if (opts.resolveWorkRoot) {
          const answer = checkWorkRootAnswer(opts.resolveWorkRoot(context.sessionID));
          if (answer.role) {
            if (answer.root === null) return unkeyed("[router_git] error: refused: this role session has no bound work root (I9)");
            // Cross-repo (P1.5): a binding's repository is the expected one; without it, the plugin's directory.
            const expected = answer.repository ?? opts.dispatchRepository;
            const parsed = inputSchema.parse(args);
            if (dedupe) dedupKey = gitAnswerKey(operation, context.sessionID, { kind: "workRoot" }, answer.root, parsed);
            const text = await inspectGit(operation, parsed, answer.root, context.abort, {
              executables, guards: workRootGuards(answer.root),
              role: expected ? { dispatchRepository: expected } : {}, ...deadline,
              ...roleShaping, ...mintFor({ kind: "workRoot", workRoot: answer.root }),
            });
            return dedupKey === undefined ? text : dedupedGitAnswer(operation, dedupKey, force, text, context.abort);
          }
        }
        return await inspectGit(operation, inputSchema.parse(args), context.directory, context.abort, { worktree: context.worktree, executables, ...deadline, ...filtering });
      } catch (error) {
        // G12: report, never throw into the session; messages are credential-redacted.
        const text = `[router_git] error: ${stripUrlUserinfo(errorMessage(error))}`;
        if (dedupKey === undefined) return unkeyed(text);
        forgetAnswer(dedupKey);
        return text;
      }
    },
  })]));
}
