/**
 * #108 slice 3: the `gd_` handles of a role agent's `router_git_diff` summary (OpenCode v2 roles mode only), and the pure
 * helpers of their expansion through `router_git_show({ handle, lines?, side? })`. The git calls are in git-tools.ts.
 *
 * - A handle names one listed file version: `gd_` + the first 10 lowercase hex characters of an HMAC-SHA256 (a random 32-byte
 *   key per process) over the session, the repository it was reached through, both names, both blob ids, both modes, the status
 *   and, for a working-tree side, its lstat. It is a keyed digest, not a content hash: deterministic within a process, different
 *   per session, different for every file version, and lost on restart.
 * - The store is process level (every plugin instance sees the same handles, like the dispatch-facts registry of sessions.ts):
 *   at most {@link MAX_HANDLES_PER_SESSION} per session and {@link MAX_HANDLES} overall (least recently used first; minting and
 *   expanding are uses), and a handle unused for {@link HANDLE_TTL_MS} is gone (swept lazily). `forgetHandles` drops a deleted
 *   session's handles.
 * - A handle already held in the session by another entry is never reassigned: the newcomer gets no handle.
 * - Only a stored, validated blob id ever reaches git: no handle argument, path or line range does.
 */
import { createHmac, randomBytes } from "node:crypto";

/** A handle as the summary shows it and `router_git_show` accepts it. */
export const HANDLE_RE = /^gd_[0-9a-f]{10}$/;
/** A handle unused for this long is gone (2 hours). */
export const HANDLE_TTL_MS = 2 * 60 * 60 * 1000;
/** Handles kept per session (least recently used dropped first). */
export const MAX_HANDLES_PER_SESSION = 1024;
/** Handles kept overall, across sessions (least recently used dropped first). */
export const MAX_HANDLES = 16384;
/** At most this many lines per expansion. */
export const MAX_EXPANSION_LINES = 400;
/** At most this many bytes of lines per expansion (whole lines; one longer line is cut here). */
export const MAX_EXPANSION_BYTES = 16 * 1024;
/** Largest blob an expansion reads. */
export const MAX_BLOB_BYTES = 4 * 1024 * 1024;
/** Highest line number `lines` accepts. */
export const MAX_LINE_NUMBER = 9_999_999;

/** How the session reached the repository a handle was listed in: its bound work root, or `root` (cross-repo). */
export type HandleVia =
  | { readonly kind: "workRoot"; readonly workRoot: string }
  | { readonly kind: "root"; readonly value: string; readonly root: string; readonly repository: string; readonly workRoot: string };

/** The old side of a listed file version: a blob of the index or of a commit. */
export interface HandleOldSide { readonly path: string; readonly oid: string; readonly mode: string }
/** The new side: a blob (`oid`), or the working tree (`worktree`, never read through a handle). */
export interface HandleNewSide { readonly path: string; readonly oid?: string; readonly mode: string; readonly worktree: boolean }
/** lstat of a working-tree side, as decimal strings: a handle changes when that file does. */
export interface WorktreeStat { readonly size: string; readonly mtimeNs: string; readonly ino: string }

/** What a summary knows about one listed file version (git-tools.ts). */
export interface HandleTarget {
  /** The repository's top level, a real path. */
  readonly toplevel: string;
  /** A work root below the top level (repository-relative, `/`-separated). */
  readonly scope?: string;
  readonly old?: HandleOldSide;
  readonly new?: HandleNewSide;
  /** git's status letter (`M`, `A`, `D`, `R`, `C`, `T`). */
  readonly status: string;
  /** git counted the pair as binary (`--numstat` `-`): no side has lines. */
  readonly binary?: boolean;
  readonly worktreeStat?: WorktreeStat;
}

export interface HandleSpec extends HandleTarget { readonly sessionID: string; readonly via: HandleVia }
export interface HandleEntry extends HandleSpec { readonly handle: string; readonly key: string; lastUsed: number }

