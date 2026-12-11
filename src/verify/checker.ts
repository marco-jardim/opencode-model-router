// src/verify/checker.ts
//
// Temperature pinning is a WIRING concern (chat.params keyed to the grader session),
// out of scope for this pure module.
// Producer != grader is enforced structurally (GraderDispatch MUST create a FRESH session
// each call) AND defensively here by sessionID inequality check (step 5).

import type { Verdict } from "./types";
import { scrubText } from "../guard/scrub";
import { CRITERIA_BUDGET_CHARS, fitCriteria, omittedCriteriaText } from "./dod";
import { captureBudget } from "../guard/enforce";
import type { BudgetSnapshot } from "../guard/enforce";
import { parseReturnPrefix } from "../routing/outcomes/signals";
import { oneLineReason } from "../routing/roles/authority";
import { RouterTimeoutError } from "./timeout";

// ---------------------------------------------------------------------------
// Incomplete returns (§2.9 E8, I7)
// ---------------------------------------------------------------------------

/** Verdict reason: the return is a progress note. Matched exactly, never by prefix (QA-P15-1-6). */
export const INCOMPLETE_REASON =
  "incomplete: the delegate returned a progress note (no DONE:, NEED MORE: or ESCALATE:), not a result; resume the same delegation to let it finish";

/** Verdict reason: the producer stopped at its tool-call budget (I7: never a tier failure). */
export const BUDGET_INCOMPLETE_REASON =
  "incomplete: the delegate stopped at its tool-call budget (NEED MORE: budget), not with a result; resume the same delegation to let it finish";

const INCOMPLETE_REASONS: ReadonlySet<string> = new Set([INCOMPLETE_REASON, BUDGET_INCOMPLETE_REASON]);

/** One of the router's own incomplete reasons (a grader reason "incomplete: …" is not). */
export function isIncompleteReason(reason: string): boolean {
  return INCOMPLETE_REASONS.has(reason);
}

/**
 * QA-P15-2-4: a verdict carries `incomplete: true` structurally (set only by
 * incompleteVerdict), so caveats appended later (wiring.ts applyDispatchCaveats)
 * never turn it back into an ordinary unverifiable result.
 */
export type IncompleteFlag = { incomplete?: boolean };

/** An incomplete verdict (the structured flag). Never accepted (gate.ts gateResult). */
export function isIncompleteVerdict(verdict: object): boolean {
  return (verdict as IncompleteFlag).incomplete === true;
}

