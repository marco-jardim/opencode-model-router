/** CPX Phase 0.1 (tasks 0.1.2, 0.1.6): OpenCode v2 host-contract smoke: observation + decided-branch assertions for C1-C16, O1-O6 and O16.
 *
 *   RUN_OC_SMOKE_CPX=1 OPENCODE_V2_BIN=<abs path to opencode 2> npm run smoke:cpx
 *
 * Gate: RUN_OC_SMOKE_CPX=1. Unset: every test of the file is skipped. Set without OPENCODE_V2_BIN: one test fails hard (`Set OPENCODE_V2_BIN ...`)
 * and the contract scenarios stay skipped (the harness would otherwise fall back to whatever `opencode` is on PATH, possibly a v1).
 *
 * Observation mode: each scenario drives the REAL host (RoutingHost + keyless scripted provider behind a CpxFront) with the test-only probe
 * plugin (test/smoke/probe/cpx-probe-plugin.js) loaded through HostOptions.extraPlugins, records what the host did, writes
 * `<OBS_DIR>/C<n>.json` BEFORE asserting (also when the scenario throws: `scenarioError`), then asserts the DECIDED branch of ADR 0007
 * ("Host contracts: branch taken") through the `DECISIONS` table at the end of the file: every check is `<contract>/<decision id>` with a
 * message saying what to reopen, all failed checks of a contract are reported together, and the results are in the file's `checks`.
 * Besides C1-C16 the file closes ADR open observations O1-O6: C7 pins the child's final text path (O1), C10 records the 529 error type
 * (O2), C14 launches 8 retained children (O3), C13 / C14b interrupt an ACTIVE root (O4), C15 completes a compaction (O5) and the O6
 * scenario posts `session.synthetic` with `resume`. A host upgrade that changes a decided behaviour fails `npm run smoke:cpx`.
 *
 * Router turn-state tail: the router stays at its defaults here (routing.background included). Since Phase 2.1 it appends its
 * `<router-state>` tail (src/compat/turn-state.ts `placeTurnState`, "in-flight" provider in src/compat/v2-hooks.ts) as the LAST wire
 * message of a root with background children in flight. Wire helpers that mean "the caller's last message" (`lastIsToolResult`,
 * `toolResultIds`, `toolResultText`, the root match of `Gates`) therefore read `lastRealMessage`, which skips that tail, like the
 * scripted provider does (helpers/routing-host.ts `isStateTail`). Reading the literal last message held nothing in C3 (slow request) and
 * C13 O4a (busy root turn).
 *
 * Probe wiring: RoutingHost builds the host env from an allowlist, so CPX_PROBE_* cannot travel from the test process. The generated
 * `server.mjs` of the wrapper directory starts with `process.env.CPX_PROBE_* = ...` lines (the host loads native plugins in-process; only
 * `node:` modules are imported, so the assignments run before the probe reads its env), followed by the unchanged probe source. One host
 * per scenario, so the config is fixed per host (it also survives `RoutingHost.restart()`).
 * C16 uses probe mode `spawn-hold`: CPX_PROBE_SPAWN_DIR=<project>/.cpx-c16, CPX_PROBE_NODE=<real node executable>,
 * CPX_PROBE_NPM_CLI=<npm-cli.js>, CPX_PROBE_HOLD=<absolute test/smoke/probe/cpx-hold.cjs> (and CPX_PROBE_TOOL_URL for the schema).
 * Two executing probe tools and a host shell hold silent heartbeat leaves across a server-pid-only kill/relaunch. Stored OPEN
 * tool calls are asserted twice with the product's historyToolInFlight; descendant process fate is O16 evidence, NOT a host contract.
 *
 * Output: OBS_DIR = `<OMR_CPX_PROBE_DIR | OMR_SMOKE_REAL_TMPDIR | os.tmpdir()>/omr-cpx-probe`. The smoke globalSetup (test/setup/smoke-tmp-guard.ts)
 * points TEMP at a per-run directory it deletes at the end, so the REAL temp directory it recorded is used (same as role-spikes). Every run
 * writes into its own directory RUN_DIR = `<OBS_DIR>/<runId>/` (runs never overwrite each other): one probe JSON-lines file per host
 * (`<RUN_DIR>/<tag>-<runId>.probe.jsonl`) and one summary per contract (`<RUN_DIR>/C<n>.json`). To find the latest run without knowing the
 * run id: `<OBS_DIR>/latest.json` = `{ runId, runDir }` (the run dir of the most recent contract written) and `<OBS_DIR>/latest/C<n>.json` is
 * a copy of the most recent summary of each contract. The paths are also written into every C<n>.json (`obsDir`, `runDir`, `vitestTmpdir`).
 */
import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { historyToolInFlight } from "../../src/compat/v2-hooks";
import { psCwd } from "../helpers/ps-cwd";
import { removeDirWhenReleased } from "../helpers/remove-dir";
import { c16StoredTool, parseC16Processes, type C16Process } from "./helpers/cpx-c16";
import type { CpxFront, CpxRequest, FaultKind, UsageLimitVariant } from "./helpers/cpx-scripted-provider";
import {
  RoutingHost, ROOT, agentWithoutModel, arr, clip, delay, obj, redact, ref, scriptLine, stopAllHosts, str, waitFor, type Dispatched, type HostOptions, type Obj,
} from "./helpers/routing-host";

const RUN = process.env.RUN_OC_SMOKE_CPX === "1";
const BIN = process.env.OPENCODE_V2_BIN;
const d = RUN && BIN ? describe : describe.skip;
const PROBE_SOURCE = path.join(ROOT, "test", "smoke", "probe", "cpx-probe-plugin.js");
const RUN_ID = randomUUID().slice(0, 8);
const CHILD = "cpx-child";
const SONNET = "anthropic/claude-sonnet-5-5";
/** Completion envelope of a background child as the host writes it; the probe uses the same pattern. Two shapes (the router matches both, src/compat/child-report.ts):
 *  OpenCode 2.0.x `<subagent sessionID="..." state="...">`; OpenCode 2.3+ (observed on 2.4.6, stored as a `synthetic` message with metadata.source=subagent)
 *  `<background-result kind="subagent" sessionID="..." state="..." description="...">`. The 2.3+ acknowledgement text names `<background-result kind="subagent">` without a
 *  sessionID attribute, so it never matches. */
const ENVELOPE = /<subagent\s+sessionID=|<background-result\s+kind=\\?"subagent\\?"\s+sessionID=/;
/** Text the probe's `rewrite-completion` mode puts in place of the envelope. */
const PLACEHOLDER = "held \u2014 verdict pending (probe)";
const MARKER = /CPX_TAIL_MARKER/;
const CHILD_ENDED = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);
/** Verification off, so the router does not rewrite `background: true` into a foreground call (role-spikes S6B); engine shadow as everywhere. */
const BASE: HostOptions = { routing: { engine: "shadow" }, overrides: { enforcement: { mode: "off" } }, hostConfig: { agents: { [CHILD]: agentWithoutModel() } } };

type ProbeMode = "rewrite-completion" | "append-tail-system" | "append-tail-user" | "append-tail-newest" | "cache-hint-1h" | "cache-hint-1h-message" | "cache-hint-1h-all" | "append-tail-user+hint-last-real" | "filter-grep" | "mutate-subagent-prompt" | "rewrite-compaction" | "retained-launch" | "rewrite-completion+compaction" | "retry-observe" | "retry-stop" | "plugin-session-api" | "spawn-hold";
/** One probe JSON line: `{ t, kind, ...fields }` (see cpx-probe-plugin.js). */
interface ProbeLine extends Obj { t: number; kind: string }

if (RUN && !BIN) {
  it("requires OPENCODE_V2_BIN", () => {
    throw new Error("Set OPENCODE_V2_BIN to the absolute path of the OpenCode v2 executable (RUN_OC_SMOKE_CPX=1 is set)");
  });
}

// ----------------------------------------------------------------------- scaffolding ----
const scratch: string[] = [];
afterAll(async () => {
  // Every cleanup step is attempted even when an earlier one fails; the collected errors are rethrown at the end.
  const errors: string[] = [];
  const attempt = async (label: string, step: () => Promise<unknown>): Promise<void> => {
    try { await step(); } catch (error) { errors.push(`${label}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`); }
  };
  await attempt("stopAllHosts", stopAllHosts);
  for (const dir of scratch.splice(0)) await attempt(`remove ${dir}`, () => removeDirWhenReleased(dir));
  if (errors.length > 0) throw new Error(`cpx-host-contract cleanup failed (${errors.length}):\n${errors.join("\n")}`);
}, 120_000);

/** Base directory of the observations (see the file header): `<...>/omr-cpx-probe`. */
const obsBaseDir = (): string => path.join(process.env.OMR_CPX_PROBE_DIR || process.env.OMR_SMOKE_REAL_TMPDIR || tmpdir(), "omr-cpx-probe");
/** QA-0.1-29: at the start of a run (first use of {@link obsDir}) only the newest KEEP_RUN_DIRS earlier run directories of OBS_DIR (by mtime) are kept. Only directories named like a run id
 *  (8 hex characters) are candidates, so `latest` and any foreign directory are never touched. What was removed / kept / failed is written into every contract file (`prunedRunDirs`). */
const KEEP_RUN_DIRS = 5;
const pruneResult: { removed: string[]; kept: string[]; errors: string[] } = { removed: [], kept: [], errors: [] };
let pruning: Promise<void> | undefined;
function pruneOldRuns(): Promise<void> {
  if (pruning === undefined) {
    pruning = (async () => {
      const base = obsBaseDir();
      if (!existsSync(base)) return;
      const entries = await readdir(base, { withFileTypes: true });
      const runs = await Promise.all(entries.filter(e => e.isDirectory() && e.name !== "latest" && e.name !== RUN_ID && /^[0-9a-f]{8}$/.test(e.name))
        .map(async e => ({ name: e.name, mtimeMs: (await stat(path.join(base, e.name))).mtimeMs })));
      runs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      pruneResult.kept.push(...runs.slice(0, KEEP_RUN_DIRS).map(r => r.name));
      for (const run of runs.slice(KEEP_RUN_DIRS)) {
        try { await rm(path.join(base, run.name), { recursive: true, force: true, maxRetries: 3 }); pruneResult.removed.push(run.name); } catch (error) { pruneResult.errors.push(`${run.name}: ${String(error)}`); }
      }
    })();
  }
  return pruning;
}
/** Directory of THIS run's observations: `<OBS_DIR>/<runId>/`; created on first use. */
async function obsDir(): Promise<string> {
  await pruneOldRuns();
  const dir = path.join(obsBaseDir(), RUN_ID);
  await mkdir(dir, { recursive: true });
  return dir;
}

/** `OPENCODE_V2_BIN --version`: the scenario's host version record. Never throws (a spawn failure is recorded as text, so the observation is still written). */
function hostVersion(): string {
  const result = spawnSync(BIN ?? "", ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  const stdout = String(result.stdout ?? "").trim();
  const stderr = String(result.stderr ?? "").trim();
  const spawnError = result.error ? `spawn error: ${result.error.message}` : "";
  return [stdout, stderr ? `(stderr: ${stderr})` : "", spawnError ? `(${spawnError})` : ""].filter(Boolean).join(" ");
}

/** The probe wrapped for loading by path: `<tmp>/cpx-probe/{package.json,server.mjs}`; server.mjs = `process.env` assignments + the probe source. */
async function writeProbePlugin(out: string, mode: ProbeMode | undefined, extraEnv: Readonly<Record<string, string>> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omr-cpx-probe-plugin-"));
  scratch.push(dir);
  const plugin = path.join(dir, "cpx-probe");
  await mkdir(plugin, { recursive: true });
  await writeFile(path.join(plugin, "package.json"), JSON.stringify({ name: "cpx-probe", type: "module", exports: { ".": "./server.mjs", "./server": "./server.mjs" } }));
  await writeProbeServer(plugin, out, mode, extraEnv);
  return plugin;
}
/** Same pattern as `CREDENTIAL_NAME` in test/smoke/helpers/routing-host.ts (not exported there): env names the harness treats as credentials. Keep in sync. */
const CREDENTIAL_NAME = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ANTHROPIC|OPENAI|COPILOT|GITHUB|^GH_|GEMINI|GOOGLE|AZURE|AWS_)/i;
/** (Re)writes `server.mjs` of a wrapped probe: the env preamble, then the unchanged probe source. Refuses (throws) an extra env key that looks like a credential. */
async function writeProbeServer(plugin: string, out: string, mode: ProbeMode | undefined, extraEnv: Readonly<Record<string, string>>): Promise<void> {
  const credentialLike = Object.keys(extraEnv).filter(name => CREDENTIAL_NAME.test(name));
  if (credentialLike.length > 0) throw new Error(`refusing to write credential-like env key(s) into the generated probe server.mjs: ${credentialLike.join(", ")}`);
  const env: Record<string, string> = { CPX_PROBE_OUT: out, ...(mode ? { CPX_PROBE_MODE: mode } : {}), ...extraEnv };
  const header = Object.entries(env).map(([name, value]) => `process.env.${name} = ${JSON.stringify(value)};`).join("\n");
  await writeFile(path.join(plugin, "server.mjs"), `${header}\n${await readFile(PROBE_SOURCE, "utf8")}`);
}
/** Probe env that needs the host's project directory (known only once the host root exists): resolved in `HostOptions.prepare`, before the host process starts. */
type ProbeEnv = Readonly<Record<string, string>> | ((project: string) => Readonly<Record<string, string>>);

/** Reads a probe JSON-lines file (missing: no lines). A torn last line (write in flight) is skipped; any other error propagates. */
async function probeLines(file: string): Promise<ProbeLine[]> {
  if (!existsSync(file)) return [];
  const lines: ProbeLine[] = [];
  for (const text of (await readFile(file, "utf8")).split(/\r?\n/).filter(Boolean)) {
    try { lines.push(JSON.parse(text) as ProbeLine); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return lines;
}

/** Polls the probe file until `predicate` returns a value; throws on timeout (event-driven wait on the probe's own lines, no fixed sleeps). */
async function waitForProbe<T>(file: string, label: string, predicate: (lines: ProbeLine[]) => T | undefined, timeoutMs: number): Promise<T> {
  return waitFor(label, async () => predicate(await probeLines(file)), timeoutMs, 100);
}

/** Why a wait that did not get its value ended: `timeout` (the whole budget ran out) or `stopped` (a terminal / contradictory state was seen, so the wait ended at once). */
interface WaitNote { label: string; outcome: "timeout" | "stopped"; reason: string; waitedMs: number; lastState: unknown }
/** Notes of the waits that did not succeed in the running contract; written into the contract file (`observed.waits`) by {@link observeContract}. */
const waitNotes: WaitNote[] = [];
interface WaitOptions {
  /** A reason the wait can no longer succeed (a terminal or contradictory state: a child ended with an unexpected state, a session / provider error). The wait ends at once and answers `undefined`. */
  stop?: () => Promise<string | undefined> | string | undefined;
  /** The last observed state of what is waited for; named in the note of a wait that timed out or was stopped. */
  state?: () => Promise<unknown> | unknown;
}
const STOPPED: unique symbol = Symbol("stopped");
/** `waitFor` that answers `undefined` on timeout or when `options.stop` names a reason (observation mode: "it did not happen" is a result); any other error propagates.
 *  Every unsuccessful wait is logged at once and recorded in {@link waitNotes} with its label, the reason and the last observed state. */
async function tryWait<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs: number, options: WaitOptions = {}): Promise<T | undefined> {
  const startedAt = Date.now();
  let stopReason = "";
  const note = async (outcome: WaitNote["outcome"], reason: string): Promise<void> => {
    let lastState: unknown;
    try { lastState = clip(await options.state?.(), 600); } catch (error) { lastState = `state unreadable: ${String(error)}`; }
    waitNotes.push({ label, outcome, reason, waitedMs: Date.now() - startedAt, lastState });
    console.log(`[cpx-host-contract] wait for ${label} ${outcome === "stopped" ? "stopped" : "timed out"} after ${Date.now() - startedAt} ms: ${reason}; last state: ${json(lastState).slice(0, 400)}`);
  };
  try {
    const value = await waitFor<T | typeof STOPPED>(label, async () => {
      const found = await probe();
      if (found !== undefined) return found;
      const reason = await options.stop?.();
      if (reason === undefined) return undefined;
      stopReason = reason;
      return STOPPED;
    }, timeoutMs, 100);
    if (value !== STOPPED) return value;
    await note("stopped", stopReason);
    return undefined;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Timed out waiting for")) { await note("timeout", `no value within ${timeoutMs} ms`); return undefined; }
    throw error;
  }
}
/** Stop reasons shared by the waits on a host's children: a probe-plugin error, a scripted-provider error or an error inside the CPX front never heals by waiting. */
async function hostFault(s: Scenario): Promise<string | undefined> {
  const probeError = (await probeLines(s.probeFile)).find(l => l.kind === "probe-error");
  if (probeError) return `probe error: ${json(clip(probeError, 300))}`;
  if (s.host.provider.errors.length > 0) return `scripted provider error: ${s.host.provider.errors[0]?.slice(0, 300)}`;
  const front = s.host.front;
  if (front && front.frontErrors.length > 0) return `front error: ${front.frontErrors[0]?.slice(0, 300)}`;
  return undefined;
}
/** Stop reason of the waits on a compaction: a compaction record of `session` that failed or carries an error never reaches `completed`; else the host-fault reasons. */
async function compactionFault(s: Scenario, session: string): Promise<string | undefined> {
  const records = (await s.host.client.session.context({ sessionID: session })).filter(m => m.type === "compaction");
  const bad = records.find(m => m.error !== undefined || m.status === "failed");
  return bad ? `compaction record failed: ${json(clip({ status: bad.status, error: bad.error }, 300))}` : await hostFault(s);
}
/** State of the compaction waits: the statuses of the session's compaction records and the probe's compaction lines so far. */
async function compactionState(s: Scenario, session: string): Promise<unknown> {
  return { records: (await s.host.client.session.context({ sessionID: session })).filter(m => m.type === "compaction").map(m => str(m.status) ?? null), probeCompactionLines: (await probeLines(s.probeFile)).filter(l => l.kind === "compaction" && l.sessionID === session).length };
}
/** The unexpected terminal event among `ids` (a child that ended with a kind other than `expected`), described; `undefined` when none. */
function unexpectedEnd(lines: readonly ProbeLine[], ids: readonly string[], expected: string, since = 0): string | undefined {
  for (const id of ids) {
    const end = lines.find(l => CHILD_ENDED.has(l.kind) && l.sessionID === id && l.t >= since);
    if (end && end.kind !== expected) return `child ${id} ended ${end.kind} (expected ${expected})${end.error ? `: ${json(end.error).slice(0, 200)}` : ""}`;
  }
  return undefined;
}
/** Waits for every child of `ids` to reach a terminal event; fails fast on the first child that ends with a kind other than `expected` or on a host fault. Answers the terminal lines, or `undefined`. */
function awaitChildrenEnd(s: Scenario, label: string, ids: readonly string[], expected: string, timeoutMs: number, since = 0): Promise<ProbeLine[] | undefined> {
  const ends = (lines: readonly ProbeLine[]): (ProbeLine | undefined)[] => ids.map(id => lines.find(l => CHILD_ENDED.has(l.kind) && l.sessionID === id && l.t >= since));
  return tryWait(label, async () => { const found = ends(await probeLines(s.probeFile)); return found.every(l => l !== undefined) ? found.filter((l): l is ProbeLine => l !== undefined) : undefined; }, timeoutMs, {
    stop: async () => unexpectedEnd(await probeLines(s.probeFile), ids, expected, since) ?? await hostFault(s),
    state: async () => ({ ended: ends(await probeLines(s.probeFile)).map((l, i) => ({ child: ids[i], kind: l?.kind ?? null })) }),
  });
}

/** Everything one contract records; written to `<OBS_DIR>/<id>.json` by {@link observeContract}. */
interface Observation { observed: Obj; relied: ProbeLine[]; hosts: Obj[]; checks: Check[] }
/** One decided-branch assertion (task 0.1.6): evaluated by {@link observeContract} AFTER the observation file is written. `id` = `C<n>/D<decision>`, `message` says what a failure means. */
interface Check { id: string; ok: boolean; message: string }
/** Registers a decided-branch assertion: `id` is `C<n>/<decision id>`; `message` states the contract that broke (what to reopen). */
function check(o: Observation, id: string, ok: boolean, message: string): void { o.checks.push({ id, ok, message }); }
interface Scenario { host: RoutingHost; probeFile: string; tag: string }

/** Starts one host (probe + CpxFront), runs `body`, records the probe summary of the host, ALWAYS stops the host. */
async function withHost(tag: string, mode: ProbeMode | undefined, o: Observation, body: (s: Scenario) => Promise<void>, options: HostOptions = BASE, probeEnv: ProbeEnv = {}): Promise<void> {
  const probeFile = path.join(await obsDir(), `${tag}-${RUN_ID}.probe.jsonl`);
  await writeFile(probeFile, "");
  const plugin = await writeProbePlugin(probeFile, mode, typeof probeEnv === "function" ? {} : probeEnv);
  const prepare: HostOptions["prepare"] = async dirs => {
    await options.prepare?.(dirs);
    if (typeof probeEnv === "function") await writeProbeServer(plugin, probeFile, mode, probeEnv(dirs.project));
  };
  const host = await RoutingHost.start(`cpx-${tag.toLowerCase()}`, { ...options, prepare, extraPlugins: [...(options.extraPlugins ?? []), plugin], provider: options.provider ?? {} });
  try {
    await waitForProbe(probeFile, `the cpx-probe plugin to load (${tag})`, lines => lines.find(l => l.kind === "loaded"), 30_000);
    await body({ host, probeFile, tag });
  } finally {
    const lines = await probeLines(probeFile);
    const kinds: Record<string, number> = {};
    for (const line of lines) kinds[line.kind] = (kinds[line.kind] ?? 0) + 1;
    const hostErrors = clip(host.errorLines(), 400);
    // QA-0.1-14: the teardown result is asserted (a leaked host process / port / scratch root would poison the next scenario) and recorded.
    let teardown: Obj;
    try { teardown = { ...(await host.stop()) }; } catch (error) { teardown = { stopError: error instanceof Error ? (error.stack ?? error.message) : String(error) }; }
    o.hosts.push({ tag, mode: mode ?? null, probeFile, probeLoaded: (kinds.loaded ?? 0) >= 1, probeKinds: kinds, probeErrors: clip(lines.filter(l => l.kind === "probe-error"), 800), hostErrors, teardown });
    check(o, `${tag.replace(/-.*$/, "")}/teardown`, teardown.stopError === undefined && teardown.rootRemoved === true && teardown.hostPortClosed === true, `${tag}: host.stop() must remove the scratch root and close the host port (rootRemoved=${String(teardown.rootRemoved)}, hostPortClosed=${String(teardown.hostPortClosed)}${teardown.stopError === undefined ? "" : `, stopError=${String(teardown.stopError).slice(0, 300)}`}); a leaked host or directory affects the next scenario`);
  }
}

/** Runs one contract: `body` fills the observation; the file is written BEFORE any assertion (and also when `body` throws), then
 * the only assertions of this phase: the file exists and the probe loaded in every host. */
async function observeContract(id: string, body: (o: Observation) => Promise<void>): Promise<void> {
  // A contract without a DECISIONS entry would pass silently: refuse to run it.
  const decide: ((o: Observation) => void) | undefined = Object.hasOwn(DECISIONS, id) ? DECISIONS[id] : undefined;
  if (!decide) throw new Error(`${id}: no entry in the DECISIONS table; every contract needs its decided-branch checks (add DECISIONS.${id})`);
  const startedAt = Date.now();
  const o: Observation = { observed: {}, relied: [], hosts: [], checks: [] };
  let failure: unknown;
  waitNotes.length = 0;
  try { await body(o); } catch (error) {
    failure = error;
    o.observed.scenarioError = error instanceof Error ? (error.stack ?? error.message) : String(error);
  }
  // Every wait that ended without its value (timed out, or stopped at once by a terminal / contradictory state): what was waited for, why it ended and the last observed state.
  if (waitNotes.length > 0) o.observed.waits = waitNotes.splice(0);
  if (failure === undefined) {
    try { decide(o); } catch (error) { check(o, `${id}/checks`, false, `the decided-branch check code itself failed (an observation key is missing or malformed): ${String(error)}`); }
  }
  const dir = await obsDir();
  const base = obsBaseDir();
  const file = path.join(dir, `${id}.json`);
  const record = {
    contract: id, runId: RUN_ID, recordedAt: new Date().toISOString(), hostVersion: hostVersion(), obsDir: base, runDir: dir, vitestTmpdir: tmpdir(),
    prunedRunDirs: pruneResult, durationMs: Date.now() - startedAt, hosts: o.hosts, checks: o.checks, probeLinesRelied: clip(o.relied, 1500), observed: clip(o.observed, 3000),
  };
  const text = `${JSON.stringify(redact(record), null, 2)}\n`;
  await writeFile(file, text);
  // Stable locations for the orchestrator: `<OBS_DIR>/latest/C<n>.json` (copy) and `<OBS_DIR>/latest.json` (the run dir of the most recent write).
  await mkdir(path.join(base, "latest"), { recursive: true });
  await writeFile(path.join(base, "latest", `${id}.json`), text);
  await writeFile(path.join(base, "latest.json"), `${JSON.stringify({ runId: RUN_ID, runDir: dir, recordedAt: new Date().toISOString() }, null, 2)}\n`);
  console.log(`[cpx-host-contract] ${id} observation written to ${file}`);
  if (failure !== undefined) throw failure;
  // Decided branches (ADR 0007): every failed check names its contract/decision; all of them are reported at once.
  const broken = o.checks.filter(c => !c.ok);
  if (broken.length > 0) throw new Error(`${id}: ${broken.length} decided-branch check(s) failed (observation: ${file})\n${broken.map(c => `  - ${c.id}: ${c.message}`).join("\n")}`);
  expect(existsSync(file)).toBe(true);
  expect(o.hosts.length).toBeGreaterThan(0);
  expect(o.hosts.every(h => h.probeLoaded === true)).toBe(true);
}

// ----------------------------------------------------------------------- wire helpers ----
const hdr = (r: CpxRequest, name: string): string | undefined => { const v = r.headers[name]; return Array.isArray(v) ? v[0] : v; };
function front(host: RoutingHost): CpxFront {
  if (!host.front) throw new Error("host started without the CPX front");
  return host.front;
}
/** Provider requests of the primary agent loop of one session, as the front captured them (the probe's http.request hook adds the x-proof-* headers). */
const parentRequests = (host: RoutingHost, session: string): CpxRequest[] => front(host).requests.filter(r => hdr(r, "x-proof-session") === session && hdr(r, "x-proof-kind") === "primary");
const bodyMessages = (r: CpxRequest): Obj[] => arr(obj(r.body).messages).map(obj);
const hasToolResult = (m: Obj | undefined): boolean => arr(m?.content).map(obj).some(b => b.type === "tool_result");
/** The router's turn-state tail (src/compat/turn-state.ts `placeTurnState`: a trailing user message `<router-state>...`) is never the caller's
 *  turn. Since Phase 2.1 the router renders it for a root with background dispatches in flight, so the literal last wire message of such a
 *  root is the tail. Same rule as the scripted provider (helpers/routing-host.ts `isStateTail`). */
const isStateTail = (m: Obj): boolean => m.role === "user"
  && (typeof m.content === "string" ? m.content : arr(m.content).map(obj).map(b => String(b.text ?? "")).join("\n")).trimStart().startsWith("<router-state>");
/** The last wire message that is not the router's turn-state tail. */
const lastRealMessage = (r: CpxRequest): Obj | undefined => {
  const messages = bodyMessages(r);
  let index = messages.length - 1;
  while (index >= 0 && isStateTail(messages[index]!)) index -= 1;
  return index >= 0 ? messages[index] : undefined;
};
const lastIsToolResult = (r: CpxRequest): boolean => hasToolResult(lastRealMessage(r));
const json = (value: unknown): string => JSON.stringify(value) ?? "";
const indexesWhere = (messages: Obj[], test: (text: string) => boolean): number[] => messages.flatMap((m, i) => (test(json(m)) ? [i] : []));
const envelopeMessages = (messages: Obj[]): Obj[] => messages.flatMap((m, i) => (ENVELOPE.test(json(m)) ? [{ index: i, role: str(m.role) ?? str(m.type), message: clip(m, 1200) }] : []));

function requestView(r: CpxRequest, arrivals: ReadonlyMap<number, number>): Obj {
  const messages = bodyMessages(r);
  return {
    index: r.index, arrivedAt: arrivals.get(r.index), served: r.served, messageCount: messages.length, lastRole: str(messages.at(-1)?.role), lastIsToolResult: lastIsToolResult(r),
    envelopeAt: indexesWhere(messages, t => ENVELOPE.test(t)), placeholderAt: indexesWhere(messages, t => t.includes(PLACEHOLDER)),
    markerAt: indexesWhere(messages, t => MARKER.test(t)), lastMessage: clip(messages.at(-1), 500),
  };
}

/** What the front does to requests: stamps each arrival and, once armed, holds the first TOOL-RESULT request of `session` for `ms`. */
interface Slow { session?: string; ms: number; armed: boolean; firedIndex?: number }
function instrument(host: RoutingHost): { arrivals: Map<number, number>; slow: Slow } {
  const arrivals = new Map<number, number>();
  const slow: Slow = { ms: 0, armed: false };
  front(host).options.delayMs = request => {
    arrivals.set(request.index, Date.now());
    if (!slow.armed || hdr(request, "x-proof-session") !== slow.session || !lastIsToolResult(request)) return 0;
    slow.armed = false;
    slow.firedIndex = request.index;
    return slow.ms;
  };
  return { arrivals, slow };
}

/** The stored history of a session as the host answers `session.context`: one summary per message plus the envelope messages in full. */
async function storedView(host: RoutingHost, session: string): Promise<{ messages: Obj[]; envelopes: Obj[] }> {
  const stored = await host.client.session.context({ sessionID: session });
  return {
    messages: stored.map((m, i) => ({ i, type: str(m.type), role: str(m.role), hasEnvelope: ENVELOPE.test(json(m)), hasPlaceholder: json(m).includes(PLACEHOLDER), hasMarker: MARKER.test(json(m)), snippet: json(m).slice(0, 240) })),
    envelopes: envelopeMessages(stored),
  };
}

// ------------------------------------------------------------------ background driver ----
interface Bg { root: string; call: Dispatched; childID?: string; ack: Obj; ackMs: number; parentCountAtIdle: number; idleAt: number }
/** One root turn whose scripted model calls `subagent` with `background: true` (child held `holdMs` on its first request); returns once the root is idle. */
async function launchBackground(s: Scenario, marker: string, holdMs: number, onRoot?: (root: string) => void | Promise<void>): Promise<Bg> {
  const { host } = s;
  host.provider.holdMarked(marker, holdMs);
  const root = await host.newRoot(`${s.tag} root`);
  await onRoot?.(root);
  const call = await host.call(root, "subagent", { agent: CHILD, description: `${s.tag} background`, prompt: `${marker} background child`, model: `${SONNET}#low`, background: true });
  return { root, call, childID: call.childID, ack: obj(call.after.result), ackMs: call.after.__t - call.before.__t, parentCountAtIdle: parentRequests(host, root).length, idleAt: Date.now() };
}

/** Waits for the terminal execution event of the child (probe line); falls back to `session.wait` and says so. */
async function awaitChildEnd(s: Scenario, childID: string | undefined, o: Observation): Promise<Obj> {
  if (!childID) return { source: "none", reason: "the acknowledgement carries no child sessionID" };
  const line = await tryWait(`terminal execution event of background child ${childID}`, async () => (await probeLines(s.probeFile)).find(l => CHILD_ENDED.has(l.kind) && l.sessionID === childID), 60_000, {
    stop: () => hostFault(s),
    state: async () => ({ childLines: linesOf(await probeLines(s.probeFile), childID).map(l => l.kind), active: await isActive(s.host, childID) }),
  });
  if (line) { o.relied.push(line); return { source: "probe", kind: line.kind, at: line.t }; }
  await s.host.settle(childID);
  return { source: "settle-fallback", at: Date.now() };
}

/** After the child ended: did a NEW parent provider request arrive although nobody prompted the parent? Waits for that root to be idle again. */
async function observeWake(s: Scenario, bg: Bg, ms: number): Promise<CpxRequest | undefined> {
  const woke = await tryWait(`a parent provider request after background child ${String(bg.childID)} ended`, () => parentRequests(s.host, bg.root)[bg.parentCountAtIdle], ms, {
    stop: () => hostFault(s), state: async () => ({ parentRequests: parentRequests(s.host, bg.root).length, parentRequestsAtIdle: bg.parentCountAtIdle, rootActive: await isActive(s.host, bg.root) }),
  });
  if (woke) await s.host.settle(bg.root);
  return woke;
}

/** Probe lines of the given kinds about one session (`sessionID` field). */
const linesOf = (lines: readonly ProbeLine[], session: string | undefined, ...kinds: string[]): ProbeLine[] => lines.filter(l => l.sessionID === session && (kinds.length === 0 || kinds.includes(l.kind)));
/** A probe line reduced to what identifies it (kind, time, ids, the event's scalar data and error). */
const lineBrief = (l: ProbeLine): Obj => ({ kind: l.kind, t: l.t, eventID: l.eventID, sessionID: l.sessionID, parentID: l.parentID, agent: l.agent, data: l.data, error: l.error });

const executeAfterOf = (lines: readonly ProbeLine[], callID: string): ProbeLine[] => lines.filter(l => l.kind === "execute.after" && l.tool === "subagent" && l.callID === callID);

// ---------------------------------------------------------------------------- C1 ----
d("C1 background subagent: immediate running acknowledgement, one execute.after", () => {
  it("records the ack and counts execute.after for the call id", async () => {
    await observeContract("C1", async o => {
      await withHost("C1", undefined, o, async s => {
        const bg = await launchBackground(s, "C1_HOLD", 2_000);
        const atAck = executeAfterOf(await probeLines(s.probeFile), bg.call.callID);
        const childEnd = await awaitChildEnd(s, bg.childID, o);
        const wake = await observeWake(s, bg, 15_000); // the host's completion handling has run by then: a duplicate execute.after would show
        const lines = await probeLines(s.probeFile);
        const after = executeAfterOf(lines, bg.call.callID);
        o.relied.push(...after);
        const output = obj(bg.ack.output);
        o.observed.ack = {
          exactResult: clip(bg.ack, 1500), status: output.status, sessionID: output.sessionID, matchesChildID: output.sessionID === bg.childID,
          returnedMs: bg.ackMs, hostSawBackground: obj(bg.call.before.input).background, probeAckShape: clip(after[0], 800),
        };
        o.observed.executeAfter = {
          callID: bg.call.callID, probeCountAtAck: atAck.length, probeCountFinal: after.length,
          harnessCount: (await s.host.hooks()).filter(h => h.hook === "after" && h.callID === bg.call.callID).length,
          childEnd, parentWokeAfterChildEnd: wake !== undefined,
        };
      });
    });
  }, 300_000);
});

// ---------------------------------------------------------------------------- C2 ----
d("C2 background completion: injected into the parent, idle parent woken", () => {
  it("records the completion shape and whether an idle parent gets a new request unprompted", async () => {
    await observeContract("C2", async o => {
      await withHost("C2", undefined, o, async s => {
        const { arrivals } = instrument(s.host);
        const bg = await launchBackground(s, "C2_HOLD", 2_000);
        const childEnd = await awaitChildEnd(s, bg.childID, o);
        const wake = await observeWake(s, bg, 30_000);
        const lines = await probeLines(s.probeFile);
        const rootExecution = lines.filter(l => l.kind.startsWith("session.execution.") && l.sessionID === bg.root);
        o.relied.push(...rootExecution);
        const requests = parentRequests(s.host, bg.root);
        const stored = await storedView(s.host, bg.root);
        o.observed.completion = {
          childEnd, userPromptsAfterAck: 0, parentRequestsAtIdle: bg.parentCountAtIdle, parentRequestsFinal: requests.length, parentWoke: wake !== undefined,
          wakeArrivedAt: wake ? arrivals.get(wake.index) : undefined,
          wakeMsAfterChildEnd: wake && typeof childEnd.at === "number" ? (arrivals.get(wake.index) ?? NaN) - childEnd.at : undefined,
          rootExecutionEvents: rootExecution.map(l => ({ kind: l.kind, t: l.t })),
          wireEnvelope: wake ? envelopeMessages(bodyMessages(wake)) : [], storedEnvelope: stored.envelopes,
        };
        o.observed.parentRequests = requests.map(r => requestView(r, arrivals));
        o.observed.storedHistory = stored.messages;
      });
    });
  }, 300_000);
});

// ---------------------------------------------------------------------------- C3 ----
d("C3 background completion while the parent is mid-turn", () => {
  it("records where a completion that arrives during a slow parent request shows up", async () => {
    await observeContract("C3", async o => {
      await withHost("C3", undefined, o, async s => {
        const { arrivals, slow } = instrument(s.host);
        // The parent's request that carries the ack's tool result is held 8 s; the child (first request held 1.5 s) ends during it.
        const bg = await launchBackground(s, "C3_HOLD", 1_500, root => { Object.assign(slow, { session: root, ms: 8_000, armed: true }); });
        const childEnd = await awaitChildEnd(s, bg.childID, o);
        const delivered = await tryWait(`a parent request carrying the completion of child ${String(bg.childID)}`, () => parentRequests(s.host, bg.root).find(r => ENVELOPE.test(json(bodyMessages(r)))), 30_000, {
          stop: () => hostFault(s), state: async () => ({ parentRequests: parentRequests(s.host, bg.root).length, childEnd, rootActive: await isActive(s.host, bg.root) }),
        });
        await s.host.settle(bg.root);
        const requests = parentRequests(s.host, bg.root);
        const slowRequest = requests.find(r => r.index === slow.firedIndex);
        const slowAt = slowRequest ? arrivals.get(slowRequest.index) : undefined;
        const stored = await storedView(s.host, bg.root);
        o.observed.midTurn = {
          slowRequestIndex: slow.firedIndex, slowArrivedAt: slowAt, slowReleaseAt: slowAt === undefined ? undefined : slowAt + slow.ms, childEnd,
          childEndedDuringSlowRequest: slowAt !== undefined && typeof childEnd.at === "number" && childEnd.at >= slowAt && childEnd.at < slowAt + slow.ms,
          ackSettledBeforeSlowRelease: slowAt === undefined ? undefined : bg.idleAt >= slowAt + slow.ms,
        };
        o.observed.delivery = {
          deliveredInProviderRequest: delivered !== undefined, firstDeliveryRequestIndex: delivered?.index, lostFromWire: delivered === undefined,
          storedHasEnvelope: stored.envelopes.length > 0, storedEnvelope: stored.envelopes,
        };
        o.observed.parentRequests = requests.map(r => requestView(r, arrivals));
        o.observed.storedHistory = stored.messages;
      });
    });
  }, 300_000);
});

// ---------------------------------------------------------------------------- C4 ----
d("C4 context hook sees and rewrites the completion message", () => {
  it("records the hook's view, the provider body with the placeholder and the stored original", async () => {
    await observeContract("C4", async o => {
      await withHost("C4", "rewrite-completion", o, async s => {
        const { arrivals } = instrument(s.host);
        const bg = await launchBackground(s, "C4_HOLD", 1_500);
        const childEnd = await awaitChildEnd(s, bg.childID, o);
        const wake = await observeWake(s, bg, 30_000);
        await s.host.prompt(bg.root, "C4 follow-up"); // a second request: does the rewrite repeat while the stored original stays?
        const lines = await probeLines(s.probeFile);
        const contexts = lines.filter(l => l.kind === "context" && l.sessionID === bg.root);
        const sawCompletion = contexts.filter(l => ENVELOPE.test(json(l.messages)));
        const rewrites = lines.filter(l => l.kind === "rewrite-completion");
        o.relied.push(...sawCompletion.slice(0, 2), ...rewrites.slice(0, 3));
        const requests = parentRequests(s.host, bg.root);
        const stored = await storedView(s.host, bg.root);
        o.observed.hook = {
          childEnd, parentWokeUnprompted: wake !== undefined, usedFollowUpPrompt: true,
          contextCallsForParent: contexts.length, contextCallsWithEnvelope: sawCompletion.length,
          firstSeen: sawCompletion[0] ? { requestNo: sawCompletion[0].requestNo, messageCount: sawCompletion[0].messageCount, messages: clip(sawCompletion[0].messages, 600) } : null,
          rewriteLines: rewrites.map(l => ({ requestNo: l.requestNo, did: l.did, replaced: l.replaced })),
        };
        o.observed.providerBodies = requests.map(r => requestView(r, arrivals));
        o.observed.rawEnvelopeInAnyProviderBody = requests.some(r => ENVELOPE.test(json(bodyMessages(r))));
        o.observed.placeholderInProviderBodies = requests.filter(r => json(bodyMessages(r)).includes(PLACEHOLDER)).map(r => r.index);
        o.observed.stored = { originalKept: stored.envelopes.length > 0, placeholderPersisted: stored.messages.some(m => m.hasPlaceholder === true), envelopes: stored.envelopes, history: stored.messages };
      });
    });
  }, 300_000);
});

// ---------------------------------------------------------------------------- C5 ----
const hasMarker = (value: unknown): boolean => MARKER.test(json(value));
/** Drops the tail marker from a request's messages (a whole message when it holds only the marker) and from its system field. */
function stripMarkers(body: Obj): { messages: Obj[]; system: unknown; rest: string } {
  const messages = arr(body.messages).map(obj).flatMap(m => {
    if (!hasMarker(m)) return [m];
    const kept = arr(m.content).filter(block => !hasMarker(block));
    return kept.length === 0 ? [] : [{ ...m, content: kept }];
  });
  const system = Array.isArray(body.system) ? body.system.filter(block => !hasMarker(block)) : typeof body.system === "string" ? body.system.replace(/CPX_TAIL_MARKER \d+/g, "") : body.system;
  const { messages: _m, system: _s, ...rest } = body;
  return { messages, system, rest: json(rest) };
}
function markerPaths(value: unknown, at = "$", out: string[] = []): string[] {
  if (typeof value === "string") { if (MARKER.test(value)) out.push(at); } else if (Array.isArray(value)) value.forEach((v, i) => markerPaths(v, `${at}[${i}]`, out));
  else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) markerPaths(v, `${at}.${k}`, out);
  return out;
}
/** Element-wise comparison of `a` (the earlier request, marker stripped) against the same-length prefix of `b`; reports the first differing character. */
function prefixDiff(a: Obj[], b: Obj[]): Obj {
  for (let i = 0; i < a.length; i += 1) {
    const x = json(a[i]);
    const y = i < b.length ? json(b[i]) : undefined;
    if (x === y) continue;
    let at = 0;
    while (y !== undefined && at < x.length && x[at] === y[at]) at += 1;
    return { identical: false, compared: a.length, firstDiff: { messageIndex: i, charOffset: at, earlier: x.slice(Math.max(0, at - 60), at + 80), later: y === undefined ? "(absent)" : y.slice(Math.max(0, at - 60), at + 80) } };
  }
  return { identical: true, compared: a.length };
}

