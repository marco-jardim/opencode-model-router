// src/executor/lfs-restore.ts
// #208: the executor's git skips the Git LFS smudge (`GIT_LFS_SKIP_SMUDGE=1`, executor/git.ts EXECUTOR_GIT_ENV), so it never
// downloads an object and every LFS file it writes is a pointer file. After a call that can write a work tree,
// `restoreLocalLfsObjects` writes back the content of each such pointer whose object is already in the repository's local LFS
// store. The copy is its own (no Git LFS command), so no endpoint is asked and no transfer, credential or ssh program starts.
// Git LFS then runs only as git's clean filter, when `git update-index` re-hashes the restored files; because clean runs every
// configured `lfs.extension.<name>.clean` program, nothing is restored when the configuration names an extension. The restore
// never fails the call: what it cannot restore stays a pointer file and is reported as a warning. `git lfs checkout` was not
// used: it runs `lfs.extension.<name>.smudge` programs for an object in the local store (observed with git-lfs 3.7.0).

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ProcessResult } from "./types";

/** Bounds of one restore; over either, nothing is restored (a warning, never a failed call). */
export const LFS_RESTORE_MAX_FILES = 10_000;
export const LFS_RESTORE_MAX_BYTES = 4 * 1024 ** 3;
/** Output bound of the restore's own LFS file listings (the runner's default is 4 MiB, about 37,000 entries). */
export const LFS_LISTING_MAX_BYTES = 64 * 1024 * 1024;
/** A Git LFS pointer file is at most this long (spec v1). */
const POINTER_MAX_BYTES = 1024;
/** Characters of paths per `update-index` call (Windows command lines end at 32767). */
const UPDATE_INDEX_BATCH_CHARS = 8_000;
/** A rename or removal refused by a transient lock (an indexer or antivirus on Windows) is retried after these delays. */
const RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
/**
 * Every `lfs.*` key: git matches `--get-regexp` case-sensitively on its canonical key, whose subsection keeps its case
 * (`lfs.Extension.x.clean`), so extension keys are picked out afterwards, after case folding ({@link extensionName}).
 */
const LFS_CONFIG_KEYS = "^(filter\\.lfs\\.(process|clean|smudge)|lfs\\..+)$";
const LFS_EXTENSION_PREFIX = "lfs.extension.";
const NULL_DEVICES: ReadonlySet<string> = new Set(["nul", "/dev/null"]);

/** Subcommands that can write files of a work tree (`reset` only with `--hard`, `--merge` or `--keep`). `worktree add` is
 *  restored by GitOps through the new work tree's own `--git-dir`/`--work-tree`. */
const WORK_TREE_COMMANDS: ReadonlySet<string> = new Set([
  "checkout", "switch", "restore", "cherry-pick", "rebase", "revert", "merge", "pull", "am", "stash", "read-tree", "checkout-index",
]);

/** Where a restore runs: the triggering call's global options (its `-c`, `-C`, `--git-dir=`, `--work-tree=`) and directory. */
export interface LfsRestoreTarget { prefix: string[]; cwd: string }

/** One restore git call, through the same runner as the call that triggered it. */
export type LfsRestoreGit = (args: readonly string[], o?: { maxOutputBytes?: number }) => Promise<ProcessResult>;

export interface LfsRestoreOptions { maxFiles?: number; maxBytes?: number; signal?: AbortSignal }

/** #227: paths one {@link LfsPointersLeft} names, at most (its `count` covers them all). */
export const LFS_LEFT_PATHS_MAX = 10;
/** #227: characters of a {@link LfsPointersLeft} `detail` that {@link lfsPointersLeftText} keeps. */
const LEFT_DETAIL_MAX_CHARS = 300;

/**
 * #227: LFS files a restore left as pointer files, for one reason: `missing`, their object is not in the local LFS store;
 * `bound`, the restore was over one of its bounds; `error`, it failed or refused (`detail` says why). `paths` ("/"-separated,
 * from the work tree's top) are the first {@link LFS_LEFT_PATHS_MAX}; `count` is null when the restore stopped before it
 * could list them (then `paths` is empty).
 */
export interface LfsPointersLeft { reason: "missing" | "bound" | "error"; count: number | null; paths: string[]; detail?: string }

/**
 * What was restored; `warning` when LFS files were left (or put back) as pointer files for a reason the user should know;
 * `left` (#227, never empty when set) the LFS files that stay pointer files, a `bound` or `error` group before `missing`.
 */
