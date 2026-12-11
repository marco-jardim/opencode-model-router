/**
 * test/integration/v2-background-continuation.test.ts
 *
 * `routing.continuation.budget: "once"` (OpenCode v2): a held role dispatch whose child returns an honoured `NEED MORE: budget` is
 * continued once by the router (the product's runner, `internal: false`) before its verdict. Driven through the real plugin and the
 * real adapter on the fake host of test/helpers/v2-bg-host.ts, with the plugin ports src/v2.ts wires (`productionPorts`) and the
 * native `subagent` stub the runner calls. The child's budget stop is the plugin's own guard (the roles lane's real-host config:
 * explorer budget 3, enforcement enforced); no test fakes the budget snapshot. Every test asserts what the fake host received and
 * what the parent was shown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ATTEMPT_SWEEP_AGE_MS, ROUTER_FINISH_ATTACH, type FinishApi, type FinishAttach } from "../../src/compat/background";
import { RUNNER_CHILD_REPORT_TEXT } from "../../src/compat/v2-hooks";
import { invalidateConfigCache, overridePath } from "../../src/router/config";
import { captureBudget } from "../../src/guard/enforce";
import { bindingRegistrySize, resetBindingRegistryForTests } from "../../src/routing/roles/binding";
import { lookupDispatch, runnerDescription } from "../../src/router/sessions";
import { MAX_ROOT_SESSIONS } from "../../src/routing/outcomes/timings";
import { bootBgHost, restoreEnv, type BgHost, type NativeSubagentCall, type NativeSubagentStub, type SyntheticCall } from "../helpers/v2-bg-host";

const ORCH = "orch-cont";
/** Each test's child: a session new to the process (the guard's budget store is process-wide, keyed by session). */
let CHILD = "child-cont";
let childSeq = 0;
const OTHER_CHILD = "child-cont-other";
const ACCEPTANCE = "[acceptance]\ncheck: fileExists path=found.txt\n[/acceptance]";
const ROUND_1 = "NEED MORE: budget\nread e0.txt to e2.txt; e3.txt and e4.txt remain";
const ROUND_2 = "DONE: read e0.txt to e4.txt; the parser entry is parse()";
const CONTINUED = "[router] continued once after NEED MORE: budget";
const NOT_CONTINUED_INTERRUPTED = "[router] not continued: the parent was interrupted";
const running = (child = CHILD) => ({ output: { sessionID: child, status: "running", output: "Working in the background" }, content: "Working in the background", metadata: { sessionID: child } });

let host: BgHost | undefined;

beforeEach(() => {
  resetBindingRegistryForTests();
  childSeq += 1;
  CHILD = `child-cont-${childSeq}`;
});
afterEach(async () => {
  await host?.dispose();
  host = undefined;
  restoreEnv();
  resetBindingRegistryForTests();
  vi.restoreAllMocks();
});

interface Launch {
  continuation?: "once" | "off";
  agent?: string;
  verify?: boolean;
  journalText?: string;
  /** `enforcement.guard.budget`: a tier child's tool-call budget (a role child's comes from its role). */
  guardBudget?: number;
  hostRunner?: boolean;
  onHostBudgetSettle?: (child: string) => Promise<void>;
}

interface Scenario {
  h: BgHost;
  stub: NativeSubagentStub;
  prompt: string;
  callID: string;
  agent: string;
  /** The `model` of the parent's `subagent` call as the host received it (after the router's routing). */
  model: string;
}

let seq = 0;

function overrides(opts: Launch, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    routing: {
      delegation: "roles", engine: "shadow", background: { mode: "auto" }, leases: { mode: "off" },
      ...(opts.continuation === undefined ? {} : { continuation: { budget: opts.continuation } }),
    },
    // The roles lane's real-host config (S-E): the explorer's tool-call budget is 3, the guard enforced.
    roleAgents: { explorer: { budget: { fast: 3, medium: 3 } }, ...((extra.roleAgents as Record<string, unknown> | undefined) ?? {}) },
    // `verify: false`: the role gate verifies nothing, so the result is not held.
    enforcement: {
      mode: "enforced",
      ...(opts.verify === false ? { verify: { require: "never" } } : {}),
      ...(opts.guardBudget === undefined ? {} : { guard: { budget: opts.guardBudget } }),
    },
  };
}

/** Boots the host (the native `subagent` stub, the production ports), with the guard enforced. */
async function bootHost(opts: Launch, stub: NativeSubagentStub): Promise<BgHost> {
  process.env.MODEL_ROUTER_ENFORCE = "1";
  host = await bootBgHost({
    overrides: overrides(opts),
    sessions: { [ORCH]: { agent: "build" }, [CHILD]: { parentID: ORCH, agent: opts.agent ?? "explorer" }, [OTHER_CHILD]: { parentID: ORCH } },
    nativeSubagent: stub, productionPorts: true,
    ...(opts.journalText === undefined ? {} : { journalText: opts.journalText }),
    ...(opts.hostRunner === true ? { hostRunner: true } : {}),
    ...(opts.onHostBudgetSettle === undefined ? {} : { onHostBudgetSettle: opts.onHostBudgetSettle }),
  });
  return host;
}