d("C5 context-hook tail: sent to the provider, not persisted, earlier prefix byte-identical", () => {
  it("records, for system / user / newest-part tails, the wire placement, persistence and the prefix comparison of two consecutive requests", async () => {
    await observeContract("C5", async o => {
      const variants: Obj = {};
      o.observed.variants = variants;
      // `userHint` (O8): the user tail plus a MANUAL breakpoint on the last REAL message; where does cache_control land on consecutive requests?
      for (const [name, mode] of [["system", "append-tail-system"], ["user", "append-tail-user"], ["newest", "append-tail-newest"], ["userHint", "append-tail-user+hint-last-real"]] as const) {
        await withHost(`C5-${name}`, mode, o, async s => {
          const { arrivals } = instrument(s.host);
          const root = await s.host.newRoot(`C5 ${name} root`);
          await s.host.prompt(root, "C5 first turn");
          await s.host.prompt(root, "C5 second turn");
          const requests = parentRequests(s.host, root);
          const tails = (await probeLines(s.probeFile)).filter(l => l.kind === mode && l.sessionID === root);
          o.relied.push(...tails.slice(0, 3));
          const stored = await storedView(s.host, root);
          // O8: every cache_control on the wire, per request, and on which message it sits relative to the last REAL message (= the one before the tail).
          const breakpoints = requests.map(r => {
            const count = bodyMessages(r).length;
            const paths = findKeys(obj(r.body), /^cache_?control$/i).map(c => `${String(c.path)}=${json(c.value)}`);
            const onMessage = (index: number) => paths.some(p => p.startsWith(`$.messages[${index}]`));
            return { index: r.index, messageCount: count, paths, onTail: onMessage(count - 1), onLastReal: onMessage(count - 2), onSystem: paths.some(p => p.startsWith("$.system")) };
          });
          const hintLines = (await probeLines(s.probeFile)).filter(l => l.kind === "cache-hint-last-real" && l.sessionID === root);
          o.relied.push(...hintLines.slice(0, 2));
          const view: Obj = {
            breakpoints, hintLines: hintLines.map(l => ({ requestNo: l.requestNo, did: l.did, index: l.index, partIndex: l.partIndex, set: l.set })),
            probeMode: mode, tailLines: tails.map(l => ({ requestNo: l.requestNo, marker: l.marker, role: l.role, did: l.did, index: l.index })),
            parentRequests: requests.map(r => requestView(r, arrivals)), storedHasMarker: stored.messages.some(m => m.hasMarker === true), storedHistory: stored.messages,
          };
          const [first, second] = requests;
          if (first && second) {
            const a = stripMarkers(obj(first.body));
            const b = stripMarkers(obj(second.body));
            const secondText = json(second.body);
            view.wire = {
              firstMarkerPaths: markerPaths(first.body), secondMarkerPaths: markerPaths(second.body),
              firstMarkerSent: hasMarker(first.body), secondMarkerSent: hasMarker(second.body),
              firstMarkerStillInSecond: tails[0]?.marker !== undefined && secondText.includes(String(tails[0].marker)),
            };
            view.prefix = {
              messages: prefixDiff(a.messages, b.messages), systemIdentical: json(a.system) === json(b.system), otherFieldsIdentical: a.rest === b.rest,
              earlierMessageCount: a.messages.length, laterMessageCount: b.messages.length,
            };
          } else view.prefix = { skipped: `only ${requests.length} primary request(s) captured` };
          variants[name] = view;
        });
      }
    });
  }, 600_000);
});

// ------------------------------------------------------------------ batch 2 helpers ----
/** Every object key matching `key` anywhere in `value`, with its JSON path and value. */
function findKeys(value: unknown, key: RegExp, at = "$", out: Obj[] = []): Obj[] {
  if (Array.isArray(value)) value.forEach((v, i) => findKeys(v, key, `${at}[${i}]`, out));
  else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (key.test(k)) out.push({ path: `${at}.${k}`, value: v });
      findKeys(v, key, `${at}.${k}`, out);
    }
  }
  return out;
}
/** One `cache_control` of a provider request body, in the provider's prefix order (rank 0 tools, 1 system, 2 messages; then array indexes). `seconds`: 3600 for ttl "1h", else 300 (the default). */
interface Breakpoint { path: string; ttl: string; seconds: number; rank: number; seq: number[] }
/** QA-0.1-17: every `cache_control` of `body` with path and ttl, sorted along tools -> system -> messages (the order the provider checks TTLs in: longer before shorter). */
function wireBreakpoints(body: Obj): Breakpoint[] {
  const rankOf = (p: string): number => (p.startsWith("$.tools") ? 0 : p.startsWith("$.system") ? 1 : p.startsWith("$.messages") ? 2 : 3);
  const order = (a: Breakpoint, b: Breakpoint): number => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    for (let i = 0; i < Math.max(a.seq.length, b.seq.length); i += 1) { const diff = (a.seq[i] ?? -1) - (b.seq[i] ?? -1); if (diff !== 0) return diff; }
    return 0;
  };
  return findKeys(body, /^cache_?control$/i).map(c => {
    const p = String(c.path);
    const ttl = str(obj(c.value).ttl);
    return { path: p, ttl: ttl ?? "(default)", seconds: ttl === "1h" ? 3600 : 300, rank: rankOf(p), seq: [...p.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1])) };
  }).sort(order);
}
/** True when, along the sorted breakpoints, no shorter TTL precedes a longer one (a 5-minute marker never comes before a 1-hour marker). */
const ttlOrderMonotonic = (points: readonly Breakpoint[]): boolean => points.every((b, i) => i === 0 || b.seconds <= (points[i - 1]?.seconds ?? Number.POSITIVE_INFINITY));
/** Where the FINAL request of the "all" variant carries a 1 h marker (view = a C6 request view with `breakpoints` [{ path, ttl }] and `systemBlocks`). */
function wireLayout(view: Obj | undefined): Obj {
  const points = arr(view?.breakpoints).map(obj);
  const lastSystem = Math.max(0, Number(view?.systemBlocks ?? 0) - 1);
  const oneHour = (test: (p: string) => boolean): boolean => points.some(b => test(String(b.path)) && b.ttl === "1h");
  const messages = points.filter(b => String(b.path).startsWith("$.messages")).map(b => String(b.path));
  return {
    tools: oneHour(p => p.startsWith("$.tools")), systemFirst: oneHour(p => p.startsWith("$.system[0]")), systemLast: oneHour(p => p.startsWith(`$.system[${lastSystem}]`)),
    message: oneHour(p => p.startsWith("$.messages")), messageBreakpoints: messages.length, toolsBreakpoints: points.filter(b => String(b.path).startsWith("$.tools")).map(b => ({ path: b.path, ttl: b.ttl })),
    systemBlocks: view?.systemBlocks, toolsBlocks: view?.toolsBlocks, all: points,
  };
}
/** JSON paths of every string value matching `re`. */
function stringPaths(value: unknown, re: RegExp, at = "$", out: string[] = []): string[] {
  if (typeof value === "string") { if (re.test(value)) out.push(at); } else if (Array.isArray(value)) value.forEach((v, i) => stringPaths(v, re, `${at}[${i}]`, out));
  else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) stringPaths(v, re, `${at}.${k}`, out);
  return out;
}
/** Waits (bounded) until the session has left the host's active set; `undefined` when it is still active. */
const waitIdle = (host: RoutingHost, session: string, ms: number): Promise<true | undefined> => tryWait(`${session} to leave the active set`, async () => (Object.hasOwn(await host.client.session.active(), session) ? undefined : true), ms);
/** First probe line of a terminal execution event for `session` (optionally only lines after `since`). */
const terminalOf = (lines: readonly ProbeLine[], session: string, since = 0): ProbeLine | undefined => lines.find(l => CHILD_ENDED.has(l.kind) && l.sessionID === session && l.t >= since);

// ---------------------------------------------------------------------------- C6 ----
d("C6 one-hour cache hint set by a plugin in the context hook", () => {
  it("sets the plugin API's own `cache` hint (ttlSeconds 3600) on the last system part, then on the last message, and records every cache_control the provider request carries", async () => {
    await observeContract("C6", async o => {
      const variants: Obj = {};
      o.observed.variants = variants;
      for (const [name, mode] of [["system", "cache-hint-1h"], ["message", "cache-hint-1h-message"], ["all", "cache-hint-1h-all"]] as const) {
      await withHost(`C6-${name}`, mode, o, async s => {
        const { arrivals } = instrument(s.host);
        const root = await s.host.newRoot("C6 root");
        await s.host.prompt(root, "C6 first turn");
        await s.host.prompt(root, "C6 second turn");
        const lines = await probeLines(s.probeFile);
        const hints = lines.filter(l => l.kind === mode);
        const shape = lines.find(l => l.kind === "context-shape");
        o.relied.push(...hints.slice(0, 2), ...(shape ? [shape] : []));
        const requests = parentRequests(s.host, root);
        const views = requests.map(r => {
          const body = obj(r.body);
          const occurrences = findKeys(body, /^cache_?control$/i);
          const breakpoints = wireBreakpoints(body);
          return {
            breakpoints: breakpoints.map(b => ({ path: b.path, ttl: b.ttl })), ttlOrderMonotonic: ttlOrderMonotonic(breakpoints),
            toolsBlocks: arr(body.tools).length,
            index: r.index, arrivedAt: arrivals.get(r.index), anthropicBeta: hdr(r, "anthropic-beta"), topLevelKeys: Object.keys(body),
            systemType: Array.isArray(body.system) ? "array" : typeof body.system, systemBlocks: arr(body.system).length,
            cacheControl: occurrences, ttl: findKeys(body, /^ttl$/), oneHourStrings: stringPaths(body, /^1h$/),
            systemCacheControl: occurrences.filter(c => String(c.path).startsWith("$.system")),
            oneHourOnSystem: occurrences.some(c => String(c.path).startsWith("$.system") && /"ttl":"1h"/.test(json(c.value))),
            messageCacheControl: occurrences.filter(c => String(c.path).startsWith("$.messages")),
            oneHourOnMessage: occurrences.some(c => String(c.path).startsWith("$.messages") && /"ttl":"1h"/.test(json(c.value))),
          };
        });
        // Where the probe put the hint (what it set, on which part) and what the wire carries: the plugin API's `cache` field -> Anthropic `cache_control`.
        variants[name] = {
          probeMode: mode,
          probeTried: hints.map(l => ({ requestNo: l.requestNo, did: l.did, via: l.via, target: l.target, index: l.index, partIndex: l.partIndex, set: l.set, hadCacheKey: l.hadCacheKey, partKeys: l.partKeys, reason: l.reason })),
          contextShape: shape ? { eventKeys: shape.eventKeys, systemPartKeys: shape.systemPartKeys, messageKeys: shape.messageKeys, partKeys: shape.partKeys, optionKeys: shape.optionKeys } : null,
          requests: views,
          oneHourOnSystem: views.some(v => v.oneHourOnSystem), oneHourOnMessage: views.some(v => v.oneHourOnMessage),
          oneHourAnywhere: views.some(v => v.cacheControl.some(c => /"ttl":"1h"/.test(json(c.value))) || v.oneHourStrings.length > 0),
          hintsApplied: hints.length > 0 && hints.every(l => l.did === true),
          ttlOrderMonotonic: views.length > 0 && views.every(v => v.ttlOrderMonotonic),
          ...(mode === "cache-hint-1h-all" ? { allTargets: hints.map(l => l.targets), wireLast: wireLayout(views.at(-1)) } : {}),
        };
      });
      }
      // QA-0.1-17: D5's all-1h layout. `applied` = the probe set the hint on every target AND the final request carries a 1 h marker on the tools, the first / last system block and the last message;
      // `notApplied` names what could not be 1 h (the reason is the observation). `monotonic` = no 5-minute marker precedes a 1-hour marker (tools -> system -> messages) in every request.
      const layout = at(variants, "all", "wireLast");
      const wireMissing = ["tools", "systemFirst", "systemLast", "message"].filter(k => at(layout, k) !== true);
      const targetsMissing = [...new Set(list(at(variants, "all", "allTargets")).flatMap(t => Object.entries(obj(t)).filter(([, v]) => at(v, "did") !== true).map(([k, v]) => `${k}: ${String(at(v, "reason") ?? at(v, "error") ?? "probe could not set it")}`)))];
      o.observed.oneHourLayout = {
        ttlOrderMonotonic: at(variants, "all", "ttlOrderMonotonic"), probeSetEveryTarget: targetsMissing.length === 0 && list(at(variants, "all", "allTargets")).length > 0, wire: layout,
        wireWithoutOneHour: wireMissing, probeCouldNotSet: targetsMissing, toolsBreakpointsOnWire: at(layout, "toolsBreakpoints"),
        allHintsApplied: targetsMissing.length === 0 && wireMissing.length === 0 && list(at(variants, "all", "allTargets")).length > 0,
        branch: wireMissing.length === 0 && targetsMissing.length === 0 ? "all breakpoints 1h in prefix order"
          : `${wireMissing.includes("tools") ? "tools breakpoint cannot carry 1h: " : "some breakpoint cannot carry 1h: "}${[...targetsMissing, ...wireMissing.map(k => `${k} has no 1h marker on the wire`)].join("; ")}`,
      };
      // QA-0.1-23a: "in both requests" is computed PER REQUEST (every one of the >= 2 parent requests carries the 1 h marker), not "in some request" (`variants.<v>.oneHourOnSystem` stays the some-request record).
      const inEveryRequest = (variant: string, key: string): boolean => { const rs = list(at(variants, variant, "requests")); return rs.length >= 2 && rs.every(r => at(r, key) === true); };
      o.observed.providerCarriesOneHourOnSystem = inEveryRequest("system", "oneHourOnSystem");
      o.observed.providerCarriesOneHourOnMessage = inEveryRequest("message", "oneHourOnMessage");
      o.observed.oneHourPerRequest = {
        system: list(at(variants, "system", "requests")).map(r => ({ index: at(r, "index"), oneHourOnSystem: at(r, "oneHourOnSystem") })),
        message: list(at(variants, "message", "requests")).map(r => ({ index: at(r, "index"), oneHourOnMessage: at(r, "oneHourOnMessage") })),
      };
      o.observed.providerCarriesOneHourAnywhere = at(variants, "system", "oneHourAnywhere") === true || at(variants, "message", "oneHourAnywhere") === true;
    });
  }, 600_000);
});

// ---------------------------------------------------------------------------- C7 ----
/** `sessionID` / `state` pairs of the completion envelopes found in the JSON text of stored messages (quotes may be JSON-escaped): `<subagent sessionID="…" state="…">` (2.0.x)
 *  and `<background-result kind="subagent" sessionID="…" state="…" …>` (2.3+). */
const envelopeStates = (value: unknown): Obj[] => [...json(value).matchAll(/<(?:subagent|background-result\s+kind=\\?"subagent\\?")\s+sessionID=\\?"([^"\\]+)\\?"\s+state=\\?"([^"\\]+)\\?"/g)].map(m => ({ sessionID: m[1], state: m[2] }));
/** `JSON.parse` of a probe `error` field (a JSON string cut to 1000 characters); `{ unparsed }` when it is not complete JSON. */
function parseJsonObject(value: unknown): Obj {
  if (typeof value !== "string") return { unparsed: value };
  try { return obj(JSON.parse(value)); } catch (error) { if (error instanceof SyntaxError) return { unparsed: value.slice(0, 300) }; throw error; }
}
/** The last `assistant` message of a session context (where the child's final text is stored). */
const finalAssistant = (context: readonly Obj[]): Obj | undefined => context.filter(m => m.type === "assistant").at(-1);
const textsOf = (m: Obj): string[] => findKeys(m, /^(text|content|output)$/).map(k => k.value).filter((v): v is string => typeof v === "string");

d("C7 child terminal events carry the child id; the context reads back the final text", () => {
  it("records succeeded / failed / interrupted children: events, retries, context text", async () => {
    await observeContract("C7", async o => {
      await withHost("C7", undefined, o, async s => {
        const { host } = s;
        const { arrivals } = instrument(host);
        host.provider.holdMarked("C7_HOLD", 8_000);
        const root = await host.newRoot("C7 root");
        // Failure mechanism: the FRONT answers every provider request of the C7_FAIL child (non-root session, last message carries the token) with HTTP 400
        // `invalid_request_error` (fault kind "invalid-request", non-retryable, never forwarded). The fixture behind it raises no error, so `callMany`'s
        // "scripted provider error" abort can never fire; the number of fault answers served is the host's attempt count for that child.
        const failChild = (r: CpxRequest): boolean => hdr(r, "x-proof-session") !== root && hdr(r, "x-proof-kind") === "primary" && json(bodyMessages(r).at(-1)).includes("C7_FAIL");
        front(host).failWhen(failChild, "invalid-request", { times: Number.POSITIVE_INFINITY });
        const child = (token: string, extra = ""): Obj => ({ agent: CHILD, description: `C7 ${token}`, prompt: `C7_HOLD ${token}${extra}`, model: `${SONNET}#low`, background: true });
        const calls = await host.callMany(root, [child("C7_OK"), child("C7_FAIL"), child("C7_INT")]);
        const ids = Object.fromEntries(["C7_OK", "C7_FAIL", "C7_INT"].map(token => [token, calls.find(c => str(obj(c.before.input).prompt)?.includes(token))?.childID]));
        o.observed.children = ids;
        const intID = ids.C7_INT;
        if (!intID) throw new Error("no child sessionID for C7_INT in the acknowledgement");
        const held = await tryWait(`the held provider request of the C7_INT child ${intID}`, () => host.provider.holds.find(h => h.session === intID && h.releasedAt === undefined), 30_000, {
          stop: () => hostFault(s), state: () => ({ holds: host.provider.holds.map(h => [h.session, h.releasedAt !== undefined]) }),
        });
        const interruptAt = Date.now();
        let interruptResult: unknown;
        let interruptError: string | undefined;
        try { interruptResult = await host.client.session.interrupt({ sessionID: intID }); } catch (error) { interruptError = String(error); }
        o.observed.interrupt = { api: "host.client.session.interrupt({ sessionID })", heldWhenCalled: held !== undefined, calledAt: interruptAt, result: clip(interruptResult, 500), error: interruptError };
        const perChild: Obj = {};
        for (const [token, id] of Object.entries(ids)) {
          if (!id) { perChild[token] = { error: "no sessionID" }; continue; }
          const end = await tryWait(`terminal execution event of C7 child ${token} (${id}, expected ${token === "C7_OK" ? TERMINAL.ok : token === "C7_FAIL" ? TERMINAL.fail : TERMINAL.interrupted})`, async () => terminalOf(await probeLines(s.probeFile), id), 90_000, {
            stop: () => hostFault(s), state: async () => ({ childLines: linesOf(await probeLines(s.probeFile), id).map(l => l.kind), active: await isActive(host, id) }),
          });
          if (end) o.relied.push(end);
          const lines = linesOf(await probeLines(s.probeFile), id);
          const context = await host.client.session.context({ sessionID: id });
          const finalMessage = context.at(-1);
          const info = await host.client.session.get({ sessionID: id }).then(g => ({ outcome: g.outcome, cost: g.cost, tokens: g.tokens, agent: g.agent, parentID: g.parentID }), error => ({ error: String(error) }));
          const requests = front(host).requests.filter(r => hdr(r, "x-proof-session") === id);
          perChild[token] = {
            sessionID: id, terminal: end ? { kind: end.kind, t: end.t, eventID: end.eventID, sessionID: end.sessionID, parentID: end.parentID, agent: end.agent, data: end.data, error: end.error } : null,
            allProbeLines: lines.map(lineBrief), eventTypes: (await host.eventsOf(id)).map(e => e.type), session: info,
            // O1: the child's final assistant text lives in the last `assistant` message (the last message of the context is the `idle` marker, which carries only the outcome).
            context: {
              messageCount: context.length, finalMessage: clip(finalMessage, 800), finalMessageType: str(finalMessage?.type), finalOutcome: str(finalMessage?.outcome), containsChildOk: json(context).includes("CHILD_OK"), roles: context.map(m => str(m.role) ?? str(m.type)),
              finalAssistant: clip(finalAssistant(context), 800), finalTexts: textsOf(finalAssistant(context) ?? {}).map(t => t.slice(0, 300)), finalTextPaths: stringPaths(finalAssistant(context), /CHILD_OK/),
            },
            providerRequests: requests.map(r => ({ index: r.index, arrivedAt: arrivals.get(r.index), served: r.served, toolNames: arr(obj(r.body).tools).map(t => str(obj(t).name)) })),
          };
        }
        o.observed.perChild = perChild;
        o.observed.fixtureErrors = host.provider.errors.map(e => e.slice(0, 300));
        const failServed = front(host).requests.filter(r => r.served === "invalid-request");
        o.observed.failure = {
          mechanism: "CpxFront.failWhen(<non-root, primary, last message carries C7_FAIL>, \"invalid-request\", { times: Infinity }): HTTP 400 invalid_request_error answered by the front",
          faultAnswersServed: failServed.length, hostAttemptsForFailChild: failServed.map(r => ({ index: r.index, arrivedAt: arrivals.get(r.index), session: hdr(r, "x-proof-session") })),
          retriedByHost: failServed.length > 1, pendingFaultEntries: front(host).pendingFaults,
        };
        front(host).clearFaults();
        // The parent: which completion envelopes (and states) did it get?
        const stored = await tryWait("three completion envelopes (completed / error / cancelled) in the C7 parent", async () => { const v = await storedView(host, root); return envelopeStates(v.envelopes).length >= 3 ? v : undefined; }, 30_000, {
          stop: () => hostFault(s), state: async () => ({ envelopes: envelopeStates((await storedView(host, root)).envelopes), childEnds: Object.entries(obj(o.observed.perChild)).map(([t, c]) => [t, at(c, "terminal", "kind") ?? null]) }),
        });
        const view = stored ?? await storedView(host, root);
        o.observed.parentCompletions = { allThreeStored: stored !== undefined, states: envelopeStates(view.envelopes), envelopes: view.envelopes };
        o.observed.rootIdle = (await waitIdle(host, root, 30_000)) === true;
      });
    });
  }, 600_000);
});

