import { describe, it, expect, vi } from "vitest";
import { FOREIGN_GOAL_REASON, GOAL_NOTICE_FALLBACK_MS, createGoalLoop, type GoalLoopPorts, type GoalVerifyResult } from "../../src/goal/loop";
import { createGoalStore, type GoalStorage } from "../../src/goal/store";
import { pickGrader, type GraderCandidate } from "../../src/goal/grader";
import { MAX_ACTIVE_MS, MAX_GOAL_TOKENS, MAX_ROUNDS, MAX_STALLS, start, type GoalState } from "../../src/goal/state";
import { sameModel } from "../../src/routing/outcomes/signals";

const BASE = "0123456789abcdef0123456789abcdef01234567";
const SID = "ses_root";
const KEY = `omr.goal.${SID}`;
const SESSION_MODEL = "anthropic/claude-opus-5-5";
const CANDIDATES: readonly GraderCandidate[] = [
  { providerID: "anthropic", id: "claude-opus-5-5", tier: "heavy" },
  { providerID: "openai", id: "gpt-5", tier: "medium" },
];
const T0 = 1_700_000_000_000;
const MIN = 60_000;

interface Background {
  readonly own: boolean;
}

interface Post {
  readonly sessionID: string;
  readonly text: string;
  readonly resume: boolean;
  readonly metadata: Record<string, unknown>;
  /** The stored state when the post was made (persist-before-post). */
  readonly stored: GoalState | null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const FAIL: GoalVerifyResult = {
  outcome: "fail",
  reasons: ["npm test: 2 failing (goal.test.ts)", "typecheck: TS2345 in src/a.ts"],
  changedPaths: ["src/a.ts"],
  changedDigest: "d1",
};
const PASS: GoalVerifyResult = { outcome: "pass", reasons: [], changedPaths: ["src/a.ts", "README.md"], changedDigest: "d2" };

function harness(opts: { bootId?: string } = {}) {
  const data = new Map<string, unknown>();
  const writes: string[] = [];
  const storage: GoalStorage = {
    get: async (key) => data.get(key),
    set: async (key, value) => {
      writes.push(`set ${key}`);
      data.set(key, value);
    },
    remove: async (key) => {
      writes.push(`remove ${key}`);
      data.delete(key);
    },
  };
  const warnings: string[] = [];
  const infos: string[] = [];
  const logger = { warn: (m: string) => void warnings.push(m), info: (m: string) => void infos.push(m) };
  const store = createGoalStore({ storage, bootId: opts.bootId ?? "boot-1", logger });
  const clock = { now: T0 };
  const posts: Post[] = [];
  /**
   * The fake host's behaviour that OpenCode 2.4.6 showed on a real run (docs/GOAL.md, ADR 0007 O6): an entry posted with
   * `resume: false` WHILE the `experimental.idle` hook runs is steered into the run and becomes a model turn once the hook
   * returns; the same entry posted when the session is idle starts nothing. `turns` lists the texts that became turns.
   */
  const turns: string[] = [];
  let inHook = 0;
  const verifyCalls: { sessionID: string; baseRef: string; signal: AbortSignal }[] = [];
  const generateCalls: { model: string; prompt: string; signal: AbortSignal }[] = [];
  const h = {
    data,
    writes,
    warnings,
    infos,
    store,
    clock,
    posts,
    turns,
    verifyCalls,
    generateCalls,
    verify: async (_input: { sessionID: string; baseRef: string; signal: AbortSignal }): Promise<GoalVerifyResult> => FAIL,
    generate: async (_input: { model: string; prompt: string; signal: AbortSignal }): Promise<string> =>
      '{"pass":false,"reasons":["README not updated"]}',
    candidates: CANDIDATES,
    foreign: false,
    livePlan: false,
  };
  const ports: GoalLoopPorts<Background> = {
    store,
    synthetic: async (sessionID, text, o) => {
      const raw = data.get(`omr.goal.${sessionID}`);
      posts.push({ sessionID, text, resume: o.resume, metadata: o.metadata, stored: typeof raw === "string" ? (JSON.parse(raw) as GoalState) : null });
      if (!o.resume && inHook > 0) turns.push(text);
    },
    verify: (input) => {
      verifyCalls.push(input);
      return h.verify(input);
    },
    generateText: (input) => {
      generateCalls.push(input);
      return h.generate(input);
    },
    graderModel: () => pickGrader(h.candidates, SESSION_MODEL),
    baseRef: () => BASE,
    isRoot: (sessionID) => sessionID !== "ses_child",
    foreignGoal: () => h.foreign,
    hasOwnBackground: (background) => background.own,
    hasLivePlan: () => h.livePlan,
    lastReply: () => "I fixed the failing tests.",
    clock: () => clock.now,
    logger,
  };
  const loop = createGoalLoop(ports);
  /** The idle hook alone: the host is inside the hook until it returns. */
  const idleHook = async (background: Background = { own: false }): Promise<void> => {
    inHook += 1;
    try {
      await loop.onIdle({ sessionID: SID, background });
    } finally {
      inHook -= 1;
    }
  };
  /** The run ends after the hook returned: the host's terminal `session.execution.*` event of the session. */
  const runEnds = (type = "session.execution.succeeded") => loop.onEvent({ type, sessionID: SID });
  /** The hook, then the end of the run (what the host does when the hook queued no continuation). */
  const idle = async (background: Background = { own: false }): Promise<void> => {
    await idleHook(background);
    await runEnds();
  };
  const state = () => store.load(SID);
  return { h, loop, idle, idleHook, runEnds, state };
}

async function started(opts: { bootId?: string } = {}) {
  const t = harness(opts);
  const res = await t.loop.command(SID, "make the test suite pass");
  expect(res.text).toMatch(/started/i);
  t.h.writes.length = 0;
  return t;
}

describe("goal loop: onIdle", () => {
  it("idle without a goal writes nothing and posts nothing", async () => {
    const { h, idle } = harness();
    await idle();
    expect(h.writes).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.verifyCalls).toEqual([]);
  });

  it("own background work: no round is counted", async () => {
    const { h, idle, state } = await started();
    await idle({ own: true });
    expect(h.verifyCalls).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.writes).toEqual([]);
    expect((await state())?.rounds).toBe(0);
  });