export interface LfsRestoreResult { restored: string[]; warning?: string; left?: LfsPointersLeft[] }

/**
 * #227: what a restore in the work tree `top` left as pointer files, for an inbox item: the number, then one line per reason
 * with its first paths and the command that fixes it (`git lfs pull` fetches a missing object, `git lfs checkout` restores
 * from the local store).
 */
export function lfsPointersLeftText(top: string, left: readonly LfsPointersLeft[]): string {
  const total = left.reduce((n, g) => n + (g.count ?? 0), 0);
  const lines = [left.every(g => g.count !== null)
    ? `${total} LFS file(s) in ${top} are still pointer files:` : `LFS files in ${top} may still be pointer files:`];
  for (const g of left) {
    const more = g.count !== null && g.count > g.paths.length ? ` and ${g.count - g.paths.length} more` : "";
    const named = g.paths.length === 0 ? "" : `: ${g.paths.join(", ")}${more}`;
    const detail = (g.detail ?? "").replace(/\s+/g, " ").trim();
    const why = detail.length <= LEFT_DETAIL_MAX_CHARS ? detail : `${detail.slice(0, LEFT_DETAIL_MAX_CHARS - 1)}\u2026`;
    const count = g.count === null ? "an unknown number" : String(g.count);
    lines.push(g.reason === "missing"
      ? `- ${count} whose object is not in the local LFS store (the executor never downloads one)${named}; `
        + `\`git -C "${top}" lfs pull\` fetches them.`
      : `- ${count} not restored, ${g.reason === "bound" ? "over the local restore's bound" : "the local restore failed"} (${why})`
        + `${named}; \`git -C "${top}" lfs checkout\` restores them from the local LFS store.`);
  }
  return lines.join("\n");
}

/** The restore a git call needs, or undefined when it cannot write a work tree. */
export function lfsRestoreTarget(args: readonly string[], cwd: string): LfsRestoreTarget | undefined {
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "-C" || arg === "-c") { index++; continue; }
    if (arg.startsWith("-")) continue;
    break;
  }
  const command = args[index];
  if (command === undefined) return undefined;
  const prefix = args.slice(0, index);
  const rest = args.slice(index + 1);
  if (command === "reset") return rest.some(a => a === "--hard" || a === "--merge" || a === "--keep") ? { prefix, cwd } : undefined;
  return WORK_TREE_COMMANDS.has(command) ? { prefix, cwd } : undefined;
}

/**
 * The oid and size of a canonical Git LFS pointer (spec v1, no extension), or undefined. A pointer of size 0 is undefined too:
 * Git LFS cleans an empty file to an empty blob, never to a pointer, so its re-hash would always change the index entry.
 */
export function parseLfsPointer(text: string): { oid: string; size: number } | undefined {
  const m = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize ([1-9][0-9]{0,14})\n$/.exec(text);
  return m === null ? undefined : { oid: m[1] ?? "", size: Number(m[2]) };
}

function globRegex(glob: string, foldCase: boolean): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === "*" && glob.charAt(i + 1) === "*") {
      if (glob.charAt(i + 2) === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i++; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[" && glob.indexOf("]", i + 2) > i) {
      const end = glob.indexOf("]", i + 2);
      const body = glob.slice(i + 1, end).replace(/\\/g, "\\\\");
      re += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
      i = end;
    } else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, foldCase ? "i" : "");
}

/**
 * Whether `path` matches one `lfs.fetchinclude` or `lfs.fetchexclude` pattern (gitignore-style); each side errs toward keeping
 * pointer files. An `include` is read conservatively, so it may restore less than Git LFS would smudge, never more: matched
 * case-sensitively; a pattern with a `/` (other than a trailing one) is anchored at the work tree root and matches the file or
 * a directory above it; one without matches a single component at any depth; a trailing `/` matches directories only. An
 * `exclude` is read generously, so it leaves more pointer files, never fewer: case-insensitively on Windows, and the pattern
 * may name the file, any directory above it, or (unless it starts with `/`) any run of components.
 */
