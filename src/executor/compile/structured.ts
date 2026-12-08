import { createHash } from "node:crypto";

import { parseAcceptanceBlock } from "../../verify/dod";
import { ExecutorError, PHASE_ID_PATTERN, isTaskId } from "../types";
import { minimalCycle } from "./edges";
import {
  taskKindOf,
  type CompileIssue,
  type GraphBlock,
  type LabeledList,
  type ParsedPhase,
  type ParsedPlan,
  type ParsedTask,
  type ParsedWave,
} from "./parse";

// Structured plan input (P1b): a task list with explicit dependencies in place of the markdown parse. The result is a
// synthetic `ParsedPlan`; the compile pipeline after the parse step runs on it unchanged. Every problem of the input is
// counted and reported in one `E_COMPILE`, which lists the first `STRUCTURED_ISSUES_MAX` of them.

/** One task of a structured plan. */
export interface StructuredTask {
  id: string;
  title: string;
  /** Ids of tasks that must finish first; each becomes a graph edge `dep -> id`. */
  dependsOn?: readonly string[];
  /** Repo-relative paths the task writes. Absent: unknown (the task is serialized); `[]`: writes nothing. */
  files?: readonly string[];
  /** Phase id; absent: `STRUCTURED_DEFAULT_PHASE`. Phases run in order of first appearance, one wave each. */
  phase?: string;
  /** An `[acceptance]` block, or its inner lines (wrapped in one). */
  acceptance?: string;
}

export interface StructuredPlan {
  plan: ParsedPlan;
  /**
   * Warnings (never errors: those throw): at most `STRUCTURED_ISSUES_MAX`, then one `structured-warnings-capped` that
   * counts the rest.
   */
  issues: CompileIssue[];
  /** sha256 hex of the canonical JSON of the normalized tasks (the 4th argument of `planIdOf`). */
  digest: string;
}

/** Most tasks one structured plan may hold. */
export const STRUCTURED_TASKS_MAX = 500;
/** Longest task title, in UTF-16 code units. */
export const STRUCTURED_TITLE_MAX = 500;
/** Phase of a task without `phase`: the implicit phase `parsePlan` uses for a plan without headings. */
export const STRUCTURED_DEFAULT_PHASE = "main";

/** Longest `acceptance` text, in UTF-16 code units. */
export const STRUCTURED_ACCEPTANCE_MAX = 8000;
/** Most `files` entries of one task. */
export const STRUCTURED_FILES_MAX = 200;
/** Most `dependsOn` entries of one task. */
export const STRUCTURED_DEPENDS_MAX = 200;
/** Longest `files` entry, in UTF-16 code units. */
export const STRUCTURED_PATH_MAX = 400;
/** Most problems one `E_COMPILE` lists, and most warnings one structured plan returns; the rest are only counted. */
export const STRUCTURED_ISSUES_MAX = 50;
/** Longest value a problem or warning echoes, in UTF-16 code units; a longer one is cut and ends in `…`. */
export const STRUCTURED_ECHO_MAX = 80;

/** Longest id `validId` accepts. */
export const MAX_ID = 200;
const KNOWN_FIELDS: ReadonlySet<string> = new Set(["id", "title", "dependsOn", "files", "phase", "acceptance"]);
/**
 * QA-loop ids (`<phase>.QA`, `<phase>.QA<n>`, `<phase>.FIX<n>-<k>`) and the `.FIX` template id are never authored as
 * tasks, in any case.
 */
const RESERVED_ID_RE = /\.(?:QA\d*|FIX\d+-\d+|FIX)$/i;
/** Kinds that normally write: `files: []` on one of them is warned about. */
const WRITING_KINDS: ReadonlySet<ParsedTask["kind"]> = new Set<ParsedTask["kind"]>(["task", "tests", "fix"]);
const ACCEPT_OPEN_LINE_RE = /^[ \t]*\[(?:acceptance|dod)\][ \t]*$/im;
const LINE_BREAK_RE = /[\r\n\u2028\u2029]/;
/**
 * Characters a write path cannot hold: `files` become backticked `Writes:` tokens, and footprint extraction drops a
 * backticked token with any of these (`TICK_FORBIDDEN` in footprint.ts), which would leave the write set unknown.
 */
