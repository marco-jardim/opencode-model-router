// #192: the plan executor end to end on Linux (CI ubuntu) and macOS (PR4; no CI job: only `npm test` on a Mac). Nothing of
// the platform is mocked: the real platform gate, start-up discovery (the WSL guard with this host's own seams), the
// default slots root under the home directory (`<real home>/.omr-slots`, mode 0700), and the real pool, launcher,
// provisioner, runtime, integration queue and checks on a real repository. Only the host child and the plan-task verifier
// are scripted. POSIX only: the assembled suites (v2-executor-assembly, v2-executor-resume) run on Windows, Linux and
// macOS, and the platform seam covers the inert platforms. On macOS the temp root is canonicalised (`/var/folders/…` is
// `/private/var/folders/…`), as the default slots root is.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "@opencode/plugin/promise/plugin";
import { registerV2Hooks, type V2Executor } from "../../../src/compat/v2-hooks";
import { createV2Runtime } from "../../../src/compat/v2-client";
import ModelRouterPlugin from "../../../src/index";
import { createExecutor, createExecutorAccess, prepareExecutor } from "../../../src/executor/create";
import * as ledgerModule from "../../../src/executor/ledger";
import * as runtimeModule from "../../../src/executor/runtime";
import * as platformModule from "../../../src/executor/platform";
import { defaultSlotsDir } from "../../../src/executor/slots/pool";
import { SLOTS_ROOT_DIRNAME } from "../../../src/executor/slots/root";
import {
  executorDefaults, isLedgerV1, ledgerViolations, type ChildRunner, type ChildRunRequest, type ExecutorChildGuardPort,
  type LedgerV1, type RetainedContextInfo, type TaskNode,
} from "../../../src/executor/types";
import * as configModule from "../../../src/router/config";
import { invalidateConfigCache, validateConfig } from "../../../src/router/config";
import type { RouterPlanArgs } from "../../../src/executor/tool";
import { buildDraft, holderOf, taskNode } from "../../fixtures/cpx/ledger/builders";
import { removeDirWhenReleased } from "../../helpers/remove-dir";

const executors: V2Executor[] = [];
const plugins: Array<() => Promise<void>> = [];
const roots: string[] = [];
const assembledDeps: runtimeModule.RuntimeDeps[] = [];
const realRuntime = runtimeModule.createExecutorRuntime;
afterEach(async () => {
  for (const dispose of plugins.splice(0).reverse()) await dispose();
  for (const executor of executors.splice(0).reverse()) {
    await executor.runtime.dispose();
    await executor.launcher.dispose();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  assembledDeps.length = 0;
  invalidateConfigCache();
  for (const root of roots.splice(0)) await removeDirWhenReleased(root);
}, 30_000);

const TEST_MS = 60_000;
const WAIT_MS = 20_000;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=", "-c", "commit.gpgSign=false", ...args],
    { cwd, encoding: "utf8", timeout: 10_000, stdio: "pipe" }).trim();
}