export function matchesLfsFetchPattern(path: string, raw: string, kind: "include" | "exclude"): boolean {
  let p = raw.trim().replaceAll("\\", "/");
  if (p.startsWith("./")) p = p.slice(2);
  const rooted = p.startsWith("/");
  const directoryOnly = /[^/]\/+$/.test(p);
  p = p.replace(/^\/+/, "").replace(/\/+$/, "");
  if (p === "" || p === "*" || p === "." || p === "**") return true;
  const parts = path.split("/");
  if (kind === "include") {
    const re = globRegex(p, false);
    const last = directoryOnly ? parts.length - 1 : parts.length;
    if (rooted || p.includes("/")) {
      for (let end = 1; end <= last; end++) if (re.test(parts.slice(0, end).join("/"))) return true;
      return false;
    }
    for (let at = 0; at < last; at++) if (re.test(parts[at] ?? "")) return true;
    return false;
  }
  const re = globRegex(p, process.platform === "win32");
  for (let start = 0; start < parts.length && !(rooted && start > 0); start++) {
    for (let end = start + 1; end <= parts.length; end++) if (re.test(parts.slice(start, end).join("/"))) return true;
  }
  return false;
}

interface IndexEntry { mode: string; oid: string; path: string }
interface Planned { path: string; target: string; object: string; oid: string; size: number; pointer: Buffer; mode: number; indexMode: string }
interface LfsConfig { filter: boolean; skip: boolean; extensions: string[]; include: string[]; exclude: string[] }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(Reflect.get(error, "code")) : "";
}

