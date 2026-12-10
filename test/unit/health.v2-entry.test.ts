/**
 * #319 item 2: the grader's endpoint health preflight on OpenCode v2, through the REAL v2 entry (`src/v2.ts`). One resolver
 * source per activation, created from the v2 context's provider listing, serves the dispatch preflight (the adapter) and the
 * grader preflight (the verification wiring). Nothing is injected into the wiring: the host's native `subagent` tool records
 * the model each child is dispatched on, and the stubbed `fetch` counts the `/models` probes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Plugin } from "@opencode/plugin";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import v2Plugin from "../../src/v2";
import { V2_GRADER_AGENT } from "../../src/compat/v2-client";
import { invalidateConfigCache, overridePath } from "../../src/router/config";

const GROOT = "custom-gpu/groot-19b";
const DEEPSEEK = "opencode-go/deepseek-v4.1-flash";
const ACCEPTANCE = "[acceptance]\ncriteria: the explanation is correct\n[/acceptance]";

let home: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omr-health-v2-entry-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MODEL_ROUTER_VERIFIED_DELEGATE", "1");
  vi.stubEnv("MODEL_ROUTER_ENFORCE", "off");
  invalidateConfigCache();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  invalidateConfigCache();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** @fast and @medium on the box, @heavy on a remote without a baseURL (never probed, so never down). */
function configure(healthCheck: Record<string, unknown> | undefined): void {
  mkdirSync(dirname(overridePath()), { recursive: true });
  writeFileSync(overridePath(), JSON.stringify({
    activePreset: "local",
    presets: { local: {
      fast: { model: GROOT, costRatio: 1, steps: 30 },
      medium: { model: GROOT, costRatio: 3, steps: 50 },
      heavy: { model: DEEPSEEK, costRatio: 9, steps: 120 },
    } },
    ...(healthCheck === undefined ? {} : { healthCheck }),
  }));
  invalidateConfigCache();
}

/** The box's gateway: up, but its catalog no longer lists groot. */
function gatewayWithoutGroot() {
  return vi.fn(async (_url: string | URL) => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: "some-other-model" }] }),
  } as unknown as Response));
}

