/**
 * `src/v2.ts` hands the plugin the host objects the cost doctor and `/annotate-plan` read (Phase 2.4): the agents of THIS location
 * (QA-2.4-16) and the host `generate`. The plugin factory, the runtime and the hook registration are replaced by recorders, so only the
 * wiring in `v2.ts` is under test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Plugin } from "@opencode/plugin";
import { readFileSync } from "node:fs";
import * as configModule from "../../src/router/config";
import * as gitTools from "../../src/router/git-tools";
import * as executorModule from "../../src/executor/create";
import * as platformModule from "../../src/executor/platform";
import { createV2Runtime } from "../../src/compat/v2-client";

const captured: { input?: Record<string, unknown> } = {};

vi.mock("../../src/index", () => ({
  default: vi.fn(async (input: Record<string, unknown>) => {
    captured.input = input;
    return {};
  }),
}));
vi.mock("../../src/compat/v2-client", () => ({
  createV2Runtime: vi.fn(() => ({ client: {}, childRunner: {} })),
}));
vi.mock("../../src/compat/v2-hooks", () => ({
  registerV2Hooks: vi.fn(async () => async () => undefined),
  createV2HealthResolverSource: vi.fn(() => vi.fn(() => undefined)),
}));

import v2Plugin from "../../src/v2";
import ModelRouterPlugin from "../../src/index";
import { createV2HealthResolverSource, registerV2Hooks } from "../../src/compat/v2-hooks";

const bundled = JSON.parse(readFileSync(new URL("../../tiers.json", import.meta.url), "utf8")) as Record<string, unknown>;
function configuration(delegation = "tiers", leases = "enforce", require = "always", workRoots: string[] = []) {
  return configModule.validateConfig({ ...bundled, routing: { delegation, leases: { mode: leases }, workRoots },
    enforcement: { verify: { require } } });
}
beforeEach(() => {
  vi.spyOn(configModule, "loadConfig").mockReturnValue(configuration());
  // The wiring under test is the Windows one; the G-16 case below drives the platform seam off Windows.
  vi.spyOn(platformModule, "executorPlatformSupported").mockReturnValue(true);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); captured.input = undefined; });

function context(extra: Record<string, unknown> = {}) {
  return {
    location: { directory: "/project/sub", project: { directory: "/project" } },
    agent: { list: vi.fn(async (_options?: unknown) => ({ data: [{ id: "title" }] })) },
    model: { list: vi.fn(async (_options?: unknown) => ({ data: [] })) },
    session: { synthetic: vi.fn(async (_input: unknown) => undefined) },
    ...extra,
  };
}

describe("src/v2.ts: the host objects the plugin receives", () => {
  it.each([
    ["tiers mode", "tiers", "enforce", "always", []],
    ["leases off", "roles", "off", "always", []],
    ["verification never", "roles", "enforce", "never", []],
    ["outside workRoots", "roles", "enforce", "always", [process.platform === "win32" ? "E:/allowed" : "/allowed"]],
  ] as const)("runs no executor discovery git in %s", async (_label, delegation, leases, require, workRoots) => {
    vi.mocked(configModule.loadConfig).mockReturnValue(configuration(delegation, leases, require, [...workRoots]));
    const spawn = vi.spyOn(gitTools, "spawnBounded").mockRejectedValue(new Error("unexpected discovery git"));
    const prepare = vi.spyOn(executorModule, "prepareExecutor");
    await v2Plugin.setup(context() as unknown as Plugin.Context);
    expect(prepare).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("#80: sets the config build host to v2 before its first loadConfig", async () => {
    const order: string[] = [];
    vi.spyOn(configModule, "setConfigBuildHost").mockImplementation((host) => { order.push(`host:${String(host)}`); });
    vi.mocked(configModule.loadConfig).mockImplementation(() => {
      order.push("load");
      return configuration();
    });
    await v2Plugin.setup(context() as unknown as Plugin.Context);
    expect(order[0]).toBe("host:v2");
    expect(order).toContain("load");
  });

  it("discovers an eligible roles/enforce location inside workRoots", async () => {
    const root = process.platform === "win32" ? "D:/project" : "/project";
    const directory = `${root}/sub`;
    vi.mocked(configModule.loadConfig).mockReturnValue(configuration("roles", "enforce", "always", [root]));
    const prepare = vi.spyOn(executorModule, "prepareExecutor").mockResolvedValue({ ok: false, reason: "test repository unavailable" });
    await v2Plugin.setup(context({ location: { directory, project: { directory: root } } }) as unknown as Plugin.Context);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(directory);
  });

  it("G-16: off Windows an eligible roles/enforce location runs no executor discovery and names the platform", async () => {
    const root = process.platform === "win32" ? "D:/project" : "/project";
    vi.mocked(configModule.loadConfig).mockReturnValue(configuration("roles", "enforce", "always", [root]));
    vi.mocked(platformModule.executorPlatformSupported).mockReturnValue(false);
    const spawn = vi.spyOn(gitTools, "spawnBounded").mockRejectedValue(new Error("unexpected discovery git"));
    const prepare = vi.spyOn(executorModule, "prepareExecutor");
    await v2Plugin.setup(context({ location: { directory: `${root}/sub`, project: { directory: root } } }) as unknown as Plugin.Context);
    expect(prepare).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    const access = captured.input?.routerExecutor as executorModule.ExecutorAccess;
    expect(access.runtime()).toBeNull();
    expect(access.unavailable()).toBe(`the plan executor is not available: ${platformModule.EXECUTOR_PLATFORM_REASON}`);
  });

  it("explains a missing child runner rather than leaving the executor not initialized", async () => {
    vi.mocked(configModule.loadConfig).mockReturnValue(configuration("roles"));
    vi.spyOn(executorModule, "prepareExecutor").mockResolvedValue({ ok: true, toplevel: "/project", home: "/project/.git/omr-executor" });
    vi.mocked(createV2Runtime).mockReturnValueOnce({ client: {} } as unknown as ReturnType<typeof createV2Runtime>);
    await v2Plugin.setup(context() as unknown as Plugin.Context);
    const access = captured.input?.routerExecutor as executorModule.ExecutorAccess;
    expect(access.runtime()).toBeNull();
    expect(access.unavailable()).toBe("the plan executor is not available: the child runner is not available");
  });

  it.each([
    ["configuration gate", "tiers", "routing.delegation must be roles at start"],
    ["repository discovery", "roles", "the repository toplevel could not be resolved"],
    ["workRoots gate", "roles", "the location is outside routing.workRoots"],
  ])("QA-5.1-23 a missing child runner does not overwrite the earlier %s reason", async (label, delegation, reason) => {
    const workRoots = label === "workRoots gate" ? [process.platform === "win32" ? "E:/allowed" : "/allowed"] : [];
    vi.mocked(configModule.loadConfig).mockReturnValue(configuration(delegation, "enforce", "always", workRoots));
    vi.spyOn(executorModule, "prepareExecutor").mockResolvedValue({ ok: false, reason });
    vi.mocked(createV2Runtime).mockReturnValueOnce({ client: {} } as unknown as ReturnType<typeof createV2Runtime>);
    await v2Plugin.setup(context() as unknown as Plugin.Context);
    const access = captured.input?.routerExecutor as executorModule.ExecutorAccess;
    expect(access.runtime()).toBeNull();
    expect(access.unavailable()).toBe(`the plan executor is not available: ${reason}`);
  });

  it("hands over the late executor access, plan annotate port and slot verifier port (Phase 5.1 D1)", async () => {
    await v2Plugin.setup(context() as unknown as Plugin.Context);
    expect(captured.input?.routerExecutor).toEqual(expect.objectContaining({
      runtime: expect.any(Function), unavailable: expect.any(Function), set: expect.any(Function), clear: expect.any(Function),
    }));
    expect(captured.input?.routerOnPlanAnnotate).toEqual(expect.any(Function));
    expect(captured.input?.routerOnSlotVerifier).toEqual(expect.any(Function));
  });
  it("routerAgents lists the agents of this plugin instance's location (QA-2.4-16)", async () => {
    const ctx = context();
    await v2Plugin.setup(ctx as unknown as Plugin.Context);
    const routerAgents = captured.input?.routerAgents as () => Promise<readonly unknown[]>;
    await expect(routerAgents()).resolves.toEqual([{ id: "title" }]);
    expect(ctx.agent.list).toHaveBeenCalledWith({ location: { directory: "/project/sub" } });
  });

  it("routerSynthetic is the host's synthetic transcript entry that does not resume the session: the call the adapter uses for its own notices (QA-2.4-R2-1)", async () => {
    const ctx = context();
    await v2Plugin.setup(ctx as unknown as Plugin.Context);
    const routerSynthetic = captured.input?.routerSynthetic as (notice: { sessionID: string; text: string; description: string }) => Promise<void>;
    await expect(routerSynthetic({ sessionID: "ses_1", text: "hello", description: "Model router cost doctor" })).resolves.toBeUndefined();
    expect(ctx.session.synthetic).toHaveBeenCalledTimes(1);
    expect(ctx.session.synthetic).toHaveBeenCalledWith({ sessionID: "ses_1", text: "hello", description: "Model router cost doctor", resume: false });
  });

  it("routerCatalog keeps listing the models of the location, and routerGenerate prefers the host's experimental.generate", async () => {
    const generate = { text: vi.fn() };
    const deprecated = { text: vi.fn() };
    const ctx = context({ experimental: { generate }, generate: deprecated });
    await v2Plugin.setup(ctx as unknown as Plugin.Context);
    expect(captured.input?.routerGenerate).toBe(generate);
    await (captured.input?.routerCatalog as () => Promise<unknown>)();
    expect(ctx.model.list).toHaveBeenCalledWith({ location: { directory: "/project/sub" } });
    const withoutGenerate = context();
    await v2Plugin.setup(withoutGenerate as unknown as Plugin.Context);
    expect(captured.input).not.toHaveProperty("routerGenerate");
  });

  it("OpenCode 2.0.20–2.1.x has only the deprecated ctx.generate (experimental has just `terminal`): routerGenerate falls back to it", async () => {
    const withTerminal = { text: vi.fn() };
    await v2Plugin.setup(context({ experimental: { terminal: {} }, generate: withTerminal }) as unknown as Plugin.Context);
    expect(captured.input?.routerGenerate).toBe(withTerminal);
    const withoutExperimental = { text: vi.fn() };
    await v2Plugin.setup(context({ generate: withoutExperimental }) as unknown as Plugin.Context);
    expect(captured.input?.routerGenerate).toBe(withoutExperimental);
  });

  it("#319 item 2: one health resolver source per activation, built over this context, reaches both the plugin input and the adapter", async () => {
    const ctx = context();
    await v2Plugin.setup(ctx as unknown as Plugin.Context);
    expect(createV2HealthResolverSource).toHaveBeenCalledExactlyOnceWith(ctx);
    const source = vi.mocked(createV2HealthResolverSource).mock.results[0]?.value;
    expect(source).toEqual(expect.any(Function));
    expect(captured.input?.routerHealthResolver).toBe(source);
    expect(vi.mocked(registerV2Hooks).mock.calls.at(-1)?.[3]?.healthResolver).toBe(source);
  });

  it("P2 router goal: the plugin's hard gate (routerOnGoalVerify) reaches the adapter as goalVerify", async () => {
    const gate = vi.fn(async () => ({ outcome: "pass" as const, reasons: [], changedPaths: [], changedDigest: "" }));
    vi.mocked(ModelRouterPlugin).mockImplementationOnce(async (input) => {
      captured.input = input as unknown as Record<string, unknown>;
      (captured.input.routerOnGoalVerify as (fn: typeof gate) => void)(gate);
      return {};
    });
    await v2Plugin.setup(context() as unknown as Plugin.Context);
    const options = vi.mocked(registerV2Hooks).mock.calls.at(-1)?.[3];
    expect(options?.goalVerify).toBe(gate);
  });
});