// ---------------------------------------------------------------------------- C8 ----
interface BackgroundApi { background(input: { sessionID: string }): Promise<void> }
/** `host.client.session.background` (@opencode/client SessionBackgroundInput = { sessionID }); absent from the harness's HostClient type, so it is looked up at run time. */
function backgroundApi(host: RoutingHost): BackgroundApi | undefined {
  const session: object = host.client.session;
  const method: unknown = Reflect.get(session, "background");
  if (typeof method !== "function") return undefined;
  return { background: async input => { await Reflect.apply(method, session, [input]); } };
}
const sansIDs = (value: unknown): string => json(value).replace(/ses_[A-Za-z0-9]+/g, "<id>");

d("C8 a user-backgrounded running subagent gets the same running acknowledgement", () => {
  it("moves a held foreground subagent to the background through the client and records its execute.after", async () => {
    await observeContract("C8", async o => {
      await withHost("C8", undefined, o, async s => {
        const { host } = s;
        host.provider.holdMarked("C8_HOLD", 6_000);
        const root = await host.newRoot("C8 root");
        const api = backgroundApi(host);
        o.observed.api = { found: api !== undefined, via: "host.client.session.background({ sessionID })", sessionMethods: Object.keys(host.client.session), looked: ["host.client.session (runtime)", "@opencode/client dist/promise/generated/client.d.ts:79 SessionBackgroundInput", "no HTTP post helper on RoutingHost (getJson is GET only)"] };
        const input = { agent: CHILD, description: "C8 foreground", prompt: "C8_HOLD foreground child", model: `${SONNET}#low`, background: false };
        await host.client.session.prompt({ sessionID: root, text: `SPIKE_CALL=${JSON.stringify(input)}` });
        const before = await waitForProbe(s.probeFile, "execute.before of the foreground subagent", ls => ls.find(l => l.kind === "execute.before" && l.tool === "subagent" && l.sessionID === root), 30_000);
        const held = await tryWait("the foreground child's held provider request", () => host.provider.holds.find(h => h.session !== undefined && h.session !== root && h.releasedAt === undefined), 30_000);
        const childID = held?.session;
        const callID = str(before.callID) ?? "";
        const calledAt = Date.now();
        const attempts: Obj[] = [];
        if (api) {
          for (const [target, id] of [["parent", root], ["child", childID]] as const) {
            if (!id) continue;
            try { await api.background({ sessionID: id }); attempts.push({ target, sessionID: id, ok: true }); break; } catch (error) { attempts.push({ target, sessionID: id, ok: false, error: String(error) }); }
          }
        }
        const after = await tryWait("execute.after of the foreground subagent call", async () => executeAfterOf(await probeLines(s.probeFile), callID)[0], 60_000);
        const childEnd = childID ? await tryWait(`terminal execution event of ${childID}`, async () => terminalOf(await probeLines(s.probeFile), childID), 60_000) : undefined;
        if (after) o.relied.push(after);
        const harnessAfter = (await host.hooks()).filter(h => h.hook === "after" && h.callID === callID);
        o.observed.background = {
          callID, childID, heldWhenMoved: held !== undefined, calledAt, attempts, apiAbsent: api === undefined,
          executeAfter: after ? { ...lineBrief(after), status: after.status, resultStatus: after.resultStatus, resultSessionID: after.resultSessionID, resultKeys: after.resultKeys, contentText: after.contentText, outputText: after.outputText, afterMs: after.t - calledAt } : null,
          harnessAfterCount: harnessAfter.length, harnessResult: clip(harnessAfter[0]?.result, 1200), childEndAt: childEnd?.t,
          afterBeforeChildEnd: after && childEnd ? after.t < childEnd.t : undefined,
        };
        await waitIdle(host, root, 60_000);
        // Control: the C1 style background:true call with the same fixtures; is its acknowledgement the same?
        const root2 = await host.newRoot("C8 control root");
        const control = await host.call(root2, "subagent", { ...input, description: "C8 control", prompt: "C8_HOLD control child", background: true });
        const controlOutput = obj(control.after.result?.output);
        const movedOutput = obj(harnessAfter[0]?.result?.output);
        o.observed.comparisonWithC1Ack = {
          controlResult: clip(control.after.result, 1000), controlStatus: controlOutput.status, movedStatus: movedOutput.status,
          sameStatus: controlOutput.status === movedOutput.status, sameShapeModuloIds: sansIDs(control.after.result) === sansIDs(harnessAfter[0]?.result),
        };
        await awaitChildEnd(s, control.childID, o);
        await waitIdle(host, root2, 60_000);
      });
    });
  }, 600_000);
});

// ---------------------------------------------------------------------------- C9 ----
const PATH_TOOLS = new Set(["glob", "grep", "list"]);
/** The tool input for the scripted call: keys are taken from the advertised schema (`props`) when the host lists the tool, else the common names. */
function toolInput(tool: string, props: readonly string[], project: string, command?: string): Obj {
  const pick = (...names: string[]): string => names.find(n => props.includes(n)) ?? names[0]!;
  const input: Obj = {};
  if (tool === "shell") return { [pick("command", "script")]: command, [pick("description")]: "C16 host-shell heartbeat hold", [pick("timeout", "timeoutMs")]: 120_000 };
  const file = path.join(project, tool === "write" ? "written.txt" : tool === "edit" || tool === "multiedit" ? "edit-me.txt" : "visible.txt");
  if (tool === "router_run") return { script: "typecheck", cwd: project };
  input[pick("filePath", "file_path", "path")] = PATH_TOOLS.has(tool) ? project : file;
  if (tool === "glob") input[pick("pattern")] = "*.txt";
  if (tool === "grep") input[pick("pattern")] = "row";
  if (tool === "write") input[pick("content")] = "written by C9\n";
  if (tool === "edit") { input[pick("oldString", "old_string")] = "alpha"; input[pick("newString", "new_string")] = "beta"; }
  if (tool === "multiedit") input[pick("edits")] = [{ oldString: "alpha", newString: "beta" }];
  if (tool === "patch" || tool === "apply_patch") return { [pick("patchText", "patch", "input")]: "*** Begin Patch\n*** End Patch" };
  return input;
}
/** `tool_use_id` of the tool_result blocks in the LAST message of a provider request (the router's turn-state tail skipped, as in `lastIsToolResult`). */
const toolResultIds = (r: CpxRequest): string[] => arr(lastRealMessage(r)?.content).map(obj).filter(b => b.type === "tool_result").flatMap(b => { const id = str(b.tool_use_id); return id === undefined ? [] : [id]; });
/** Text of the tool_result blocks in the LAST message of a provider request (tail skipped): what the model was handed back. */
function toolResultText(r: CpxRequest): string {
  const last = lastRealMessage(r);
  return arr(last?.content).map(obj).filter(b => b.type === "tool_result").map(b => (typeof b.content === "string" ? b.content : arr(b.content).map(c => str(obj(c).text) ?? "").join("\n"))).join("\n");
}

d("C9 tool hooks: execute.before paths, execute.after result rewriting", () => {
  it("drives read/write/edit/glob/grep/list/router_run (and multiedit/patch/apply_patch if advertised) and records the args and the filtered results", async () => {
    await observeContract("C9", async o => {
      await withHost("C9", "filter-grep", o, async s => {
        const { host } = s;
        const { arrivals } = instrument(host);
        const project = host.project;
        await writeFile(path.join(project, "CPX_LEASED-a.txt"), "other content\n");
        await writeFile(path.join(project, "visible.txt"), "CPX_LEASED row\nkept row\n");
        await writeFile(path.join(project, "edit-me.txt"), "alpha\n");
        await mkdir(path.join(project, "sub"), { recursive: true });
        await writeFile(path.join(project, "sub", "inner.txt"), "inner row\n");
        const root = await host.newRoot("C9 root");
        await host.prompt(root, "C9 warmup"); // the first request lists the tools the host advertises
        const defs = new Map(arr(obj(parentRequests(host, root)[0]?.body).tools).map(obj).map(t => [str(t.name) ?? "", Object.keys(obj(obj(t.input_schema).properties))] as const));
        o.observed.advertisedTools = Object.fromEntries(defs);
        const wanted = ["read", "write", "edit", "glob", "grep", "list", "router_run", ...["multiedit", "patch", "apply_patch"].filter(t => defs.has(t))];
        const perTool: Obj = {};
        o.observed.perTool = perTool;
        for (const tool of wanted) {
          const input = toolInput(tool, defs.get(tool) ?? [], project);
          const startedAt = Date.now();
          let promptError: string | undefined;
          try { await host.prompt(root, `READ_ONLY_PROBE=${JSON.stringify({ tool, input })}`); } catch (error) { promptError = String(error); }
          const lines = (await probeLines(s.probeFile)).filter(l => l.tool === tool && l.sessionID === root && l.t >= startedAt);
          const before = lines.find(l => l.kind === "execute.before");
          const after = lines.find(l => l.kind === "execute.after");
          const filter = after ? (await probeLines(s.probeFile)).find(l => l.kind === "filter-grep" && l.callID === after.callID) : undefined;
          o.relied.push(...[before, after, filter].filter((l): l is ProbeLine => l !== undefined));
          // QA-0.1-10: the request that carried THIS call's result: the one whose tool_result.tool_use_id is the call id; else the first tool-result request that arrived after the prompt started.
          const callID = str(before?.callID);
          const candidates = parentRequests(host, root).filter(r => lastIsToolResult(r));
          const byId = callID === undefined ? undefined : candidates.find(r => toolResultIds(r).includes(callID));
          const firstAfterStart = candidates.find(r => (arrivals.get(r.index) ?? 0) >= startedAt);
          const seen = byId ?? firstAfterStart;
          const selectedBy = byId ? "tool_use_id" : firstAfterStart ? "first-after-start" : null;
          const modelText = seen ? toolResultText(seen) : undefined;
          const advertised = defs.has(tool);
          perTool[tool] = {
            advertised, inputSent: input, promptError, callID, selectedBy, selectedByToolUseId: selectedBy === "tool_use_id", toolResultIdsInSelected: seen ? toolResultIds(seen) : [],
            // QA-0.1-9: for a tool the host does not advertise the input keys are the test's own input, not an observation: recorded as unobserved.
            executeBefore: before
              ? (advertised ? { argKeys: before.argKeys, args: before.args, agent: before.agent } : { argKeys: null, args: null, agent: before.agent, inputKeysUnobserved: true, reason: "the host does not advertise this tool in this fixture, so the arguments are the test's own input" })
              : null,
            executeAfter: after ? { status: after.status, resultKeys: after.resultKeys, contentText: after.contentText, outputText: after.outputText, error: after.error } : null,
            filter: filter ? { mutable: filter.mutable, removedLines: filter.removedLines, sawLeasedFull: filter.sawLeasedFull, error: filter.error, note: filter.note } : null,
            modelSaw: modelText === undefined ? null : { text: modelText.slice(0, 500), containsLeased: modelText.includes("CPX_LEASED"), containsHiddenNote: modelText.includes("[cpx: 1 hidden]"), requestIndex: seen?.index },
            // The execute.after line keeps only a ~300-character preview of the result; `filter.sawLeasedFull` is the probe's check on the FULL pre-filter text.
            probeSawLeasedInPreview: after ? json([after.contentText, after.outputText]).includes("CPX_LEASED") : undefined,
          };
        }
        o.observed.fixtureErrors = host.provider.errors.map(e => e.slice(0, 300));
      });
    });
  }, 900_000);
});

// --------------------------------------------------------------------------- C10 ----
interface FaultCase { name: string; kind: FaultKind; mode: "once" | "persistent" | "until-reset"; capMs: number; variant?: UsageLimitVariant; probe?: ProbeMode }
/** Observation window of the persistent-fault cases (ms): "no step.failed" is only claimed within it (QA-0.1-7b). */
const PERSISTENT_WINDOW_MS = 75_000;
const FAULT_CASES: readonly FaultCase[] = [
  { name: "rate-limit-once", kind: "rate-limit", mode: "once", capMs: 90_000 },
  { name: "overloaded-once", kind: "overloaded", mode: "once", capMs: 90_000 },
  { name: "rate-limit-persistent", kind: "rate-limit", mode: "persistent", capMs: PERSISTENT_WINDOW_MS },
  { name: "overloaded-persistent", kind: "overloaded", mode: "persistent", capMs: PERSISTENT_WINDOW_MS },
  { name: "usage-limit-until-reset", kind: "usage-limit", mode: "until-reset", capMs: 120_000 },
  // QA-0.1-7a: which feature of the usage-limit answer makes the host classify it as provider.quota? One run per variant (default = the case above).
  { name: "usage-limit-header-only", kind: "usage-limit", mode: "until-reset", capMs: 120_000, variant: "header-only" },
  { name: "usage-limit-alt-wording", kind: "usage-limit", mode: "until-reset", capMs: 120_000, variant: "alt-wording" },
  { name: "usage-limit-retry-after-only", kind: "usage-limit", mode: "until-reset", capMs: 120_000, variant: "retry-after-only" },
  { name: "usage-limit-control-no-wording", kind: "usage-limit", mode: "until-reset", capMs: 120_000, variant: "no-usage-wording" },
  // QA-0.1-7c: the plugin API's session.hook("retry"): observed on a single 429 and on a quota error; `retry-stop` on the persistent 429 (can D13 stop endless retries?).
  { name: "rate-limit-once-retry-observe", kind: "rate-limit", mode: "once", capMs: 90_000, probe: "retry-observe" },
  { name: "usage-limit-retry-observe", kind: "usage-limit", mode: "until-reset", capMs: 120_000, probe: "retry-observe" },
  { name: "rate-limit-persistent-retry-stop", kind: "rate-limit", mode: "persistent", capMs: PERSISTENT_WINDOW_MS, probe: "retry-stop" },
];
/** How the host classifies each usage-limit variant (the error type of step.failed, else of the first session.retry.scheduled).
 *  Confirmed in three runs (`cases.<name>.classification` of C10.json); do not loosen the check. */
const EXPECTED_CLASSIFICATION: Record<string, string> = {
  "usage-limit-until-reset": "provider.quota", "usage-limit-header-only": "provider.quota", "usage-limit-alt-wording": "provider.quota",
  "usage-limit-retry-after-only": "provider.quota", "usage-limit-control-no-wording": "provider.rate-limit",
};
const RESET_AHEAD_MS = 10_000;

d("C10 provider errors: 429, 529 and usage limit", () => {
  it("queues faults on the root's requests and records retries, backoff, events and whether the turn completes", async () => {
    await observeContract("C10", async o => {
      const cases: Obj = {};
      o.observed.cases = cases;
      for (const c of FAULT_CASES) {
        await withHost(`C10-${c.name}`, c.probe, o, async s => {
          const { host } = s;
          const { arrivals } = instrument(host);
          const root = await host.newRoot(`C10 ${c.name} root`);
          const resetAtMs = Date.now() + RESET_AHEAD_MS;
          const mine = (r: CpxRequest): boolean => hdr(r, "x-proof-session") === root && hdr(r, "x-proof-kind") === "primary";
          // once: one failure; persistent: every root request fails until the cap; until-reset: every root request fails until resetAt has passed.
          front(host).failWhen(r => mine(r) && (c.mode !== "until-reset" || Date.now() < resetAtMs), c.kind, {
            times: c.mode === "once" ? 1 : Infinity, retryAfterSeconds: 2, ...(c.kind === "usage-limit" ? { resetAt: new Date(resetAtMs), ...(c.variant ? { variant: c.variant } : {}) } : {}),
          });
          const promptedAt = Date.now();
          await host.client.session.prompt({ sessionID: root, text: "C10 turn" });
          const outcome = (lines: readonly ProbeLine[]) => lines.find(l => l.sessionID === root && l.t >= promptedAt && CHILD_ENDED.has(l.kind));
          const terminal = await tryWait(`terminal execution event of the ${c.name} root`, async () => outcome(await probeLines(s.probeFile)), c.capMs);
          let stillRetrying = false;
          // OpenCode 2.4 answers the test's own interrupt of a step that is in provider retry with `session.step.failed {type: "aborted", message: "Step interrupted"}` (then
          // `session.execution.interrupted`). That event is the INTERRUPT's, not the host giving up on the fault: only step.failed lines before `interruptedAt` are the host's
          // (`stepFailed`); the interrupt's own are recorded apart (`stepFailedByInterrupt`) and never counted against "a persistent fault produces no step.failed in the window".
          let interruptedAt: number | undefined;
          if (!terminal) {
            stillRetrying = true;
            front(host).clearFaults();
            interruptedAt = Date.now();
            await host.client.session.interrupt({ sessionID: root });
          }
          const idle = await waitIdle(host, root, 60_000);
          const allLines = (await probeLines(s.probeFile)).filter(l => l.sessionID === root && l.t >= promptedAt && l.kind.startsWith("session."));
          const byInterrupt = (l: ProbeLine): boolean => interruptedAt !== undefined && l.t >= interruptedAt;
          const lines = allLines.filter(l => !(l.kind === "session.step.failed" && byInterrupt(l)));
          const stepFailedByInterrupt = allLines.filter(l => l.kind === "session.step.failed" && byInterrupt(l));
          o.relied.push(...allLines.filter(l => l.kind === "session.step.failed" || CHILD_ENDED.has(l.kind)));
          const requests = front(host).requests.filter(mine);
          const stored = await host.client.session.context({ sessionID: root });
          const events = (await host.events()).filter(e => obj(e.data).sessionID === root && !/(delta|streamed)/.test(e.type));
          // D13 provider source: the probe records no `session.step.started`, so it is read from the harness event log: the last one BEFORE the first retry event.
          const firstRetry = events.findIndex(e => e.type === "session.retry.scheduled");
          const precedingStep = firstRetry < 0 ? undefined : events.slice(0, firstRetry).filter(e => e.type === "session.step.started").at(-1);
          const stepStartedBeforeRetry = precedingStep
            ? { dataKeys: Object.keys(obj(precedingStep.data)), data: clip(precedingStep.data, 600), providerID: str(obj(obj(precedingStep.data).model).providerID), modelID: str(obj(obj(precedingStep.data).model).id) ?? str(obj(obj(precedingStep.data).model).modelID) }
            : null;
          // QA-0.1-7a: the host's classification of this answer = the error type of the first step.failed, else of the first retry event; and where the reset time can be read from.
          const failedError = lines.filter(l => l.kind === "session.step.failed").map(l => parseJsonObject(l.error))[0];
          const retryError = events.filter(e => e.type === "session.retry.scheduled").map(e => obj(obj(e.data).error))[0];
          const classification = failedError ? str(failedError.type) ?? "step.failed without type" : retryError ? str(retryError.type) ?? "retry without type" : "none";
          const resetIsoSent = new Date(resetAtMs).toISOString();
          const surfaced = failedError ?? retryError;
          const resetPaths = surfaced ? stringPaths(surfaced, new RegExp(resetIsoSent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))) : [];
          const responseFields = surfaced ? findKeys(surfaced, /^(headers|response|responseHeaders|retryAfter|resetAt|resetsAt)$/i).map(k => ({ path: k.path, value: clip(k.value, 300) })) : [];
          // ADR 0007 D13: what must not reach the error are the provider's response HEADERS (`retry-after` / reset headers). A field named `headers` / `responseHeaders` at any depth
          // (which includes `response.headers`) is such a field; a `response` object that carries only a `body` is not. The body is recorded (`responseBodySurfaced`), not judged.
          const headerFields = surfaced ? findKeys(surfaced, /^(headers|responseHeaders)$/i).map(k => ({ path: k.path, value: clip(k.value, 300) })) : [];
          const responseBodies = surfaced ? findKeys(surfaced, /^response$/i).filter(k => obj(k.value).body !== undefined).map(k => ({ path: `${k.path}.body`, value: clip(obj(k.value).body, 600) })) : [];
          const responseBodySurfaced = { present: responseBodies.length > 0, paths: responseBodies.map(b => b.path), values: responseBodies.map(b => b.value) };
          // QA-0.1-7c: the plugin retry hook's calls (retry-observe / retry-stop modes) and what the probe set.
          const probeAll = await probeLines(s.probeFile);
          const retryHookCalls = probeAll.filter(l => l.kind === "retry-hook" && l.sessionID === root);
          const retryStops = probeAll.filter(l => l.kind === "retry-stop" && l.sessionID === root);
          o.relied.push(...retryHookCalls.slice(0, 3), ...retryStops.slice(0, 2));
          cases[c.name] = {
            variant: c.variant ?? (c.kind === "usage-limit" ? "reset-sentence" : undefined), probeMode: c.probe ?? null, observationWindowMs: c.capMs,
            classification, classifiedBy: failedError ? "session.step.failed" : retryError ? "session.retry.scheduled" : null,
            resetRecoverable: { sentIso: c.kind === "usage-limit" ? resetIsoSent : undefined, inMessage: surfaced ? String(surfaced.message ?? "").includes(resetIsoSent) : false, paths: resetPaths, responseFields, headerFields, responseBodySurfaced, surfacedError: clip(surfaced, 800) },
            retryHook: {
              available: probeAll.find(l => l.kind === "retry-hook-available")?.available,
              calls: retryHookCalls.map(l => ({ t: l.t, attempt: l.attempt, errorType: l.errorType, errorStatus: l.errorStatus, errorMessage: l.errorMessage, errorKeys: l.errorKeys, eventKeys: l.eventKeys, decisionKeys: l.decisionKeys, decisionReceived: l.decisionReceived })),
              stops: retryStops.map(l => ({ t: l.t, attempt: l.attempt, assigned: l.assigned, error: l.error, decisionAfter: l.decisionAfter })),
            },
            stepStartedCount: events.filter(e => e.type === "session.step.started").length, stepStartedBeforeRetry,
            kind: c.kind, mode: c.mode, capMs: c.capMs, promptedAt, resetAt: c.kind === "usage-limit" ? new Date(resetAtMs).toISOString() : undefined,
            outcome: stillRetrying ? "still retrying at the cap (faults cleared, root interrupted)" : terminal?.kind, stillRetryingAtCap: stillRetrying, rootIdleAfter: idle === true,
            // QA-0.1-23i: recorded only, never asserted: the gaps between the root's provider requests (the host's retry delays) against the provider's `retry-after: 2`.
            providerRetryAfterSeconds: 2, retryDelaysMs: requests.slice(1).map((r, i) => { const x = arrivals.get(r.index); const p = arrivals.get(requests[i]!.index); return x !== undefined && p !== undefined ? x - p : null; }),
            turnCompleted: json(stored).includes("CHILD_OK"), terminal: terminal ? lineBrief(terminal) : null,
            providerRequests: requests.map((r, i) => {
              const at = arrivals.get(r.index);
              const prev = i > 0 ? arrivals.get(requests[i - 1]!.index) : promptedAt;
              return { index: r.index, arrivedAt: at, sincePreviousMs: at !== undefined && prev !== undefined ? at - prev : undefined, served: r.served };
            }),
            requestCount: requests.length, faultsServed: requests.filter(r => r.served !== "forwarded" && r.served !== undefined).length,
            succeededAfterReset: c.kind === "usage-limit" ? requests.some(r => r.served === "forwarded" && (arrivals.get(r.index) ?? 0) >= resetAtMs) : undefined,
            stepFailed: lines.filter(l => l.kind === "session.step.failed").map(lineBrief),
            stepFailedByInterrupt: stepFailedByInterrupt.map(lineBrief), interruptedAt,
            probeSessionLines: allLines.map(l => ({ kind: l.kind, t: l.t, error: l.error })),
            // O2: the retry event's error (type / status / message) and the parsed step.failed error, as the host emitted them.
            retryScheduled: events.filter(e => e.type === "session.retry.scheduled").map(e => ({ attempt: obj(e.data).attempt, at: obj(e.data).at, error: { type: obj(obj(e.data).error).type, status: obj(obj(e.data).error).status, message: str(obj(obj(e.data).error).message)?.slice(0, 300), keys: Object.keys(obj(obj(e.data).error)) } })),
            stepFailedParsed: lines.filter(l => l.kind === "session.step.failed").map(l => parseJsonObject(l.error)),
            hostEvents: events.slice(0, 60).map(e => ({ type: e.type, created: e.created, data: clip(e.data, 400) })),
            hostLogLines: host.tail(150_000).split(/\r?\n/).filter(line => /retr|429|529|overload|rate.?limit|usage/i.test(line)).slice(-30).map(line => line.slice(0, 300)),
            frontErrors: front(host).frontErrors,
          };
        });
      }
    });
  }, 3_000_000);
});

// ------------------------------------------------------------------ batch 3 helpers ----
/** `host.client.session.<name>` looked up at run time (the harness's HostClient type lists only some methods). `undefined` when the client has no such method. */
function sessionMethod(host: RoutingHost, name: string): ((input: Obj) => Promise<unknown>) | undefined {
  const session: object = host.client.session;
  const method: unknown = Reflect.get(session, name);
  return typeof method === "function" ? async input => Reflect.apply(method, session, [input]) : undefined;
}
type ClientCall = { status: "absent" } | { status: "error"; error: string } | { status: "ok"; value: unknown };
/** `host.client.<group>.<method>(input)` looked up at run time (client groups the harness's HostClient type does not list); reads `host.client` at call time. */
async function clientCall(host: RoutingHost, group: string, method: string, input: Obj): Promise<ClientCall> {
  const target: unknown = Reflect.get(host.client, group);
  const fn: unknown = target !== null && typeof target === "object" ? Reflect.get(target, method) : undefined;
  if (typeof fn !== "function") return { status: "absent" };
  try { return { status: "ok", value: await Reflect.apply(fn, target, [input]) }; } catch (error) { return { status: "error", error: String(error) }; }
}
/** The whole `session.get` answer (clipped), or its error. Reads `host.client` at call time, so it works across `restart()`. */
const sessionState = (host: RoutingHost, id: string): Promise<unknown> => host.client.session.get({ sessionID: id }).then(g => clip(g, 1200), error => ({ error: String(error) }));
const isActive = (host: RoutingHost, id: string): Promise<boolean | string> => host.client.session.active().then(active => Object.hasOwn(active, id), error => String(error));
const toolUses = (r: CpxRequest): Obj[] => bodyMessages(r).flatMap(m => arr(m.content).map(obj)).filter(b => b.type === "tool_use");

const GATE_BASE = 7_000_000;
interface GateArrival { token: string; index: number; session?: string; at: number; releasedAt?: number }
/** Holds the first provider request of each non-root session whose messages carry an un-released token, until `release(token)`. Works through
 * the front's `delayMs` (returns a code >= GATE_BASE) and `sleep` (parks on that code), so each child is released individually and from the
 * test process: it survives `RoutingHost.restart()` (the front does). Also stamps every arrival in `stamps` (what `instrument` does). */
class Gates {
  readonly stamps = new Map<number, number>();
  readonly arrivals: GateArrival[] = [];
  waiting = 0;
  peakWaiting = 0;
  private readonly released = new Set<string>();
  private readonly parked = new Map<number, (() => void)[]>();
  private readonly all: readonly string[];
  /** `tokens` hold child (non-root) sessions by any message; `rootTokens` hold the ROOT session's requests whose LAST message carries the token (keeps a root turn active). */
  constructor(host: RoutingHost, private readonly root: string, readonly tokens: readonly string[], rootTokens: readonly string[] = []) {
    this.all = [...tokens, ...rootTokens];
    const options = front(host).options;
    options.delayMs = request => {
      this.stamps.set(request.index, Date.now());
      const session = hdr(request, "x-proof-session");
      if (session === undefined || hdr(request, "x-proof-kind") !== "primary") return 0;
      const isRoot = session === this.root;
      // A root is matched on its last REAL message: with background children in flight the router's `<router-state>` tail follows it (lastRealMessage).
      const text = json(isRoot ? lastRealMessage(request) : bodyMessages(request));
      const code = this.all.findIndex((t, i) => (i >= this.tokens.length) === isRoot && !this.released.has(t) && text.includes(t));
      if (code < 0) return 0;
      this.arrivals.push({ token: this.all[code]!, index: request.index, session, at: Date.now() });
      this.waiting += 1;
      this.peakWaiting = Math.max(this.peakWaiting, this.waiting);
      return GATE_BASE + code;
    };
    options.sleep = ms => new Promise<void>(resolve => {
      if (ms < GATE_BASE || ms >= GATE_BASE + this.all.length) { setTimeout(resolve, ms); return; }
      this.parked.set(ms, [...(this.parked.get(ms) ?? []), resolve]);
    });
  }
  /** Releases one token (and every later arrival of it). */
  release(token: string): void {
    this.released.add(token);
    const code = GATE_BASE + this.all.indexOf(token);
    const waiters = this.parked.get(code) ?? [];
    this.parked.delete(code);
    this.waiting -= waiters.length;
    for (const a of this.arrivals) if (a.token === token && a.releasedAt === undefined) a.releasedAt = Date.now();
    for (const resolve of waiters) resolve();
  }
  releaseAll(): void { for (const t of this.all) this.release(t); }
  /** The session id behind a token (from the held request's header), once it has arrived. */
  sessionOf(token: string): string | undefined { return this.arrivals.find(a => a.token === token)?.session; }
  arrived(token: string): boolean { return this.arrivals.some(a => a.token === token); }
}
const childInput = (token: string, background: boolean): Obj => ({ agent: CHILD, description: token, prompt: `${token} child`, model: `${SONNET}#low`, background });