function fold(path: string): string { return process.platform === "win32" ? path.toLowerCase() : path; }

/** The canonical key a handle digests: one JSON array, paths of the file system case-folded on win32. */
export function handleKey(spec: HandleSpec): string {
  const via = spec.via.kind === "workRoot" ? ["workRoot", fold(spec.via.workRoot)]
    : ["root", spec.via.value, fold(spec.via.root), fold(spec.via.repository), fold(spec.via.workRoot)];
  const stat = spec.worktreeStat === undefined ? null : [spec.worktreeStat.size, spec.worktreeStat.mtimeNs, spec.worktreeStat.ino];
  return JSON.stringify([spec.sessionID, fold(spec.toplevel), spec.scope ?? null, via, spec.old?.path ?? null, spec.new?.path ?? null,
    spec.old?.oid ?? null, spec.new?.oid ?? null, stat, spec.status, [spec.old?.mode ?? null, spec.new?.mode ?? null],
    spec.new?.worktree ?? null, spec.binary === true]);
}

const BLOB_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_ID = /^0+$/;

/** A full, non-zero blob id (40 or 64 lowercase hex characters): the only value of a handle that ever reaches git. */
export function isBlobId(oid: string | undefined): oid is string {
  return oid !== undefined && BLOB_ID.test(oid) && !ZERO_ID.test(oid);
}

/** Regular file modes: the only sides with lines (a symlink is 120000, a submodule 160000). */
const FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);

/** Why one side of `target` has no lines to show through a handle, or undefined when it can be expanded. */
export function sideProblem(target: HandleTarget, side: "new" | "old"): "absent" | "worktree" | "binary" | "symlink" | "submodule" | "not-a-file" | undefined {
  const chosen = side === "old" ? target.old : target.new;
  if (chosen === undefined) return "absent";
  if (side === "new" && target.new?.worktree === true) return "worktree";
  if (target.binary === true) return "binary";
  if (chosen.mode === "120000") return "symlink";
  if (chosen.mode === "160000") return "submodule";
  if (!FILE_MODES.has(chosen.mode) || !isBlobId(chosen.oid)) return "not-a-file";
  return undefined;
}

/** A file version gets a handle only when one of its sides can be expanded. */
export function expandable(target: HandleTarget): boolean {
  return sideProblem(target, "old") === undefined || sideProblem(target, "new") === undefined;
}

export interface HandleStoreOptions {
  /** Clock (tests); default `Date.now`. */
  now?: () => number;
  /** The 10 hex characters of a key (tests force collisions with it); default the process's HMAC. */
  digest?: (key: string) => string;
  /** Collision notes; default `console.debug`. */
  log?: (message: string) => void;
}

export interface HandleStore {
  /** The handle of `spec` (stored, or refreshed when already held by the same entry); undefined when the handle is taken. */
  mint(spec: HandleSpec): string | undefined;
  /** The session's entry for `handle`, refreshed; undefined when unknown, expired or evicted. */
  lookup(sessionID: string, handle: string): HandleEntry | undefined;
  /** Drop every handle of `sessionID`. */
  forget(sessionID: string): void;
  /** Handles held (by `sessionID`, or overall). */
  size(sessionID?: string): number;
}

