import { describe, it, expect, vi } from "vitest";
import { Goal } from "@opencode/schema/goal";
import { builtinGoalRpc, createBuiltinGoalProbe } from "../../src/goal/builtin-goal";

const goalState = (status: string) => ({ id: "goal_1", objective: "o", status, rounds: 1, maxRounds: 30, boot: "b", updatedAt: 1 });

/** A host rpc whose `get` answers `answer` (or runs `get`); `calls` records the definitions and inputs it saw. */
function host(get: (input: { sessionID: string }, options?: { signal?: AbortSignal }) => Promise<unknown>) {
  const calls: Array<{ definition: unknown; input: unknown }> = [];
  const rpc = (definition: unknown) => ({
    get: (input: { sessionID: string }, options?: { signal?: AbortSignal }) => {
      calls.push({ definition, input });
      return get(input, options);
    },
  });
  return { rpc, calls };
}

describe("builtin /goal probe: the copied definition", () => {
  it("keeps the id, the method and the event set of the host's own definition (a drift pin)", () => {
    expect(builtinGoalRpc.id).toBe(Goal.Definition.id);
    expect(Object.keys(builtinGoalRpc.methods)).toEqual(Object.keys(Goal.Definition.methods));
    expect(Object.keys(builtinGoalRpc.methods.get.input.properties)).toEqual(["sessionID"]);
    const statuses = builtinGoalRpc.methods.get.output.anyOf[1].properties.status.enum;
    expect([...statuses]).toEqual([...Goal.Status.literals]);
  });
});

describe("builtin /goal probe: createBuiltinGoalProbe", () => {
  const warnings: string[] = [];
  const log = { warn: (message: string) => void warnings.push(message) };

  it("an active built-in goal is true; no goal, a paused or a complete one is false", async () => {
    for (const [answer, expected] of [[goalState("active"), true], [null, false], [goalState("paused"), false], [goalState("complete"), false]] as const) {
      const h = host(async () => answer);
      expect(await createBuiltinGoalProbe(h.rpc, log)("ses_1"), JSON.stringify(answer)).toBe(expected);
      expect(h.calls).toEqual([{ definition: builtinGoalRpc, input: { sessionID: "ses_1" } }]);
    }
  });

  it("no rpc domain: null, silently", async () => {
    warnings.length = 0;
    for (const rpc of [undefined, null, {}, "rpc"]) expect(await createBuiltinGoalProbe(rpc, log)("ses_1")).toBeNull();
    expect(warnings).toEqual([]);
  });

  it("a host that refuses the definition (rejects or throws): null, and one warning however often it is asked", async () => {
    warnings.length = 0;
    const rejecting = createBuiltinGoalProbe(host(async () => { throw new Error("unknown rpc: opencode.goal"); }).rpc, log);
    expect(await rejecting("ses_1")).toBeNull();
    expect(await rejecting("ses_2")).toBeNull();
    const throwing = createBuiltinGoalProbe(() => { throw new Error("rpc is not available"); }, log);
    expect(await throwing("ses_1")).toBeNull();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("unknown rpc: opencode.goal");
    expect(warnings[0]).toContain("using the messages it posts instead");
  });

  it("an answer that is not a goal state: null", async () => {
    warnings.length = 0;
    for (const answer of ["active", 7, [], { status: "running" }, {}]) {
      expect(await createBuiltinGoalProbe(host(async () => answer).rpc, log)("ses_1"), JSON.stringify(answer)).toBeNull();
    }
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("a host that never answers: null after the timeout", async () => {
    warnings.length = 0;
    const never = vi.fn((): Promise<unknown> => new Promise<unknown>(() => undefined));
    expect(await createBuiltinGoalProbe(host(never).rpc, log, 20)("ses_1")).toBeNull();
    expect(never).toHaveBeenCalledTimes(1);
    expect(warnings[0]).toContain("no answer within 20 ms");
  });

  it("a throwing log sink does not fail the probe: the console takes the warning", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const probe = createBuiltinGoalProbe(host(async () => { throw new Error("x"); }).rpc, { warn: () => { throw new Error("sink"); } });
      expect(await probe("ses_1")).toBeNull();
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining("could not be read through its rpc (x)"));
    } finally { consoleWarn.mockRestore(); }
  });
});
