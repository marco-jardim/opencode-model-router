/**
 * #192, QA-62C-15 (OpenCode v2 roles mode only): the git common directory of the repository holding a directory, found on
 * disk without running git. Role agent registration denies `<git common dir>/omr-executor` with it where git cannot be
 * asked: off Windows, where the plan executor does not run but a Windows host sharing the repository (WSL) may, and off
 * Windows where git reports no repository although one exists (Linux git cannot read a Git for Windows worktree whose `.git`
 * names `gitdir: D:/…`).
 *
 * The walk follows git's discovery order: at each level a `.git` entry, then a bare repository (git's shape,
 * {@link bareShaped}, with a `HEAD` git accepts), then the parent directory. A `.git` directory is the git directory; a
 * `.git` file names it on a `gitdir:` line. The common directory is what the git directory's `commondir` names, else the
 * git directory itself. A checkout's `.git` ends the walk; a bare repository does not: its shape can be committed to a
 * checkout (a `.git` entry cannot), so the walk goes on to the enclosing repository and every common directory found is
 * returned (an extra deny is harmless). Pointers are read as `gitPointers` (router/git-tools.ts) reads them: `.git`,
 * `commondir` and `HEAD` at most 4 KiB, regular files only, opened non-blocking; a `.git` that is a link and a pointer
 * naming a network or device path are refused before any filesystem call reaches them. Off win32 a pointer naming a
 * Windows drive path (`D:/…`, `D:\…`) is read under WSL at the drive's automount path (`<root>/<drive>/<rest>`, the root
 * from `/etc/wsl.conf` `[automount] root`, default `/mnt/`), which must exist; a realpath naming a network or device path
 * (`//host/…`) is refused, but a network drive Windows mounts there (`/mnt/z`) is not told apart. Anywhere else such a
 * pointer cannot be read.
 *
 * Results: `none` (no repository up to the filesystem root); `resolved` with every common directory found (not
 * canonicalized, nearest first) and, under WSL, the automount root (`drvfsRoot`: names on the Windows drives mounted below
 * it compare case-insensitively, {@link onDrvfs}; {@link UNKNOWN_DRVFS_ROOT} when it cannot be read); or `unresolved`
 * with the reason: a repository was found, but a common directory cannot be read (the caller fails closed). Every OS
 * access is a seam ({@link CommonDirDeps}). Errors never quote a pointer's text. Never throws.
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { release } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { bareShaped } from "./git-metadata-guard";
import { errorMessage, isNetworkOrDevicePath, readBoundedRegularFile } from "./git-tools";

/** What {@link resolveCommonDirOnDisk} found. */
export type CommonDirOnDisk =
  | { readonly kind: "none" }
  | { readonly kind: "resolved"; readonly commons: readonly string[]; readonly drvfsRoot?: string }
  | { readonly kind: "unresolved"; readonly reason: string };

