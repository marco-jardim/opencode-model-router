import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "@opencode/plugin/promise/plugin";
import { registerV2Hooks, type V2Executor, type V2ExecutorHost } from "../../src/compat/v2-hooks";
import { createV2Runtime } from "../../src/compat/v2-client";
import ModelRouterPlugin from "../../src/index";
import { createExecutor, createExecutorAccess, prepareExecutor } from "../../src/executor/create";
import { renderRouteLine } from "../../src/executor/expand";
import { wipRefName } from "../../src/executor/git";
import * as ledgerModule from "../../src/executor/ledger";
import * as provisionModule from "../../src/executor/slots/provision";
import * as poolModule from "../../src/executor/slots/pool";
import * as execModule from "../../src/verify/exec";
import { executorDefaults, isLedgerV1, LAUNCH_HEADER_PATTERN, ledgerViolations, type ChildRunner, type ChildRunRequest, type Clock, type HostSessionEvent, type LedgerV1, type MetricPayload, type RetainedContextInfo, type TaskNode } from "../../src/executor/types";
import * as runtimeModule from "../../src/executor/runtime";
import * as recoveryModule from "../../src/executor/recovery";
import * as turnStateModule from "../../src/compat/turn-state";
import * as backgroundModule from "../../src/compat/background";
import { planDir } from "../../src/executor/paths";
import { invalidateConfigCache, validateConfig } from "../../src/router/config";
import * as configModule from "../../src/router/config";
import { resolveRoleTable } from "../../src/router/roles";
import { buildDraft, holderOf, openAttempt, taskNode } from "../fixtures/cpx/ledger/builders";
import { removeDirWhenReleased } from "../helpers/remove-dir";
import type { RouterPlanArgs } from "../../src/executor/tool";
import type { Plugin } from "@opencode/plugin";
import v2Plugin from "../../src/v2";
import * as createModule from "../../src/executor/create";
import * as pathsModule from "../../src/executor/paths";
import * as platformModule from "../../src/executor/platform";
import * as roleAgentsModule from "../../src/router/role-agents";

// Every assembled instance must release its repository's executor claim.
const executors: V2Executor[] = [];
const plugins: Array<() => Promise<void>> = [];
const roots: string[] = [];
const assembledDeps: runtimeModule.RuntimeDeps[] = [];
const realRuntime = runtimeModule.createExecutorRuntime;
const realRegistry = turnStateModule.createTurnStateRegistry;
const registries: Array<{ registry: turnStateModule.TurnStateRegistry; providers: turnStateModule.TurnStateProvider[] }> = [];
const planInputs = new Map<string, runtimeModule.CollaboratorInput>();
const collaborators = new Map<string, runtimeModule.PlanCollaborators>();
const collections = new Map<string, Array<{ live: number; open: number; untagged: number }>>();
const realPool = poolModule.createSlotPool;
afterEach(async () => {
  for (const dispose of plugins.splice(0).reverse()) await dispose();
  for (const executor of executors.splice(0).reverse()) {
    await executor.runtime.dispose();
    await executor.launcher.dispose();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  assembledDeps.length = 0;
  registries.length = 0;
  planInputs.clear(); collections.clear(); collaborators.clear();
  invalidateConfigCache();
  for (const root of roots.splice(0)) await removeDirWhenReleased(root);
}, 30_000);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=", "-c", "commit.gpgSign=false", ...args],
    { cwd, windowsHide: true, encoding: "utf8", timeout: GIT_WORK_MS, stdio: "pipe" }).trim();
}

async function repository(init = true) {
  // os.tmpdir() may contain an 8.3 user-profile alias on Windows. Derive every fixture path from the native long path.
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omr-v2-assembly-")));
  roots.push(root);
  const repo = join(root, "repo");
  await mkdir(repo);
  if (init) {
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Executor Test");
    git(repo, "config", "user.email", "executor@example.invalid");
    await writeFile(join(repo, "README.md"), "assembly fixture\n");
    await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { typecheck: "node -e process.exit(0)" } }));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "fixture");
  }
  return { root, repo: realpathSync.native(repo), slotsRoot: join(root, "slots"), base: init ? git(repo, "rev-parse", "HEAD") : "" };
}

/** Real unref'd clock, with every owned timer observable at the dispose boundary. */
function trackedClock() {
  const real = ledgerModule.createNodeClock();
  const pending = new Set<number>();
  const clock: Clock = { ...real,
    setTimer(ms, callback) {
      const handle = real.setTimer(ms, () => { pending.delete(handle.id); callback(); });
      pending.add(handle.id);
      return handle;
    },
    clearTimer(handle) { pending.delete(handle.id); real.clearTimer(handle); },
  };
  return { clock, pending };
}

type Surface = {
  tool: Record<string, { execute(args: RouterPlanArgs, context: { sessionID: string; directory: string }): Promise<string> }>;
  config(output: { command: Record<string, unknown>; agent: Record<string, unknown> }): Promise<void>;
  "command.execute.before"(input: { command: string; arguments: string; sessionID: string }, output: { parts: { type: string; text: string }[] }): Promise<void>;
};

async function configure(root: string, slotsRoot: string, delegation = "roles", leases = "enforce", verifyRequire = "always") {
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"]) vi.stubEnv(key, root);
  vi.stubEnv("MODEL_ROUTER_ENFORCE", "1");
  const bundled = JSON.parse(await readFile(new URL("../../tiers.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const config = validateConfig({ ...bundled, activePreset: "fixture", defaultTier: "medium", presets: { fixture: {
    fast: { model: "fixture/fast", description: "fixture fast", costRatio: 1 },
    medium: { model: "fixture/medium", description: "fixture medium", costRatio: 2 },
    heavy: { model: "fixture/heavy", description: "fixture heavy", costRatio: 3 },
  } }, routing: { delegation, leases: { mode: leases },
    executor: { slotsDir: slotsRoot, land: "manual", phaseSuite: "off", batchMax: 1, wakeDebounceMs: 1000 } },
    enforcement: { verify: { require: verifyRequire } } });
  vi.spyOn(configModule, "loadConfig").mockReturnValue(config);
  if (delegation === "roles") {
    const table = resolveRoleTable(config, "v2");
    expect(table.roles.has("implementer"), JSON.stringify(table.issues)).toBe(true);
  }
  const tracked = trackedClock();
  vi.spyOn(ledgerModule, "createNodeClock").mockReturnValue(tracked.clock);
  vi.spyOn(provisionModule, "createProvisioner").mockReturnValue({
    detect: async () => ({ managers: [], manifests: {}, yarnBerry: false, editable: false, python: null }),
    provision: async () => {},
  });
  vi.spyOn(runtimeModule, "createExecutorRuntime").mockImplementation(deps => {
    assembledDeps.push(deps);
    return realRuntime({ ...deps, collaborators: input => {
      planInputs.set(input.writer.planId, input);
      const collab = deps.collaborators(input);
      collaborators.set(input.writer.planId, collab);
      return collab;
    } });
  });
  vi.spyOn(poolModule, "createSlotPool").mockImplementation(deps => {
    const pool = realPool(deps), gc = pool.gc;
    pool.gc = async predicate => {
      const input = planInputs.get(deps.planId), runtime = assembledDeps[assembledDeps.length - 1];
      const calls = collections.get(deps.planId) ?? [];
      calls.push({ live: runtime?.launcher.inFlight().length ?? 0, open: input?.writer.openIntegration().length ?? 0,
        untagged: input?.writer.ledger.phases.filter(phase => phase.gate === "passed" && phase.tag === null).length ?? 0 });
      collections.set(deps.planId, calls);
      return gc(predicate);
    };
    return pool;
  });
  vi.spyOn(execModule, "runArgv").mockResolvedValue({ code: 0, timedOut: false, stdout: "", stderr: "" });
  vi.spyOn(turnStateModule, "createTurnStateRegistry").mockImplementation(deps => {
    const registry = realRegistry(deps), providers: turnStateModule.TurnStateProvider[] = [];
    const register = registry.registerTurnStateProvider;
    registry.registerTurnStateProvider = provider => { providers.push(provider); return register(provider); };
    registries.push({ registry, providers });
    return registry;
  });
  return tracked;
}

