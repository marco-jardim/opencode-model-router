/**
 * Endpoint health preflight on a RESUME (the case that used to abort): a tier subagent created
 * while its GPU box was up keeps that model pinned, so when the box goes away every resume of it
 * failed at the provider with `no route for model '<id>'`. The preflight now covers a resume too:
 * the child keeps its agent, and the turn carries the escalated tier's model instead.
 *
 * A fresh dispatch does the same (#319 item 1): it keeps the agent it asked for (its permissions and
 * prompt) and carries only the escalated tier's model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { Hooks } from "@opencode-ai/plugin";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createV2HealthResolverSource, registerV2Hooks, resetPinnedModelNotice } from "../../src/compat/v2-hooks";
import ModelRouterPlugin from "../../src/index";
import { invalidateConfigCache, overridePath } from "../../src/router/config";
import { rememberDispatch, resetDispatchRegistry } from "../../src/router/sessions";
import { acquireOutcomes, DEFAULT_OUTCOME_TUNING } from "../../src/routing/outcomes";
import { DECISIONS_FILE, makeKey } from "../../src/routing/outcomes/types";
import type { RouterPluginInput } from "../../src/compat/child-session";

const GROOT = "custom-gpu/groot-19b";
const DEEPSEEK = "opencode-go/deepseek-v4.1-flash";
/** A remote without a baseURL: never probed, so a tier on it is never down. */
const KIMI = "opencode-go/kimi-k3";
/** Every agent may start every subagent and use every tool, so `enforce` has startable candidates. */
const ALLOW_ALL = [{ action: "*", resource: "*", effect: "allow" }];

const cleanups: Array<() => Promise<void> | void> = [];
let home: string;
let id = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omr-health-resume-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  invalidateConfigCache();
  resetPinnedModelNotice(); // logged once per process: each test starts as a fresh process would
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  invalidateConfigCache();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** fast/medium on the gateway box, heavy on the always-up remote; health preflight on. */
const OVERRIDE = {
  activePreset: "local",
  presets: {
    local: {
      fast: { model: GROOT, costRatio: 1, steps: 30, readOnly: true },
      medium: { model: GROOT, costRatio: 1, steps: 50 },
      heavy: { model: DEEPSEEK, costRatio: 3, steps: 120 },
    },
  },
  healthCheck: { enabled: true, ttlMs: 45_000, timeoutMs: 1_500, probe: { heavy: false } },
};

/** The gateway answers /models without the box: the tier's model is gone, the endpoint is up. */
function gatewayWithoutGroot() {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: "some-other-model" }] }),
  } as unknown as Response)) as unknown as typeof fetch;
}

