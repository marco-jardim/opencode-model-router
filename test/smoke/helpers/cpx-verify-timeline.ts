/**
 * Per-attempt verification timeline of one plan run (evidence only: no assertion reads it).
 *
 * Joins what the run already captured: the v2 observation streams (scheduler `ledger` rows for the committed
 * task states, pool `slot-release-complete` rows, and the `verify` service spans of src/verify), the outcome
 * dispatch-timing rows (child end) and the exported ledger events (attempt verdicts). A value the run does not
 * expose stays null and its reason is listed once in `nullReasons`. Nothing is estimated from neighbouring
 * events: a missing span is null, never the gap between two other events.
 */
type Bag = Record<string, unknown>;
interface Rec { at: number; order: number; row: Bag }
interface FirstSpan { id: string; at: number; durationMs: number | null; result: string | null; count: number }

export interface TimelineSpan { startAt: string; durationMs: number | null; result: string | null; count: number }
export interface VerificationSlotWait { startAt: string; waitedMs: number | null; result: string | null; heldMs: number | null; count: number }
export interface VerifyTimelineRow {
  taskId: string; attempt: number;
  childEndedAt: string | null;
  verifyingAt: string | null;
  slotSnapshot: TimelineSpan | null;
  verificationSlot: VerificationSlotWait | null;
  graderStartup: TimelineSpan | null;
  graderDispatchAt: string | null;
  gradingStartAt: string | null;
  verdictAt: string | null;
  verdict: string | null;
  integratedAt: string | null;
  slotReleasedAt: string | null;
}
export interface VerifyTimeline {
  planId: string;
  clock: string;
  maxConcurrentVerifications: number | null;
  logicalCores: number;
  sources: { observationFiles: number; observationRecords: number; unparsedLines: number; outcomeTimings: number; ledgerEvents: number };
  rows: VerifyTimelineRow[];
  nullReasons: Record<string, string>;
}
export interface VerifyTimelineInput {
  planId: string;
  /** `collectObservationFiles` output ({file, text} JSONL streams of MODEL_ROUTER_V2_OBSERVATIONS). */
  observationFiles: readonly unknown[];
  /** outcomes/timings.jsonl rows (dispatch-timing). */
  outcomeTimings: readonly unknown[];
  /** Exported ledger events (attempt-verdict). */
  ledgerEvents: readonly unknown[];
  logicalCores: number;
  /** Only an observed value; the host exposes none today. */
  maxConcurrentVerifications?: number;
}

const MAX_CONCURRENT_REASON = "the host exposes no resolved maxConcurrentVerifications; unless the router config sets it, the product uses "
  + "max(1, floor(cores / 8)) (src/router/config.ts:3858-3859)";
const NULLABLE: ReadonlyArray<readonly [string, (row: VerifyTimelineRow) => boolean, string]> = [
  ["childEndedAt", row => row.childEndedAt === null, "no dispatch-timing row with this attempt's executor callID in outcomes/timings.jsonl (first 512 rows kept)"],
  ["verifyingAt", row => row.verifyingAt === null, "no scheduler `ledger` observation shows this attempt in state verifying (no v2 stream, or the attempt never verified)"],
  ["slotSnapshot", row => row.slotSnapshot === null, "no service-prep `slot-snapshot` span for this attempt (src/verify/plan-task.ts:608; absent when verification stopped before it)"],
  ["verificationSlot", row => row.verificationSlot === null, "no service-wait `verification-slot` span for this attempt (src/verify/deterministic.ts:963; absent without checks that take the slot)"],
  ["verificationSlot.heldMs", row => row.verificationSlot !== null && row.verificationSlot.heldMs === null,
    "no span marks the release of the verification slot: src/verify/deterministic.ts:961-983 observes only the wait, not the hold"],
  ["graderStartup", row => row.graderStartup === null, "no service-prep `grader-startup` span for this attempt (src/verify/wiring.ts:1619; absent when no grader was dispatched)"],
  ["graderDispatchAt", row => row.graderDispatchAt === null, "the grader dispatch is the start of the `grader-startup` span, which this attempt lacks"],
  ["gradingStartAt", row => row.gradingStartAt === null, "no service-unattributed `grading` span for this attempt (src/compat/v2-client.ts:322; the host never started the grader)"],
  ["verdictAt", row => row.verdictAt === null, "no attempt-verdict event for this attempt in the exported ledger events"],
  ["verdict", row => row.verdict === null, "no attempt-verdict event for this attempt in the exported ledger events"],
  ["integratedAt", row => row.integratedAt === null, "no scheduler `ledger` observation shows this attempt integrated"],
  ["slotReleasedAt", row => row.slotReleasedAt === null,
    "no pool `slot-release-complete` (released) observation of the attempt's slot after it entered verifying"],
];