  it("a live executor plan: no round", async () => {
    const { h, idle, state } = await started();
    h.livePlan = true;
    await idle();
    expect(h.verifyCalls).toEqual([]);
    expect((await state())?.rounds).toBe(0);
  });

  it("a child session: no round", async () => {
    const { h, loop } = await started();
    await loop.onIdle({ sessionID: "ses_child", background: { own: false } });
    expect(h.verifyCalls).toEqual([]);
  });

  it("hard fail: one resume:true continuation carrying the reasons, rounds = 1, persisted before posting", async () => {
    const { h, idle, state } = await started();
    await idle();
    expect(h.verifyCalls).toHaveLength(1);
    expect(h.verifyCalls[0]?.baseRef).toBe(BASE);
    expect(h.generateCalls).toEqual([]);
    expect(h.posts).toHaveLength(1);
    const post = h.posts[0];
    expect(post?.resume).toBe(true);
    expect(post?.metadata).toEqual({ omrGoal: { round: 1 } });
    expect(post?.text).toContain("npm test: 2 failing (goal.test.ts)");
    expect(post?.text).toContain("typecheck: TS2345 in src/a.ts");
    expect(post?.stored?.rounds).toBe(1);
    const s = await state();
    expect(s).toMatchObject({ status: "active", rounds: 1, stalls: 0 });
    expect(s?.lastGate?.outcome).toBe("fail");
  });