/** A real repository at `<root>/repo`; `<root>` is also the home directory (HOME), so the default slots root is under it. */
async function fixture() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omr-linux-e2e-")));
  roots.push(root);
  for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) vi.stubEnv(key, root);
  vi.stubEnv("MODEL_ROUTER_ENFORCE", "1");
  const repo = join(root, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Executor Test");
  git(repo, "config", "user.email", "executor@example.invalid");
  // No manifest: auto provisioning installs nothing and auto integration checks find none, without the network.
  await writeFile(join(repo, "README.md"), "linux e2e fixture\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "fixture");
  return { root, repo: realpathSync.native(repo), base: git(repo, "rev-parse", "HEAD") };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Roles mode with enforced leases and verification, and no `routing.executor.slotsDir`: the default root applies. */
async function configure(): Promise<void> {
  const bundled = JSON.parse(await readFile(new URL("../../../tiers.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const config = validateConfig({ ...bundled, activePreset: "fixture", defaultTier: "medium", presets: { fixture: {
    fast: { model: "fixture/fast", description: "fixture fast", costRatio: 1 },
    medium: { model: "fixture/medium", description: "fixture medium", costRatio: 2 },
    heavy: { model: "fixture/heavy", description: "fixture heavy", costRatio: 3 },
  } }, routing: { delegation: "roles", leases: { mode: "enforce" },
    executor: { land: "manual", phaseSuite: "off", batchMax: 1, wakeDebounceMs: 1000 } },
    enforcement: { verify: { require: "always" } } });
  vi.spyOn(configModule, "loadConfig").mockReturnValue(config);
  vi.spyOn(runtimeModule, "createExecutorRuntime").mockImplementation((deps) => {
    assembledDeps.push(deps);
    return realRuntime(deps);
  });
}

function plan(f: Fixture, id = "plan-a"): LedgerV1 {
  const value = buildDraft(0, id);
  value.status = "awaiting-approval";
  value.repo = { ...value.repo, key: `key-${id}`, toplevel: f.repo, baseCommit: f.base };
  value.planPath = join(f.repo, "PLAN.md");
  value.orchestrator.sessionID = "root";
  // As compile stores it with `slotsDir: null`: the default root's plan directory.
  const slotsDir = defaultSlotsDir(f.repo, id);
  value.config = { ...executorDefaults(), slotsDir, phaseSuite: "off", land: "manual", batchMax: 1 };
  value.integration = { branch: `omr/${id}/integration`, worktree: join(slotsDir, "integration"), head: f.base };
  return value;
}

async function seed(f: Fixture, value: LedgerV1): Promise<void> {
  expect(ledgerViolations(value)).toEqual([]);
  expect(isLedgerV1(value)).toBe(true);
  const prepared = await prepareExecutor(f.repo);
  if (!prepared.ok) throw new Error(prepared.reason);
  const store = ledgerModule.createLedgerStore({ home: prepared.home });
  const writer = await store.create(value, holderOf(value.orchestrator.sessionID, process.pid, hostname()));
  await writer.close();
}

/** A host child that runs `work` in its slot and ends with its text. */
function scriptedRunner(work: (request: ChildRunRequest) => Promise<string>) {
  const clock = ledgerModule.createNodeClock();
  const contexts = new Map<string, RetainedContextInfo>();
  const listeners = new Set<(context: RetainedContextInfo) => void>();
  const calls: ChildRunRequest[] = [];
  const runner: ChildRunner = {
    bootID: "0123456789abcdef", retainedContext: (id) => contexts.get(id) ?? null,
    onContextCaptured: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose: async () => {},
    async run(request) {
      calls.push(request);
      const sessionID = `linux-child-${calls.length}-${clock.randomHex(8)}`;
      await request.onCreated(sessionID);
      await request.onConfirmed?.(sessionID);
      return { sessionID, text: await work(request) };
    },
  };
  return { runner, calls, capture(sessionID = "root") {
    const context: RetainedContextInfo = { sessionID, callID: "linux-call", messageID: "linux-message", agent: "build",
      capturedAt: clock.iso(), bootID: runner.bootID, epoch: (contexts.get(sessionID)?.epoch ?? 0) + 1 };
    contexts.set(sessionID, context);
    for (const listener of listeners) listener(context);
  } };
}

/** The plugin and the v2 adapter as src/v2.ts wires them, with the real start-up discovery. */
async function boot(repo: string, runner: ChildRunner) {
  const access = createExecutorAccess();
  const prepared = await prepareExecutor(repo);
  const reg = async () => ({ dispose: async () => {} });
  const editors = { agent: { update() {} }, command: { add() {} }, tool: { add() {} } };
  const ctx = {
    location: { directory: repo, project: { directory: repo } },
    agent: { reload: async () => {}, list: async () => ({ data: [] }), transform: async (cb: (editor: unknown) => void) => { cb(editors.agent); return reg(); } },
    command: { reload: async () => {}, transform: async (cb: (editor: unknown) => void) => { cb(editors.command); return reg(); } },
    tool: { transform: async (cb: (editor: unknown) => void) => { cb(editors.tool); return reg(); }, hook: reg,
      list: async () => [{ id: "subagent", execute: async () => ({ output: { sessionID: "unused", text: "DONE:" } }) }] },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, ...(sessionID === "root" ? {} : { parentID: "root" }) }),
      update: async () => {}, context: async () => [], prompt: async () => {}, synthetic: async () => {}, interrupt: async () => {}, move: async () => {},
      hook: async () => reg(),
    },
    permission: { hook: reg },
    event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
      while (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    } },
  };
  const v2 = createV2Runtime(ctx as unknown as Parameters<typeof createV2Runtime>[0], { bootID: "0123456789abcdef" });
  let executorChildGuard: ExecutorChildGuardPort | undefined;
  const hooks = await ModelRouterPlugin({ directory: repo, worktree: repo, routerHost: "v2", client: v2.client,
    routerExecutor: access, routerOnExecutorChildGuard: (port: ExecutorChildGuardPort) => { executorChildGuard = port; },
  } as unknown as Parameters<typeof ModelRouterPlugin>[0]);
  const state: { executor: V2Executor | null } = { executor: null };
  const dispose = await registerV2Hooks(ctx as unknown as Context, hooks, v2, {
    ...(executorChildGuard ? { executorChildGuard } : {}),
    slotVerifier: { verify: async () => ({ verdict: "pass", findings: "", ref: "linux-proof" }) },
    executor: (host) => {
      const executor = createExecutor({ routerHost: "v2", directory: repo }, { host: { ...host, runner, knownAgent: () => true }, prepared, access });
      state.executor = executor ?? null;
      if (executor != null) executors.push(executor);
      return executor ?? null;
    },
  });
  let disposal: Promise<void> | null = null;
  plugins.push(() => disposal ??= dispose());
  const tools = (hooks as unknown as { tool: Record<string, { execute(args: RouterPlanArgs, context: { sessionID: string; directory: string }): Promise<string> }> }).tool;
  return { access, prepared, state, tools, deps: assembledDeps[assembledDeps.length - 1] ?? null };
}