const PATH_FORBIDDEN_RE = /[\s`"'<>|=,;$\u0000-\u001f\u007f]/;
const NOT_TASK_ID = "is not a task id (up to 64 letters, digits, '.', '_' or '-'; not only digits)";

/** Keeps the first `STRUCTURED_ISSUES_MAX` items, in order, and counts every item. */
export class Capped<T> {
  readonly items: T[] = [];
  total = 0;

  push(item: T): void {
    this.total += 1;
    if (this.items.length < STRUCTURED_ISSUES_MAX) this.items.push(item);
  }

  /** Items counted but not kept. */
  get more(): number {
    return this.total - this.items.length;
  }
}

/**
 * The one id check of `router_plan` (tool.ts imports it) and of a structured task list: 1-200 characters, no whitespace
 * or control characters, no path separators or wildcards. A plan id names a ledger directory and the `omr/<planId>/` ref
 * namespace.
 */
export function validId(v: string): boolean {
  if (v.length === 0 || v.length > MAX_ID) return false;
  for (const ch of v) {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x20 || c === 0x7f) return false;
    if (ch === "/" || ch === "\\" || ch === "*" || ch === "?") return false;
  }
  return true;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `v` cut to `STRUCTURED_ECHO_MAX` code units, ending in `…` when cut; never inside a surrogate pair. */
function clip(v: string): string {
  if (v.length <= STRUCTURED_ECHO_MAX) return v;
  let end = STRUCTURED_ECHO_MAX - 1;
  const last = v.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${v.slice(0, end)}…`;
}

function quote(v: string): string {
  return JSON.stringify(clip(v));
}

interface Normalized {
  index: number;
  id: string;
  title: string;
  dependsOn: string[];
  files: string[] | null;
  phase: string;
  /** False when `phase` was absent and the default applies. */
  phaseGiven: boolean;
  acceptance: string | null;
}

/** The normalized repo-relative path, or null after recording why it is refused. */
function checkFile(raw: unknown, at: string, errors: Capped<string>): string | null {
  if (typeof raw !== "string") {
    errors.push(`${at}: must be a string`);
    return null;
  }
  if (raw === "") {
    errors.push(`${at}: must not be empty`);
    return null;
  }
  if (raw.length > STRUCTURED_PATH_MAX) {
    errors.push(`${at}: ${raw.length} characters; at most ${STRUCTURED_PATH_MAX}`);
    return null;
  }
  // Lexical, POSIX-style, without the file system: `\` to `/`, then empty and `.` segments dropped (a repeated `/`, a
  // leading `./`, a `/./`, a trailing `/`). `src/a.ts`, `./src/a.ts`, `src//a.ts`, `src/./a.ts` and `src\a.ts` are one
  // path (and one digest). A directory keeps its meaning without the trailing `/`: footprint resolution looks a path
  // up as a tracked file or directory whatever its spelling.
  const s = raw.replace(/\\/g, "/");
  if (PATH_FORBIDDEN_RE.test(s)) {
    errors.push(`${at}: ${quote(raw)} contains whitespace, a control character or one of \`"'<>|=,;$`);
    return null;
  }
  if (s.startsWith("/")) {
    errors.push(`${at}: ${quote(raw)} is absolute; use a repo-relative path`);
    return null;
  }
  const segs = s.split("/").filter((seg) => seg !== "" && seg !== ".");
  const p = segs.join("/");
  if (/^[A-Za-z]:/.test(p)) {
    errors.push(`${at}: ${quote(raw)} has a drive letter; use a repo-relative path`);
    return null;
  }
  if (segs.includes("..")) {
    errors.push(`${at}: ${quote(raw)} contains a ".." segment`);
    return null;
  }
  if (segs.length === 0) {
    errors.push(`${at}: ${quote(raw)} names the repository root`);
    return null;
  }
  return p;
}

/**
 * A `Writes:` token for one path: backticked (so test-only writes classify as tests, like a markdown `Writes:` line)
 * and, without a separator, prefixed with `./` so it resolves at the repository root, not as a basename search.
 */
function writesToken(p: string): string {
  return `\`${p.includes("/") ? p : `./${p}`}\``;
}

function acceptanceOf(raw: string): string {
  const text = raw.trim();
  return ACCEPT_OPEN_LINE_RE.test(text) ? text : `[acceptance]\n${text}\n[/acceptance]`;
}