async function host(directory: string, fetchImpl: typeof fetch, override: Record<string, unknown> = OVERRIDE, permissions: readonly unknown[] = []) {
  mkdirSync(dirname(overridePath()), { recursive: true });
  writeFileSync(overridePath(), JSON.stringify(override));
  invalidateConfigCache();
  vi.stubGlobal("fetch", fetchImpl);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const info = (sessionID: string) => (sessionID === "root"
    ? { id: sessionID, agent: "build", location: { directory } }
    : { id: sessionID, parentID: "root", agent: "medium", location: { directory } });
  const toolHooks: Record<string, (event: any) => Promise<void>> = {};
  const none = () => ({ dispose: vi.fn(async () => {}) });
  const agents: Record<string, any> = {
    build: { id: "build", mode: "primary", permissions, request: { settings: {}, headers: {}, body: {} } },
    fast: { id: "fast", mode: "subagent", model: { providerID: "custom-gpu", id: "groot-19b" }, permissions, request: { settings: {}, headers: {}, body: {} } },
    medium: { id: "medium", mode: "subagent", model: { providerID: "custom-gpu", id: "groot-19b" }, permissions, request: { settings: {}, headers: {}, body: {} } },
    heavy: { id: "heavy", mode: "subagent", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" }, permissions, request: { settings: {}, headers: {}, body: {} } },
  };
  const ctx = {
    location: { directory, project: { directory } },
    agent: {
      reload: vi.fn(async () => {}),
      list: vi.fn(async () => ({ data: Object.values(agents) })),
      transform: vi.fn(async (cb: any) => {
        cb({ update: (name: string, apply: (agent: any) => void) => { agents[name] ??= { id: name, mode: "primary", permissions: [], request: {} }; apply(agents[name]); } });
        return none();
      }),
    },
    command: { reload: vi.fn(async () => {}), transform: vi.fn(async () => none()) },
    tool: { transform: vi.fn(async () => none()), hook: vi.fn(async (name: string, cb: any) => { toolHooks[name] = cb; return none(); }) },
    provider: {
      list: vi.fn(async () => ({
        data: [
          { id: "custom-gpu", settings: { baseURL: "https://gw.example/v1", apiKey: "k" } },
          { id: "gpu-b", settings: { baseURL: "https://gpu-b.example/v1", apiKey: "k" } }, // a second box, unused unless a tier names it
          { id: "opencode-go", settings: {} }, // no baseURL ⇒ never probed
        ],
      })),
    },
    session: {
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => info(sessionID)),
      update: vi.fn(async () => {}),
      context: vi.fn(async () => [] as unknown[]),
      prompt: vi.fn(async () => {}), synthetic: vi.fn(async () => {}),
      hook: vi.fn(async () => none()),
    },
    permission: { hook: vi.fn(async () => none()) },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      yield* [] as never[];
    } },
  };
  const client = { session: { get: async ({ path }: { path: { id: string } }) => ({ data: info(path.id) }) } };
  // As src/v2.ts wires it: one health resolver source over this context, for the grader (plugin input) and the dispatch (adapter).
  const healthResolver = createV2HealthResolverSource(ctx as unknown as Context);
  const hooks = await ModelRouterPlugin({ directory, worktree: directory, client, routerHost: "v2", routerHealthResolver: healthResolver } as unknown as RouterPluginInput);
  cleanups.push(await registerV2Hooks(ctx as unknown as Context, hooks as Hooks, undefined, { healthResolver }));
  // `event.input` is reassigned by the adapter (nativeArgs), so the call's outcome is read from the event.
  return async (input: Record<string, unknown>) => {
    const event: Record<string, unknown> = { sessionID: "root", agent: "build", messageID: "m", id: `t${++id}`, tool: "subagent", input };
    await toolHooks["execute.before"](event);
    return event.input as Record<string, unknown>;
  };
}