function isBag(value: unknown): value is Bag {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const iso = (ms: number): string => new Date(ms).toISOString();
const keyOf = (taskId: string, attempt: number): string => `${taskId}#${attempt}`;
function lastAttempt(task: Bag): number | undefined {
  const attempts = Array.isArray(task.attempts) ? task.attempts.filter(isBag) : [];
  return count(attempts.at(-1)?.n);
}

/** Every parsable line of every stream, ordered by its epoch `at` (stream order breaks ties). */
function records(files: readonly unknown[]): { recs: Rec[]; unparsed: number; fileCount: number } {
  const recs: Rec[] = [];
  let unparsed = 0, fileCount = 0, order = 0;
  for (const file of files) {
    if (!isBag(file) || typeof file.text !== "string") continue;
    fileCount++;
    for (const line of file.text.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      let row: unknown;
      try { row = JSON.parse(line); } catch { unparsed++; continue; }
      const at = isBag(row) ? count(row.at) : undefined;
      if (!isBag(row) || at === undefined) { unparsed++; continue; }
      recs.push({ at, order: order++, row });
    }
  }
  recs.sort((a, b) => a.at - b.at || a.order - b.order);
  return { recs, unparsed, fileCount };
}

export function buildVerifyTimeline(input: VerifyTimelineInput): VerifyTimeline {
  const { recs, unparsed, fileCount } = records(input.observationFiles);
  const rows = new Map<string, VerifyTimelineRow>();
  const row = (taskId: string, attempt: number): VerifyTimelineRow => {
    const key = keyOf(taskId, attempt);
    const found = rows.get(key);
    if (found !== undefined) return found;
    const created: VerifyTimelineRow = { taskId, attempt, childEndedAt: null, verifyingAt: null, slotSnapshot: null, verificationSlot: null,
      graderStartup: null, graderDispatchAt: null, gradingStartAt: null, verdictAt: null, verdict: null, integratedAt: null, slotReleasedAt: null };
    rows.set(key, created);
    return created;
  };

  // Child end: the executor's dispatch-timing row, callID `executor:<plan>:<task>#<n>:<nonce>`.
  const call = /^executor:([^:]+):([^#:]+)#(\d+):/;
  for (const value of input.outcomeTimings) {
    if (!isBag(value)) continue;
    const match = call.exec(text(value.callID) ?? "");
    if (match === null || match[1] !== input.planId) continue;
    const target = row(match[2] ?? "", Number(match[3]));
    const endedAt = count(value.endedAt);
    if (endedAt !== undefined && target.childEndedAt === null) target.childEndedAt = iso(endedAt);
  }

  // Service spans of task verification: the first start per attempt and stage, paired with its own end.
  const spans = new Map<string, FirstSpan>();
  const verifyingMs = new Map<string, number>();
  const slotOf = new Map<string, string>();
  const releases: { at: number; slot: string }[] = [];
  for (const { at, row: r } of recs) {
    if (r.planId !== input.planId) continue;
    if (r.family === "service" && r.component === "verify") {
      const taskId = text(r.taskId), attempt = count(r.attempt), stage = text(r.stage), operation = text(r.operationId);
      if (taskId === undefined || attempt === undefined || stage === undefined || operation === undefined) continue;
      row(taskId, attempt);
      const id = `${text(r.stream) ?? ""}/${operation}`;
      const key = `${keyOf(taskId, attempt)}|${stage}`;
      const first = spans.get(key);
      if (r.action === "start") {
        if (first === undefined) spans.set(key, { id, at, durationMs: null, result: null, count: 1 });
        else first.count++;
      } else if (r.action === "end" && first?.id === id) {
        first.durationMs = count(r.durationMs) ?? null;
        first.result = text(r.result) ?? null;
      }
      continue;
    }
    const state = r.state;
    if (r.family !== "scheduler" || !isBag(state)) continue;
    if (r.action === "ledger" || r.action === "attach") {
      // Committed task states: the first row showing an attempt verifying (or integrated) is that transition's observation.
      for (const task of Array.isArray(state.tasks) ? state.tasks.filter(isBag) : []) {
        const taskId = text(task.id), attempt = lastAttempt(task);
        if (taskId === undefined || attempt === undefined) continue;
        const key = keyOf(taskId, attempt);
        if (task.state === "verifying" && !verifyingMs.has(key)) {
          verifyingMs.set(key, at);
          row(taskId, attempt).verifyingAt = iso(at);
          const slot = text(task.slot);
          if (slot !== undefined) slotOf.set(key, slot);
        } else if (task.state === "integrated") {
          const existing = rows.get(key);
          if (existing !== undefined && existing.integratedAt === null) existing.integratedAt = iso(at);
        }
      }
    } else if (r.action === "slot-release-complete") {
      const detail = state.detail;
      const slot = isBag(detail) ? text(detail.slot) : undefined;
      if (slot !== undefined && isBag(detail) && detail.result === "released") releases.push({ at, slot });
    }
  }
  for (const [key, from] of verifyingMs) {
    const slot = slotOf.get(key);
    const target = rows.get(key);
    const release = slot === undefined ? undefined : releases.find(candidate => candidate.slot === slot && candidate.at >= from);
    if (target !== undefined && release !== undefined) target.slotReleasedAt = iso(release.at);
  }

  for (const value of input.ledgerEvents) {
    if (!isBag(value) || value.type !== "attempt-verdict") continue;
    const taskId = text(value.taskId), attempt = count(value.n), at = Date.parse(text(value.at) ?? "");
    if (taskId === undefined || attempt === undefined || !Number.isFinite(at)) continue;
    const target = row(taskId, attempt);
    if (target.verdictAt !== null) continue;
    target.verdictAt = iso(at);
    target.verdict = text(value.verdict) ?? null;
  }

  for (const target of rows.values()) {
    const span = (stage: string): FirstSpan | undefined => spans.get(`${keyOf(target.taskId, target.attempt)}|${stage}`);
    const timed = (found: FirstSpan): TimelineSpan => ({ startAt: iso(found.at), durationMs: found.durationMs, result: found.result, count: found.count });
    const snapshot = span("slot-snapshot");
    if (snapshot !== undefined) target.slotSnapshot = timed(snapshot);
    const wait = span("verification-slot");
    if (wait !== undefined) target.verificationSlot = { startAt: iso(wait.at), waitedMs: wait.durationMs, result: wait.result, heldMs: null, count: wait.count };
    const startup = span("grader-startup");
    if (startup !== undefined) {
      target.graderStartup = timed(startup);
      target.graderDispatchAt = iso(startup.at);
    }
    const grading = span("grading");
    if (grading !== undefined) target.gradingStartAt = iso(grading.at);
  }

  const list = [...rows.values()].sort((a, b) =>
    (a.childEndedAt ?? "~").localeCompare(b.childEndedAt ?? "~") || a.taskId.localeCompare(b.taskId) || a.attempt - b.attempt);
  const nullReasons: Record<string, string> = {};
  for (const [field, isNull, reason] of NULLABLE) if (list.some(isNull)) nullReasons[field] = reason;
  const maxConcurrentVerifications = input.maxConcurrentVerifications ?? null;
  if (maxConcurrentVerifications === null) nullReasons.maxConcurrentVerifications = MAX_CONCURRENT_REASON;
  return {
    planId: input.planId,
    clock: "*At are UTC from epoch `at` of each observation or event; durations are the spans' monotonic durationMs",
    maxConcurrentVerifications,
    logicalCores: input.logicalCores,
    sources: { observationFiles: fileCount, observationRecords: recs.length, unparsedLines: unparsed,
      outcomeTimings: input.outcomeTimings.length, ledgerEvents: input.ledgerEvents.length },
    rows: list,
    nullReasons,
  };
}

/** The first `width` first attempts to end (the first wave when `width` is the plan's maxParallel). */
export function firstWaveRows(timeline: VerifyTimeline, width: number): VerifyTimelineRow[] {
  return timeline.rows.filter(row => row.attempt === 1 && row.childEndedAt !== null).slice(0, width);
}