export function createHandleStore(options: HandleStoreOptions = {}): HandleStore {
  const now = options.now ?? Date.now;
  const secret = randomBytes(32);
  const digest = options.digest ?? ((key: string) => createHmac("sha256", secret).update(key).digest("hex").slice(0, 10));
  const log = options.log ?? ((message: string) => console.debug(message));
  const sessions = new Map<string, Map<string, HandleEntry>>();
  /** Every entry, least recently used first. */
  const all = new Map<string, HandleEntry>();
  const id = (sessionID: string, handle: string) => `${sessionID}\u0000${handle}`;

  const drop = (entry: HandleEntry) => {
    all.delete(id(entry.sessionID, entry.handle));
    const session = sessions.get(entry.sessionID);
    session?.delete(entry.handle);
    if (session?.size === 0) sessions.delete(entry.sessionID);
  };
  const use = (entry: HandleEntry) => {
    entry.lastUsed = now();
    const key = id(entry.sessionID, entry.handle);
    all.delete(key);
    all.set(key, entry);
    const session = sessions.get(entry.sessionID);
    session?.delete(entry.handle);
    session?.set(entry.handle, entry);
  };
  const sweep = () => {
    const expired = now() - HANDLE_TTL_MS;
    for (const entry of all.values()) {
      if (entry.lastUsed > expired) break;
      drop(entry);
    }
  };

  return {
    mint(spec) {
      sweep();
      const key = handleKey(spec);
      const handle = `gd_${digest(key)}`;
      if (!HANDLE_RE.test(handle)) return undefined;
      let session = sessions.get(spec.sessionID);
      const held = session?.get(handle);
      if (held !== undefined) {
        if (held.key !== key) {
          log(`[model-router] router_git: ${handle} is already held by another file version of this session; no handle for the newcomer`);
          return undefined;
        }
        use(held);
        return handle;
      }
      const entry: HandleEntry = {
        sessionID: spec.sessionID, via: { ...spec.via }, toplevel: spec.toplevel, status: spec.status,
        ...(spec.scope === undefined ? {} : { scope: spec.scope }),
        ...(spec.old === undefined ? {} : { old: { ...spec.old } }),
        ...(spec.new === undefined ? {} : { new: { ...spec.new } }),
        ...(spec.binary === true ? { binary: true } : {}),
        ...(spec.worktreeStat === undefined ? {} : { worktreeStat: { ...spec.worktreeStat } }),
        handle, key, lastUsed: now(),
      };
      if (session === undefined) {
        session = new Map();
        sessions.set(spec.sessionID, session);
      }
      session.set(handle, entry);
      all.set(id(spec.sessionID, handle), entry);
      while (session.size > MAX_HANDLES_PER_SESSION) drop(session.values().next().value as HandleEntry);
      while (all.size > MAX_HANDLES) drop(all.values().next().value as HandleEntry);
      return handle;
    },
    lookup(sessionID, handle) {
      sweep();
      const entry = sessions.get(sessionID)?.get(handle);
      if (entry === undefined || entry.sessionID !== sessionID) return undefined;
      use(entry);
      return entry;
    },
    forget(sessionID) {
      for (const entry of [...(sessions.get(sessionID)?.values() ?? [])]) drop(entry);
    },
    size(sessionID) {
      return sessionID === undefined ? all.size : sessions.get(sessionID)?.size ?? 0;
    },
  };
}

/** The process's store: every plugin instance shares it. */
const processStore = createHandleStore();

/** Mint `spec`'s handle in the process store. */
export function mintHandle(spec: HandleSpec): string | undefined { return processStore.mint(spec); }
/** Look a session's handle up in the process store. */
export function lookupHandle(sessionID: string, handle: string): HandleEntry | undefined { return processStore.lookup(sessionID, handle); }
/** Drop a deleted session's handles (index.ts, `session.deleted`). */
export function forgetHandles(sessionID: string): void { processStore.forget(sessionID); }

/** A `lines` argument: from `start`, through `end` when given (1-based, inclusive). */
export interface LineRange { readonly start: number; readonly end?: number }

/** Parse `lines`: `"a"` or `"a-b"` with 1 <= a <= b <= {@link MAX_LINE_NUMBER}; undefined for anything else. */
export function parseLineRange(text: string): LineRange | undefined {
  const match = /^([1-9]\d{0,6})(?:-([1-9]\d{0,6}))?$/.exec(text);
  if (match === null) return undefined;
  const start = Number(match[1]);
  if (match[2] === undefined) return start <= MAX_LINE_NUMBER ? { start } : undefined;
  const end = Number(match[2]);
  return start <= end && end <= MAX_LINE_NUMBER ? { start, end } : undefined;
}