/** A return-contract marker at the start of a line (markdown emphasis and quotes allowed). */
const CONTRACT_MARKER_RE = /^[ \t>*_#`-]*(?:DONE|NEED MORE|NEED CONTEXT|SCOPE GROWTH|ESCALATE)[*_]*[ \t]*:/m;

/** `NEED MORE: budget` at the start of a line (QA-P15-1-2); the fallback when the first line carries no prefix. */
const NEED_MORE_BUDGET_LINE_RE = /^[ \t>*_#`-]*NEED MORE[*_]*[ \t]*:[ \t*_`]*budget\b/im;

/** A `SCOPE GROWTH:` / `NEED CONTEXT:` first line: a contract prefix unknown to parseReturnPrefix that still decides. */
const OTHER_CONTRACT_FIRST_LINE_RE = /^(?:NEED[\s_-]*CONTEXT|SCOPE[\s_-]*GROWTH)\b[*_`\s]*:/i;

/** The first non-empty line, past a leading `task_id:` / `<task_result>` envelope, with leading decoration stripped. */
function firstLine(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*<task_result>/i, "");
    if (line.trim() === "" || /^\s*task_id\s*:/i.test(line)) continue;
    return line.replace(/^[^\p{L}\p{N}]+/u, "").replace(/^\d+[.)]\s+/, "");
  }
  return "";
}

/**
 * Two contract definitions coexist on purpose. CONTRACT_MARKER_RE (above) is an any-line test that also knows
 * NEED CONTEXT / SCOPE GROWTH; the stop branch keeps it so a guard-stopped producer that wrote any marker
 * anywhere is not forced to "incomplete" over a result it did state. parseReturnPrefix (signals.ts) is the
 * FIRST-line contract (DONE / NEED MORE / ESCALATE) used for the claim decision below.
 *
 * `NEED MORE: budget` is claimed by the return prefix (the first non-empty line after unwrapping the task
 * envelope and markdown/list decoration; DF-1 fix). A DONE:/ESCALATE: first line decides: a later line
 * quoting the claim is never one. When the first line carries no prefix (a progress summary before the
 * claim, as the guard's own message asks for), a line-start `NEED MORE: budget` still counts (I7).
 */
function claimsNeedMoreBudget(text: string): boolean {
  const contract = parseReturnPrefix(text);
  if (contract === null) return false;
  if (contract.prefix === "none") return !OTHER_CONTRACT_FIRST_LINE_RE.test(firstLine(text)) && NEED_MORE_BUDGET_LINE_RE.test(text);
  return contract.prefix === "need-more" && contract.claim === "budget";
}

/** A first-person announcement of finishing or continuing the work (QA-P15-1-1). */
const ANNOUNCE_RE = /\b(?:I(?:'|\u2019)ll|I will|let me|I(?:'|\u2019)m going to|I am going to)\s+(?:now\s+|then\s+|next\s+)?(?:finish|continue)\b/i;

/**
 * Deferral to separate work, or a conditional offer ("If you'd like, I'll
 * continue…", "I'll continue once you confirm…", QA-P15-2-7): a finished
 * result, not a progress note.
 */
const DEFERRAL_RE = /\b(?:follow[- ]?up|later|separately|another (?:PR|change|task)|next (?:PR|release)|if|once|when|unless|would|want)\b/i;

const SENTENCE_END = new Set([".", "!", "?", "\u2026"]);

/** The last sentence of a text: after the last sentence end or line break that is followed by more text. */
function finalSentence(text: string): string {
  let end = text.length;
  while (end > 0 && (SENTENCE_END.has(text[end - 1]!) || /\s/.test(text[end - 1]!))) end--;
  let start = end;
  while (start > 0) {
    const ch = text[start - 1]!;
    if (ch === "\n" || (/\s/.test(ch) && start >= 2 && SENTENCE_END.has(text[start - 2]!))) break;
    start--;
  }
  return text.slice(start, end);
}

/**
 * A progress-note return (QA-P15-1-1): no return-contract marker on any line,
 * and its FINAL sentence is a first-person announcement of finishing or
 * continuing ("I'll finish the tests next", "let me continue with …") that is
 * not a deferral to separate work. Applied only to agents that follow the
 * return contract (runChecker), never in place of grading for others.
 */
export function isProgressNote(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || CONTRACT_MARKER_RE.test(trimmed)) return false;
  // QA-P15-2-7: a final question ("Shall I continue?") asks; it does not announce.
  if (trimmed.endsWith("?")) return false;
  const last = finalSentence(trimmed);
  return ANNOUNCE_RE.test(last) && !DEFERRAL_RE.test(last);
}

const DEFAULT_LADDER = ["fast", "medium", "heavy"];

function incomplete(reason: string): Verdict {
  const verdict: Verdict & IncompleteFlag = {
    pass: false, outcome: "unverifiable", method: "checker", reasons: [reason], caveats: [reason], incomplete: true,
  };
  return verdict;
}

/**
 * The guard state a `NEED MORE: budget` claim is checked against (QA-P15-2-2):
 * honoured when the guard did not track the session (enforcement off: nothing
 * can be checked), or the budget/refusals were used up, or the read-only cap
 * was reached. Any other claim is graded normally (P1.4 §2.6 scores it).
 */
function claimHonoured(snapshot: BudgetSnapshot): boolean {
  return !snapshot.tracked || snapshot.usedUp || snapshot.readCapReached === true;
}

/**
 * Whether the gate treats `text` as an honoured `NEED MORE: budget` claim: the return claims it (`claimsNeedMoreBudget`: the
 * return prefix, or with no prefix a line-start claim; a DONE:/ESCALATE: first line decides) and `snapshot` backs it
 * (`claimHonoured`). The single definition of that rule: `incompleteVerdict` and `budgetClaimObserved` call it.
 */
export function budgetClaimHonoured(text: string, snapshot: BudgetSnapshot): boolean {
  return claimsNeedMoreBudget(text) && claimHonoured(snapshot);
}

/**
 * QA-G-A3-1 (I7, §2.6): a budget stop the guard did not enforce. In advisory mode (the shipped default) nothing is refused, so
 * the guard never records a stop: its banner only TELLS a child out of budget to return `NEED MORE: budget`. Such a return is
 * an observed budget stop when the gate would honour the claim (`budgetClaimHonoured`) on a session the guard
 * TRACKED — its budget or refusals used up, or its read cap reached. An untracked session backs no claim here (nothing was
 * observed; the outcome signals keep it `unobserved`).
 */
export function budgetClaimObserved(text: string | null | undefined, snapshot: BudgetSnapshot): boolean {
  return snapshot.tracked && typeof text === "string" && budgetClaimHonoured(text, snapshot);
}

/**
 * The incomplete verdict of a return, or null (§2.9 E8, I7), judged on the
 * budget snapshot captured when the task returned (`budget`, QA-P15-2-5; absent
 * → read now through `budgetSnapshot`, default the live guard):
 * - budget: the guard STOPPED the producer in that round (enforced) and it
 *   returned no contract marker, or a `NEED MORE: budget` claim (return prefix, or, with no prefix, a line) the snapshot
 *   backs (budgetClaimHonoured) — for every agent;
 * - progress note (only when `progressNotes`): for an agent that follows the
 *   return contract — `returnContract`, else a router tier of the ladder.
 * Incomplete is never accepted, never escalates and never moves evidence.
 */
export function incompleteVerdict(
  input: {
    finalReturnText: string;
    producerSessionID: string;
    producerTier: string;
    returnContract?: boolean;
    budget?: BudgetSnapshot;
  },
  opts: { progressNotes: boolean; ladder?: readonly string[]; budgetSnapshot?: (sessionID: string) => BudgetSnapshot },
): Verdict | null {
  const text = input.finalReturnText;
  const snapshot = input.budget ?? (opts.budgetSnapshot ?? captureBudget)(input.producerSessionID);
  if (
    (snapshot.stopped && !CONTRACT_MARKER_RE.test(text)) ||
    budgetClaimHonoured(text, snapshot)
  ) {
    return incomplete(BUDGET_INCOMPLETE_REASON);
  }
  const contract = input.returnContract ?? (opts.ladder ?? DEFAULT_LADDER).includes(input.producerTier);
  if (opts.progressNotes && contract && isProgressNote(text)) return incomplete(INCOMPLETE_REASON);
  return null;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ArtefactView {
  finalReturnText: string;
  changedFiles: { path: string; status: string }[];
  changeBaseline?: "available" | "unavailable";
  declaredOutputs: string[];
}

export interface GraderRequest {
  tier: string;
  system: string;
  prompt: string;
  /**
   * Producer working directory. When present, the grader session MUST be scoped
   * to this directory so any file-existence / command claims the grader verifies
   * are checked against the producer's cwd, not the grader's own session cwd.
   */
  cwd?: string;
  /**
   * A bound for this grader turn, in ms, set only on the retry after a timed-out turn (what is left of the gate budget, less
   * {@link GRADER_RETRY_MARGIN_MS}). The dispatcher applies the smaller of it and its own ceiling for the tier.
   */
  timeoutMs?: number;
}

export interface GraderResult {
  sessionID: string;
  text: string;
  /**
   * #84 P3.3 fix 2: the model the grader session was dispatched on (`provider/model`), when the dispatcher chose one; absent or
   * null = the host's default (unknown to the router). Carried on the verdict (`Verdict.grader`) for the outcome signals.
   */
  model?: string | null;
}

/** MUST create a FRESH session each call */
export interface GraderDispatch {
  (req: GraderRequest): Promise<GraderResult>;
}

export interface CheckerDeps {
  dispatchGrader: GraderDispatch;
  ladder?: string[];             // default ["fast","medium","heavy"]
  minGraderTier?: string | null; // optional floor
  /** The guard's budget state of a producer session when no snapshot was captured. Default: the live guard (captureBudget). */
  budgetSnapshot?: (sessionID: string) => BudgetSnapshot;
  /** What is left of the gate's budget, in ms (the gate deadline); absent: the retry of a timed-out grader is not bounded by it. */
  remainingMs?: () => number;
}

/** Kept free below the retry's bound, so the retry's own timeout (and its reason) lands before the gate's. */
export const GRADER_RETRY_MARGIN_MS = 2_000;
/** A retry with less than this left of the gate budget is not started: it could not answer, and the reason says so. */
export const GRADER_RETRY_MIN_MS = 10_000;

/** The tier one rung above `tier` on the ladder; the top tier (or a tier off the ladder) retries on itself. */
function nextGraderTier(tier: string, ladder: readonly string[]): string {
  const i = ladder.indexOf(tier);
  return i < 0 ? tier : ladder[Math.min(i + 1, ladder.length - 1)] ?? tier;
}

export interface CheckerInput {
  criteria: string[];
  artefact: ArtefactView;
  producerTier: string;
  producerSessionID: string;
  /** Effective producer working directory; scopes the grader + informs its prompt. */
  workingDir?: string;
  /** The producer follows the DONE:/NEED MORE:/ESCALATE: return contract (role agents); absent = a router tier of the ladder. */
  returnContract?: boolean;
  /** The producer's budget state captured when its task returned (QA-P15-2-5). */
  budget?: BudgetSnapshot;
}

// ---------------------------------------------------------------------------
// Tier helpers
// ---------------------------------------------------------------------------

export function tierRank(tier: string, ladder: string[]): number {
  const i = ladder.indexOf(tier);
  return i < 0 ? ladder.length : i; // unknown tier ranks highest = safe
}

export function atLeastProducerTier(
  producerTier: string,
  opts?: { ladder?: string[]; minGraderTier?: string | null }
): string {
  const ladder = opts?.ladder ?? ["fast", "medium", "heavy"];
  let idx = tierRank(producerTier, ladder);
  if (opts?.minGraderTier != null) {
    idx = Math.max(idx, tierRank(opts.minGraderTier, ladder));
  }
  const clamped = Math.min(idx, ladder.length - 1);
  return ladder[clamped] ?? producerTier;
}

// ---------------------------------------------------------------------------
// Prompt builder
// ---------------------------------------------------------------------------

export const GRADER_SYSTEM =
  'You are an independent, skeptical verification grader. You did NOT produce this work and have no stake in it. Evaluate ONLY whether the artefact satisfies EACH acceptance criterion below. For every criterion, cite concrete evidence from the artefact. If the evidence is missing, ambiguous, partial, or you are uncertain for ANY reason, you MUST fail that criterion. Default to FAIL. Do not give the benefit of the doubt. Output ONLY a single JSON object on one line: {"pass": boolean, "reasons": string[]}. Set pass=true ONLY if every criterion is satisfied with cited evidence; otherwise pass=false with a reason per failed criterion.';

/** Upper bound on the working-directory string interpolated into the prompt. */
const MAX_WORKING_DIR_CHARS = 512;

/**
 * Make an attacker-influenced value safe to interpolate into a single prompt
 * line. The working directory reaches us from a delegate tool argument, i.e.
 * from model output, so it is untrusted text: scrubText strips secrets, and
 * collapsing newlines and control characters stops a crafted path from ending
 * the line and forging further instructions to the grader.
 */
function sanitizeOneLine(value: string): string {
  const cleaned = scrubText(value)
    // C0 controls, DEL, the C1 block, and the Unicode LINE/PARAGRAPH
    // SEPARATORS. U+2028 and U+2029 matter as much as \n here: plenty of
    // renderers and tokenizers treat them as line breaks, so leaving them in
    // would reopen the forged-instruction hole that stripping \n closes.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .trim();
  // A path has no legitimate reason to be long, and an unbounded one lets a
  // caller push the real criteria out of the grader's attention.
  return cleaned.length > MAX_WORKING_DIR_CHARS
    ? cleaned.slice(0, MAX_WORKING_DIR_CHARS) + "…(truncated)"
    : cleaned;
}

/** The note for criteria over the verification budget (prompt line and verdict caveat). */
function omittedNote(omitted: number): string {
  return `(${omittedCriteriaText(omitted)}: over the ${CRITERIA_BUDGET_CHARS}-character verification budget; not graded)`;
}

export function buildGradingPrompt(input: CheckerInput): { system: string; prompt: string } {
  const lines: string[] = [];

  if (input.workingDir) {
    lines.push(
      `Producer working directory: ${sanitizeOneLine(input.workingDir)}. Any file-existence or command claims MUST be verified against THIS directory, not your own session directory.`,
    );
    lines.push("");
  }

  lines.push("## Acceptance criteria (ALL must be satisfied)");
  // §2.9 E8: whole criteria only; those over the budget are named as omitted, not graded.
  const { criteria, omitted } = fitCriteria(input.criteria);
  for (let i = 0; i < criteria.length; i++) {
    lines.push(`${i + 1}. ${criteria[i]}`);
  }
  if (omitted > 0) lines.push(omittedNote(omitted));

  lines.push("");
  lines.push("## Artefact to evaluate");
  lines.push("### Final return text");
  lines.push(scrubText(input.artefact.finalReturnText) || "(empty)");

  lines.push("");
  lines.push(input.artefact.changeBaseline === "available"
    ? "Producer delta only: child editing-tool paths union newly changed paths since dispatch. Files outside this delta predate the dispatch and are not the producer's work. An empty delta is valid for a read-only task; require edits only if an acceptance criterion requires them."
    : "Dispatch-time changed-file snapshot unavailable (or current tree unavailable). Listed files are child editing-tool observations only, NOT an unqualified dirty tree. Do not attribute other dirty files to the producer or infer failure from an empty edit log for a read-only task.");
  lines.push("### Changed files");
  if (input.artefact.changedFiles.length > 0) {
    for (const f of input.artefact.changedFiles) {
      lines.push(`- ${f.status} ${scrubText(f.path)}`);
    }
  } else {
    lines.push("(none)");
  }

  lines.push("");
  lines.push("### Declared outputs");
  if (input.artefact.declaredOutputs.length > 0) {
    for (const o of input.artefact.declaredOutputs) {
      lines.push(`- ${scrubText(o)}`);
    }
  } else {
    lines.push("(none)");
  }

  lines.push("");
  lines.push("Respond with the JSON verdict now.");

  return { system: GRADER_SYSTEM, prompt: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Verdict parser
// ---------------------------------------------------------------------------

export function parseGraderVerdict(text: string): { pass: boolean; reasons: string[] } | null {
  try {
    let raw: string | null = null;

    // Try fenced ```json ... ``` first
    const fenced = /```json\s*([\s\S]*?)\s*```/.exec(text);
    if (fenced) {
      raw = fenced[1] ?? null;
    } else {
      // First "{" to last "}"
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start !== -1 && end !== -1 && end > start) {
        raw = text.slice(start, end + 1);
      }
    }

    if (raw === null) return null;

    const result = JSON.parse(raw) as unknown;
    if (typeof result !== "object" || result === null) return null;

    const r = result as Record<string, unknown>;
    if (typeof r["pass"] !== "boolean") return null;

    if (!("reasons" in r) || r["reasons"] === undefined) {
      return { pass: r["pass"] as boolean, reasons: [] };
    }

    if (!Array.isArray(r["reasons"])) return null;
    for (const item of r["reasons"]) {
      if (typeof item !== "string") return null;
    }

    return { pass: r["pass"] as boolean, reasons: r["reasons"] as string[] };
  } catch {
    return null;
  }
}

/** QA-G-A3-5: the most grader reasons a verdict keeps; the rest are counted in one closing reason. */
export const GRADER_REASONS_MAX = 20;

/**
 * QA-G-A3-5: one grader-written text as one reason — scrubbed first (a cut never leaves half a secret), then `cleanReason`'s line
 * rule (`oneLineReason`, authority.ts): one line, at most 500 characters. The grader's text is model output the producer's
 * artefact can steer, so it never reaches the parent's result as several lines (a line of its own could pose as a router note).
 * Its characters are kept (`[REDACTED]`, `a[0]`): a one-line reason within the cap reads as before, in tiers mode too.
 */
function graderText(text: string): string {
  return oneLineReason(scrubText(text));
}

/** QA-G-A3-5: the grader's reasons, each {@link graderText}, at most {@link GRADER_REASONS_MAX} (then one count of the rest). */
function graderReasons(reasons: readonly string[]): string[] {
  const kept = reasons.slice(0, GRADER_REASONS_MAX).map(graderText);
  const rest = reasons.length - kept.length;
  return rest > 0 ? [...kept, `(${rest} more grader reason${rest === 1 ? "" : "s"} omitted)`] : kept;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function runChecker(input: CheckerInput, deps: CheckerDeps): Promise<Verdict> {
  // 1. Empty criteria
  if (input.criteria.length === 0) {
    return { pass: false, method: "none", skipped: true, reasons: ["no criteria to grade"] };
  }

  // 1b. §2.9 E8 / I7: a budget stop, or a contract follower's progress note, is
  // incomplete — never accepted, never escalated, never outcome evidence.
  const stopped = incompleteVerdict(
    { ...input, finalReturnText: input.artefact.finalReturnText },
    { progressNotes: true, ladder: deps.ladder, budgetSnapshot: deps.budgetSnapshot },
  );
  if (stopped) return stopped;

  // 1c. §2.9 E8: every criterion is over the verification budget — nothing gradable.
  const { criteria: gradable, omitted } = fitCriteria(input.criteria);
  if (gradable.length === 0) {
    const reason = `no criterion fits the verification budget ${omittedNote(omitted)}`;
    return { pass: false, outcome: "unverifiable", method: "checker", reasons: [reason], caveats: [reason] };
  }

  // 2. Determine grader tier
  let graderTier = atLeastProducerTier(input.producerTier, {
    ladder: deps.ladder,
    minGraderTier: deps.minGraderTier,
  });

  // 3. Build prompt
  const { system, prompt } = buildGradingPrompt(input);

  // 4. Dispatch grader. A turn that timed out is retried ONCE on the next tier up (whose ceiling is longer, unless
  // graderTimeoutMs sets one bound for every tier), bounded by what is left of the gate budget; the verdict says so.
  const request = (tier: string, timeoutMs?: number): GraderRequest => ({
    tier,
    system,
    prompt,
    ...(input.workingDir ? { cwd: input.workingDir } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  const unverifiable = (reason: string): Verdict => ({
    pass: false,
    outcome: "unverifiable",
    method: "checker",
    reasons: [scrubText("grader dispatch failed: " + reason)],
  });
  let res: GraderResult;
  let retryNotice: string | undefined;
  try {
    res = await deps.dispatchGrader(request(graderTier));
  } catch (err) {
    if (!(err instanceof RouterTimeoutError)) return unverifiable(String(err));
    const retryTier = nextGraderTier(graderTier, deps.ladder ?? ["fast", "medium", "heavy"]);
    const left = deps.remainingMs?.();
    const bound = left === undefined ? undefined : Math.floor(left) - GRADER_RETRY_MARGIN_MS;
    if (left !== undefined && bound !== undefined && bound < GRADER_RETRY_MIN_MS) {
      return unverifiable(`${String(err)}; not retried on ${retryTier}: the verification gate had ${Math.max(0, Math.floor(left))}ms left`);
    }
    try {
      res = await deps.dispatchGrader(request(retryTier, bound));
    } catch (retryErr) {
      return unverifiable(`on ${graderTier}: ${String(err)}; retry on ${retryTier}: ${String(retryErr)}`);
    }
    retryNotice = scrubText(`grader on ${graderTier} timed out (${err.message}); retried once on ${retryTier}`);
    graderTier = retryTier;
  }
  /** The retry's notice, as a reason and a note (a pass renders its notes, a failure its reasons). */
  const withRetryNotice = (v: Verdict): Verdict => retryNotice === undefined ? v
    : { ...v, reasons: [...v.reasons, retryNotice], notes: [...(v.notes ?? []), retryNotice] };

  // #84 P3.3 fix 2 (plan §2.6, I6): who judged — the outcome signals weigh it as a grader verdict, never a deterministic one.
  const grader = { tier: graderTier, model: typeof res.model === "string" && res.model.trim() !== "" ? res.model : null };

  // 5. Independence check (fail-closed)
  if (res.sessionID === input.producerSessionID || !res.sessionID) {
    return withRetryNotice({
      pass: false,
      method: "checker",
      reasons: [
        "grader session is not independent of the producer (producer=grader); refusing to accept",
      ],
      // The producer judged itself: its model is the producer's, so the outcome signals give this verdict no mass.
      grader: { tier: graderTier, model: null },
    });
  }

  // 6. Parse verdict
  const parsed = parseGraderVerdict(res.text);
  if (parsed === null) {
    return withRetryNotice({
      pass: false,
      method: "checker",
      reasons: [
        "could not parse grader verdict; defaulting to FAIL",
        graderText(res.text.slice(0, 300)),
      ],
      grader,
    });
  }

  // 7. Return verdict. Criteria omitted from grading (§2.9 E8) make a pass
  // unverifiable with a caveat: what was not graded is not verified.
  const partial = omitted > 0;
  return withRetryNotice({
    pass: parsed.pass === true && !partial,
    outcome: parsed.pass ? (partial ? "unverifiable" : "pass") : "fail",
    method: "checker",
    reasons: graderReasons(parsed.reasons),
    evidence: scrubText("grader=" + graderTier),
    ...(partial ? { caveats: [omittedNote(omitted)] } : {}),
    grader,
  });
}