/** What `lstat` reports of an entry, never following a link. */
export interface EntryStats {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

/** Seams of {@link resolveCommonDirOnDisk} (tests); every field defaults to the real thing. */
export interface CommonDirDeps {
  /** Pointer syntax (default `process.platform`): off win32 a Windows drive path is mapped under WSL. */
  readonly platform?: NodeJS.Platform;
  /** Whether this is WSL (default: `os.release()` names Microsoft); asked only for a drive-path pointer. */
  readonly isWsl?: () => boolean;
  /** The text of `/etc/wsl.conf`, undefined when missing (default: a bounded regular-file read); asked only under WSL. */
  readonly readWslConf?: () => string | undefined;
  /** `lstat`, undefined when the entry is missing (default `lstatSync`; ENOENT and ENOTDIR are a missing entry). */
  readonly lstat?: (path: string) => EntryStats | undefined;
  /** A bounded regular-file read, undefined when missing (default `readBoundedRegularFile`: non-blocking, regular files only). */
  readonly readFile?: (path: string, max: number, label: string) => string | undefined;
  /** `realpath` (default `realpathSync.native`): a mapped drive path must resolve. */
  readonly realpath?: (path: string) => string;
  /** Git's bare repository shape (default {@link bareShaped}). */
  readonly bareShaped?: (dir: string) => boolean;
  /**
   * #192: whether the volume holding a path matches names in any letter case (default {@link namesFoldCase}). Not used by
   * the walk; role agent registration asks it on darwin, where APFS and HFS+ ignore case by default, and (#246) on Linux,
   * where an exFAT/vfat, CIFS or ext4 casefold mount does.
   */
  readonly foldsCase?: (path: string) => boolean;
}

/** Bound of the `.git` pointer and `commondir` files, as `gitPointers` bounds them (QA-P13-2-4). */
const GIT_POINTER_BYTES = 4 * 1024;
/** Bound of `/etc/wsl.conf`. */
const WSL_CONF_BYTES = 64 * 1024;
const WSL_CONF = "/etc/wsl.conf";
/** The WSL automount root when `/etc/wsl.conf` sets none. */
export const DEFAULT_AUTOMOUNT_ROOT = "/mnt/";
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
/** A `HEAD` git accepts (`validate_headref`): a symbolic ref into `refs/`, or an object id (SHA-1 or SHA-256 hex). */
const VALID_HEAD = /^(?:ref:\s*refs\/|[0-9a-fA-F]{40})/;
const NONE: CommonDirOnDisk = Object.freeze({ kind: "none" });

type Seams = Required<Omit<CommonDirDeps, "foldsCase">>;
/** The seams that tell WSL and its automount root. */
type WslSeams = Pick<Seams, "platform" | "isWsl" | "readWslConf">;

/** The WSL seams of `deps`, each defaulting to the real thing. */
function wslSeams(deps: Pick<CommonDirDeps, "platform" | "isWsl" | "readWslConf">): WslSeams {
  return {
    platform: deps.platform ?? process.platform,
    isWsl: deps.isWsl ?? (() => /microsoft/i.test(release())),
    readWslConf: deps.readWslConf ?? (() => readBoundedRegularFile(WSL_CONF, WSL_CONF_BYTES, WSL_CONF)),
  };
}

/** The code of a filesystem error, never its message (which would quote the path). */
function codeOf(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "error";
}

/** `lstatSync`, undefined for a missing entry or a file used as a directory (as `existsSync` treats them); else it throws. */
function lstatOrUndefined(path: string): EntryStats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

/**
 * The `[automount] root` value of a wsl.conf text, or undefined when it sets none: section and key case-insensitive, the
 * last value wins, a trailing ` # comment` and surrounding double quotes dropped; comment lines never match.
 */
export function wslConfRoot(text: string): string | undefined {
  let section = "";
  let root: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]*)\]/.exec(line);
    if (header !== null) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    const entry = section === "automount" ? /^root\s*=(.*)$/i.exec(line) : null;
    if (entry !== null) root = entry[1].replace(/\s+#.*$/, "").trim().replace(/^"(.*)"$/, "$1");
  }
  return root === "" ? undefined : root;
}

/** The WSL automount root: `/etc/wsl.conf`'s, else {@link DEFAULT_AUTOMOUNT_ROOT}. Throws when it is not usable. */
function automountRoot(seams: WslSeams): string {
  const text = seams.readWslConf();
  const root = text === undefined ? undefined : wslConfRoot(text);
  if (root === undefined) return DEFAULT_AUTOMOUNT_ROOT;
  if (!isAbsolute(root) || isNetworkOrDevicePath(root) || /[\x00-\x1f\x7f]/.test(root)) {
    throw new Error(`the [automount] root of ${WSL_CONF} is not a local absolute path`);
  }
  return root;
}

/**
 * A Windows drive path pointer read under WSL: `<automount root>/<drive, lower case>/<rest, / separated>`, `..` clamped at the
 * drive root as Windows does. It must resolve, and its realpath must not name a network or device path (`//host/…`); a
 * network drive mounted below the automount root looks local and is not detected.
 */
function underAutomount(pointer: string, label: string, seams: Seams): string {
  if (!seams.isWsl()) throw new Error(`its ${label} names a Windows drive path, which cannot be read outside Windows or WSL`);
  const root = automountRoot(seams);
  const drive = win32.normalize(pointer);
  const rest = drive.slice(3).split("\\").filter((segment) => segment !== "");
  const mapped = [root.replace(/[\\/]+$/, ""), drive.charAt(0).toLowerCase(), ...rest].join("/");
  let real: string;
  try {
    real = seams.realpath(mapped);
  } catch (error) {
    throw new Error(`its ${label} names a Windows drive path that is not found under the WSL automount root (${codeOf(error)})`);
  }
  if (isNetworkOrDevicePath(real)) {
    throw new Error(`Refusing repository: its ${label} names a Windows drive path that resolves to a network or device path`);
  }
  return mapped;
}