/** The kept warnings, then one `structured-warnings-capped` that counts the rest (only when there is a rest). */
export function cappedWarnings(warnings: Capped<CompileIssue>): CompileIssue[] {
  const more = warnings.more;
  return more > 0
    ? [...warnings.items, { code: "structured-warnings-capped", line: 0, message: `… and ${more} more warning${more === 1 ? "" : "s"}` }]
    : [...warnings.items];
}

/** The one `E_COMPILE`: `shown` (at most `STRUCTURED_ISSUES_MAX`) of `total` problems, then the count of the rest. */
function invalid(shown: readonly string[], total = shown.length): ExecutorError {
  const more = total - shown.length;
  const issues = more > 0 ? [...shown, `… and ${more} more problem${more === 1 ? "" : "s"}`] : [...shown];
  return new ExecutorError(
    "E_COMPILE",
    `structured plan rejected (${total} problem${total === 1 ? "" : "s"}): ${issues.join("; ")}`,
    { code: "structured-invalid", issues },
  );
}

/**
 * One task's fields: `task` is null when the entry is not usable; `dependsOn` (deduplicated) is returned either way, so
 * its references are checked even when another field is wrong. Problems go to `errors`, warnings to `warnings`.
 * `defined` holds every string id of the list: a malformed `dependsOn` entry that one of them spells is reported once,
 * at that task's id.
 */
function normalizeTask(
  raw: unknown, i: number, defined: ReadonlySet<string>, errors: Capped<string>, warnings: Capped<CompileIssue>,
): { task: Normalized | null; dependsOn: string[] } {
  const at = `tasks[${i}]`;
  if (!isRecord(raw)) {
    errors.push(`${at}: must be an object with id and title`);
    return { task: null, dependsOn: [] };
  }
  // Only direct calls reach this with an unknown key: the host's zod task object strips unknown keys before the core.
  for (const k of Object.keys(raw)) if (!KNOWN_FIELDS.has(k)) errors.push(`${at}.${clip(k)}: unknown field (known: ${[...KNOWN_FIELDS].join(", ")})`);

  let id: string | null = null;
  if (typeof raw.id !== "string") errors.push(`${at}.id: must be a string`);
  else if (!validId(raw.id)) errors.push(`${at}.id: ${quote(raw.id)} must be 1-${MAX_ID} characters without whitespace, path separators or wildcards`);
  else if (!isTaskId(raw.id)) errors.push(`${at}.id: ${quote(raw.id)} ${NOT_TASK_ID}`);
  else if (RESERVED_ID_RE.test(raw.id)) errors.push(`${at}.id: ${quote(raw.id)} is reserved for the QA loop`);
  else id = raw.id;

  let title: string | null = null;
  if (typeof raw.title !== "string") errors.push(`${at}.title: must be a string`);
  else {
    const t = raw.title.trim();
    if (t === "") errors.push(`${at}.title: must not be empty`);
    else if (LINE_BREAK_RE.test(t)) errors.push(`${at}.title: must be a single line`);
    else if (t.length > STRUCTURED_TITLE_MAX) errors.push(`${at}.title: ${t.length} characters; at most ${STRUCTURED_TITLE_MAX}`);
    else title = t;
  }

  const dependsOn: string[] = [];
  if (raw.dependsOn !== undefined) {
    if (!Array.isArray(raw.dependsOn)) errors.push(`${at}.dependsOn: must be an array of task ids`);
    else if (raw.dependsOn.length > STRUCTURED_DEPENDS_MAX) {
      errors.push(`${at}.dependsOn: ${raw.dependsOn.length} entries; at most ${STRUCTURED_DEPENDS_MAX}`);
    } else {
      raw.dependsOn.forEach((d: unknown, j: number) => {
        if (typeof d !== "string") errors.push(`${at}.dependsOn[${j}]: must be a string`);
        else if (!isTaskId(d)) {
          if (!defined.has(d)) errors.push(`${at}.dependsOn[${j}]: ${quote(d)} ${NOT_TASK_ID}`);
        } else if (dependsOn.includes(d)) warnings.push({ code: "structured-depends-duplicate", line: 0, message: `${at}.dependsOn: ${quote(d)} listed more than once` });
        else dependsOn.push(d);
      });
    }
  }

  let files: string[] | null = null;
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files)) errors.push(`${at}.files: must be an array of repo-relative paths`);
    else if (raw.files.length > STRUCTURED_FILES_MAX) {
      errors.push(`${at}.files: ${raw.files.length} entries; at most ${STRUCTURED_FILES_MAX}`);
    } else {
      files = [];
      for (let j = 0; j < raw.files.length; j += 1) {
        const p = checkFile(raw.files[j], `${at}.files[${j}]`, errors);
        if (p !== null && !files.includes(p)) files.push(p);
      }
    }
  }

  let phase: string | null = STRUCTURED_DEFAULT_PHASE;
  if (raw.phase !== undefined) {
    phase = null;
    if (typeof raw.phase !== "string") errors.push(`${at}.phase: must be a string`);
    else if (!validId(raw.phase) || !PHASE_ID_PATTERN.test(raw.phase)) {
      errors.push(`${at}.phase: ${quote(raw.phase)} is not a phase id (up to 40 letters, digits, '.', '_' or '-')`);
    } else phase = raw.phase;
  }

  let acceptance: string | null = null;
  if (raw.acceptance !== undefined) {
    if (typeof raw.acceptance !== "string") errors.push(`${at}.acceptance: must be a string`);
    else if (raw.acceptance.trim() === "") errors.push(`${at}.acceptance: must not be empty`);
    else if (raw.acceptance.length > STRUCTURED_ACCEPTANCE_MAX) {
      errors.push(`${at}.acceptance: ${raw.acceptance.length} characters; at most ${STRUCTURED_ACCEPTANCE_MAX}`);
    } else {
      acceptance = acceptanceOf(raw.acceptance);
      if (parseAcceptanceBlock(acceptance) === null) {
        warnings.push({ code: "acceptance-malformed", line: 0, message: `${at}.acceptance: acceptance block did not parse` });
      }
    }
  }

  if (id === null || title === null || phase === null) return { task: null, dependsOn };
  return { task: { index: i, id, title, dependsOn, files, phase, phaseGiven: raw.phase !== undefined, acceptance }, dependsOn };
}