  it("hard pass, grader not done: a continuation listing what is missing, graded by another model", async () => {
    const { h, idle, state } = await started();
    h.verify = async () => PASS;
    await idle();
    expect(h.generateCalls).toHaveLength(1);
    const model = h.generateCalls[0]?.model;
    expect(model).toBe("openai/gpt-5");
    expect(sameModel(model, SESSION_MODEL)).toBe(false);
    expect(h.generateCalls[0]?.prompt).toContain("make the test suite pass");
    expect(h.generateCalls[0]?.prompt).toContain("I fixed the failing tests.");
    expect(h.generateCalls[0]?.prompt).toContain("README.md");
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.resume).toBe(true);
    expect(h.posts[0]?.metadata).toEqual({ omrGoal: { round: 1 } });
    expect(h.posts[0]?.text).toContain("README not updated");
    const s = await state();
    expect(s).toMatchObject({ status: "active", rounds: 1 });
    expect(s?.lastGrader).toMatchObject({ model: "openai/gpt-5", done: false });
  });

  it("hard pass, grader done: complete, one resume:false notice, no continuation", async () => {
    const { h, idle, state } = await started();
    h.verify = async () => PASS;
    h.generate = async () => '{"pass":true,"reasons":[]}';
    await idle();
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.resume).toBe(false);
    expect(h.posts[0]?.text).toMatch(/complete/i);
    expect((await state())?.status).toBe("complete");
    // A complete goal runs no more rounds.
    await idle();
    expect(h.verifyCalls).toHaveLength(1);
    expect(h.posts).toHaveLength(1);
  });

  it("identical failures with no changes stall the goal into blocked (first round is the baseline)", async () => {
    const { h, idle, state } = await started();
    for (let round = 1; round <= MAX_STALLS; round++) {
      await idle();
      expect((await state())?.status).toBe("active");
      expect((await state())?.stalls).toBe(round - 1);
    }
    await idle();
    const s = await state();
    expect(s?.status).toBe("blocked");
    expect(s?.reason).toMatch(/stall/);
    expect(h.posts).toHaveLength(MAX_STALLS + 1);
    expect(h.posts.slice(0, MAX_STALLS).every((p) => p.resume)).toBe(true);
    expect(h.posts[MAX_STALLS]?.resume).toBe(false);
    expect(h.posts[MAX_STALLS]?.text).toMatch(/blocked/i);
    // Blocked: idle does nothing more.
    await idle();
    expect(h.verifyCalls).toHaveLength(MAX_STALLS + 1);
  });

  it("the round cap blocks the goal with a resume:false notice", async () => {
    const { h, idle, state } = await started();
    const s0 = await state();
    await h.store.save(SID, { ...(s0 as GoalState), rounds: MAX_ROUNDS - 1 });
    await idle();
    const s = await state();
    expect(s?.status).toBe("blocked");
    expect(s?.reason).toMatch(/round cap/);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.resume).toBe(false);
  });

  it("a goal already at the round cap is blocked on idle before any gate", async () => {
    const { h, idle, state } = await started();
    const s0 = await state();
    await h.store.save(SID, { ...(s0 as GoalState), rounds: MAX_ROUNDS });
    await idle();
    expect(h.verifyCalls).toEqual([]);
    expect((await state())?.status).toBe("blocked");
    expect(h.posts.map((p) => p.resume)).toEqual([false]);
  });

  it("the time cap blocks the goal on idle before any gate", async () => {
    const { h, idle, state } = await started();
    h.clock.now = T0 + MAX_ACTIVE_MS;
    await idle();
    expect(h.verifyCalls).toEqual([]);
    const s = await state();
    expect(s?.status).toBe("blocked");
    expect(s?.reason).toMatch(/time cap/);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.resume).toBe(false);
  });

  it("a pause issued during the gate: nothing is posted and the pause stands", async () => {
    const { h, loop, idle, state } = await started();
    h.verify = async () => {
      const res = await loop.command(SID, "pause");
      expect(res.text).toMatch(/paused/i);
      return FAIL;
    };
    await idle();
    expect(h.posts).toEqual([]);
    const s = await state();
    expect(s?.status).toBe("paused");
    expect(s?.rounds).toBe(0);
  });

  it("clear during a round removes the key and aborts the round", async () => {
    const { h, loop, idle } = await started();
    const entered = deferred<AbortSignal>();
    h.verify = (input) => {
      entered.resolve(input.signal);
      return new Promise<GoalVerifyResult>((resolve) => {
        input.signal.addEventListener("abort", () => resolve(FAIL));
      });
    };
    const round = idle();
    const signal = await entered.promise;
    expect(signal.aborted).toBe(false);
    await loop.command(SID, "clear");
    expect(signal.aborted).toBe(true);
    expect(h.data.has(KEY)).toBe(false);
    await round;
    expect(h.posts).toEqual([]);
    expect(h.data.has(KEY)).toBe(false);
  });

  it("restart (boot mismatch): the goal is paused and a later idle does nothing", async () => {
    const { h, idle, state } = harness({ bootId: "boot-2" });
    h.data.set(KEY, JSON.stringify(start("make the test suite pass", BASE, "boot-1", T0)));
    await idle();
    expect(h.verifyCalls).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(await state()).toMatchObject({ status: "paused", reason: "restart" });
    await idle();
    expect(h.verifyCalls).toEqual([]);
    expect(h.posts).toEqual([]);
  });

  it("generateText throws: the goal is paused", async () => {
    const { h, idle, state } = await started();
    h.verify = async () => PASS;
    h.generate = async () => {
      throw new Error("provider 529 overloaded");
    };
    await idle();
    const s = await state();
    expect(s?.status).toBe("paused");
    expect(s?.reason).toMatch(/provider 529 overloaded/);
    expect(h.posts.every((p) => !p.resume)).toBe(true);
  });

  it("hard gate unavailable: the goal is paused with that reason", async () => {
    const { h, idle, state } = await started();
    h.verify = async () => ({ outcome: "unavailable", reasons: ["not a git repository"], changedPaths: [], changedDigest: "" });
    await idle();
    expect(h.generateCalls).toEqual([]);
    const s = await state();
    expect(s?.status).toBe("paused");
    expect(s?.reason).toMatch(/not a git repository/);
    expect(h.posts.every((p) => !p.resume)).toBe(true);
  });

  it("a foreign built-in /goal blocks the router goal", async () => {
    const { h, idle, state } = await started();
    h.foreign = true;
    await idle();
    expect(h.verifyCalls).toEqual([]);
    const s = await state();
    expect(s?.status).toBe("blocked");
    expect(s?.reason).toBe("built-in /goal is active; `/goal clear`, then `/router-goal resume`");
    expect(h.posts.map((p) => p.resume)).toEqual([false]);
  });

  it("a second onIdle while a round is in flight starts no second round", async () => {
    const { h, idle } = await started();
    const gate = deferred<GoalVerifyResult>();
    const entered = deferred<void>();
    h.verify = () => {
      entered.resolve();
      return gate.promise;
    };
    const first = idle();
    await entered.promise;
    await idle();
    expect(h.verifyCalls).toHaveLength(1);
    gate.resolve(FAIL);
    await first;
    expect(h.verifyCalls).toHaveLength(1);
    expect(h.posts).toHaveLength(1);
  });

  it("M3: a pause aborts the round; after resume the next idle runs a new round while the old one posts nothing", async () => {
    const { h, loop, idle, state } = await started();
    const oldGate = deferred<GoalVerifyResult>();
    const entered = deferred<AbortSignal>();
    h.verify = (input) => {
      if (h.verifyCalls.length > 1) return Promise.resolve(FAIL);
      entered.resolve(input.signal);
      // A hard gate that does not honour the abort promptly: the old round is still running after the pause.
      return oldGate.promise;
    };
    const oldRound = idle();
    const oldSignal = await entered.promise;
    await loop.command(SID, "pause");
    expect(oldSignal.aborted).toBe(true);
    await loop.command(SID, "resume");
    await idle();
    expect(h.verifyCalls).toHaveLength(2);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.resume).toBe(true);
    expect(await state()).toMatchObject({ status: "active", rounds: 1 });
    // The old round finishes with a stale epoch: it saves and posts nothing.
    oldGate.resolve(FAIL);
    await oldRound;
    expect(h.posts).toHaveLength(1);
    expect(await state()).toMatchObject({ status: "active", rounds: 1 });
  });
});

