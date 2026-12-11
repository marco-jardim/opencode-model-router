/**
 * test/integration/v2-background-continuation.test.ts
 *
 * `routing.continuation.budget: "once"` (OpenCode v2): a held role dispatch whose child returns an honoured `NEED MORE: budget` is
 * continued once by the router (the product's runner, `internal: false`) before its verdict. Driven through the real plugin and the
 * real adapter on the fake host of test/helpers/v2-bg-host.ts, with the plugin ports src/v2.ts wires (`productionPorts`) and the
 * native `subagent` stub the runner calls. Every test asserts what the fake host received and what the parent was shown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNNER_CHILD_REPORT_TEXT } from "../../src/compat/v2-hooks";
import { resetBindingRegistryForTests } from "../../src/routing/roles/binding";
import { lookupDispatch } from "../../src/router/sessions";
import { bootBgHost, restoreEnv, type BgHost, type NativeSubagentCall, type NativeSubagentStub } from "../helpers/v2-bg-host";

const ORCH = "orch-cont";
const CHILD = "child-cont";
const OTHER_CHILD = "child-cont-other";
const ACCEPTANCE = "[acceptance]\ncheck: fileExists path=found.txt\n[/acceptance]";
const ROUND_1 = "NEED MORE: budget\nread e0.txt to e2.txt; e3.txt and e4.txt remain";
const ROUND_2 = "DONE: read e0.txt to e4.txt; the parser entry is parse()";
const CONTINUED = "[router] continued once after NEED MORE: budget";
const RUNNING = { output: { sessionID: CHILD, status: "running", output: "Working in the background" }, content: "Working in the background", metadata: { sessionID: CHILD } };

let host: BgHost | undefined;

beforeEach(() => resetBindingRegistryForTests());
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
  home?: string;
  journalText?: string;
}

interface Scenario {
  h: BgHost;
  stub: NativeSubagentStub;
  prompt: string;
  callID: string;
}

let seq = 0;

function overrides(continuation: "once" | "off" | undefined, verify: boolean): Record<string, unknown> {
  return {
    routing: {
      delegation: "roles", engine: "shadow", background: { mode: "auto" }, leases: { mode: "off" },
      ...(continuation === undefined ? {} : { continuation: { budget: continuation } }),
    },
    // `verify: false`: the role gate verifies nothing, so the result is not held.
    enforcement: { mode: "enforced", ...(verify ? {} : { verify: { require: "never" } }) },
  };
}

/** Boots the host (the native `subagent` stub, the production ports), with the guard enforced. */
async function bootHost(opts: Launch, stub: NativeSubagentStub): Promise<BgHost> {
  process.env.MODEL_ROUTER_ENFORCE = "1";
  host = await bootBgHost({
    overrides: overrides(opts.continuation, opts.verify !== false),
    sessions: { [ORCH]: { agent: "build" }, [CHILD]: { parentID: ORCH, agent: opts.agent ?? "explorer" }, [OTHER_CHILD]: { parentID: ORCH } },
    nativeSubagent: stub, productionPorts: true,
    ...(opts.home === undefined ? {} : { home: opts.home }),
    ...(opts.journalText === undefined ? {} : { journalText: opts.journalText }),
  });
  return host;
}

/** Boots the host and makes the parent's held `explorer` dispatch (VERIFY: required, an `[acceptance]` block, `budget=3`), acknowledged running. */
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
      prompt: [`[route class=search risk=low scope=single budget=3]`, ...(verify ? ["VERIFY:required"] : []), "find the parser entry point", ...(verify ? [ACCEPTANCE] : [])].join("\n"),
    },
  });
  const sent = call.input as Record<string, unknown>;
  h.emit({ type: "session.created", id: `ev-created-${seq}`, created: 1, data: { sessionID: CHILD, parentID: ORCH, agent, title: sent.description } });
  await h.drain();
  await h.after({ ...call, status: "completed", result: structuredClone(RUNNING) });
  await h.settled();
  return { h, stub, prompt: String(sent.prompt), callID };
}

