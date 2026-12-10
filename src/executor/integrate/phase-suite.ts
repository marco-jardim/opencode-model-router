/**
 * Phase suite runner (plan 3.2.4, memo 3.2.1 §4.4, M21-M27).
 */
import * as nodePath from "node:path";
import {
  CHECK_TRIES, PREEMPT_BUDGET,
  type BackgroundRuns, type CheckErrorReason, type PreemptBudget, type CheckResult, type CommandRunRequest, type CommandRunResult, type IntegrateGit,
  type IntegrationChecks, type Logger, type NameStatus, type ResolvedCommand, type RunResolver,
} from "./checks";
import {
  bisectRanges, orderRanges,
  type ProbeVerdict, type RangeBisectResult, type TaskRange,
} from "./bisect";
import type {
  LandCheckRequest, LandCheckVerdict, PhaseSuiteRunner, RevertRequest, RevertVerdict, StepDetail, StepJournal, SuiteResolution,
  SuiteRunRequest, SuiteScope, SuiteVerdict,
} from "./queue";
import { COMMIT_SUBJECT_PATTERN, formatCommitMessage, type GitOps } from "../git";
import { executorServiceObservation } from "../observations";
import { ExecutorError, type Clock, type IntegrationStep, type LedgerV1, type PhaseId, type PlanId, type SlotPool, type TaskId } from "../types";

export interface PhaseSuiteDeps {
  checks: IntegrationChecks; igit: IntegrateGit; git: GitOps; pool: SlotPool;
  resolver: RunResolver; background: BackgroundRuns; clock: Clock; logger: Logger;
}

/**
 * M22: `reproduced` = original ids failing in at least one rerun; `flaky` = original ids minus `reproduced`.
 * Only the original ids count; ids that fail only in a rerun are ignored. Order follows `original`.
 */
export function classifyReruns(original: readonly string[], reruns: readonly [readonly string[], readonly string[]]):
  { reproduced: string[]; flaky: string[] } {
  const failed = new Set<string>([...reruns[0], ...reruns[1]]);
  const reproduced: string[] = [];
  const flaky: string[] = [];
  const seen = new Set<string>();
  for (const id of original) {
    if (seen.has(id)) continue;
    seen.add(id);
    (failed.has(id) ? reproduced : flaky).push(id);
  }
  return { reproduced, flaky };
}

// ---------------------------------------------------------------------------------------------------------------
// Step retries (M13a) and preemption (M12), shared by the suite run and the revert
// ---------------------------------------------------------------------------------------------------------------

type StepFailure = { reason: CheckErrorReason; message: string };
type Attempt<T> = { error: StepFailure; value?: undefined } | { error: null; value: T };
type Stepped<T> = { kind: "ok"; value: T } | { kind: "error"; reason: CheckErrorReason; message: string }
  | { kind: "interrupted"; by: "abort" | "dispose" };

/**
 * Who stopped the run, read from the journal signal's abort reason: `"dispose"` (or an `E_DISPOSED` ExecutorError)
 * is dispose, anything else (`"abort"`, the default AbortError) is abort. The queue aborts with the matching reason.
 */
export function interruptedBy(j: Pick<StepJournal, "signal">): "abort" | "dispose" {
  const r: unknown = j.signal.reason;
  return r === "dispose" || (r instanceof ExecutorError && r.code === "E_DISPOSED") ? "dispose" : "abort";
}

/**
 * The `unattributed` reason of a failure the phase base cannot split by ids (QA-3.2-1): the suite's failure names no
 * id, or the base run's output names none. Distinct from `no-base` (the phase has no base at all).
 */
const BASE_UNPARSED: Extract<SuiteVerdict, { kind: "unattributed" }>["reason"] = "base-unparsed";

function clip(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "\u2026";
}

/**
 * #288 D13/D14: the waits before the second and the third try of a step refused for a transient reason (a slot that
 * could not be prepared, a spawn failure, a lost verification slot). Retrying at once repeated the same refusal.
 */
export const STEP_BACKOFF_MS: readonly number[] = [2000, 10_000];
const TRANSIENT: ReadonlySet<CheckErrorReason> = new Set<CheckErrorReason>(["prepare", "spawn", "slot-lost"]);

