/** Real-host smoke test of `routing.continuation.budget: "once"` (OpenCode v2): a held role child that stops on its budget is continued ONCE
 * by the router (the product's runner, `internal: false`) before its verdict. Unlike test/smoke/continuation-spike.smoke.test.ts (a
 * measurement), these tests ASSERT the feature; the host facts they build on are in docs/qa/continuation/spike.md.
 *
 *   RUN_OC_SMOKE_CONTINUATION=1 OPENCODE_V2_BIN=<abs path to opencode 2> \
 *     npx vitest run --config vitest.smoke.config.ts test/smoke/continuation.smoke.test.ts [-t "<fragment>"]
 *
 * Run ONE test per process (`-t`): every test boots its own isolated host (helpers/routing-host.ts), in roles mode with the roles lane's
 * options (test/smoke/roles.smoke.test.ts:134-155 `startRolesHost`, 1018-1020 the budget-3 explorer, enforcement enforced): the project is
 * a git repository with e0..e7.txt (`makeRoleWorld`, the lane's `makeWorld` without worktrees). The root dispatches an `explorer` with
 * `VERIFY: required` and an `[acceptance]` block (criteria: the scripted grader judges), so the router HOLDS the child's result. The child
 * follows a `CHILD_SCRIPT64` of five reads (its budget is three: the 4th and 5th are refused by the guard) and answers
 * `NEED MORE: budget` + a partial line. Round 2 (the router's own continuation, prompt = CONTINUATION_PROMPT + the dispatch's carried
 * verification text) is scripted by a `replyRules` entry of the scripted provider keyed on the prompt's second line: read e3.txt, read
 * e4.txt, then answer `DONE:` + a marker line. Every test writes one record to docs/qa/continuation/<id>.json BEFORE it fails.
 *
 * Tests (-t fragments) and their records:
 *  - "C1 continuation once"               C1-continuation-once.json: the router continues the child; one PASS verdict on round 2.
 *  - "C2 key absent"                      C2-key-absent-control.json: no key, today's UNVERIFIABLE verdict with the budget notice.
 *  - "C3a interrupt during round 2"       C3a-interrupt-during-round-2.json: an interrupt of the ACTIVE root while round 2 runs does
 *                                         nothing to the continuation (no abort, the child stays active, the host starts no root turn).
 *  - "C3b interrupt before round 1 ends"  C3b-interrupt-before-round-1-ends.json: a visible interrupt of the root before round 1 ends
 *                                         keeps the dispatch from being continued (today's verdict, no continuation prompt).
 *  - "C4 interrupt idle parent"           C4-interrupt-idle-parent.json: an idle root's interrupt is invisible; the continuation goes on.
 *  - "C5 restart during round 2"          C5-restart-during-round-2.json: a host restart while round 2 is held; one verdict, no
 *                                         second continuation.
 * The interrupt rule these pin (the product after the first run's C3): a visible interrupt of the parent only keeps a continuation from
 * STARTING; one while round 2 runs leaves it alone. The first run's C3 record (docs/qa/continuation/W2-abort-on-parent-interrupt.json, the
 * rule before) keeps its measurements; this file no longer makes them.
 */
import { afterAll, describe, it } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { messageText } from "../../src/compat/child-history";
import { CONTINUED_ONCE_NOTICE } from "../../src/compat/background";
import { CONTINUATION_PROMPT, RUNNER_CHILD_REPORT_TEXT } from "../../src/compat/v2-hooks";
import {
  ROOT, RoutingHost, arr, clip, decodeScriptsForEvidence, delay, evidenceHostVersion, obj, ref, runScenario, scriptLine, stopAllHosts, str, waitFor,
  type HostOptions, type Obj, type Scenario, type ScriptStep, type WireRequest,
} from "./helpers/routing-host";

const RUN = process.env.RUN_OC_SMOKE_CONTINUATION === "1";
const d = RUN ? describe : describe.skip;
afterAll(async () => { await stopAllHosts(); }, 60_000);

/** Where the records go (`runScenario`'s `evidenceTo`; the helper's default is docs/qa/cost-aware-routing/evidence-3.2/). */
const EVIDENCE = path.join(ROOT, "docs", "qa", "continuation");
const ROLE_AGENT = "explorer";
/** In round 1's answer only. */
const PARTIAL_MARK = "CONT-R1-PARTIAL";
/** In round 2's answer only. */
const DONE_MARK = "CONT-R2-DONE";
const ROUND_1_TEXT = `NEED MORE: budget\n${PARTIAL_MARK} read e0.txt to e2.txt; e3.txt and e4.txt remain`;
const ROUND_2_TEXT = `DONE: ${DONE_MARK} e3.txt:1 e4.txt:1`;
/** The line of the product's continuation prompt that no other prompt of the scenario carries (the rule's key). */
const ROUND_2_KEY = CONTINUATION_PROMPT.split("\n")[1] ?? CONTINUATION_PROMPT;
/** Marks the root turn C3a / C3b hold in the provider so that the root is ACTIVE when it is interrupted. */
const ROOT_HOLD_MARKER = "CONT_ROOT_HOLD";
/** Any text of the interrupt rule before the first run (a non-waking verdict that said the router stopped the continuation): it must be gone. */
const STOPPED_TEXT = /continuation stopped/i;
/** The line the router adds when an interrupt falls between the eligibility check and the start of the run (recorded in C3b, not asserted). */
const NOT_CONTINUED_INTERRUPTED = "[router] not continued: the parent was interrupted";
const C5_AFTER_RESTART_TEXT = "C5: the host was restarted; what is the state of the delegated work?";
const NOT_AWAITING = /an end event met an attempt that is not awaiting one/;
const BUDGET_NOTICE = "[router budget]";

// ------------------------------------------------------------------------------------------------ the world and the host ----
/** The roles lane's repository (roles.smoke.test.ts:75-121 `makeWorld`) without the worktrees: built BEFORE the host starts. */
async function makeRoleWorld(root: string, project: string): Promise<void> {
  const emptyConfig = path.join(root, "empty.gitconfig");
  await writeFile(emptyConfig, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", "-c", "core.hooksPath=", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: project, encoding: "utf8", windowsHide: true, env });
  git("init", "-q", "-b", "main");
  await writeFile(path.join(project, "m.txt"), "main\n");
  await writeFile(path.join(project, "parser.ts"), "export function parse(text: string): string[] {\n  return text.split(' ');\n}\n");
  for (let i = 0; i < 8; i++) await writeFile(path.join(project, `e${i}.txt`), "main\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
}

/** The roles lane's host options (see the header); `continuation` is the `routing.continuation.budget` key, or absent. */
function roleHostOptions(continuation: "once" | undefined): HostOptions {
  return {
    longPaths: true,
    prepare: async ({ root, project }) => { await makeRoleWorld(root, project); },
    routing: { engine: "enforce", delegation: "roles", ...(continuation === undefined ? {} : { continuation: { budget: continuation } }) },
    overrides: { roleAgents: { explorer: { budget: { fast: 3 } } }, enforcement: { mode: "enforced", verify: { minGraderTier: "heavy" } } },
    probe: { lifecycle: true },
  };
}

// ------------------------------------------------------------------------------------------------------------ small helpers ----
function textsOfContent(content: unknown): string[] {
  if (typeof content === "string") return [content];
  const out: string[] = [];
  for (const part of arr(content).map(obj)) {
    if (typeof part.text === "string") out.push(part.text);
    else if (part.content !== undefined) out.push(...textsOfContent(part.content));
  }
  return out;
}
/** Every text of a provider request, tool-result contents included. */
const blockTexts = (request: WireRequest): string[] => request.messages.flatMap(m => textsOfContent(m.content));
function leaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) leaves(v, out);
  else if (value !== null && typeof value === "object") for (const v of Object.values(value)) leaves(v, out);
  return out;
}
/** A text as lines of at most 500 characters: the record's 600-character clip then loses nothing. */
const verbatim = (text: string, max = 4_000): string[] => text.slice(0, max).split(/\r?\n/).flatMap(line => line.match(/.{1,500}/gs) ?? [""]);
const isStateTail = (m: Obj): boolean => textsOfContent(m.content).some(t => t.trimStart().startsWith("<router-state>"));
function lastMessageView(request: WireRequest): Obj {
  const message = request.messages.filter(m => !isStateTail(m)).at(-1);
  if (message === undefined) return {};
  const blockTypes = typeof message.content === "string" ? ["text"] : arr(message.content).map(obj).map(b => str(b.type));
  return { role: message.role, blockTypes, text: clip(textsOfContent(message.content).join(" | "), 300) };
}
const activeIDs = async (host: RoutingHost): Promise<string[]> => Object.keys(await host.client.session.active());
const isActive = async (host: RoutingHost, id: string): Promise<boolean> => Object.hasOwn(await host.client.session.active(), id);
const hostOutput = (host: RoutingHost): string => host.tail(100_000_000);