/** Where `pointer` (a `.git` file's `gitdir:` or a `commondir`) leads from `base`; throws when it is refused or unreadable. */
function located(base: string, pointer: string, label: string, seams: Seams): string {
  if (isNetworkOrDevicePath(pointer)) throw new Error(`Refusing repository: its ${label} points to a network or device path`);
  if (seams.platform === "win32" || !WINDOWS_DRIVE.test(pointer)) return resolve(base, pointer);
  return underAutomount(pointer, label, seams);
}

/** The common directory of git directory `gitdir`: what its `commondir` names, else `gitdir` itself. */
function commonOf(gitdir: string, seams: Seams): string {
  const pointer = seams.readFile(join(gitdir, "commondir"), GIT_POINTER_BYTES, "commondir")?.trim() ?? "";
  return pointer === "" ? gitdir : located(gitdir, pointer, "commondir", seams);
}

/** The common directory of the checkout whose `.git` entry `dotGit` has `stats`. */
function commonOfCheckout(checkout: string, dotGit: string, stats: EntryStats, seams: Seams): string {
  if (stats.isSymbolicLink()) throw new Error("Refusing repository: its .git is a link");
  if (stats.isDirectory()) return commonOf(dotGit, seams);
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(seams.readFile(dotGit, GIT_POINTER_BYTES, ".git") ?? "");
  const pointer = match === null ? "" : match[1].trim();
  if (pointer === "") throw new Error("its .git file has no gitdir: line");
  return commonOf(located(checkout, pointer, ".git file", seams), seams);
}

/** `dir` is a bare repository as git's discovery accepts one: git's shape, and a `HEAD` git validates (bounded read). */
function bareRepository(dir: string, seams: Seams): boolean {
  return seams.bareShaped(dir) && VALID_HEAD.test(seams.readFile(join(dir, "HEAD"), GIT_POINTER_BYTES, "HEAD") ?? "");
}

/**
 * {@link wslDrvfsRoot}'s answer when `/etc/wsl.conf` names an unusable `[automount] root`: the drives' place is unknown,
 * so every path may be on a Windows drive ({@link onDrvfs} holds for all; fail closed).
 */
export const UNKNOWN_DRVFS_ROOT = "";

/** Under WSL the automount root, {@link UNKNOWN_DRVFS_ROOT} when it cannot be read; else undefined. */
function drvfsRootOf(seams: WslSeams): string | undefined {
  if (seams.platform === "win32" || !seams.isWsl()) return undefined;
  try {
    return automountRoot(seams);
  } catch {
    return UNKNOWN_DRVFS_ROOT; // an unusable wsl.conf root: treat every path as possibly on a Windows drive (fail closed)
  }
}

/**
 * #192: under WSL (off win32) the automount root below which Windows drives are mounted (`/etc/wsl.conf`'s `[automount]
 * root`, default {@link DEFAULT_AUTOMOUNT_ROOT}), {@link UNKNOWN_DRVFS_ROOT} when that file sets an unusable one;
 * undefined on win32 and outside WSL. Seams as {@link resolveCommonDirOnDisk}'s; never throws.
 */
export function wslDrvfsRoot(deps: Pick<CommonDirDeps, "platform" | "isWsl" | "readWslConf"> = {}): string | undefined {
  return drvfsRootOf(wslSeams(deps));
}