/** `src/v2.ts` over a fake v2 context: the tools and tool hooks it registers, and what the native `subagent` tool received. */
async function boot(fetchImpl: ReturnType<typeof gatewayWithoutGroot>) {
  vi.stubGlobal("fetch", fetchImpl);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const tools: Record<string, any> = {};
  const toolHooks: Record<string, (event: any) => Promise<void>> = {};
  const graderModels: unknown[] = [];
  let sequence = 0;
  const execute = vi.fn(async (input: Record<string, unknown>, native: { progress(metadata: unknown): Promise<void> }) => {
    const sessionID = `child-${++sequence}`;
    await native.progress({ sessionID, status: "running" });
    const grader = input.agent === V2_GRADER_AGENT;
    if (grader) graderModels.push(input.model);
    return { output: { sessionID, status: "completed", output: grader ? '{"pass":true,"reasons":[]}' : "The implementation satisfies the request." } };
  });
  const registration = () => ({ dispose: vi.fn(async () => {}) });
  const request = { settings: {}, headers: {}, body: {} };
  const agents: Record<string, any> = {
    build: { id: "build", mode: "primary", permissions: [], request },
    fast: { id: "fast", mode: "subagent", model: { providerID: "custom-gpu", id: "groot-19b" }, permissions: [], request },
    medium: { id: "medium", mode: "subagent", model: { providerID: "custom-gpu", id: "groot-19b" }, permissions: [], request },
    heavy: { id: "heavy", mode: "subagent", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" }, permissions: [], request },
  };
  const info = (sessionID: string) => (sessionID === "root"
    ? { id: sessionID, agent: "build", location: { directory: home } }
    : { id: sessionID, parentID: "root", agent: "fast", location: { directory: home } });
  const providerList = vi.fn(async (_input?: unknown) => ({
    data: [
      { id: "custom-gpu", settings: { baseURL: "https://gw.example/v1", apiKey: "k" } },
      { id: "opencode-go", settings: {} },
    ],
  }));
  const ctx = {
    location: { directory: home, project: { directory: home } },
    agent: {
      reload: vi.fn(async () => {}),
      list: vi.fn(async (_input?: unknown) => ({ data: Object.values(agents) })),
      transform: vi.fn(async (cb: any) => {
        cb({ update: (name: string, apply: (agent: any) => void) => { agents[name] ??= { id: name, mode: "primary", permissions: [], request }; apply(agents[name]); } });
        return registration();
      }),
    },
    command: { list: vi.fn(async () => ({ data: [] })), reload: vi.fn(async () => {}), transform: vi.fn(async (cb: any) => { cb({ add: () => {} }); return registration(); }) },
    tool: {
      transform: vi.fn(async (cb: any) => { cb({ add: (definition: any) => { tools[definition.name] = definition; }, update: () => {} }); return registration(); }),
      hook: vi.fn(async (name: string, cb: any) => { toolHooks[name] = cb; return registration(); }),
      list: vi.fn(async () => [{ id: "subagent", execute }]),
    },
    model: { list: vi.fn(async () => ({ data: [] })) },
    provider: { list: providerList },
    session: {
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => info(sessionID)),
      update: vi.fn(async () => {}),
      context: vi.fn(async () => [] as unknown[]),
      prompt: vi.fn(async () => {}),
      synthetic: vi.fn(async () => {}),
      hook: vi.fn(async () => registration()),
      interrupt: vi.fn(async () => ({ interrupted: true })),
      remove: vi.fn(async () => {}),
      move: vi.fn(async () => {}),
      wait: vi.fn(async () => {}),
    },
    permission: { hook: vi.fn(async () => registration()) },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      yield* [] as never[];
    } },
  };
  const dispose = await v2Plugin.setup(ctx as unknown as Plugin.Context);
  cleanups.push(async () => { await dispose?.(); });
  const toolContext = () => ({
    sessionID: "root", agent: "build", messageID: "message", id: `call-${++sequence}`,
    signal: new AbortController().signal, progress: vi.fn(async () => {}),
  });
  return {
    providerList,
    graderModels,
    /** A verified `delegate`: its producer, then its grader, both through the native `subagent` tool. */
    async delegate(): Promise<string> {
      const result = await tools.delegate.execute({ tier: "fast", task: "Explain the implementation", acceptance: ACCEPTANCE }, toolContext());
      return JSON.stringify(result);
    },
    /** A fresh `subagent` dispatch through the adapter's `execute.before` (the dispatch preflight): what the host would run. */
    async dispatch(): Promise<Record<string, unknown>> {
      const event: Record<string, unknown> = {
        sessionID: "root", agent: "build", messageID: "m", id: `t-${++sequence}`, tool: "subagent",
        input: { agent: "fast", prompt: "do the thing", description: "task" },
      };
      await toolHooks["execute.before"]!(event);
      return event.input as Record<string, unknown>;
    },
  };
}

describe("health preflight through the v2 entry: one resolver source for the dispatch and the grader (#319 item 2)", () => {
  it("the grader whose tier's endpoint is down is dispatched on the next live tier's model, with no resolver injected", async () => {
    configure({ enabled: true });
    const host = await boot(gatewayWithoutGroot());
    expect(await host.delegate()).toContain("[router ✓ verified:");
    expect(host.graderModels).toEqual([DEEPSEEK]);
  }, 30_000);

  it("one probe serves both: a dispatch preflight and a grader call inside the TTL fetch the endpoint's /models once", async () => {
    configure({ enabled: true });
    const fetchImpl = gatewayWithoutGroot();
    const host = await boot(fetchImpl);
    const dispatched = await host.dispatch();
    expect(dispatched.model).toBe(DEEPSEEK);
    expect(await host.delegate()).toContain("[router ✓ verified:");
    expect(host.graderModels).toEqual([DEEPSEEK]);
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual(["https://gw.example/v1/models"]);
  }, 30_000);

  it("with healthCheck off nothing is probed: the dispatch and the grader stay on their own tier", async () => {
    configure(undefined);
    const fetchImpl = gatewayWithoutGroot();
    const host = await boot(fetchImpl);
    const dispatched = await host.dispatch();
    expect(dispatched.agent).toBe("fast");
    expect(dispatched.model).toBeUndefined();
    expect(await host.delegate()).toContain("[router ✓ verified:");
    expect(host.graderModels).toEqual([GROOT]);
    expect(fetchImpl).not.toHaveBeenCalled();
  }, 30_000);
});