describe("goal loop: dispose", () => {
  it("aborts the in-flight round; whatever the round finishes with is neither saved nor posted", async () => {
    const { h, loop, idle, state } = await started();
    const gate = deferred<GoalVerifyResult>();
    const entered = deferred<AbortSignal>();
    h.verify = (input) => {
      entered.resolve(input.signal);
      return gate.promise;
    };
    const round = idle();
    const signal = await entered.promise;
    expect(signal.aborted).toBe(false);
    loop.dispose();
    expect(signal.aborted).toBe(true);
    gate.resolve(FAIL);
    await round;
    expect(h.posts).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(await state()).toMatchObject({ status: "active", rounds: 0 });
  });

  it("aborts the grader call too, and a later idle, event or command does nothing", async () => {
    const { h, loop, idle, state } = await started();
    h.verify = async () => PASS;
    const entered = deferred<AbortSignal>();
    const reply = deferred<string>();
    h.generate = (input) => {
      entered.resolve(input.signal);
      return reply.promise;
    };
    const round = idle();
    const signal = await entered.promise;
    loop.dispose();
    expect(signal.aborted).toBe(true);
    reply.resolve('{"pass":true,"reasons":[]}');
    await round;
    expect(h.posts).toEqual([]);
    h.verifyCalls.length = 0;
    await idle();
    await loop.onEvent({ type: "session.execution.interrupted", sessionID: SID });
    await loop.onEvent({ type: "session.deleted", sessionID: SID });
    const answers = await Promise.all(["pause", "clear", "resume", "fresh objective", "status"].map((text) => loop.command(SID, text)));
    expect(answers.every((answer) => answer.prompt === undefined && /unloaded/i.test(answer.text))).toBe(true);
    expect(h.verifyCalls).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(h.data.has(KEY)).toBe(true);
    expect(await state()).toMatchObject({ status: "active", rounds: 0 });
  });

  it("is idempotent, and harmless without a round in flight", async () => {
    const { loop } = await started();
    loop.dispose();
    expect(() => loop.dispose()).not.toThrow();
  });
});

describe("goal loop: onEvent", () => {
  it("session.execution.interrupted aborts the in-flight round and pauses", async () => {
    const { h, loop, idle, state } = await started();
    const entered = deferred<AbortSignal>();
    h.verify = (input) => {
      entered.resolve(input.signal);
      return new Promise<GoalVerifyResult>((resolve) => {
        input.signal.addEventListener("abort", () => resolve(FAIL));
      });
    };
    const round = idle();
    const signal = await entered.promise;
    await loop.onEvent({ type: "session.execution.interrupted", sessionID: SID });
    expect(signal.aborted).toBe(true);
    await round;
    expect(h.posts).toEqual([]);
    expect(await state()).toMatchObject({ status: "paused", rounds: 0 });
  });

  it("session.execution.interrupted with no round in flight pauses an active goal", async () => {
    const { loop, state } = await started();
    await loop.onEvent({ type: "session.execution.interrupted", sessionID: SID });
    expect((await state())?.status).toBe("paused");
  });

  it("session.deleted removes the state", async () => {
    const { h, loop } = await started();
    await loop.onEvent({ type: "session.deleted", sessionID: SID });
    expect(h.data.has(KEY)).toBe(false);
  });

  it("other events change nothing", async () => {
    const { h, loop } = await started();
    await loop.onEvent({ type: "session.idle", sessionID: SID });
    expect(h.writes).toEqual([]);
  });
});