/** Boots the host and makes the parent's held dispatch (VERIFY: required, an `[acceptance]` block), acknowledged running. */
async function launch(opts: Launch = {}): Promise<Scenario> {
  const stub: NativeSubagentStub = { calls: [] };
  const agent = opts.agent ?? "explorer";
  const h = await bootHost(opts, stub);
  writeFileSync(join(h.project, "found.txt"), "the parser\n");
  seq += 1;
  const callID = `call-cont-${seq}`;
  const verify = opts.verify !== false;
  const call = await h.before({
    sessionID: ORCH, agent: "build", messageID: `m-cont-${seq}`, id: callID, tool: "subagent",
    input: {
      agent, description: "find the parser", background: true,
      prompt: [`[route class=search risk=low scope=single]`, ...(verify ? ["VERIFY:required"] : []), "find the parser entry point", ...(verify ? [ACCEPTANCE] : [])].join("\n"),
    },
  });
  const sent = call.input as Record<string, unknown>;
  h.emit({ type: "session.created", id: `ev-created-${seq}`, created: 1, data: { sessionID: CHILD, parentID: ORCH, agent, title: sent.description } });
  await h.drain();
  await h.after({ ...call, status: "completed", result: running() });
  await h.settled();
  return { h, stub, prompt: String(sent.prompt), callID, agent, model: String(sent.model) };
}

/**
 * The project directory in the canonical long form the dispatch's work root has (the router resolves the session directory with
 * `realpathSync.native`): a temp directory given in 8.3 form (`C:\Users\RUNNER~1\…`, the Windows runner) is expanded, as the
 * role authority check refuses an 8.3 spelling in a tool path.
 */
const projectDir = (h: BgHost): string => realpathSync.native(h.project);

/**
 * The guard's own budget refusals (src/guard/guards.ts: `iteration_cap`, `cumulative_iteration_cap`, `denied_cap`, the stops of
 * src/guard/enforce.ts `STOP_GUARDS`), thrown by the plugin's before-hook with the guard's text first. The guard exports no
 * constant for them, so the stable prefix of each is matched; any other refusal (a role authority one starts `[router] Refused`)
 * is not a budget stop.
 */
const BUDGET_REFUSAL = /^DENIED: (?:tool-call budget \d+ exhausted\.|cumulative tool-call budget \d+ exhausted |\d+ refused tool calls in this dispatch \(limit \d+\)\.)/;
const budgetRefusal = (error: unknown): boolean => error instanceof Error && BUDGET_REFUSAL.test(error.message);

/**
 * The child's tool calls, each as a host runs it (`execute.before`, then, when it was allowed, `execute.after`, where the guard
 * charges it to the budget): true for each one the router allowed, false for each the guard refused on its budget. Any other
 * refusal or error fails the test with its own message.
 */
async function reads(h: BgHost, round: string, n: number, agent = "explorer", child = CHILD): Promise<boolean[]> {
  const allowed: boolean[] = [];
  const project = projectDir(h);
  for (let i = 0; i < n; i += 1) {
    const event = { sessionID: child, agent, messageID: `m-${round}-${i}`, id: `call-${round}-${seq}-${i}`, tool: "read", input: { path: join(project, `${round}-e${i}.txt`) } };
    try {
      await h.before(event);
    } catch (error) {
      if (!budgetRefusal(error)) throw error;
      allowed.push(false);
      continue;
    }
    await h.after({ ...event, status: "completed", result: { output: `file e${i}.txt` } });
    allowed.push(true);
  }
  return allowed;
}

const said = (prompt: string, ...answers: string[]): unknown[] => [
  { role: "user", content: [{ type: "text", text: prompt }] },
  ...answers.map((text) => ({ role: "assistant", content: [{ type: "text", text }], finish: "stop", time: { created: 1, completed: 2 } })),
];

/** The child's first request (the context hook), as a host makes it before the child's first tool call. */
async function firstRequest(h: BgHost, prompt: string, agent: string, child = CHILD): Promise<void> {
  await h.context({
    sessionID: child, agent, model: { providerID: "anthropic", id: "claude-sonnet-5-5" }, options: {},
    system: [{ type: "text", text: "Host instructions" }], messages: said(prompt), tools: { read: {} },
  });
}

/**
 * Round 1: the child binds, makes `n` reads, answers `answer`, and ends. `pendingRun`: the continuation it starts stays running, so
 * only the event loop is drained (the settled seam would wait for that run). `beforeEnd` runs after the reads, before the end.
 */
async function roundOne(s: Scenario, answer: string, n = 4, pendingRun = false, beforeEnd?: () => void): Promise<boolean[]> {
  s.h.childContext.set(CHILD, said(s.prompt));
  await firstRequest(s.h, s.prompt, s.agent);
  const allowed = await reads(s.h, "r1", n, s.agent);
  beforeEnd?.();
  s.h.childContext.set(CHILD, said(s.prompt, answer));
  s.h.emit({ type: "session.execution.succeeded", id: `ev-end-r1-${seq}`, created: 2, data: { sessionID: CHILD } });
  if (pendingRun) await s.h.drain();
  else await s.h.settled();
  return allowed;
}

const verdictPosts = (h: BgHost): SyntheticCall[] => h.synthetic.filter((p) => p.sessionID === ORCH && p.text.startsWith("<router-verdict "));
const verdicts = (h: BgHost): string[] => verdictPosts(h).map((p) => p.text);
const continuations = (s: Scenario): NativeSubagentCall[] => s.stub.calls.filter((c) => c.args.sessionID === CHILD);
const count = (text: string, part: string): number => text.split(part).length - 1;
/** The journal's `posting` lines (each verdict text as journaled before its post; a restart re-posts from them). */
const postings = (h: BgHost): Array<Record<string, unknown>> => readFileSync(h.journalPath, "utf8").split("\n").filter((l) => l.trim() !== "")
  .map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => r.kind === "posting");