// ---------------------------------------------------------------------------- C11 ----
d("C11 stored parent history keeps the subagent arguments the model wrote", () => {
  it("mutates the subagent prompt in execute.before and records stored history, the child's prompt and the next parent request", async () => {
    await observeContract("C11", async o => {
      await withHost("C11", "mutate-subagent-prompt", o, async s => {
        const { host } = s;
        const { arrivals } = instrument(host);
        const root = await host.newRoot("C11 root");
        const written = "C11 original prompt";
        const call = await host.call(root, "subagent", { agent: CHILD, description: "C11 child", prompt: written, model: `${SONNET}#low`, background: false });
        await host.prompt(root, "C11 follow-up"); // a later parent request re-reads the stored history
        const lines = await probeLines(s.probeFile);
        const mutations = lines.filter(l => l.kind === "mutate-subagent-prompt");
        o.relied.push(...mutations.slice(0, 2));
        const stored = await host.client.session.context({ sessionID: root });
        const toolMessages = stored.filter(m => /subagent/.test(json(m)) && json(m).includes("C11"));
        const childRequest = call.childID ? front(host).requests.find(r => hdr(r, "x-proof-session") === call.childID && hdr(r, "x-proof-kind") === "primary") : undefined;
        const childMessages = childRequest ? bodyMessages(childRequest) : [];
        const requests = parentRequests(host, root);
        o.observed.hook = { modelWrote: written, probeLines: mutations.map(l => ({ original: l.original, mutated: l.mutated })), harnessBeforeInput: clip(call.before.input, 600), harnessAfterInput: clip(call.after.input, 600) };
        o.observed.storedHistory = {
          messageCount: stored.length, subagentMessages: clip(toolMessages, 1800), inputKeyPaths: findKeys(toolMessages, /^(input|args|arguments)$/).map(k => ({ path: k.path, value: clip(k.value, 400) })),
          originalPaths: stringPaths(stored, /C11 original prompt/), mutatedPaths: stringPaths(stored, /CPX_MUTATED/),
          hasOriginal: json(stored).includes(written), hasMutated: json(stored).includes("CPX_MUTATED"),
        };
        o.observed.child = {
          sessionID: call.childID, firstRequestIndex: childRequest?.index, lastMessage: clip(childMessages.at(-1), 600),
          receivedMutated: json(childMessages).includes("CPX_MUTATED"), receivedOriginalOnly: json(childMessages).includes(written) && !json(childMessages).includes("CPX_MUTATED"),
        };
        o.observed.parentWire = requests.map(r => ({ ...requestView(r, arrivals), toolUses: toolUses(r).map(b => ({ id: b.id, name: b.name, input: clip(b.input, 400), mutated: json(b.input).includes("CPX_MUTATED") })) }));
      });
    });
  }, 300_000);
});

// ---------------------------------------------------------------------------- C12 ----
/** QA-0.1-24c: how long C12 waits for an event that is expected NOT to happen (B's terminal event, a parent wake / B's envelope after the restart). Each such wait is a guaranteed timeout, so it is the
 *  minimum that still proves the absence on a relaunched, released host: 10 s is far above the milliseconds a child needs to finish here (A ends in < 1 s once released), and the previous 45 s / 30 s bought nothing. */
const B_ABSENCE_WAIT_MS = 10_000;
d("C12 background children in flight across a host restart", () => {
  it("releases child A right before restart() and child B after the relaunch and records what each delivers", async () => {
    await observeContract("C12", async o => {
      await withHost("C12", undefined, o, async s => {
        const { host } = s;
        const root = await host.newRoot("C12 root");
        const gates = new Gates(host, root, ["C12_A", "C12_B"]);
        const calls = await host.callMany(root, gates.tokens.map(t => childInput(t, true)));
        const ids = Object.fromEntries(gates.tokens.map(t => [t, calls.find(c => str(obj(c.before.input).prompt)?.includes(t))?.childID]));
        await tryWait("both C12 children's held provider requests", () => (gates.tokens.every(t => gates.arrived(t)) ? true : undefined), 30_000, {
          stop: () => hostFault(s), state: () => ({ arrived: gates.tokens.map(t => [t, gates.arrived(t)]) }),
        });
        const parentRequestsBefore = parentRequests(host, root).length;
        const storedBefore = await storedView(host, root);
        o.observed.before = { children: ids, heldAt: gates.arrivals.map(a => ({ token: a.token, index: a.index, at: a.at })), parentRequests: parentRequestsBefore, parentMessages: storedBefore.messages.length, active: await Promise.all(Object.entries(ids).map(async ([t, id]) => [t, id ? await isActive(host, id) : null])) };
        // A: released, then the restart starts as soon as the front has forwarded A's request (the fixture answers it; the host may or may not process the answer before the kill).
        const releasedAt = Date.now();
        gates.release("C12_A");
        const aArrival = gates.arrivals.find(a => a.token === "C12_A");
        const aRequest = aArrival ? front(host).requests.find(r => r.index === aArrival.index) : undefined;
        const forwarded = await tryWait("A's request to be forwarded to the fixture", () => (aRequest?.served === "forwarded" ? true : undefined), 15_000);
        // QA-0.1-6: A is only "finished just before the restart" once its terminal probe line AND its completion envelope in the parent's stored history exist; wait for both.
        const aID = ids.C12_A;
        const aTerminalBefore = aID ? await tryWait(`child A's (${aID}) terminal probe line before the restart (expected ${TERMINAL.ok})`, async () => terminalOf(await probeLines(s.probeFile), aID), 45_000, {
          stop: async () => unexpectedEnd(await probeLines(s.probeFile), [aID], TERMINAL.ok) ?? await hostFault(s), state: async () => ({ forwarded, childLines: linesOf(await probeLines(s.probeFile), aID).map(l => l.kind), active: await isActive(host, aID) }),
        }) : undefined;
        if (aTerminalBefore) o.relied.push(aTerminalBefore);
        const aEnvelopeBefore = aID ? await tryWait(`child A's (${aID}) completion envelope stored in the parent before the restart`, async () => { const v = await storedView(host, root); return envelopeStates(v.envelopes).some(e => e.sessionID === aID) ? v : undefined; }, 45_000, {
          stop: () => hostFault(s), state: async () => ({ parentEnvelopes: envelopeStates((await storedView(host, root)).envelopes), aTerminalKind: aTerminalBefore?.kind ?? null }),
        }) : undefined;
        // QA-0.1-24b: the probe's first `loaded` line (before the restart) and the pid it records; after `restart()` a SECOND `loaded` line with a different pid proves the relaunched host runs a new process
        // (and its plugin instance loaded) before anything is asserted about B.
        const loadedBefore = (await probeLines(s.probeFile)).filter(l => l.kind === "loaded");
        const pidBefore = loadedBefore[0]?.pid;
        const restartStartedAt = Date.now();
        await host.restart();
        const restartEndedAt = Date.now();
        const loadedAfter = await tryWait("a second probe `loaded` line with a new pid after the restart", async () => (await probeLines(s.probeFile)).filter(l => l.kind === "loaded").find(l => l.t >= restartStartedAt && l.pid !== undefined && l.pid !== pidBefore), 30_000);
        if (loadedAfter) o.relied.push(loadedAfter);
        o.observed.restartProcess = { pidBefore, pidAfter: loadedAfter?.pid, loadedLinesBefore: loadedBefore.length, secondLoadedSeen: loadedAfter !== undefined, newProcess: pidBefore !== undefined && loadedAfter !== undefined && loadedAfter.pid !== pidBefore };
        gates.release("C12_B");
        const bReleasedAt = Date.now();
        o.observed.timing = {
          aReleasedAt: releasedAt, aForwarded: forwarded === true, restartStartedAt, restartEndedAt, bReleasedAt, restartMs: restartEndedAt - restartStartedAt,
          aTerminalBeforeRestart: aTerminalBefore !== undefined && aTerminalBefore.t < restartStartedAt, aTerminalAt: aTerminalBefore?.t, aEnvelopeStoredBeforeRestart: aEnvelopeBefore !== undefined,
          note: "A's terminal event and stored completion are awaited before restart() is called; restart() kills and relaunches in one call, so the downtime itself cannot be hit",
        };
        const perChild: Obj = {};
        for (const t of gates.tokens) {
          const id = ids[t];
          if (!id) { perChild[t] = { error: "no sessionID" }; continue; }
          // QA-0.1-24c: child A's terminal line already exists (awaited above), so this returns at once for A; B's wait is a guaranteed timeout (the restart killed its session),
          // so it is the minimum that still shows "no terminal event for B" on a released, relaunched host: B_ABSENCE_WAIT_MS (10 s), not the 45 s of a normal wait.
          const end = await tryWait(`terminal event of ${t} after the restart`, async () => terminalOf(await probeLines(s.probeFile), id), B_ABSENCE_WAIT_MS);
          if (end) o.relied.push(end);
          const context = await host.client.session.context({ sessionID: id }).then(c => c, error => ({ error: String(error) }));
          perChild[t] = {
            sessionID: id, terminal: end ? { ...lineBrief(end), afterRestartStart: end.t >= restartStartedAt, afterRestartEnd: end.t >= restartEndedAt } : null,
            probeLines: linesOf(await probeLines(s.probeFile), id).map(lineBrief), session: await sessionState(host, id), active: await isActive(host, id),
            providerRequests: front(host).requests.filter(r => hdr(r, "x-proof-session") === id).map(r => ({ index: r.index, arrivedAt: gates.stamps.get(r.index), served: r.served })),
            context: Array.isArray(context) ? { messageCount: context.length, roles: context.map(m => str(m.role) ?? str(m.type)), containsChildOk: json(context).includes("CHILD_OK"), last: clip(context.at(-1), 600) } : context,
          };
        }
        o.observed.perChild = perChild;
        const woke = await tryWait("a parent request after the restart", () => parentRequests(host, root)[parentRequestsBefore], B_ABSENCE_WAIT_MS);
        const stored = await tryWait("completion envelopes of both children", async () => { const v = await storedView(host, root); return envelopeStates(v.envelopes).length >= 2 ? v : undefined; }, B_ABSENCE_WAIT_MS);
        const after = stored ?? await storedView(host, root);
        // The wake request (first parent request after the pre-release snapshot) against the restart window; arrival stamps come from `Gates` (front delayMs, same clock).
        const wakeAt = woke ? gates.stamps.get(woke.index) : undefined;
        const allParentRequests = parentRequests(host, root);
        const carriesA = (r: CpxRequest): boolean => envelopeStates(bodyMessages(r)).some(e => e.sessionID === aID);
        // Wire deliveries of A's completion = parent requests that carry A's envelope although the previous parent request did not (a re-sent history is not a new delivery).
        const aWireDeliveries = allParentRequests.filter((r, i) => carriesA(r) && (i === 0 || !carriesA(allParentRequests[i - 1]!))).length;
        // QA-0.1-24a: "delivered once" is measured on the LAST parent provider request (the history the model finally sees): A's completion must occur in it exactly once.
        // A parent wake FOR A after the restart = a parent request that arrived at/after the restart start AND newly carries A's envelope (its predecessor did not).
        const lastParent = allParentRequests.at(-1);
        const aOccurrencesInLastParentRequest = lastParent ? envelopeStates(bodyMessages(lastParent)).filter(e => e.sessionID === aID).length : 0;
        // `restartStartedAt` is taken BEFORE `restart()` is called; the old host process dies a moment later (observed on 2.4.6: A's wake request reached the front 9 ms after the call and 30 s before the
        // relaunched process loaded its plugin; it was A's ONLY delivery). A re-delivery by the host is a request that newly carries A's envelope and arrives once the NEW process runs (its second
        // `loaded` line, else the end of `restart()`); one that arrives between the call and the old process's death is the first delivery, served by the old process (`aWakesDuringRestartCall`).
        const relaunchedAt = loadedAfter?.t ?? restartEndedAt;
        const newlyCarryingA = (r: CpxRequest, i: number): boolean => carriesA(r) && (i === 0 || !carriesA(allParentRequests[i - 1]!));
        const aWakesAfterRestart = allParentRequests.filter((r, i) => (gates.stamps.get(r.index) ?? 0) >= relaunchedAt && newlyCarryingA(r, i)).map(r => r.index);
        const aWakesDuringRestartCall = allParentRequests.filter((r, i) => (gates.stamps.get(r.index) ?? 0) >= restartStartedAt && (gates.stamps.get(r.index) ?? 0) < relaunchedAt && newlyCarryingA(r, i)).map(r => r.index);
        o.observed.parentAfterRestart = {
          lastParentRequestIndex: lastParent?.index, aOccurrencesInLastParentRequest, aWakesAfterRestart, aWakesDuringRestartCall, relaunchedAt,
          parentRequestsArrivedAfterRestart: allParentRequests.filter(r => (gates.stamps.get(r.index) ?? 0) >= restartStartedAt).map(r => r.index),
        };
        o.observed.parent = {
          wokeBeforeRestart: wakeAt !== undefined && wakeAt < restartStartedAt, wokeAfterRestart: wakeAt !== undefined && wakeAt >= restartStartedAt, wakeArrivedAt: wakeAt, wakeRequestIndex: woke?.index,
          aEnvelopesStored: envelopeStates(after.envelopes).filter(e => e.sessionID === aID).length, aWireDeliveries, aWireRequestsCarrying: allParentRequests.filter(carriesA).map(r => r.index),
          parentRequestsAfter: allParentRequests.length, parentRequestsBefore,
          envelopeStates: envelopeStates(after.envelopes), envelopes: after.envelopes, messageCountAfter: after.messages.length, session: await sessionState(host, root), active: await isActive(host, root),
        };
        o.observed.rootLinesAfterRestart = linesOf(await probeLines(s.probeFile), root).filter(l => l.t >= restartStartedAt).map(lineBrief);
        o.observed.hostErrors = host.errorLines().slice(-10).map(l => l.slice(0, 300));
      });
    });
  }, 600_000);
});

// ---------------------------------------------------------------------------- C13 ----
const tokensOf = (label: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${label}_${i + 1}x`);
const activeCount = async (host: RoutingHost, ids: readonly string[]): Promise<number> => { const active = await host.client.session.active(); return ids.filter(id => Object.hasOwn(active, id)).length; };

d("C13 concurrent background children, host cap, parent interrupt", () => {
  it("holds 6 then 8 background children, then interrupts a parent with 3 children held (background and foreground)", async () => {
    await observeContract("C13", async o => {
      await withHost("C13", undefined, o, async s => {
        const { host } = s;
        // (1) + (2): N children at once, all held at the provider. peakWaiting = most provider requests parked at the same moment.
        const concurrency: Obj = {};
        o.observed.concurrency = concurrency;
        for (const n of [6, 8]) {
          const root = await host.newRoot(`C13 n=${n} root`);
          const gates = new Gates(host, root, tokensOf(`C13n${n}`, n));
          const calls = await host.callMany(root, gates.tokens.map(t => childInput(t, true)), 180_000);
          const allArrived = await tryWait(`${n} held child requests of the C13 n=${n} root`, () => (gates.arrivals.length >= n ? true : undefined), 25_000, {
            stop: () => hostFault(s), state: () => ({ arrived: gates.arrivals.length, wanted: n, acks: calls.map(c => str(obj(obj(c.after.result).output).status)) }),
          });
          const kids = await host.children(root);
          const ids = kids.map(k => k.id);
          const atPeak = { requested: n, acks: calls.length, ackStatuses: calls.map(c => obj(obj(c.after.result).output).status), allArrived: allArrived === true, arrivedAtProvider: gates.arrivals.length, peakWaiting: gates.peakWaiting, childSessions: ids.length, activeChildren: await activeCount(host, ids) };
          gates.releaseAll();
          const ended = await tryWait(`all ${n} background children of the C13 n=${n} root to end ${TERMINAL.ok}`, async () => { const ls = await probeLines(s.probeFile); return ids.every(id => terminalOf(ls, id)) ? ls : undefined; }, 120_000, {
            stop: async () => unexpectedEnd(await probeLines(s.probeFile), ids, TERMINAL.ok) ?? await hostFault(s),
            state: async () => { const ls = await probeLines(s.probeFile); return { ended: ids.map(id => terminalOf(ls, id)?.kind ?? null), activeChildren: await activeCount(host, ids) }; },
          });
          const lines = ended ?? await probeLines(s.probeFile);
          concurrency[`n${n}`] = { ...atPeak, arrivalTimes: gates.arrivals.map(a => ({ token: a.token, at: a.at })), terminalKinds: ids.map(id => terminalOf(lines, id)?.kind ?? null), allEnded: ended !== undefined };
        }
        // (3): interrupt the parent while 3 children are held. Background: the parent is idle (turn ended after the acks). Foreground: the parent is inside the subagent tool calls.
        const interrupts: Obj = {};
        o.observed.parentInterrupt = interrupts;
        // "background-active" (O4a): background children, and the root is ACTIVE too (a second turn whose provider request is held) when it is interrupted.
        for (const variant of ["background", "foreground", "background-active"] as const) {
          const root = await host.newRoot(`C13 interrupt ${variant} root`);
          const label = { background: "b", foreground: "f", "background-active": "a" }[variant];
          const gates = new Gates(host, root, tokensOf(`C13i${label}`, 3), variant === "background-active" ? ["C13i_rootbusy"] : []);
          const inputs = gates.tokens.map(t => childInput(t, variant !== "foreground"));
          if (variant !== "foreground") await host.callMany(root, inputs);
          else await host.client.session.prompt({ sessionID: root, text: `SPIKE_CALLS=${JSON.stringify(inputs)}` });
          await tryWait(`3 held child requests of the ${variant} root`, () => (gates.arrivals.filter(a => a.session !== root).length >= 3 ? true : undefined), 30_000, {
            stop: () => hostFault(s), state: () => ({ arrivedChildren: gates.arrivals.filter(a => a.session !== root).length, wanted: 3 }),
          });
          if (variant === "background-active") {
            await host.client.session.prompt({ sessionID: root, text: "C13 keep the root busy C13i_rootbusy" });
            await tryWait("the root's held request (background-active root)", () => (gates.arrivals.some(a => a.session === root) ? true : undefined), 30_000, {
              stop: () => hostFault(s), state: () => ({ arrivals: gates.arrivals.map(a => a.token) }),
            });
          }
          const ids = [...new Set(gates.arrivals.map(a => a.session).filter((x): x is string => x !== undefined && x !== root))];
          const rootActiveBefore = await isActive(host, root);
          const activeBefore = await activeCount(host, ids);
          const interruptAt = Date.now();
          let interruptResult: unknown;
          let interruptError: string | undefined;
          try { interruptResult = await host.client.session.interrupt({ sessionID: root }); } catch (error) { interruptError = String(error); }
          const endedEarly = await tryWait(`a child of the ${variant} root to end before release (killed by the parent interrupt)`, async () => { const ls = await probeLines(s.probeFile); return ids.map(id => terminalOf(ls, id, interruptAt)).find(l => l !== undefined); }, 10_000, {
            stop: () => hostFault(s), state: async () => ({ children: ids.length, activeChildren: await activeCount(host, ids), rootActive: await isActive(host, root) }),
          });
          const afterInterrupt = { activeChildren: await activeCount(host, ids), rootActive: await isActive(host, root), childEndedBeforeRelease: endedEarly ? lineBrief(endedEarly) : null };
          gates.releaseAll();
          const ended = await tryWait(`all 3 children of the ${variant} root to end after release`, async () => { const ls = await probeLines(s.probeFile); return ids.every(id => terminalOf(ls, id)) ? ls : undefined; }, 60_000, {
            stop: () => hostFault(s), state: async () => { const ls = await probeLines(s.probeFile); return { ended: ids.map(id => terminalOf(ls, id)?.kind ?? null), activeChildren: await activeCount(host, ids) }; },
          });
          const lines = await probeLines(s.probeFile);
          // 2.3+ (observed on 2.4.6): every `subagent` call is acknowledged `running` at once, so a call written without `background` is detached too; the acks of this root's calls tell which branch ran.
          // The interrupt can land before the last call's `execute.after` was written (observed on 2.4.6: 3 calls started, 3 children created, 2 `after` records: the aborted step never wrote the third),
          // so the acks are what was recorded, next to the number of calls seen in `before` records.
          const subagentHooks = (await host.hooks()).filter(h => h.tool === "subagent" && h.sessionID === root);
          const acks = subagentHooks.filter(h => h.hook === "after").map(h => str(obj(obj(h.result).output).status) ?? str(obj(h.result).status));
          interrupts[variant] = {
            subagentAckStatuses: acks, subagentCallsSeen: subagentHooks.filter(h => h.hook === "before").length,
            children: ids, rootActiveBefore, activeChildrenBefore: activeBefore, interrupt: { api: "host.client.session.interrupt({ sessionID: parent })", at: interruptAt, result: clip(interruptResult, 400), error: interruptError },
            afterInterrupt, allEndedAfterRelease: ended !== undefined,
            perChild: await Promise.all(ids.map(async id => ({
              sessionID: id, terminal: terminalOf(lines, id) ? lineBrief(terminalOf(lines, id)!) : null, session: await sessionState(host, id),
              providerRequests: front(host).requests.filter(r => hdr(r, "x-proof-session") === id).map(r => ({ index: r.index, served: r.served })),
              heldRequestReleasedAndForwarded: front(host).requests.some(r => hdr(r, "x-proof-session") === id && r.served === "forwarded"),
            }))),
            rootLinesAfterInterrupt: linesOf(lines, root).filter(l => l.t >= interruptAt).map(lineBrief),
          };
          await waitIdle(host, root, 30_000);
        }
      });
    });
  }, 1_200_000);
});

// ---------------------------------------------------------------------------- C14 ----
const RETAINED_NAME = "cpx-retained.txt";
/** Subdirectory of the project the probe moves the C14 children to (QA-0.1-19), with a same-named file of different content: the read content tells the directory it resolved in. */
const MOVED_DIR = "cpx-moved";
const PROJECT_MARKER = "retained child read target";
const MOVED_MARKER = "cpx moved-directory read target";
/** File URL of the plugin package's `tool` module: `CPX_PROBE_TOOL_URL` of every scenario whose probe mode registers a tool (retained-launch, plugin-session-api). */
const TOOL_MODULE_URL = pathToFileURL(path.join(ROOT, "node_modules", "@opencode-ai", "plugin", "dist", "tool.js")).href;
/** Fills every heading of the host's compaction summary template (same text as the frozen routing-spikes harness uses). */
const COMPACTION_SUMMARY = ["## Objective", "cpx", "## Requirements", "none", "## Decisions", "none", "## Work State", "### Completed", "none", "### Active", "none", "### Blocked", "none", "## Next Move", "reply", "## Relevant Files", "none", "## Important Context", "none"].join("\n");
/** Children per retained-launch batch (O3: ADR 0007 proved 3; D13/D14 clamp `maxParallel` to 8, so 8 must run concurrently). */
const RETAINED_COUNT = 8;
/** Children of the control / retained-signal hosts (they only need to show the router-only effect and the signal effect). */
const LIGHT_COUNT = 3;
/** Identical `read` calls each retained child makes (CHILD_SCRIPT64 steps): the router's redundancy / read-budget guards refuse the later ones when they apply to the child. */
const RETAINED_READS = 6;
/** Prompt of the retained-launch children (probe `{n}` = child number). `C14G_<n>x` is the token `Gates` parks the child's first request on; the CHILD_SCRIPT64 marker
 * makes RoutingProvider script `RETAINED_READS` identical `read` calls of `file` in the child's own turn, then answer CHILD_OK. */
const retainedPrompt = (file: string): string => `C14G_{n}x ${scriptLine(Array.from({ length: RETAINED_READS }, () => ({ tool: "read", input: { path: file } })), "CHILD_OK")}`;
/** Probe env of the C14 hosts; the child prompt names a file of the host's project, so it is resolved in `prepare` (see {@link ProbeEnv}). Children use the non-default agent
 * `cpx-child` and an explicit model, so the contract "agent and model are honoured for retained launches" is observable. */
const retainedEnvFor = (count: number, relaunchMs: number | undefined, extra: Readonly<Record<string, string>> = {}, moved = false): ProbeEnv => project => ({
  CPX_PROBE_TOOL_URL: pathToFileURL(path.join(ROOT, "node_modules", "@opencode-ai", "plugin", "dist", "tool.js")).href, CPX_PROBE_RETAINED_COUNT: String(count),
  ...(relaunchMs === undefined ? {} : { CPX_PROBE_RELAUNCH_MS: String(relaunchMs) }),
  // QA-0.1-19 (`moved`): the probe's `progress` waits 2 s and moves each child to MOVED_DIR; the child then reads RETAINED_NAME by a RELATIVE path, which resolves
  // to a different file (MOVED_MARKER) in the moved directory than in the project directory (PROJECT_MARKER), so the content says where the read was resolved.
  ...(moved ? { CPX_PROBE_MOVE_DIR: path.join(project, MOVED_DIR) } : {}),
  CPX_PROBE_CHILD_PROMPT: retainedPrompt(moved ? RETAINED_NAME : path.join(project, RETAINED_NAME)), CPX_PROBE_CHILD_AGENT: CHILD, CPX_PROBE_CHILD_MODEL: `${SONNET}#low`, ...extra,
});
const retainedEnv: ProbeEnv = retainedEnvFor(RETAINED_COUNT, 60_000, {}, true);
/** Host options of the C14 hosts: router ENFORCED (guards live), the harness probe's lifecycle log (permission evaluations), the read target in the project. */
const retainedHostOptions = (overrides: Partial<HostOptions> = {}): HostOptions => ({
  ...BASE, overrides: { enforcement: { mode: "enforced" } }, probe: { lifecycle: true },
  prepare: async ({ project }) => {
    await writeFile(path.join(project, RETAINED_NAME), `${PROJECT_MARKER}\n`);
    await mkdir(path.join(project, MOVED_DIR), { recursive: true });
    await writeFile(path.join(project, MOVED_DIR, RETAINED_NAME), `${MOVED_MARKER}\n`);
  }, ...overrides,
});
/** Text of the router's duplicate-read guard refusal (ADR 0007 C14). */
const DUPLICATE_READ_REFUSAL = /DENIED: you already ran this exact read/;
/** Per retained child: the agent / model it ACTUALLY ran with (session record, provider request headers and bodies), the tool results the model got back, and the router-only
 * observable: a router guard refusal text (`DENIED: …`) in a tool result, which only the router can produce (the control host without the router never shows one). */
async function childContracts(host: RoutingHost, ids: readonly string[]): Promise<Obj[]> {
  const hooks = await host.hooks();
  return Promise.all(ids.map(async id => {
    const mine = front(host).requests.filter(r => hdr(r, "x-proof-session") === id && hdr(r, "x-proof-kind") === "primary");
    const results = mine.filter(r => lastIsToolResult(r)).map(r => toolResultText(r));
    const refusals = results.filter(t => /DENIED:|Refused/.test(t));
    // QA-0.1-23f: the duplicate-read guard's own text (ADR 0007 C14: `DENIED: you already ran this exact read …`), counted separately from any other refusal.
    const duplicateReadRefusals = results.filter(t => DUPLICATE_READ_REFUSAL.test(t));
    const session = await host.client.session.get({ sessionID: id }).then(g => ({ agent: g.agent, parentID: g.parentID, model: g.model ? ref(g.model) : undefined }), error => ({ error: String(error) }));
    return {
      sessionID: id, session, wireModels: [...new Set(mine.map(r => str(obj(r.body).model)))], catalogModels: [...new Set(mine.map(r => hdr(r, "x-proof-model")))],
      providerRequests: mine.length, toolResults: results.length, toolResultSamples: results.slice(0, 3).map(t => t.slice(0, 160)),
      routerRefusals: refusals.length, duplicateReadRefusals: duplicateReadRefusals.length, firstRefusal: refusals[0]?.slice(0, 300),
      readHooksBefore: hooks.filter(h => h.sessionID === id && h.hook === "before" && h.tool === "read").length,
      readHooksAfterOk: hooks.filter(h => h.sessionID === id && h.hook === "after" && h.tool === "read" && h.status === "completed").length,
    };
  }));
}
/** A light C14 host (3 children, no relaunch): used as the CONTROL (`withoutRouter`: same launch, no router) and for the retained-`signal` variant. */
async function lightRetained(o: Observation, tag: string, options: HostOptions, extraEnv: Readonly<Record<string, string>>, parkMs: number): Promise<Obj> {
  let summary: Obj = {};
  await withHost(tag, "retained-launch", o, async s => {
    const { host } = s;
    const root = await host.newRoot(`${tag} root`);
    const gates = new Gates(host, root, tokensOf("C14G", LIGHT_COUNT));
    await host.prompt(root, `READ_ONLY_PROBE=${JSON.stringify({ tool: "cpx_probe_capture", input: {} })}`);
    const parked = await tryWait(`${LIGHT_COUNT} retained children parked (${tag})`, () => (gates.arrivals.filter(a => a.session !== root).length >= LIGHT_COUNT ? true : undefined), parkMs, {
      stop: async () => { const err = (await probeLines(s.probeFile)).find(l => l.kind === "retained-launch-error"); return err ? `retained launch error: ${json(clip(err, 300))}` : await hostFault(s); },
      state: () => ({ parkedChildren: gates.arrivals.filter(a => a.session !== root).length, wanted: LIGHT_COUNT, peakWaiting: gates.peakWaiting }),
    });
    const peakWaiting = gates.peakWaiting;
    gates.releaseAll();
    const results = await tryWait(`${LIGHT_COUNT} launch results (${tag})`, async () => { const ls = (await probeLines(s.probeFile)).filter(l => l.kind === "retained-launch-result"); return ls.length >= LIGHT_COUNT ? ls : undefined; }, 90_000, {
      stop: async () => { const err = (await probeLines(s.probeFile)).find(l => l.kind === "retained-launch-error"); return err ? `retained launch error: ${json(clip(err, 300))}` : await hostFault(s); },
      state: async () => ({ results: (await probeLines(s.probeFile)).filter(l => l.kind === "retained-launch-result").length, wanted: LIGHT_COUNT, parked: parked === true }),
    });
    // A launch answers `running` since 2.3 (the child runs detached): the children's reads / refusals are read once every child ended; one that ends other than `succeeded` stops the wait at once.
    const launched = (await probeLines(s.probeFile)).filter(l => l.kind === "retained-launch-result");
    const childrenEnded = await awaitChildrenEnd(s, `${LIGHT_COUNT} retained children (${tag}) to end succeeded`, launched.map(l => str(l.childSessionID)).filter((x): x is string => x !== undefined), TERMINAL.ok, 120_000);
    const lines = await probeLines(s.probeFile);
    const launchResults = lines.filter(l => l.kind === "retained-launch-result");
    const ids = [...new Set(launchResults.map(l => str(l.childSessionID)).filter((x): x is string => x !== undefined))];
    o.relied.push(...lines.filter(l => l.kind === "retained-launch-batch"));
    summary = {
      tag, withoutRouter: options.withoutRouter === true, parked: parked === true, peakWaiting, resultsReturned: results !== undefined, childrenEnded: childrenEnded?.map(l => l.kind) ?? null,
      batchLine: clip(lines.find(l => l.kind === "retained-launch-batch"), 900),
      results: launchResults.map(l => ({ n: l.n, ok: l.ok, status: l.status, error: l.error, name: l.name, childSessionID: l.childSessionID })),
      children: await childContracts(host, ids),
    };
  }, options, retainedEnvFor(LIGHT_COUNT, undefined, extraEnv));
  return summary;
}