describe("health preflight — a resume runs on the escalated tier's model", () => {
  it("pinned tier model gone: the resumed turn carries the heavy model, the child keeps its agent", async () => {
    const call = await host(home, gatewayWithoutGroot());
    const input = await call({ agent: "medium", prompt: "continue and finish", sessionID: "child-1" });
    expect(input.model).toBe(DEEPSEEK);
    expect(input.agent).toBe("medium");
    expect(input.sessionID).toBe("child-1");
  });

  it("the escalation outranks the model a resume in `enforce` restores from the child's record", async () => {
    // The child was dispatched as @fast and runs as @medium on the box: A30 sends a resume back to where it runs.
    resetDispatchRegistry();
    rememberDispatch("child-1", {
      facts: { class: "ui", risk: "low", scope: "single", needs: [], confidence: 0.5, source: "test" },
      agent: "medium", model: GROOT, picked: "fast", parentSessionID: "root",
    });
    const call = await host(home, gatewayWithoutGroot(), { ...OVERRIDE, routing: { engine: "enforce" } });
    const input = await call({ agent: "fast", prompt: "continue and finish", sessionID: "child-1" });
    expect(input.model).toBe(DEEPSEEK);
    resetDispatchRegistry();
  });

  it("a fresh dispatch escalated from @fast keeps @fast and carries the escalated tier's model, as a resume does (#319 item 1)", async () => {
    const call = await host(home, gatewayWithoutGroot());
    const input = await call({ agent: "fast", prompt: "do the thing", description: "task" });
    expect(input.agent).toBe("fast"); // the read-only agent the caller asked for, never @heavy's permissions and prompt
    expect(input.model).toBe(DEEPSEEK);
    expect(input.sessionID).toBeUndefined();
  });

  it("an enforced fresh dispatch escalated from @fast keeps @fast and the escalated model (#319 item 1)", async () => {
    const call = await host(home, gatewayWithoutGroot(), { ...OVERRIDE, routing: { engine: "enforce" } });
    const input = await call({ agent: "fast", prompt: "do the thing", description: "task" });
    expect(input.agent).toBe("fast");
    expect(input.model).toBe(DEEPSEEK);
  });

  it("the escalated tier's variant travels with its model, on a fresh dispatch as on a resume (#319 item 1)", async () => {
    const withVariant = {
      ...OVERRIDE,
      presets: { local: { ...OVERRIDE.presets.local, heavy: { ...OVERRIDE.presets.local.heavy, variant: "high" } } },
    };
    const call = await host(home, gatewayWithoutGroot(), withVariant);
    const fresh = await call({ agent: "fast", prompt: "do the thing", description: "task" });
    expect(fresh.agent).toBe("fast");
    expect(fresh.model).toBe(`${DEEPSEEK}#high`);
    const resumed = await call({ agent: "medium", prompt: "continue and finish", sessionID: "child-3" });
    expect(resumed.agent).toBe("medium");
    expect(resumed.model).toBe(`${DEEPSEEK}#high`);
  });

  it("a fresh dispatch with an explicit model skips the preflight: the pin wins, nothing is probed", async () => {
    const probe = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "some-other-model" }] }),
    } as unknown as Response));
    const call = await host(home, probe as unknown as typeof fetch);
    const input = await call({ agent: "fast", prompt: "do the thing", description: "task", model: GROOT });
    expect(input.model).toBe(GROOT); // the pin survives; routing must not delete it
    expect(input.agent).toBe("fast"); // no escalation happened
    expect(probe).not.toHaveBeenCalled();
  });

  it("a healthy endpoint leaves the resume alone", async () => {
    const healthy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "groot-19b" }] }),
    } as unknown as Response)) as unknown as typeof fetch;
    const call = await host(home, healthy);
    const input = await call({ agent: "medium", prompt: "continue", sessionID: "child-2" });
    expect(input.model).toBeUndefined();
    expect(input.agent).toBe("medium");
  });

  it("the caller-pinned model is logged once per process, secret-scrubbed, its control characters escaped and its length clipped", async () => {
    const call = await host(home, gatewayWithoutGroot());
    // The token (a value of test/unit/scrub.test.ts) sits well inside the clip, so only the scrubber can keep it out of the log.
    const token = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWX";
    const pinned = `${GROOT}#${token}\u001b[31m\nFORGED LOG LINE ${"x".repeat(500)}`;
    await call({ agent: "fast", prompt: "do the thing", description: "task", model: pinned });
    await call({ agent: "fast", prompt: "do the other thing", description: "task", model: pinned });
    const lines = vi.mocked(console.warn).mock.calls.map(([line]) => String(line)).filter((line) => line.includes("the caller pinned"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(token);
    expect(lines[0]).toContain("REDACTED");
    expect(lines[0]).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(lines[0]!.length).toBeLessThan(300);
  });

  it("a preset that lists its tiers out of order still escalates up the cost order: @fast → @medium, not by key order", async () => {
    // Keys: medium, fast, heavy. By key order @fast's next tier would be @heavy; by cost it is @medium (live: unprobed remote).
    const call = await host(home, gatewayWithoutGroot(), {
      ...OVERRIDE,
      presets: { local: {
        medium: { model: KIMI, costRatio: 3, steps: 50 },
        fast: { model: GROOT, costRatio: 1, steps: 30, readOnly: true },
        heavy: { model: DEEPSEEK, costRatio: 9, steps: 120 },
      } },
    });
    const input = await call({ agent: "fast", prompt: "do the thing", description: "task" });
    expect(input.agent).toBe("fast");
    expect(input.model).toBe(KIMI);
  });

  it("a config reload that turns @fast's probe off is honoured by the next dispatch (#319 item 2)", async () => {
    const call = await host(home, gatewayWithoutGroot());
    const before = await call({ agent: "fast", prompt: "do the thing", description: "task" });
    expect(before.model).toBe(DEEPSEEK);
    writeFileSync(overridePath(), JSON.stringify({ ...OVERRIDE, healthCheck: { ...OVERRIDE.healthCheck, probe: { fast: false, heavy: false } } }));
    invalidateConfigCache();
    const after = await call({ agent: "fast", prompt: "do the thing", description: "task" });
    expect(after.agent).toBe("fast");
    expect(after.model).toBeUndefined(); // never probed ⇒ never escalated
  });
});