/** The keys of each `posting` line, sorted; an ordinary verdict's line has POSTING_KEYS (T11). */
const postingKeys = (h: BgHost): string[][] => postings(h).map((r) => Object.keys(r).sort());
const POSTING_KEYS = ["at", "handle", "kind", "text", "v"];
/** What the fake host received with a verdict besides its text. */
const postOptions = (p: SyntheticCall) => ({ sessionID: p.sessionID, description: p.description, metadata: p.metadata, resume: p.resume });
/** The options every held verdict is posted with (T11, the key absent): it resumes the parent. */
const ordinaryPost = (child: string) => ({
  sessionID: ORCH, description: "Model router verdict", metadata: { router: { kind: "held-verdict", handle: expect.any(String), child } }, resume: true,
});

/** A native `subagent` answer for the continuation: `during` runs as the child's round 2, then the child answers `text`. */
function answers(text: string, during: () => Promise<void> = async () => undefined): NativeSubagentStub["respond"] {
  return async (call) => {
    if (call.args.sessionID !== CHILD) throw new Error(`Tool.Error: Subagent denied: ${String(call.args.agent)}`);
    await call.progress?.({ sessionID: CHILD, status: "running" });
    await during();
    return { output: { sessionID: CHILD, status: "completed", output: text } };
  };
}

/** A continuation that runs until the test releases it, or until its signal aborts (as the host's native call does). */
function pending(child = CHILD): { respond: NativeSubagentStub["respond"]; started: () => boolean; release: (text: string) => void } {
  let started = false;
  let release: (text: string) => void = () => undefined;
  return {
    started: () => started,
    release: (text) => release(text),
    respond: async (call) => {
      await call.progress?.({ sessionID: child, status: "running" });
      started = true;
      const text = await new Promise<string>((resolve, reject) => {
        release = resolve;
        call.signal?.addEventListener("abort", () => reject(new Error("aborted by the host")), { once: true });
      });
      return { output: { sessionID: child, status: "completed", output: text } };
    },
  };
}

function contextEvent(messages: unknown[]) {
  return {
    sessionID: ORCH, agent: "build", model: { providerID: "anthropic", id: "claude-sonnet-5-5" }, options: {},
    system: [{ type: "text", text: "Host instructions" }], messages, tools: {},
  };
}

/** What the parent is shown for `messages` (the context hook's rewrite), as one text. */
async function shown(h: BgHost, messages: unknown[]): Promise<string> {
  const event = contextEvent(messages);
  await h.context(event);
  return (event.messages as Array<{ content: Array<{ text?: string }> }>).flatMap((m) => m.content.map((p) => p.text ?? "")).join("\n---\n");
}

let elementSeq = 0;
/** The report a 2.3+ host writes into the parent's history (a synthetic entry; the description repeats after the closing tag). */
const report = (body: string, description = runnerDescription("explorer")) => ({
  id: `m-report-${++elementSeq}`, role: "user",
  content: [{ type: "text", text: `<background-result kind="subagent" sessionID="${CHILD}" state="completed" description="${description}">${body}</background-result>\n${description}` }],
});
const user = (text: string) => ({ id: `m-user-${++elementSeq}`, role: "user", content: [{ type: "text", text }] });

/** The plugin's FinishApi the adapter attached to: attaching again with the adapter's own inputs answers the same object. */
function finishApiOf(h: BgHost): FinishApi {
  const attach = (h.hooks as unknown as Record<symbol, FinishAttach | undefined>)[ROUTER_FINISH_ATTACH];
  const api = attach?.(h.attachInput as unknown as Parameters<FinishAttach>[0]);
  if (api === undefined) throw new Error("the plugin attached no finish API");
  return api;
}

