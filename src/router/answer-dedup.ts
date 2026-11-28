/**
 * #108 slice 4 (OpenCode v2 roles mode, role sessions only): an identical repeated answer is replaced by a short stub.
 *
 * `router_git_diff`, `router_git_status`, `router_git_show`, `router_git_log` and `router_run` remember, per call key, the
 * SHA-256 and byte length of the last answer they gave in full. When the same key gets the same answer again, the tool returns
 * a stub naming the earlier call instead; `force: true` returns the full answer (byte-identical) and stores it again.
 *
 * - Key: the session, the tool, how the repository was reached (`via`), the resolved root's real path and the call's canonical
 *   arguments ({@link canonicalArgs}: without `force`, defaults filled in). Stored as the SHA-256 of that text.
 * - Only a successful answer above {@link DEDUP_MIN_BYTES} bytes is stored or stubbed. Any other answer for the key (an error,
 *   one at most that long, or one given while the call was aborted) forgets the key, so a stub always names the answer the
 *   previous identical call returned. A refusal before the key is known forgets the session's entries of that tool.
 * - Window: a stub is given only while fewer than {@link ANSWER_WINDOW_CALLS} tool calls of the session have completed since the
 *   full answer was given ({@link noteToolCall}); later the answer is given in full again (the host may have pruned the old one).
 *   A stub does not renew the window. Entries also go on compaction (the v2 compaction hook and `session.compaction.ended`), on
 *   a revert ({@link ANSWER_FORGET_EVENTS}) and on `session.deleted`; a resume keeps them. Banners the router appends after the
 *   tool ran (cap banner, lease run note) are never part of the comparison.
 * - Off for the whole process once {@link disableAnswerDedup} ran (the compaction hook could not be registered).
 *
 * MODULE (process) scope, like the dispatch-facts registry (sessions.ts): the host may deliver a session's events to the
 * plugin instance of every live location, so every instance must see the same entries. Bounded: the least recently used key
 * goes first, at most {@link MAX_ANSWERS_PER_SESSION} per session and {@link MAX_ANSWERS} overall.
 */
import { createHash } from "node:crypto";

/** Answers of at most this many bytes are always given in full (a stub would save little). */
export const DEDUP_MIN_BYTES = 512;
export const MAX_ANSWERS_PER_SESSION = 128;
export const MAX_ANSWERS = 4096;
/** A stored answer may be stubbed while fewer than this many tool calls of its session have completed since it was given. */
export const ANSWER_WINDOW_CALLS = 20;
/** OpenCode v2 events after which a session's answers are forgotten: a revert removes them, a compaction summarizes them. */
export const ANSWER_FORGET_EVENTS: ReadonlySet<string> = new Set([
  "session.revert.staged", "session.revert.committed", "session.revert.cleared", "session.compaction.ended",
]);
/** The `force` argument's description (the tools' own descriptions do not change). */
export const FORCE_ARG_DESCRIPTION = "Return the full answer even when it is identical to your previous identical call";
/** The stub of a `router_run` whose output is unchanged; it follows the run's own status line. */
export const RUN_UNCHANGED_NOTE = "[router_run] unchanged: the output is exactly that of your previous identical run in this session. Pass force: true to see it again.";

/** One call's identity. `via` and `args` must be JSON-serialisable; build `args` with {@link canonicalArgs}. */
export interface AnswerKey {
  readonly sessionID: string;
  readonly tool: string;
  readonly via: unknown;
  /** The real path of the directory the call inspected or ran in. */
  readonly root: string;
  readonly args: unknown;
}

interface Stored {
  readonly digest: string;
  readonly bytes: number;
  readonly tool: string;
  /** The session's completed-call count when the answer was given in full. */
  readonly at: number;
}
interface SessionAnswers {
  /** Tool calls of the session completed while it had entries. */
  calls: number;
  /** Its entries by key digest, least recently used first. */
  readonly entries: Map<string, Stored>;
}

/** Every entry's key digest, least recently used first (Map insertion order); the value is the entry's session. */
const order = new Map<string, string>();
const bySession = new Map<string, SessionAnswers>();
let disabled = false;

const ERROR_ANSWER = /^\[[a-z_]+\] error:/;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function keyId(key: AnswerKey): string {
  return sha256(JSON.stringify([key.sessionID, key.tool, key.via, key.root, key.args]));
}

function drop(id: string): void {
  const session = order.get(id);
  if (session === undefined) return;
  order.delete(id);
  const answers = bySession.get(session);
  answers?.entries.delete(id);
  if (answers !== undefined && answers.entries.size === 0) bySession.delete(session);
}