function foldCase(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const sleep = (ms: number) => new Promise<void>(done => { setTimeout(done, ms); });

async function must(git: LfsRestoreGit, args: readonly string[], op: string, o?: { maxOutputBytes?: number }): Promise<string> {
  const r = await git(args, o);
  if (r.code !== 0) throw new Error(`git ${op} failed (exit ${r.code ?? "unknown"})${r.stderr.trim() === "" ? "" : `: ${r.stderr.trim().slice(-300)}`}`);
  return r.stdout;
}

/**
 * The extension a key names when it folds to `lfs.extension.<name>.<variable>`, or undefined. Folded as Go's `strings.ToLower`
 * would (simple case mapping: U+0130 to `i`, U+212A to `k`) and, as a superset, as JavaScript's `toLowerCase` (git-tools
 * `foldings`, #184), so a subsection in any case (`lfs.Extension.x.clean`) counts as git-lfs would count it.
 */
function extensionName(key: string): string | undefined {
  for (const folded of [Array.from(key, c => (c === "\u0130" ? "i" : c.toLowerCase())).join(""), key.toLowerCase()]) {
    if (folded.startsWith(LFS_EXTENSION_PREFIX)) return folded.slice(LFS_EXTENSION_PREFIX.length).replace(/\.[^.]*$/, "");
  }
  return undefined;
}

/** The call's effective Git LFS configuration (repository, worktree, include and command-line scopes), or undefined if none. */
async function lfsConfig(git: LfsRestoreGit, prefix: readonly string[]): Promise<LfsConfig | undefined> {
  const r = await git([...prefix, "config", "-z", "--get-regexp", LFS_CONFIG_KEYS]);
  if (r.code === 1) return undefined;
  if (r.code !== 0) throw new Error(`git config failed (exit ${r.code ?? "unknown"})`);
  const values = new Map<string, string>();
  const extensions = new Set<string>();
  for (const record of r.stdout.split("\0")) {
    const newline = record.indexOf("\n");
    const raw = newline < 0 ? record : record.slice(0, newline);
    if (raw === "") continue;
    const extension = extensionName(raw);
    if (extension !== undefined) extensions.add(extension);
    else values.set(raw.toLowerCase(), newline < 0 ? "" : record.slice(newline + 1).trim());
  }
  const skip = (v: string | undefined) => /(^|\s)--skip(\s|$)/.test(v ?? "");
  const patterns = (v: string | undefined) => (v ?? "").split(",").map(s => s.trim()).filter(s => s !== "");
  return {
    filter: (values.get("filter.lfs.process") ?? "") !== "" || (values.get("filter.lfs.clean") ?? "") !== "",
    skip: skip(values.get("filter.lfs.process")) || skip(values.get("filter.lfs.smudge")),
    extensions: [...extensions], include: patterns(values.get("lfs.fetchinclude")), exclude: patterns(values.get("lfs.fetchexclude")),
  };
}

/** Index entries (stage 0, regular files) the `filter=lfs` attribute selects. */
async function lfsEntries(git: LfsRestoreGit, prefix: readonly string[]): Promise<IndexEntry[]> {
  const listed = await must(git, [...prefix, "ls-files", "-s", "-z", "--full-name", "--", ":(top,attr:filter=lfs)"], "ls-files",
    { maxOutputBytes: LFS_LISTING_MAX_BYTES });
  const entries: IndexEntry[] = [];
  for (const record of listed.split("\0")) {
    const m = /^(100644|100755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t([\s\S]+)$/.exec(record);
    if (m !== null) entries.push({ mode: m[1] ?? "", oid: m[2] ?? "", path: m[3] ?? "" });
  }
  return entries;
}

/** The directory above `target` resolves to itself: no link anywhere between the work tree root and the file. */
async function parentIntact(target: string, top: string, realTop: string): Promise<boolean> {
  const parent = await fsp.realpath(dirname(target)).catch(() => null);
  return parent !== null && foldCase(parent) === foldCase(join(realTop, relative(top, dirname(target))));
}

/** The pointer the work tree file holds, when it is exactly the index's blob; never through a link. */
async function pointerOf(entry: IndexEntry, top: string, realTop: string): Promise<Omit<Planned, "object"> | undefined> {
  const segments = entry.path.split("/");
  if (isAbsolute(entry.path) || segments.some(s => s === "" || s === "." || s === "..")) return undefined;
  // NTFS: a `:` names an alternate data stream and a `\` another directory.
  if (process.platform === "win32" && segments.some(s => s.includes(":") || s.includes("\\"))) return undefined;
  const target = join(top, ...segments);
  if (!inside(top, target)) return undefined;
  const st = await fsp.lstat(target).catch(() => null);
  if (st === null || !st.isFile() || st.size > POINTER_MAX_BYTES) return undefined;
  if (!(await parentIntact(target, top, realTop))) return undefined;
  const content = await fsp.readFile(target);
  const blob = createHash(entry.oid.length === 40 ? "sha1" : "sha256").update(`blob ${content.length}\0`).update(content).digest("hex");
  if (blob !== entry.oid) return undefined; // changed since git wrote it
  const pointer = parseLfsPointer(content.toString("latin1"));
  if (pointer === undefined) return undefined; // not canonical, with extensions, or of size 0: stays a pointer
  return { path: entry.path, target, oid: pointer.oid, size: pointer.size, pointer: content, mode: st.mode, indexMode: entry.mode };
}

/** Copies at most `size` bytes of the object to `temp` (created exclusively) and checks its sha256 and size on the way. */
async function copyVerified(p: Planned, temp: string, signal: AbortSignal | undefined): Promise<void> {
  const hash = createHash("sha256");
  let bytes = 0;
  // `size` is at least 1 (parseLfsPointer): a size-0 pointer is never planned.
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk); },
  });
  await pipeline(createReadStream(p.object, { start: 0, end: p.size - 1 }), tap, createWriteStream(temp, { flags: "wx" }),
    signal === undefined ? {} : { signal });
  if (bytes !== p.size || hash.digest("hex") !== p.oid) throw new Error(`the local object of ${p.path} does not match its oid`);
  if (process.platform !== "win32") await fsp.chmod(temp, p.mode & 0o7777);
}

async function renameRetrying(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      const code = codeOf(error);
      const transient = code === "EBUSY" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (!transient || delay === undefined) throw error;
      await sleep(delay);
    }
  }
}

/** L2: removes a temporary or backup file, retrying a transient lock as {@link renameRetrying} does; throws once it gives up. */
async function rmRetrying(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rm(path, { force: true });
      return;
    } catch (error) {
      const code = codeOf(error);
      const transient = code === "EBUSY" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (!transient || delay === undefined) throw error;
      await sleep(delay);
    }
  }
}

function tempNextTo(target: string): string {
  return join(dirname(target), `.omr-lfs-${randomBytes(6).toString("hex")}`);
}

/** The last `core.hooksPath` the call sets, when it names a real file to check (not the null device). */
function hooksPathOf(prefix: readonly string[]): string | undefined {
  let value: string | undefined;
  for (let n = 0; n < prefix.length; n++) {
    if (prefix[n] !== "-c") continue;
    const setting = prefix[++n] ?? "";
    if (setting.toLowerCase().startsWith("core.hookspath=")) value = setting.slice("core.hooksPath=".length);
  }
  return value !== undefined && isAbsolute(value) && !NULL_DEVICES.has(value.toLowerCase()) ? value : undefined;
}