describe("routing.continuation.budget \"once\": a held role child that stops on its budget is continued once before its verdict", () => {
  it("T1/T2 (the 2.3+ runner path): the runner continues the child once (its role agent, round 1's model, internal false, the dispatch's [acceptance]) after a new guard round; one verdict, on round 2", async () => {
    const s = await launch({ continuation: "once", hostRunner: true });
    let verdictsDuringRound2 = -1;
    let round2Reads: boolean[] = [];
    s.stub.respond = answers(ROUND_2, async () => {
      verdictsDuringRound2 = verdicts(s.h).length;
      round2Reads = await reads(s.h, "r2", 1);
    });
    expect(await roundOne(s, ROUND_1)).toEqual([true, true, true, false]);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    const calls = continuations(s);
    expect(calls).toHaveLength(1);
    expect(s.model).toMatch(/^[^/]+\/[^#]+#.+$/); // provider/model#variant, as round 1's own call carried it
    expect(calls[0]?.args).toMatchObject({ agent: "explorer", sessionID: CHILD, model: s.model });
    const prompt = String(calls[0]?.args.prompt);
    expect(prompt.startsWith("continue and finish\n")).toBe(true);
    expect(prompt).toContain("VERIFY:required");
    expect(prompt.endsWith(ACCEPTANCE)).toBe(true);
    expect(s.h.runtime?.isRunnerChild(CHILD)).toBe(false); // internal: false
    expect(verdictsDuringRound2).toBe(0);
    expect(round2Reads).toEqual([true]); // T2: the round-2 read is allowed where round 1's fourth was refused
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(ROUND_2);
    expect(verdict).not.toContain(ROUND_1);
    expect(verdict).not.toContain("[router budget]");
    expect(verdict).toContain(CONTINUED);
    expect(verdictPosts(s.h).map(postOptions)).toEqual([ordinaryPost(CHILD)]);
    expect(postingKeys(s.h)).toEqual([POSTING_KEYS]); // the continued dispatch's journal line has an ordinary verdict's shape
    await s.h.settled();
    expect(verdicts(s.h)).toHaveLength(1);
  }, 30_000);

  it("T3: the parent sees the hold's placeholder for the 2.3+ reports of both rounds (the runner's description included), never the runner line", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = answers(ROUND_2);
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    expect(continuations(s)[0]?.args.description).toBe(runnerDescription("explorer")); // the description the reports carry
    const text = await shown(s.h, [user("go"), report(ROUND_1), report(ROUND_2)]);
    expect(count(text, `<subagent sessionID="${CHILD}" state="held">held — verdict pending`)).toBe(2);
    expect(text).not.toContain(RUNNER_CHILD_REPORT_TEXT);
    expect(text).not.toContain("e3.txt and e4.txt remain");
    expect(text).not.toContain("the parser entry is parse()");
  }, 30_000);

  it("T3 (later): a resume the parent itself makes after the verdict reaches it through its own verdict, as any held resume does", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = answers(ROUND_2);
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    seq += 1;
    const resume = await s.h.before({
      sessionID: ORCH, agent: "build", messageID: `m-resume-${seq}`, id: `call-resume-${seq}`, tool: "subagent",
      input: { agent: "explorer", sessionID: CHILD, description: "summarize the parser", background: true, prompt: "summarize what you found" },
    });
    await s.h.after({ ...resume, status: "completed", result: running() });
    await s.h.settled();
    const summary = "DONE: the parser entry is parse(), in src/parse.ts";
    s.h.childContext.set(CHILD, [...said(s.prompt, ROUND_1), ...said(String((resume.input as Record<string, unknown>).prompt), summary)]);
    s.h.emit({ type: "session.execution.succeeded", id: `ev-end-resume-${seq}`, created: 5, data: { sessionID: CHILD } });
    await s.h.settled();
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(2), { timeout: 20_000 });
    expect(verdicts(s.h)[1]).toContain(summary);
    expect(verdicts(s.h)[1]).not.toContain(CONTINUED);
    expect(continuations(s)).toHaveLength(1); // the parent's own resume is not the router's runner
    const text = await shown(s.h, [user("go"), report(ROUND_1), report(ROUND_2), user("resumed"), report(summary, "summarize the parser")]);
    expect(text).not.toContain(RUNNER_CHILD_REPORT_TEXT);
  }, 30_000);

  describe("T4: what is not continued gets today's single verdict, and the runner is not called", () => {
    const cases: Array<{ label: string; launch: Launch; answer?: string; n?: number; interrupt?: boolean; notice: boolean; held?: boolean }> = [
      { label: "the key off", launch: { continuation: "off" }, notice: true },
      { label: "the key absent", launch: {}, notice: true },
      { label: "a tier agent", launch: { continuation: "once", agent: "fast" }, notice: false },
      { label: "a dispatch that is not held", launch: { continuation: "once", verify: false }, notice: false, held: false },
      { label: "an ESCALATE: authority first line", launch: { continuation: "once" }, answer: "ESCALATE: authority\nNEED MORE: budget", notice: true },
      { label: "a DONE return", launch: { continuation: "once" }, answer: "DONE: read e0.txt to e2.txt", notice: true },
      { label: "a budget claim the snapshot does not honour", launch: { continuation: "once" }, n: 2, notice: false },
      { label: "a parent interrupt after the acknowledgement", launch: { continuation: "once" }, interrupt: true, notice: true },
      { label: "a role child the guard never tracked (no tool call)", launch: { continuation: "once" }, n: 0, notice: false },
    ];
    it.each(cases)("$label", async (c) => {
      const s = await launch(c.launch);
      s.stub.respond = answers(ROUND_2);
      if (c.interrupt === true) {
        s.h.emit({ type: "session.execution.interrupted", id: `ev-int-${seq}`, created: 2, data: { sessionID: ORCH } });
        await s.h.settled();
      }
      await roundOne(s, c.answer ?? ROUND_1, c.n ?? 4);
      if (c.held === false) {
        await s.h.settled();
        expect(verdicts(s.h)).toEqual([]);
      } else {
        await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
        const verdict = verdicts(s.h)[0] ?? "";
        expect(verdict).toContain(c.answer ?? ROUND_1);
        expect(count(verdict, "[router budget]")).toBe(c.notice ? 1 : 0);
        expect(verdict).not.toContain(CONTINUED);
        expect(verdict).not.toContain("[router] not continued"); // never made continuing: no continuation was refused either
        expect(verdictPosts(s.h)[0]?.resume).toBe(true);
      }
      expect(continuations(s)).toEqual([]);
    }, 30_000);
  });

  it("S7.3: a held TIER dispatch whose child the guard stopped with an honoured claim is not continued", async () => {
    const s = await launch({ continuation: "once", agent: "fast", guardBudget: 3 });
    s.stub.respond = answers(ROUND_2);
    expect(await roundOne(s, ROUND_1)).toEqual([true, true, true, false]); // the guard tracked and stopped the tier child
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    expect(verdicts(s.h)[0]).toContain(ROUND_1);
    expect(continuations(s)).toEqual([]);
  }, 30_000);

  it("S7.3: a role removed from the config after its dispatch is not continued", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = answers(ROUND_2);
    await roundOne(s, ROUND_1, 4, false, () => {
      const given = overrides({ continuation: "once" }, { roleAgents: { explorer: { enabled: false } } }) as { routing: Record<string, unknown> };
      writeFileSync(overridePath(), JSON.stringify({ ...given, routing: { ...given.routing, outcomes: { path: join(s.h.home, "outcomes") } } }), "utf-8");
      invalidateConfigCache();
    });
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    expect(verdicts(s.h)[0]).toContain(ROUND_1);
    expect(continuations(s)).toEqual([]);
  }, 30_000);

  it("T5: a parent interrupt while round 2 runs does not stop it (the run is not aborted, the child is not interrupted); round 2's answer gets one ordinary verdict", async () => {
    const s = await launch({ continuation: "once", hostRunner: true });
    const run = pending();
    s.stub.respond = run.respond;
    await roundOne(s, ROUND_1, 4, true);
    await vi.waitFor(() => expect(run.started()).toBe(true), { timeout: 20_000 });
    expect(verdicts(s.h)).toEqual([]);
    s.h.emit({ type: "session.execution.interrupted", id: `ev-int-r2-${seq}`, created: 3, data: { sessionID: ORCH } });
    await s.h.drain();
    for (let i = 0; i < 3; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(continuations(s)[0]?.signal?.aborted).toBe(false);
    expect(s.h.interrupts).not.toContain(CHILD);
    expect(verdicts(s.h)).toEqual([]);
    run.release(ROUND_2);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(ROUND_2);
    expect(verdict).toContain(CONTINUED);
    expect(verdict).not.toContain(ROUND_1);
    expect(verdict).not.toContain("[router budget]");
    expect(verdictPosts(s.h).map(postOptions)).toEqual([ordinaryPost(CHILD)]);
    expect(postingKeys(s.h)).toEqual([POSTING_KEYS]);
    await s.h.settled();
    expect(verdicts(s.h)).toHaveLength(1);
    expect(s.h.interrupts).not.toContain(CHILD);
  }, 30_000);

  it("P3a: an interrupt of the parent after the eligibility check and before the run starts: the runner is never called; one ordinary verdict on round 1's text, its budget notice once and a 'not continued' line", async () => {
    let armed = false;
    let interrupted = false;
    const s = await launch({
      continuation: "once",
      // Round 1's role completion runs between the eligibility check and the run's start: the interrupt arrives there.
      onHostBudgetSettle: async (child) => {
        if (!armed || interrupted || child !== CHILD) return;
        interrupted = true;
        host?.emit({ type: "session.execution.interrupted", id: `ev-int-window-${seq}`, created: 2, data: { sessionID: ORCH } });
        for (let i = 0; i < 3; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
      },
    });
    s.stub.respond = answers(ROUND_2);
    armed = true;
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    expect(interrupted).toBe(true);
    expect(continuations(s)).toEqual([]);
    expect(verdictPosts(s.h).map(postOptions)).toEqual([ordinaryPost(CHILD)]);
    expect(postingKeys(s.h)).toEqual([POSTING_KEYS]);
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(ROUND_1);
    expect(count(verdict, "[router budget]")).toBe(1);
    expect(count(verdict, NOT_CONTINUED_INTERRUPTED)).toBe(1);
    expect(verdict).not.toContain(CONTINUED);
    await s.h.settled();
    expect(verdicts(s.h)).toHaveLength(1);
  }, 30_000);

  it("I1: an interrupt keeps only the dispatches acknowledged before it from being continued: A, interrupted before its run starts, ends not continued; B, acknowledged after the interrupt, is continued and gets its own verdict", async () => {
    const CHILD_B = `${CHILD}-b`;
    let armed = false;
    let interrupted = false;
    let releaseA: () => void = () => undefined;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    // Dispatch A's round-1 role completion (after its eligibility check): the parent is interrupted there, and A stays inside it
    // until the test lets it go on.
    const s = await launch({
      continuation: "once",
      onHostBudgetSettle: async (child) => {
        if (!armed || interrupted || child !== CHILD) return;
        interrupted = true;
        host?.emit({ type: "session.execution.interrupted", id: `ev-int-i1-${seq}`, created: 2, data: { sessionID: ORCH } });
        await gateA;
      },
    });
    try {
      armed = true;
      await roundOne(s, ROUND_1, 4, true);
      await vi.waitFor(() => expect(interrupted).toBe(true), { timeout: 20_000 });
      await s.h.drain();
      // Dispatch B is acknowledged after the interrupt, on the adapter's clock.
      const interruptSeen = Date.now();
      while (Date.now() <= interruptSeen) await new Promise<void>((resolve) => setTimeout(resolve, 1));
      s.h.sessions.set(CHILD_B, { parentID: ORCH, agent: "explorer" });
      const runB = pending(CHILD_B);
      s.stub.respond = runB.respond;
      seq += 1;
      const callB = await s.h.before({
        sessionID: ORCH, agent: "build", messageID: `m-cont-${seq}`, id: `call-cont-${seq}`, tool: "subagent",
        input: {
          agent: "explorer", description: "find the lexer", background: true,
          prompt: ["[route class=search risk=low scope=single]", "VERIFY:required", "find the lexer entry point", ACCEPTANCE].join("\n"),
        },
      });
      const sentB = callB.input as Record<string, unknown>;
      s.h.emit({ type: "session.created", id: `ev-created-${seq}`, created: 3, data: { sessionID: CHILD_B, parentID: ORCH, agent: "explorer", title: sentB.description } });
      await s.h.drain();
      await s.h.after({ ...callB, status: "completed", result: running(CHILD_B) });
      await s.h.drain();
      // B's round 1 stops on its budget; its continuation starts and keeps running.
      const promptB = String(sentB.prompt);
      s.h.childContext.set(CHILD_B, said(promptB));
      await firstRequest(s.h, promptB, "explorer", CHILD_B);
      expect(await reads(s.h, "r1b", 4, "explorer", CHILD_B)).toEqual([true, true, true, false]);
      s.h.childContext.set(CHILD_B, said(promptB, ROUND_1));
      s.h.emit({ type: "session.execution.succeeded", id: `ev-end-r1b-${seq}`, created: 4, data: { sessionID: CHILD_B } });
      await s.h.drain();
      await vi.waitFor(() => expect(runB.started()).toBe(true), { timeout: 20_000 });
      // A leaves its round-1 completion: its start sees the interrupt, and A ends not continued; B's run goes on.
      releaseA();
      await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
      const first = verdictPosts(s.h)[0];
      expect(first?.text).toContain(`sessionID="${CHILD}"`);
      expect(first?.text).toContain(ROUND_1);
      expect(count(first?.text ?? "", NOT_CONTINUED_INTERRUPTED)).toBe(1);
      expect(verdictPosts(s.h).map(postOptions)).toEqual([ordinaryPost(CHILD)]);
      expect(continuations(s)).toEqual([]); // A's run never started
      const callsB = s.stub.calls.filter((c) => c.args.sessionID === CHILD_B);
      expect(callsB).toHaveLength(1);
      expect(callsB[0]?.signal?.aborted).toBe(false);
      runB.release(ROUND_2);
      await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(2), { timeout: 20_000 });
      const own = verdictPosts(s.h)[1];
      expect(own?.text).toContain(`sessionID="${CHILD_B}"`);
      expect(own?.text).toContain(ROUND_2);
      expect(own?.text).toContain(CONTINUED);
      expect(own?.text).not.toContain("[router] not continued");
      expect(own === undefined ? undefined : postOptions(own)).toEqual(ordinaryPost(CHILD_B));
      await s.h.settled();
      expect(verdicts(s.h)).toHaveLength(2);
    } finally {
      releaseA();
    }
  }, 30_000);

  it("I2: an interrupt of a root the session-kind caches no longer hold, after the acknowledgement, is still recorded: the dispatch is not continued", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = answers(ROUND_2);
    // Other roots, each seen once (`session.created`), push the parent out of both bounded caches the root check read: the adapter's
    // session kinds (1000 sessions) and the timing recorder's root sessions (MAX_ROOT_SESSIONS).
    const fillers = Math.max(1_000, MAX_ROOT_SESSIONS);
    for (let i = 0; i < fillers; i += 1) {
      s.h.emit({ type: "session.created", id: `ev-created-filler-${seq}-${i}`, created: 1, data: { sessionID: `ses-filler-${seq}-${i}` } });
      if (i % 50 === 49) await s.h.settled();
    }
    await s.h.settled();
    s.h.emit({ type: "session.execution.interrupted", id: `ev-int-evicted-${seq}`, created: 2, data: { sessionID: ORCH } });
    await s.h.settled();
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(ROUND_1);
    expect(count(verdict, "[router budget]")).toBe(1);
    expect(verdict).not.toContain(CONTINUED);
    expect(verdict).not.toContain("[router] not continued"); // the eligibility check saw the interrupt
    expect(continuations(s)).toEqual([]);
  }, 30_000);

  it("T6: a resume the runner refuses gives one verdict on round 1 with its budget notice once and a 'not continued' line", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = answers(ROUND_2);
    await roundOne(s, ROUND_1, 4, false, () => {
      s.h.sessions.set(CHILD, { parentID: "someone-else", agent: "explorer" }); // the runner's ownership check refuses the resume
    });
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(ROUND_1);
    expect(count(verdict, "[router budget]")).toBe(1);
    expect(verdict).toContain(`[router] not continued: [model-router] cannot resume child session ${CHILD}`);
    expect(continuations(s)).toEqual([]);
    expect(verdictPosts(s.h)[0]?.resume).toBe(true);
    // The `note:continuation:budget` row is written only once the run started (P4); the fake host's outcome store writes no
    // annotation rows at all (no `note:binding:*` either), so it is pinned at the dispatch level (roles-dispatch.test.ts).
  }, 30_000);

  it("T6: a run that fails otherwise gives one failed verdict with round 1's text and its budget notice once", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = async () => { throw new Error("Tool.Error: the provider is down"); };
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(`${ROUND_1}\n[router] not verified: the dispatch ended failed`);
    expect(count(verdict, "[router budget]")).toBe(1);
    expect(verdict).toContain("[router] continuation failed:");
  }, 30_000);

  it("T7: cleanup while round 2 runs posts nothing and does not wait for the run; a restart over a history holding round 2's prompt and a partial answer recovers the dispatch once, without continuing it", async () => {
    const s = await launch({ continuation: "once" });
    const run = pending();
    s.stub.respond = run.respond;
    await roundOne(s, ROUND_1, 4, true);
    await vi.waitFor(() => expect(run.started()).toBe(true), { timeout: 20_000 });
    const journal = readFileSync(s.h.journalPath, "utf8");
    const records = journal.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records.some((r) => r.kind === "inflight" && r.callID === s.callID)).toBe(true);
    expect(records.some((r) => r.kind === "processed" && r.callID === s.callID)).toBe(false);
    const continuationPrompt = String(continuations(s)[0]?.args.prompt);
    const posted = s.h.synthetic.length;
    const started = Date.now();
    await s.h.dispose();
    host = undefined;
    expect(Date.now() - started).toBeLessThan(4_000); // not the adapter's 5 s background drain
    expect(s.h.synthetic).toHaveLength(posted);
    restoreEnv();
    // What a real host holds then: round 1, round 2's prompt, and round 2's answer cut off by the shutdown.
    const stubB: NativeSubagentStub = { calls: [], respond: answers(ROUND_2) };
    const b = await bootHost({ continuation: "once", journalText: journal }, stubB);
    b.childContext.set(CHILD, [
      ...said(s.prompt, ROUND_1),
      { role: "user", content: [{ type: "text", text: continuationPrompt }] },
      { role: "assistant", content: [{ type: "text", text: "reading e3.txt" }], time: { created: 3 } },
    ]);
    b.emit({ type: "session.created", id: "ev-created-adopt", created: 1, data: { sessionID: OTHER_CHILD, parentID: ORCH } });
    await b.settled();
    // The child's round ends (interrupted with the shutdown); its end event settles the recovered dispatch.
    b.emit({ type: "session.execution.interrupted", id: "ev-end-recovered", created: 4, data: { sessionID: CHILD } });
    await b.settled();
    await vi.waitFor(() => expect(verdicts(b)).toHaveLength(1), { timeout: 20_000 });
    await b.settled();
    expect(verdicts(b)).toHaveLength(1);
    expect(stubB.calls.filter((c) => c.args.sessionID === CHILD)).toEqual([]);
    // docs/OPENCODE_V2.md (Continuing a budget stop, Restart): recovered in the same process, the dispatch gets the verdict of an
    // interrupted dispatch, not the lost-in-restart one, and is not continued.
    expect(verdicts(b).filter((v) => v.includes(`sessionID="${CHILD}"`))).toHaveLength(1);
    const recovered = verdicts(b)[0] ?? "";
    expect(recovered).toContain(`sessionID="${CHILD}" verdict="UNVERIFIABLE">`);
    expect(recovered).toContain("not verified: the dispatch ended interrupted");
    expect(recovered).not.toContain("lost in restart");
    expect(recovered).not.toContain(CONTINUED);
  }, 60_000);

  it("T8: round 2 claims NEED MORE: budget again: one verdict with its own budget notice, no third round", async () => {
    const s = await launch({ continuation: "once" });
    const again = "NEED MORE: budget\nread e3.txt; e4.txt remains";
    s.stub.respond = answers(again, async () => { await reads(s.h, "r2", 4); });
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    await s.h.settled();
    expect(continuations(s)).toHaveLength(1);
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(again);
    expect(count(verdict, "[router budget]")).toBe(1);
    expect(verdict).toContain(CONTINUED);
    expect(verdicts(s.h)).toHaveLength(1);
  }, 30_000);

  // The outcome signals of a role return are made by the plugin's `observeReturn` (index.ts `observeRoleReturn` → `ingest.onSignal`),
  // so the dispatch's observation is pinned at that port.
  describe("T9/P1: a continued dispatch is observed once, and only when it ended succeeded", () => {
    const ends: Array<{ label: string; expected: string[]; setup: (s: Scenario) => { during?: () => Promise<void> } }> = [
      { label: "answered: on round 2's text", expected: [ROUND_2], setup: (s) => { s.stub.respond = answers(ROUND_2); return {}; } },
      {
        label: "not started: on round 1's text (still a budget stop: no guard round was opened)", expected: [ROUND_1],
        setup: (s) => { s.stub.respond = answers(ROUND_2); return { during: async () => { s.h.sessions.set(CHILD, { parentID: "someone-else", agent: "explorer" }); } }; },
      },
      { label: "failed: none", expected: [], setup: (s) => { s.stub.respond = async () => { throw new Error("Tool.Error: the provider is down"); }; return {}; } },
    ];
    it.each(ends)("$label", async (e) => {
      const s = await launch({ continuation: "once" });
      const observeReturn = vi.spyOn(finishApiOf(s.h), "observeReturn");
      const { during } = e.setup(s);
      await roundOne(s, ROUND_1, 4, false, () => { void during?.(); });
      await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
      await s.h.settled();
      expect(observeReturn.mock.calls.map((c) => c[0].text)).toEqual(e.expected);
    }, 30_000);

    it("(contrast) the key off: observed once, on round 1's budget stop", async () => {
      const s = await launch({ continuation: "off" });
      const observeReturn = vi.spyOn(finishApiOf(s.h), "observeReturn");
      await roundOne(s, ROUND_1);
      await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
      await s.h.settled();
      expect(observeReturn.mock.calls.map((c) => [c[0].callID, c[0].text])).toEqual([[s.callID, ROUND_1]]);
    }, 30_000);
  });

  it("T10: while continuing the dispatch is listed in flight, and the continued child's end logs no 'not awaiting one' warning", async () => {
    const warn = vi.spyOn(console, "warn");
    const s = await launch({ continuation: "once" });
    const run = pending();
    s.stub.respond = run.respond;
    await roundOne(s, ROUND_1, 4, true);
    await vi.waitFor(() => expect(run.started()).toBe(true), { timeout: 20_000 });
    const state = await shown(s.h, [user("go on")]);
    expect(state).toContain("[router] In flight (background): 1");
    expect(state).toContain(`(${CHILD})`);
    // The continued child's end while the router's run is still going, then (as on a real host) once more after the verdict.
    s.h.emit({ type: "session.execution.succeeded", id: `ev-end-r2-${seq}`, created: 3, data: { sessionID: CHILD } });
    await s.h.drain();
    run.release(ROUND_2);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    s.h.emit({ type: "session.execution.succeeded", id: `ev-end-r2-late-${seq}`, created: 4, data: { sessionID: CHILD } });
    await s.h.settled();
    expect(warn.mock.calls.map((c) => c.join(" ")).filter((line) => line.includes("an end event met an attempt that is not awaiting one"))).toEqual([]);
    expect(verdicts(s.h)).toHaveLength(1);
  }, 30_000);

  describe("S7.1: the deferred end-of-call work runs on each path that makes no `continued` call (the call's pending binding entry goes)", () => {
    async function continuing(): Promise<{ s: Scenario; pendingBefore: number }> {
      const s = await launch({ continuation: "once" });
      const run = pending();
      s.stub.respond = run.respond;
      await roundOne(s, ROUND_1, 4, true);
      await vi.waitFor(() => expect(run.started()).toBe(true), { timeout: 20_000 });
      const pendingBefore = bindingRegistrySize().pending;
      expect(pendingBefore).toBeGreaterThan(0); // kept while round 2 runs: the child's binding needs it
      return { s, pendingBefore };
    }

    it("a dispose", async () => {
      const { s, pendingBefore } = await continuing();
      await s.h.dispose();
      host = undefined;
      expect(bindingRegistrySize().pending).toBe(pendingBefore - 1);
    }, 30_000);

    it("a close (the registry's periodic sweep of an attempt open past its age)", async () => {
      // The adapter's sweep runs on a 5-minute interval created at boot: that interval and the clock are the test's.
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      try {
        const { s, pendingBefore } = await continuing();
        vi.setSystemTime(Date.now() + ATTEMPT_SWEEP_AGE_MS + 60_000);
        vi.advanceTimersByTime(5 * 60_000);
        await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
        expect(verdicts(s.h)[0]).toContain("[router] not verified: sweep");
        expect(continuations(s)[0]?.signal?.aborted).toBe(true);
        expect(bindingRegistrySize().pending).toBe(pendingBefore - 1);
        await s.h.dispose();
        host = undefined;
      } finally {
        vi.useRealTimers();
      }
    }, 30_000);

    // The deletion's own evictions (the parent's pending dispatches, its children's authority requests) run first, so this pins
    // the effect, not which of the two removes it.
    it("a deleted parent", async () => {
      const { s, pendingBefore } = await continuing();
      s.h.emit({ type: "session.deleted", id: `ev-deleted-${seq}`, created: 5, data: { sessionID: ORCH } });
      await s.h.drain();
      expect(bindingRegistrySize().pending).toBe(pendingBefore - 1);
      expect(verdicts(s.h)).toEqual([]);
    }, 30_000);
  });

  it("S7.2: a dispatch adopted again in this same process (an evicted location) whose child then ends by its end event is not continued", async () => {
    const a = await launch({ continuation: "once" });
    a.h.childContext.set(CHILD, said(a.prompt));
    await firstRequest(a.h, a.prompt, "explorer");
    expect(await reads(a.h, "r1a", 4)).toEqual([true, true, true, false]); // the guard stopped it on its budget
    // The location is evicted mid-step: the child's last step has no end yet.
    const openStep = [...said(a.prompt), { role: "assistant", content: [{ type: "text", text: "reading e1.txt" }], time: { created: 1 } }];
    a.h.childContext.set(CHILD, openStep);
    const journal = readFileSync(a.h.journalPath, "utf8");
    await a.h.dispose();
    host = undefined;
    restoreEnv();
    const stubB: NativeSubagentStub = { calls: [], respond: answers(ROUND_2) };
    const b = await bootHost({ continuation: "once", journalText: journal }, stubB);
    b.childContext.set(CHILD, openStep);
    b.emit({ type: "session.created", id: "ev-created-adopt-b", created: 1, data: { sessionID: OTHER_CHILD, parentID: ORCH } });
    await b.settled();
    expect(verdicts(b)).toEqual([]); // the dispatch waits for its child's end (an open step of this process)
    // The child then ends with its budget claim: every condition of a continuation holds but the re-adoption (the guard's stop is
    // process-wide, the dispatch's model is registered, the hold is live here).
    expect(captureBudget(CHILD)).toMatchObject({ tracked: true, usedUp: true });
    expect(lookupDispatch(CHILD)?.model).toEqual(expect.any(String));
    b.childContext.set(CHILD, said(a.prompt, ROUND_1));
    b.emit({ type: "session.execution.succeeded", id: "ev-end-adopted", created: 3, data: { sessionID: CHILD } });
    await b.settled();
    await vi.waitFor(() => expect(verdicts(b)).toHaveLength(1), { timeout: 20_000 });
    expect(verdicts(b)[0]).toContain(ROUND_1);
    expect(stubB.calls.filter((c) => c.args.sessionID === CHILD)).toEqual([]);
  }, 60_000);

  it("T11: with the key absent a held role dispatch's verdict is today's, byte for byte, and the runner is not called", async () => {
    const s = await launch({});
    s.stub.respond = answers(ROUND_2);
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    await s.h.settled();
    expect(continuations(s)).toEqual([]);
    const posts = verdictPosts(s.h).map((p) => ({ ...p, text: p.text.replace(/vrf_[0-9a-f]{24}/g, "vrf_<handle>").replaceAll(CHILD, "<child>") }));
    expect(posts.map((p) => [p.text, p.resume])).toEqual([[TODAY_ROLE_VERDICT, true]]);
    // The reference the continued dispatches' verdicts are compared with: how an ordinary verdict is posted and journaled.
    expect(verdictPosts(s.h).map(postOptions)).toEqual([ordinaryPost(CHILD)]);
    expect(postingKeys(s.h)).toEqual([POSTING_KEYS]);
  }, 30_000);
});

/** Today's verdict of the role dispatch above with the key absent (the hold handle and the child's session normalised). */
const TODAY_ROLE_VERDICT = [
  '<router-verdict handle="vrf_<handle>" sessionID="<child>" verdict="UNVERIFIABLE">',
  "NEED MORE: budget",
  "read e0.txt to e2.txt; e3.txt and e4.txt remain",
  "",
  "[router ⚠ INCOMPLETE] The delegate stopped before a final result:",
  "- incomplete: the delegate stopped at its tool-call budget (NEED MORE: budget), not with a result; resume the same delegation to let it finish",
  "NEXT: resume the same delegation so it can finish; do not treat the prior result as complete.",
  "",
  '[router budget] @explorer stopped on its tool-call budget before finishing: this is not a failed result. NEXT: resume the same sessionID ("<child>") with @explorer and the prompt "continue and finish"; do not start a new task and do not set `model` (the router keeps the child\'s tier).',
  "</router-verdict>",
].join("\n");