/** The child's tool calls: true for each one the router allowed, false for each it refused. */
async function reads(h: BgHost, round: string, n: number): Promise<boolean[]> {
  const allowed: boolean[] = [];
  for (let i = 0; i < n; i += 1) {
    try {
      await h.before({ sessionID: CHILD, agent: "explorer", messageID: `m-${round}-${i}`, id: `call-${round}-${seq}-${i}`, tool: "read", input: { path: join(h.project, "found.txt") } });
      allowed.push(true);
    } catch {
      allowed.push(false);
    }
  }
  return allowed;
}

const said = (prompt: string, ...answers: string[]): unknown[] => [
  { role: "user", content: [{ type: "text", text: prompt }] },
  ...answers.map((text) => ({ role: "assistant", content: [{ type: "text", text }], finish: "stop", time: { created: 1, completed: 2 } })),
];

/** Round 1: the child binds, makes `n` reads, answers `answer`, and ends. */
async function roundOne(s: Scenario, answer: string, n = 4): Promise<boolean[]> {
  s.h.childContext.set(CHILD, said(s.prompt));
  // The child's first request (the context hook), as a host makes it before the child's first tool call.
  await s.h.context({
    sessionID: CHILD, agent: "explorer", model: { providerID: "anthropic", id: "claude-sonnet-5-5" }, options: {},
    system: [{ type: "text", text: "Host instructions" }], messages: said(s.prompt), tools: { read: {} },
  });
  const allowed = await reads(s.h, "r1", n);
  s.h.childContext.set(CHILD, said(s.prompt, answer));
  s.h.emit({ type: "session.execution.succeeded", id: `ev-end-r1-${seq}`, created: 2, data: { sessionID: CHILD } });
  await s.h.settled();
  return allowed;
}

const verdicts = (h: BgHost): string[] => h.synthetic.filter((p) => p.sessionID === ORCH && p.text.startsWith("<router-verdict ")).map((p) => p.text);
const continuations = (s: Scenario): NativeSubagentCall[] => s.stub.calls.filter((c) => c.args.sessionID === CHILD);

/** A native `subagent` answer for the continuation: `during` runs as the child's round 2, then the child answers `text`. */
function answers(text: string, during: () => Promise<void> = async () => undefined): NativeSubagentStub["respond"] {
  return async (call) => {
    if (call.args.sessionID !== CHILD) throw new Error(`Tool.Error: Subagent denied: ${String(call.args.agent)}`);
    await call.progress?.({ sessionID: CHILD, status: "running" });
    await during();
    return { output: { sessionID: CHILD, status: "completed", output: text } };
  };
}