/**
 * Restores, in the work tree `target` names, every LFS file that is still the pointer git wrote and whose object is in the
 * repository's local LFS store (`<common dir>/lfs/objects/<aa>/<bb>/<oid>`, regular file, size and sha256 verified).
 * Nothing is restored when the call's configuration has no Git LFS clean filter, opts out (`--skip` in `filter.lfs.process`
 * or `filter.lfs.smudge`) or names an extension; `lfs.fetchinclude`/`lfs.fetchexclude` select the files. Pointers with
 * extensions, non-canonical pointers, files changed since git wrote them, paths under a link and missing objects stay as they
 * are. Every object is copied and verified next to its file first; each file is then replaced by a rename (a copy of its
 * pointer kept beside it), and `git update-index -- <paths>` re-hashes them so git sees them unchanged. It never throws: over
 * its bounds, on an oversized listing or on any error it leaves pointer files and returns a warning; after a failed
 * replacement or re-hash it renames the pointers it replaced back and restores their index entries. `left` (#227) counts
 * and names what stays a pointer file because its object is missing, a bound was reached, or the restore failed.
 */
export async function restoreLocalLfsObjects(
  git: LfsRestoreGit, target: LfsRestoreTarget, options: LfsRestoreOptions = {},
): Promise<LfsRestoreResult> {
  const { prefix, cwd } = target;
  const { signal } = options;
  const warningOf = (reason: string): string =>
    `local LFS restore in ${cwd}: ${reason}; its LFS files stay pointer files (\`git lfs checkout\` there restores them)`;
  // #227: the pointer files left, by reason. Those whose object is not local are named only once every entry was looked at.
  const missing: string[] = [];
  let missingCount = 0;
  let looked = false;
  const leftAs = (reason: "bound" | "error" | undefined, detail: string, paths: readonly string[] | null): Pick<LfsRestoreResult, "left"> => {
    const all: LfsPointersLeft[] = [];
    if (reason !== undefined && (paths === null || paths.length > 0)) {
      all.push({ reason, count: paths === null ? null : paths.length, paths: (paths ?? []).slice(0, LFS_LEFT_PATHS_MAX), detail });
    }
    if (looked && missingCount > 0) all.push({ reason: "missing", count: missingCount, paths: [...missing] });
    return all.length === 0 ? {} : { left: all };
  };
  const left = (reason: string, kind: "bound" | "error", paths: readonly string[] | null = null): LfsRestoreResult =>
    ({ restored: [], warning: warningOf(reason), ...leftAs(kind, reason, paths) });
  // Every git call the restore makes is preceded by the executor's hooks check (as GitOps' assertHooksOff).
  const hooks = hooksPathOf(prefix);
  const call: LfsRestoreGit = async (args, o) => {
    if (hooks !== undefined) {
      const st = await fsp.lstat(hooks).catch(() => null);
      if (st === null || !st.isFile() || st.size !== 0) throw new Error(`the hooks path ${hooks} is not an empty regular file`);
    }
    return git(args, o);
  };

  let config: LfsConfig | undefined;
  let entries: IndexEntry[];
  let top: string;
  let common: string;
  let realTop: string;
  const planned: Planned[] = [];
  try {
    config = await lfsConfig(call, prefix);
    if (config === undefined || !config.filter || config.skip) return { restored: [] };
    if (config.extensions.length > 0) {
      return left(`the configuration names Git LFS extensions (${config.extensions.join(", ")}), whose programs git's clean filter would run`, "error");
    }
    try {
      entries = await lfsEntries(call, prefix);
    } catch (error) {
      if (codeOf(error) === "EOUTPUT") return left(`its LFS file listing exceeds ${LFS_LISTING_MAX_BYTES} bytes`, "bound");
      throw error;
    }
    if (entries.length === 0) return { restored: [] };
    const located = (await must(call, [...prefix, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], "rev-parse"))
      .split(/\r?\n/).filter(line => line !== "");
    [top = "", common = ""] = located;
    if (!isAbsolute(top) || !isAbsolute(common)) return left("git rev-parse did not name the work tree and the common directory", "error");
    realTop = await fsp.realpath(top);
    const { include, exclude } = config;
    let bytes = 0;
    for (const entry of entries) {
      if (include.length > 0 && !include.some(p => matchesLfsFetchPattern(entry.path, p, "include"))) continue;
      if (exclude.some(p => matchesLfsFetchPattern(entry.path, p, "exclude"))) continue;
      const found = await pointerOf(entry, top, realTop);
      if (found === undefined) continue;
      const object = join(common, "lfs", "objects", found.oid.slice(0, 2), found.oid.slice(2, 4), found.oid);
      const st = await fsp.lstat(object).catch(() => null);
      if (st === null || !st.isFile() || st.size !== found.size) { // not local: stays a pointer
        if (++missingCount <= LFS_LEFT_PATHS_MAX) missing.push(found.path);
        continue;
      }
      planned.push({ ...found, object });
      bytes += found.size;
    }
    looked = true;
    if (planned.length === 0) return { restored: [], ...leftAs(undefined, "", []) };
    const maxFiles = options.maxFiles ?? LFS_RESTORE_MAX_FILES;
    const maxBytes = options.maxBytes ?? LFS_RESTORE_MAX_BYTES;
    if (planned.length > maxFiles || bytes > maxBytes) {
      return left(`${planned.length} file(s) (${bytes} bytes) exceed its bound of ${maxFiles} files and ${maxBytes} bytes`, "bound",
        planned.map(p => p.path));
    }
  } catch (error) {
    return left(errorText(error), "error");
  }

  // From here files change: every failure renames back the pointers this restore replaced.
  const staged: Array<{ p: Planned; temp: string }> = [];
  const replaced: Array<{ p: Planned; backup: string }> = [];
  // #227: planned files that are no pointer file after a failure (changed meanwhile, or not put back).
  const notPointer = new Set<string>();
  // L2: a temporary or backup file still there after the retries is named in the warning (and `.omr-lfs-*` is in the slots'
  // excludes, so `add -A` never stages it).
  const leftover: string[] = [];
  const removeAll = async (paths: readonly string[]) => {
    for (const path of paths) await rmRetrying(path).catch(() => { leftover.push(path); });
  };
  const putBack = async (which: ReadonlyArray<{ p: Planned; backup: string }>): Promise<string[]> => {
    const failed: string[] = [];
    for (const r of [...which].reverse()) {
      try {
        if (!(await parentIntact(r.p.target, top, realTop))) throw new Error("a link appeared above it");
        await renameRetrying(r.backup, r.p.target);
      } catch (error) {
        notPointer.add(r.p.path);
        failed.push(`${r.p.path} (${errorText(error)})`);
        // #252: the file keeps its restored content, and its backup is no one's only copy: it holds the pointer the restore
        // wrote from git's blob of the index entry (`pointerOf`, canonical, so its object's oid and size give it again).
        // It goes like any temporary file: removed, else named.
        await removeAll([r.backup]);
      }
    }
    return failed;
  };
  /** A failure after files changed: `of` are the planned files it concerns, those still pointer files are left. */
  const describe = (reason: string, failed: readonly string[], of: readonly Planned[]): LfsRestoreResult => ({
    restored: [],
    warning: `${warningOf(reason)}${failed.length === 0 ? "" : `; ${failed.length} file(s) could not be put back and keep their content: ${failed.join(", ")}`}`,
    ...leftAs("error", reason, of.filter(p => !notPointer.has(p.path)).map(p => p.path)),
  });
  const noting = (r: LfsRestoreResult): LfsRestoreResult => leftover.length === 0 ? r : {
    ...r,
    warning: `${r.warning ?? `local LFS restore in ${cwd}: restored ${r.restored.length} file(s)`}; `
      + `${leftover.length} temporary file(s) could not be removed: ${leftover.join(", ")}`,
  };
  try {
    for (const p of planned) {
      if (signal?.aborted === true) throw new Error("aborted");
      const temp = tempNextTo(p.target);
      staged.push({ p, temp });
      await copyVerified(p, temp, signal);
    }
    for (const { p, temp } of staged) {
      if (signal?.aborted === true) throw new Error("aborted");
      if (!(await parentIntact(p.target, top, realTop))) throw new Error(`a link appeared above ${p.path}`);
      // Replace only what is still the pointer git wrote; its pointer is kept beside it for a rollback.
      const now = await fsp.readFile(p.target).catch(() => null);
      if (now === null || !now.equals(p.pointer)) { notPointer.add(p.path); continue; }
      const backup = tempNextTo(p.target);
      await fsp.writeFile(backup, p.pointer, { flag: "wx" });
      try {
        await renameRetrying(temp, p.target);
      } catch (error) {
        await removeAll([backup]);
        throw error;
      }
      replaced.push({ p, backup });
    }
  } catch (error) {
    const failed = await putBack(replaced);
    await removeAll(staged.map(s => s.temp));
    return noting(describe(errorText(error), failed, planned));
  }
  await removeAll(staged.map(s => s.temp));
  if (replaced.length === 0) return noting({ restored: [], ...leftAs(undefined, "", []) });

  // Re-hash the restored files so git records their new size: a refresh alone keeps reading them as changed.
  let gitCwd = cwd;
  for (let n = 0; n < prefix.length; n++) if (prefix[n] === "-C") gitCwd = resolve(gitCwd, prefix[++n] ?? "");
  const realCwd = await fsp.realpath(gitCwd).catch(() => gitCwd);
  const relativeTo = (p: Planned): string => foldCase(realCwd) === foldCase(realTop) || !inside(realTop, realCwd)
    ? p.path : relative(realCwd, join(realTop, ...p.path.split("/"))).split(sep).join("/");
  const batches: string[][] = [[]];
  let chars = 0;
  for (const { p } of replaced) {
    const path = relativeTo(p);
    if (chars + path.length > UPDATE_INDEX_BATCH_CHARS && (batches[batches.length - 1] ?? []).length > 0) { batches.push([]); chars = 0; }
    batches[batches.length - 1]?.push(path);
    chars += path.length + 1;
  }
  const rehashed: string[][] = [];
  try {
    for (const batch of batches) {
      await must(call, [...prefix, "update-index", "--", ...batch], "update-index");
      rehashed.push(batch);
    }
  } catch (error) {
    const failed = await putBack(replaced);
    // The entries already re-hashed record the content's size: re-hash the pointers back.
    let index = "";
    try {
      for (const batch of rehashed) await must(call, [...prefix, "update-index", "--", ...batch], "update-index");
    } catch (again) {
      index = `; git's index still records the restored size of ${rehashed.flat().join(", ")} (${errorText(again)}): git status may show them modified`;
    }
    // Every backup is gone: put back, or removed (else named) by `putBack`.
    const result = describe(errorText(error), failed, planned);
    return noting({ ...result, warning: `${result.warning ?? ""}${index}` });
  }
  // The index must still name the same pointers: a different clean result would have staged a change.
  const before = new Map(entries.map(e => [e.path, e.oid]));
  let after: Map<string, string>;
  try {
    after = new Map((await lfsEntries(call, prefix)).map(e => [e.path, e.oid]));
  } catch (error) {
    await removeAll(replaced.map(r => r.backup));
    return noting({ restored: replaced.map(r => r.p.path),
      warning: `local LFS restore in ${cwd}: restored ${replaced.length} file(s), but git's index could not be read back to check them: ${errorText(error)}`,
      ...leftAs(undefined, "", []) });
  }
  const changed = replaced.filter(r => after.get(r.p.path) !== before.get(r.p.path));
  let warning: string | undefined;
  let pointers = leftAs(undefined, "", []);
  if (changed.length > 0) {
    const notes: string[] = [];
    for (const r of changed) {
      try {
        // git reads a `--cacheinfo` path from the work tree's top, never relative to the cwd.
        await must(call, [...prefix, "update-index", "--cacheinfo", `${r.p.indexMode},${before.get(r.p.path) ?? ""},${r.p.path}`], "update-index --cacheinfo");
      } catch (error) {
        notes.push(`the index entry of ${r.p.path} could not be restored (${errorText(error)})`);
      }
    }
    const failed = await putBack(changed);
    const described = describe(`re-hashing changed the index entry of ${changed.map(r => r.p.path).join(", ")}`, failed, changed.map(r => r.p));
    warning = `${described.warning ?? ""}` + (notes.length === 0 ? "" : `; ${notes.join("; ")}`);
    pointers = described.left === undefined ? {} : { left: described.left };
  }
  await removeAll(replaced.filter(r => !changed.includes(r)).map(r => r.backup));
  const restored = replaced.filter(r => !changed.includes(r)).map(r => r.p.path);
  return noting(warning === undefined ? { restored, ...pointers } : { restored, warning, ...pointers });
}
