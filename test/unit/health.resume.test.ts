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
import { registerV2Hooks } from "../../src/compat/v2-hooks";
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
  const hooks = await ModelRouterPlugin({ directory, worktree: directory, client, routerHost: "v2" } as unknown as RouterPluginInput);
  cleanups.push(await registerV2Hooks(ctx as unknown as Context, hooks as Hooks));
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

/** `enforce` over `tiers`, its decision rows written to `outcomes`; health preflight on, @heavy never probed. */
function enforced(outcomes: string, tiers: Record<string, unknown>, floorTier?: string): Record<string, unknown> {
  return {
    activePreset: "local",
    presets: { local: tiers },
    healthCheck: { enabled: true, ttlMs: 45_000, timeoutMs: 1_500, probe: { heavy: false } },
    routing: { engine: "enforce", outcomes: { path: outcomes } },
    ...(floorTier === undefined ? {} : { enforcement: { escalate: { floorTier } } }),
  };
}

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

describe("health preflight under `enforce`: the re-assert after route() only undoes a move below the health-resolved tier (#319 item 3)", () => {
  it("a floorTier lift above the health-resolved tier is not undone: the engine's agent, model and variant are kept", async () => {
    const outcomes = join(home, "outcomes");
    // @fast on the box (gone); @medium on an unprobed remote, so the walk stops there; @heavy on another remote, with a variant.
    const call = await host(home, gatewayWithoutGroot(), enforced(outcomes, {
      fast: { model: GROOT, costRatio: 1, steps: 30, readOnly: true },
      medium: { model: KIMI, costRatio: 3, steps: 50 },
      heavy: { model: DEEPSEEK, variant: "high", costRatio: 9, steps: 120 },
    }, "heavy"), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("heavy");
    expect(input.model).toBe(`${DEEPSEEK}#high`);
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/^lift:floor: /);
  });

  it("a floorTier lift below the health-resolved tier is undone: the requested agent and the escalated model are re-asserted, and the row says why", async () => {
    const outcomes = join(home, "outcomes");
    // @fast and @medium both on the box (gone) ⇒ escalated to @heavy; the floor lifts @fast to @medium, back onto the box.
    const call = await host(home, gatewayWithoutGroot(), enforced(outcomes, OVERRIDE.presets.local, "medium"), ALLOW_ALL);
    const input = await call({ agent: "fast", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("fast");
    expect(input.model).toBe(DEEPSEEK);
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/^lift:floor: dispatch lifted from @fast to @medium/); // the engine really moved it down
    expect(String(row?.reason)).toMatch(/health: .*@medium ranks below @heavy/);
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
    expect(String(row?.reason)).toMatch(/health: .*@medium ranks below @heavy/);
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

  it("with the same evidence and the box down, the escalated @medium dispatch stays on the escalated model and its row notes health", async () => {
    const outcomes = join(home, "outcomes");
    await seedFastEvidence(outcomes);
    const call = await host(home, gatewayWithoutGroot(), enforced(outcomes, EVIDENCE_TIERS), ALLOW_ALL);
    const input = await call({ agent: "medium", prompt: ROUTED, description: "task" });
    expect(input.agent).toBe("medium");
    expect(input.model).toBe(DEEPSEEK); // never back onto the box, never down to @fast
    const row = (await decisionRows(outcomes)).at(-1);
    expect(String(row?.reason)).toMatch(/health: @medium's endpoint is down/);
  });
});