describe("goal loop: command", () => {
  it("start saves an active goal and returns a prompt that starts work", async () => {
    const { h, loop, state } = harness();
    const res = await loop.command(SID, "  make the test suite pass ");
    expect(res.prompt).toContain("make the test suite pass");
    expect(res.text).toContain("openai/gpt-5");
    const s = await state();
    expect(s).toMatchObject({ status: "active", objective: "make the test suite pass", baseRef: BASE, boot: "boot-1" });
    expect(h.writes).toEqual([`set ${KEY}`]);
  });

  it("start is refused on a child session", async () => {
    const { h, loop } = harness();
    const res = await loop.command("ses_child", "do it");
    expect(res.text).toMatch(/refused/i);
    expect(res.prompt).toBeUndefined();
    expect(h.writes).toEqual([]);
  });

  it("start is refused without an independent grader", async () => {
    const { h, loop } = harness();
    h.candidates = [CANDIDATES[0] as GraderCandidate];
    const res = await loop.command(SID, "do it");
    expect(res.text).toMatch(/refused/i);
    expect(res.text).toMatch(/independent grader/i);
    expect(res.prompt).toBeUndefined();
    expect(h.writes).toEqual([]);
  });

  it("start is refused while the built-in /goal is active: the foreign-goal reason, no prompt, nothing written", async () => {
    const { h, loop, state } = harness();
    h.foreign = true;
    const res = await loop.command(SID, "do it");
    expect(res.text).toBe(`Router goal refused: ${FOREIGN_GOAL_REASON}`);
    expect(res.prompt).toBeUndefined();
    expect(h.writes).toEqual([]);
    expect(await state()).toBeNull();
    // `/goal clear` (the probe now answers false): the same start goes through.
    h.foreign = false;
    expect((await loop.command(SID, "do it")).text).toMatch(/started/i);
  });

  it("a refused start leaves the goal that is running as it was, and the per-round check still blocks it", async () => {
    const { h, loop, idle, state } = await started();
    const before = await state();
    h.foreign = true;
    h.writes.length = 0;
    const res = await loop.command(SID, "another objective");
    expect(res.text).toContain(FOREIGN_GOAL_REASON);
    expect(res.prompt).toBeUndefined();
    expect(h.writes).toEqual([]);
    expect(await state()).toEqual(before);
    await idle();
    expect(h.verifyCalls).toEqual([]);
    expect((await state())?.status).toBe("blocked");
  });

  it("start asks the foreign-goal port after the child-session check, before the grader", async () => {
    const { h, loop } = harness();
    h.foreign = true;
    expect((await loop.command("ses_child", "do it")).text).toMatch(/child session/);
    h.candidates = [CANDIDATES[0] as GraderCandidate];
    expect((await loop.command(SID, "do it")).text).toContain(FOREIGN_GOAL_REASON);
  });

  it("pause and resume: resume sets the goal active and returns a continuing prompt", async () => {
    const { loop, state } = await started();
    expect((await loop.command(SID, "pause")).text).toMatch(/paused/i);
    expect((await state())?.status).toBe("paused");
    const res = await loop.command(SID, "resume");
    expect((await state())?.status).toBe("active");
    expect(res.prompt).toContain("make the test suite pass");
  });

  it("resume without a goal says so and returns no prompt", async () => {
    const { loop } = harness();
    const res = await loop.command(SID, "resume");
    expect(res.prompt).toBeUndefined();
    expect(res.text).toMatch(/no router goal/i);
  });

  it("clear removes the key", async () => {
    const { h, loop } = await started();
    await loop.command(SID, "clear");
    expect(h.data.has(KEY)).toBe(false);
  });

  it("status (empty or 'status') reports round, stalls, time, gate and grader", async () => {
    const { h, loop, idle } = await started();
    h.verify = async () => PASS;
    await idle();
    h.clock.now = T0 + 12 * MIN;
    const text = (await loop.command(SID, "")).text;
    expect(text).toBe((await loop.command(SID, "status")).text);
    const lines = text.split("\n");
    expect(lines[0]).toBe(`Router goal [active] round 1/${MAX_ROUNDS} · stalls 0/${MAX_STALLS} · 12m/120m`);
    expect(lines).toContain("Objective: make the test suite pass");
    expect(lines).toContain("Hard gate: pass");
    expect(lines).toContain("Grader openai/gpt-5 (medium): not done: README not updated");
    expect(lines[lines.length - 1]).toBe("Next: /router-goal pause | clear");
  });

  it("status without a goal says how to start one", async () => {
    const { loop } = harness();
    expect((await loop.command(SID, "status")).text).toMatch(/no router goal/i);
  });
});