/** The gateway lists the box's model: every tier on it is up. */
function gatewayWithGroot() {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: "groot-19b" }] }),
  } as unknown as Response)) as unknown as typeof fetch;
}

/** A routed implementation task: the route line gives the engine a trusted class to read evidence under. */
const ROUTED = "[route class=implement risk=low scope=single]\nchange the parser in src/parser.ts";

/** `enforce` over `tiers`, its decision rows written to `outcomes`; health preflight on, by default with @heavy never probed. */
function enforced(
  outcomes: string,
  tiers: Record<string, unknown>,
  floorTier?: string,
  probe: Record<string, boolean> = { heavy: false },
): Record<string, unknown> {
  return {
    activePreset: "local",
    presets: { local: tiers },
    healthCheck: { enabled: true, ttlMs: 45_000, timeoutMs: 1_500, probe },
    routing: { engine: "enforce", outcomes: { path: outcomes } },
    ...(floorTier === undefined ? {} : { enforcement: { escalate: { floorTier } } }),
  };
}

/** The box's gateway lists `ids` (never the box's groot); `gpu-b` answers HTTP `gpuB` when given, else the same list. */
function gateways(ids: readonly string[], gpuB?: number) {
  return vi.fn(async (url: string | URL) => (gpuB !== undefined && String(url).startsWith("https://gpu-b.example/")
    ? { ok: false, status: gpuB, json: async () => ({}) }
    : { ok: true, status: 200, json: async () => ({ data: ids.map((id) => ({ id })) }) }) as unknown as Response) as unknown as typeof fetch;
}

/** @fast on the box (gone), @medium on an unprobed remote (the walk stops there), @heavy on `heavy` with a variant. */
const liftTiers = (heavy: string) => ({
  fast: { model: GROOT, costRatio: 1, steps: 30, readOnly: true },
  medium: { model: KIMI, costRatio: 3, steps: 50 },
  heavy: { model: heavy, variant: "high", costRatio: 9, steps: 120 },
});

/** The decision rows the engine wrote to `dir`, flushed through the process-wide outcomes bundle of that directory. */
async function decisionRows(dir: string): Promise<Array<Record<string, unknown>>> {
  const bundle = acquireOutcomes({ dir, tuning: DEFAULT_OUTCOME_TUNING, logger: { warn: () => undefined } });
  try {
    await bundle.ready;
    await bundle.flusher.flushNow();
  } finally {
    await bundle.release();
  }
  const file = join(dir, DECISIONS_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.kind === "decision");
}

/**
 * @fast on KIMI, @medium on the box, @heavy on DEEPSEEK: the ladder the evidence below is about. @fast may edit here (it is
 * read-only by default), so it covers an implement task's `edit` need and is eligible.
 */