/** A continuation that runs until the test releases it; `started` is set when the host runs it. */
function pending(): { respond: NativeSubagentStub["respond"]; started: () => boolean; release: (text: string) => void } {
  let started = false;
  let release: (text: string) => void = () => undefined;
  return {
    started: () => started,
    release: (text) => release(text),
    respond: async (call) => {
      await call.progress?.({ sessionID: CHILD, status: "running" });
      started = true;
      const text = await new Promise<string>((resolve) => { release = resolve; });
      return { output: { sessionID: CHILD, status: "completed", output: text } };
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
const report = (body: string) => ({
  id: `m-report-${++elementSeq}`, role: "user",
  content: [{ type: "text", text: `<subagent sessionID="${CHILD}" state="completed">${body}</subagent>` }],
});
const user = (text: string) => ({ id: `m-user-${++elementSeq}`, role: "user", content: [{ type: "text", text }] });

function decisionRows(h: BgHost): Array<Record<string, unknown>> {
  const dir = join(h.home, "outcomes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n"))
    .filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.kind === "decision");
}

describe("routing.continuation.budget \"once\": a held role child that stops on its budget is continued once before its verdict", () => {
  it("T1/T2: the runner continues the child once (its role agent and model, internal false, the dispatch's [acceptance]) after a new guard round; one verdict, on round 2", async () => {
    const s = await launch({ continuation: "once" });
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
    const record = lookupDispatch(CHILD);
    expect(record?.model).toEqual(expect.any(String));
    expect(calls[0]?.args).toMatchObject({ agent: "explorer", sessionID: CHILD, model: `${record?.model}${record?.variant ? `#${record.variant}` : ""}` });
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
    await s.h.settled();
    expect(verdicts(s.h)).toHaveLength(1);
  }, 30_000);

  it("T3: the parent sees the hold's placeholder for the reports of both rounds, never the runner line", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = answers(ROUND_2);
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    expect(continuations(s)).toHaveLength(1); // round 2 ran through the runner (its native call carries the runner's description)
    const text = await shown(s.h, [user("go"), report(ROUND_1), report(ROUND_2)]);
    expect(text.match(new RegExp(`<subagent sessionID="${CHILD}" state="held">held — verdict pending`, "g"))).toHaveLength(2);
    expect(text).not.toContain(RUNNER_CHILD_REPORT_TEXT);
    expect(text).not.toContain("e3.txt and e4.txt remain");
    expect(text).not.toContain("the parser entry is parse()");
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
        expect(verdict.includes("[router budget]")).toBe(c.notice);
        expect(verdict).not.toContain(CONTINUED);
      }
      expect(continuations(s)).toEqual([]);
    }, 30_000);
  });

  it("T5: a parent interrupt while round 2 runs aborts the run: one interrupted verdict, round 1's text and its budget notice", async () => {
    const s = await launch({ continuation: "once" });
    const run = pending();
    s.stub.respond = run.respond;
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(run.started()).toBe(true), { timeout: 20_000 });
    expect(verdicts(s.h)).toEqual([]);
    s.h.emit({ type: "session.execution.interrupted", id: `ev-int-r2-${seq}`, created: 3, data: { sessionID: ORCH } });
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    expect(continuations(s)[0]?.signal?.aborted).toBe(true);
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain('verdict="UNVERIFIABLE"');
    expect(verdict).toContain(`${ROUND_1}\n[router] not verified: the dispatch ended interrupted`);
    expect(verdict).toContain("[router budget]");
    run.release(ROUND_2);
    await s.h.settled();
    expect(verdicts(s.h)).toHaveLength(1);
  }, 30_000);

  it("T6: a resume the runner refuses gives one verdict on round 1 with its budget notice and a 'not continued' line", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = answers(ROUND_2);
    s.h.childContext.set(CHILD, said(s.prompt));
    await reads(s.h, "r1", 4);
    s.h.sessions.set(CHILD, { parentID: "someone-else", agent: "explorer" }); // the runner's ownership check refuses the resume
    s.h.childContext.set(CHILD, said(s.prompt, ROUND_1));
    s.h.emit({ type: "session.execution.succeeded", id: `ev-end-rejected-${seq}`, created: 2, data: { sessionID: CHILD } });
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(ROUND_1);
    expect(verdict).toContain("[router budget]");
    expect(verdict).toContain(`[router] not continued: [model-router] cannot resume child session ${CHILD}`);
    expect(continuations(s)).toEqual([]);
  }, 30_000);

  it("T6: a run that fails otherwise gives one failed verdict with round 1's text and its budget notice", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = async () => { throw new Error("Tool.Error: the provider is down"); };
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    const verdict = verdicts(s.h)[0] ?? "";
    expect(verdict).toContain(`${ROUND_1}\n[router] not verified: the dispatch ended failed`);
    expect(verdict).toContain("[router budget]");
    expect(verdict).toContain("[router] continuation failed:");
  }, 30_000);

  it("T7: cleanup while round 2 runs posts nothing and does not wait for the run; a restart recovers the dispatch once, without continuing it", async () => {
    const s = await launch({ continuation: "once" });
    const run = pending();
    s.stub.respond = run.respond;
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(run.started()).toBe(true), { timeout: 20_000 });
    const journal = readFileSync(s.h.journalPath, "utf8");
    const records = journal.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records.some((r) => r.kind === "inflight" && r.callID === s.callID)).toBe(true);
    expect(records.some((r) => r.kind === "processed" && r.callID === s.callID)).toBe(false);
    const posted = s.h.synthetic.length;
    const started = Date.now();
    await s.h.dispose();
    host = undefined;
    expect(Date.now() - started).toBeLessThan(4_000); // not the adapter's 5 s background drain
    expect(s.h.synthetic).toHaveLength(posted);
    restoreEnv();
    // A restart over that journal: the dispatch is recovered once (its child's round 1 is its result) and never continued again.
    const stubB: NativeSubagentStub = { calls: [], respond: answers(ROUND_2) };
    const b = await bootHost({ continuation: "once", journalText: journal }, stubB);
    b.childContext.set(CHILD, said(s.prompt, ROUND_1));
    b.emit({ type: "session.created", id: "ev-created-adopt", created: 1, data: { sessionID: OTHER_CHILD, parentID: ORCH } });
    await b.settled();
    await vi.waitFor(() => expect(verdicts(b)).toHaveLength(1), { timeout: 20_000 });
    await b.settled();
    expect(verdicts(b)).toHaveLength(1);
    expect(verdicts(b)[0]).toContain(ROUND_1);
    expect(stubB.calls.filter((c) => c.args.sessionID === CHILD)).toEqual([]);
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
    expect(verdict.match(/\[router budget\]/g)).toHaveLength(1);
    expect(verdict).toContain(CONTINUED);
    expect(verdicts(s.h)).toHaveLength(1);
  }, 30_000);

  it("T9: one decision row notes the continuation; round 1's budget stop is not observed as a second outcome of the dispatch", async () => {
    const s = await launch({ continuation: "once" });
    s.stub.respond = answers(ROUND_2);
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    const decisionID = lookupDispatch(CHILD)?.decisionID;
    await vi.waitFor(() => {
      const notes = decisionRows(s.h).filter((r) => r.reason === "note:continuation:budget");
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ decisionID, childSessionID: CHILD, resume: true, role: "explorer" });
      expect(typeof notes[0]?.tier).toBe("string");
    }, { timeout: 20_000 });
    expect(decisionRows(s.h).filter((r) => r.childSessionID === CHILD && String(r.reason).startsWith("note:signal:budget:"))).toEqual([]);
  }, 30_000);

  it("T9 (contrast): with the key off the same dispatch's budget stop is observed as its outcome signal", async () => {
    const s = await launch({ continuation: "off" });
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    await vi.waitFor(() => {
      expect(decisionRows(s.h).filter((r) => r.childSessionID === CHILD && String(r.reason).startsWith("note:signal:budget:"))).toHaveLength(1);
    }, { timeout: 20_000 });
    expect(decisionRows(s.h).filter((r) => r.reason === "note:continuation:budget")).toEqual([]);
  }, 30_000);

  it("T10: while continuing the dispatch is listed in flight, and the continued child's end logs no 'not awaiting one' warning", async () => {
    const warn = vi.spyOn(console, "warn");
    const s = await launch({ continuation: "once" });
    const run = pending();
    s.stub.respond = run.respond;
    await roundOne(s, ROUND_1);
    await vi.waitFor(() => expect(run.started()).toBe(true), { timeout: 20_000 });
    const state = await shown(s.h, [user("go on")]);
    expect(state).toContain("[router] In flight (background): 1");
    expect(state).toContain(`(${CHILD})`);
    s.h.emit({ type: "session.execution.succeeded", id: `ev-end-r2-${seq}`, created: 3, data: { sessionID: CHILD } });
    await s.h.settled();
    run.release(ROUND_2);
    await vi.waitFor(() => expect(verdicts(s.h)).toHaveLength(1), { timeout: 20_000 });
    expect(warn.mock.calls.map((c) => c.join(" ")).filter((line) => line.includes("an end event met an attempt that is not awaiting one"))).toEqual([]);
  }, 30_000);
});