/**
 * The synthetic `ParsedPlan` of a structured task list (`ci`: ids are unique case-insensitively). Each task is an
 * explicit-id `ParsedTask` (`route: null`, so `annotateUnrouted` still routes it); `files` is its `Writes:` line;
 * `dependsOn` is one graph block. Throws one `E_COMPILE` that lists every problem. `warnings` collects the warnings;
 * compile passes its own collector, so the structured warnings it adds later share the one cap.
 */
export function structuredPlan(
  tasks: unknown, ci: boolean, warnings: Capped<CompileIssue> = new Capped<CompileIssue>(),
): StructuredPlan {
  if (!Array.isArray(tasks) || tasks.length === 0) throw invalid(["tasks: must be a non-empty array"]);
  if (tasks.length > STRUCTURED_TASKS_MAX) throw invalid([`tasks: at most ${STRUCTURED_TASKS_MAX} tasks (got ${tasks.length})`]);

  const errors = new Capped<string>();
  const fold = (s: string): string => (ci ? s.toLowerCase() : s);
  const all: Normalized[] = [];
  const seenIds = new Map<string, string>();
  // Every string id counts as defined for `dependsOn`, so a bad id is reported once, not again at each reference.
  const defined = new Set<string>();
  for (const raw of tasks) if (isRecord(raw) && typeof raw.id === "string") defined.add(raw.id);

  tasks.forEach((raw: unknown, i: number) => {
    const { task, dependsOn } = normalizeTask(raw, i, defined, errors, warnings);
    const id = isRecord(raw) && typeof raw.id === "string" ? raw.id : null;
    if (id !== null && validId(id)) {
      const key = fold(id);
      const prior = seenIds.get(key);
      if (prior !== undefined) errors.push(`tasks[${i}].id: duplicate id ${quote(id)}${prior === id ? "" : ` (also ${quote(prior)})`}`);
      else seenIds.set(key, id);
    }
    for (const d of dependsOn) {
      if (d === id) errors.push(`tasks[${i}].dependsOn: ${quote(d)} is the task itself`);
      else if (!defined.has(d)) errors.push(`tasks[${i}].dependsOn: unknown id ${quote(d)}`);
    }
    if (task !== null) all.push(task);
  });

  // Phases in order of first appearance; a phase id must not name a task (references resolve tasks and phases by id).
  const phaseByKey = new Map<string, string>();
  const phaseOrder: string[] = [];
  for (const t of all) {
    const key = fold(t.phase);
    const known = phaseByKey.get(key);
    if (known === undefined) {
      phaseByKey.set(key, t.phase);
      phaseOrder.push(t.phase);
      if (seenIds.has(key)) {
        errors.push(`tasks[${t.index}].phase: ${t.phaseGiven ? quote(t.phase) : `the default phase ${quote(t.phase)}`} is also a task id`);
      }
    } else if (known !== t.phase) {
      errors.push(`tasks[${t.index}].phase: ${quote(t.phase)} differs from phase ${quote(known)} only in case`);
    }
  }

  // Cycles among the dependencies (a self-dependency is reported above and left out here).
  const ids = all.map((t) => t.id);
  const idSet = new Set(ids);
  const deps = all.flatMap((t) => t.dependsOn.filter((d) => d !== t.id && idSet.has(d)).map((d) => ({ from: d, to: t.id })));
  const cycle = minimalCycle(ids, deps);
  if (cycle !== null) errors.push(`tasks: dependency cycle ${[...cycle, cycle[0] as string].join(" -> ")}`);

  if (errors.total > 0) throw invalid(errors.items, errors.total);

  const waves: ParsedWave[] = [];
  const phases: ParsedPhase[] = [];
  const waveIds = new Set<string>();
  for (const id of phaseOrder) {
    // Like a plain `## Phase X` heading: its own wave, named after the phase, titled with the heading text.
    let wave = id;
    while (waveIds.has(wave)) wave = `${wave}.w`;
    waveIds.add(wave);
    const title = `Phase ${id}`;
    waves.push({ id: wave, title, line: 0, phases: [id] });
    phases.push({
      id, title, wave, span: { line: 0, endLine: 0 }, dogfood: false, synthetic: false, dependsOn: [], order: null,
      fixTemplate: null, intro: "", newTests: null,
    });
  }

  const parsedTasks: ParsedTask[] = all.map((t) => {
    const writesLine: LabeledList | null = t.files === null
      ? null
      : t.files.length === 0
        ? { line: 0, text: "", none: true }
        : { line: 0, text: t.files.map(writesToken).join(", "), none: false };
    const kind = taskKindOf({ id: t.id, title: t.title, routed: false, writesLine, dogfood: false });
    // `[]` is a promise to write nothing; for a kind that normally writes, an undeclared write only shows at integration.
    if (t.files !== null && t.files.length === 0 && WRITING_KINDS.has(kind)) {
      warnings.push({
        code: "structured-files-empty", line: 0,
        message: `${t.id} declares no files; if it edits anything it will surface as an integration conflict`,
      });
    }
    return {
      id: t.id, idSource: "explicit", phase: t.phase, kind, title: t.title, text: t.title, body: t.title,
      span: { line: 0, endLine: 0 }, subtasks: [], tierTag: null, route: null, verify: null, cap: null,
      acceptance: t.acceptance, writesLine, readsLine: null, manual: kind === "manual",
    };
  });

  const edges: GraphBlock["edges"] = all.flatMap((t) => t.dependsOn.map((d) => ({ from: d, to: t.id, line: 0, raw: `dependsOn: ${d} -> ${t.id}` })));
  const plan: ParsedPlan = {
    waves,
    phases,
    tasks: parsedTasks,
    graphs: edges.length > 0 ? [{ line: 0, edges }] : [],
    ownership: [],
    // No phrases: order is `dependsOn` only; compile warns on a same-phase mention without it (structured-unordered-mention).
    phrases: [],
    sharedContextRaw: "",
    sharedContextSource: "block",
    warnings: [],
  };

  // Canonical JSON: fixed key order, resolved phase, normalized paths; `files: null` (unknown) differs from `[]`.
  const canonical = all.map((t) => ({
    acceptance: t.acceptance, dependsOn: t.dependsOn, files: t.files, id: t.id, phase: t.phase, title: t.title,
  }));
  const digest = createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
  return { plan, issues: cappedWarnings(warnings), digest };
}