function task(id: string, patch: Partial<TaskNode> = {}): TaskNode {
  return taskNode(id, { route: { line: "[route class=implement needs=edit tier=fast]", role: "implementer", tier: "fast", pin: false }, ...patch });
}

const POSIX_HOST = process.platform === "darwin" ? "macOS" : "Linux";

describe.runIf(process.platform === "linux" || process.platform === "darwin")(`#192 the plan executor on ${POSIX_HOST}, end to end`, () => {
  it("is registered with no platform notice, runs a task in a slot under <real home>/.omr-slots and integrates it", async () => {
    const f = await fixture();
    await configure();
    const warn = vi.spyOn(console, "warn");
    expect(platformModule.executorPlatformSupported()).toBe(true);
    const value = plan(f);
    value.tasks.T1 = task("T1", { footprint: { writes: ["linux.txt"], reads: [], confidence: "explicit", sources: ["path"] } });
    await seed(f, value);
    const child = scriptedRunner(async (request) => {
      await writeFile(join(request.cwd, "linux.txt"), "written in a Linux slot\n");
      return "DONE: wrote linux.txt";
    });
    const plugin = await boot(f.repo, child.runner);
    // Start-up discovery ran (this CI host is no WSL, so the guard lets the repository through).
    expect(plugin.prepared).toEqual({ ok: true, toplevel: f.repo, home: join(realpathSync.native(join(f.repo, ".git")), "omr-executor") });
    expect(plugin.tools).toHaveProperty("router_plan");
    if (plugin.state.executor === null || plugin.deps === null) throw new Error(plugin.access.unavailable());
    const executor = { ...plugin.state.executor, deps: plugin.deps };
    expect(warn.mock.calls.filter((call) => JSON.stringify(call).includes(platformModule.EXECUTOR_PLATFORM_NOTICE))).toEqual([]);

    child.capture();
    await executor.runtime.approve("plan-a", "root");
    executor.runtime.onRouterToolCall("root");
    await vi.waitFor(async () => {
      const ledger = await executor.deps.store.read("plan-a");
      expect(ledger.tasks.T1?.state, JSON.stringify({ status: ledger.status, task: ledger.tasks.T1, inbox: ledger.inbox })).toBe("integrated");
    }, { timeout: WAIT_MS });

    // The slot lived in the default root under the (canonical) home directory, which is private. f.root is a native real
    // path, so on macOS it is the /private/var/… spelling the pool requires of its slots directory.
    const slotsRoot = join(f.root, SLOTS_ROOT_DIRNAME);
    expect(realpathSync.native(slotsRoot)).toBe(slotsRoot);
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0]!.cwd.startsWith(`${join(slotsRoot, "plan-a")}/`)).toBe(true);
    expect((await stat(slotsRoot)).mode & 0o777).toBe(0o700);
    // The work landed on the integration branch, once, with its attempt trailer; the checkout's branch did not move.
    expect(git(f.repo, "show", "omr/plan-a/integration:linux.txt")).toBe("written in a Linux slot");
    expect(git(f.repo, "rev-list", "--count", `${f.base}..omr/plan-a/integration`)).toBe("1");
    expect(git(f.repo, "log", "-1", "--format=%B", "omr/plan-a/integration")).toContain("Omr-Attempt: plan-a/T1/1/");
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(f.base);
  }, TEST_MS);
});