d("C14 launch with a retained tool context outside any LLM tool call", () => {
  it("captures the context in cpx_probe_capture, ends the turn, and records the probe's launches (now and 60 s later)", async () => {
    await observeContract("C14", async o => {
      await withHost("C14", "retained-launch", o, async s => {
        const { host } = s;
        const retainedFile = path.join(host.project, RETAINED_NAME);
        const root = await host.newRoot("C14 root");
        // QA-5 (O3): batch 1 is parked by `Gates` (not a timed hold) until all RETAINED_COUNT children's first provider requests are waiting at once, then released.
        const gates = new Gates(host, root, tokensOf("C14G", RETAINED_COUNT));
        const arrivals = gates.stamps;
        const ids = async () => (await host.client.session.context({ sessionID: root })).map(m => str(m.id) ?? str(m.type));
        await host.prompt(root, `READ_ONLY_PROBE=${JSON.stringify({ tool: "cpx_probe_capture", input: {} })}`);
        // Fail fast: a launch error, a probe error or a scripted-provider / front error never heals by waiting.
        const launchFault = async (): Promise<string | undefined> => { const err = (await probeLines(s.probeFile)).find(l => l.kind === "retained-launch-error"); return err ? `retained launch error: ${json(clip(err, 300))}` : await hostFault(s); };
        const parkedState = async (): Promise<unknown> => ({ parkedChildren: gates.arrivals.filter(a => a.session !== root).length, wanted: RETAINED_COUNT, peakWaiting: gates.peakWaiting });
        const parked = await tryWait(`${RETAINED_COUNT} retained children parked at the provider`, () => (gates.arrivals.filter(a => a.session !== root).length >= RETAINED_COUNT ? true : undefined), 90_000, { stop: launchFault, state: parkedState });
        const peakWaiting = gates.peakWaiting;
        const parkedSessions = new Set(gates.arrivals.map(a => a.session)).size;
        gates.releaseAll();
        const history: Obj = { afterCaptureTurn: await ids() };
        const batchDone = (batch: number) => async () => { const ls = (await probeLines(s.probeFile)).filter(l => l.kind === "retained-launch-result" && l.batch === batch); return ls.length >= RETAINED_COUNT ? ls : undefined; };
        const batchState = (batch: number) => async (): Promise<unknown> => { const ls = (await probeLines(s.probeFile)).filter(l => l.kind === "retained-launch-result" && l.batch === batch); return { results: ls.length, wanted: RETAINED_COUNT, statuses: ls.map(l => l.ok === true ? l.status : `error:${String(l.name)}`) }; };
        const first = await tryWait("batch 1 results", batchDone(1), 120_000, { stop: launchFault, state: batchState(1) });
        history.afterBatch1 = await ids();
        const second = await tryWait("batch 2 (relaunch after 60 s) results", batchDone(2), 180_000, { stop: launchFault, state: batchState(2) });
        history.afterBatch2 = await ids();
        // Since 2.3 a launch with a retained context answers `ok` / `status: "running"` once the child is created and `progress` returned (the child then runs detached), so the children's own
        // work (reads, refusals, completions) is only read once EVERY child has ended; one that ends other than `succeeded` stops the wait at once.
        const launchedIDs = [...new Set((await probeLines(s.probeFile)).filter(l => l.kind === "retained-launch-child" || l.kind === "retained-launch-result").map(l => str(l.childSessionID)).filter((x): x is string => x !== undefined))];
        const childrenEnded = await awaitChildrenEnd(s, `all ${RETAINED_COUNT * 2} retained children (launched ${launchedIDs.length}) to end succeeded`, launchedIDs, TERMINAL.ok, 180_000);
        await waitIdle(host, root, 60_000); // the completions of detached children wake the parent; its history is read once that turn ended
        history.final = await ids();
        const lines = await probeLines(s.probeFile);
        const retained = lines.filter(l => l.kind.startsWith("retained-") || l.kind === "probe-error");
        o.relied.push(...retained.slice(0, 12));
        const childIDs = [...new Set(retained.map(l => str(l.childSessionID) ?? str(l.seenInProgress)).filter((x): x is string => x !== undefined))];
        const byBatch = (batch: number) => retained.filter(l => l.batch === batch);
        o.observed.registration = { toolRegistered: clip(lines.find(l => l.kind === "retained-tool-registered"), 400), capture: clip(lines.find(l => l.kind === "retained-capture"), 600), probeErrors: clip(lines.filter(l => l.kind === "probe-error"), 600) };
        o.observed.launches = [1, 2].map(batch => ({
          batch, batchLine: clip(byBatch(batch).find(l => l.kind === "retained-launch-batch"), 600),
          attempts: byBatch(batch).filter(l => l.kind === "retained-launch-attempt").map(l => ({ n: l.n, t: l.t })),
          childrenSeen: byBatch(batch).filter(l => l.kind === "retained-launch-child").map(l => ({ n: l.n, t: l.t, childSessionID: l.childSessionID })),
          results: byBatch(batch).filter(l => l.kind === "retained-launch-result").map(l => ({ n: l.n, t: l.t, ok: l.ok, childSessionID: l.childSessionID, status: l.status, output: l.output, error: l.error, name: l.name })),
          errors: byBatch(batch).filter(l => l.kind === "retained-launch-error").map(l => clip(l, 400)),
          delivered: batch === 1 ? first !== undefined : second !== undefined,
        }));
        o.observed.childrenRan = Object.fromEntries(childIDs.map(id => [id, front(host).requests.filter(r => hdr(r, "x-proof-session") === id).map(r => ({ index: r.index, arrivedAt: arrivals.get(r.index), served: r.served }))]));
        // Batch 1 only: every child's first request is parked by Gates until all are waiting; peakWaiting is the number of provider requests parked at the same moment.
        o.observed.concurrency = {
          launched: RETAINED_COUNT, allParked: parked === true, peakWaiting, parkedSessions,
          arrivals: gates.arrivals.map(a => ({ token: a.token, at: a.at, releasedAt: a.releasedAt })),
        };
        // QA-12: what the probe changes in the retained context for its launches (the batch lines record signal / progress replacement and the retained signal's state).
        const batchLine = byBatch(1).find(l => l.kind === "retained-launch-batch");
        o.observed.launchContext = {
          signalReplaced: batchLine?.signalReplaced, progressReplaced: batchLine?.progressReplaced, retainedSignalType: batchLine?.retainedSignalType,
          retainedSignalAbortedAtLaunch: batchLine?.retainedSignalAbortedAtLaunch, requestedAgent: batchLine?.requestedAgent, requestedModel: batchLine?.requestedModel,
          note: "the probe launches with its own 300 s AbortController as `signal` and a recording `progress`; the `retainedSignal` host below launches with the retained signal itself",
        };
        o.observed.childContract = await childContracts(host, childIDs);
        const toolLines = lines.filter(l => (l.kind === "execute.before" || l.kind === "execute.after") && typeof l.sessionID === "string" && childIDs.includes(l.sessionID));
        const harnessHooks = (await host.hooks()).filter(h => childIDs.includes(h.sessionID));
        const hostEvents = await host.events();
        const decisions = await host.decisionRows();
        const sentInput = { path: RETAINED_NAME }; // relative: resolved against the directory the child was moved to (QA-0.1-19)
        // The child's prompt makes the fixture emit a `read` call (READ_ONLY_PROBE marker) in the child's own turn: those calls pass through the router's hooks
        // (loaded first), then this file's probe, then the harness probe (loaded last, so it sees what the earlier hooks left).
        const perChild = childIDs.map(id => {
          const probe = toolLines.filter(l => l.sessionID === id);
          const harness = harnessHooks.filter(h => h.sessionID === id);
          const mine = front(host).requests.filter(r => hdr(r, "x-proof-session") === id && hdr(r, "x-proof-kind") === "primary");
          const toolResultRequest = mine.find(r => lastIsToolResult(r));
          const lifecycleEvents = hostEvents.filter(e => e.type === "probe.lifecycle" && e.sessionID === id);
          const contextTimes = lifecycleEvents.filter(e => e.point === "context").map(e => e.__t).filter((t): t is number => typeof t === "number");
          const toolTimes = harness.filter(h => h.hook === "before").map(h => h.__t);
          return {
            sessionID: id, agent: harness[0]?.agent,
            probeBefore: probe.filter(l => l.kind === "execute.before").map(l => ({ tool: l.tool, argKeys: l.argKeys, args: l.args, agent: l.agent, t: l.t })),
            probeAfter: probe.filter(l => l.kind === "execute.after").map(l => ({ tool: l.tool, status: l.status, contentText: l.contentText, outputText: l.outputText, error: l.error, t: l.t })),
            harnessRouterSeen: harness.map(h => ({ hook: h.hook, tool: h.tool, callID: h.callID, agent: h.agent, input: clip(h.input, 400), status: h.status, result: clip(h.result, 600), error: clip(h.error, 400) })),
            inputUnchangedByRouter: harness.filter(h => h.hook === "before").map(h => json(h.input) === json(sentInput)),
            permissionEvaluations: lifecycleEvents.filter(e => e.point === "evaluate").map(e => ({ action: e.action, resources: clip(e.resources, 300), effectIn: e.effectIn, effectOut: e.effectOut, messageIn: e.messageIn, denied: e.denied })),
            firstContext: lifecycleEvents.filter(e => e.point === "context").map(e => ({ agent: e.agent, messageCount: arr(e.messages).length, options: clip(e.options, 300) })),
            childProviderRequests: mine.map(r => ({ index: r.index, arrivedAt: arrivals.get(r.index), lastIsToolResult: lastIsToolResult(r), toolNames: arr(obj(r.body).tools).map(t => str(obj(t).name)) })),
            modelGotToolResult: toolResultRequest ? toolResultText(toolResultRequest).slice(0, 300) : null,
            routerDecisionRows: decisions.filter(row => json(row).includes(id)).length,
            // D14: the context hook (agent / model binding) must have run for the child BEFORE its first tool call; `__t` = harness clock (Date.now) of the lifecycle event / hook record.
            firstContextAt: contextTimes.length > 0 ? Math.min(...contextTimes) : undefined,
            firstToolAt: toolTimes.length > 0 ? Math.min(...toolTimes) : undefined,
            firstContextBeforeFirstTool: contextTimes.length > 0 && toolTimes.length > 0 ? Math.min(...contextTimes) < Math.min(...toolTimes) : undefined,
          };
        });
        const triggered = perChild.some(c => c.probeBefore.some(b => b.tool === "read"));
        o.observed.hooksForChildren = {
          childPrompt: retainedPrompt(RETAINED_NAME), file: retainedFile, movedFile: path.join(host.project, MOVED_DIR, RETAINED_NAME),
          childPromptCanTriggerTool: triggered, probeHookLinesForChildren: toolLines.length, harnessHookRecordsForChildren: harnessHooks.length,
          tools: [...new Set([...toolLines.map(l => l.tool), ...harnessHooks.map(h => h.tool)])],
          // NOT router evidence: the harness probe's own evaluate hook (lifecycle) also produces permission evaluations. The router-only observable is `childContract[*].routerRefusals`, measured against `control`.
          anyPermissionOrDecisionEvidence: perChild.some(c => c.permissionEvaluations.length > 0 || c.routerDecisionRows > 0 || c.harnessRouterSeen.some(h => h.hook === "after" && json(h.result).includes("router"))),
          routerLogLines: host.routerLogLines().slice(-10).map(l => l.slice(0, 300)),
          subagentHooksOnRootAfterCapture: lines.filter(l => (l.kind === "execute.before" || l.kind === "execute.after") && l.tool === "subagent" && l.sessionID === root).length,
          perChild,
        };
        // QA-0.1-19 (launcher A binding timing): per batch and child, the probe's `progress` (called -> 2 s delay -> session.move -> resolved) against the child's first context hook
        // (probe clock, one process), and where the child's relative `read` resolved (content marker of the file the model got back).
        const ofChild = (kind: string, c: ProbeLine): ProbeLine | undefined => lines.find(l => l.kind === kind && l.batch === c.batch && l.n === c.n);
        const progressBatch = (batch: number): Obj => ({
          batch,
          children: lines.filter(l => l.kind === "retained-progress-called" && l.batch === batch).map(c => {
            const resolved = ofChild("retained-progress-resolved", c);
            const move = ofChild("retained-progress-move", c);
            const contextTimes = lines.filter(l => l.kind === "context" && l.sessionID === c.childSessionID).map(l => l.t);
            const firstContextAt = contextTimes.length > 0 ? Math.min(...contextTimes) : undefined;
            return {
              n: c.n, childSessionID: c.childSessionID, progressCalledAt: c.t, progressResolvedAt: resolved?.t, firstContextAt,
              progressTookMs: resolved ? resolved.t - c.t : undefined, contextMinusResolvedMs: resolved && firstContextAt !== undefined ? firstContextAt - resolved.t : undefined,
              resolvedBeforeFirstContext: resolved && firstContextAt !== undefined ? resolved.t <= firstContextAt : undefined,
              moveStatus: move?.status, moveInput: move?.input, moveResult: move?.result, moveDirectoryAfter: move?.directoryAfter, moveError: move?.error, moveGetError: move?.getError,
            };
          }),
        });
        const movedReads = childIDs.map(id => {
          const texts = front(host).requests.filter(r => hdr(r, "x-proof-session") === id && hdr(r, "x-proof-kind") === "primary" && lastIsToolResult(r)).map(r => toolResultText(r));
          return { sessionID: id, toolResults: texts.length, inMovedDir: texts.filter(t => t.includes(MOVED_MARKER)).length, inProjectDir: texts.filter(t => t.includes(PROJECT_MARKER)).length, firstResult: texts[0]?.slice(0, 200) };
        });
        const markerSeen = movedReads.every(r => r.inMovedDir + r.inProjectDir > 0);
        o.observed.progressBinding = {
          moveDir: path.join(host.project, MOVED_DIR), delayMs: 2000, readPath: RETAINED_NAME, batches: [1, 2].map(progressBatch), reads: movedReads,
          moveReadObservable: movedReads.length === RETAINED_COUNT * 2 && markerSeen,
          moveReadUnobservableReason: movedReads.length !== RETAINED_COUNT * 2 ? `${movedReads.length} children seen instead of ${RETAINED_COUNT * 2}` : markerSeen ? undefined : "the read tool result of at least one child carries neither the moved-directory nor the project-directory file marker (see reads[].firstResult)",
          allReadsInMovedDir: movedReads.every(r => r.inMovedDir >= 1 && r.inProjectDir === 0),
        };
        const kids = await host.children(root);
        // What the retained launches added to the parent's history (read after every child ended and the parent's wake turn finished). 2.0.x: nothing. 2.3+: the host reports each detached child to
        // its parent like any background child: one `synthetic` message (metadata.source subagent, childID) per child, then the parent's wake turn (`assistant` + `idle`). The probe's children are
        // NOT the router's runner children (those are redacted to RUNNER_CHILD_REPORT_TEXT at the wire, src/compat/v2-hooks.ts), so the raw reports are expected here.
        const baselineIDs = new Set(list(history.afterCaptureTurn).map(String));
        const finalContext = await host.client.session.context({ sessionID: root });
        const parentAdded = finalContext.filter(m => !baselineIDs.has(str(m.id) ?? str(m.type) ?? "")).map(m => ({ id: str(m.id), type: str(m.type), source: str(obj(m.metadata).source), childID: str(obj(m.metadata).childID), state: str(obj(m.metadata).state) }));
        o.observed.childrenEnded = { expected: launchedIDs.length, ended: childrenEnded?.length ?? 0, kinds: childrenEnded?.map(l => l.kind) ?? [] };
        o.observed.parentHistory = { ...history, added: parentAdded, retainedChildIDs: childIDs, unchangedAcrossLaunches: json(history.afterCaptureTurn) === json(history.afterBatch1) && json(history.afterBatch1) === json(history.afterBatch2) && json(history.afterBatch2) === json(history.final), childrenListedUnderRoot: kids.map(k => ({ id: k.id, parentID: k.parentID, agent: k.agent })), session: await sessionState(host, root) };
        // QA-0.1-23g positive control (last step, so it changes neither the parent history nor the children list recorded above): this very host (same router, same decision log) writes
        // decision rows for an ORDINARY subagent call made by the root; only then does `routerDecisionRows === 0` for the retained children mean "the retained launch is invisible to the
        // router" and not "this host writes no decision rows at all". The host runs engine "shadow" (BASE), so rows ARE written; but the persister flushes the first write at once and
        // then at most every 30 s (D15), so a read right after the call sees none: the rows are awaited by polling the log (RoutingHost's decision-row waiter), never by a fixed sleep.
        const rowsBeforeControl = (await host.decisionRows()).length;
        const controlStartedAt = Date.now();
        const controlCall = await host.call(root, "subagent", childInput("C14POS", false));
        // A fresh dispatch's row names no child (`childSessionID: null`, dispatch.ts) and may not carry the call id: it is attributed by id when it has one, else as a `dispatch` row of
        // the root written at or after the control call started (the retained launches ran before it and have no root-session dispatch).
        const isControlRow = (row: unknown): boolean => {
          const r = obj(row);
          const ts = typeof r.ts === "string" ? Date.parse(r.ts) : Number.NaN;
          return (controlCall.childID !== undefined && json(row).includes(controlCall.childID)) || json(row).includes(controlCall.callID)
            || (r.sessionID === root && r.step === "dispatch" && ts >= controlStartedAt);
        };
        let rowsAfterControl = await host.decisionRows();
        let controlWaitError: string | undefined;
        if (!rowsAfterControl.some(isControlRow)) {
          try {
            rowsAfterControl = await host.waitForRows("C14 decision row of the ordinary subagent call", rows => rows.some(isControlRow), 45_000);
          } catch (error) {
            controlWaitError = String(error); // recorded: the check below then fails with rowsForOrdinaryCall 0 after the persister's full flush interval
            rowsAfterControl = await host.decisionRows();
          }
        }
        const controlRows = rowsAfterControl.filter(isControlRow);
        // The persister writes in order: once the control's row is on disk, every row queued before it (the retained children's, were there any) is on disk too. The per-child count is
        // therefore taken from THIS read, not from the earlier one (which could precede the persister's 30 s flush).
        for (const c of perChild) c.routerDecisionRows = rowsAfterControl.filter(row => json(row).includes(c.sessionID)).length;
        o.observed.decisionRowControl = {
          childID: controlCall.childID, callID: controlCall.callID, engine: "shadow (BASE routing.engine)", rowsTotalBefore: rowsBeforeControl, rowsTotalAfter: rowsAfterControl.length,
          rowsForOrdinaryCall: controlRows.length, retainedChildRowsAfterFlush: perChild.map(c => c.routerDecisionRows), waitError: controlWaitError, sample: clip(controlRows[0], 500), // waitError set: no row for the ordinary call within 45 s (> the 30 s flush interval)
        };
      }, retainedHostOptions(), retainedEnv);
      // QA-2a CONTROL: the same launch on a host WITHOUT the router. Anything the router adds to a retained child (guard refusals) is absent here.
      o.observed.control = await lightRetained(o, "C14-control", retainedHostOptions({ withoutRouter: true }), {}, 60_000);
      // QA-12: the same launch with the RETAINED context's own `signal` instead of the probe's controller (the capture call has ended by then).
      o.observed.retainedSignal = await lightRetained(o, "C14-signal", retainedHostOptions(), { CPX_PROBE_USE_RETAINED_SIGNAL: "1" }, 30_000);
    });
  }, 1_200_000);
});

// ---------------------------------------------------------------------------- C15 ----
/** The compaction window: the messages the compaction hook received (ids / roles / first text) against the session's stored history snapshot taken just before `compact()`. */
function compactionWindow(hook: ProbeLine | undefined, before: readonly Obj[]): Obj {
  const sent = arr(hook?.messages).map(obj);
  const sentIds = sent.map(m => str(m.id));
  return {
    hookFired: hook !== undefined, hookMessageCount: sent.length,
    hookMessages: sent.map(m => ({ id: str(m.id), role: str(m.role), partCount: m.partCount, text: str(arr(m.texts)[0])?.slice(0, 120), otherPartTypes: arr(m.other).map(x => str(obj(x).type)) })),
    storedBeforeCount: before.length,
    storedBefore: before.map(m => ({ id: str(m.id), type: str(m.type), role: str(m.role), snippet: json(m).slice(0, 120) })),
    storedIdsInHook: before.filter(m => str(m.id) !== undefined && sentIds.includes(str(m.id))).map(m => str(m.id)),
    storedIdsNotInHook: before.filter(m => str(m.id) !== undefined && !sentIds.includes(str(m.id))).map(m => ({ id: str(m.id), type: str(m.type), role: str(m.role) })),
    hookIdsNotInStored: sentIds.filter(id => id !== undefined && !before.some(m => str(m.id) === id)),
  };
}
d("C15 compaction hook: can a plugin rewrite the compaction request", () => {
  it("puts CPX_HELD_ORIGINAL in the history, compacts, and records the hook, the provider request and the stored summary", async () => {
    await observeContract("C15", async o => {
      await withHost("C15", "rewrite-compaction", o, async s => {
        const { host } = s;
        const { arrivals } = instrument(host);
        const root = await host.newRoot("C15 root");
        // O5: the host rejects a summary that does not follow its template. RoutingProvider answers `final` of a `CHILD_SCRIPT64` marker found in the
        // history (no steps), and the compaction request carries that history, so the compaction reply is the template-conforming COMPACTION_SUMMARY.
        await host.prompt(root, `C15 first note CPX_HELD_ORIGINAL ${scriptLine([], COMPACTION_SUMMARY)}`);
        await host.prompt(root, "C15 second note");
        // (a) snapshot of the stored context BEFORE compact(): after a successful compaction `context()` returns only the compacted view.
        const preContext = await host.client.session.context({ sessionID: root });
        const compact = sessionMethod(host, "compact");
        const requestsBefore = front(host).requests.length;
        let compactResult: unknown;
        let compactError: string | undefined;
        const calledAt = Date.now();
        if (compact) { try { compactResult = await compact({ sessionID: root }); } catch (error) { compactError = String(error); } }
        const hook = await tryWait(`the probe's compaction hook line of root ${root}`, async () => (await probeLines(s.probeFile)).find(l => l.kind === "compaction" && l.t >= calledAt), 60_000, { stop: () => compactionFault(s, root), state: () => compactionState(s, root) });
        const sent = await tryWait("a provider request after compact()", () => (front(host).requests.length > requestsBefore ? true : undefined), 60_000, { stop: () => compactionFault(s, root), state: async () => ({ requestsSince: front(host).requests.length - requestsBefore, compactError, compaction: await compactionState(s, root) }) });
        const idle = await waitIdle(host, root, 90_000);
        const lines = await probeLines(s.probeFile);
        const hooks = lines.filter(l => l.kind === "compaction" || l.kind === "rewrite-compaction" || l.kind === "compaction-hook-available");
        o.relied.push(...hooks);
        const requests = front(host).requests.slice(requestsBefore);
        // QA-0.1-11: success is `status === "completed"` of the compaction record; there is no "any non-failed status after a timeout" branch.
        const settledContext = await tryWait("the compaction record to reach status completed", async () => {
          const c = await host.client.session.context({ sessionID: root });
          const records = c.filter(m => m.type === "compaction");
          return records.length > 0 && records.every(m => m.status === "completed") ? c : undefined;
        }, 60_000, { stop: () => compactionFault(s, root), state: () => compactionState(s, root) });
        const stored = settledContext ?? await host.client.session.context({ sessionID: root });
        const compactionRecords = stored.filter(m => m.type === "compaction");
        const compactionRequest = requests.find(r => hdr(r, "x-proof-kind") === "compaction");
        o.observed.compaction = {
          // O5: a successful compaction. `status` and `error` are the host's own record; the request is the one the host sent with kind "compaction".
          records: compactionRecords.map(m => clip({ status: m.status, reason: m.reason, error: m.error, summary: m.summary }, 700)),
          statuses: compactionRecords.map(m => str(m.status)),
          succeeded: compactionRecords.length > 0 && compactionRecords.every(m => m.status === "completed" && m.error === undefined),
          requestKind: compactionRequest ? hdr(compactionRequest, "x-proof-kind") : null, requestIndex: compactionRequest?.index,
          requestHasPlaceholder: compactionRequest ? json(compactionRequest.body).includes("CPX_HELD_PLACEHOLDER") : null,
          requestHasOriginal: compactionRequest ? json(compactionRequest.body).includes("CPX_HELD_ORIGINAL") : null,
          placeholderLeaf: compactionRequest ? stringPaths(compactionRequest.body, /CPX_HELD_PLACEHOLDER/)[0] : null,
          // Recorded only, NOT asserted (QA-0.1-11): it holds by construction, the summary is the scripted COMPACTION_SUMMARY, which never contains the original text.
          summaryHasOriginal: json(compactionRecords).includes("CPX_HELD_ORIGINAL"),
          summaryTexts: compactionRecords.map(m => textsOf(m).map(t => t.slice(0, 200))),
        };
        o.observed.compactionWindow = compactionWindow(hook, preContext); // which turns the host put into the compaction request
        o.observed.api = { compactOnClient: compact !== undefined, via: "host.client.session.compact({ sessionID })", result: clip(compactResult, 600), error: compactError };
        o.observed.hook = {
          available: lines.find(l => l.kind === "compaction-hook-available")?.["compaction-hook-available"], fired: hook !== undefined,
          compactionLines: lines.filter(l => l.kind === "compaction").map(l => ({ t: l.t, sessionID: l.sessionID, agent: l.agent, messageCount: l.messageCount, hasResult: l.hasResult, messages: clip(l.messages, 500), hasSystem: l.hasSystem })),
          rewriteLines: lines.filter(l => l.kind === "rewrite-compaction").map(l => ({ t: l.t, did: l.did, replacements: l.replacements })),
        };
        o.observed.provider = {
          requestSentAfterCompact: sent === true, rootIdleAfter: idle === true,
          requests: requests.map(r => ({
            index: r.index, session: hdr(r, "x-proof-session"), kind: hdr(r, "x-proof-kind"), arrivedAt: arrivals.get(r.index), served: r.served, messageCount: bodyMessages(r).length,
            hasOriginal: json(r.body).includes("CPX_HELD_ORIGINAL"), hasPlaceholder: json(r.body).includes("CPX_HELD_PLACEHOLDER"),
            originalPaths: stringPaths(r.body, /CPX_HELD_ORIGINAL/), placeholderPaths: stringPaths(r.body, /CPX_HELD_PLACEHOLDER/), lastMessage: clip(bodyMessages(r).at(-1), 500),
          })),
        };
        // (b) the full stored message log after compaction, if a client API returns it: `message.list` (MessageListInput: sessionID, limit, order, cursor, type)
        // and `session.export` (SessionExportInput). `session.log` (an event stream) is not read: following it could block.
        const apis: Obj = {};
        for (const [name, group, method, input] of [["message.list", "message", "list", { sessionID: root, limit: 500, order: "asc" }], ["session.export", "session", "export", { sessionID: root }]] as const) {
          const answer = await clientCall(host, group, method, input);
          const text = answer.status === "ok" ? json(answer.value) : "";
          apis[name] = { status: answer.status, error: answer.status === "error" ? answer.error : undefined, bytes: text.length, hasOriginal: text.includes("CPX_HELD_ORIGINAL"), hasPlaceholder: text.includes("CPX_HELD_PLACEHOLDER"), hasCompactionRecord: /"type":"compaction"/.test(text), originalPaths: answer.status === "ok" ? stringPaths(answer.value, /CPX_HELD_ORIGINAL/).slice(0, 5) : [] };
        }
        o.observed.fullLog = {
          apis, anyApiReturnsPreCompaction: Object.values(apis).some(a => at(a, "hasOriginal") === true),
          note: "context() after a successful compaction returns only the compacted view; the pre-compaction evidence is the snapshot taken before compact() and, where an API below returns it, the full log",
        };
        o.observed.preCompaction = {
          messageCount: preContext.length, hasOriginal: json(preContext).includes("CPX_HELD_ORIGINAL"), hasPlaceholder: json(preContext).includes("CPX_HELD_PLACEHOLDER"),
          originalPaths: stringPaths(preContext, /CPX_HELD_ORIGINAL/), types: preContext.map(m => str(m.type)),
        };
        o.observed.stored = {
          messageCount: stored.length, hasOriginal: json(stored).includes("CPX_HELD_ORIGINAL"), hasPlaceholder: json(stored).includes("CPX_HELD_PLACEHOLDER"),
          messages: stored.map((m, i) => ({ i, type: str(m.type), role: str(m.role), hasOriginal: json(m).includes("CPX_HELD_ORIGINAL"), hasPlaceholder: json(m).includes("CPX_HELD_PLACEHOLDER"), snippet: json(m).slice(0, 300) })),
          summaryLike: clip(stored.filter(m => /compact|summary/i.test(json(m).slice(0, 300))), 1200),
        };
      });
      // QA-0.1-11 variant: the compacted session holds a REAL background `<subagent …>` completion; both rewrite modes are active in one probe.
      await withHost("C15-real", "rewrite-completion+compaction", o, async s => {
        const { host } = s;
        // RoutingProvider answers the `final` of the LAST `CHILD_SCRIPT64` user text in the request's history (SPIKE_CALL texts never count), and the host sends only the
        // older part of the history to the compaction model (the latest turn is retained), so the script note is the root's FIRST turn: every later reply of the session,
        // the compaction reply included, is the template-conforming COMPACTION_SUMMARY (as in the main variant, whose first prompt carries the script).
        const bg = await launchBackground(s, "C15R_HOLD", 1_500, async root => { await host.prompt(root, `C15R note ${scriptLine([], COMPACTION_SUMMARY)}`); });
        const childEnd = await awaitChildEnd(s, bg.childID, o);
        const wake = await observeWake(s, bg, 30_000);
        const stored = await tryWait(`the real completion envelope of child ${String(bg.childID)} in the parent's stored history`, async () => { const v = await storedView(host, bg.root); return v.envelopes.length > 0 ? v : undefined; }, 30_000, {
          stop: () => hostFault(s), state: async () => ({ storedTypes: (await storedView(host, bg.root)).messages.map(m => m.type), childEnd, parentWoke: wake !== undefined }),
        });
        // The host compacts everything except the LATEST turn (observed: with the completion as the latest turn the compaction request held only the first note and its reply),
        // so one more plain turn (its reply is the session script's COMPACTION_SUMMARY) makes the completion part of the compacted window.
        await host.prompt(bg.root, "C15R closing turn");
        const closingIdle = await waitIdle(host, bg.root, 60_000);
        const preContext = await host.client.session.context({ sessionID: bg.root });
        const compact = sessionMethod(host, "compact");
        const requestsBefore = front(host).requests.length;
        const calledAt = Date.now();
        let compactError: string | undefined;
        if (compact) { try { await compact({ sessionID: bg.root }); } catch (error) { compactError = String(error); } }
        const hook = await tryWait(`the probe's compaction hook line (real completion, root ${bg.root})`, async () => (await probeLines(s.probeFile)).find(l => l.kind === "compaction" && l.sessionID === bg.root && l.t >= calledAt), 60_000, { stop: () => compactionFault(s, bg.root), state: () => compactionState(s, bg.root) });
        const settled = await tryWait("the compaction record (real completion) to reach status completed", async () => {
          const c = await host.client.session.context({ sessionID: bg.root });
          const records = c.filter(m => m.type === "compaction");
          return records.length > 0 && records.every(m => m.status === "completed") ? c : undefined;
        }, 90_000, { stop: () => compactionFault(s, bg.root), state: () => compactionState(s, bg.root) });
        const after = settled ?? await host.client.session.context({ sessionID: bg.root });
        const records = after.filter(m => m.type === "compaction");
        const lines = await probeLines(s.probeFile);
        const rewrite = lines.find(l => l.kind === "rewrite-compaction" && l.sessionID === bg.root && l.t >= calledAt);
        const request = front(host).requests.slice(requestsBefore).find(r => hdr(r, "x-proof-kind") === "compaction" && hdr(r, "x-proof-session") === bg.root);
        if (hook) o.relied.push(hook);
        if (rewrite) o.relied.push(rewrite);
        o.observed.realCompletion = {
          compactionWindow: compactionWindow(hook, preContext), closingTurnIdle: closingIdle === true,
          childEnd, parentWoke: wake !== undefined, storedEnvelopeBeforeCompact: stored !== undefined, storedEnvelopeStates: stored ? envelopeStates(stored.envelopes) : [],
          compactApi: compact !== undefined, compactError,
          hookFired: hook !== undefined, hookSawEnvelope: hook ? ENVELOPE.test(json(hook.messages)) : false, hookMessages: clip(hook?.messages, 800),
          completionReplacements: Number(rewrite?.completionReplacements ?? 0), heldReplacements: Number(rewrite?.replacements ?? 0), rewriteLine: clip(rewrite, 400),
          requestKind: request ? hdr(request, "x-proof-kind") : null, requestIndex: request?.index,
          requestHasPlaceholder: request ? json(request.body).includes(PLACEHOLDER) : null, requestHasEnvelope: request ? ENVELOPE.test(json(bodyMessages(request))) : null,
          placeholderLeaf: request ? stringPaths(request.body, /verdict pending \(probe\)/)[0] : null,
          statuses: records.map(m => str(m.status)), succeeded: records.length > 0 && records.every(m => m.status === "completed" && m.error === undefined), records: records.map(m => clip({ status: m.status, error: m.error, summary: m.summary }, 500)),
          // Whether the context hook (not only the compaction hook) ran for the compaction request: context-hook lines of the root after the compact call.
          contextHookCallsAfterCompact: lines.filter(l => l.kind === "context" && l.sessionID === bg.root && l.t >= calledAt).length,
        };
      });
    });
  }, 900_000);
});