/** Waits `ms` on the clock; resolves early, with the timer cleared, when `signal` aborts. */
type Backoff = (ms: number, signal: AbortSignal) => Promise<void>;

function clockBackoff(clock: Clock): Backoff {
  return (ms, signal) => new Promise<void>(resolve => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clock.clearTimer(timer);
      resolve();
    };
    const timer = clock.setTimer(ms, () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs `op` while `step` is open. A preempted attempt closes the step as refused and reopens it with the same
 * detail (it does not use the try budget, M38). Any other error does the same, at most CHECK_TRIES times; after
 * that no step is left open. A transient refusal (prepare, spawn, slot-lost) waits STEP_BACKOFF_MS before the step
 * reopens. A timeout (#288 D8) is not retried: the step closes refused and the error returns at once. An interrupted
 * run leaves the step open and journals nothing more, except an abort during a backoff: the refused step stays closed.
 */
async function stepped<T>(j: StepJournal, step: IntegrationStep, detail: StepDetail, op: () => Promise<Attempt<T>>,
  backoff: Backoff): Promise<Stepped<T>> {
  let tries = 0;
  let preempts = 0;
  for (;;) {
    if (j.signal.aborted) return { kind: "interrupted", by: interruptedBy(j) };
    const r = await op();
    if (r.error === null) return { kind: "ok", value: r.value };
    const e = r.error;
    if (j.signal.aborted || e.reason === "interrupted") return { kind: "interrupted", by: interruptedBy(j) };
    if (e.reason === "preempted") {
      preempts++;
      await j.end("refused", { v: 1, reason: "preempted", n: preempts });
      await j.start(step, detail);
      continue;
    }
    tries++;
    await j.end("refused", { v: 1, reason: e.reason, message: clip(e.message, 1000) });
    if (e.reason === "timeout" || tries >= CHECK_TRIES) return { kind: "error", reason: e.reason, message: e.message };
    if (TRANSIENT.has(e.reason)) {
      await backoff(STEP_BACKOFF_MS[Math.min(tries, STEP_BACKOFF_MS.length) - 1] ?? 0, j.signal);
      if (j.signal.aborted) return { kind: "interrupted", by: interruptedBy(j) };
    }
    await j.start(step, detail);
  }
}

/** Raised inside the bisect probe to unwind `bisectRanges` when a probe cannot supply comparable evidence. */
class ProbeStop extends Error {
  override readonly name = "ProbeStop" as const;
  constructor(readonly outcome: Exclude<Stepped<CommandRunResult>, { kind: "ok" }> | Extract<SuiteVerdict, { kind: "unattributed" }>) {
    super("bisect probe stopped");
  }
}

/**
 * The test file of a suite failing id, as `runCommands` reports it for a full run (`observeFull`: the id's file part,
 * before the first " > " or "::", resolved against the slot).
 */
export function fileOfSuiteId(slotPath: string, id: string): string {
  const cuts = [id.indexOf(" > "), id.indexOf("::")].filter(n => n >= 0);
  return nodePath.resolve(slotPath, cuts.length === 0 ? id : id.slice(0, Math.min(...cuts)));
}

/** Failure ids of a run for classification: an unparsed failure counts as every id of `original`. */
function failedIdsOf(r: CommandRunResult, original: readonly string[]): string[] {
  if (r.verdict !== "fail") return [];
  // Fail closed: a failing rerun that names none of the original ids (other ids, another id form) clears none of them.
  return r.idsUnparsed || !r.ids.some(id => original.includes(id)) ? [...original] : r.ids;
}

async function runSuite(d: PhaseSuiteDeps, req: SuiteRunRequest, j: StepJournal): Promise<SuiteVerdict> {
  const observation = executorServiceObservation(d.clock, req.planId, () => ({ planId: req.planId,
    phaseId: req.phaseId, entryId: j.entry.id, taskId: null, attempt: null, taskIds: j.entry.taskIds,
    component: "phase-suite", candidate: req.commit }));
  const scope = req.scope;
  const startDetail: StepDetail = { v: 1, commit: req.commit, base: req.base, commands: req.commands.map(c => ({ label: c.label, ref: c.ref })),
    ...(scope === undefined ? {} : suiteScopeDetail(scope)) };
  // The suite's own mode: the tests the phase's changes affect, or all of them. Reruns and probes narrow it to failing files
  // where they can; the runs that cannot (no ids to name files by) repeat this mode, never a wider one.
  const suiteMode: CommandRunRequest["mode"] = scope?.kind === "affected" ? { affected: scope.changes } : "full";
  // QA-3.2-8 (M38): one preemption budget for the whole suite entry, shared by every run below. Once spent, the
  // entry's runs register with nothing left, so a foreground check waits instead of preempting again.
  const preempt: PreemptBudget = { left: PREEMPT_BUDGET };
  const backoff = clockBackoff(d.clock);
  const exec = async (commit: string, mode: CommandRunRequest["mode"], requireRun = false): Promise<Attempt<CommandRunResult>> => {
    await j.assertWriteCwd(req.slot.path, "slot");
    const r = await d.checks.runCommands({
      slot: req.slot, commit, commands: req.commands, mode, priority: "background", signal: j.signal, prepare: true, preempt, requireRun,
      ...(observation === undefined ? {} : { observation }),
    });
    if (r.verdict === "error") return { error: r.error ?? { reason: "spawn", message: "the run failed without a reason" } };
    return { error: null, value: r };
  };
  const memoStep = async (tasks: readonly TaskId[]): Promise<void> => {
    await j.start("bisect", { v: 1, base: req.base ?? req.commit, candidate: req.commit, tasks: [...tasks], probe: "memo" });
  };

  // 1. The first run (the whole suite, or the affected tests); the phase-suite step is already open (the queue journaled it
  // with the entry).
  const first = await stepped(j, "phase-suite", startDetail, () => exec(req.commit, suiteMode), backoff);
  if (first.kind !== "ok") return first;
  const full = first.value;
  // An affected run that could not scope a command (no test mapping) ran it in full: its closing detail says so.
  const ran = scope?.kind === "affected" ? ranScopeDetail(full) : {};
  if (full.verdict === "pass") return { kind: "passed", ...(ran.scope === undefined ? {} : { scope: ran.scope }) };
  // The full run names its failing ids from the output (QA-3.2-1). ids = [] only when the failure cannot be
  // attributed to ids (collection error, an incomplete inventory): then reruns and probes run the full
  // commands (M22), and a base that fails too pauses the phase (unattributed, fail closed).
  const attributable = !full.idsUnparsed && full.ids.length > 0 && full.files.length > 0;
  const ids = attributable ? full.ids : [];
  const files = attributable ? full.files : [];
  const mode: CommandRunRequest["mode"] = attributable ? { rerun: files } : suiteMode;
  await j.end("failed", { v: 1, files: full.files, idsUnparsed: full.idsUnparsed, durationMs: full.durationMs, output: full.output, ...ran }, ids);

  // 2. Two reruns at the suite commit. QA-3.2-22: they must run the failing files there; a rerun that ran nothing
  // is a failure (unparsed), never a pass.
  const rerunFailed: string[][] = [];
  let anyRerunFailed = false;
  // NEW-1: the original ids a file-scoped rerun at the suite commit failed WITH (a parsed failure naming them). Only
  // these make the suite commit a known failure for a file-scoped bisect.
  const fileSeen = new Set<string>();
  let reproduced: string[] = [];
  for (const n of [1, 2] as const) {
    const detail: StepDetail = { v: 1, n, files };
    await j.start("suite-rerun", detail);
    const s = await stepped(j, "suite-rerun", detail, () => exec(req.commit, mode, true), backoff);
    if (s.kind !== "ok") return s;
    rerunFailed.push(failedIdsOf(s.value, ids));
    if (s.value.verdict === "fail") anyRerunFailed = true;
    // A requested file rerun may execute full commands; even parsed failures then prove no file isolation.
    if (attributable && s.value.scope === "rerun" && s.value.verdict === "fail" && !s.value.idsUnparsed) {
      for (const id of s.value.ids) if (ids.includes(id)) fileSeen.add(id);
    }
    if (n === 1) {
      await j.end(s.value.verdict === "fail" ? "failed" : "ok", { v: 1, durationMs: s.value.durationMs, output: s.value.output }, rerunFailed[0] ?? []);
      continue;
    }
    const classified = classifyReruns(ids, [rerunFailed[0] ?? [], rerunFailed[1] ?? []]);
    let last = s.value;
    reproduced = classified.reproduced;
    let cleared = classified.flaky;
    if (attributable && cleared.length > 0) {
      // QA-3.2-23, NEW-2: reruns of the failing files never clear an id alone. Whenever they cleared any, one run of
      // the full commands (in the same open step) checks them: an id it fails with is reproduced (by the full run
      // only, so it never seeds a file-scoped bisect), all of them when it fails naming none; the rest are flaky.
      const whole = await stepped(j, "suite-rerun", detail, () => exec(req.commit, suiteMode), backoff);
      if (whole.kind !== "ok") return whole;
      last = whole.value;
      const again = new Set(failedIdsOf(last, ids));
      reproduced = ids.filter(id => reproduced.includes(id) || again.has(id));
      cleared = cleared.filter(id => !again.has(id));
    }
    const flaky = attributable ? reproduced.length === 0 : !anyRerunFailed;
    if (flaky) return { kind: "flaky", ids: cleared }; // the second rerun stays open: the queue closes the entry with it
    // NEW-2: ids cleared next to a reproduced failure are reported (counter, and the ids in the step detail).
    if (cleared.length > 0) j.counter("integration.flaky", cleared.length, { where: "suite" });
    await j.end("failed", { v: 1, reproduced, ...(cleared.length > 0 ? { flaky: cleared } : {}), durationMs: last.durationMs, output: last.output }, reproduced);
  }

  // 3. The phase base (M23): failures that also fail there are pre-existing and not bisected. QA-3.2-23: the base runs
  // the full commands, so pre-existing rests on a complete inventory of the whole base run, not of the failing files.
  if (req.base === null) {
    await memoStep(req.ranges.map(r => r.taskId));
    return { kind: "unattributed", ids: reproduced, reason: "no-base" };
  }
  const base = req.base;
  const baseDetail: StepDetail = { v: 1, at: "base", commit: base, files };
  await j.start("suite-rerun", baseDetail);
  // A scoped suite never runs the whole suite at the base: the failing ids came from the scoped run, so the files that name them
  // answer whether they fail there (a file the base does not have maps to no test and passes). Without ids, the suite's own mode.
  const baseMode: CommandRunRequest["mode"] = scope?.kind === "affected" && attributable ? { rerun: files } : suiteMode;
  const atBase = await stepped(j, "suite-rerun", baseDetail, () => exec(base, baseMode), backoff);
  if (atBase.kind !== "ok") return atBase;
  const baseRun = atBase.value;
  // QA-3.2-1 (2): fail closed. When the base failure cannot be split by ids (the suite's failure has none, or the base
  // run's output names none), nothing can be shown pre-existing: the phase pauses (unattributed), it never passes.
  if (baseRun.verdict === "fail" && (!attributable || baseRun.idsUnparsed)) {
    await j.end("failed", { v: 1, durationMs: baseRun.durationMs, output: baseRun.output }, reproduced);
    await memoStep(req.ranges.map(r => r.taskId));
    return { kind: "unattributed", ids: reproduced, reason: BASE_UNPARSED };
  }
  const preexisting = new Set(baseRun.verdict === "fail" ? baseRun.ids : []);
  const regression = reproduced.filter(id => !preexisting.has(id));
  // Without ids (`!attributable`, the base passed) the regression is the whole failure: bisect with the full commands.
  if (attributable && regression.length === 0) return { kind: "pre-existing", ids: reproduced }; // the base step stays open
  await j.end(baseRun.verdict === "fail" ? "failed" : "ok", { v: 1, durationMs: baseRun.durationMs, output: baseRun.output }, baseRun.verdict === "fail" ? baseRun.ids : []);

  // NEW-1 (M22 "bisect using only regression.files"): the probe files are the files of the REGRESSION ids, minus the
  // files that already fail at the base (with QA-3.2-26 a failing probe fails whatever ids it names, so a pre-existing
  // failure in a probed file would fail every probe). The bisect seeds the suite commit as failing, so a file-scoped
  // bisect is sound only when a file-scoped rerun there failed WITH a regression id in those files. Otherwise the
  // probes run the full commands, which is sound only from a green base: the culprit then carries no files, so its
  // revert check runs the whole command. From a red base nothing can be isolated: unattributed, nobody blamed.
  const baseRed = baseRun.verdict === "fail";
  const baseFiles = new Set(baseRed ? baseRun.files : []);
  const regressionFiles = [...new Set(regression.map(id => fileOfSuiteId(req.slot.path, id)))];
  const mapped = attributable && regressionFiles.every(f => files.includes(f));
  const probeFiles = mapped ? regressionFiles.filter(f => !baseFiles.has(f)) : [];
  const fileScoped = regression.some(id => fileSeen.has(id) && probeFiles.includes(fileOfSuiteId(req.slot.path, id)));
  if (!fileScoped && baseRed) {
    await memoStep(req.ranges.map(r => r.taskId));
    return { kind: "unattributed", ids: regression, reason: "base-overlap" };
  }
  const probeMode: CommandRunRequest["mode"] = fileScoped ? { rerun: probeFiles } : suiteMode;

  // 4. Bisect over the phase's ranges, running only the regression.
  let ordered: TaskRange[];
  try {
    ordered = orderRanges(req.ranges, await d.igit.revList(req.slot.path, base, req.commit));
  } catch (e) {
    if (e instanceof Error && e.message.includes("is not in the phase chain")) {
      await memoStep(req.ranges.map(r => r.taskId));
      return { kind: "unattributed", ids: regression, reason: "outside" };
    }
    return { kind: "error", reason: "prepare", message: e instanceof Error ? e.message : String(e) };
  }
  const labels = new Map<string, { taskId: TaskId; probe: "to" | "from" }>();
  for (const r of ordered) {
    if (!labels.has(r.from)) labels.set(r.from, { taskId: r.taskId, probe: "from" });
    labels.set(r.to, { taskId: r.taskId, probe: "to" });
  }
  let probes = 0;
  const probe = async (commit: string): Promise<ProbeVerdict> => {
    const label = labels.get(commit) ?? { taskId: ordered[0]?.taskId ?? "", probe: "to" as const };
    const detail: StepDetail = { v: 1, candidate: commit, taskId: label.taskId, probe: label.probe };
    await j.start("bisect", detail);
    const s = await stepped(j, "bisect", detail, () => exec(commit, probeMode), backoff);
    if (s.kind !== "ok") throw new ProbeStop(s);
    probes++;
    // Historical runner/config changes can force a full fallback even after the suite commit genuinely scoped.
    // Do not compare that broader verdict with file-scoped seeds (especially a red base seeded as passing).
    if (fileScoped && s.value.scope !== "rerun") {
      await j.end("refused", { v: 1, reason: "full-command-fallback" });
      j.counter("integration.bisect.probes", probes, { kind: "suite" });
      await memoStep(ordered.map(r => r.taskId));
      throw new ProbeStop({ kind: "unattributed", ids: regression, reason: "base-overlap" });
    }
    // QA-3.2-26: fail closed. A failing probe fails, whichever ids it names: a run of the regression files that names
    // none of the regression ids (another id form, or another failure masking them) is no evidence of a pass.
    const failed = s.value.verdict === "fail";
    await j.end(failed ? "failed" : "ok", { v: 1, verdict: failed ? "fail" : "pass", probes }, failed ? regression : []);
    return failed ? "fail" : "pass";
  };
  let found: RangeBisectResult;
  try {
    found = await bisectRanges(ordered, req.commit, probe, new Map<string, ProbeVerdict>([[base, "pass"]]));
  } catch (e) {
    if (e instanceof ProbeStop) return e.outcome;
    throw e;
  }
  j.counter("integration.bisect.probes", probes, { kind: "suite" });
  await memoStep(ordered.map(r => r.taskId));
  if (found.kind === "outside") return { kind: "unattributed", ids: regression, reason: "outside" };
  // The revert's regression check runs the files the bisect ran (the regression's own files), or with full-command
  // probes no file at all, so it runs the whole command (NEW-1).
  return { kind: "culprit", range: found.range, ids: regression, files: fileScoped ? probeFiles : [] };
}

type BuiltRevert = { kind: "built"; head: string; reverted: string[] } | { kind: "conflict"; at: string; paths: string[] };

/**
 * M26: the revert of the culprit range is built in the `integration` slot at the current head, newest commit first,
 * then the integration checks run on it with the regression ids as extra (I1: nothing moves before they pass).
 * The runner never fast-forwards; the queue does that on `ok`. The `revert-build` step is open on entry.
 */
async function runRevert(d: PhaseSuiteDeps, req: RevertRequest, j: StepJournal): Promise<RevertVerdict> {
  const observation = executorServiceObservation(d.clock, req.planId, () => ({ planId: req.planId,
    phaseId: req.phaseId, entryId: j.entry.id, taskId: null, attempt: null, taskIds: j.entry.taskIds,
    component: "checks", candidate: req.head }));
  const cwd = req.slot.path;
  const { culprit } = req;
  const range = { taskId: culprit.taskId, from: culprit.from, to: culprit.to };
  const buildDetail: StepDetail = { v: 1, culprit: range, suiteCommit: req.suiteCommit, head: req.head, files: [...req.regression.files] };
  const backoff = clockBackoff(d.clock);
  const built = await stepped<BuiltRevert>(j, "revert-build", buildDetail, async () => {
    await j.assertWriteCwd(cwd, "integration");
    try {
      await d.checks.prepare(req.slot, req.head);
    } catch (e) {
      return { error: { reason: "prepare", message: e instanceof Error ? e.message : String(e) } };
    }
    try {
      const newestFirst = (await d.igit.revList(cwd, culprit.from, culprit.to)).reverse();
      if (newestFirst.length === 0) return { error: { reason: "prepare", message: `range ${culprit.from}..${culprit.to} holds no commit to revert` } };
      for (const sha of newestFirst) {
        const message = revertMessage(await d.igit.subject(cwd, sha), culprit.taskId, culprit.from, culprit.to, req.phaseId, req.planId);
        const r = await d.git.revert(cwd, sha, message);
        if (!r.ok) return { error: null, value: { kind: "conflict", at: sha, paths: [...r.conflicts] } };
      }
      return { error: null, value: { kind: "built", head: await d.git.revParse(cwd, "HEAD"), reverted: newestFirst } };
    } catch (e) {
      return { error: { reason: "spawn", message: e instanceof Error ? e.message : String(e) } };
    }
  }, backoff);
  if (built.kind !== "ok") return built;
  if (built.value.kind === "conflict") return { kind: "conflict", at: built.value.at, paths: built.value.paths };
  const { head: revertHead, reverted } = built.value;
  await j.end("ok", { v: 1, revertHead, reverted });

  const checkDetail: StepDetail = { v: 1, base: req.head, candidate: revertHead, extraFiles: [...req.regression.files] };
  await j.start("revert-checks", checkDetail, { candidate: revertHead });
  const checked = await stepped<CheckResult>(j, "revert-checks", checkDetail, async () => {
    const r = await d.checks.run({
      slot: req.slot, base: req.head, candidate: revertHead, priority: "foreground", signal: j.signal,
      extra: { ids: [...req.regression.ids], files: [...req.regression.files], commands: [...req.regression.commands] },
      ...(observation === undefined ? {} : { observation }),
    });
    return r.verdict === "error" ? { error: { reason: r.reason, message: r.message } } : { error: null, value: r };
  }, backoff);
  if (checked.kind !== "ok") return checked;
  const result = checked.value;
  // The revert-checks step stays open: the queue closes it (ok) or closes the entry with the failure.
  if (result.verdict === "fail") return { kind: "failed", ids: result.failingIds, files: result.failingFiles, output: result.output };
  return { kind: "ok", revertHead, reverted };
}

/** More changed files than this and the phase suite runs in full: the planner's search over them costs more than it saves. */
export const AFFECTED_MAX_FILES = 100;

/**
 * Files whose change reaches every test (dependencies, runner, compiler and fixture configuration): a phase that touched one
 * runs the full suite. Matched on the basename of a changed path.
 */
const SCOPE_BREAKERS = new RegExp("^(?:"
  + "package(?:-lock)?\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|pnpm-workspace\\.yaml|yarn\\.lock|bun\\.lockb?|\\.npmrc"
  + "|(?:ts|js)config(?:\\..+)?\\.json"
  + "|(?:vitest|vite|jest|babel|tsup|webpack|rollup)\\.(?:config|workspace|setup)\\..+|\\.babelrc(?:\\..+)?"
  + "|pyproject\\.toml|setup\\.(?:cfg|py)|tox\\.ini|pytest\\.ini|conftest\\.py|noxfile\\.py"
  + "|requirements[^/]*\\.txt|Pipfile(?:\\.lock)?|poetry\\.lock|uv\\.lock"
  + ")$", "i");

/** The scope of a phase whose changed files are `changes` (`git diff --name-status` of its base..candidate). */
export function scopeOfChanges(changes: readonly NameStatus[]): SuiteScope {
  if (changes.length === 0) return { kind: "full", reason: "the phase changed no file to scope the tests by" };
  if (changes.length > AFFECTED_MAX_FILES) return { kind: "full", reason: `${changes.length} files changed (more than ${AFFECTED_MAX_FILES})` };
  const config = changes.find(c => SCOPE_BREAKERS.test(c.path.slice(c.path.lastIndexOf("/") + 1)));
  if (config !== undefined) return { kind: "full", reason: `${config.path} changed (test or build configuration)` };
  return { kind: "affected", changes: [...changes] };
}

/** The fields of a phase-suite step detail that say how the suite is scoped (the board reads them). */
export function suiteScopeDetail(scope: SuiteScope): { scope: "affected" | "full"; changed?: number; scopeNote?: string } {
  return scope.kind === "affected" ? { scope: "affected", changed: scope.changes.length }
    : { scope: "full", ...(scope.reason === null ? {} : { scopeNote: clip(scope.reason, 300) }) };
}

/** The note of an affected run that ran a command in full at run time (its planner found no test mapping for it). */
export const NO_TEST_MAPPING = "no test mapping";

/** How an affected run really ran: `affected`, or `full` with the note when a command fell back to its full run. */
export function ranScopeDetail(r: Pick<CommandRunResult, "scope">): { scope?: "affected" | "full"; scopeNote?: string } {
  return r.scope === "affected" ? { scope: "affected" } : { scope: "full", scopeNote: NO_TEST_MAPPING };
}

async function scopeOf(d: PhaseSuiteDeps, cwd: string, base: string | null, commit: string): Promise<SuiteScope> {
  if (base === null) return { kind: "full", reason: "the phase has no recorded base to diff against" };
  try {
    return scopeOfChanges(await d.igit.diffNameStatus(cwd, base, commit));
  } catch (e) {
    return { kind: "full", reason: `the phase's changed files could not be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** The repository's own test commands at `commit` (M21); a selection that throws is refused. */
async function selectTests(d: PhaseSuiteDeps, cwd: string, label: string, commit: string):
  Promise<{ kind: "none" } | { kind: "runs"; commands: ResolvedCommand[] } | { kind: "refused"; reason: string; ref: null }> {
  try {
    const selection = await d.checks.select(cwd, commit);
    const commands = selection.tests.map(t => t.full);
    return commands.length === 0 ? { kind: "none" } : { kind: "runs", commands };
  } catch (e) {
    return { kind: "refused", reason: `${label} suite selection failed: ${e instanceof Error ? e.message : String(e)}`, ref: null };
  }
}

/**
 * M21: discovery reads `commit` through git; inherited router plans are re-resolved by checks after slot preparation.
 * `auto` and `full` select the repository's tests; with `base` (the phase base, or null) a `runs` result carries the scope:
 * `auto` runs the tests the phase's changed files affect, `full` and an unscopable phase run the whole suite.
 * A configured list is the user's own command and always runs as given.
 */
async function resolveSuite(d: PhaseSuiteDeps, ledger: Readonly<LedgerV1>, phaseId: PhaseId, commit: string,
  base?: string | null): Promise<SuiteResolution> {
  const setting = ledger.config.phaseSuite;
  if (setting === "off") return { kind: "off" };
  const cwd = ledger.integration.worktree;
  if (setting === "auto" || setting === "full") {
    const selected = await selectTests(d, cwd, `phase ${phaseId}`, commit);
    if (selected.kind !== "runs" || base === undefined) return selected;
    return { ...selected, scope: setting === "full" ? { kind: "full", reason: null } : await scopeOf(d, cwd, base, commit) };
  }
  if (setting.length === 0) return { kind: "none" };
  const commands: ResolvedCommand[] = [];
  for (const ref of setting) {
    let r: Awaited<ReturnType<RunResolver["resolve"]>>;
    try {
      r = await d.resolver.resolve(ref, cwd);
    } catch (e) {
      return { kind: "refused", reason: e instanceof Error ? e.message : String(e), ref };
    }
    if (!r.ok) return { kind: "refused", reason: r.reason, ref };
    commands.push(r.command);
  }
  return { kind: "runs", commands };
}

/**
 * The whole suite once at `req.commit`, before the plan's final integration lands: the phase gates ran only the tests their
 * changes affect. One run: a failure is reported with its ids, a timeout (or any other error) ends it at once, as for a phase
 * suite (#288); only a preemption by a foreground check runs again (the shared budget bounds it).
 */
async function landCheck(d: PhaseSuiteDeps, req: LandCheckRequest): Promise<LandCheckVerdict> {
  const selected = await selectTests(d, req.ledger.integration.worktree, "land", req.commit);
  if (selected.kind === "none") return { kind: "passed" };
  if (selected.kind === "refused") return { kind: "error", reason: "resolve", message: selected.reason };
  const preempt: PreemptBudget = { left: PREEMPT_BUDGET };
  for (;;) {
    if (req.signal.aborted) return { kind: "interrupted", by: interruptedBy(req) };
    const r = await d.checks.runCommands({
      slot: req.slot, commit: req.commit, commands: selected.commands, mode: "full", priority: "background", signal: req.signal,
      prepare: true, preempt,
    });
    if (r.verdict === "pass") return { kind: "passed" };
    if (r.verdict === "fail") return { kind: "failed", ids: r.ids, output: r.output };
    const e = r.error ?? { reason: "spawn" as const, message: "the run failed without a reason" };
    if (req.signal.aborted || e.reason === "interrupted") return { kind: "interrupted", by: interruptedBy(req) };
    if (e.reason !== "preempted") return { kind: "error", reason: e.reason, message: e.message };
  }
}

export function createPhaseSuiteRunner(d: PhaseSuiteDeps): PhaseSuiteRunner {
  return {
    resolve: (ledger, phaseId, commit, base) => resolveSuite(d, ledger, phaseId, commit, base),
    run: (req, j) => runSuite(d, req, j),
    landCheck: req => landCheck(d, req),
    revert: (req, j) => runRevert(d, req, j),
    preemptBackground: () => d.background.preemptOne(),
  };
}

/**
 * Revert commit message (M26). `GitOps.revert` accepts only a one-line `COMMIT_SUBJECT_PATTERN` subject (no body), so the
 * message is `revert(<phase>): <taskId> <from>..<to> "<subject>" [<planId>:<taskId>]` via `formatCommitMessage` (the
 * title is cut at 72 characters). `planId` defaults to the `[plan:task]` suffix of the reverted subject.
 */
export function revertMessage(subject: string, taskId: TaskId, from: string, to: string, phaseId: PhaseId, planId?: PlanId): string {
  const plan = planId ?? COMMIT_SUBJECT_PATTERN.exec(subject)?.[4];
  if (plan === undefined) {
    throw new ExecutorError("E_INVALID_INPUT", "revert message needs the plan id", { subject: subject.slice(0, 200) });
  }
  const scope = /^[\w.-]+$/.test(phaseId) ? phaseId : "phase";
  const title = `${taskId} ${from.slice(0, 7)}..${to.slice(0, 7)} "${subject.replace(/ \[[^\]]*\]$/, "")}"`;
  return formatCommitMessage({ type: "revert", scope, title, planId: plan, taskId });
}