async function boot(repo: string, runner?: ChildRunner) {
  const access = createExecutorAccess();
  const prepared = await prepareExecutor(repo);
  const sessionHooks: Record<string, (event: never) => Promise<void>> = {};
  // #190: while set, a retry-hook registration completes only once it resolves (a host that registers it late).
  let retryHold: Promise<void> | null = null;
  const reg = async () => ({ dispose: async () => {} });
  const editors = { agent: { update() {} }, command: { add() {} }, tool: { add() {} } };
  // Host events a test emits (`emit`), yielded in order by the adapter's subscription until it aborts.
  const queued: Array<{ type: string; data: Record<string, unknown> }> = [];
  let wake = () => {};
  const ctx = {
    location: { directory: repo, project: { directory: repo } },
    agent: { reload: async () => {}, list: async () => ({ data: [] }), transform: async (cb: (editor: unknown) => void) => { cb(editors.agent); return reg(); } },
    command: { reload: async () => {}, transform: async (cb: (editor: unknown) => void) => { cb(editors.command); return reg(); } },
    tool: { transform: async (cb: (editor: unknown) => void) => { cb(editors.tool); return reg(); }, hook: reg,
      list: async () => [{ id: "subagent", execute: async () => ({ output: { sessionID: "unused", text: "DONE:" } }) }] },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, ...(sessionID === "root" || sessionID.startsWith("owner-") ? {} : { parentID: "root" }) }),
      update: async () => {}, context: async () => [], prompt: async () => {}, synthetic: async () => {}, interrupt: async () => {}, move: async () => {},
      hook: async (name: string, cb: (event: never) => Promise<void>) => {
        if (name === "retry" && retryHold !== null) await retryHold;
        sessionHooks[name] = cb;
        return reg();
      },
    },
    permission: { hook: reg },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
      while (!signal.aborted) {
        const next = queued.shift();
        if (next !== undefined) { yield next; continue; }
        await new Promise<void>(resolve => {
          wake = resolve;
          if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    } },
  };
  const emit = (event: { type: string; data: Record<string, unknown> }): void => { queued.push(event); wake(); };
  const v2 = createV2Runtime(ctx as unknown as Parameters<typeof createV2Runtime>[0], { bootID: "0123456789abcdef" });
  const hooks = await ModelRouterPlugin({ directory: repo, worktree: repo, routerHost: "v2", client: v2.client,
    routerExecutor: access } as unknown as Parameters<typeof ModelRouterPlugin>[0]);
  const surface = hooks as unknown as Surface;
  const state: { executor: V2Executor | null; host: V2ExecutorHost | null } = { executor: null, host: null };
  const dispose = await registerV2Hooks(ctx as unknown as Context, hooks, v2, {
    slotVerifier: { verify: async () => ({ verdict: "pass", findings: "", ref: "fixture-proof" }) },
    executor: host => {
      const ports = runner === undefined ? host : { ...host, runner, knownAgent: () => true };
      state.host = ports;
      const executor = createExecutor({ routerHost: "v2", directory: repo }, { host: ports, prepared, access });
      state.executor = executor ?? null;
      if (executor != null) executors.push(executor);
      return executor ?? null;
    },
  });
  let disposal: Promise<void> | null = null;
  const cleanup = () => disposal ??= dispose();
  plugins.push(cleanup);
  return { access, prepared, surface, state, sessionHooks, emit, dispose: cleanup,
    /** #190: holds the next retry-hook registrations until the returned release is called. */
    holdRetryHook(): () => void {
      let release = () => {};
      retryHold = new Promise<void>(resolve => { release = resolve; });
      return () => { retryHold = null; release(); };
    },
    deps: state.executor === null ? null : assembledDeps[assembledDeps.length - 1] ?? null,
    turnState: registries[registries.length - 1],
    call(args: RouterPlanArgs, sessionID = "root") {
      const tool = surface.tool.router_plan;
      if (tool === undefined) throw new Error("router_plan is not registered in this integration fixture; roles mode is required at start");
      return tool.execute(args, { sessionID, directory: repo });
    },
    async command(command: string, args = "", sessionID = "root") {
      const output = { parts: [] as { type: string; text: string }[] };
      await surface["command.execute.before"]({ command, arguments: args, sessionID }, output);
      return output.parts.map(part => part.text).join("\n");
    },
  };
}

type Repository = Awaited<ReturnType<typeof repository>>;
// The persistence builder's prose route is intentionally not launchable; runtime fixtures use a real route line.
function assemblyTask(id: string, patch: Partial<TaskNode> = {}): TaskNode {
  return taskNode(id, { route: { line: "[route class=implement needs=edit tier=fast]", role: "implementer", tier: "fast", pin: false }, ...patch });
}
function plan(fixture: Repository, id = "plan-a", status: LedgerV1["status"] = "awaiting-approval") {
  const value = buildDraft(0, id);
  value.status = status;
  value.repo = { ...value.repo, key: `key-${id}`, toplevel: fixture.repo, baseCommit: fixture.base };
  value.planPath = join(fixture.repo, "PLAN.md");
  value.orchestrator.sessionID = "root";
  value.config = { ...executorDefaults(), slotsDir: join(fixture.slotsRoot, id), phaseSuite: "off", land: "manual", batchMax: 1 };
  value.integration = { branch: `omr/${id}/integration`, worktree: join(fixture.slotsRoot, id, "integration"), head: fixture.base };
  return value;
}

async function seed(fixture: Repository, value: LedgerV1) {
  expect(ledgerViolations(value)).toEqual([]);
  expect(isLedgerV1(value)).toBe(true);
  for (const task of Object.values(value.tasks)) {
    expect(() => renderRouteLine(task, join(value.config.slotsDir!, "slot-1"))).not.toThrow();
  }
  const prepared = await prepareExecutor(fixture.repo);
  if (!prepared.ok) throw new Error(prepared.reason);
  const store = ledgerModule.createLedgerStore({ home: prepared.home });
  const writer = await store.create(value, holderOf(value.orchestrator.sessionID, process.pid, hostname()));
  const lock = JSON.parse(await readFile(join(planDir(prepared.home, value.planId), "writer.lock"), "utf8")) as Record<string, unknown>;
  await writer.close();
  return { store, home: prepared.home, lock };
}