describe("goal loop: token budget (session.step.ended usage)", () => {
  let seq = 0;
  const eventID = (): string => `evt-usage-${(seq += 1)}`;

  it("onUsage sums tokens and cost of the active goal into the stored state", async () => {
    const { h, loop, state } = await started();
    await loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: 1_000, cost: 0.01 });
    await loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: 500, cost: 0.02 });
    expect(await state()).toMatchObject({ tokens: 1_500, cost: 0.03 });
    expect(JSON.parse(h.data.get(KEY) as string)).toMatchObject({ tokens: 1_500 });
  });

  it("the same event id counts once, however many plugin instances deliver it", async () => {
    const { loop, state } = await started();
    const id = eventID();
    await loop.onUsage({ sessionID: SID, eventID: id, tokens: 700, cost: 0.1 });
    await loop.onUsage({ sessionID: SID, eventID: id, tokens: 700, cost: 0.1 });
    expect(await state()).toMatchObject({ tokens: 700, cost: 0.1 });
  });

  it("no goal, or a goal that is not active: nothing is written", async () => {
    const none = harness();
    await none.loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: 10, cost: 1 });
    expect(none.h.writes).toEqual([]);
    const { h, loop, state } = await started();
    await loop.command(SID, "pause");
    h.writes.length = 0;
    await loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: 10, cost: 1 });
    expect(h.writes).toEqual([]);
    expect(await state()).toMatchObject({ status: "paused", tokens: 0, cost: 0 });
  });

  it("a goal that reached the token cap is blocked by the next round, with the reason, and the gate does not run", async () => {
    const { h, loop, idle, state } = await started();
    await loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: MAX_GOAL_TOKENS, cost: 3.5 });
    expect(await state()).toMatchObject({ status: "active" });
    await idle();
    expect(h.verifyCalls).toEqual([]);
    const blocked = await state();
    expect(blocked).toMatchObject({ status: "blocked", tokens: MAX_GOAL_TOKENS, cost: 3.5 });
    expect(blocked?.reason).toMatch(/token cap reached/);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toMatchObject({ resume: false, text: expect.stringContaining("token cap reached") });
  });

  it("status shows the tokens used and the cost", async () => {
    const { loop } = await started();
    await loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: 12_345, cost: 0.0123 });
    const lines = (await loop.command(SID, "status")).text.split("\n");
    expect(lines).toContain("Usage: 12.3k/2000k tokens · $0.0123");
  });

  it("resume of a goal blocked at the token cap starts a new budget: tokens and cost back to zero", async () => {
    const { h, loop, idle, state } = await started();
    await loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: MAX_GOAL_TOKENS, cost: 3.5 });
    await idle();
    expect((await state())?.status).toBe("blocked");
    h.verify = async () => FAIL;
    await loop.command(SID, "resume");
    expect(await state()).toMatchObject({ status: "active", tokens: 0, cost: 0 });
    await idle();
    expect(h.verifyCalls).toHaveLength(1);
  });

  it("a usage step racing a pause does not undo the pause, and the pause keeps the usage", async () => {
    const { loop, state } = await started();
    await Promise.all([
      loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: 500, cost: 0.05 }),
      loop.command(SID, "pause"),
    ]);
    expect(await state()).toMatchObject({ status: "paused", tokens: 500, cost: 0.05 });
  });

  it("usage counted while a round runs survives the round's own save", async () => {
    const { h, loop, idle, state } = await started();
    h.verify = async () => {
      await loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: 700, cost: 0.07 });
      return FAIL;
    };
    await idle();
    expect(await state()).toMatchObject({ rounds: 1, tokens: 700, cost: 0.07 });
  });

  it("a disposed loop counts nothing", async () => {
    const { h, loop } = await started();
    loop.dispose();
    await loop.onUsage({ sessionID: SID, eventID: eventID(), tokens: 10, cost: 1 });
    expect(h.writes).toEqual([]);
  });
});