// --------------------------------------------------------------------------- C14b ----
d("C14b interrupting an ACTIVE root while retained-context children run (O4b)", () => {
  it("holds 3 retained children, keeps the root busy, interrupts it and records what happens to the children and their launches", async () => {
    await observeContract("C14b", async o => {
      await withHost("C14b", "retained-launch", o, async s => {
        const { host } = s;
        const root = await host.newRoot("C14b root");
        const gates = new Gates(host, root, tokensOf("C14B", 3), ["C14B_rootbusy"]);
        await host.prompt(root, `READ_ONLY_PROBE=${JSON.stringify({ tool: "cpx_probe_capture", input: {} })}`); // the turn ends; the probe then launches 3 children with the retained context
        const launchFault = async (): Promise<string | undefined> => { const err = (await probeLines(s.probeFile)).find(l => l.kind === "retained-launch-error"); return err ? `retained launch error: ${json(clip(err, 300))}` : await hostFault(s); };
        const childrenHeld = await tryWait("3 held retained children", () => (gates.arrivals.filter(a => a.session !== root).length >= 3 ? true : undefined), 60_000, {
          stop: launchFault, state: () => ({ parkedChildren: gates.arrivals.filter(a => a.session !== root).length, wanted: 3 }),
        });
        await host.client.session.prompt({ sessionID: root, text: "C14b keep the root busy C14B_rootbusy" });
        const rootHeld = await tryWait("the root's held request", () => (gates.arrivals.some(a => a.session === root) ? true : undefined), 30_000, { stop: launchFault, state: () => ({ arrivals: gates.arrivals.map(a => a.token) }) });
        const ids = [...new Set(gates.arrivals.map(a => a.session).filter((x): x is string => x !== undefined && x !== root))];
        const rootActiveBefore = await isActive(host, root);
        const activeChildrenBefore = await activeCount(host, ids);
        const interruptAt = Date.now();
        let interruptResult: unknown;
        let interruptError: string | undefined;
        try { interruptResult = await host.client.session.interrupt({ sessionID: root }); } catch (error) { interruptError = String(error); }
        const endedEarly = await tryWait("a retained child or its launch to end before release", async () => {
          const ls = await probeLines(s.probeFile);
          return ids.map(id => terminalOf(ls, id, interruptAt)).find(l => l !== undefined) ?? ls.find(l => l.kind === "retained-launch-result" && l.t >= interruptAt);
        }, 10_000);
        const afterInterrupt = { activeChildren: await activeCount(host, ids), rootActive: await isActive(host, root), endedBeforeRelease: endedEarly ? lineBrief(endedEarly) : null };
        gates.releaseAll();
        const results = await tryWait("the 3 launch results", async () => { const ls = (await probeLines(s.probeFile)).filter(l => l.kind === "retained-launch-result"); return ls.length >= 3 ? ls : undefined; }, 60_000, {
          stop: launchFault, state: async () => ({ results: (await probeLines(s.probeFile)).filter(l => l.kind === "retained-launch-result").length, wanted: 3 }),
        });
        // Since 2.3 a launch answers `running` and the child runs detached (the interrupt does not stop it): its fate is read once every child ended; one that ends other than `succeeded` stops the wait.
        const childrenEnded = await awaitChildrenEnd(s, "3 retained children of the interrupted root to end succeeded", ids, TERMINAL.ok, 90_000);
        const lines = await probeLines(s.probeFile);
        o.relied.push(...lines.filter(l => l.kind === "retained-launch-result"));
        o.observed.setup = { childrenHeld: childrenHeld === true, rootHeld: rootHeld === true, children: ids, rootActiveBefore, activeChildrenBefore };
        o.observed.interrupt = { api: "host.client.session.interrupt({ sessionID: root })", at: interruptAt, result: clip(interruptResult, 400), error: interruptError };
        o.observed.afterInterrupt = afterInterrupt;
        o.observed.childrenEnded = { expected: ids.length, ended: childrenEnded?.length ?? 0, kinds: childrenEnded?.map(l => l.kind) ?? [] };
        o.observed.launchResults = { allThreeReturned: results !== undefined, results: lines.filter(l => l.kind === "retained-launch-result").map(l => ({ n: l.n, t: l.t, ok: l.ok, status: l.status, error: l.error, name: l.name, childSessionID: l.childSessionID })) };
        o.observed.perChild = await Promise.all(ids.map(async id => ({
          sessionID: id, terminal: terminalOf(lines, id) ? lineBrief(terminalOf(lines, id)!) : null, session: await sessionState(host, id),
          providerRequests: front(host).requests.filter(r => hdr(r, "x-proof-session") === id).map(r => ({ index: r.index, served: r.served })),
        })));
        o.observed.rootLinesAfterInterrupt = linesOf(lines, root).filter(l => l.t >= interruptAt).map(lineBrief);
        await waitIdle(host, root, 30_000);
      }, BASE, { CPX_PROBE_TOOL_URL: pathToFileURL(path.join(ROOT, "node_modules", "@opencode-ai", "plugin", "dist", "tool.js")).href, CPX_PROBE_CHILD_PROMPT: "C14B_{n}x child" });
    });
  }, 600_000);
});

// ---------------------------------------------------------------------------- O6 ----
d("O6 synthetic message with resume: does it wake an idle parent", () => {
  it("posts client.session.synthetic with resume false, then true, on an idle parent and records whether a new provider request arrives", async () => {
    await observeContract("O6", async o => {
      await withHost("O6", undefined, o, async s => {
        const { host } = s;
        const { arrivals } = instrument(host);
        const root = await host.newRoot("O6 root");
        await host.prompt(root, "O6 first turn");
        const synthetic = sessionMethod(host, "synthetic");
        const tries: Obj[] = [];
        for (const resume of [false, true]) {
          // SessionSyntheticInput (@opencode/client types.d.ts:5988): { sessionID, text, description?, metadata?, delivery?, resume? }
          const input = { sessionID: root, text: `O6 synthetic note resume=${resume}`, description: "cpx O6 synthetic", metadata: { source: "cpx", resume }, resume };
          const before = parentRequests(host, root).length;
          let result: unknown;
          let error: string | undefined;
          if (synthetic) { try { result = await synthetic(input); } catch (failure) { error = String(failure); } }
          const woke = await tryWait(`a parent request after synthetic (resume=${resume})`, () => parentRequests(host, root)[before], resume ? 30_000 : 8_000);
          if (woke) await host.settle(root);
          tries.push({
            input, result: clip(result, 500), error, woke: woke !== undefined, wokeArrivedAt: woke ? arrivals.get(woke.index) : undefined,
            wireCarriesText: woke ? json(bodyMessages(woke)).includes(input.text) : null, wireLastMessage: woke ? clip(bodyMessages(woke).at(-1), 500) : null,
          });
        }
        const stored = await host.client.session.context({ sessionID: root });
        o.observed.synthetic = {
          api: { onClient: synthetic !== undefined, via: "host.client.session.synthetic(input)" }, tries,
          stored: clip(stored.filter(m => json(m).includes("O6 synthetic note")), 1500), storedTypes: stored.map(m => str(m.type)),
          parentRequests: parentRequests(host, root).length,
        };
      });
    });
  }, 300_000);
});

// --------------------------------------------------------------------------- O6b ----
const SYNTHETIC_TEXT = "CPX_PLUGIN_SYNTHETIC wake";
d("O6b plugin-side session API: synthetic with resume, context, interrupt", () => {
  it("calls ctx.session.context / interrupt / synthetic({ resume: true }) from the probe plugin once the root is idle and records inputs and results", async () => {
    await observeContract("O6b", async o => {
      await withHost("O6b", "plugin-session-api", o, async s => {
        const { host } = s;
        const { arrivals } = instrument(host);
        // A background child held at the provider for 25 s: the target of the plugin-side interrupt.
        const bg = await launchBackground(s, "O6B_HOLD", 25_000);
        const held = await tryWait("the held child's provider request", () => host.provider.holds.find(h => h.session === bg.childID && h.releasedAt === undefined), 30_000);
        const requestsBefore = parentRequests(host, bg.root).length;
        const armedAt = Date.now();
        // The root's turn calls the probe tool (it only arms the probe); the plugin API calls run when this turn's execution ends and the root is idle.
        await host.prompt(bg.root, `READ_ONLY_PROBE=${JSON.stringify({ tool: "cpx_probe_session_api", input: { interruptSessionID: bg.childID } })}`);
        const syntheticCall = await tryWait("the plugin-side synthetic call", async () => (await probeLines(s.probeFile)).find(l => l.kind === "session-api-call" && l.name === "synthetic" && l.t >= armedAt), 60_000);
        const carries = (r: CpxRequest): boolean => json(bodyMessages(r)).includes(SYNTHETIC_TEXT);
        const wake = await tryWait("a parent provider request carrying the plugin-side synthetic text", () => parentRequests(host, bg.root).find(r => carries(r)), 45_000);
        if (wake) await host.settle(bg.root);
        const childEnd = bg.childID ? await tryWait("terminal execution event of the held child", async () => terminalOf(await probeLines(s.probeFile), bg.childID ?? "", armedAt), 45_000) : undefined;
        const lines = await probeLines(s.probeFile);
        const calls = lines.filter(l => l.kind === "session-api-call");
        o.relied.push(...lines.filter(l => l.kind === "session-api-armed" || l.kind === "session-api-start" || l.kind === "session-api-context"), ...calls, ...(childEnd ? [childEnd] : []));
        const callOf = (name: string): ProbeLine | undefined => calls.find(l => l.name === name);
        const stored = await storedView(host, bg.root);
        const requests = parentRequests(host, bg.root);
        o.observed.pluginApi = {
          childID: bg.childID, childHeldWhenCalled: held !== undefined, requestsBefore, armedAt,
          armed: clip(lines.find(l => l.kind === "session-api-armed"), 400), start: clip(lines.find(l => l.kind === "session-api-start"), 600),
          signatures: "ctx.session.context({ sessionID }), ctx.session.interrupt({ sessionID }), ctx.session.synthetic({ sessionID, text, description, metadata, resume }) (SessionDomain = Pick<SessionApi, ...>, @opencode/plugin dist/promise/session.d.ts:143)",
          calls: calls.map(l => ({ name: l.name, status: l.status, input: l.input, resultKind: l.resultKind, resultLength: l.resultLength, result: l.result, error: l.error, t: l.t })),
          context: clip(lines.find(l => l.kind === "session-api-context"), 800),
          interruptResult: parseJsonObject(callOf("interrupt")?.result),
          childTerminal: childEnd ? lineBrief(childEnd) : null,
          syntheticWake: {
            syntheticCallAt: syntheticCall?.t, woke: wake !== undefined, requestIndex: wake?.index, arrivedAt: wake ? arrivals.get(wake.index) : undefined, wireCarriesText: wake ? carries(wake) : false,
            lastMessage: wake ? clip(bodyMessages(wake).at(-1), 600) : null, parentRequestsFinal: requests.length,
          },
          storedHasText: json(await host.client.session.context({ sessionID: bg.root })).includes(SYNTHETIC_TEXT),
          storedTypes: stored.messages.map(m => str(m.type)),
        };
      }, BASE, { CPX_PROBE_TOOL_URL: TOOL_MODULE_URL }); // the probe builds the tool's input schema from this module (the bare specifier does not resolve from the wrapper dir)
    });
  }, 300_000);
});

// ---------------------------------------------------------------------------- C16 ----
const C16_HOLD = path.join(ROOT, "test", "smoke", "probe", "cpx-hold.cjs");
const C16_TOKENS = ["C16_DIRECT", "C16_NPM", "C16_SHELL"] as const;
const c16Exec = promisify(execFile);