/** A path compared as a Windows drive compares names: `/` separators, case-folded. */
function foldedKey(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

/**
 * #192: `path` is on a Windows drive under WSL: the drive mount `<root>/<letter>` below automount root `root`, or inside it.
 * The root is compared as written (it lives on the Linux filesystem, where case is significant), so neither the root
 * itself nor another directory there (`/mnt/wslg`, `/mnt/data`, `/MNT/d`) is a Windows drive; with a root of `/` the drives
 * are `/<letter>`. {@link UNKNOWN_DRVFS_ROOT} holds every path. `\` counts as a separator (the Windows test host).
 */
export function onDrvfs(path: string, root: string): boolean {
  if (root === UNKNOWN_DRVFS_ROOT) return true;
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const key = path.replace(/\\/g, "/");
  return key.startsWith(`${base}/`) && /^[A-Za-z](?:\/|$)/.test(key.slice(base.length + 1));
}

/**
 * #192: an `external_directory` allow pattern can match a path inside `home` once letter case is ignored (a Windows drive
 * under WSL): its static prefix (before the first glob character) and `<home>/` are prefixes of one another, compared
 * case-insensitively. The host's own match is case-sensitive off win32, so a deny on `home` does not stop such an allow.
 */
export function reachesFolded(pattern: string, home: string): boolean {
  const prefix = staticPrefixKey(pattern);
  const inside = `${foldedKey(home).replace(/\/+$/, "")}/`;
  return inside.startsWith(prefix) || prefix.startsWith(inside);
}

/** The static prefix of an `external_directory` pattern (before its first glob character, `<pattern>/` without one), folded. */
function staticPrefixKey(pattern: string): string {
  const globAt = pattern.search(/[*?[\]{}]/);
  return foldedKey(globAt === -1 ? `${pattern}/` : pattern.slice(0, globAt));
}

/**
 * #192 H1: an allow pattern whose static prefix lies at or below `home` once case is ignored. The folded deny
 * ({@link foldedDenyPattern}) does not answer for such an allow, so the caller withholds it.
 */
export function insideFolded(pattern: string, home: string): boolean {
  return staticPrefixKey(pattern).startsWith(`${foldedKey(home).replace(/\/+$/, "")}/`);
}

/**
 * #246 M1: whether a volume's own folding can spell part of `home` below `pattern` with characters the folded deny does
 * not match ({@link foldedDenyPattern}: one `?`, one UTF-16 unit, per ASCII letter; every other character literal). Looked
 * at: each segment of the home from the last complete segment of the pattern's static prefix down (an allow spells its
 * prefix literally, and the host matches it case-sensitively). With `fullFold` (Linux: ext4/f2fs casefold, NFD with
 * full case folding) a letter pair one code point folds to: `ss` (ß, ẞ), `st` (ﬅ, ﬆ), `ff`, `fi` and `fl` (ﬀ, ﬁ, ﬂ; ﬃ
 * and ﬄ for three letters). Always (NFD, macOS too) a non-letter a canonical singleton decomposes to: `;` (U+037E) and
 * `` ` `` (U+1FEF). A caller withholds an allow for which this holds; the folded deny stays for every other spelling.
 */
export function respelledBelow(pattern: string, home: string, fullFold: boolean): boolean {
  const prefix = staticPrefixKey(pattern);
  const key = foldedKey(home);
  const below = key.slice(Math.min(prefix.lastIndexOf("/") + 1, key.length));
  return below.split("/").some((segment) => /[;`]/.test(segment) || (fullFold && /ss|st|ff|fi|fl/.test(segment)));
}

/** Whether every character of `path` is ASCII: then no Unicode normalization or full case folding respells it. */
export function asciiPath(path: string): boolean {
  return /^[\x00-\x7f]*$/.test(path);
}

/**
 * #192 H1: an `external_directory` deny of `home` and everything below it in every ASCII letter case: each ASCII letter
 * becomes `?`, the host's one-character wildcard (`permissionMatches`, read-only.ts, mirrors the host matcher). Placed
 * after the literal deny, it stops a spelling such as `/USERS/me/repo/.GIT/omr-executor/…` that the case-sensitive
 * literal deny misses, while every allow is kept. It also denies the few paths of the same shape (the same length, with
 * the same non-letters at the same places), which only narrows. It does not cover a home spelled with other non-ASCII
 * characters ({@link asciiPath}).
 */
export function foldedDenyPattern(home: string): string {
  return join(home.replace(/[A-Za-z]/g, "?"), "*");
}

/**
 * #192 L1 (macOS): whether `home` can be named in another letter case below the highest directory that an allow in
 * `reaching` names (the complete segments of its static prefix): an entry of the home's path there folds case
 * (`foldsCase`, asked for each one from the home up), or, with `nonAsciiFolds` (macOS, whose volumes also ignore the
 * NFC/NFD spelling), a segment there is not ASCII. #246 (Linux): without it only the volume's answer counts, since a
 * volume that does not fold matches names byte for byte. The home's own entry is always asked. Covers a case-sensitive
 * volume mounted below one that ignores case, and the reverse.
 */
export function homeFoldsBelow(home: string, reaching: readonly string[], foldsCase: (path: string) => boolean, nonAsciiFolds = true): boolean {
  const top = Math.min(...reaching.map((pattern) => {
    const prefix = staticPrefixKey(pattern);
    return prefix.slice(0, prefix.lastIndexOf("/") + 1).length;
  }));
  for (let current = home; ; current = dirname(current)) {
    if ((nonAsciiFolds && !asciiPath(basename(current))) || foldsCase(current)) return true;
    const parent = dirname(current);
    if (parent === current || `${foldedKey(parent).replace(/\/+$/, "")}/`.length <= top) return false;
  }
}

/** `name` with the case of each ASCII letter swapped (`.git` -> `.GIT`, `Repo` -> `rEPO`). */
function swappedCase(name: string): string {
  return name.replace(/[A-Za-z]/g, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
}

/**
 * #192 (macOS), #246 (Linux): whether the volume holding `path` matches names in any letter case, as APFS and HFS+ do by
 * default, and on Linux an exFAT/vfat, CIFS or ext4 casefold mount (a case-sensitive ext4 volume answers false). The
 * nearest existing entry at or above `path` whose name has an ASCII letter is looked up again with the case of its
 * letters swapped. No entry answers on a case-sensitive volume. When one does, the names fold, unless (L2) its directory
 * lists the swapped name as an entry of its own (a case-sensitive volume holding both spellings). When that cannot be
 * told (an error other than a missing entry, or no such name up to the root) the answer is true (fail closed). Never
 * throws.
 */
export function namesFoldCase(path: string): boolean {
  const missing = (error: unknown): boolean => codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR";
  for (let current = resolve(path); ; current = dirname(current)) {
    const name = basename(current);
    let exists = false;
    if (/[A-Za-z]/.test(name)) {
      try {
        lstatSync(current);
        exists = true;
      } catch (error) {
        if (!missing(error)) return true;
      }
    }
    if (exists) {
      const swapped = swappedCase(name);
      try {
        lstatSync(join(dirname(current), swapped));
      } catch (error) {
        return !missing(error);
      }
      try {
        return !readdirSync(dirname(current)).includes(swapped);
      } catch {
        return true;
      }
    }
    if (dirname(current) === current) return true;
  }
}

/**
 * The git common directories of the repository holding `start` (made absolute), found on disk in git's discovery order
 * without running git. See the module comment for the rules; never throws.
 */
export function resolveCommonDirOnDisk(start: string, deps: CommonDirDeps = {}): CommonDirOnDisk {
  const seams: Seams = {
    ...wslSeams(deps),
    lstat: deps.lstat ?? lstatOrUndefined,
    readFile: deps.readFile ?? readBoundedRegularFile,
    realpath: deps.realpath ?? ((path) => realpathSync.native(path)),
    bareShaped: deps.bareShaped ?? bareShaped,
  };
  const commons: string[] = [];
  try {
    for (let current = resolve(start); ; current = dirname(current)) {
      const dotGit = join(current, ".git");
      const stats = seams.lstat(dotGit);
      if (stats !== undefined) {
        commons.push(commonOfCheckout(current, dotGit, stats, seams));
        break;
      }
      // A bare repository ends git's discovery, but its shape can be committed to a checkout: keep walking (#192).
      if (bareRepository(current, seams)) commons.push(commonOf(current, seams));
      if (dirname(current) === current) break;
    }
  } catch (error) {
    return { kind: "unresolved", reason: errorMessage(error) };
  }
  if (commons.length === 0) return NONE;
  const drvfsRoot = drvfsRootOf(seams);
  return { kind: "resolved", commons: [...new Set(commons)], ...(drvfsRoot === undefined ? {} : { drvfsRoot }) };
}