// OpenCode 2.4.6 (real host): an end notice posted with resume:false while the experimental.idle hook runs became one more model
// turn (the worker answered "Router goal complete after 2 rounds: …"). The loop therefore persists the end state inside the hook
// and posts the notice once the run ended (the host's terminal session.execution.* event of the session), when the session is idle.
describe("goal loop: the end notice is posted after the idle hook returned, once the run ended", () => {
  type Run = Awaited<ReturnType<typeof started>>;
  const reasons: ReadonlyArray<{ name: string; status: string; notice: RegExp; arrange: (run: Run) => Promise<void> }> = [
    {
      name: "complete", status: "complete", notice: /Router goal complete after 1 round: /,
      arrange: async ({ h }) => { h.verify = async () => PASS; h.generate = async () => '{"pass":true,"reasons":[]}'; },
    },
    {
      name: "stalled", status: "blocked", notice: /Router goal blocked: stalled/,
      arrange: async ({ idle }) => { for (let round = 0; round < MAX_STALLS; round++) await idle(); },
    },
    {
      name: "round cap (reached by this round)", status: "blocked", notice: /Router goal blocked: round cap reached/,
      arrange: async ({ h, state }) => { await h.store.save(SID, { ...(await state() as GoalState), rounds: MAX_ROUNDS - 1 }); },
    },
    {
      name: "round cap (already reached)", status: "blocked", notice: /Router goal blocked: round cap reached/,
      arrange: async ({ h, state }) => { await h.store.save(SID, { ...(await state() as GoalState), rounds: MAX_ROUNDS }); },
    },
    {
      name: "time cap", status: "blocked", notice: /Router goal blocked: time cap reached/,
      arrange: async ({ h }) => { h.clock.now = T0 + MAX_ACTIVE_MS; },
    },
    {
      name: "token cap", status: "blocked", notice: /Router goal blocked: token cap reached \(2000000\/2000000 tokens\)/,
      arrange: async ({ loop }) => { await loop.onUsage({ sessionID: SID, eventID: "evt-notice-cap", tokens: MAX_GOAL_TOKENS, cost: 1 }); },
    },
    {
      name: "built-in /goal active", status: "blocked", notice: /Router goal blocked: built-in \/goal is active/,
      arrange: async ({ h }) => { h.foreign = true; },
    },
    {
      name: "hard gate unavailable", status: "paused", notice: /Router goal paused: hard gate unavailable: not a git repository/,
      arrange: async ({ h }) => { h.verify = async () => ({ outcome: "unavailable", reasons: ["not a git repository"], changedPaths: [], changedDigest: "" }); },
    },
    {
      name: "grader failed", status: "paused", notice: /Router goal paused: grader .* failed: provider 529 overloaded/,
      arrange: async ({ h }) => { h.verify = async () => PASS; h.generate = async () => { throw new Error("provider 529 overloaded"); }; },
    },
    {
      name: "no grader model", status: "paused", notice: /Router goal paused: no independent grader model is available/,
      arrange: async ({ h }) => { h.verify = async () => PASS; h.candidates = []; },
    },
  ];

  for (const reason of reasons) {
    it(`${reason.name}: nothing is posted inside the hook (no turn), one resume:false notice after the run ended, none after that`, async () => {
      const run = await started();
      const { h, idleHook, runEnds, state } = run;
      await reason.arrange(run);
      const before = h.posts.length;
      h.turns.length = 0;
      await idleHook();
      // The end state is stored inside the hook; the notice is not posted yet, so the fake host starts no turn.
      expect((await state())?.status).toBe(reason.status);
      expect(h.turns).toEqual([]);
      expect(h.posts.slice(before)).toEqual([]);
      await runEnds();
      const posted = h.posts.slice(before);
      expect(posted).toHaveLength(1);
      expect(posted[0]?.resume).toBe(false);
      expect(posted[0]?.text).toMatch(reason.notice);
      expect(posted[0]?.metadata).toMatchObject({ omrGoal: { status: reason.status } });
      expect(posted[0]?.stored?.status).toBe(reason.status);
      expect(h.turns).toEqual([]);
      // Exactly once: another terminal event of the session, and the idle that follows, post nothing more.
      await runEnds();
      await runEnds("session.execution.failed");
      await runEnds("session.execution.interrupted");
      await idleHook();
      expect(h.posts.slice(before)).toHaveLength(1);
    });
  }

  it("a continuation (resume:true) is still posted inside the hook, at once", async () => {
    const { h, idleHook } = await started();
    await idleHook();
    expect(h.posts.map((p) => p.resume)).toEqual([true]);
    expect(h.turns).toEqual([]);
  });

  it("the terminal event of another session releases nothing", async () => {
    const { h, idleHook, loop } = await started();
    h.verify = async () => PASS;
    h.generate = async () => '{"pass":true,"reasons":[]}';
    await idleHook();
    await loop.onEvent({ type: "session.execution.succeeded", sessionID: "ses_other" });
    expect(h.posts).toEqual([]);
  });

  it("a goal restarted, resumed, cleared or deleted before the run ended gets no stale end notice", async () => {
    for (const interrupt of ["start", "resume", "clear", "deleted"] as const) {
      const { h, idleHook, runEnds, loop, state } = await started();
      h.verify = async () => PASS;
      h.generate = async () => '{"pass":true,"reasons":[]}';
      await idleHook();
      expect((await state())?.status).toBe("complete");
      h.posts.length = 0;
      if (interrupt === "start") await loop.command(SID, "a new objective");
      else if (interrupt === "resume") await loop.command(SID, "resume");
      else if (interrupt === "clear") await loop.command(SID, "clear");
      else await loop.onEvent({ type: "session.deleted", sessionID: SID });
      await runEnds();
      expect(h.posts, interrupt).toEqual([]);
    }
  });

  it("dispose drops the notice that waits for the run's end, and stops its fallback", async () => {
    vi.useFakeTimers();
    try {
      const { h, idleHook, runEnds, loop } = await started();
      h.verify = async () => PASS;
      h.generate = async () => '{"pass":true,"reasons":[]}';
      await idleHook();
      loop.dispose();
      await runEnds();
      await vi.advanceTimersByTimeAsync(GOAL_NOTICE_FALLBACK_MS * 2);
      expect(h.posts).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a host that sends no terminal event: the notice is posted once after the named, bounded fallback", async () => {
    vi.useFakeTimers();
    try {
      const { h, idleHook, runEnds } = await started();
      h.verify = async () => PASS;
      h.generate = async () => '{"pass":true,"reasons":[]}';
      await idleHook();
      await vi.advanceTimersByTimeAsync(GOAL_NOTICE_FALLBACK_MS - 1);
      expect(h.posts).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.posts.map((p) => p.resume)).toEqual([false]);
      expect(h.posts[0]?.text).toMatch(/Router goal complete/);
      await runEnds();
      await vi.advanceTimersByTimeAsync(GOAL_NOTICE_FALLBACK_MS * 2);
      expect(h.posts).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a terminal event that arrives BEFORE the hook returned releases nothing: the fallback posts the notice, once", async () => {
    vi.useFakeTimers();
    try {
      const { h, idleHook, runEnds } = await started();
      h.verify = async () => PASS;
      h.generate = async () => {
        await runEnds(); // the host ended the run while the round was still grading
        return '{"pass":true,"reasons":[]}';
      };
      await idleHook();
      expect(h.posts).toEqual([]);
      await vi.advanceTimersByTimeAsync(GOAL_NOTICE_FALLBACK_MS);
      expect(h.posts.map((p) => p.resume)).toEqual([false]);
      expect(h.turns).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a plugin copy unloaded with a notice pending posts it (bounded by the caller) before dispose; nothing is posted twice", async () => {
    const { h, idleHook, runEnds, loop } = await started();
    h.verify = async () => PASS;
    h.generate = async () => '{"pass":true,"reasons":[]}';
    await idleHook();
    expect(h.posts).toEqual([]);
    await loop.flushNotices();
    expect(h.posts.map((p) => p.resume)).toEqual([false]);
    expect(h.posts[0]?.text).toMatch(/Router goal complete/);
    await loop.flushNotices();
    await runEnds();
    loop.dispose();
    await loop.flushNotices();
    expect(h.posts).toHaveLength(1);
  });

  it("the notice leaves a trace: defer, the terminal event, the release and its outcome; a stale one says why", async () => {
    const { h, idleHook, runEnds } = await started();
    h.verify = async () => PASS;
    h.generate = async () => '{"pass":true,"reasons":[]}';
    await idleHook();
    expect(h.infos.filter((line) => line.includes("router goal notice"))).toEqual([expect.stringMatching(/deferred for session ses_root \(complete, round 1\)/)]);
    await runEnds();
    expect(h.infos.join("\n")).toMatch(/session\.execution\.succeeded for session ses_root; notice pending: true/);
    expect(h.infos.join("\n")).toMatch(/posting for session ses_root \(session\.execution\.succeeded\)/);
    expect(h.infos.join("\n")).toMatch(/posted for session ses_root \(session\.execution\.succeeded\)/);
  });

  it("a goal replaced before the release: the drop names its reason in the trace", async () => {
    const { h, idleHook, loop } = await started();
    h.verify = async () => PASS;
    h.generate = async () => '{"pass":true,"reasons":[]}';
    await idleHook();
    await loop.command(SID, "another objective");
    expect(h.infos.join("\n")).toMatch(/dropped for session ses_root \(complete\): a new goal started/);
  });

  it("a notice whose goal changed behind the loop's back is dropped as stale, with the stored state in the trace", async () => {
    const { h, idleHook, runEnds, state } = await started();
    h.verify = async () => PASS;
    h.generate = async () => '{"pass":true,"reasons":[]}';
    await idleHook();
    await h.store.save(SID, { ...(await state() as GoalState), status: "active", rounds: 0 });
    await runEnds();
    expect(h.posts).toEqual([]);
    expect(h.infos.join("\n")).toMatch(/stale for session ses_root \(session\.execution\.succeeded\): stored active, round 0/);
  });

  it("the run's end releases the notice before the fallback would, and cancels it", async () => {
    vi.useFakeTimers();
    try {
      const { h, idleHook, runEnds } = await started();
      h.verify = async () => PASS;
      h.generate = async () => '{"pass":true,"reasons":[]}';
      await idleHook();
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await runEnds();
      expect(h.posts).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