/** What a failing wait says it saw: the active set, the provider requests of each named session, the scripted provider's errors. */
function seenOf(host: RoutingHost, ids: Record<string, string>): () => Promise<string> {
  return async () => JSON.stringify({
    active: await activeIDs(host),
    requests: Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, host.requestsOf(id).map(r => `#${r.seq} ${r.agent ?? "?"} ${r.reply}${r.toolResult ? " (tool result)" : ""}${roundTwoPosition(r) === undefined ? "" : ` [round 2, position ${roundTwoPosition(r)}]`}`)])),
    providerErrors: host.provider.errors, hostErrors: host.errorLines().slice(-5),
  });
}
async function needed<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs: number, seen: () => Promise<string>): Promise<T> {
  try {
    return await waitFor(label, probe, timeoutMs, 200);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}; seen: ${await seen()}`);
  }
}

/** The arrival time of every provider request (polled every 40 ms: the scripted provider records no clock). */
function watchRequests(host: RoutingHost): { stamps: Map<number, number>; stop(): Promise<void> } {
  const stamps = new Map<number, number>();
  let running = true;
  const loop = (async () => {
    while (running) {
      const now = Date.now();
      for (const r of host.provider.requests) if (!stamps.has(r.seq)) stamps.set(r.seq, now);
      await delay(40);
    }
  })();
  return { stamps, stop: async () => { running = false; await loop; } };
}

/** A reply the scripted provider holds until `open()` (or until `capMs` passes, so nothing dangles). */
interface Gate { readonly promise: Promise<void>; open(): void }
function makeGate(capMs: number): Gate {
  let release: () => void = () => undefined;
  const promise = new Promise<void>(resolve => { release = resolve; });
  const timer = setTimeout(() => release(), capMs);
  if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
  return { promise, open: () => { clearTimeout(timer); release(); } };
}

// -------------------------------------------------------------------------------------------- round 2 of the scripted child ----
/**
 * Where a provider request of the child stands in the router's continuation: undefined for a request before the continuation prompt
 * (round 1: the `CHILD_SCRIPT64` scripting answers it); else the number of tool results after the prompt (0: the prompt itself, 1: after
 * the first round-2 read, 2: after the second).
 */
function roundTwoPosition(request: WireRequest): number | undefined {
  let at = -1;
  request.messages.forEach((m, i) => { if (m.role !== "assistant" && textsOfContent(m.content).some(t => t.includes(ROUND_2_KEY))) at = i; });
  if (at < 0) return undefined;
  let results = 0;
  for (const m of request.messages.slice(at + 1)) results += arr(m.content).map(obj).filter(b => b.type === "tool_result").length;
  return results;
}
/** Round 2's script: read e3.txt, read e4.txt (the guard's NEW round must allow them), then `DONE:` + marker. `gate` holds the FIRST round-2 reply. */
function installRoundTwoScript(host: RoutingHost, root: string, gate?: Gate): void {
  host.provider.replyRules.push(request => {
    if (request.session === undefined || request.session === root || request.agent !== ROLE_AGENT) return undefined;
    const position = roundTwoPosition(request);
    if (position === undefined) return undefined;
    if (position === 0) return { tool: "read", input: { path: path.join(host.project, "e3.txt") }, ...(gate === undefined ? {} : { hold: gate.promise }) };
    if (position === 1) return { tool: "read", input: { path: path.join(host.project, "e4.txt") } };
    return { text: ROUND_2_TEXT };
  });
}
/** A round-1 request of the child that the `CHILD_SCRIPT64` scripting answers with its final text (the budget claim: no scripted step left). */
const isRoundOneFinal = (host: RoutingHost, request: WireRequest): boolean =>
  request.agent === ROLE_AGENT && roundTwoPosition(request) === undefined && host.provider.scriptPosition(request.messages)?.hasStep === false;
/**
 * C3b: holds the child's ROUND-1 final answer until `gate` opens. The rule only holds (no `text`): the scripted final text still answers.
 * Round-2 requests (they also carry the old script in their history) are left to the round-2 rule; the root (agent `build`) and the
 * grader (no rule is asked for it) are never held.
 */
function installRoundOneFinalHold(host: RoutingHost, gate: Gate): void {
  host.provider.replyRules.push(request => (request.session !== undefined && isRoundOneFinal(host, request) ? { hold: gate.promise } : undefined));
}
const round2Requests = (host: RoutingHost, child: string): WireRequest[] => host.requestsOf(child).filter(r => roundTwoPosition(r) !== undefined);
const round1Requests = (host: RoutingHost, child: string): WireRequest[] => host.requestsOf(child).filter(r => roundTwoPosition(r) === undefined);

interface ToolState { tool?: string; status?: string; errorType?: string; errorMessage?: string }
const toolStatesOf = (history: readonly unknown[]): ToolState[] => history.flatMap(m => arr(obj(m).content).map(obj)).filter(part => part.type === "tool").map(part => {
  const state = obj(part.state);
  const view: ToolState = {};
  const tool = str(part.tool) ?? str(part.name);
  if (tool !== undefined) view.tool = tool;
  if (str(state.status) !== undefined) view.status = str(state.status);
  if (str(obj(state.error).type) !== undefined) view.errorType = str(obj(state.error).type);
  if (str(obj(state.error).message) !== undefined) view.errorMessage = String(obj(state.error).message).slice(0, 300);
  return view;
});
const assistantTexts = (history: readonly unknown[]): string[] => history.filter(m => obj(m).type === "assistant").map(m => messageText(m) ?? "");
const summarize = (history: readonly unknown[]): Obj[] => history.map(m => {
  const entry = obj(m);
  // The first prompt of a role child carries a base64 script with absolute paths: decoded (and redacted) before it is clipped.
  return { id: entry.id, type: entry.type, finish: entry.finish, outcome: entry.outcome, text: clip(decodeScriptsForEvidence(messageText(m)), 200) };
});
/** What round 1 must have been for the continuation to mean anything: three reads, two refused by the guard, the budget claim as the answer. */
function roundOneProblems(history: readonly unknown[]): string[] {
  const states = toolStatesOf(history);
  const problems: string[] = [];
  const first = states.slice(0, 5).map(s => s.status);
  if (JSON.stringify(first) !== JSON.stringify(["completed", "completed", "completed", "error", "error"])) problems.push(`the child's first five tool states were ${JSON.stringify(first)}, expected 3 completed then 2 error`);
  for (const [i, s] of states.slice(3, 5).entries()) if (!/budget/i.test(s.errorMessage ?? "")) problems.push(`the refusal of read #${i + 4} does not name the budget: ${JSON.stringify(s)}`);
  if (!assistantTexts(history).some(t => t.includes("NEED MORE: budget") && t.includes(PARTIAL_MARK))) problems.push("no assistant answer of the child is the budget claim with the partial line");
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------- verdicts ----
interface VerdictView { handle: string; verdict: string; body: string; where: string[] }
interface Verdicts { byHandle: Map<string, VerdictView>; syntheticPosts: number; firstRequestSeq: number | undefined; carriedByRequests: number[] }
const verdictRegex = (child: string): RegExp => new RegExp(`<router-verdict handle="([^"]+)" sessionID="${child}" verdict="([^"]*)">\\n?([\\s\\S]*?)\\n?</router-verdict>`, "g");
/**
 * Every `<router-verdict>` about `child` that the root's side shows, from three sources: the root's provider requests (its history as the
 * model got it), the root's session events (the host's `session.synthetic` post), and the root's stored history (`session.context`).
 * Counted by handle; `syntheticPosts` counts the `session.synthetic` events carrying one (a second post of the same verdict).
 */
async function collectVerdicts(host: RoutingHost, root: string, child: string): Promise<Verdicts> {
  const byHandle = new Map<string, VerdictView>();
  const add = (where: string, text: string): void => {
    for (const m of text.matchAll(verdictRegex(child))) {
      const view = byHandle.get(m[1]!) ?? { handle: m[1]!, verdict: m[2]!, body: m[3]!, where: [] };
      if (!view.where.includes(where)) view.where.push(where);
      byHandle.set(m[1]!, view);
    }
  };
  const carriedByRequests: number[] = [];
  for (const r of host.requestsOf(root)) {
    let carries = false;
    for (const t of blockTexts(r)) { if (verdictRegex(child).test(t)) carries = true; add("provider-request", t); }
    if (carries && r.kind === "primary") carriedByRequests.push(r.seq);
  }
  let syntheticPosts = 0;
  for (const e of await host.events()) {
    if (str(obj(e.data).sessionID) !== root || !e.type.startsWith("session.")) continue;
    const texts = leaves(e.data).filter(t => verdictRegex(child).test(t));
    for (const t of texts) add(`event ${e.type}`, t);
    if (e.type === "session.synthetic" && texts.length > 0) syntheticPosts += 1;
  }
  for (const m of await host.client.session.context({ sessionID: root })) for (const t of leaves(m)) add("session.context", t);
  return { byHandle, syntheticPosts, firstRequestSeq: carriedByRequests[0], carriedByRequests };
}
const onlyVerdict = (v: Verdicts): VerdictView | undefined => (v.byHandle.size === 1 ? [...v.byHandle.values()][0] : undefined);
/** True once the root's side shows at least one verdict about the child. */
const verdictSeen = async (host: RoutingHost, root: string, child: string): Promise<true | undefined> => ((await collectVerdicts(host, root, child)).byHandle.size > 0 ? true : undefined);

// ------------------------------------------------------------------------------------------------------------------ events ----
/** The session events of the named sessions since `sinceMs` (the probe's clock), oldest first, times relative to `sinceMs`. */
async function eventTrail(host: RoutingHost, ids: Record<string, string>, sinceMs: number): Promise<Obj[]> {
  const trail: Obj[] = [];
  for (const e of await host.events()) {
    if ((e.__t ?? 0) < sinceMs || !e.type.startsWith("session.")) continue;
    const sessionID = str(obj(e.data).sessionID);
    const who = Object.entries(ids).find(([, id]) => id === sessionID)?.[0];
    if (who === undefined) continue;
    trail.push({ t: (e.__t ?? 0) - sinceMs, session: who, type: e.type, ...(/execution|fail|interrupt|inbox|synthetic|idle|retry/.test(e.type) ? { data: decodeScriptsForEvidence(clip(e.data, 400)) } : {}) });
  }
  return trail;
}
function rootTurns(host: RoutingHost, root: string, stamps: Map<number, number>, since: number): Obj[] {
  return host.requestsOf(root).filter(r => r.kind === "primary").map(r => ({
    seq: r.seq, tMs: (stamps.get(r.seq) ?? since) - since, reply: r.reply, afterAToolResult: r.toolResult, messages: r.messages.length, last: lastMessageView(r),
  }));
}
/** The root's texts about the child (each once, at the first request that carried it): where the placeholder, the verdict and the budget notice appear. */
function aboutTheChild(host: RoutingHost, root: string, child: string): Obj[] {
  const seen = new Set<string>();
  const found: Obj[] = [];
  for (const request of host.requestsOf(root)) {
    for (const text of blockTexts(request)) {
      if (text === "" || seen.has(text) || text.trimStart().startsWith("<router-state>")) continue;
      if (!text.includes(child) && !/\[router|<router-verdict|<background-result/.test(text)) continue;
      seen.add(text);
      const kinds: string[] = [];
      if (/<subagent\b[^>]*state="held"/.test(text)) kinds.push("held-placeholder");
      if (/<router-verdict\b/.test(text)) kinds.push("router-verdict");
      if (/<background-result\b/.test(text) && !/<router-verdict\b/.test(text)) kinds.push("background-result");
      if (text.includes(BUDGET_NOTICE)) kinds.push("budget-notice");
      if (text.includes(RUNNER_CHILD_REPORT_TEXT)) kinds.push("neutral-runner-line");
      if (text.includes(PARTIAL_MARK)) kinds.push("carries-round-1-text");
      if (text.includes(DONE_MARK)) kinds.push("carries-round-2-text");
      found.push({ seq: request.seq, rootReply: request.reply, kinds, text: verbatim(text) });
    }
  }
  return found;
}

// ----------------------------------------------------------------------------------------------------------------- the rig ----
type Check = (name: string, ok: boolean, detail?: unknown) => void;
interface Rig { host: RoutingHost; s: Scenario; check: Check; stamps: Map<number, number>; timings: Record<string, number> }
interface Dispatched { root: string; child: string; callID: string; t0: number; ids: Record<string, string> }

/**
 * One isolated host per test; `runScenario` writes the record whatever happens. The body records observations and `check`s; the
 * scenario's verdict is "every check held". A precondition that fails THROWS (the record then says ERROR with what was seen).
 */
async function withRig(id: string, expectation: string, continuation: "once" | undefined, body: (rig: Rig) => Promise<void>): Promise<void> {
  await runScenario(id, expectation, async s => {
    const checks: Obj[] = [];
    const failures: string[] = [];
    const check: Check = (name, ok, detail) => {
      checks.push({ name, ok, ...(detail === undefined ? {} : { detail: clip(decodeScriptsForEvidence(detail), 500) }) });
      if (!ok) failures.push(`${name}${detail === undefined ? "" : ` (${JSON.stringify(clip(decodeScriptsForEvidence(detail), 300))})`}`);
    };
    const timings: Record<string, number> = {};
    s.observed.timingsMs = timings;
    s.observed.checks = checks;
    const startedAt = Date.now();
    let host: RoutingHost | undefined;
    let watcher: ReturnType<typeof watchRequests> | undefined;
    try {
      host = await RoutingHost.start(id.toLowerCase(), roleHostOptions(continuation));
      timings.hostBoot = Date.now() - startedAt;
      s.observed.hostVersion = evidenceHostVersion();
      s.observed.keyUnderTest = continuation === undefined ? "routing.continuation absent" : `routing.continuation.budget = ${continuation}`;
      watcher = watchRequests(host);
      await body({ host, s, check, stamps: watcher.stamps, timings });
      s.verdict(failures.length === 0, failures.length === 0 ? `all ${checks.length} checks hold` : `${failures.length} of ${checks.length} checks failed: ${failures.join(" | ")}`);
    } catch (error) {
      if (host !== undefined) s.observed.failureSnapshot = decodeScriptsForEvidence(await host.failureSnapshot().catch((snapshotError: unknown) => ({ snapshotFailed: String(snapshotError) })));
      throw error;
    } finally {
      timings.testTotal = Date.now() - startedAt;
      await watcher?.stop();
      if (host !== undefined) {
        const teardown = await host.stop();
        s.observed.teardown = { hostPortClosed: teardown.hostPortClosed, providerStopped: teardown.providerStopped, rootRemoved: teardown.rootRemoved, method: teardown.method };
      }
      // The child's prompt carries a base64 script with absolute paths: decode (and redact) it before the record's clip can cut it.
      for (const key of Object.keys(s.observed)) s.observed[key] = decodeScriptsForEvidence(s.observed[key]);
    }
  }, EVIDENCE);
}

/**
 * The held `explorer` dispatch of the roles lane (roles.smoke.test.ts:1025-1026 the budget script, :1041 the verified dispatch text).
 * `gate` holds round 2's first reply; `roundOneFinal` holds round 1's final answer (both installed before the dispatch).
 */
async function dispatchHeldExplorer(rig: Rig, gate?: Gate, roundOneFinal?: Gate): Promise<Dispatched> {
  const { host, s, timings } = rig;
  const root = await host.newRoot("continuation root", undefined, host.project, []);
  installRoundTwoScript(host, root, gate);
  if (roundOneFinal !== undefined) installRoundOneFinalHold(host, roundOneFinal);
  const reads: ScriptStep[] = ["e0.txt", "e1.txt", "e2.txt", "e3.txt", "e4.txt"].map(file => ({ tool: "read", input: { path: path.join(host.project, file) } }));
  const input: Obj = {
    agent: ROLE_AGENT, description: "continuation held role budget", background: false,
    prompt: [
      "[route class=search risk=low scope=single tier=fast]", "VERIFY: required", "TASK: read the five e files",
      scriptLine(reads, ROUND_1_TEXT),
      "[acceptance]", "criteria: the reply says which e files were read", "[/acceptance]",
    ].join("\n"),
  };
  const t0 = Date.now();
  const call = await host.dispatch(root, input);
  const child = call.childID;
  const ids = { root, child };
  const output = obj(obj(call.after.result).output);
  timings.dispatchAnswered = Date.now() - t0;
  s.observed.dispatch = { callID: call.callID, parentToolStatus: call.after.status, parentToolError: clip(call.after.error, 600), parentToolOutput: clip(output, 600), child };
  if (output.status !== "running") throw new Error(`the role dispatch was not answered with a running acknowledgement (status ${JSON.stringify(output.status)}); seen: ${await seenOf(host, ids)()}`);
  return { root, child, callID: call.callID, t0, ids };
}

/** C3a / C4 / C5: waits (bounded) until round 2's first request is at the provider (held by `gate`), with round 1 proven to have been a budget stop. */
async function untilRoundTwoHeld(rig: Rig, run: Dispatched): Promise<void> {
  const { host, s, timings } = rig;
  await needed("the child's first round-2 request (the router's continuation prompt)", () => (round2Requests(host, run.child).length > 0 ? true : undefined), 180_000, seenOf(host, run.ids));
  timings.firstRoundTwoRequest = Date.now() - run.t0;
  const history = await host.client.session.context({ sessionID: run.child });
  const problems = roundOneProblems(history);
  s.observed.roundOneBeforeRoundTwoAnswers = { toolStates: toolStatesOf(history), problems };
  if (problems.length > 0) throw new Error(`precondition: round 1 was not a budget stop: ${problems.join("; ")}; seen: ${await seenOf(host, run.ids)()}`);
  await host.settle(run.root);
  const verdicts = await collectVerdicts(host, run.root, run.child);
  if (verdicts.byHandle.size > 0) throw new Error(`precondition: the root already has a verdict while round 2 is held: ${JSON.stringify([...verdicts.byHandle.values()].map(v => ({ handle: v.handle, verdict: v.verdict })))}`);
  const active = await activeIDs(host);
  s.observed.activeWhileRoundTwoHeld = active;
  if (!active.includes(run.child)) throw new Error(`precondition: the child is not running while its round-2 reply is held (active ${JSON.stringify(active)}); seen: ${await seenOf(host, run.ids)()}`);
}

/** Waits for a verdict at the root's side (bounded); the caller checks what it says. */
async function untilVerdict(rig: Rig, run: Dispatched, timeoutMs: number): Promise<void> {
  const { host, timings } = rig;
  await needed(`a <router-verdict> about ${run.child} at the root's side`, () => verdictSeen(host, run.root, run.child), timeoutMs, seenOf(host, run.ids));
  timings.verdictSeen = Date.now() - run.t0;
}

/**
 * The decision rows of `note:continuation:budget`, after the outcomes store's flush (it writes at most every ~30 s). `proof` is what the
 * wait (up to 75 s) is for: with the key ON, the continuation row itself (a dispatch that is continued gets no `note:signal:budget` row:
 * C1's first run saw none); with the key ABSENT (C2) the budget signal row of the same dispatch, which proves the store flushed so that an
 * absent continuation row is not one that was never written. `flushed` says the proof was found.
 */
async function continuationRows(host: RoutingHost, child: string, proof: "continuation-row" | "budget-signal-row"): Promise<{ rows: Obj[]; flushed: boolean; budgetSignalRows: number }> {
  const found = async (): Promise<true | undefined> => {
    const all = await host.decisionRows();
    const hit = proof === "continuation-row"
      ? all.some(r => r.childSessionID === child && r.reason.startsWith("note:continuation:budget"))
      : all.some(r => r.childSessionID === child && r.reason.startsWith("note:signal:budget:"));
    return hit ? true : undefined;
  };
  const flushed = await waitFor(`the ${proof} of the dispatch in the decision log`, found, 75_000, 500).then(() => true, () => false);
  const all = await host.decisionRows();
  return {
    flushed, budgetSignalRows: all.filter(r => r.childSessionID === child && r.reason.startsWith("note:signal:budget:")).length,
    rows: all.filter(r => r.reason.startsWith("note:continuation")).map(r => ({ decisionID: r.decisionID, reason: r.reason, childSessionID: r.childSessionID, resume: r.resume, role: r.role, tier: r.tier })),
  };
}

const CONTINUATION_STARTED_LOG = "continuation: continuing a held role child once";
/**
 * The router's "an end event met an attempt that is not awaiting one" warnings, split at the log line that starts the continuation. The
 * first run of C1, C4 and of the key-absent control C2 all logged ONE before any continuation started (an end event of round 1 that
 * the router does not expect), so that one is today's, not the feature's; what the feature owes is none from the continued child's own
 * end (round 2), which is what `afterTheContinuationStarted` counts (docs/qa/continuation/C1-continuation-once.json, first run).
 */
function notAwaitingWarnings(output: string): { beforeTheContinuationStarted: number; afterTheContinuationStarted: number; continuationStartLines: number } {
  const lines = output.split(/\r?\n/);
  const start = lines.findIndex(l => l.includes(CONTINUATION_STARTED_LOG));
  const warned = (l: string): boolean => NOT_AWAITING.test(l);
  return {
    beforeTheContinuationStarted: (start < 0 ? lines : lines.slice(0, start)).filter(warned).length,
    afterTheContinuationStarted: start < 0 ? 0 : lines.slice(start + 1).filter(warned).length,
    continuationStartLines: lines.filter(l => l.includes(CONTINUATION_STARTED_LOG)).length,
  };
}

/** The checks C1 and C4 share: the dispatch ended with ONE verdict on round 2's answer, after a continuation that did real work. */
async function checkContinuedDispatch(rig: Rig, run: Dispatched, whatChanged: string): Promise<void> {
  const { host, s, check, stamps } = rig;
  const { root, child } = run;
  const verdicts = await collectVerdicts(host, root, child);
  const verdict = onlyVerdict(verdicts);
  const history = await host.client.session.context({ sessionID: child });
  const info = await host.client.session.get({ sessionID: child });
  const states = toolStatesOf(history);
  const two = round2Requests(host, child);
  const one = round1Requests(host, child);
  const modelsOf = (rs: WireRequest[]): string[] => [...new Set(rs.map(r => r.catalogModel ?? "<none>"))];
  const graderRequests = host.provider.requests.filter(r => r.reply === "grader");
  const rows = await continuationRows(host, child, "continuation-row");
  const output = hostOutput(host);
  const warnings = notAwaitingWarnings(output);
  const firstSeq = verdicts.firstRequestSeq;
  const before = host.requestsOf(root).filter(r => firstSeq !== undefined && r.seq < firstSeq);
  // The neutral runner line is the router's own line for a runner child's report (`RUNNER_CHILD_REPORT_TEXT`). The router's GRADER is one
  // (`description="Router result verification"`, another session): C1's first run saw its report reach the root before the verdict, by
  // design. What must never reach the root is the neutral line, or a raw text, of the HELD child.
  const rawBefore = before.filter(r => blockTexts(r).some(t => t.includes(PARTIAL_MARK) || t.includes(DONE_MARK) || (t.includes(RUNNER_CHILD_REPORT_TEXT) && t.includes(child))));
  const otherRunnerReportsBefore = before.filter(r => blockTexts(r).some(t => t.includes(RUNNER_CHILD_REPORT_TEXT) && !t.includes(child)));
  const placeholdersBefore = before.filter(r => blockTexts(r).some(t => /<subagent\b[^>]*state="held"/.test(t)));
  const rootSubagentBefores = (await host.hooks()).filter(h => h.hook === "before" && h.sessionID === root && h.tool === "subagent");

  s.observed.afterTheContinuation = {
    changedForThisTest: whatChanged,
    verdicts: [...verdicts.byHandle.values()].map(v => ({ handle: v.handle, verdict: v.verdict, where: v.where, body: verbatim(v.body) })),
    syntheticPostsOfTheVerdict: verdicts.syntheticPosts, rootRequestsCarryingTheVerdict: verdicts.carriedByRequests,
    rootSawAboutTheChildInOrder: aboutTheChild(host, root, child),
    rootTurns: rootTurns(host, root, stamps, run.t0),
    child: { agent: info.agent, model: info.model === undefined ? undefined : ref(info.model), outcome: info.outcome },
    childRound1Requests: one.map(r => ({ seq: r.seq, agent: r.agent, catalogModel: r.catalogModel, reply: r.reply })),
    childRound2Requests: two.map(r => ({ seq: r.seq, position: roundTwoPosition(r), agent: r.agent, catalogModel: r.catalogModel, reply: r.reply })),
    childToolStates: states, childAnswers: assistantTexts(history).map(t => verbatim(t, 600)), childHistory: summarize(history),
    graderRequestsAtTheProvider: graderRequests.length, gradersCounted: host.provider.graders,
    rootSubagentCalls: rootSubagentBefores.map(h => ({ callID: h.callID, agent: obj(h.input).agent, hasSessionID: obj(h.input).sessionID !== undefined })),
    rootToolReplies: host.requestsOf(root).filter(r => r.reply === "tool").length,
    continuationRows: rows, routerWarningLines: host.routerLogLines(), hostLogLines: output.split(/\r?\n/).filter(l => /continuation|not awaiting/i.test(l)).slice(0, 40).map(l => clip(l, 400)),
    notAwaitingOneWarnings: warnings,
    reportsOfOtherRunnerChildrenBeforeTheVerdict: otherRunnerReportsBefore.map(r => ({ seq: r.seq, tAfterDispatchMs: (stamps.get(r.seq) ?? run.t0) - run.t0, last: lastMessageView(r) })),
    hostErrors: host.errorLines(), providerErrors: host.provider.errors,
  };

  check("exactly one <router-verdict> exists for the dispatch (one handle, at most one post)", verdicts.byHandle.size === 1 && verdicts.syntheticPosts <= 1, { handles: [...verdicts.byHandle.keys()], syntheticPosts: verdicts.syntheticPosts });
  check("the verdict is on round 2's text (carries the DONE: marker line)", verdict?.body.includes(DONE_MARK) === true && verdict.body.includes(ROUND_2_TEXT), verbatim(verdict?.body ?? "<no verdict>", 600));
  check(`the verdict carries "${CONTINUED_ONCE_NOTICE}"`, verdict?.body.includes(CONTINUED_ONCE_NOTICE) === true);
  check("the verdict does NOT carry the [router budget] notice", verdict !== undefined && !verdict.body.includes(BUDGET_NOTICE));
  check("the verdict is not on round 1's text (no partial line)", verdict !== undefined && !verdict.body.includes(PARTIAL_MARK));
  // The scripted grader passes every dispatch unless told otherwise (RoutingProvider.graderVerdicts is empty): the gate judges round 2's DONE answer PASS.
  check("a grader request reached the provider", graderRequests.length > 0, { graderRequests: graderRequests.length });
  check("the verdict word is PASS (the scripted grader passes; round 2 is a complete DONE: answer)", verdict?.verdict === "PASS", verdict?.verdict);
  check("round 2 reached the child: provider requests of positions 0, 1 and 2", [0, 1, 2].every(p => two.some(r => roundTwoPosition(r) === p)), two.map(r => roundTwoPosition(r)));
  check("every round-2 request is the explorer agent", two.length > 0 && two.every(r => r.agent === ROLE_AGENT), two.map(r => r.agent));
  check("round 2 ran on the model and variant of round 1", modelsOf(one).length === 1 && JSON.stringify(modelsOf(one)) === JSON.stringify(modelsOf(two)), { round1: modelsOf(one), round2: modelsOf(two) });
  check("the child's tool states: round 1's three reads completed and two were refused, round 2's two reads COMPLETED", JSON.stringify(states.map(x => x.status)) === JSON.stringify(["completed", "completed", "completed", "error", "error", "completed", "completed"]), states.map(x => x.status));
  check("round 1 was a budget stop (precondition of the continuation)", roundOneProblems(history).length === 0, roundOneProblems(history));
  check("the root saw the HELD child only as the hold's placeholder before the verdict (a request carried the placeholder; none a raw text of either round or the neutral runner line of that child)", firstSeq !== undefined && placeholdersBefore.length > 0 && rawBefore.length === 0, { firstVerdictRequest: firstSeq, requestsBefore: before.length, withPlaceholder: placeholdersBefore.map(r => r.seq), withRawText: rawBefore.map(r => r.seq) });
  check("the root made no subagent call other than the dispatch (it did not resume the child)", rootSubagentBefores.length === 1 && host.requestsOf(root).filter(r => r.reply === "tool").length === 1, { subagentHooks: rootSubagentBefores.length });
  check("one decision row note:continuation:budget (resume true) for the dispatch", rows.flushed && rows.rows.length === 1 && rows.rows[0]?.childSessionID === child && rows.rows[0]?.resume === true, rows);
  check("the router logged one continuation start and no 'an end event met an attempt that is not awaiting one' after it (the continued child's own end is expected)", warnings.continuationStartLines === 1 && warnings.afterTheContinuationStarted === 0, warnings);
  check("the scripted provider reported no error", host.provider.errors.length === 0, host.provider.errors);
}

interface Interrupted { at: number; seqAtInterrupt: number }
/**
 * C3a / C3b: starts a root turn whose provider request is held (`ROOT_HOLD_MARKER`, spike S-D), then interrupts the root through the host
 * API while the root and the child both run. Preconditions that THROW: both active at the call; the call answered `interrupted: true`; a
 * root `session.execution.interrupted` event reached the probe (the event the router's own subscription handles). A short margin follows
 * that event so the router has handled it too. Returns the time of the call and the highest provider sequence number at that moment; the
 * provider's root hold is removed whatever happens.
 */
async function interruptActiveRoot(rig: Rig, run: Dispatched): Promise<Interrupted> {
  const { host, s, timings } = rig;
  const holdMs = 60_000;
  const rootRequestsBefore = host.requestsOf(run.root).length;
  host.provider.holdMarked(ROOT_HOLD_MARKER, holdMs);
  try {
    await host.client.session.prompt({ sessionID: run.root, text: `${ROOT_HOLD_MARKER} keep the root busy` });
    await needed("the root's held provider request", () => (host.requestsOf(run.root).length > rootRequestsBefore ? true : undefined), 30_000, seenOf(host, run.ids));
    const activeAtInterrupt = await activeIDs(host);
    if (!activeAtInterrupt.includes(run.root) || !activeAtInterrupt.includes(run.child)) {
      throw new Error(`precondition: the root and the child must both be running at the interrupt (active ${JSON.stringify(activeAtInterrupt)}); seen: ${await seenOf(host, run.ids)()}`);
    }
    const seqAtInterrupt = Math.max(0, ...host.provider.requests.map(r => r.seq));
    const at = Date.now();
    let answer: unknown;
    let failure: string | undefined;
    try { answer = await host.client.session.interrupt({ sessionID: run.root }); } catch (error) { failure = String(error); }
    timings.interruptAnswered = Date.now() - at;
    const record: Obj = { api: "host.client.session.interrupt({ sessionID: root })", activeAtInterrupt, answer: clip(answer, 400), error: failure, rootHeldForMs: holdMs, msSinceDispatch: at - run.t0, seqAtInterrupt };
    s.observed.interrupt = record;
    if (failure !== undefined || obj(answer).interrupted !== true) {
      throw new Error(`precondition: the active root's interrupt must be answered { interrupted: true } (answer ${JSON.stringify(answer)}, error ${String(failure)}); seen: ${await seenOf(host, run.ids)()}`);
    }
    const event = await needed("a session.execution.interrupted event of the root", async () => (await eventTrail(host, { root: run.root }, at)).find(e => e.type === "session.execution.interrupted"), 15_000, seenOf(host, run.ids));
    record.rootInterruptedEvent = event;
    timings.rootInterruptedEventSeen = Date.now() - at;
    await delay(1_500);
    return { at, seqAtInterrupt };
  } finally {
    delete host.provider.hold;
  }
}

// ---------------------------------------------------------------------------------------------------------------- the tests ----
d("routing.continuation.budget \"once\" on the real OpenCode v2 host", () => {
  it("C1 continuation once: a held explorer that stops on its budget is continued by the router; its remaining reads complete; the root gets ONE verdict on round 2", async () => {
    await withRig(
      "C1-continuation-once",
      "With routing.continuation.budget = once, roles mode and enforcement enforced, an explorer dispatch with VERIFY: required whose child stops on its 3-call budget (NEED MORE: budget) is continued once by the router: the child makes its two remaining reads in a new guard round and answers DONE; the root sees only the hold's placeholder until ONE verdict on round 2's text with the continued-once line and without the budget notice; one note:continuation:budget row.",
      "once",
      async rig => {
        const { host, timings } = rig;
        const run = await dispatchHeldExplorer(rig);
        await untilVerdict(rig, run, 240_000);
        await host.settle(run.root);
        await delay(1_000);
        await host.settle(run.root);
        timings.verdictAndRootIdle = Date.now() - run.t0;
        await checkContinuedDispatch(rig, run, "the key is once: the continuation is the router's");
      },
    );
  }, 450_000);

  it("C2 key absent: the control: today's UNVERIFIABLE verdict with the budget notice, no further child request, no continuation row", async () => {
    await withRig(
      "C2-key-absent-control",
      "With no routing.continuation block the same dispatch gives today's result: the root gets the UNVERIFIABLE verdict on round 1's text with the [router budget] notice, the child makes no further provider request and there is no note:continuation:budget row. This is what makes C1's result a consequence of the key.",
      undefined,
      async rig => {
        const { host, s, check, stamps, timings } = rig;
        const run = await dispatchHeldExplorer(rig);
        await untilVerdict(rig, run, 240_000);
        await host.settle(run.root);
        const childRequestsAtVerdict = host.requestsOf(run.child).length;
        await delay(12_000); // a continuation (or anything else) the key should have prevented would show here
        await host.settle(run.root);
        const verdicts = await collectVerdicts(host, run.root, run.child);
        const verdict = onlyVerdict(verdicts);
        const history = await host.client.session.context({ sessionID: run.child });
        const rows = await continuationRows(host, run.child, "budget-signal-row");
        const output = hostOutput(host);
        timings.verdictAndQuiet = Date.now() - run.t0;
        s.observed.afterTheVerdict = {
          verdicts: [...verdicts.byHandle.values()].map(v => ({ handle: v.handle, verdict: v.verdict, where: v.where, body: verbatim(v.body) })),
          rootSawAboutTheChildInOrder: aboutTheChild(host, run.root, run.child), rootTurns: rootTurns(host, run.root, stamps, run.t0),
          childRequests: host.requestsOf(run.child).map(r => ({ seq: r.seq, agent: r.agent, catalogModel: r.catalogModel, reply: r.reply, position: roundTwoPosition(r) })),
          childRequestsAtTheVerdict: childRequestsAtVerdict, childToolStates: toolStatesOf(history), childHistory: summarize(history),
          graderRequestsAtTheProvider: host.provider.requests.filter(r => r.reply === "grader").length, decisionRows: rows,
          routerWarningLines: host.routerLogLines(), hostLogLines: output.split(/\r?\n/).filter(l => /continuation|not awaiting/i.test(l)).slice(0, 40).map(l => clip(l, 400)),
          notAwaitingOneWarnings: notAwaitingWarnings(output),
          hostErrors: host.errorLines(), providerErrors: host.provider.errors,
        };
        check("precondition: round 1 was a budget stop", roundOneProblems(history).length === 0, roundOneProblems(history));
        check("exactly one <router-verdict> for the dispatch", verdicts.byHandle.size === 1 && verdicts.syntheticPosts <= 1, [...verdicts.byHandle.keys()]);
        check("the verdict word is UNVERIFIABLE", verdict?.verdict === "UNVERIFIABLE", verdict?.verdict);
        check("the verdict is on round 1's text", verdict?.body.includes(PARTIAL_MARK) === true && !verdict.body.includes(DONE_MARK), verbatim(verdict?.body ?? "<no verdict>", 600));
        check("the verdict carries the [router budget] notice", verdict?.body.includes(BUDGET_NOTICE) === true);
        check("the verdict does not carry the continued-once line", verdict !== undefined && !verdict.body.includes(CONTINUED_ONCE_NOTICE));
        check("the child made no round-2 request (no continuation prompt reached it) and no request after the verdict", round2Requests(host, run.child).length === 0 && host.requestsOf(run.child).length === childRequestsAtVerdict, { round2: round2Requests(host, run.child).length, atVerdict: childRequestsAtVerdict, now: host.requestsOf(run.child).length });
        check("the child's tool states stay 3 completed + 2 refused", JSON.stringify(toolStatesOf(history).map(x => x.status)) === JSON.stringify(["completed", "completed", "completed", "error", "error"]), toolStatesOf(history).map(x => x.status));
        // The store's flush is proven by the budget signal row of the same dispatch: an absent continuation row is then not a row that was never written.
        check("precondition: the outcomes store flushed (the dispatch's note:signal:budget row exists)", rows.flushed, rows);
        check("no note:continuation:budget row", rows.rows.length === 0, rows.rows);
        check("the scripted provider reported no error", host.provider.errors.length === 0, host.provider.errors);
      },
    );
  }, 450_000);

  it("C3a interrupt during round 2: an interrupt of the ACTIVE root while round 2 runs does not stop the continuation; the host starts no root turn; round 2 completes; one PASS verdict", async () => {
    await withRig(
      "C3a-interrupt-during-round-2",
      "With routing.continuation.budget = once, round 2's first reply is held and a root turn is held too; the root is interrupted through the host API while both run. The interrupt does nothing to the running continuation: the router neither aborts it nor interrupts the child, so the child stays active while its reply is held and the host starts no root turn before the reply is released; after the release round 2 makes its two reads and answers DONE, and the dispatch gets ONE PASS verdict on round 2's text with the continued-once line, without the budget notice and without any 'continuation stopped' text.",
      "once",
      async rig => {
        const { host, s, check, stamps, timings } = rig;
        const gate = makeGate(150_000);
        try {
          const run = await dispatchHeldExplorer(rig, gate);
          await untilRoundTwoHeld(rig, run);
          const interrupt = await interruptActiveRoot(rig, run);
          // While round 2's reply is held: the child is sampled every second for ~10 s (the first run's abort made the host start a root
          // turn 102 ms after the interrupt; without the abort it started none in 10 s).
          const samples: Obj[] = [];
          for (let i = 0; i < 10; i++) {
            const active = await host.client.session.active();
            samples.push({ tAfterInterruptMs: Date.now() - interrupt.at, childActive: Object.hasOwn(active, run.child), rootActive: Object.hasOwn(active, run.root) });
            await delay(1_000);
          }
          const seqAtRelease = Math.max(0, ...host.provider.requests.map(r => r.seq));
          const releaseAt = Date.now();
          const inWindow = host.requestsOf(run.root).filter(r => r.seq > interrupt.seqAtInterrupt && r.seq <= seqAtRelease).map(r => ({
            seq: r.seq, tAfterInterruptMs: (stamps.get(r.seq) ?? releaseAt) - interrupt.at, kind: r.kind, reply: r.reply, afterAToolResult: r.toolResult, last: lastMessageView(r),
          }));
          const childEventsWhileHeld = (await eventTrail(host, run.ids, interrupt.at)).filter(e => e.session === "child");
          s.observed.betweenTheInterruptAndTheRelease = { windowMs: releaseAt - interrupt.at, activeSamples: samples, rootProviderRequests: inWindow, childEvents: childEventsWhileHeld };
          gate.open();
          timings.releasedAfterInterrupt = releaseAt - interrupt.at;

          await untilVerdict(rig, run, 240_000);
          await host.settle(run.root);
          await delay(1_000);
          await host.settle(run.root);
          const childExecutionEvents = (await eventTrail(host, run.ids, interrupt.at)).filter(e => e.session === "child" && /^session\.execution\./.test(String(e.type)));
          const history = await host.client.session.context({ sessionID: run.child });
          const verdict = onlyVerdict(await collectVerdicts(host, run.root, run.child));
          s.observed.rootTurnsAfterTheRelease = host.requestsOf(run.root).filter(r => r.kind === "primary" && r.seq > seqAtRelease).map(r => ({
            seq: r.seq, tAfterReleaseMs: (stamps.get(r.seq) ?? releaseAt) - releaseAt, reply: r.reply, afterAToolResult: r.toolResult, last: lastMessageView(r),
            carriesTheVerdict: blockTexts(r).some(t => verdictRegex(run.child).test(t)),
          }));
          s.observed.childExecutionEventsSinceTheInterrupt = childExecutionEvents;

          check("the child was NOT stopped: it was in the active set in every sample of the ~10 s after the interrupt (its round-2 reply held)", samples.length > 0 && samples.every(x => x.childActive === true), samples);
          check("no session.execution.interrupted of the child since the root's interrupt", !childExecutionEvents.some(e => e.type === "session.execution.interrupted"), childExecutionEvents);
          check("the host started NO root turn between the interrupt and the release of the child's reply (zero root provider requests in that window)", inWindow.length === 0, inWindow);
          check("after the release the child answered round 2 with DONE: + the marker", assistantTexts(history).some(t => t.includes(ROUND_2_TEXT)), assistantTexts(history).map(t => clip(t, 200)));
          check("the verdict carries no 'continuation stopped' text", verdict !== undefined && !STOPPED_TEXT.test(verdict.body), verbatim(verdict?.body ?? "<no verdict>", 600));
          // One verdict, PASS, on round 2 (DONE: marker) with the continued-once line and no budget notice; round 2's two reads completed
          // (positions 0, 1, 2 at the provider; tool states 3 completed, 2 refused, 2 completed); the placeholder only before the verdict.
          await checkContinuedDispatch(rig, run, "the root was interrupted while round 2 ran (its reply held); the router left the continuation alone");
        } finally {
          gate.open();
          delete host.provider.hold;
        }
      },
    );
  }, 450_000);

  it("C3b interrupt before round 1 ends: a visible interrupt of the ACTIVE root before the child's round 1 ends keeps the dispatch from being continued; today's verdict", async () => {
    await withRig(
      "C3b-interrupt-before-round-1-ends",
      "With routing.continuation.budget = once, the child's ROUND-1 final answer (the budget claim) is held; a root turn is started and held too, and the root is interrupted through the host API while it runs (the router sees session.execution.interrupted). Then the child's answer is released. A dispatch acknowledged before the parent's last recorded interrupt is not continued: no continuation prompt reaches the child, and the dispatch gets today's single verdict (UNVERIFIABLE, round 1's text, the [router budget] notice, no continued-once line); no note:continuation:budget row.",
      "once",
      async rig => {
        const { host, s, check, stamps, timings } = rig;
        const finalGate = makeGate(150_000);
        try {
          const run = await dispatchHeldExplorer(rig, undefined, finalGate);
          await needed("the child's round-1 final request at the provider (held)", () => (host.requestsOf(run.child).some(r => isRoundOneFinal(host, r)) ? true : undefined), 120_000, seenOf(host, run.ids));
          timings.roundOneFinalHeld = Date.now() - run.t0;
          await host.settle(run.root);
          const heldHistory = await host.client.session.context({ sessionID: run.child });
          const heldStates = toolStatesOf(heldHistory).map(x => x.status);
          const verdictsBefore = await collectVerdicts(host, run.root, run.child);
          s.observed.whileRoundOneFinalIsHeld = { childToolStates: toolStatesOf(heldHistory), active: await activeIDs(host), verdicts: verdictsBefore.byHandle.size };
          if (JSON.stringify(heldStates) !== JSON.stringify(["completed", "completed", "completed", "error", "error"])) {
            throw new Error(`precondition: before its final answer the child must have made 3 completed reads and 2 the guard refused (states ${JSON.stringify(heldStates)}); seen: ${await seenOf(host, run.ids)()}`);
          }
          if (verdictsBefore.byHandle.size > 0) throw new Error(`precondition: the root already has a verdict while round 1's answer is held; seen: ${await seenOf(host, run.ids)()}`);
          const interrupt = await interruptActiveRoot(rig, run);
          if (!(await isActive(host, run.child))) throw new Error(`precondition: the child must still be running (its round-1 answer held) when it is released; seen: ${await seenOf(host, run.ids)()}`);
          const releaseAt = Date.now();
          finalGate.open();
          timings.releasedAfterInterrupt = releaseAt - interrupt.at;

          await untilVerdict(rig, run, 240_000);
          await host.settle(run.root);
          const childRequestsAtVerdict = host.requestsOf(run.child).length;
          await delay(12_000); // the quiet window: a continuation (prevented by the interrupt) would show here
          await host.settle(run.root);
          const verdicts = await collectVerdicts(host, run.root, run.child);
          const verdict = onlyVerdict(verdicts);
          const history = await host.client.session.context({ sessionID: run.child });
          const promptsInHistory = history.filter(m => obj(m).type === "user" && (messageText(m) ?? "").includes(ROUND_2_KEY)).length;
          const rows = await continuationRows(host, run.child, "budget-signal-row");
          const output = hostOutput(host);
          const warnings = notAwaitingWarnings(output);
          s.observed.afterTheRelease = {
            verdicts: [...verdicts.byHandle.values()].map(v => ({ handle: v.handle, verdict: v.verdict, where: v.where, body: verbatim(v.body) })),
            verdictCarriesTheNotContinuedInterruptedLine: verdict === undefined ? null : verdict.body.includes(NOT_CONTINUED_INTERRUPTED),
            rootSawAboutTheChildInOrder: aboutTheChild(host, run.root, run.child), rootTurns: rootTurns(host, run.root, stamps, run.t0),
            childRequests: host.requestsOf(run.child).map(r => ({ seq: r.seq, agent: r.agent, catalogModel: r.catalogModel, reply: r.reply, position: roundTwoPosition(r) })),
            childRequestsAtTheVerdict: childRequestsAtVerdict, continuationPromptsInTheChildsHistory: promptsInHistory,
            childToolStates: toolStatesOf(history), childHistory: summarize(history), childExecutionEvents: (await eventTrail(host, run.ids, interrupt.at)).filter(e => e.session === "child" && /^session\.execution\./.test(String(e.type))),
            graderRequestsAtTheProvider: host.provider.requests.filter(r => r.reply === "grader").length, decisionRows: rows,
            routerWarningLines: host.routerLogLines(), hostLogLines: output.split(/\r?\n/).filter(l => /continuation|not awaiting/i.test(l)).slice(0, 40).map(l => clip(l, 400)),
            notAwaitingOneWarnings: warnings, hostErrors: host.errorLines(), providerErrors: host.provider.errors,
          };

          check("precondition: round 1 was a budget stop", roundOneProblems(history).length === 0, roundOneProblems(history));
          check("no continuation prompt ever reached the child (no round-2 request at the provider, none in its history, no request after the verdict over a 12 s quiet window)", round2Requests(host, run.child).length === 0 && promptsInHistory === 0 && host.requestsOf(run.child).length === childRequestsAtVerdict, { round2Requests: round2Requests(host, run.child).length, promptsInHistory, atVerdict: childRequestsAtVerdict, now: host.requestsOf(run.child).length });
          check("the router logged no continuation start", warnings.continuationStartLines === 0, warnings);
          check("exactly one <router-verdict> for the dispatch (one handle, at most one post)", verdicts.byHandle.size === 1 && verdicts.syntheticPosts <= 1, { handles: [...verdicts.byHandle.keys()], syntheticPosts: verdicts.syntheticPosts });
          check("the verdict word is today's: UNVERIFIABLE", verdict?.verdict === "UNVERIFIABLE", verdict?.verdict);
          check("the verdict is on round 1's text (the partial line), not round 2's", verdict?.body.includes(PARTIAL_MARK) === true && !verdict.body.includes(DONE_MARK), verbatim(verdict?.body ?? "<no verdict>", 600));
          check("the verdict carries the [router budget] notice", verdict?.body.includes(BUDGET_NOTICE) === true);
          check("the verdict does not carry the continued-once line", verdict !== undefined && !verdict.body.includes(CONTINUED_ONCE_NOTICE));
          check("the verdict carries no 'continuation stopped' text", verdict !== undefined && !STOPPED_TEXT.test(verdict.body));
          check("the child's tool states stay 3 completed + 2 refused", JSON.stringify(toolStatesOf(history).map(x => x.status)) === JSON.stringify(["completed", "completed", "completed", "error", "error"]), toolStatesOf(history).map(x => x.status));
          check("precondition: the outcomes store flushed (the dispatch's note:signal:budget row exists)", rows.flushed, rows);
          check("no note:continuation:budget row", rows.rows.length === 0, rows.rows);
          check("the scripted provider reported no error", host.provider.errors.length === 0, host.provider.errors);
        } finally {
          finalGate.open();
          delete host.provider.hold;
        }
      },
    );
  }, 450_000);

  it("C4 interrupt idle parent: an interrupt of the IDLE root is invisible to the plugin; the continuation goes ahead and the dispatch ends as in C1", async () => {
    await withRig(
      "C4-interrupt-idle-parent",
      "With routing.continuation.budget = once and round 2's first reply held while the root is idle, session.interrupt on the root answers interrupted false (spike S-C: no event); the router does not see it, the continuation completes and the dispatch ends as in C1 (one verdict on round 2, continued-once line, no budget notice).",
      "once",
      async rig => {
        const { host, s, check, timings } = rig;
        const gate = makeGate(150_000);
        try {
          const run = await dispatchHeldExplorer(rig, gate);
          await untilRoundTwoHeld(rig, run);
          await delay(2_000);
          await host.settle(run.root);
          const activeAtInterrupt = await activeIDs(host);
          if (activeAtInterrupt.includes(run.root) || !activeAtInterrupt.includes(run.child)) {
            throw new Error(`precondition: the root must be idle and the child running at the interrupt (active ${JSON.stringify(activeAtInterrupt)}); seen: ${await seenOf(host, run.ids)()}`);
          }
          const interruptAt = Date.now();
          let answer: unknown;
          let failure: string | undefined;
          try { answer = await host.client.session.interrupt({ sessionID: run.root }); } catch (error) { failure = String(error); }
          timings.interruptAnswered = Date.now() - interruptAt;
          s.observed.interrupt = { api: "host.client.session.interrupt({ sessionID: root })", activeAtInterrupt, answer: clip(answer, 400), error: failure, msSinceDispatch: interruptAt - run.t0 };
          if (failure !== undefined || obj(answer).interrupted !== false) {
            throw new Error(`precondition: the idle root's interrupt must be answered { interrupted: false } (answer ${JSON.stringify(answer)}, error ${String(failure)}); seen: ${await seenOf(host, run.ids)()}`);
          }
          await delay(3_000);
          const rootEvents = (await eventTrail(host, run.ids, interruptAt)).filter(e => e.session === "root" && /interrupt/.test(String(e.type)));
          s.observed.afterTheIdleInterrupt = { rootInterruptEvents: rootEvents, childStillActive: await isActive(host, run.child) };
          check("the idle interrupt left no session.execution.interrupted event for the root (invisible to the plugin)", rootEvents.length === 0, rootEvents);
          check("the child kept running after the idle interrupt", await isActive(host, run.child));
          gate.open();
          await untilVerdict(rig, run, 240_000);
          await host.settle(run.root);
          await delay(1_000);
          await host.settle(run.root);
          await checkContinuedDispatch(rig, run, "the root's idle interrupt came while round 2 was held; the router never saw it");
        } finally {
          gate.open();
        }
      },
    );
  }, 450_000);

  it("C5 restart during round 2: the host restarts while round 2's reply is held; the dispatch gets exactly one verdict and is NOT continued again", async () => {
    await withRig(
      "C5-restart-during-round-2",
      "With routing.continuation.budget = once and round 2's first reply held, the host process is killed and relaunched (RoutingHost.restart: same root dir, config, outcomes store, provider). After the restart the router's recovery gives the dispatch exactly ONE verdict and no new continuation prompt reaches the child.",
      "once",
      async rig => {
        const { host, s, check, stamps, timings } = rig;
        const gate = makeGate(240_000);
        try {
          const run = await dispatchHeldExplorer(rig, gate);
          await untilRoundTwoHeld(rig, run);
          const promptsBefore = round2Requests(host, run.child).filter(r => roundTwoPosition(r) === 0).length;
          const continuationLogsBefore = hostOutput(host).split(/\r?\n/).filter(l => /continuation: continuing a held role child/.test(l)).length;
          s.observed.beforeTheRestart = { continuationPromptsAtTheChild: promptsBefore, continuationLogLines: continuationLogsBefore, active: await activeIDs(host), childToolStates: toolStatesOf(await host.client.session.context({ sessionID: run.child })) };
          if (promptsBefore !== 1) throw new Error(`precondition: exactly one continuation prompt must have reached the child before the restart (found ${promptsBefore}); seen: ${await seenOf(host, run.ids)()}`);
          const restartAt = Date.now();
          const phases: Obj[] = [];
          await host.restart(undefined, phase => { phases.push({ phase, tMs: Date.now() - restartAt }); });
          timings.restartReturned = Date.now() - restartAt;
          s.observed.restart = { phases, hostVersion: evidenceHostVersion() };
          // The router recovers a dispatch when it first sees its parent session (`adoptSession`: a hook or an event of that root); the
          // first run waited 150 s on an untouched root and nothing came (docs/qa/continuation/C5-restart-during-round-2.json). A user
          // returning to the session is a root turn, so the test sends one, and records that it did.
          const rootTurnAt = Date.now();
          await host.client.session.prompt({ sessionID: run.root, text: C5_AFTER_RESTART_TEXT });
          s.observed.rootTurnAfterTheRestart = { text: C5_AFTER_RESTART_TEXT, sentMsAfterTheRestartReturned: rootTurnAt - restartAt - (timings.restartReturned ?? 0), why: "the router adopts (and so recovers) a session's dispatches at the first sighting of the root; an untouched root is never adopted" };
          // The recovery's verdict (bounded); then a quiet window in which a second continuation would show.
          const verdictAppeared = await waitFor("a verdict about the child after the restart", () => verdictSeen(host, run.root, run.child), 150_000, 500).then(() => true, () => false);
          timings.verdictAfterRestart = Date.now() - restartAt;
          await delay(15_000);
          await host.settle(run.root).catch((error: unknown) => { s.notes.push(`the root did not settle after the restart: ${String(error)}`); });
          const verdicts = await collectVerdicts(host, run.root, run.child);
          const verdict = onlyVerdict(verdicts);
          const promptsAfter = round2Requests(host, run.child).filter(r => roundTwoPosition(r) === 0).length;
          const continuationLogsAfter = hostOutput(host).split(/\r?\n/).filter(l => /continuation: continuing a held role child/.test(l)).length;
          s.observed.afterTheRestart = {
            verdictAppearedWithin150s: verdictAppeared,
            verdicts: [...verdicts.byHandle.values()].map(v => ({ handle: v.handle, verdict: v.verdict, where: v.where, body: verbatim(v.body) })),
            syntheticPostsOfTheVerdict: verdicts.syntheticPosts,
            continuationPromptsAtTheChild: promptsAfter, continuationLogLines: continuationLogsAfter,
            childRequestsAfterTheRestart: round2Requests(host, run.child).map(r => ({ seq: r.seq, position: roundTwoPosition(r), reply: r.reply })),
            childActive: await isActive(host, run.child), rootTurns: rootTurns(host, run.root, stamps, run.t0),
            rootSawAboutTheChildInOrder: aboutTheChild(host, run.root, run.child),
            continuationRows: (await host.decisionRows()).filter(r => r.reason.startsWith("note:continuation")).map(r => ({ reason: r.reason, childSessionID: r.childSessionID, resume: r.resume })),
            routerWarningLines: host.routerLogLines(), hostErrors: host.errorLines().slice(-10), providerErrors: host.provider.errors,
            hostLogLines: hostOutput(host).split(/\r?\n/).filter(l => /continuation|recover|not awaiting|restart/i.test(l)).slice(0, 60).map(l => clip(l, 400)),
          };
          check("exactly one <router-verdict> exists for the dispatch after the restart (one handle, at most one post)", verdicts.byHandle.size === 1 && verdicts.syntheticPosts <= 1, { handles: [...verdicts.byHandle.keys()], syntheticPosts: verdicts.syntheticPosts });
          check("the dispatch was not continued again: no new continuation prompt reached the child", promptsAfter === promptsBefore, { before: promptsBefore, after: promptsAfter });
          check("the router did not log a second continuation start", continuationLogsAfter === continuationLogsBefore, { before: continuationLogsBefore, after: continuationLogsAfter });
          check("the verdict is not a round-2 verdict (no DONE: marker, no continued-once line)", verdict !== undefined && !verdict.body.includes(DONE_MARK) && !verdict.body.includes(CONTINUED_ONCE_NOTICE), verbatim(verdict?.body ?? "<no verdict>", 600));
        } finally {
          gate.open();
        }
      },
    );
  }, 450_000);
});