/** Same real-Node/npm-cli layout used by the other Node smokes; never use the OpenCode executable as Node. */
function c16Executables(): { node: string; npm: string } {
  let node: string | undefined;
  for (const candidate of [process.env.npm_node_execpath, process.execPath, "node"].filter((v): v is string => Boolean(v))) {
    const result = spawnSync(candidate, ["-p", 'process.release.name === "node" && !process.versions.bun ? process.execPath : ""'], { encoding: "utf8", windowsHide: true, timeout: 3000 });
    if (result.status === 0 && path.isAbsolute(result.stdout.trim()) && existsSync(result.stdout.trim())) { node = result.stdout.trim(); break; }
  }
  if (!node) throw new Error("C16 requires a real Node executable (npm_node_execpath / process.execPath / PATH)");
  const npm = [process.env.npm_execpath, path.join(path.dirname(node), "node_modules", "npm", "bin", "npm-cli.js"), path.resolve(path.dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")]
    .find((file): file is string => Boolean(file && /npm-cli\.(?:c?js)$/i.test(file) && existsSync(file)));
  if (!npm) throw new Error("C16 requires npm-cli.js (npm_execpath / the real Node installation)");
  return { node, npm };
}

/** Full initial table supplies the parent chains; later queries only inspect the recorded pids. Each subprocess is bounded. */
async function c16ProcessTable(pids?: number[], timeout = 5000): Promise<C16Process[]> {
  let stdout: string;
  if (process.platform === "win32") {
    const filter = pids ? ` -Filter '${pids.map(pid => `ProcessId=${pid}`).join(" OR ")}'` : "";
    // cwd: psCwd (helpers/ps-cwd), not ROOT: no check reads this query's cwd. With a redirected USERPROFILE (the home
    // guard's), Get-CimInstance in the project found no warm module analysis cache: ~15 s per start, over the 5 s bound.
    ({ stdout } = await c16Exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process${filter} | Where-Object { $_.CreationDate } | Select-Object ProcessId,ParentProcessId,Name,@{Name='CreationDate';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}},CommandLine | ConvertTo-Json -Compress`],
    { cwd: psCwd(), encoding: "utf8", windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }));
  } else {
    ({ stdout } = await c16Exec("ps", [...(pids ? ["-p", pids.join(",")] : ["-e"]), "-o", "pid=,ppid=,pgid=,lstart=,args="],
      { cwd: ROOT, encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } }).catch(error => {
      // ps exits 1 if every requested pid is gone; empty output, not an observation failure.
      if (pids && error.code === 1 && !String(error.stdout).trim() && !String(error.stderr).trim()) return { stdout: "" };
      throw error;
    }));
  }
  return stdout.trim() ? parseC16Processes(stdout, process.platform) : [];
}

async function c16Beat(dir: string, token: string): Promise<number | null> {
  try { const text = await readFile(path.join(dir, `${token}.beat`), "utf8"); return /^\d+$/.test(text) ? Number(text) : null; }
  catch (error) { if (obj(error).code === "ENOENT") return null; throw error; }
}
async function c16Leaf(dir: string, token: string): Promise<Obj | null> {
  try { return obj(JSON.parse(await readFile(path.join(dir, `${token}.pid.json`), "utf8"))); }
  catch (error) { if (obj(error).code === "ENOENT" || error instanceof SyntaxError) return null; throw error; }
}

interface C16RecordedProcess extends C16Process { roles: string[]; token: string | null; parentChain: C16Process[] }
/** Identity and existence are independent: EPERM means alive; an alive pid missing from the OS table is UNKNOWN, never dead. */
async function c16Classify(records: C16RecordedProcess[], timeout = 3000): Promise<Obj[]> {
  if (!records.length) return [];
  const current = await c16ProcessTable(records.map(p => p.pid), timeout);
  return records.map(p => {
    let alive: boolean | null = true;
    let error: string | undefined;
    try { process.kill(p.pid, 0); } catch (failure) {
      const code = obj(failure).code;
      if (code === "ESRCH") alive = false;
      else if (code !== "EPERM") { alive = null; error = String(failure); }
    }
    const now = current.find(row => row.pid === p.pid);
    return { pid: p.pid, alive, sameProcess: alive === false ? false : now ? now.createdAt === p.createdAt : null,
      creationAfter: now?.createdAt ?? null, observedAt: Date.now(), error };
  });
}

d("C16 launcher liveness: plugins and child runs share the server process", () => {
  it("kills only the server pid, observes the held child's connection close and checks its retained state after relaunch", async () => {
    await observeContract("C16", async o => {
      const executables = c16Executables();
      await withHost("C16", "spawn-hold", o, async s => {
        const { host } = s;
        const dir = path.join(host.project, ".cpx-c16");
        const processes: C16RecordedProcess[] = [];
        const toolRuns: Obj[] = [];
        let ownPgid: number | null = null;
        o.observed.toolRuns = toolRuns;
        const processEvidence: Obj = { observation: "O16", platform: process.platform, expectedNotAsserted: process.platform === "win32" ? "direct dies (job); npm-shell/leaf and host-shell leaf may survive with advancing beats" : "all may survive", processes, beforeRelaunch: [], cleanup: [] };
        o.observed.O16 = processEvidence;
        // Ancestors are evidence ONLY, never cleanup targets (in particular, never kill the test runner).
        const snapshotProcesses = async (): Promise<void> => {
          const table = await c16ProcessTable();
          ownPgid = table.find(p => p.pid === process.pid)?.pgid ?? null;
          const lines = (await probeLines(s.probeFile)).filter(l => l.kind === "spawn-hold-spawned");
          const leaves = await Promise.all(C16_TOKENS.map(async token => ({ token, leaf: await c16Leaf(dir, token) })));
          processEvidence.requiredPids ??= [...new Set([...lines.map(l => l.directPid), ...leaves.map(l => l.leaf?.pid)].filter((pid): pid is number => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0))];
          const chainOf = (pid: number): C16Process[] => {
            const chain: C16Process[] = [];
            const seen = new Set([pid]);
            let parent = table.find(p => p.pid === pid)?.ppid;
            while (parent && !seen.has(parent)) {
              seen.add(parent);
              const row = table.find(p => p.pid === parent);
              if (!row) break;
              chain.push(row); parent = row.ppid;
            }
            return chain;
          };
          const protectedPids = new Set([process.pid, serverPid, ...chainOf(process.pid).map(p => p.pid), ...chainOf(serverPid).map(p => p.pid)]);
          processEvidence.serverParentChain ??= chainOf(serverPid);
          for (const p of table) {
            // Never adopt a reused pid as a new cleanup target on the final snapshot.
            if (protectedPids.has(p.pid) || processes.some(old => old.pid === p.pid)) continue;
            const direct = lines.find(l => l.directPid === p.pid);
            const leaf = leaves.find(l => l.leaf?.pid === p.pid);
            if (!direct && !leaf && !p.commandLine.includes("C16_")) continue;
            const token = str(direct?.token) ?? leaf?.token ?? C16_TOKENS.find(t => p.commandLine.includes(t)) ?? null;
            const roles = [...(direct ? ["direct"] : []), ...(token === "C16_NPM" && /^(cmd\.exe|sh|bash)$/i.test(p.name) ? ["npm-shell"] : []), ...(leaf ? ["leaf"] : []), ...(token === "C16_SHELL" ? ["host-shell"] : [])];
            processes.push({ ...p, token, roles: roles.length ? roles : ["descendant"], parentChain: chainOf(p.pid) });
          }
          processEvidence.snapshotAt ??= Date.now();
        };
        const loadedBefore = (await probeLines(s.probeFile)).find(l => l.kind === "loaded");
        if (loadedBefore) o.relied.push(loadedBefore);
        const probePid = loadedBefore?.pid;
        const { pid: serverPid } = await host.client.server.info();
        Object.assign(o.observed, { probePid, serverPid, killedPid: null, treeKill: false, childClosed: false });
        const root = await host.newRoot("C16 root");
        const token = "C16_HELD";
        const gates = new Gates(host, root, [token]);
        // Same context summary as C12, plus a full (unclipped) equality check across the restart below.
        const contextShape = (context: Obj[]): Obj => ({ messageCount: context.length, roles: context.map(m => str(m.role) ?? str(m.type)), containsChildOk: json(context).includes("CHILD_OK"), last: clip(context.at(-1), 600) });
        try {
          const { childID } = await host.dispatch(root, childInput(token, true));
          o.observed.childID = childID;
          const arrival = await waitFor("C16's held child request", () => gates.arrivals.find(a => a.token === token && a.session === childID), 30_000);
          const request = front(host).requests[arrival.index]!;
          const dispatched = await host.callMany(root, (["direct", "npm"] as const).map(shape => ({
            ...childInput(`C16_${shape.toUpperCase()}`, true),
            prompt: `READ_ONLY_PROBE=${JSON.stringify({ tool: "cpx_probe_spawn_hold", input: { shape, token: `C16_${shape.toUpperCase()}` } })}`,
          })));
          for (const child of dispatched) {
            if (!child.childID) throw new Error("C16 spawn-hold dispatch has no child sessionID");
            toolRuns.push({ token: child.before.input?.description, sessionID: child.childID, ackStatus: obj(child.after.result?.output).status });
          }
          const r2 = await host.newRoot("C16 R2 host shell");
          await host.prompt(r2, "C16 R2 warmup (advertise host shell schema)");
          const shellDef = arr(obj(parentRequests(host, r2)[0]?.body).tools).map(obj).find(t => t.name === "shell");
          // The host shell is pwsh on Windows: a quoted executable needs the call operator, or the line is a ParserError and nothing runs.
    const command = `${process.platform === "win32" ? "& " : ""}"${executables.node}" "${C16_HOLD}" leaf C16_SHELL "${dir}"`;
          const shellInput = toolInput("shell", Object.keys(obj(obj(shellDef?.input_schema).properties)), host.project, command);
          const shellRun: Obj = { sessionID: r2, input: shellInput, command };
          o.observed.shellRun = shellRun;
          // Do not wait for the executing shell to finish; catch transport rejection when its server dies.
          void host.client.session.prompt({ sessionID: r2, text: `READ_ONLY_PROBE=${JSON.stringify({ tool: "shell", input: shellInput })}` }).catch(error => { shellRun.promptError = String(error); });
          let beatsAt: number | undefined;
          let beatsBefore: (number | null)[] = [];
          const ready = await tryWait("C16's three pid files, two spawned lines and advancing heartbeats", async () => {
            const lines = await probeLines(s.probeFile);
            const leaves = await Promise.all(C16_TOKENS.map(t => c16Leaf(dir, t)));
            const beats = await Promise.all(C16_TOKENS.map(t => c16Beat(dir, t)));
            const spawned = lines.filter(l => l.kind === "spawn-hold-spawned" && C16_TOKENS.includes(l.token as typeof C16_TOKENS[number]));
            if (!leaves.every((leaf, i) => leaf?.token === C16_TOKENS[i] && Number.isSafeInteger(leaf?.pid) && Number(leaf?.pid) > 0) || spawned.length !== 2 || beats.some(b => b === null)) return undefined;
            if (beatsAt === undefined) { beatsAt = Date.now(); beatsBefore = beats; }
            if (Date.now() - beatsAt < 1000 || !beats.every((beat, i) => beat !== null && beat > Number(beatsBefore[i]))) return undefined;
            return { leaves, beatsBefore, beatsAfter: beats, fromAt: beatsAt, toAt: Date.now(), spawned };
          }, 30_000);
          const preLines = await probeLines(s.probeFile);
          for (const run of toolRuns) {
            const spawned = preLines.find(l => l.kind === "spawn-hold-spawned" && l.token === run.token && l.sessionID === run.sessionID);
            Object.assign(run, { callID: spawned?.callID, directPid: spawned?.directPid, selfView: spawned?.selfView,
              activeBefore: await isActive(host, String(run.sessionID)), before: c16StoredTool(await host.client.session.context({ sessionID: String(run.sessionID) }), "cpx_probe_spawn_hold", str(spawned?.callID)) });
          }
          const shellBefore = preLines.find(l => l.kind === "execute.before" && l.tool === "shell" && l.sessionID === r2);
          Object.assign(shellRun, { callID: shellBefore?.callID, activeBefore: await isActive(host, r2), before: c16StoredTool(await host.client.session.context({ sessionID: r2 }), "shell", str(shellBefore?.callID)) });
          o.observed.holdPrecondition = { ready: ready !== undefined, evidence: ready ?? null, shellAdvertised: shellDef !== undefined };
          o.relied.push(...preLines.filter(l => l.kind === "spawn-hold-self-view" || l.kind === "spawn-hold-spawned" || l === shellBefore));
          await snapshotProcesses();
          const before = await host.client.session.context({ sessionID: childID });
          const endBefore = terminalOf(await probeLines(s.probeFile), childID);
          o.observed.before = {
            held: request.served === undefined && request.connectionClosed === undefined, requestIndex: request.index, heldAt: arrival.at,
            active: await isActive(host, childID), endEvent: endBefore ? lineBrief(endBefore) : null, contextShape: contextShape(before),
          };
          const restartStartedAt = Date.now();
          o.observed.killedPid = serverPid;
          // Explicit SDK pid, not a wrapper's pid; no process-tree kill occurs on this restart path.
          let relaunchStartedAt: number | undefined;
          await host.restart({ tree: false, serverPid, beforeRelaunch: async () => {
            const t0 = Date.now();
            const beat0 = await Promise.all(C16_TOKENS.map(t => c16Beat(dir, t)));
            const laterBeats = delay(2000).then(async () => ({ at: Date.now(), values: await Promise.all(C16_TOKENS.map(t => c16Beat(dir, t))) }));
            const classified: Obj[] = [];
            const errors: string[] = [];
            // A shared 5 s classification window, not 5 s per process; sample beats independently at t0 + 2 s.
            do {
              try { classified.splice(0, classified.length, ...await c16Classify(processes, Math.max(1, Math.min(3000, t0 + 5000 - Date.now())))); }
              catch (error) { errors.push(String(error)); }
              if (classified.length === processes.length && classified.every(p => typeof p.alive === "boolean" && typeof p.sameProcess === "boolean")) break;
              await delay(Math.min(200, Math.max(0, t0 + 5000 - Date.now())));
            } while (Date.now() - t0 < 5000);
            const { at: beatsAfterAt, values: beat1 } = await laterBeats;
            processEvidence.beforeRelaunch = processes.map(p => {
              const i = C16_TOKENS.findIndex(t => t === p.token);
              return { ...classified.find(row => row.pid === p.pid), pid: p.pid, roles: p.roles, token: p.token,
                beatBefore: beat0[i] ?? null, beatAfter: beat1[i] ?? null,
                beatAdvancedAfterKill: i >= 0 && beat0[i] !== null && beat1[i] !== null ? Number(beat1[i]) > Number(beat0[i]) : null };
            });
            Object.assign(processEvidence, { fromAt: t0, beatsAfterAt, toAt: Date.now(), classificationErrors: errors });
            // Inspect the FRONT's own premature-close marker with the server DEAD and the gate STILL HELD.
            // Neither relaunch, release nor teardown may cause this evidence.
            const closed = await tryWait("C16's held provider connection to close after the pid-only kill", () => request.connectionClosed, B_ABSENCE_WAIT_MS);
            o.observed.childClosed = closed !== undefined;
            o.observed.connectionClosed = closed ?? null;
            relaunchStartedAt = Date.now();
          } });
          const restartEndedAt = Date.now();
          const loadedAfter = await tryWait("C16's probe to load in a new process", async () => (await probeLines(s.probeFile)).find(l => l.kind === "loaded" && l.t >= restartStartedAt && l.pid !== undefined && l.pid !== probePid), 30_000);
          if (loadedAfter) o.relied.push(loadedAfter);
          o.observed.restartProcess = { pidAfter: loadedAfter?.pid, newProcess: loadedAfter !== undefined && loadedAfter.pid !== probePid };
          const readRetained = async (run: Obj, tool: string): Promise<Obj> => {
            const sessionID = String(run.sessionID);
            const history = await host.client.session.context({ sessionID });
            const lines = await probeLines(s.probeFile);
            const terminal = terminalOf(lines, sessionID);
            return { at: Date.now(), tool: c16StoredTool(history, tool, str(run.callID)), historyToolInFlight: historyToolInFlight(history),
              active: await isActive(host, sessionID), terminal: terminal ? lineBrief(terminal) : null, history };
          };
          await Promise.all([...toolRuns.map(async run => { run.immediate = await readRetained(run, "cpx_probe_spawn_hold"); }),
            (async () => { shellRun.immediate = await readRetained(shellRun, "shell"); })()]);
          const firstReadsEndedAt = Date.now();
          o.observed.providerHeldControl = { immediate: historyToolInFlight(await host.client.session.context({ sessionID: childID })) };
          const releasedAt = Date.now();
          gates.release(token);
          o.observed.timing = { restartStartedAt, relaunchStartedAt, restartEndedAt, releasedAt };
          const end = await tryWait("C16's child terminal event after relaunch and release", async () => terminalOf(await probeLines(s.probeFile), childID), B_ABSENCE_WAIT_MS);
          if (end) o.relied.push(end);
          const after = await host.client.session.context({ sessionID: childID });
          o.observed.afterRelaunch = {
            endEvent: end ? lineBrief(end) : null, active: await isActive(host, childID), contextShape: contextShape(after), contextUnchanged: json(before) === json(after),
          };
          await delay(Math.max(0, firstReadsEndedAt + B_ABSENCE_WAIT_MS - Date.now()));
          await Promise.all([...toolRuns.map(async run => { run.delayed = await readRetained(run, "cpx_probe_spawn_hold"); }),
            (async () => { shellRun.delayed = await readRetained(shellRun, "shell"); })()]);
          obj(o.observed.providerHeldControl).delayed = historyToolInFlight(await host.client.session.context({ sessionID: childID }));
        } finally {
          gates.releaseAll();
          // Also discover late-spawned leaves on a setup failure; recheck OS creation identity immediately before every kill.
          try { await snapshotProcesses(); } catch (error) { processEvidence.cleanupSnapshotError = String(error); }
          const cleanup = processEvidence.cleanup as Obj[];
          for (const p of processes) {
            try {
              const identity = (await c16Classify([p]))[0]!;
              if (identity.sameProcess !== true) { cleanup.push({ ...identity, skipped: "dead, reused pid or unknown identity" }); continue; }
              if (process.platform === "win32") {
                const result = await c16Exec("taskkill", ["/PID", String(p.pid), "/T", "/F"], { cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 3000 });
                cleanup.push({ pid: p.pid, sameProcess: true, method: "taskkill /PID /T /F", ...result });
              } else {
                const errors: string[] = [];
                if (ownPgid !== null && p.pgid && p.pgid > 1 && p.pgid !== ownPgid) { try { process.kill(-p.pgid, "SIGKILL"); } catch (error) { if (obj(error).code !== "ESRCH") errors.push(String(error)); } }
                try { process.kill(p.pid, "SIGKILL"); } catch (error) { if (obj(error).code !== "ESRCH") errors.push(String(error)); }
                cleanup.push({ pid: p.pid, sameProcess: true, method: "kill group then pid (never the test runner's group)", errors });
              }
            } catch (error) { cleanup.push({ pid: p.pid, error: String(error) }); }
          }
          try { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); processEvidence.directoryRemoved = true; }
          catch (error) { processEvidence.directoryRemoved = false; processEvidence.removeError = String(error); }
        }
      }, { ...BASE, hostConfig: { agents: { [CHILD]: agentWithoutModel({ permissions: [{ action: "cpx_probe_spawn_hold", resource: "*", effect: "allow" }] }) } },
        prepare: async ({ project }) => { await mkdir(path.join(project, ".cpx-c16"), { recursive: true }); } },
      project => ({ CPX_PROBE_TOOL_URL: TOOL_MODULE_URL, CPX_PROBE_SPAWN_DIR: path.join(project, ".cpx-c16"), CPX_PROBE_NODE: executables.node, CPX_PROBE_NPM_CLI: executables.npm, CPX_PROBE_HOLD: C16_HOLD }));
    });
  }, 300_000);
});

// ------------------------------------------------------------------ decided branches ----
const at = (value: unknown, ...keys: (string | number)[]): unknown => keys.reduce<unknown>((acc, key) => (acc !== null && typeof acc === "object" ? Reflect.get(acc, String(key)) : undefined), value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const same = (a: unknown, b: unknown): boolean => json(a) === json(b);
const sortedKeys = (value: unknown): string => json([...list(value).map(String)].sort());
const ENVELOPE_COMPLETED = /<(?:subagent|background-result\s+kind=\\?"subagent\\?")\s+sessionID=\\?"ses_[A-Za-z0-9]+\\?"\s+state=\\?"completed\\?"/;
const TERMINAL = { ok: "session.execution.succeeded", fail: "session.execution.failed", interrupted: "session.execution.interrupted" } as const;

/** ADR 0007 "Host contracts: branch taken". Each check fails with the contract and decision to reopen when the host stops behaving as decided. */
const DECISIONS: Record<string, (o: Observation) => void> = {
  C1: o => {
    const ob = o.observed;
    check(o, "C1/D1", at(ob, "ack", "status") === "running" && at(ob, "ack", "matchesChildID") === true, "a background subagent call must be acknowledged `{status: running}` with the child's sessionID; D1 (background-first) and the in-flight registration in execute.after rest on it");
    check(o, "C1/D1", at(ob, "ack", "returnedMs") !== undefined && Number(at(ob, "ack", "returnedMs")) < 5_000, "the background acknowledgement must return at once (< 5000 ms), not after the child ends");
    check(o, "C1/D1", at(ob, "ack", "probeAckShape", "resultStatus") === "running", "execute.after must carry the running acknowledgement in the RESULT (resultStatus running); D1 counts a dispatch as background by the result, not by the arguments");
    check(o, "C1/D2", at(ob, "executeAfter", "probeCountFinal") === 1 && at(ob, "executeAfter", "probeCountAtAck") === 1 && at(ob, "executeAfter", "harnessCount") === 1, "execute.after must fire exactly once for a background call id; D2 attaches completion work to the child's end because execute.after only sees the acknowledgement");
  },
  C2: o => {
    const ob = o.observed;
    check(o, "C2/D2", at(ob, "completion", "parentWoke") === true && at(ob, "completion", "userPromptsAfterAck") === 0, "the host must wake an idle parent with the completion, without a user prompt; D2 relies on the host's completion as a trigger and the router posts none");
    const wire = at(ob, "completion", "wireEnvelope", 0);
    check(o, "C2/D2", at(wire, "role") === "user" && ENVELOPE_COMPLETED.test(json(at(wire, "message"))), "the completion must reach the model as a `user` message whose text starts `<subagent sessionID=\"ses_…\" state=\"completed\"` (2.0.x) or `<background-result kind=\"subagent\" sessionID=\"ses_…\" state=\"completed\"` (2.3+, observed on 2.4.6); D2/D3 match these exact shapes (src/compat/child-report.ts)");
    const storedEnv = at(ob, "completion", "storedEnvelope", 0);
    check(o, "C2/D2", /"type":"synthetic"/.test(json(storedEnv)) && /"source":"subagent"/.test(json(storedEnv)) && /"state":"completed"/.test(json(storedEnv)), "the completion must be stored as a `synthetic` message with metadata.source=subagent and metadata.state=completed");
  },
  C3: o => {
    const ob = o.observed;
    check(o, "C3/D2", at(ob, "midTurn", "childEndedDuringSlowRequest") === true, "scenario precondition: the child must end while the parent's request is in flight (timing of the scripted delay)");
    check(o, "C3/D2", at(ob, "delivery", "lostFromWire") === false && at(ob, "delivery", "storedHasEnvelope") === true, "a completion that arrives mid-turn must be delivered and stored; D2 keeps no undelivered set and never re-posts");
  },
  C4: o => {
    const ob = o.observed;
    check(o, "C4/D3", list(at(ob, "hook", "rewriteLines")).some(l => at(l, "did") === true) && Number(at(ob, "hook", "contextCallsWithEnvelope")) >= 1, "the parent's context hook must see the completion in event.messages and be able to rewrite it; D3 (held placeholder) needs this");
    check(o, "C4/D3", at(ob, "rawEnvelopeInAnyProviderBody") === false && list(at(ob, "placeholderInProviderBodies")).length >= 1, "the rewritten placeholder (not the raw completion) must be what the provider receives; D3 held results");
    check(o, "C4/D3", at(ob, "stored", "originalKept") === true && at(ob, "stored", "placeholderPersisted") === false, "the stored history must keep the original completion and must not persist the placeholder; D3 rewrites per request only");
  },
  C5: o => {
    const variants = at(o.observed, "variants");
    for (const name of ["system", "user", "newest"]) {
      const v = at(variants, name);
      check(o, "C5/D4", at(v, "wire", "firstMarkerSent") === true && at(v, "wire", "secondMarkerSent") === true && at(v, "storedHasMarker") === false && at(v, "wire", "firstMarkerStillInSecond") === false, `C5 ${name} tail: a context-hook tail must be sent to the provider, must not be stored and must be absent from the next request; the turn-state tail design (D4) rests on it`);
    }
    // QA-0.1-23b: per request, at most 4 marker occurrences in total, and for the message-tail variants (user / newest / userHint) exactly ONE message carries a marker.
    // The system variant puts its marker in the system field: its message-marker count is recorded in the message, not asserted.
    for (const name of ["system", "user", "newest", "userHint"]) {
      for (const which of ["firstMarkerPaths", "secondMarkerPaths"]) {
        const paths = list(at(variants, name, "wire", which)).map(String);
        const messageIndexes = new Set(paths.map(p => /^\$\.messages\[(\d+)\]/.exec(p)?.[1]).filter((x): x is string => x !== undefined));
        const where = `${name}.${which === "firstMarkerPaths" ? "request 1" : "request 2"}: ${paths.length} marker(s) at ${json(paths)}`;
        check(o, "C5/D4", paths.length >= 1 && paths.length <= 4, `${where}; a request must carry between 1 and 4 tail markers (the probe appends one tail; the host may mirror it, but never more than four)`);
        if (name === "system") check(o, "C5/D4", true, `${where}; messages with a marker: ${messageIndexes.size} (recorded only: the system variant's tail is in the system field, not on a message)`);
        else check(o, "C5/D4", messageIndexes.size === 1, `${where}; exactly one message must carry the marker (found ${messageIndexes.size})`);
      }
    }
    const user = at(variants, "user");
    const first = at(user, "parentRequests", 0);
    const markerIndex = Number(list(at(first, "markerAt"))[0]);
    check(o, "C5/D4", at(user, "tailLines", 0, "role") === "user" && markerIndex === Number(at(first, "messageCount")) - 1, "the turn-state tail must be a `user` message appended LAST in the request's messages (the host moves nothing after it)");
    check(o, "C5/D4", at(user, "prefix", "messages", "identical") === true && at(user, "prefix", "systemIdentical") === true && at(user, "prefix", "otherFieldsIdentical") === true, "everything before the tail (system, other request fields, earlier messages) must be byte-identical across consecutive requests, or the prompt cache prefix breaks (D4/P4)");
    // O8 (second breakpoint), observed on OpenCode v2.0.26: without a manual hint the message breakpoint sits on the tail (last message) only; with a manual
    // hint on the last REAL message the message breakpoint is on that message and NOT on the tail (the hint replaces the tail breakpoint; wire breakpoints:
    // system[0], system[4], tools[17] and the last real message). Whether the earlier request's bytes survive the moved hint is recorded in variants.userHint.prefix (not asserted).
    for (const i of [0, 1]) {
      check(o, "C5/D4/O8", at(user, "breakpoints", i, "onTail") === true && at(user, "breakpoints", i, "onLastReal") === false, `request ${i + 1} without a manual hint: the message breakpoint must sit on the tail (last message) only, not on the last real message`);
    }
    const hinted = at(variants, "userHint");
    check(o, "C5/D4/O8", at(hinted, "hintLines", 0, "did") === true, "the probe must be able to put a manual cache hint on the last real message in the context hook");
    for (const i of [0, 1]) {
      check(o, "C5/D4/O8", at(hinted, "breakpoints", i, "onLastReal") === true && at(hinted, "breakpoints", i, "onTail") === false, `request ${i + 1} with a manual hint on the last real message: the message breakpoint must sit on that message and not on the tail (the hint replaces the automatic tail breakpoint)`);
    }
    check(o, "C5/D4/O8", at(hinted, "wire", "firstMarkerSent") === true && at(hinted, "wire", "secondMarkerSent") === true && at(hinted, "storedHasMarker") === false && at(hinted, "wire", "firstMarkerStillInSecond") === false, "userHint: the tail must still be sent, not stored and absent from the next request when a manual hint is set on the last real message");
  },
  C6: o => {
    const ob = o.observed;
    // The plugin API's own lever is the part field `cache: {type, ttlSeconds}` (SystemPart / TextPart, @opencode/ai schema/messages.d.ts + options.d.ts);
    // the Anthropic protocol maps ttlSeconds >= 3600 to `cache_control {type: "ephemeral", ttl: "1h"}` (protocols/anthropic-messages.js).
    check(o, "C6/D5", at(ob, "variants", "system", "hintsApplied") === true && at(ob, "variants", "message", "hintsApplied") === true, "the probe must be able to set `cache` on the last system part and on the last text part of the last message in the context hook (no lever => D5 stays withdrawn)");
    // Host change (observed on OpenCode 2.4.6; v2.0.26 carried the hint): the part field `cache: {type: "ephemeral", ttlSeconds: 3600}` is accepted by the context hook but the provider
    // request carries NO `ttl` anywhere (every cache_control stays `{type: "ephemeral"}`). D5 is withdrawn in ADR 0007 and the router never sets a TTL (no `ttlSeconds` in src/), so a host that
    // ignores the hint changes nothing for the product: the branch below pins that the hint is ignored COMPLETELY (no 1 h marker anywhere, no `ttl` key in any request), not just on one block.
    const honoursTtl = at(ob, "providerCarriesOneHourAnywhere") === true || at(ob, "variants", "all", "oneHourAnywhere") === true;
    const noTtlAnywhere = (variant: string): boolean => { const rs = list(at(ob, "variants", variant, "requests")); return rs.length >= 2 && rs.every(r => list(at(r, "ttl")).length === 0 && list(at(r, "oneHourStrings")).length === 0 && at(r, "oneHourOnSystem") === false && at(r, "oneHourOnMessage") === false); };
    if (honoursTtl) {
      check(o, "C6/D5", at(ob, "providerCarriesOneHourOnSystem") === true, "D5 decision: a `cache: {type: ephemeral, ttlSeconds: 3600}` hint on the last system part must reach the provider as cache_control ttl 1h on the system block in EVERY one of the (>= 2) parent requests (oneHourPerRequest.system); if it does not, D5 stays withdrawn (re-decide D5 from variants.system in C6.json)");
      check(o, "C6/D5", at(ob, "providerCarriesOneHourOnMessage") === true, "D5 decision: the same hint on the last text part of the last message must reach the provider as cache_control ttl 1h on that message block in EVERY one of the (>= 2) parent requests (oneHourPerRequest.message); if it does not, re-decide D5 from variants.message in C6.json");
    } else {
      check(o, "C6/D5", at(ob, "providerCarriesOneHourOnSystem") === false && noTtlAnywhere("system"), "the host ignores the `cache.ttlSeconds` hint on the last system part (OpenCode 2.3+): no request of the system variant may carry a `ttl` key or a 1 h marker anywhere; D5 stays withdrawn (a 1 h marker on one block only is a partial lever: re-decide D5 from variants.system in C6.json)");
      check(o, "C6/D5", at(ob, "providerCarriesOneHourOnMessage") === false && noTtlAnywhere("message"), "the host ignores the `cache.ttlSeconds` hint on the last text part of the last message (OpenCode 2.3+): no request of the message variant may carry a `ttl` key or a 1 h marker anywhere; D5 stays withdrawn (re-decide D5 from variants.message in C6.json)");
    }
    // QA-0.1-17: the host keeps 5-minute markers on the last tool and the first system part; the provider wants longer TTLs before shorter ones (tools -> system -> messages).
    // The "all" variant sets 1 h on the first + last system part, the last tool and the last message. When every one of them reached the wire as 1 h, the order must be monotonic;
    // otherwise the branch (what cannot carry 1 h, and why) is recorded in observed.oneHourLayout.branch and is not a failure of this check.
    const layout = at(ob, "oneHourLayout");
    check(o, "C6/D5", Array.isArray(at(ob, "variants", "all", "probeTried")) && list(at(ob, "variants", "all", "probeTried")).length > 0, "the cache-hint-1h-all probe must have run in the context hook (variants.all.probeTried)");
    if (at(layout, "allHintsApplied") === true) {
      check(o, "C6/D5", at(layout, "ttlOrderMonotonic") === true, `C6/D5: all breakpoints 1h in prefix order: with 1 h on the first + last system part, the last tool and the last message, no 5-minute marker may precede a 1-hour marker along tools -> system -> messages (breakpoints per request: variants.all.requests[].breakpoints); if it does, D5's 1 h layout is rejected by the provider's TTL ordering and must be re-decided`);
    } else {
      check(o, "C6/D5", true, `C6/D5: ${String(at(layout, "branch"))} (recorded, not asserted; ttlOrderMonotonic=${String(at(layout, "ttlOrderMonotonic"))}; tools breakpoints on the wire: ${json(at(layout, "toolsBreakpointsOnWire"))})`);
    }
  },
  C7: o => {
    const ob = o.observed;
    const ids = at(ob, "children");
    const expected: [string, string][] = [["C7_OK", TERMINAL.ok], ["C7_FAIL", TERMINAL.fail], ["C7_INT", TERMINAL.interrupted]];
    for (const [token, kind] of expected) {
      const child = at(ob, "perChild", token);
      check(o, "C7/D2", at(child, "terminal", "kind") === kind && at(child, "terminal", "sessionID") === at(ids, token) && at(ids, token) !== undefined, `${token}: the child's own terminal event must be ${kind} and carry the child session id; D2 triggers the completion processor on it`);
      check(o, "C7/D2", at(child, "context", "finalMessageType") === "idle" && typeof at(child, "context", "finalOutcome") === "string", `${token}: the last message of context({sessionID: child}) must be {type: idle, outcome}; recovery reads the child's result there`);
    }
    check(o, "C7/D2", at(ob, "perChild", "C7_OK", "context", "finalOutcome") === "succeeded", "C7_OK: the idle marker's outcome must be `succeeded`");
    check(o, "C7/O1", list(at(ob, "perChild", "C7_OK", "context", "finalTexts")).some(t => String(t).includes("CHILD_OK")) && list(at(ob, "perChild", "C7_OK", "context", "finalTextPaths")).length >= 1, "O1: the child's final text must be readable from the last `assistant` message of context({sessionID: child}); recovery reads results from there");
    const states = list(at(ob, "parentCompletions", "states"));
    const stateOf = (token: string) => at(states.find(x => at(x, "sessionID") === at(ids, token)), "state");
    check(o, "C7/D2", at(ob, "parentCompletions", "allThreeStored") === true && stateOf("C7_OK") === "completed" && stateOf("C7_FAIL") === "error" && stateOf("C7_INT") === "cancelled", "the parent must store three completions with states completed / error / cancelled for succeeded / failed / interrupted children (D2 maps outcomes to these states)");
    check(o, "C7/D2", at(ob, "interrupt", "result", "interrupted") === true, "client.session.interrupt on a running child must report interrupted=true");
    check(o, "C7/D2", Number(at(ob, "failure", "faultAnswersServed")) >= 1 && at(ob, "failure", "retriedByHost") === false, "the host must not retry a non-retryable (400 invalid_request) provider error; recovery counts one attempt");
  },
  C8: o => {
    const ob = o.observed;
    check(o, "C8/D2", at(ob, "api", "found") === true && list(at(ob, "background", "attempts")).some(a => at(a, "target") === "parent" && at(a, "ok") === true), "client.session.background({sessionID: parent}) must move the running foreground subagent call to the background");
    check(o, "C8/D2", at(ob, "background", "executeAfter", "resultStatus") === "running" && at(ob, "background", "afterBeforeChildEnd") === true, "after the user backgrounds a call, execute.after must report the running acknowledgement before the child ends; D2 treats it like a C1 dispatch");
    check(o, "C8/D2", at(ob, "comparisonWithC1Ack", "sameStatus") === true && at(ob, "comparisonWithC1Ack", "sameShapeModuloIds") === true, "the moved call's acknowledgement must have the same shape as a native background acknowledgement (C1)");
  },
  C9: o => {
    const ob = o.observed;
    const expected: Record<string, string[]> = { read: ["path"], write: ["content", "path"], edit: ["newString", "oldString", "path"], glob: ["path", "pattern"], grep: ["path", "pattern"], list: ["filePath"], router_run: ["cwd", "script"] };
    // QA-0.1-9: the keys of a tool the host does not advertise are the test's own input: only `advertised === false` is asserted (keys recorded as unobserved).
    const UNADVERTISED_IN_FIXTURE = new Set(["list", "router_run"]);
    for (const [tool, keys] of Object.entries(expected)) {
      if (UNADVERTISED_IN_FIXTURE.has(tool)) {
        check(o, "C9/D7", at(ob, "perTool", tool, "advertised") === false, `${tool}: the host does not advertise this tool in this fixture, so its input keys are NOT observed (recorded as unobserved); if it is advertised now, move ${tool} to the key assertion above`);
        continue;
      }
      check(o, "C9/D7", at(ob, "perTool", tool, "advertised") === true && sortedKeys(at(ob, "perTool", tool, "executeBefore", "argKeys")) === sortedKeys(keys), `${tool}: execute.before must receive exactly the arguments {${keys.join(", ")}}; the lease checks read these keys`);
    }
    for (const tool of Object.keys(obj(at(ob, "perTool")))) {
      check(o, "C9/D7", at(ob, "perTool", tool, "promptError") === undefined, `${tool}: the scripted tool call's prompt must complete without error (promptError: ${String(at(ob, "perTool", tool, "promptError")).slice(0, 200)})`);
    }
    // QA-0.1-10: no fallback. The request that carried the call's result must be the one whose tool_result.tool_use_id is the call id; the "first-after-start" guess stays recorded
    // in perTool.<tool>.selectedBy but FAILS this check, so "what the model saw" is never read from a request that merely arrived later.
    for (const tool of ["glob", "grep"]) {
      check(o, "C9/D7", at(ob, "perTool", tool, "selectedBy") === "tool_use_id" && at(ob, "perTool", tool, "selectedByToolUseId") === true, `${tool}: the provider request that carried the call's result must be identified by tool_use_id === the call id (selectedBy ${String(at(ob, "perTool", tool, "selectedBy"))}; "first-after-start" is recorded but not accepted); "what the model saw" is read from that request`);
    }
    for (const tool of ["glob", "grep"]) {
      check(o, "C9/D7", at(ob, "perTool", tool, "filter", "mutable") === true && Number(at(ob, "perTool", tool, "filter", "removedLines")) >= 1 && at(ob, "perTool", tool, "filter", "sawLeasedFull") === true, `${tool}: execute.after must be able to rewrite the result (search filtering): the full pre-filter text held the leased line and the probe removed it`);
      check(o, "C9/D7", at(ob, "perTool", tool, "modelSaw", "containsLeased") === false && at(ob, "perTool", tool, "modelSaw", "containsHiddenNote") === true, `${tool}: the model must receive the rewritten result (leased lines removed, note present)`);
    }
    const unexpected = ["multiedit", "patch", "apply_patch"].filter(t => at(ob, "advertisedTools", t) !== undefined);
    check(o, "C9/O9", unexpected.length === 0, `the host now advertises ${unexpected.join(", ")}: extend lease coverage and this contract (O9)`);
  },
  C10: o => {
    const ob = o.observed;
    const kase = (name: string) => at(ob, "cases", name);
    for (const [name, status, type] of [["rate-limit-once", 429, "provider.rate-limit"], ["overloaded-once", 529, undefined]] as const) {
      const c = kase(name);
      check(o, "C10/D13", at(c, "turnCompleted") === true && at(c, "outcome") === TERMINAL.ok && list(at(c, "stepFailed")).length === 0, `${name}: a single provider fault must be retried by the host and the turn must complete, with no session.step.failed`);
      check(o, "C10/D13", list(at(c, "retryScheduled")).length >= 1 && at(c, "retryScheduled", 0, "error", "status") === status, `${name}: the capacity signal must be session.retry.scheduled with data.error.status ${status}`);
      if (type) check(o, "C10/D13", at(c, "retryScheduled", 0, "error", "type") === type, `${name}: data.error.type must be ${type}`);
      // ADR 0007 C10 / D13: the provider of a capacity signal comes from the session's preceding `session.step.started` `data.model.providerID`.
      const providerID = at(c, "stepStartedBeforeRetry", "providerID");
      check(o, "C10/D13", typeof providerID === "string" && providerID !== "", `${name}: the session.step.started preceding the retry must carry data.model.providerID (D13 reads the provider there; see stepStartedBeforeRetry.dataKeys in C10.json and re-decide the provider source if the field moved)`);
    }
    const overloadType = at(kase("overloaded-once"), "retryScheduled", 0, "error", "type");
    check(o, "C10/D13", overloadType === "provider.internal", "529 retry error.type changed — update D13's signal table");
    ob.o2OverloadErrorType = overloadType;
    for (const [name, status] of [["rate-limit-persistent", 429], ["overloaded-persistent", 529]] as const) {
      const c = kase(name);
      check(o, "C10/D13", list(at(c, "retryScheduled")).length >= 2 && at(c, "retryScheduled", 0, "error", "status") === status, `${name}: a persistent fault must keep producing session.retry.scheduled (status ${status})`);
    }
    // QA-0.1-7b: the claim is scoped to the observation window; the host may still fail the step later.
    // QA-0.1-23c: the same window claim for BOTH persistent faults (429 and 529): neither a step.failed nor any terminal execution event within the window.
    // QA-0.1-23i: the retry delays are only RECORDED (cases.<name>.retryDelaysMs; observed 2.4 s .. 12 s with the provider's retry-after 2): the host's backoff does not follow the provider's answer and nothing here asserts it does.
    for (const name of ["rate-limit-persistent", "overloaded-persistent"]) {
      const windowMs = Number(at(kase(name), "observationWindowMs"));
      check(o, "C10/D13", windowMs === PERSISTENT_WINDOW_MS && list(at(kase(name), "stepFailed")).length === 0, `${name}: a persistent fault must not produce session.step.failed — no step.failed within ${PERSISTENT_WINDOW_MS} ms (the observation window; nothing is claimed beyond it, so D13 must not rely on the host giving up on its own)`);
      check(o, "C10/D13", windowMs === PERSISTENT_WINDOW_MS && at(kase(name), "terminal") === null && at(kase(name), "stillRetryingAtCap") === true, `${name}: a persistent fault must produce no terminal execution event (succeeded / failed / interrupted) within ${PERSISTENT_WINDOW_MS} ms — the turn is still retrying at the cap (observed: ${String(at(kase(name), "outcome"))}); nothing is claimed beyond the window`);
    }
    const quota = kase("usage-limit-until-reset");
    const parsed = at(quota, "stepFailedParsed", 0);
    const resetIso = /reset at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(String(at(parsed, "message")))?.[1];
    check(o, "C10/D13", list(at(quota, "stepFailed")).length >= 1 && at(parsed, "type") === "provider.quota" && at(parsed, "status") === 429 && at(quota, "outcome") === TERMINAL.fail, "a usage limit must surface as session.step.failed with error.type provider.quota (status 429) and end the execution as failed");
    check(o, "C10/D13", list(at(quota, "retryScheduled")).length === 0, "a usage limit must not be retried by the host (no session.retry.scheduled)");
    check(o, "C10/D13", resetIso !== undefined && resetIso === at(quota, "resetAt"), "the usage-limit message must carry the reset time as `reset at <ISO-8601>` and it must equal the time the provider sent (this is the test's OWN body sentence: it proves the message text is passed through, not that a real provider's usage limit is classified the same way)");
    // QA-0.1-7a: which features of the answer make the host say provider.quota. The observed classification per variant is asserted (EXPECTED_CLASSIFICATION);
    // whether the reset time is recoverable from the surfaced error is recorded per case (resetRecoverable) and summarised in ob.usageLimitVariants.
    const summary: Obj = {};
    for (const [name, expected] of Object.entries(EXPECTED_CLASSIFICATION)) {
      const c = kase(name);
      summary[name] = { variant: at(c, "variant"), classification: at(c, "classification"), classifiedBy: at(c, "classifiedBy"), resetInMessage: at(c, "resetRecoverable", "inMessage"), resetPaths: at(c, "resetRecoverable", "paths"), responseFields: at(c, "resetRecoverable", "responseFields") };
      check(o, "C10/D13", at(c, "classification") === expected, `${name} (variant ${String(at(c, "variant"))}): the host must classify this usage-limit answer as ${expected}, observed ${String(at(c, "classification"))} (by ${String(at(c, "classifiedBy"))}); D13's quota-versus-retry rule rests on which feature of the answer triggers provider.quota (see usageLimitVariants in C10.json)`);
    }
    ob.usageLimitVariants = summary;
    // QA-0.1-7c: session.hook("retry") of the plugin API. Calls are recorded in cases.<name>.retryHook; `retry-stop` decides whether D13 can stop endless retries.
    const observed = kase("rate-limit-once-retry-observe");
    const firstCall = at(observed, "retryHook", "calls", 0);
    check(o, "C10/D13", at(observed, "retryHook", "available") === true && list(at(observed, "retryHook", "calls")).length >= 1 && at(firstCall, "errorStatus") === 429 && list(at(firstCall, "decisionKeys")).includes("retry") && at(observed, "outcome") === TERMINAL.ok, "session.hook(\"retry\") must be registrable and be called for a retryable 429 with error.status 429 and a `decision` carrying `retry` (observe only: the turn still completes)");
    const quotaObserved = kase("usage-limit-retry-observe");
    check(o, "C10/D13", at(quotaObserved, "classification") === "provider.quota" && at(quotaObserved, "retryHook", "available") === true, `usage limit with the retry hook registered: still classified provider.quota (the hook was called ${list(at(quotaObserved, "retryHook", "calls")).length} time(s) for it; see retryHook.calls)`);
    // QA-0.1-23d: on a usage limit the hook receives the host's own decision already set to {retry: false}; and the provider's response headers never reach the surfaced error (every usage-limit case).
    check(o, "C10/D13", list(at(quotaObserved, "retryHook", "calls")).length >= 1 && list(at(quotaObserved, "retryHook", "calls")).every(x => at(x, "decisionReceived", "retry") === false), `usage limit with the retry hook registered: the hook must be called and receive the decision {retry: false} (calls ${list(at(quotaObserved, "retryHook", "calls")).length}, decisions received ${json(list(at(quotaObserved, "retryHook", "calls")).map(x => at(x, "decisionReceived")))}); if it receives retry:true the host would retry a quota error and D13 must stop it itself`);
    for (const name of Object.keys(EXPECTED_CLASSIFICATION)) {
      // Only a field that can carry headers fails: `headers` / `responseHeaders` at any depth (so also `response.headers`). A `response` object holding just a `body` is not a header
      // (C10.json of run 6974ae7c: `$.response = { body }` in all five cases); the body is recorded as `responseBodySurfaced`, not judged.
      const headerFields = list(at(kase(name), "resetRecoverable", "headerFields"));
      const bodySurfaced = at(kase(name), "resetRecoverable", "responseBodySurfaced");
      check(o, "C10/D13", headerFields.length === 0, `${name}: the provider's response headers must NOT reach the surfaced error (step.failed / session.retry.scheduled error carry no \`headers\` / \`responseHeaders\` / \`response.headers\` field; found ${json(headerFields)}); response.body surfaced: ${String(at(bodySurfaced, "present"))} (${json(at(bodySurfaced, "paths"))}), so the reset time is readable from the message text AND from the body text, but no retry-after / reset header reaches the error — if a headers field appears, re-decide where the reset time is read`);
    }
    const stopCase = kase("rate-limit-persistent-retry-stop");
    const stopCalls = list(at(stopCase, "retryHook", "calls"));
    const stopFailed = list(at(stopCase, "stepFailedParsed"));
    const branch = stopCalls.length === 0 ? "hook-not-called" : !list(at(stopCase, "retryHook", "stops")).some(x => at(x, "assigned") === true) ? "decision-not-assignable" : stopFailed.length >= 1 && at(stopFailed, 0, "status") === 429 ? "stops" : "ignored";
    ob.retryStopBranch = { branch, hookCalls: stopCalls.length, stepFailed: stopFailed.length, outcome: at(stopCase, "outcome"), windowMs: at(stopCase, "observationWindowMs") };
    check(o, "C10/D13", branch === "stops" && at(stopCase, "outcome") === TERMINAL.fail, `a plugin retry hook that sets decision {retry:false} must make the host fail the step with the 429 (session.step.failed status 429, execution failed) within ${PERSISTENT_WINDOW_MS} ms; observed branch "${branch}" — if it is not "stops", D13 cannot stop endless retries through the retry hook (re-decide: external interrupt only)`);
  },
  C11: o => {
    const ob = o.observed;
    const withTools = list(at(ob, "parentWire")).filter(w => list(at(w, "toolUses")).length > 0);
    check(o, "C11/D4", json(at(ob, "hook", "harnessBeforeInput")).includes("CPX_MUTATED") && at(ob, "child", "receivedMutated") === true, "execute.before changes to subagent arguments must reach the child (the prompt the child receives is the changed one)");
    check(o, "C11/D4", withTools.length >= 1 && withTools.every(w => list(at(w, "toolUses")).every(t => at(t, "mutated") === false)), "the parent's provider requests must keep the subagent arguments the model wrote (the mutation must not leak into the next parent request)");
    check(o, "C11/D4", at(ob, "storedHistory", "hasOriginal") === true && at(ob, "storedHistory", "hasMutated") === false, "the parent's stored history must keep the original subagent arguments, not the execute.before-mutated ones");
  },
  C12: o => {
    const ob = o.observed;
    const a = at(ob, "before", "children", "C12_A");
    const b = at(ob, "before", "children", "C12_B");
    const envelopes = list(at(ob, "parent", "envelopeStates"));
    check(o, "C12/D16", at(ob, "perChild", "C12_B", "terminal") === null && at(ob, "perChild", "C12_B", "active") === false && same(at(ob, "perChild", "C12_B", "context", "roles"), ["user"]), "a child that was in flight at a host restart must have no terminal event, be inactive and hold only its user message; recovery must re-queue it (if the host now resumes or finishes it, the recovery fallback can be relaxed)");
    check(o, "C12/D16", !envelopes.some(e => at(e, "sessionID") === b), "the parent must get no completion for a child that was in flight at the restart");
    check(o, "C12/D2", at(ob, "timing", "aTerminalBeforeRestart") === true && at(ob, "timing", "aEnvelopeStoredBeforeRestart") === true, "scenario precondition: child A's terminal event and its stored completion envelope must exist before restart() is called");
    // The wake request is classified against the restart window; either side is acceptable, but exactly one, and A's completion is delivered and processed exactly once.
    check(o, "C12/D2", (at(ob, "parent", "wokeBeforeRestart") === true) !== (at(ob, "parent", "wokeAfterRestart") === true), "the parent must be woken for A's completion exactly once, classified as wokeBeforeRestart xor wokeAfterRestart (see parent.wakeArrivedAt vs timing.restartStartedAt)");
    check(o, "C12/D2", envelopes.some(e => at(e, "sessionID") === a && at(e, "state") === "completed") && at(ob, "parent", "aEnvelopesStored") === 1, "A's completion must be stored exactly once as `completed` across the restart (D2 dedupes against the persisted store)");
    check(o, "C12/D2", at(ob, "parent", "aWireDeliveries") === 1, "A's completion must reach the model (a provider request newly carrying A's envelope) exactly once across the restart; a second delivery means the host re-processes a stored completion after a restart and D2 must dedupe");
    // QA-0.1-24a: "delivered once" measured on the LAST parent provider request (the history the model finally sees), and no parent wake for A after the restart.
    check(o, "C12/D2", at(ob, "parentAfterRestart", "aOccurrencesInLastParentRequest") === 1, `A's completion must occur exactly once in the LAST parent provider request (request ${String(at(ob, "parentAfterRestart", "lastParentRequestIndex"))}; occurrences ${String(at(ob, "parentAfterRestart", "aOccurrencesInLastParentRequest"))}); 0 = never delivered, 2+ = duplicated history`);
    check(o, "C12/D2", Array.isArray(at(ob, "parentAfterRestart", "aWakesAfterRestart")) && list(at(ob, "parentAfterRestart", "aWakesAfterRestart")).length === 0, `no parent provider request that newly carries A's completion may arrive once the relaunched host process runs (found: ${json(at(ob, "parentAfterRestart", "aWakesAfterRestart"))}, relaunched at ${String(at(ob, "parentAfterRestart", "relaunchedAt"))}; a request between the restart() call and the old process's death, ${json(at(ob, "parentAfterRestart", "aWakesDuringRestartCall"))}, is A's first delivery by the old process and is judged by the exactly-once checks above); a wake for A by the new process means the host re-delivers a stored completion and D2 must dedupe (the router's journal dedupe: hasProcessed(attempt.key), src/compat/v2-hooks.ts)`);
    // QA-0.1-24b: B is only judged once the relaunched host is a NEW process whose probe plugin loaded (a second `loaded` line with a different pid).
    check(o, "C12/D16", at(ob, "restartProcess", "newProcess") === true, `after restart() the probe must log a second \`loaded\` line from a different process (pid before ${String(at(ob, "restartProcess", "pidBefore"))}, after ${String(at(ob, "restartProcess", "pidAfter"))}); otherwise the assertions about B describe a host that never restarted`);
  },
  C13: o => {
    const ob = o.observed;
    for (const n of [6, 8]) {
      const c = at(ob, "concurrency", `n${n}`);
      check(o, "C13/D13", at(c, "allArrived") === true && at(c, "peakWaiting") === n && list(at(c, "ackStatuses")).every(s => s === "running"), `n=${n}: all ${n} background children must be acknowledged running and be waiting at the provider at once (peakWaiting ${n}); D13 clamps maxParallel to 8`);
      // QA-0.1-23h: `every` over an empty list is true, so the children list must be non-empty (exactly the n children that were held) before "all finished succeeded" means anything.
      check(o, "C13/D13", at(c, "childSessions") === n && list(at(c, "terminalKinds")).length === n, `n=${n}: the host's children list for the root must contain the ${n} children (childSessions ${String(at(c, "childSessions"))}, terminalKinds ${list(at(c, "terminalKinds")).length}); an empty list would make "all finished succeeded" vacuous`);
      check(o, "C13/D13", at(c, "allEnded") === true && list(at(c, "terminalKinds")).length > 0 && list(at(c, "terminalKinds")).every(k => k === TERMINAL.ok), `n=${n}: all children must finish succeeded`);
    }
    const bg = at(ob, "parentInterrupt", "background");
    check(o, "C13/D14", at(bg, "interrupt", "result", "interrupted") === false && at(bg, "afterInterrupt", "activeChildren") === 3, "interrupting an IDLE parent must report interrupted=false and leave its 3 background children running");
    check(o, "C13/D14", at(bg, "allEndedAfterRelease") === true && list(at(bg, "perChild")).length === 3 && list(at(bg, "perChild")).every(c => at(c, "terminal", "kind") === TERMINAL.ok), "after an idle-root interrupt the background children must still finish succeeded");
    const fg = at(ob, "parentInterrupt", "foreground");
    // Host change (observed on OpenCode 2.4.6; ADR 0007 D14): since 2.3 every `subagent` call is acknowledged `running` at once, so a call written without `background` is detached as well and an
    // interrupt of the parent does not stop its children. Hosts 2.0.x run a foreground call inside the parent's turn: the interrupt ends all 3 children `interrupted`. The 2.3+ branch needs the
    // evidence (every one of the 3 acks is `running`); anything else must be the old behaviour.
    const fgKids = list(at(fg, "perChild"));
    const fgAcks = list(at(fg, "subagentAckStatuses"));
    // "Detached" is judged on what was recorded: at least one ack, every recorded ack `running`, none `completed`, and all 3 calls seen (the interrupt may land before the last call's `after` record).
    const fgCalls = Number(at(fg, "subagentCallsSeen"));
    const fgDetached = fgCalls === 3 && fgAcks.length >= 1 && fgAcks.length <= 3 && fgAcks.every(s => s === "running");
    const fgExpected = fgDetached ? TERMINAL.ok : TERMINAL.interrupted;
    check(o, "C13/D14", at(fg, "interrupt", "result", "interrupted") === true && fgKids.length === 3 && fgKids.every(c => at(c, "terminal", "kind") === fgExpected), `interrupting an ACTIVE root with foreground children must interrupt all 3 children (hosts before 2.3), or, when every recorded ack is \`running\` and none is \`completed\` (2.3+: calls are detached; acks ${json(fgAcks)} of ${String(fgCalls)} calls seen), leave all 3 running to \`${TERMINAL.ok}\` (D14: the interrupt does not stop detached children); observed ${json(fgKids.map(c => at(c, "terminal", "kind")))}`);
    const act = at(ob, "parentInterrupt", "background-active");
    check(o, "C13/O4a", at(act, "interrupt", "result", "interrupted") === true, "O4a: interrupting an active root (a held turn) with background children must report interrupted=true");
    check(o, "C13/O4a", at(act, "allEndedAfterRelease") === true && list(at(act, "perChild")).length === 3, "O4a: every background child must reach a terminal event after an active-root interrupt (none may be orphaned); the observed fate is recorded in parentInterrupt.background-active");
    // O4a resolved in ADR 0007: interrupting an ACTIVE root does not kill its background children; they keep running and finish succeeded.
    check(o, "C13/O4a", at(act, "afterInterrupt", "activeChildren") === 3, "O4a (ADR 0007): after interrupting an active root all 3 background children must still be active (an active-root interrupt does not kill background children)");
    check(o, "C13/O4a", list(at(act, "perChild")).length === 3 && list(at(act, "perChild")).every(c => at(c, "terminal", "kind") === TERMINAL.ok), "O4a (ADR 0007): every background child of an interrupted active root must end with session.execution.succeeded");
  },
  C14: o => {
    const ob = o.observed;
    for (const batch of [0, 1]) {
      const l = at(ob, "launches", batch);
      const results = list(at(l, "results"));
      // Host change (observed on OpenCode 2.4.6; the router already waits for a `running` result: src/compat/v2-client.ts #167): since 2.3 a launch with a retained context answers `ok` with
      // `status: "running"` once the child exists and `progress` returned; the child ends later. `completed` (2.0.x) stays valid; `running` needs every child to have ended `succeeded`.
      const ended = list(at(ob, "childrenEnded", "kinds"));
      const detached = results.some(r => at(r, "status") === "running");
      check(o, "C14/D14", at(l, "delivered") === true && results.length === RETAINED_COUNT && results.every(r => at(r, "ok") === true && (at(r, "status") === "completed" || at(r, "status") === "running")) && list(at(l, "errors")).length === 0 && (!detached || (Number(at(ob, "childrenEnded", "expected")) === RETAINED_COUNT * 2 && ended.length === RETAINED_COUNT * 2 && ended.every(k => k === TERMINAL.ok))), `batch ${batch + 1}: ${RETAINED_COUNT} retained-context launches must all return ok with status \`completed\` (2.0.x) or \`running\` (2.3+, the child then runs detached and must end \`succeeded\`: ${ended.length}/${String(at(ob, "childrenEnded", "expected"))} ended, kinds ${json([...new Set(ended)])}) (batch 2 runs 60 s after the turn); launcher A (D14) rests on it`);
    }
    const hooks = at(ob, "hooksForChildren");
    check(o, "C14/D14", at(hooks, "childPromptCanTriggerTool") === true && Number(at(hooks, "harnessHookRecordsForChildren")) > 0 && list(at(hooks, "perChild")).length === RETAINED_COUNT * 2 && list(at(hooks, "perChild")).every(c => list(at(c, "probeBefore")).some(b => at(b, "tool") === "read")), "the retained-context children's own tool calls must fire the tool hooks (the probe's execute.before, the harness probe's records) for every child; the router-only part is asserted separately through the guard refusals");
    check(o, "C14/D14", at(hooks, "subagentHooksOnRootAfterCapture") === 0, "a retained-context launch must fire no subagent hook on the root");
    const perChildHooks = list(at(hooks, "perChild"));
    // QA-0.1-23g positive control: the same host writes decision rows for an ordinary subagent call, so "0 rows for the retained children" below is a real absence.
    check(o, "C14/D14", Number(at(ob, "decisionRowControl", "rowsForOrdinaryCall")) >= 1, `positive control: an ordinary subagent call made by the root in this same host must produce at least one router decision row (rows for it: ${String(at(ob, "decisionRowControl", "rowsForOrdinaryCall"))}; engine ${String(at(ob, "decisionRowControl", "engine"))}; rows awaited by polling the decision log for the persister's flush${at(ob, "decisionRowControl", "waitError") === undefined ? "" : `, wait ended with: ${String(at(ob, "decisionRowControl", "waitError"))}`}); if this host writes none, routerDecisionRows === 0 for the retained children proves nothing`);
    // QA-0.1-23e: every pinned C14 check ran with the probe's OWN signal and a recording progress (not the retained ones); the retained-signal host below is recorded, not pinned.
    check(o, "C14/D14", at(ob, "launchContext", "signalReplaced") === true && at(ob, "launchContext", "progressReplaced") === true, `the pinned C14 launches must use the probe's own signal and a recording progress (launchContext.signalReplaced ${String(at(ob, "launchContext", "signalReplaced"))}, progressReplaced ${String(at(ob, "launchContext", "progressReplaced"))}); otherwise the other C14 checks describe a different launch than the one D14 assumes`);
    check(o, "C14/D14", perChildHooks.length === RETAINED_COUNT * 2 && perChildHooks.every(c => at(c, "routerDecisionRows") === 0), "retained-context launches must leave no router decision row for any child (routerDecisionRows === 0, counted in the decision log read AFTER the ordinary call's row was flushed — the positive control above — so a late flush cannot hide one): the router records decisions in subagent tool hooks, which a retained launch never fires");
    check(o, "C14/D14", perChildHooks.length === RETAINED_COUNT * 2 && perChildHooks.every(c => at(c, "firstContextBeforeFirstTool") === true), "for every retained child the first context hook must run before its first tool call (firstContextAt < firstToolAt); D14 binds role / agent / model in the context hook");
    check(o, "C14/O3", at(ob, "concurrency", "allParked") === true && at(ob, "concurrency", "peakWaiting") === RETAINED_COUNT && at(ob, "concurrency", "parkedSessions") === RETAINED_COUNT, `O3: all ${RETAINED_COUNT} retained children's first provider requests must be waiting at once (peakWaiting ${RETAINED_COUNT}, held by Gates until all arrived); if the host caps lower, clamp D13/D14 maxParallel to the observed peak (${String(at(ob, "concurrency", "peakWaiting"))})`);
    // QA-0.1-2: the router's own effect on retained children (enforced mode), measured against the control host without the router, for EVERY child of both batches.
    const children = list(at(ob, "childContract"));
    const control = list(at(ob, "control", "children"));
    const wire = "claude-sonnet-5-5";
    check(o, "C14/D14", children.length === RETAINED_COUNT * 2 && children.every(c => at(c, "session", "agent") === CHILD), `every retained child (${RETAINED_COUNT * 2}) must run with the requested non-default agent ${CHILD} (session.get agent); D14 binds role/agent at launch`);
    check(o, "C14/D14", children.every(c => same(at(c, "wireModels"), [wire]) && same(at(c, "catalogModels"), [`${SONNET}#low`])), `every retained child must run on the requested model (${SONNET}#low): the provider request body model and the host's catalog model header must match; D14 binds the model at launch`);
    check(o, "C14/D14", children.every(c => Number(at(c, "readHooksBefore")) >= 1), "every retained child's own `read` call must pass the tool hooks (execute.before)");
    // QA-0.1-23f: not "any DENIED/Refused once": ADR 0007 C14 states the duplicate-read guard text (`DENIED: you already ran this exact read …`) and 5 refusals of the 6 identical reads, per child.
    check(o, "C14/D14", children.length === RETAINED_COUNT * 2 && children.every(c => Number(at(c, "duplicateReadRefusals")) === RETAINED_READS - 1 && Number(at(c, "routerRefusals")) === Number(at(c, "duplicateReadRefusals"))), `D14 guards: with the router ENFORCED, every retained child's ${RETAINED_READS} identical \`read\` calls must meet exactly ${RETAINED_READS - 1} refusals with the duplicate-read guard text (\`DENIED: you already ran this exact read …\`) and no other refusal (per child duplicateReadRefusals/routerRefusals: ${json(children.map(c => [at(c, "duplicateReadRefusals"), at(c, "routerRefusals")]))}); if not, the router's guards do not apply to children launched with a retained context as ADR 0007 C14 states and D14's six guards must be re-decided (compare control.children)`);
    check(o, "C14/D14", control.length === LIGHT_COUNT && control.every(c => Number(at(c, "routerRefusals")) === 0 && Number(at(c, "toolResults")) === RETAINED_READS && at(c, "session", "agent") === CHILD), `control host WITHOUT the router: the same launch must show no refusal and all ${RETAINED_READS} reads must succeed (the refusal above is therefore the router's)`);
    // 2.0.x: the parent's history gets nothing. 2.3+ (observed on 2.4.6): detached children are reported to their parent like any background child, so the history may grow by exactly the
    // completions of the retained children (`synthetic`, metadata.source subagent, childID one of them, at most one each) and the parent's wake turn (`assistant` / `idle`); never a `user` message
    // or a report of another session.
    const added = list(at(ob, "parentHistory", "added"));
    const retainedKids = list(at(ob, "parentHistory", "retainedChildIDs")).map(String);
    const reportedKids = added.filter(m => at(m, "type") === "synthetic").map(m => String(at(m, "childID")));
    const growthOk = added.every(m => (at(m, "type") === "synthetic" && at(m, "source") === "subagent" && retainedKids.includes(String(at(m, "childID")))) || at(m, "type") === "assistant" || at(m, "type") === "idle") && new Set(reportedKids).size === reportedKids.length;
    check(o, "C14/D14", at(ob, "parentHistory", "unchangedAcrossLaunches") === true || growthOk, `the parent's history must get no message from retained-context launches (2.0.x), or on 2.3+ only the host's completion report of each retained child (one \`synthetic\` source=subagent per child) and the parent's wake turn (assistant / idle), never a \`user\` message or a report of another session (added: ${json(added.map(m => [at(m, "type"), at(m, "source") ?? null]))}, reports ${reportedKids.length}, duplicates ${reportedKids.length - new Set(reportedKids).size})`);
    // QA-0.1-19: launcher A binds / moves the child inside `onCreated` (= the retained `progress`), assuming the host awaits `progress` before it prompts the child.
    const binding = at(ob, "progressBinding");
    for (const batch of [0, 1]) {
      const b = at(binding, "batches", batch);
      const kids = list(at(b, "children"));
      check(o, "C14/D14", kids.length === RETAINED_COUNT, `batch ${batch + 1}: all ${RETAINED_COUNT} retained children must be seen through \`progress\` (retained-progress-called); saw ${kids.length}`);
      check(o, "C14/D14", kids.length === RETAINED_COUNT && kids.every(k => typeof at(k, "progressResolvedAt") === "number" && typeof at(k, "firstContextAt") === "number" && at(k, "resolvedBeforeFirstContext") === true),
        `batch ${batch + 1}: for every retained child the host must AWAIT \`progress\` (resolved after the probe's ${String(at(binding, "delayMs"))} ms delay) BEFORE the child's first context hook; if not, launcher A's bind / move inside onCreated races the child's first request (src/compat/v2-client.ts) and must bind in the context hook instead (per child: ${json(kids.map(k => ({ n: at(k, "n"), gapMs: at(k, "contextMinusResolvedMs") })))})`);
      check(o, "C14/D14", kids.length === RETAINED_COUNT && kids.every(k => at(k, "moveStatus") === "ok"), `batch ${batch + 1}: ctx.session.move({ sessionID, directory }) on the child from inside \`progress\` must succeed for every child (moveStatus per child: ${json(kids.map(k => at(k, "moveStatus") ?? at(k, "moveError")))})`);
      // 0.1-r3-c: the delay really ran inside `progress` (so "resolved before the first context" covers the whole window), and the
      // move took effect on the child session (its directory read back after the move is the moved directory).
      const delayMs = Number(at(binding, "delayMs"));
      check(o, "C14/D14", kids.length === RETAINED_COUNT && kids.every(k => typeof at(k, "progressTookMs") === "number" && Number(at(k, "progressTookMs")) >= delayMs),
        `batch ${batch + 1}: every retained child's \`progress\` must take at least the probe's ${delayMs} ms delay (progressTookMs per child: ${json(kids.map(k => at(k, "progressTookMs")))})`);
      const moveDir = String(at(binding, "moveDir"));
      const samePath = (a: unknown): boolean => typeof a === "string" && a !== ""
        && (process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(moveDir).toLowerCase() : path.resolve(a) === path.resolve(moveDir));
      check(o, "C14/D14", kids.length === RETAINED_COUNT && kids.every(k => samePath(at(k, "moveDirectoryAfter"))),
        `batch ${batch + 1}: after the move, every retained child's session directory must be ${moveDir} (directoryAfter per child: ${json(kids.map(k => at(k, "moveDirectoryAfter") ?? at(k, "moveGetError")))})`);
    }
    if (at(binding, "moveReadObservable") === true) {
      check(o, "C14/D14", at(binding, "allReadsInMovedDir") === true, `launcher A moves the child before its first request: every retained child's relative \`read\` must resolve inside the moved directory (file content carries the marker "${MOVED_MARKER}", never the project one); per child: ${json(list(at(binding, "reads")))}`);
    } else {
      // Unobservable: recorded, not asserted (the reason is in progressBinding.moveReadUnobservableReason).
      check(o, "C14/D14", true, `move-directory read check unobservable: ${String(at(binding, "moveReadUnobservableReason"))}`);
    }
  },
  C14b: o => {
    const ob = o.observed;
    check(o, "C14b/O4b", at(ob, "setup", "childrenHeld") === true && at(ob, "setup", "rootHeld") === true, "scenario precondition: 3 retained children and the root's turn must be in flight when the root is interrupted");
    check(o, "C14b/O4b", at(ob, "interrupt", "result", "interrupted") === true, "O4b: interrupting an active root must report interrupted=true");
    check(o, "C14b/O4b", at(ob, "launchResults", "allThreeReturned") === true, "O4b: every retained launch must return (ok or error) after an active-root interrupt; none may hang. The fate (killed or finished) is recorded in afterInterrupt / perChild / launchResults");
    const launches = list(at(ob, "launchResults", "results"));
    // Host change (observed on OpenCode 2.4.6): since 2.3 a retained launch answers `running` and the child runs detached, so "the interrupt does not abort the launch" is read on the children:
    // every launch is ok with status `completed` (2.0.x) or `running` (2.3+), and then all 3 children must have ended `succeeded` (the active-root interrupt did not stop them).
    const endedKinds = list(at(ob, "childrenEnded", "kinds"));
    const detachedLaunches = launches.some(r => at(r, "status") === "running");
    check(o, "C14b/O4b", launches.length === 3 && launches.every(r => at(r, "ok") === true && (at(r, "status") === "completed" || at(r, "status") === "running")) && (!detachedLaunches || (endedKinds.length === 3 && endedKinds.every(k => k === TERMINAL.ok))), `O4b (ADR 0007): every retained launch must return ok with status completed (2.0.x) or running (2.3+: the 3 detached children must end ${TERMINAL.ok}, ended kinds ${json(endedKinds)}) after an active-root interrupt (the interrupt does not abort retained-context launches)`);
  },
  C15: o => {
    const ob = o.observed;
    check(o, "C15/D3", at(ob, "hook", "fired") === true && list(at(ob, "hook", "rewriteLines")).some(l => at(l, "did") === true && Number(at(l, "replacements")) >= 1), "the compaction hook must fire and be able to rewrite the compaction request's messages; D3 applies the held placeholder in compaction too");
    // The post-compaction context() is the compacted view (compaction record + idle), so the original is judged on the snapshot taken BEFORE compact()
    // and, when a client API still returns the pre-compaction messages, on the full log (recorded in fullLog; if none does, the snapshot is the evidence).
    check(o, "C15/D3", at(ob, "preCompaction", "hasOriginal") === true && at(ob, "preCompaction", "hasPlaceholder") === false, "before compaction the stored history must hold the original text and no placeholder (the held placeholder is applied per request only)");
    const apiResults = Object.values(at(ob, "fullLog", "apis") as object);
    // O5 (ADR 0007): a full-log API must return the pre-compaction messages; this also makes the `every` below non-vacuous.
    check(o, "C15/O5", apiResults.some(a => at(a, "status") === "ok" && at(a, "hasOriginal") === true), "O5: at least one full-log client API (message.list / session.export) must answer ok and still hold the original text after compaction; if none does, the stored-original claim rests only on the pre-compaction snapshot and must be re-decided");
    check(o, "C15/O5", at(ob, "fullLog", "anyApiReturnsPreCompaction") === true, "O5: a full-log API must return the pre-compaction history (fullLog.anyApiReturnsPreCompaction)");
    check(o, "C15/D3", at(ob, "stored", "hasPlaceholder") === false && apiResults.length > 0 && apiResults.every(a => at(a, "hasPlaceholder") === false), "the placeholder must not be persisted anywhere: not in the post-compaction context, not in the full message log or export");
    check(o, "C15/O5", at(ob, "compaction", "succeeded") === true && list(at(ob, "compaction", "statuses")).length >= 1, "O5: the scripted compaction must succeed: every compaction record has status `completed` and no error (the summary follows the host's template)");
    check(o, "C15/O5", at(ob, "compaction", "requestKind") === "compaction" && at(ob, "compaction", "requestHasPlaceholder") === true && at(ob, "compaction", "requestHasOriginal") === false && typeof at(ob, "compaction", "placeholderLeaf") === "string", "O5: the compaction request body must carry the placeholder (asserted at a leaf path) and not the original");
    // QA-0.1-11: variant with a REAL background completion in the compacted history and both rewrite modes active.
    const v = at(ob, "realCompletion");
    check(o, "C15/D3", at(v, "storedEnvelopeBeforeCompact") === true, "scenario precondition: the history to compact must hold a real completion envelope (`<subagent …>` on 2.0.x, `<background-result kind=\"subagent\" …>` on 2.3+; a real background child's completion)");
    check(o, "C15/D3", at(v, "hookSawEnvelope") === true && Number(at(v, "completionReplacements")) >= 1, "the compaction hook must see the real completion envelope in event.messages and be able to replace it with the placeholder (D3 held results in compaction)");
    check(o, "C15/D3", at(v, "requestKind") === "compaction" && at(v, "requestHasPlaceholder") === true && at(v, "requestHasEnvelope") === false, "the compaction request must carry the placeholder and NOT the raw completion envelope when a real background completion is in the compacted history");
    check(o, "C15/O5", at(v, "statuses") !== undefined && list(at(v, "statuses")).length >= 1 && at(v, "succeeded") === true, "the compaction of a session holding a real completion must complete: every compaction record has status `completed` and no error");
  },
  C16: o => {
    const ob = o.observed;
    const serverPid = at(ob, "serverPid");
    check(o, "C16/D16", typeof serverPid === "number" && Number.isSafeInteger(serverPid) && serverPid > 0 && at(ob, "probePid") === serverPid, "the probe plugin's process.pid must equal client.server.info().pid; launcher liveness is server-process liveness");
    check(o, "C16/D16", at(ob, "treeKill") === false && at(ob, "killedPid") === serverPid, "the restart must kill only the SDK-reported server pid, never its process tree");
    check(o, "C16/D16", at(ob, "before", "held") === true && at(ob, "before", "active") === true && at(ob, "before", "endEvent") === null, "scenario precondition: the child must be active at a still-open, held provider request with no terminal event before the kill");
    check(o, "C16/D16", at(ob, "childClosed") === true && at(ob, "connectionClosed", "kind") === "connection-closed" && Number(at(ob, "connectionClosed", "at")) >= Number(at(ob, "timing", "restartStartedAt")) && Number(at(ob, "connectionClosed", "at")) <= Number(at(ob, "timing", "relaunchStartedAt")), "killing only the server pid must close the held child's provider connection BEFORE relaunch, gate release or teardown");
    check(o, "C16/D16", at(ob, "restartProcess", "newProcess") === true, "the probe must load in a new process before checking the retained child's state");
    check(o, "C16/D16", at(ob, "afterRelaunch", "endEvent") === null && at(ob, "afterRelaunch", "active") === false, "after a pid-only kill and relaunch the held child must have no terminal event and must not be in session.active()");
    check(o, "C16/D16", at(ob, "afterRelaunch", "contextUnchanged") === true && same(at(ob, "before", "contextShape"), at(ob, "afterRelaunch", "contextShape")) && same(at(ob, "afterRelaunch", "contextShape", "roles"), ["user"]) && at(ob, "afterRelaunch", "contextShape", "containsChildOk") === false, "the retained child's stored context must be unchanged and contain only its user message, as in C12 (no resumed response or idle/end message)");
    const tools = list(at(ob, "toolRuns"));
    const bothTools = tools.length === 2 && sortedKeys(tools.map(run => at(run, "token"))) === sortedKeys(["C16_DIRECT", "C16_NPM"]);
    const open = (status: unknown): boolean => status === "running" || status === "streaming" || status === "pending";
    const bothReads = (run: unknown, predicate: (read: unknown) => boolean): boolean => ["immediate", "delayed"].every(key => predicate(at(run, key)));
    // Additional checks 9-15: R2-1's stored-open-tool premise; process survival itself is deliberately NOT asserted.
    check(o, "C16/D16", bothTools && at(ob, "holdPrecondition", "ready") === true && at(ob, "holdPrecondition", "shellAdvertised") === true && tools.every(run => at(run, "ackStatus") === "running" && at(run, "activeBefore") === true && open(at(run, "before", "status"))) && at(ob, "shellRun", "activeBefore") === true && open(at(ob, "shellRun", "before", "status")), "9: precondition: both background spawn-hold tools and the host shell must be running, with all three pid files, both spawned records and every heartbeat advancing over >=1 s BEFORE the kill");
    check(o, "C16/D16", bothTools && tools.every(run => bothReads(run, read => at(read, "terminal") === null && at(read, "active") === false)), "10: after relaunch both executing-tool children must have no terminal event and be absent from session.active() on both reads");
    check(o, "C16/D16", bothTools && tools.every(run => typeof at(run, "callID") === "string" && bothReads(run, read => at(read, "tool", "visible") === true && open(at(read, "tool", "status")))), "11: each child's exact cpx_probe_spawn_hold call must remain running/streaming/pending on BOTH stored-context reads (never completed, error or missing)");
    check(o, "C16/D16", bothTools && tools.every(run => bothReads(run, read => at(read, "historyToolInFlight") === true)) && at(ob, "providerHeldControl", "immediate") === false && at(ob, "providerHeldControl", "delayed") === false && same(at(ob, "afterRelaunch", "contextShape", "roles"), ["user"]), "12: the PRODUCT historyToolInFlight must be true for both tool children on both reads, and false for the provider-held user-only child (positive control)");
    check(o, "C16/D16", bothTools && tools.every(run => at(run, "selfView", "visible") === true && open(at(run, "selfView", "status"))), "13: both tools must see their own OPEN stored call via ctx.session.context before spawning anything; an invisible/missing self-view disproves the premise");
    check(o, "C16/D16", typeof at(ob, "shellRun", "callID") === "string" && bothReads(at(ob, "shellRun"), read => at(read, "tool", "visible") === true && open(at(read, "tool", "status"))), "14: R2's exact HOST shell tool call must still be open on both post-relaunch context reads");
    const processes = list(at(ob, "O16", "processes"));
    const classified = list(at(ob, "O16", "beforeRelaunch"));
    check(o, "C16/O16", processes.length > 0 && processes.length === classified.length && list(at(ob, "O16", "requiredPids")).every(pid => processes.some(p => at(p, "pid") === pid)) && processes.every(p => classified.some(row => at(row, "pid") === at(p, "pid") && typeof at(row, "alive") === "boolean" && typeof at(row, "sameProcess") === "boolean" && Number(at(row, "observedAt")) <= Number(at(ob, "timing", "relaunchStartedAt")))), "15: O16 observation integrity: every directPid and leaf must be snapshotted, and every recorded process classified alive/dead with known creation-identity equality BEFORE relaunch; process fate and beat survival are observations, NOT host assertions");
  },
  O6b: o => {
    const ob = o.observed;
    const calls = list(at(ob, "pluginApi", "calls"));
    const call = (name: string): unknown => calls.find(c => at(c, "name") === name);
    check(o, "O6b/D15", at(ob, "pluginApi", "childHeldWhenCalled") === true && at(ob, "pluginApi", "armed") !== undefined && at(ob, "pluginApi", "start", "sessionMethods") !== undefined, "scenario precondition: the probe tool must arm the plugin API run once the root's turn ended, with the target child held at the provider");
    check(o, "O6b/D15", at(call("context"), "status") === "ok" && at(call("context"), "resultKind") === "array" && Number(at(call("context"), "resultLength")) >= 2, "ctx.session.context({ sessionID }) from a plugin must return the session's messages (an array with the prompts of the turn)");
    check(o, "O6b/D15", at(call("synthetic"), "status") === "ok" && at(call("synthetic"), "input", "resume") === true, "ctx.session.synthetic({ sessionID, text, description, metadata, resume: true }) must exist on the plugin session API and be accepted");
    check(o, "O6b/D15", at(ob, "pluginApi", "syntheticWake", "woke") === true && at(ob, "pluginApi", "syntheticWake", "wireCarriesText") === true && at(ob, "pluginApi", "storedHasText") === true, "a plugin-side synthetic message with resume=true must wake the idle parent: a new provider request carrying the text, and the text is stored (D3 delivery / D15 wake from a plugin)");
    check(o, "O6b/D15", at(call("interrupt"), "status") === "ok" && at(ob, "pluginApi", "interruptResult", "interrupted") === true && at(ob, "pluginApi", "childTerminal", "kind") === TERMINAL.interrupted, "ctx.session.interrupt({ sessionID }) from a plugin on a held running child must report interrupted=true and the child must end with session.execution.interrupted (same as client.session.interrupt, C7)");
  },
  O6: o => {
    const ob = o.observed;
    check(o, "O6/D15", at(ob, "synthetic", "api", "onClient") === true && at(ob, "synthetic", "tries", 1, "error") === undefined, "client.session.synthetic must exist on the client and accept {sessionID, text, description, metadata, resume}");
    check(o, "O6/D15", at(ob, "synthetic", "tries", 0, "input", "resume") === false && at(ob, "synthetic", "tries", 0, "error") === undefined && at(ob, "synthetic", "tries", 0, "woke") === false, "O6 (ADR 0007): a synthetic message posted with resume=false must be accepted and must NOT wake an idle parent (no new provider request)");
    check(o, "O6/D15", at(ob, "synthetic", "tries", 1, "woke") === true && at(ob, "synthetic", "tries", 1, "wireCarriesText") === true, "O6: a synthetic message posted with resume=true must wake an idle parent (a new provider request carrying the text); D3 delivery and the D15 wake channel depend on it");
  },
};