function store(sessionID: string, id: string, value: Omit<Stored, "at">, at?: number): void {
  let answers = bySession.get(sessionID);
  if (answers === undefined) bySession.set(sessionID, answers = { calls: 0, entries: new Map() });
  // Re-inserted as the most recently used; the session (and its call count) stays, even when this was its only entry.
  answers.entries.delete(id);
  order.delete(id);
  answers.entries.set(id, { ...value, at: at ?? answers.calls });
  order.set(id, sessionID);
  while (answers.entries.size > MAX_ANSWERS_PER_SESSION) drop(answers.entries.keys().next().value as string);
  while (order.size > MAX_ANSWERS) drop(order.keys().next().value as string);
}

/** A key's canonical form of nested values: object keys sorted at every depth, undefined members dropped, arrays in order. */
function sortedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, member]) => [name, sortedValue(member)]));
}

/**
 * A call's arguments for its key: the parsed arguments without `force` (and the names in `omit`), undefined values dropped,
 * `defaults` filled in for absent ones, keys sorted at every depth. A new argument is part of the key without listing it here.
 */
export function canonicalArgs(args: object, defaults: Readonly<Record<string, unknown>> = {}, omit: readonly string[] = []): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...defaults };
  for (const [name, value] of Object.entries(args)) if (value !== undefined && name !== "force" && !omit.includes(name)) merged[name] = value;
  return sortedValue(merged) as Record<string, unknown>;
}

/**
 * The answer to give for `key`: `stub(bytes)` when `compared` (default `answer`) equals the last answer given in full for the key,
 * within the window, and `force` is not set; else `answer`, stored when it qualifies (successful, more than
 * {@link DEDUP_MIN_BYTES} bytes, the call not `aborted`) and otherwise forgetting the key. `bytes` is the UTF-8 length of `compared`.
 */
export function dedupeAnswer(key: AnswerKey, answer: string,
  options: { force: boolean; stub: (bytes: number) => string; compared?: string; aborted?: boolean }): string {
  if (disabled) return answer;
  const compared = options.compared ?? answer;
  const id = keyId(key);
  const bytes = Buffer.byteLength(compared);
  if (options.aborted === true || ERROR_ANSWER.test(answer) || bytes <= DEDUP_MIN_BYTES) {
    drop(id);
    return answer;
  }
  const digest = sha256(compared);
  const answers = bySession.get(key.sessionID);
  const previous = answers?.entries.get(id);
  const named = answers !== undefined && previous !== undefined && !options.force && previous.digest === digest && previous.bytes === bytes
    && answers.calls - previous.at < ANSWER_WINDOW_CALLS ? previous : undefined;
  // A stub keeps the window of the full answer it names; a full answer starts a new one.
  store(key.sessionID, id, { digest, bytes, tool: key.tool }, named?.at);
  return named === undefined ? answer : options.stub(bytes);
}

/** Forget one key (its call failed, or was aborted, before an answer could be compared). */
export function forgetAnswer(key: AnswerKey): void {
  drop(keyId(key));
}

/** Forget a session's entries of one tool (a refusal before the call's key was known; at most 128 entries are looked at). */
export function forgetToolAnswers(sessionID: string, tool: string): void {
  const answers = bySession.get(sessionID);
  if (answers === undefined) return;
  for (const [id, stored] of [...answers.entries]) if (stored.tool === tool) drop(id);
}

/** Forget every answer of a session (compaction, revert, `session.deleted`). */
export function forgetAnswers(sessionID: string): void {
  const answers = bySession.get(sessionID);
  if (answers === undefined) return;
  for (const id of [...answers.entries.keys()]) drop(id);
}

/** One completed tool call of `sessionID` (any tool): moves the window of its stored answers. A no-op for a session without any. */
export function noteToolCall(sessionID: string): void {
  const answers = bySession.get(sessionID);
  if (answers !== undefined) answers.calls += 1;
}

/** Turn dedup off for the process and drop every entry. True the first time only (log once). */
export function disableAnswerDedup(): boolean {
  const first = !disabled;
  disabled = true;
  order.clear();
  bySession.clear();
  return first;
}

/** Tests: dedup on again, no entries. */
export function resetAnswerDedupForTests(): void {
  disabled = false;
  order.clear();
  bySession.clear();
}

/** How many answers are stored: for one session, or overall (tests, diagnostics). */
export function storedAnswerCount(sessionID?: string): number {
  return sessionID === undefined ? order.size : bySession.get(sessionID)?.entries.size ?? 0;
}

/** The stub of a `router_git_*` call whose answer is unchanged. */
export function gitUnchangedStub(tool: string, bytes: number): string {
  return `[router_git] unchanged: this ${tool} call returns exactly the answer of your previous identical call in this session (${bytes} bytes). Pass force: true to get it again.`;
}

/** A `router_run` answer as compared: its first line (the status line) without `; duration <x>`. */
export function withoutRunDuration(answer: string): string {
  const end = answer.indexOf("\n");
  const first = end === -1 ? answer : answer.slice(0, end);
  return `${first.replace(/; duration [^;\n]*$/, "")}${end === -1 ? "" : answer.slice(end)}`;
}