/**
 * #108 slice 5: the arguments of an expansion `router_git_show` would run: a `handle` that is `gd_` + 10 lowercase hex characters,
 * `lines` absent or `"a"`/`"a-b"` as {@link parseLineRange} accepts, `side` absent or `new`/`old`. Anything else is refused before
 * git runs, so the guard never counts it as a read nor gives it the expansion fingerprint.
 */
export function isWellFormedExpansion(args: Readonly<Record<string, unknown>>): boolean {
  const { handle, lines, side } = args;
  return typeof handle === "string" && HANDLE_RE.test(handle)
    && (lines === undefined || (typeof lines === "string" && parseLineRange(lines) !== undefined))
    && (side === undefined || side === "new" || side === "old");
}

/** A blob's lines as git numbers them: split at LF (a CR stays with its line); a last line without LF counts. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * `text` cut to at most `max` UTF-8 bytes, at a character boundary: the cut moves back over continuation bytes to the start of
 * the character it would split, so no replacement character is made and a genuine trailing U+FFFD of the content is kept.
 */
export function cutBytes(text: string, max: number): string {
  const encoded = Buffer.from(text);
  if (encoded.length <= max) return text;
  let end = Math.max(0, max);
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return encoded.subarray(0, end).toString("utf8");
}

export interface Expansion {
  readonly handle: string;
  readonly side: "new" | "old";
  /** The path as shown (quoted, redacted). */
  readonly path: string;
  readonly oid: string;
  /** The blob, decoded. */
  readonly text: string;
  readonly range?: LineRange;
  /** Applied to every line before it is measured (credential redaction). */
  readonly redact: (line: string) => string;
}

/**
 * The answer of one expansion: a header line, then lines `start..end` of the blob, each with LF, at most
 * {@link MAX_EXPANSION_LINES} lines or {@link MAX_EXPANSION_BYTES} bytes of whole lines (one longer line is cut there, with a
 * marker), then, when the cap stopped it, where to continue. An `end` past the last line is clipped (the header says so); a
 * `start` past it is refused (`reason`).
 */
export function renderExpansion(input: Expansion): { ok: true; text: string } | { ok: false; reason: string } {
  const all = splitLines(input.text);
  const total = all.length;
  const label = `[router_git] ${input.handle} ${input.side} ${input.path} @ ${input.oid.slice(0, 12)}`;
  const start = input.range?.start ?? 1;
  const asked = input.range?.end;
  if (start > total) {
    if (input.range === undefined) return { ok: true, text: `${label}, empty (0 lines)\n` };
    return {
      ok: false,
      reason: `${input.handle}: lines ${start}${asked === undefined ? "" : `-${asked}`} start past the end of ${input.path} (it has ${plural(total, "line")})`,
    };
  }
  const end = Math.min(asked ?? total, total);
  const shown: string[] = [];
  let size = 0;
  let cut = false;
  for (let number = start; number <= end && shown.length < MAX_EXPANSION_LINES; number++) {
    const line = input.redact(all[number - 1]!);
    const bytes = Buffer.byteLength(line) + 1;
    if (bytes > MAX_EXPANSION_BYTES && shown.length === 0) {
      shown.push(cutBytes(line, MAX_EXPANSION_BYTES - 1)); // with its LF, at most MAX_EXPANSION_BYTES
      cut = true;
      break;
    }
    if (size + bytes > MAX_EXPANSION_BYTES) break;
    shown.push(line);
    size += bytes;
  }
  const last = start + shown.length - 1;
  const clipped = asked !== undefined && asked > total ? ` (${asked} is past the end)` : "";
  let text = `${label}, lines ${start}-${last} of ${total}${clipped}\n${shown.map(line => `${line}\n`).join("")}`;
  if (cut) text += `[router_git] line ${start} is longer than ${MAX_EXPANSION_BYTES} bytes; cut there\n`;
  if (last < end) text += `[router_git] lines ${start}-${last} of ${total} shown; call again with lines ${last + 1}-${end}\n`;
  return { ok: true, text };
}