const EVIDENCE_TIERS = {
  fast: { model: KIMI, costRatio: 1, steps: 30, readOnly: false },
  medium: { model: GROOT, costRatio: 3, steps: 50 },
  heavy: { model: DEEPSEEK, costRatio: 9, steps: 120 },
};

/** 10 passes and 2 failures of @fast on implement work: enough for `enforce` to move an @medium pick down to @fast. */
async function seedFastEvidence(outcomes: string): Promise<void> {
  const bundle = acquireOutcomes({ dir: outcomes, tuning: DEFAULT_OUTCOME_TUNING, logger: { warn: () => undefined } });
  cleanups.push(() => bundle.release());
  await bundle.ready;
  const key = makeKey("implement", { origin: "router", id: "fast" }, "opencode-go", "kimi-k3", "default");
  for (let i = 0; i < 10; i++) bundle.store.recordVerdict(key, "pass", { attemptID: `${key}:p${i}`, step: "dispatch" });
  for (let i = 0; i < 2; i++) bundle.store.recordVerdict(key, "fail", { attemptID: `${key}:f${i}`, step: "dispatch" });
}

describe("health preflight under `enforce`: after route() only the model is re-asserted, and only when the model the dispatch carries is down (#319 item 3)", () => {
  it("a floorTier lift whose model is up is kept: the engine's agent, model and variant (the variant is not part of the probed id)", async () => {
    const outcomes = join(home, "outcomes");
    // @heavy on the box too, and the box lists its model: the lift lands on a live model.
    const call = await host(home, gateways(["qwen-72b"]), enforced(outcomes, liftTiers("custom-gpu/qwen-72b"), "heavy", {}), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("heavy");
    expect(input.model).toBe("custom-gpu/qwen-72b#high");
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/^lift:floor: /);
    expect(String(row?.reason)).toMatch(/; health: @fast's endpoint is down \(escalated to @medium\); @heavy's endpoint is not down for custom-gpu\/qwen-72b#high, so the engine's dispatch is kept$/);
  });

  it("a floorTier lift onto a tier below the health-resolved one, on the dead box: the lifted agent stays, the escalated model is carried, and the row says why", async () => {
    const outcomes = join(home, "outcomes");
    // @fast and @medium both on the box (gone) ⇒ escalated to @heavy; the floor lifts @fast to @medium, back onto the box.
    const call = await host(home, gatewayWithoutGroot(), enforced(outcomes, OVERRIDE.presets.local, "medium"), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("medium"); // the floor's agent: the preflight never writes the agent
    expect(input.model).toBe(DEEPSEEK);
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/^lift:floor: dispatch lifted from @fast to @medium/); // the engine really moved it down
    expect(String(row?.reason)).toMatch(/; health: @fast's endpoint is down \(escalated to @heavy\); @medium's endpoint is down for custom-gpu\/groot-19b, so @heavy's model opencode-go\/deepseek-v4\.1-flash is re-asserted$/);
  });

  it("a floorTier lift ABOVE the health-resolved tier onto the same dead box: the lifted agent stays, the health-resolved tier's model is carried", async () => {
    const outcomes = join(home, "outcomes");
    // @fast and @heavy on the box (neither listed), @medium remote: health stops at @medium, the floor lifts to @heavy on the box.
    const call = await host(home, gatewayWithoutGroot(), enforced(outcomes, liftTiers("custom-gpu/llama-70b"), "heavy", {}), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("heavy");
    expect(input.model).toBe(KIMI);
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/^lift:floor: /);
    expect(String(row?.reason)).toMatch(/; health: @fast's endpoint is down \(escalated to @medium\); @heavy's endpoint is down for custom-gpu\/llama-70b#high, so @medium's model opencode-go\/kimi-k3 is re-asserted$/);
  });

  it("a floorTier lift onto a `probe: false` tier is kept, even on the dead box: that tier is never probed", async () => {
    const outcomes = join(home, "outcomes");
    const call = await host(home, gatewayWithoutGroot(), enforced(outcomes, liftTiers("custom-gpu/llama-70b"), "heavy", { heavy: false }), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("heavy");
    expect(input.model).toBe("custom-gpu/llama-70b#high");
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/; health: @fast's endpoint is down \(escalated to @medium\); @heavy's endpoint is not down for custom-gpu\/llama-70b#high, so the engine's dispatch is kept$/);
  });

  it("a floorTier lift onto a tier whose probe is unknown (HTTP 401) is kept: unknown is not down", async () => {
    const outcomes = join(home, "outcomes");
    const call = await host(home, gateways(["some-other-model"], 401), enforced(outcomes, liftTiers("gpu-b/llama-70b"), "heavy", {}), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("heavy");
    expect(input.model).toBe("gpu-b/llama-70b#high");
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/; health: @fast's endpoint is down \(escalated to @medium\); @heavy's endpoint is not down for gpu-b\/llama-70b#high, so the engine's dispatch is kept$/);
  });

  /** A resume naming @fast of a child that runs @medium on `model`, with an escalate ladder that skips @medium. */
  it("a resume `enforce` sends to a child that already runs the escalated model: nothing to re-assert, no second probe, the engine's variant kept", async () => {
    // @fast and @medium on the box (gone); @heavy, never probed, on another model of the box: the walk resolves @heavy. The
    // child runs @medium on @heavy's model with its own variant, so `enforce` sends the resume there (A30): only the agent moved.
    resetDispatchRegistry();
    rememberDispatch("child-7", {
      facts: { class: "implement", risk: "low", scope: "single", needs: [], confidence: 0.5, source: "test" },
      agent: "medium", model: "custom-gpu/llama-70b", variant: "high", picked: "fast", parentSessionID: "root",
    });
    const outcomes = join(home, "outcomes");
    const fetchImpl = gatewayWithoutGroot();
    const call = await host(home, fetchImpl, enforced(outcomes, {
      ...OVERRIDE.presets.local, heavy: { model: "custom-gpu/llama-70b", costRatio: 3, steps: 120 },
    }), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, sessionID: "child-7" });
    const row = (await decisionRows(outcomes)).at(-1);
    resetDispatchRegistry();
    expect(input.agent).toBe("medium");
    expect(input.model).toBe("custom-gpu/llama-70b#high");
    expect(String(row?.reason)).toMatch(/^kept:resume:running: /);
    expect(String(row?.reason)).toMatch(/; health: @fast's endpoint is down \(escalated to @heavy\); @medium already carries @heavy's model \(custom-gpu\/llama-70b#high\), so the engine's dispatch is kept$/);
    expect(fetchImpl).toHaveBeenCalledOnce(); // the walk's probe of groot; llama-70b is never probed
  });

  async function resumeOffEscalateLadder(model: string) {
    resetDispatchRegistry();
    rememberDispatch("child-9", {
      facts: { class: "implement", risk: "low", scope: "single", needs: [], confidence: 0.5, source: "test" },
      agent: "medium", model, picked: "fast", parentSessionID: "root",
    });
    const outcomes = join(home, "outcomes");
    const call = await host(home, gatewayWithoutGroot(), {
      ...enforced(outcomes, { ...liftTiers(DEEPSEEK), heavy: { model: DEEPSEEK, costRatio: 9, steps: 120 } }),
      enforcement: { escalate: { ladder: ["fast", "heavy"] } },
    }, ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, sessionID: "child-9" });
    const row = (await decisionRows(outcomes)).at(-1);
    resetDispatchRegistry();
    return { input, reason: String(row?.reason) };
  }

  it("a resume `enforce` sends to a child agent off the escalate ladder, on a model that is not down, keeps the engine's dispatch", async () => {
    // The child runs @medium on an unprobed remote: not down, so the escalate ladder's opinion of @medium does not matter.
    const { input, reason } = await resumeOffEscalateLadder("opencode-go/glm-5");
    expect(input.agent).toBe("medium"); // A30: sent to where the child runs
    expect(input.model).toBe("opencode-go/glm-5");
    expect(reason).toMatch(/^kept:resume:running: /);
    expect(reason).toMatch(/; health: @fast's endpoint is down \(escalated to @medium\); @medium's endpoint is not down for opencode-go\/glm-5, so the engine's dispatch is kept$/);
  });

  it("a resume `enforce` sends to a child agent off the escalate ladder, on a model that IS down, gets the escalated model re-asserted", async () => {
    // The child runs @medium on the dead box (its model absent from the gateway's list).
    const { input, reason } = await resumeOffEscalateLadder("custom-gpu/glm-5");
    expect(input.agent).toBe("medium");
    expect(input.model).toBe(KIMI);
    expect(reason).toMatch(/^kept:resume:running: /);
    expect(reason).toMatch(/; health: @fast's endpoint is down \(escalated to @medium\); @medium's endpoint is down for custom-gpu\/glm-5, so @medium's model opencode-go\/kimi-k3 is re-asserted$/);
  });

  it("a resume that `enforce` sends back to the child's agent on the box gets the escalated model re-asserted, and the row says why", async () => {
    resetDispatchRegistry();
    rememberDispatch("child-1", {
      facts: { class: "implement", risk: "low", scope: "single", needs: [], confidence: 0.5, source: "test" },
      agent: "medium", model: GROOT, picked: "fast", parentSessionID: "root",
    });
    const outcomes = join(home, "outcomes");
    const call = await host(home, gatewayWithoutGroot(), enforced(outcomes, OVERRIDE.presets.local), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, sessionID: "child-1" });
    expect(input.agent).toBe("medium"); // A30: sent to where the child runs
    expect(input.model).toBe(DEEPSEEK);
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/^kept:resume:running: /);
    expect(String(row?.reason)).toMatch(/; health: @fast's endpoint is down \(escalated to @heavy\); @medium's endpoint is down for custom-gpu\/groot-19b, so @heavy's model opencode-go\/deepseek-v4\.1-flash is re-asserted$/);
    resetDispatchRegistry();
  });

  it("control: with the box up, the seeded evidence really switches an @medium pick down to @fast", async () => {
    const outcomes = join(home, "outcomes");
    await seedFastEvidence(outcomes);
    const call = await host(home, gatewayWithGroot(), enforced(outcomes, EVIDENCE_TIERS), ALLOW_ALL);
    const input = await call({ agent: "medium", prompt: ROUTED, description: "task" });
    const row = (await decisionRows(outcomes)).at(-1);
    expect(row?.switched, `${String(row?.reason)} ${JSON.stringify(row?.facts)}`).toBe(true);
    expect(input.agent).toBe("fast");
    expect(input.model).toBe(KIMI);
  });

  it("with the same evidence and the box down, `enforce` does not move the escalated @medium dispatch: it keeps the escalated model and its row notes health", async () => {
    const outcomes = join(home, "outcomes");
    await seedFastEvidence(outcomes);
    const call = await host(home, gatewayWithoutGroot(), enforced(outcomes, EVIDENCE_TIERS), ALLOW_ALL);
    const input = await call({ agent: "medium", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("medium");
    // @medium on @heavy's model is no rung of the engine's ladder, so the evidence cannot move it: no switch, no re-assert.
    expect(input.model).toBe(DEEPSEEK);
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/^kept:chosen-not-candidate: /);
    expect(String(row?.reason)).toMatch(/; health: @medium's endpoint is down \(escalated to @heavy\); the dispatch carries @heavy's model opencode-go\/deepseek-v4\.1-flash$/);
  });
});