function scriptedRunner(clock: Clock, work?: (request: ChildRunRequest) => Promise<string>) {
  const contexts = new Map<string, RetainedContextInfo>();
  const listeners = new Set<(context: RetainedContextInfo) => void>();
  const calls: ChildRunRequest[] = [];
  const runner: ChildRunner = {
    bootID: "0123456789abcdef", retainedContext: id => contexts.get(id) ?? null,
    onContextCaptured: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose: async () => {},
    async run(request) {
      calls.push(request);
      const sessionID = `assembly-child-${calls.length}-${clock.randomHex(8)}`;
      await request.onCreated(sessionID);
      await request.onConfirmed?.(sessionID);
      if (work === undefined) {
        // A hanging host child runs until interrupted; there is no autonomous completion timer.
        await new Promise<void>(resolve => {
          if (request.signal.aborted) resolve();
          else request.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { sessionID, text: "" };
      }
      return { sessionID, text: await work(request) };
    },
  };
  return { runner, calls, capture(sessionID = "root") {
    const context: RetainedContextInfo = { sessionID, callID: "assembly-call", messageID: "assembly-message", agent: "build",
      capturedAt: clock.iso(), bootID: runner.bootID, epoch: (contexts.get(sessionID)?.epoch ?? 0) + 1 };
    contexts.set(sessionID, context);
    for (const listener of listeners) listener(context);
  } };
}

function built(plugin: Awaited<ReturnType<typeof boot>>) {
  if (plugin.state.executor === null || plugin.deps === null) throw new Error(plugin.access.unavailable());
  return { ...plugin.state.executor, deps: plugin.deps };
}

/**
 * A wait that covers a plan's first launch after start (recovery, integration worktree, slot, launch) or one task's
 * integration (rebase, check, fast-forward). Each is ~45 sequential executor git calls, and every hardened call first runs
 * its own driver listing (`withRepositoryDrivers`): ~90 git processes. Measured on Windows: 7.3 s (A7's launch) and 7.4 s
 * (A12's integration), 95% of it in git processes, no timer. The Windows CI runner runs this file ~1.4-1.5x slower (A7
 * 17.2 s there, 12.3 s here; A12's other steps 17.7 s, 11.9 s here), about 11 s: past a 10 s wait.
 *
 * It is also the bound of every first-launch wait in this file and of the fixture's own git calls: with the whole suite
 * running in parallel on a 16-thread Windows machine the first launch missed a 10 s wait (children length 0, the plan stuck
 * at "launches 0"), which no code path of the executor bounds by time; only the git processes were slow. A wait polls, so a
 * healthy run still returns as soon as the state is reached; the bound only delays a genuine failure.
 */
const GIT_WORK_MS = 30_000;
/** A test whose body holds a GIT_WORK_MS wait (or two) plus its own setup and disposal. */
const LAUNCH_TEST_MS = 90_000;

async function waitForChild(child: ReturnType<typeof scriptedRunner>, executor: ReturnType<typeof built>, timeout = GIT_WORK_MS): Promise<void> {
  await vi.waitFor(async () => {
    const ledger = await executor.deps.store.read("plan-a");
    const board = await executor.runtime.status("plan-a", "root");
    expect(child.calls, `${board}\n${JSON.stringify({ status: ledger.status, tasks: ledger.tasks, inbox: ledger.inbox })}`).toHaveLength(1);
  }, { timeout });
}

// QA-62C-5: pure string rendering, no assembly: runs on every platform.
it("launch fixtures have renderable routes, unlike the persistence builder's prose placeholder", () => {
  expect(() => renderRouteLine(taskNode("T1"), "C:/fixture/slot-1")).toThrow("not one well-formed [route");
  expect(renderRouteLine(assemblyTask("T1"), "C:/fixture/slot-1"))
    .toBe("[route class=implement needs=edit root=C:/fixture/slot-1 tier=fast]");
}, 5_000);

// G-16, #192: the executor runs on Windows, Linux and macOS (the real assembly, pool and slots); the suite below drives the
// seam on the platforms without it. Fixture paths are native real paths (macOS: /private/var/folders/…, not /var/…).
describe.runIf(process.platform === "win32" || process.platform === "linux" || process.platform === "darwin")("assembled executor through v2 registration", () => {
  it("different repositories in one process have working executors and active plans concurrently", async () => {
    const x = await repository(), y = await repository();
    await configure(x.root, x.slotsRoot);
    for (const [fixture, id] of [[x, "plan-x"], [y, "plan-y"]] as const) {
      const value = plan(fixture, id, "paused");
      value.tasks.T1 = assemblyTask("T1", { kind: "manual", state: "ready" });
      await seed(fixture, value);
    }
    const a = await boot(x.repo), b = await boot(y.repo);
    const first = built(a), second = built(b);
    expect(first.runtime).not.toBe(second.runtime);
    expect(first.deps.executorHome).not.toBe(second.deps.executorHome);
    await vi.waitFor(() => {
      expect(first.runtime.planLine("root")).toContain("plan plan-x:");
      expect(second.runtime.planLine("root")).toContain("plan plan-y:");
    }, { timeout: 10_000 });
    const boards = await Promise.all([
      a.call({ action: "status", planId: "plan-x" }),
      b.call({ action: "status", planId: "plan-y" }),
    ]);
    expect(boards[0]).toContain("Plan plan-x [paused]");
    expect(boards[1]).toContain("Plan plan-y [paused]");
    await a.dispose();
    expect(await b.call({ action: "status", planId: "plan-y" })).toContain("Plan plan-y [paused]");
  }, 30_000);

  it("linked worktrees share the repository claim and hand it over when the first copy disposes", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    const linked = join(fixture.root, "linked");
    git(fixture.repo, "worktree", "add", "-q", "-b", "linked", linked);
    const first = await boot(fixture.repo), second = await boot(linked);
    expect(first.prepared.ok).toBe(true);
    expect(second.prepared).toEqual({ ...first.prepared, toplevel: realpathSync.native(linked) });
    expect(first.state.executor).not.toBeNull();
    expect(second.state.executor).toBeNull();
    expect(second.access.unavailable()).toBe("the plan executor is not available: another plan executor already owns this repository in this process");
    expect(second.access.runtime()).toBeNull();
    await first.dispose();
    expect(assembledDeps).toHaveLength(2);
    expect(second.access.runtime(), second.access.unavailable()).not.toBeNull();
    expect(await second.call({ action: "status" })).not.toContain("the plan executor is not available:");
  }, 30_000);

  it("A1: registers both surfaces and renders executor instructions immediately after plan (order 61)", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture, "plan-a", "paused");
    value.tasks.T1 = assemblyTask("T1", { kind: "manual", state: "ready" });
    await seed(fixture, value);
    const plugin = await boot(fixture.repo);
    expect(plugin.surface.tool).toHaveProperty("router_plan");
    const output = { command: {}, agent: {} };
    await plugin.surface.config(output);
    expect(output.command).toHaveProperty("plan", expect.objectContaining({ template: "$ARGUMENTS" }));
    expect(await plugin.command("router")).toContain("/plan");
    await vi.waitFor(() => expect(plugin.state.executor?.runtime.planLine("root")).toContain("plan plan-a:"), { timeout: 10_000 });
    expect(await plugin.call({ action: "status", planId: "plan-a" })).toContain("Plan plan-a [paused]");
    const turnState = plugin.turnState;
    if (turnState === undefined) throw new Error("no v2 turn-state registry");
    const ordered = turnState.providers.slice().sort((a, b) => a.order - b.order);
    const index = ordered.findIndex(provider => provider.name === "plan");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(ordered[index]?.order).toBe(60);
    const instructions = ordered[index + 1];
    expect(instructions?.order).toBe(61);
    const rendered = instructions?.render("root");
    expect(rendered).toBeTruthy();
    const tail = turnState.registry.buildTurnState("root") ?? "";
    expect(tail).toContain("plan plan-a:");
    expect(tail.indexOf(rendered ?? "missing")).toBeGreaterThan(tail.indexOf("plan plan-a:"));
  }, 30_000);

  it("A2: recovers a dead-pid ledger once, takes over with recover, and leaves foreign ledgers untouched", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture, "plan-a", "running");
    value.tasks.T1 = assemblyTask("T1", { kind: "manual", state: "ready" });
    const { store, home, lock } = await seed(fixture, value);
    await writeFile(join(planDir(home, "plan-a"), "writer.lock"), JSON.stringify({ ...lock, pid: 2_147_483_647 }));
    const foreign = plan(fixture, "foreign", "paused");
    foreign.repo.toplevel = join(fixture.root, "another-toplevel");
    await mkdir(foreign.repo.toplevel);
    const writer = await store.create(foreign, holderOf("root", process.pid, hostname())); await writer.close();
    const before = await store.exportPlan("foreign");
    const recover = vi.fn<ReturnType<typeof recoveryModule.createRecoveryService>["recover"]>();
    const realRecovery = recoveryModule.createRecoveryService;
    vi.spyOn(recoveryModule, "createRecoveryService").mockImplementation(deps => {
      const service = realRecovery(deps);
      recover.mockImplementation(() => service.recover());
      return { ...service, recover };
    });
    const takeover = vi.fn();
    const makeStore = ledgerModule.createLedgerStore;
    vi.spyOn(ledgerModule, "createLedgerStore").mockImplementation(options => {
      const made = makeStore(options), take = made.takeover;
      made.takeover = (...args) => { takeover(...args); return take(...args); };
      return made;
    });
    const first = await boot(fixture.repo);
    await vi.waitFor(() => expect(first.state.executor?.runtime.planLine("root")).toContain("plan plan-a:"), { timeout: 10_000 });
    await vi.waitFor(() => expect(takeover).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(takeover).toHaveBeenCalledWith("plan-a", expect.any(Object), "recover");
    expect(recover).toHaveBeenCalledOnce();
    const second = await boot(fixture.repo);
    expect(second.state.executor).toBeNull();
    expect(second.access.unavailable()).toContain("another plan executor already owns this repository in this process");
    expect(recover).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(planInputs.has("foreign")).toBe(true), { timeout: 10_000 });
    expect(await first.state.executor?.runtime.status("foreign", "root")).toContain("Foreign:");
    // Strict regression: foreign startup must not acquire a writer or rotate a journal, even at the same seq.
    expect(await store.exportPlan("foreign")).toEqual(before);
  }, 30_000);

  it("QA-5.1-20/26: a copy refused by the claim assembles once the holder disposes, is wired and disposed as one built at start, recovers once; a third copy is still refused", async () => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture);
    value.tasks.T1 = assemblyTask("T1");
    await seed(fixture, value);
    const recover = vi.fn<ReturnType<typeof recoveryModule.createRecoveryService>["recover"]>();
    const realRecovery = recoveryModule.createRecoveryService;
    vi.spyOn(recoveryModule, "createRecoveryService").mockImplementation(deps => {
      const service = realRecovery(deps);
      return { ...service, recover: (...args) => { recover(...args); return service.recover(...args); } };
    });
    // QA-5.1-26: what reaches each assembled runtime through its adapter (host events, launcher metrics, retry decisions), and
    // when its dispose ends relative to the adapter's lease-registry release (W7).
    const order: string[] = [];
    const reached: Array<{ events: HostSessionEvent[]; metrics: Array<{ planId: string; metric: MetricPayload }>;
      retries: Array<{ sessionID: string; stop: boolean }> }> = [];
    const configured = vi.mocked(runtimeModule.createExecutorRuntime).getMockImplementation();
    if (configured === undefined) throw new Error("configure() mocks createExecutorRuntime");
    vi.mocked(runtimeModule.createExecutorRuntime).mockImplementation(deps => {
      const seen: (typeof reached)[number] = { events: [], metrics: [], retries: [] };
      const index = reached.push(seen) - 1;
      const inner = configured({ ...deps,
        hosts: { ...deps.hosts, onEvent: listener => deps.hosts.onEvent(e => { seen.events.push(e); listener(e); }) },
        // A provider at capacity: the runtime stops the host's retry of any child it owns (and only of those).
        capacity: (...args) => ({ ...deps.capacity(...args), shouldStopRetry: i => i.planChild }) });
      return { ...inner,
        recordMetric: (planId, m) => { seen.metrics.push({ planId, metric: m }); inner.recordMetric(planId, m); },
        onRetryHook: i => { const decision = inner.onRetryHook(i); seen.retries.push({ sessionID: i.sessionID, stop: decision.stop }); return decision; },
        dispose: async () => { try { await inner.dispose(); } finally { order.push(`runtime ${index} disposed`); } },
      };
    });
    const prepared = await prepareExecutor(fixture.repo);
    if (!prepared.ok) throw new Error(prepared.reason);
    const claimHeld = () => {
      const claims: unknown = Reflect.get(globalThis, Symbol.for("omr.executor.claim.v2"));
      return claims instanceof Map && claims.has(prepared.home);
    };
    const a = await boot(fixture.repo);
    expect(a.state.executor).not.toBeNull();
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce(), { timeout: 10_000 });
    // Each later plugin's lease-registry handle reports its release (the adapter's background disposers, after W7).
    let booting = "";
    const realAcquire = backgroundModule.acquireLeaseRegistry;
    vi.spyOn(backgroundModule, "acquireLeaseRegistry").mockImplementation(input => {
      // A delegate per acquire: the label stays this plugin's even if the registry hands every plugin one shared handle.
      const handle = realAcquire(input), label = booting;
      return Object.assign(Object.create(handle) as typeof handle, { release: () => {
        order.push(`leases ${label} released (claim ${claimHeld() ? "held" : "free"})`);
        return handle.release();
      } });
    });
    booting = "b";
    // The hot reload: B starts while A still holds the claim.
    const child = scriptedRunner(tracked.clock);
    // `created`: the children whose `onCreated` returned, the point where the host runner moves and prompts a child.
    const children: string[] = [], created: string[] = [];
    const run = child.runner.run;
    child.runner.run = request => run({ ...request, onCreated: async id => { children.push(id); await request.onCreated(id); created.push(id); } });
    const b = await boot(fixture.repo, child.runner);
    expect(b.state.executor).toBeNull();
    expect(b.access.unavailable()).toContain("another plan executor already owns this repository in this process");
    expect(b.access.runtime()).toBeNull(); // the claim is still held: B keeps waiting
    expect(b.sessionHooks.retry).toBeUndefined(); // no executor yet: no retry hook (M3)
    const assembled = assembledDeps.length;
    // A disposes: the release hands the claim to B, which assembles and starts without a user action.
    await a.dispose();
    expect(assembledDeps).toHaveLength(assembled + 1);
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    const runtime = b.access.runtime();
    if (runtime === null) throw new Error(b.access.unavailable());
    const deps = assembledDeps[assembled]!, seenByB = reached[reached.length - 1]!;
    expect(await b.call({ action: "status", planId: "plan-a" })).toContain("Plan plan-a [awaiting-approval]");
    await runtime.start(); // a late port's start never recovers again
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(recover).toHaveBeenCalledTimes(2);
    expect(assembledDeps).toHaveLength(assembled + 1);
    // QA-5.1-26: B's adapter adopted the handed-over executor. An active plan: its instructions render at order 61, after the plan line.
    child.capture();
    await runtime.approve("plan-a", "root");
    runtime.onRouterToolCall("root");
    await vi.waitFor(() => expect(children).toHaveLength(1), { timeout: GIT_WORK_MS });
    const planChild = children[0]!;
    await vi.waitFor(() => expect(deps.launcher.inFlight().map(flight => flight.childSessionID)).toContain(planChild), { timeout: 10_000 });
    // The launcher lists the child as soon as `onCreated` starts; the runtime journals it (`attempt-child`, which the retry
    // hook's ownership check reads) before `onCreated` returns. The host runs the child, so its steps and their retries,
    // only after that: a retry sent before it is one no host sends.
    await vi.waitFor(() => expect(created).toContain(planChild), { timeout: 10_000 });
    const turnState = b.turnState;
    if (turnState === undefined) throw new Error("no v2 turn-state registry");
    const instructions = turnState.providers.find(provider => provider.order === 61);
    expect(instructions?.name, "B's executor instructions provider").toBe("plan-instructions");
    expect(instructions?.render("root")).toBeTruthy();
    const tail = turnState.registry.buildTurnState("root") ?? "";
    expect(tail).toContain("plan plan-a:");
    expect(tail.indexOf(instructions?.render("root") ?? "missing")).toBeGreaterThan(tail.indexOf("plan plan-a:"));
    // A host event of the plan child reaches B's runtime.
    b.emit({ type: "session.step.started", data: { sessionID: planChild, model: { providerID: "fixture", id: "fast" } } });
    await vi.waitFor(() => expect(seenByB.events).toContainEqual(expect.objectContaining({ type: "step.started", sessionID: planChild })), { timeout: 5_000 });
    // The retry hook stops the host's retry of the plan child (D13).
    await vi.waitFor(() => expect(b.sessionHooks.retry).toBeDefined(), { timeout: 5_000 });
    const retryEvent = { sessionID: planChild, error: { type: "APIError", status: 429, message: "rate limited" }, decision: { retry: true } };
    await b.sessionHooks.retry!(retryEvent as never);
    expect(seenByB.retries).toContainEqual({ sessionID: planChild, stop: true });
    expect(retryEvent.decision).toEqual({ retry: false });
    const otherRetry = { ...retryEvent, sessionID: "owner-other", decision: { retry: true } };
    await b.sessionHooks.retry!(otherRetry as never);
    expect(otherRetry.decision).toEqual({ retry: true });
    // A launcher metric reaches B's runtime.
    const metric: MetricPayload = { name: "counter", key: "qa-5.1-26", value: 1, labels: {} };
    b.state.host!.onLauncherMetric("plan-a", metric);
    expect(seenByB.metrics).toContainEqual({ planId: "plan-a", metric });
    // C comes while B holds the claim: refused, as B was.
    booting = "c";
    const c = await boot(fixture.repo);
    expect(c.state.executor).toBeNull();
    expect(c.access.unavailable()).toContain("another plan executor already owns this repository in this process");
    expect(c.access.runtime()).toBeNull();
    expect(assembledDeps).toHaveLength(assembled + 1);
    // C ends while waiting (its lifetime aborts): B's release assembles nothing for it.
    await c.dispose();
    // B's plugin disposes: W7 disposes B's runtime (releasing the claim) before the adapter's lease registry goes.
    const before = order.length;
    await b.dispose();
    expect(order.slice(before)).toEqual([`runtime ${reached.indexOf(seenByB)} disposed`, "leases b released (claim free)"]);
    expect(claimHeld()).toBe(false);
    expect(deps.launcher.inFlight()).toEqual([]);
    expect(assembledDeps).toHaveLength(assembled + 1);
    expect(c.access.runtime()).toBeNull();
    expect(recover).toHaveBeenCalledTimes(2);
  }, LAUNCH_TEST_MS);

  it("#190 (L2): a handed-over runtime published before its start makes an approve wait; it runs after the start and its child's events reach it", async () => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture);
    value.tasks.T1 = assemblyTask("T1");
    await seed(fixture, value);
    // What each assembled runtime is asked (start, approve, in order) and the host events that reach it.
    const calls: string[][] = [];
    const events: HostSessionEvent[][] = [];
    const configured = vi.mocked(runtimeModule.createExecutorRuntime).getMockImplementation();
    if (configured === undefined) throw new Error("configure() mocks createExecutorRuntime");
    vi.mocked(runtimeModule.createExecutorRuntime).mockImplementation(deps => {
      const own: string[] = [], seen: HostSessionEvent[] = [];
      calls.push(own); events.push(seen);
      const inner = configured({ ...deps,
        hosts: { ...deps.hosts, onEvent: listener => deps.hosts.onEvent(e => { seen.push(e); listener(e); }) } });
      return { ...inner,
        start: () => { own.push("start"); return inner.start(); },
        approve: (...args) => { own.push("approve"); return inner.approve(...args); },
      };
    });
    const a = await boot(fixture.repo);
    expect(a.state.executor).not.toBeNull();
    await vi.waitFor(() => expect(calls[0]).toContain("start"), { timeout: 10_000 });
    const child = scriptedRunner(tracked.clock);
    const children: string[] = [];
    const run = child.runner.run;
    child.runner.run = request => run({ ...request, onCreated: async id => { children.push(id); await request.onCreated(id); } });
    const b = await boot(fixture.repo, child.runner);
    expect(b.state.executor).toBeNull();
    // B's host registers the handed-over executor's retry hook late: B's adapter has not started it yet.
    const release = b.holdRetryHook();
    try {
      await a.dispose();
      const runtime = b.access.runtime();
      if (runtime === null) throw new Error(b.access.unavailable());
      expect(calls).toHaveLength(2);
      const ownB = calls[1]!, seenByB = events[1]!;
      expect(ownB).toEqual([]);
      child.capture();
      let approved = false;
      const approving = runtime.approve("plan-a", "root").then(() => { approved = true; });
      // A read never waits.
      expect(await b.call({ action: "status", planId: "plan-a" })).toContain("Plan plan-a [awaiting-approval]");
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(approved).toBe(false);
      expect(ownB).toEqual([]);
      expect(b.sessionHooks.retry).toBeUndefined();
      release();
      await approving;
      // B starts first (its host feed is live), then the approve runs.
      expect(ownB).toEqual(["start", "approve"]);
      expect(b.sessionHooks.retry).toBeDefined();
      runtime.onRouterToolCall("root");
      await vi.waitFor(() => expect(children).toHaveLength(1), { timeout: GIT_WORK_MS });
      const planChild = children[0]!;
      const deps = assembledDeps[assembledDeps.length - 1]!;
      await vi.waitFor(() => expect(deps.launcher.inFlight().map(flight => flight.childSessionID)).toContain(planChild), { timeout: 10_000 });
      b.emit({ type: "session.step.started", data: { sessionID: planChild, model: { providerID: "fixture", id: "fast" } } });
      await vi.waitFor(() => expect(seenByB).toContainEqual(expect.objectContaining({ type: "step.started", sessionID: planChild })), { timeout: 5_000 });
      // B's plugin disposes here, as in QA-5.1-26: its hanging child ends with it.
      await b.dispose();
      expect(deps.launcher.inFlight()).toEqual([]);
    } finally {
      release();
    }
  }, LAUNCH_TEST_MS);

  it("#235: a dispose while a launch waits for a host call that ignores the abort hands the claim over at once; the next executor of the process launches", async () => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture);
    value.tasks.T1 = assemblyTask("T1");
    await seed(fixture, value);
    // A's runner: the host call creates no child and does not honour the abort until the test lets it go (the promise
    // adapter of OpenCode 2.0.31 to 2.4.1 ignores request options, see `untilAborted` in src/compat/v2-client.ts).
    const stalled = scriptedRunner(tracked.clock);
    let entered = () => {};
    const launching = new Promise<void>(resolve => { entered = resolve; });
    let letGo = () => {};
    const gone = new Promise<void>(resolve => { letGo = resolve; });
    stalled.runner.run = async () => { entered(); await gone; throw new Error("the host call ended without a child"); };
    const a = await boot(fixture.repo, stalled.runner), first = built(a);
    stalled.capture();
    await first.runtime.approve("plan-a", "root");
    first.runtime.onRouterToolCall("root");
    await launching;
    expect(first.deps.launcher.inFlight()).toMatchObject([{ taskId: "T1", attempt: 1, childSessionID: null }]);
    // A hot reload: B starts while A holds the repository claim, then A disposes with its launch still unconfirmed.
    const child = scriptedRunner(tracked.clock);
    child.capture();
    const b = await boot(fixture.repo, child.runner);
    expect(b.state.executor).toBeNull();
    try {
      const disposing = a.dispose();
      // The claim goes to B at once (not at A's confirmation timeout): B recovers plan-a and launches T1 again.
      await vi.waitFor(() => {
        b.access.runtime()?.onRouterToolCall("root");
        expect(child.calls.map(request => LAUNCH_HEADER_PATTERN.exec(request.prompt)?.slice(1, 4)), b.access.unavailable())
          .toEqual([["plan-a", "T1", "2"]]);
      }, { timeout: GIT_WORK_MS });
      await disposing;
      // A's launcher keeps nothing: no flight, and the attempt it never confirmed is closed as lost.
      expect(first.deps.launcher.inFlight()).toEqual([]);
      expect((await first.deps.store.read("plan-a")).tasks.T1?.attempts[0]).toMatchObject({ n: 1, outcome: "lost", childSessionID: null });
    } finally {
      letGo();
    }
  }, LAUNCH_TEST_MS);

  it("#235: a dispose with a running child whose run rejects on the abort (as the host runner's does) leaves no flight or timer", async () => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture);
    value.tasks.T1 = assemblyTask("T1");
    await seed(fixture, value);
    const child = scriptedRunner(tracked.clock);
    const run = child.runner.run;
    child.runner.run = async request => { await run(request); throw new Error("the child was interrupted"); };
    const plugin = await boot(fixture.repo, child.runner), executor = built(plugin);
    child.capture();
    await executor.runtime.approve("plan-a", "root");
    executor.runtime.onRouterToolCall("root");
    await waitForChild(child, executor);
    await vi.waitFor(() => expect(executor.deps.launcher.inFlight()).toMatchObject([{ taskId: "T1", childSessionID: expect.any(String) }]),
      { timeout: 10_000 });
    await plugin.dispose();
    // Before #235 the launch stayed in flight, with its end-grace timer, and its end reached the disposed runtime later.
    expect(executor.deps.launcher.inFlight()).toEqual([]);
    expect(tracked.pending.size).toBe(0);
    const next = await boot(fixture.repo, scriptedRunner(tracked.clock).runner);
    expect(next.state.executor).not.toBeNull();
  }, LAUNCH_TEST_MS);

  it("A3: tools and /plan explain a non-repository, without creating an executor home", async () => {
    const fixture = await repository(false);
    await configure(fixture.root, fixture.slotsRoot);
    const plugin = await boot(fixture.repo);
    expect(plugin.state.executor).toBeNull();
    expect(await plugin.call({ action: "status" })).toContain("not a git repository");
    expect(await plugin.command("plan", "status")).toContain("not a git repository");
    expect(await readdir(fixture.repo)).toEqual([]);
    expect(await readdir(fixture.root)).not.toContain("omr-executor");
  }, 30_000);

  it.each([
    ["tiers", "enforce", "routing.delegation must be roles at start"],
    ["roles", "off", "routing.leases.mode must be enforce"],
  ])("A4: %s delegation / leases %s leaves the executor absent", async (delegation, leases, reason) => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot, delegation, leases);
    const plugin = await boot(fixture.repo);
    expect(plugin.state.executor).toBeNull();
    expect(plugin.access.unavailable()).toContain(reason);
    expect(plugin.access.runtime()).toBeNull();
    expect(plugin.deps).toBeNull();
    expect(assembledDeps).toEqual([]);
    expect(runtimeModule.createExecutorRuntime).not.toHaveBeenCalled();
    expect(poolModule.createSlotPool).not.toHaveBeenCalled();
    expect(provisionModule.createProvisioner).not.toHaveBeenCalled();
    if (delegation === "tiers") {
      // G-5: tiers no longer register an unusable plan surface just to explain the missing executor.
      expect(plugin.surface.tool).not.toHaveProperty("router_plan");
      const output = { command: {}, agent: {} };
      await plugin.surface.config(output);
      expect(output.command).not.toHaveProperty("plan");
      expect(await plugin.command("plan", "status")).toBe("");
      expect(await plugin.command("plan", "approve plan-a")).toBe("");
      expect(await plugin.command("router")).not.toContain("/plan");
    } else {
      expect(await plugin.call({ action: "status" })).toContain(reason);
      expect(await plugin.command("plan", "status")).toContain(reason);
    }
    expect(await readdir(join(fixture.repo, ".git"))).not.toContain("omr-executor");
    await expect(stat(fixture.slotsRoot)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("A10: refuses a child session but lets the root read the real runtime", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    await seed(fixture, plan(fixture));
    const plugin = await boot(fixture.repo);
    expect(plugin.state.executor).not.toBeNull();
    expect(await plugin.call({ action: "status", planId: "plan-a" }, "child")).toContain("require a root orchestrator session");
    expect(await plugin.command("plan", "approve plan-a", "child")).toContain("require a root orchestrator session");
    expect(await plugin.call({ action: "status", planId: "plan-a" })).toContain("Plan plan-a [awaiting-approval]");
  }, 30_000);

  it("A9: approve refuses a slots-root junction into the repository before plan-approved", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    const junction = join(fixture.root, "invalid-slots");
    await symlink(fixture.repo, junction, process.platform === "win32" ? "junction" : "dir");
    const value = plan(fixture);
    value.config.slotsDir = join(junction, "plan-a");
    value.integration.worktree = join(value.config.slotsDir, "integration");
    const { store } = await seed(fixture, value);
    const plugin = await boot(fixture.repo);
    const response = await plugin.call({ action: "approve", planId: "plan-a" });
    expect(response).toContain("E_INVALID_INPUT");
    expect((await store.exportPlan("plan-a")).events.filter(event => event.type === "plan-approved")).toEqual([]);
    expect((await store.read("plan-a")).status).toBe("awaiting-approval");
  }, 30_000);

  it("A5: dispose ignores a hanging child, clears timers/locks/flights and releases the process claim", async () => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture);
    value.tasks.T1 = assemblyTask("T1");
    const { home } = await seed(fixture, value);
    const child = scriptedRunner(tracked.clock);
    const plugin = await boot(fixture.repo, child.runner), executor = built(plugin);
    child.capture();
    await executor.runtime.approve("plan-a", "root");
    executor.runtime.onRouterToolCall("root");
    await waitForChild(child, executor);
    expect(executor.deps.launcher.inFlight()).toHaveLength(1);
    const disposal = plugin.dispose();
    await vi.waitFor(() => expect(plugin.access.runtime()).toBeNull(), { timeout: 5_000 });
    expect(await plugin.call({ action: "status", planId: "plan-a" })).toMatch(/shutting down|not available.*disposed/);
    await disposal;
    expect(executor.deps.launcher.inFlight()).toEqual([]);
    expect(tracked.pending.size).toBe(0);
    const files = await readdir(home, { recursive: true });
    expect(files.filter(file => /(?:writer\.lock|\.lock)$/.test(file))).toEqual([]);
    const next = await boot(fixture.repo, scriptedRunner(tracked.clock).runner);
    expect(next.state.executor).not.toBeNull();
  }, LAUNCH_TEST_MS);

  it.each([false, true])("A8: integration branch/slot precede the first dequeue; existing branch=%s is never moved by setup", async existing => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture);
    value.tasks.T1 = assemblyTask("T1", { footprint: { writes: ["result.txt"], reads: [], confidence: "explicit", sources: ["path"] } });
    let expected = fixture.base;
    if (existing) {
      await writeFile(join(fixture.repo, "extra.txt"), "later commit\n");
      git(fixture.repo, "add", "extra.txt"); git(fixture.repo, "commit", "-qm", "later");
      expected = git(fixture.repo, "rev-parse", "HEAD");
      git(fixture.repo, "update-ref", `refs/heads/${value.integration.branch}`, expected);
      value.integration.head = expected; // A previously known integration tip, not a request to move it.
      // Only the integration branch is ahead: the base branch stays at the compiled base, so approve does not refuse a
      // stale base (E_STALE_BASE), and a setup that reset the branch to the base would still be caught (base ≠ expected).
      git(fixture.repo, "reset", "-q", "--hard", fixture.base);
      expect(git(fixture.repo, "rev-parse", "HEAD")).toBe(value.repo.baseCommit);
      expect(expected).not.toBe(value.repo.baseCommit);
    }
    await seed(fixture, value);
    let releaseWork = () => {};
    const hold = new Promise<void>(resolve => { releaseWork = resolve; });
    const child = scriptedRunner(tracked.clock, async request => {
      await hold;
      await writeFile(join(request.cwd, "result.txt"), "first dequeue\n");
      return "DONE: wrote result.txt";
    });
    const plugin = await boot(fixture.repo, child.runner), executor = built(plugin);
    child.capture();
    await executor.runtime.approve("plan-a", "root");
    await vi.waitFor(() => expect(planInputs.has("plan-a")).toBe(true), { timeout: 10_000 });
    const writer = planInputs.get("plan-a")!.writer, append = writer.append.bind(writer);
    const seen: { value: { branch: string; path: string | null; head: string } | null } = { value: null };
    vi.spyOn(writer, "append").mockImplementation(async batch => {
      const result = await append(batch);
      if (seen.value === null && writer.ledger.tasks.T1?.state === "integrating") {
        const slot = await executor.deps.slotsFor!("plan-a").get("integration");
        seen.value = { branch: git(fixture.repo, "rev-parse", value.integration.branch), path: slot?.path ?? null,
          head: git(value.integration.worktree, "rev-parse", "HEAD") };
      }
      return result;
    });
    // approve awaits ensureIntegration; no child can run before these resources exist.
    expect(git(fixture.repo, "rev-parse", value.integration.branch)).toBe(expected);
    const integration = await executor.deps.slotsFor?.("plan-a").get("integration");
    expect(integration?.path).toBe(value.integration.worktree);
    expect(git(value.integration.worktree, "rev-parse", "HEAD")).toBe(expected);
    releaseWork();
    executor.runtime.onRouterToolCall("root");
    await waitForChild(child, executor);
    expect(child.calls[0]?.cwd).toBe(join(fixture.slotsRoot, "plan-a", "slot-1"));
    await vi.waitFor(() => expect(seen.value).toEqual({ branch: expected, path: value.integration.worktree, head: expected }), { timeout: GIT_WORK_MS });
  }, LAUNCH_TEST_MS);

  it("keeps the slot excludes off the owner's checkout (#315)", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    await seed(fixture, plan(fixture));
    const { deps } = built(await boot(fixture.repo));
    const slot = await deps.slotsFor!("plan-a").acquire("plan-a", "plan:plan-a:T1", fixture.base);
    await mkdir(join(fixture.root, "git"), { recursive: true });
    await writeFile(join(fixture.root, "git", "ignore"), ".idea/\n"); // XDG_CONFIG_HOME
    for (const cwd of [fixture.repo, slot.path]) {
      for (const dir of [".idea", "node_modules"]) {
        await mkdir(join(cwd, dir), { recursive: true });
        await writeFile(join(cwd, dir, "local"), "local\n");
      }
    }
    const status = ["status", "--porcelain", "--untracked-files=all"];
    expect((await deps.slotGit!.run(status, { cwd: slot.path, timeoutMs: GIT_WORK_MS })).stdout.trim()).toBe("");
    expect((await deps.git.run(status, { cwd: fixture.repo, timeoutMs: GIT_WORK_MS })).stdout.trim()).toBe("?? node_modules/local");
  }, GIT_WORK_MS);

  it.each(["task", "wip"])("the runtime saves %s work through the slot runner (#315)", async kind => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture);
    value.tasks.T1 = assemblyTask("T1", {
      footprint: { writes: ["result.txt"], reads: [], confidence: "explicit", sources: ["path"] },
    });
    await seed(fixture, value);
    const child = scriptedRunner(tracked.clock, async request => {
      await mkdir(join(request.cwd, "node_modules"));
      await writeFile(join(request.cwd, "node_modules", "local"), "installed\n");
      await writeFile(join(request.cwd, "result.txt"), "verified work\n");
      return kind === "task" ? "DONE: wrote result.txt" : "ESCALATE: stuck";
    });
    const executor = built(await boot(fixture.repo, child.runner));
    expect(executor.deps.slotGit).not.toBe(executor.deps.git);
    const run = vi.spyOn(executor.deps.slotGit!, "run");
    child.capture();
    await executor.runtime.approve("plan-a", "root");
    executor.runtime.onRouterToolCall("root");
    await waitForChild(child, executor);
    const ref = kind === "task" ? value.integration.branch : wipRefName("plan-a", "T1");
    await vi.waitFor(() => expect(git(fixture.repo, "show", ref + ":result.txt")).toBe("verified work"), { timeout: GIT_WORK_MS });
    expect(run).toHaveBeenCalledWith(["add", "-A"], expect.objectContaining({ cwd: child.calls[0]!.cwd }));
    expect(git(fixture.repo, "diff", "--name-only", fixture.base, ref)).toBe("result.txt");
  }, LAUNCH_TEST_MS);

  it("A11: the assembly lease port finds a slot lease from the repository toplevel", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    await seed(fixture, plan(fixture));
    const plugin = await boot(fixture.repo), executor = built(plugin);
    const slot = await executor.deps.slotsFor?.("plan-a").acquire("plan-a", "plan:plan-a:T1", fixture.base);
    if (slot === undefined) throw new Error("no plan slot pool");
    expect(executor.deps.leaseRegistry.acquireWrite({ holderID: "plan:plan-a:T1", tree: slot.path, isChild: true,
      taskRef: "plan-a/T1", scope: "until-integrated" }, ["README.md"])).toEqual({ ok: true });
    const query = vi.spyOn(plugin.state.host!.leases!.registry, "planHolderOf");
    expect(executor.deps.leaseRegistry.holderOf("README.md")).toEqual({ holderID: "plan:plan-a:T1", taskRef: "plan-a/T1" });
    expect(query).toHaveBeenCalledWith(fixture.repo, "README.md");
    executor.deps.leaseRegistry.releaseTask("plan-a/T1");
    expect(executor.deps.leaseRegistry.holderOf("README.md")).toBeNull();
  }, 30_000);

  it("purge retries a partial gc through a closed pool before deleting the ledger", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    await seed(fixture, plan(fixture, "plan-a", "paused"));
    const plugin = await boot(fixture.repo), executor = built(plugin);
    await vi.waitFor(() => expect(planInputs.has("plan-a")).toBe(true), { timeout: 10_000 });
    const pool = executor.deps.slotsFor!("plan-a");
    const first = await pool.acquire("plan-a", "plan:plan-a:T1", fixture.base);
    const second = await pool.acquire("plan-a", "plan:plan-a:T2", fixture.base);
    const poolDeps = vi.mocked(poolModule.createSlotPool).mock.calls[0]?.[0];
    if (poolDeps === undefined) throw new Error("no slot pool was assembled");
    const rm = poolDeps.fs.rm.bind(poolDeps.fs);
    let blocked = true;
    vi.spyOn(poolDeps.fs, "rm").mockImplementation(async (path, options) => {
      if (blocked && path === first.path) throw new Error("blocked slot removal");
      await rm(path, options);
    });
    const partial = await pool.gc(async id => id === "plan-a");
    expect(partial.removed).toContain(second.path);
    expect(partial.reported).toContain(`${first.path}: blocked slot removal`);
    expect((await stat(first.path)).isDirectory()).toBe(true);
    await expect(stat(second.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(join(poolDeps.markersDir, "plan-a"))).toContain(`${first.slot}.json`);
    await expect(pool.acquire("plan-a", "plan:plan-a:T3", fixture.base)).rejects.toMatchObject({ code: "E_PLAN_STATE" });

    // The partial gc closed the facade; the abort's automatic collection retries through it while the slot is still blocked.
    await executor.runtime.abort("plan-a", "root");
    await executor.runtime.settled();
    expect((await stat(first.path)).isDirectory()).toBe(true);
    blocked = false;
    await executor.runtime.purge("plan-a", "root");
    await expect(stat(first.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await executor.deps.store.list()).toEqual([]);
    const markers = join(poolDeps.markersDir, "plan-a");
    await expect(stat(join(markers, `${first.slot}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(markers).catch((error: NodeJS.ErrnoException) => error.code), "plan-a marker directory after purge").toBe("ENOENT");
    await expect(stat(markers)).rejects.toMatchObject({ code: "ENOENT" });
    // QA-5.1-22: the complete gc of the purged plan leaves no empty `<root>\<planId>` behind.
    await expect(stat(join(fixture.slotsRoot, "plan-a"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("QA-5.1-22: purging an aborted plan that never had a slot creates no slots directory", async () => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    await seed(fixture, plan(fixture, "plan-a", "awaiting-approval"));
    const plugin = await boot(fixture.repo), executor = built(plugin);
    await executor.runtime.abort("plan-a", "root");
    await executor.runtime.settled();
    await executor.runtime.purge("plan-a", "root");
    expect(await executor.deps.store.list()).toEqual([]);
    await expect(stat(join(fixture.slotsRoot, "plan-a"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("A7: per-plan roots isolate slot-1; aborting passive B releases B, not active A", async () => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const a = plan(fixture, "plan-a", "running"); a.tasks.T1 = assemblyTask("T1");
    const b = plan(fixture, "plan-b", "paused");
    b.tasks.T1 = assemblyTask("T1", { state: "verified", slot: "slot-1", branch: "omr/plan-b/t/T1",
      footprint: { writes: ["b.txt"], reads: [], confidence: "explicit", sources: ["path"] },
      attempts: [{ ...openAttempt(1), outcome: "succeeded", verdict: "pass", endedAt: "2026-10-11T00:00:01.000Z" }] });
    await seed(fixture, a); await seed(fixture, b);
    const child = scriptedRunner(tracked.clock); child.capture();
    const plugin = await boot(fixture.repo, child.runner), executor = built(plugin);
    // Start recovers both plans, then plan-a's first launch: ~45 executor git calls (GIT_WORK_MS).
    await waitForChild(child, executor, GIT_WORK_MS);
    await vi.waitFor(() => expect(planInputs.has("plan-b")).toBe(true), { timeout: 10_000 });
    expect(await executor.runtime.status("plan-b", "root")).toContain("Refused:");
    const poolA = executor.deps.slotsFor!("plan-a"), poolB = executor.deps.slotsFor!("plan-b");
    const leaseB = await poolB.acquire("plan-b", "plan:plan-b:T1", fixture.base);
    expect(leaseB.path).toBe(join(fixture.slotsRoot, "plan-b", "slot-1"));
    expect(child.calls[0]?.cwd).toBe(join(fixture.slotsRoot, "plan-a", "slot-1"));
    const releaseA = vi.spyOn(poolA, "release"), releaseB = vi.spyOn(poolB, "release");
    await executor.runtime.abort("plan-b", "root");
    expect(releaseB).toHaveBeenCalledExactlyOnceWith("slot-1");
    expect(releaseA).not.toHaveBeenCalled();
    expect((await poolA.get("slot-1"))?.state).toBe("leased");
    expect(executor.deps.launcher.inFlight()).toHaveLength(1);
    expect(await poolB.get("slot-1")).toBeNull();
  }, 60_000);

  it.each(["completed", "aborted"] as const)("A6: %s collects exactly once after quiescence, keeping paused B's slots", async status => {
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    const a = plan(fixture, "plan-a", "paused");
    a.tasks.T1 = assemblyTask("T1", { kind: "manual", state: "done" });
    a.phases[0]!.gate = "passed"; // A passed but not yet tagged phase is explicitly not quiescent.
    const b = plan(fixture, "plan-b", "paused"); b.tasks.T1 = assemblyTask("T1", { kind: "manual", state: "ready" });
    await seed(fixture, a); await seed(fixture, b);
    const plugin = await boot(fixture.repo), executor = built(plugin);
    await vi.waitFor(() => expect(planInputs.has("plan-b")).toBe(true), { timeout: 10_000 });
    const poolB = executor.deps.slotsFor!("plan-b");
    const kept = await poolB.acquire("plan-b", "plan:plan-b:T1", fixture.base);
    const input = planInputs.get("plan-a");
    if (input === undefined) throw new Error("A was not attached");
    if (status === "aborted") await executor.runtime.abort("plan-a", "root");
    else {
      await input.writer.append([{ type: "status-changed", from: "paused", to: "running", reason: "test-resume" }]);
      executor.runtime.onRouterToolCall("root");
      await vi.waitFor(() => expect(input.writer.ledger.status).toBe("completed"), { timeout: 10_000 });
    }
    await executor.runtime.settled();
    if (status === "aborted") {
      // QA-5.1-7 (planTagsSettled): an aborted plan tags nothing, so quiescence alone collects it, passed-untagged phase and all.
      expect(collections.get("plan-a"), `plan-a status ${input.writer.ledger.status}`).toEqual([{ live: 0, open: 0, untagged: 1 }]);
      // A late tag on the collected plan must not collect it again.
      await input.writer.append([{ type: "phase-tagged", phaseId: "p1", tag: "omr/plan-a/phase/p1" }]);
    } else {
      // A completed plan's passed phase is not settled until tagged: no collection yet.
      expect(collections.get("plan-a") ?? [], `plan-a status ${input.writer.ledger.status}`).toEqual([]);
      await input.writer.append([{ type: "phase-tagged", phaseId: "p1", tag: "omr/plan-a/phase/p1" }]);
      await vi.waitFor(() => expect(collections.get("plan-a")).toEqual([{ live: 0, open: 0, untagged: 0 }]), { timeout: 10_000 });
    }
    for (let tick = 0; tick < 3; tick++) {
      executor.runtime.onRouterToolCall("root");
      await executor.runtime.settled();
    }
    expect(collections.get("plan-a")).toHaveLength(1);
    expect(collections.get("plan-b")).toBeUndefined();
    expect((await poolB.get(kept.slot))?.path).toBe(kept.path);
    expect((await poolB.get(kept.slot))?.state).toBe("leased");
  }, 30_000);

  it("A12: answering B- unpauses the phase and integrates its already queued verified task", async () => {
    const fixture = await repository();
    const tracked = await configure(fixture.root, fixture.slotsRoot);
    const value = plan(fixture); value.tasks.T1 = assemblyTask("T1", {
      footprint: { writes: ["result.txt"], reads: [], confidence: "explicit", sources: ["path"] },
    });
    await seed(fixture, value);
    let release = () => {};
    const hold = new Promise<void>(resolve => { release = resolve; });
    const child = scriptedRunner(tracked.clock, async request => {
      await hold;
      await writeFile(join(request.cwd, "result.txt"), "verified work\n");
      return "DONE: wrote result.txt";
    });
    const plugin = await boot(fixture.repo, child.runner), executor = built(plugin);
    child.capture(); await executor.runtime.approve("plan-a", "root"); executor.runtime.onRouterToolCall("root");
    await waitForChild(child, executor, GIT_WORK_MS);
    const input = planInputs.get("plan-a"), collab = collaborators.get("plan-a");
    if (input === undefined || collab === undefined) throw new Error("A collaborators missing");
    await input.writer.append([
      { type: "phase-paused", phaseId: "p1", paused: true, reason: "breaker" },
      { type: "inbox-added", item: { id: "B-1", kind: "breaker", severity: "blocking", taskId: "T1", text: "phase p1 circuit breaker",
        options: ["continue"], answer: null, createdAt: tracked.clock.iso() } },
    ]);
    release();
    await vi.waitFor(() => expect(input.writer.ledger.tasks.T1?.state).toBe("verified"), { timeout: 15_000 });
    await vi.waitFor(() => expect(collab.queue.queued()).toContain("T1"), { timeout: 5_000 });
    expect(input.writer.ledger.phases[0]?.paused).toBe(true);
    await executor.runtime.answer("plan-a", "B-1", "continue", "root");
    expect(input.writer.ledger.phases[0]?.paused).toBe(false);
    // Deliberately no resume/enqueue/lease-release nudge: answering the breaker must kick the real queue. Its rebase, check
    // and fast-forward are ~47 executor git calls (GIT_WORK_MS).
    await vi.waitFor(() => expect(input.writer.ledger.tasks.T1?.state).toBe("integrated"), { timeout: GIT_WORK_MS });
    // Completion may already have collected the worktree; the integration ref is the durable result.
    expect(git(fixture.repo, "show", `${value.integration.branch}:result.txt`)).toBe("verified work");
  }, 90_000);
});

/** The real `src/v2.ts` setup over a recording host: the tools and commands it registers, and what `/router` prompts. */
async function bootSetup(repo: string) {
  const tools = new Set<string>();
  const commands = new Map<string, { execute(invocation: unknown): Promise<void> }>();
  const prompts: string[] = [];
  const reg = async () => ({ dispose: async () => {} });
  const editors = {
    agent: { update() {} },
    command: { add(command: { name: string; execute(invocation: unknown): Promise<void> }) { commands.set(command.name, command); } },
    tool: { add(tool: { name: string }) { tools.add(tool.name); }, update() {} },
  };
  const ctx = {
    location: { directory: repo, project: { directory: repo } },
    agent: { reload: async () => {}, list: async () => ({ data: [] }), transform: async (cb: (editor: unknown) => void) => { cb(editors.agent); return reg(); } },
    command: { reload: async () => {}, transform: async (cb: (editor: unknown) => void) => { cb(editors.command); return reg(); } },
    tool: { transform: async (cb: (editor: unknown) => void) => { cb(editors.tool); return reg(); }, hook: reg, list: async () => [] },
    model: { list: async () => ({ data: [] }) },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, ...(sessionID === "root" ? {} : { parentID: "root" }) }),
      update: async () => {}, context: async () => [], synthetic: async () => {}, interrupt: async () => {}, move: async () => {},
      prompt: async (input: { text: string }) => { prompts.push(input.text); },
      hook: async () => reg(),
    },
    permission: { hook: reg },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
      while (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    } },
  };
  const dispose = await v2Plugin.setup(ctx as unknown as Plugin.Context);
  let disposal: Promise<void> | null = null;
  plugins.push(() => disposal ??= Promise.resolve(dispose?.()).then(() => undefined));
  return { tools, commands, async router(): Promise<string> {
    const router = commands.get("router");
    if (router === undefined) throw new Error("/router is not registered");
    prompts.length = 0;
    await router.execute({ sessionID: "root", prompt: { text: "" }, delivery: undefined });
    return prompts.join("\n");
  } };
}

// G-16: runs on every platform, driving the one platform seam where the executor is inert (off Windows, Linux and macOS).
describe("G-16: the plan executor on an unsupported platform (platform seam)", () => {
  afterEach(() => { platformModule.resetExecutorPlatformNotice(); });

  it("registers neither router_plan nor /plan, drops /plan from /router, looks no executor home up and logs one notice per process", async () => {
    platformModule.resetExecutorPlatformNotice();
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot);
    vi.spyOn(platformModule, "executorPlatformSupported").mockReturnValue(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const prepare = vi.spyOn(createModule, "prepareExecutor");
    const home = vi.spyOn(pathsModule, "resolveExecutorHome");
    const roles = vi.spyOn(roleAgentsModule, "registerRoleAgents");
    const first = await bootSetup(fixture.repo);
    // Roles mode is on at start (router_run is registered); only the executor surface is missing.
    expect(first.tools.has("router_run")).toBe(true);
    expect(first.tools.has("router_plan")).toBe(false);
    expect(first.commands.has("router")).toBe(true);
    expect(first.commands.has("plan")).toBe(false);
    const help = await first.router();
    expect(help).not.toBe("");
    expect(help).not.toContain("/plan");
    // Role registration ran with the executor treated as disabled: no git executor-home lookup, no slots root. The
    // repository's executor home is still denied from disk (QA-62C-1), before it exists (QA-62C-14).
    expect(roles).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ executorPlatform: false }));
    const registration = await roles.mock.results[0]?.value as Awaited<ReturnType<typeof roleAgentsModule.registerRoleAgents>>;
    expect(registration.registered).toContain("implementer");
    expect(registration.externalDirectoryDenied).toHaveLength(1);
    expect(registration.externalDirectoryDenied[0]).toMatch(/[\\/]\.git[\\/]omr-executor[\\/]\*$/);
    expect(registration.externalDirectory.some(pattern => pattern.includes(fixture.slotsRoot) || pattern.toLowerCase().includes(".omr-slots"))).toBe(false);
    expect(home).not.toHaveBeenCalled();
    // Start-up executor discovery did nothing.
    expect(prepare).not.toHaveBeenCalled();
    expect(runtimeModule.createExecutorRuntime).not.toHaveBeenCalled();
    expect(poolModule.createSlotPool).not.toHaveBeenCalled();
    expect(await readdir(join(fixture.repo, ".git"))).not.toContain("omr-executor");
    // A second instance in the same process logs no second notice.
    const second = await bootSetup(fixture.repo);
    expect(second.tools.has("router_plan")).toBe(false);
    const notices = warn.mock.calls.filter(call => JSON.stringify(call).includes(platformModule.EXECUTOR_PLATFORM_NOTICE));
    expect(notices).toHaveLength(1);
    expect(String(notices[0]?.[0])).toContain(`[router] ${platformModule.EXECUTOR_PLATFORM_NOTICE}`);
  }, 30_000);

  it.each([
    ["tiers", "enforce", "always"],
    ["roles", "off", "always"],
    ["roles", "enforce", "never"],
  ])("logs no notice when the config does not ask for the executor (delegation %s, leases %s, verify.require %s)", async (delegation, leases, verifyRequire) => {
    platformModule.resetExecutorPlatformNotice();
    const fixture = await repository();
    await configure(fixture.root, fixture.slotsRoot, delegation, leases, verifyRequire);
    vi.spyOn(platformModule, "executorPlatformSupported").mockReturnValue(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const plugin = await bootSetup(fixture.repo);
    expect(plugin.tools.has("router_plan")).toBe(false);
    expect(plugin.commands.has("plan")).toBe(false);
    expect(warn.mock.calls.filter(call => JSON.stringify(call).includes(platformModule.EXECUTOR_PLATFORM_NOTICE))).toEqual([]);
  }, 30_000);

  it("QA-62C-3 the once-per-process notice flag is process-global (globalThis registry symbol) and the reset clears it", () => {
    const key = Symbol.for("omr.executor.platformNotice.v1");
    const registry = globalThis as typeof globalThis & Record<symbol, unknown>;
    platformModule.resetExecutorPlatformNotice();
    expect(Object.hasOwn(registry, key)).toBe(false);
    const logger = { warn: vi.fn() };
    platformModule.warnExecutorPlatformOnce(logger);
    expect(registry[key]).toBe(true);
    platformModule.warnExecutorPlatformOnce(logger);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(`[router] ${platformModule.EXECUTOR_PLATFORM_NOTICE}`);
    // Another module copy reads the same flag: set by it, this copy logs nothing.
    platformModule.resetExecutorPlatformNotice();
    registry[key] = true;
    platformModule.warnExecutorPlatformOnce(logger);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    platformModule.resetExecutorPlatformNotice();
    expect(Object.hasOwn(registry, key)).toBe(false);
  });

  it("the seam's default is this process's platform, and win32, linux and darwin support the executor (#192)", () => {
    expect(platformModule.executorPlatformSupported())
      .toBe(process.platform === "win32" || process.platform === "linux" || process.platform === "darwin");
    for (const platform of ["win32", "linux", "darwin"] as const) expect(platformModule.executorPlatformSupported(platform)).toBe(true);
    for (const platform of ["freebsd", "openbsd", "aix", "sunos", "android", "cygwin", "haiku", "netbsd"] as const) {
      expect(platformModule.executorPlatformSupported(platform)).toBe(false);
    }
    expect(platformModule.EXECUTOR_PLATFORM_NOTICE).toBe("plan executor requires Windows, Linux or macOS; router_plan and /plan are not registered");
    expect(platformModule.EXECUTOR_PLATFORM_REASON).toBe("the plan executor requires Windows, Linux or macOS");
  });
});
