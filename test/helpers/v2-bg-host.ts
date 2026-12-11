/**
 * test/helpers/v2-bg-host.ts
 *
 * Phase 2.1 (task 2.1.8): a fake Claude Code v2 host for the background / lease integration tests. It drives the REAL plugin
 * (`src/index.ts`, `routerHost: "v2"`) behind the REAL adapter (`registerV2Hooks`). The host owns:
 *  - the tool hooks (`execute.before` / `execute.after`) and session hooks (`context`, `prompt`, `compaction`) the adapter registers;
 *  - an event queue the adapter's event loop consumes (`emit`), with a `drain` that waits until the loop took everything;
 *  - a session table (parent, directory), sessions whose `session.get` fails, and `session.context` results per child;
 *  - every `session.synthetic` call, recorded.
 * Nothing sleeps: waits are microtask turns or an explicit fake clock of the test.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { Hooks } from "@opencode-ai/plugin";
import { ROUTER_FINISH_ATTACH, type HeldResults } from "../../src/compat/background";
import { createV2Runtime, type V2Runtime } from "../../src/compat/v2-client";
import { createHostBudgetObserver, registerV2Hooks, V2_BACKGROUND_SETTLED } from "../../src/compat/v2-hooks";

/** The adapter's own host-budget observer, with `hook` awaited before each `settled` (`BootOptions.onHostBudgetSettle`). */
function settleHooked(observer: ReturnType<typeof createHostBudgetObserver>, hook: (child: string) => Promise<void>): ReturnType<typeof createHostBudgetObserver> {
  return new Proxy(observer, {
    get(target, key, receiver) {
      if (key !== "settled") return Reflect.get(target, key, receiver);
      return async (child: string, timeoutMs: number) => {
        await hook(child);
        return target.settled(child, timeoutMs);
      };
    },
  });
}
import ModelRouterPlugin from "../../src/index";
import { invalidateConfigCache, overridePath } from "../../src/router/config";
import { createPendingFileJournal, resolvePendingJournalDir, type PendingRecord } from "../../src/verify/pending";
import { removeDirWhenReleased } from "./remove-dir";
import type { V2Observations } from "../../src/compat/v2-observations";

export interface SessionSpec {
  parentID?: string;
  directory?: string;
  agent?: string;
}

export interface SyntheticCall {
  sessionID: string;
  text: string;
  description?: string;
  metadata?: Record<string, unknown>;
  resume?: boolean;
  /** How the fake host delivered the entry: a steer to a busy parent, a wake to an idle one. */
  delivery?: "steer" | "wake";
}

export interface ToolEvent {
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  tool: string;
  input?: unknown;
  status?: string;
  result?: unknown;
  error?: unknown;
}

type AnyHook = (event: never) => Promise<void>;

export interface BgHost {
  home: string;
  project: string;
  /** QA-2.1-8: the pending journal of this host (the durable per-user state dir inside `home`). */
  journalPath: string;
  sessions: Map<string, SessionSpec>;
  /** QA-2.1-25: sessions whose `session.get` lookup throws (a transient host failure) while they are in the set. */
  failingSessionLookups: Set<string>;
  /** `session.context(child)` answers; `undefined` = an empty context. */
  childContext: Map<string, unknown[]>;
  synthetic: SyntheticCall[];
  /** Count of `resume: true` entries delivered as a steer / as a wake. */
  deliveries: { steer: number; wake: number };
  /** From now on a `synthetic` call is recorded at once but answers only when the returned function is called. */
  holdSynthetic(): () => void;
  /** From now on a `synthetic` call is recorded, then rejects with `error` (the host refused the entry). */
  failSynthetic(error?: Error): void;
  /** Marks a session as mid-turn (busy) or idle for the delivery of `synthetic` entries. */
  setBusy(sessionID: string, busy: boolean): void;
  /** The held store the plugin's gate posts verdicts through (the sink the adapter attached). */
  heldSink: HeldResults;
  /** #191: what the adapter passed to the plugin's finish attach (`undefined` when it never attached). */
  attachInput: Readonly<Record<string, unknown>> | undefined;
  sessionHooks: Record<string, (event: never) => Promise<void>>;
  toolHooks: Record<string, (event: never) => Promise<void>>;
  hooks: Hooks;
  /** #174: the real v2 runtime the plugin and the adapter were given (only with `nativeSubagent`). */
  runtime: V2Runtime | undefined;
  /** `hostRunner`: every `session.interrupt` the host received, by session id, in order. */
  interrupts: string[];
  /** Queue a host event for the adapter's event loop. */
  emit(event: unknown): void;
  /** Resolves when the event loop consumed everything queued and settled its async work (bounded microtask turns). */
  drain(): Promise<void>;
  /**
   * `drain`, then waits for the adapter's background work in flight (verdict posts, recoveries, reloads; `V2_BACKGROUND_SETTLED`)
   * until none is left: what an adoption or a gate started, including its file writes, has finished. No timers.
   */
  settled(): Promise<void>;
  before(event: ToolEvent): Promise<ToolEvent>;
  after(event: ToolEvent): Promise<ToolEvent>;
  context(event: unknown): Promise<void>;
  dispose(): Promise<void>;
}

export interface BootOptions {
  observations?: V2Observations;
  /** Written to the global override file before anything reads the config. */
  overrides?: Record<string, unknown>;
  sessions?: Record<string, SessionSpec>;
  /** Extra `ctx.session` members (e.g. no `synthetic`). */
  omitSynthetic?: boolean;
  omitCompaction?: boolean;
  /** A previous process's pending.jsonl (JSON lines), written to `journalPath` by the real journal writer before boot. */
  journalText?: string;
  /** Re-use a home from an earlier boot (a restart). */
  home?: string;
  routerHost?: "v2" | "v1";
  /**
   * DF-1.1-1: opt-in native `subagent` tool. When set, `ctx.tool.list()` offers a stub `subagent` whose `execute` records
   * its args and the agent of the tool context the host received (the agent the host checks `subagent:<target>` for), and
   * the plugin gets the real v2 child runner (`createV2Runtime`) so graders launch through it. Off by default: every other
   * user of `bootBgHost` sees the host exactly as before.
   */
  nativeSubagent?: NativeSubagentStub;
  /**
   * Hands the adapter the plugin ports `src/v2.ts` wires (the outcome ingest, the budget snapshot, the executor child-guard port),
   * as a production host does. Off by default: every other user of `bootBgHost` sees the adapter exactly as before.
   */
  productionPorts?: boolean;
  /**
   * The runner path of an OpenCode 2.3+ host (the real 2.5.1 host, docs/qa/continuation/spike.md): a resume through the native
   * `subagent` stub is answered `running`, the child's new turn (the prompt, then `respond`'s completed text) is added to its history
   * with entry ids, and `session.wait` / `session.interrupt` exist (interrupts are recorded in `interrupts`). Off by default.
   */
  hostRunner?: boolean;
  /** Awaited before the adapter's host-budget settle of a child (`roleAfterCall`), with the child's id. Off by default. */
  onHostBudgetSettle?: (child: string) => Promise<void>;
}

/** One call of the stub native `subagent` tool: its args and the agent of the tool context it ran in. */
export interface NativeSubagentCall {
  args: Record<string, unknown>;
  agent: unknown;
  sessionID: unknown;
  /** QA-PDF12-5: the message and call ids of the tool context (what a host attaches a permission prompt to). */
  messageID: unknown;
  callID: unknown;
  /** #174: the tool context's `progress` (the host reports the child it created through it); absent when the context has none. */
  progress?: (metadata: Record<string, unknown>) => Promise<void>;
  /** The tool context's abort signal (the runner's combined signal); absent when the context has none. */
  signal?: AbortSignal;
}

export interface NativeSubagentStub {
  /** Every call, in order. */
  calls: NativeSubagentCall[];
  /** What a call answers; defaults to a host denial (the DF-1.1-1 symptom), so the gate ends UNVERIFIABLE without a child. */
  respond?(call: NativeSubagentCall): Promise<unknown>;
}

const saved = {
  HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ENFORCE: process.env.MODEL_ROUTER_ENFORCE, XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  BACKGROUND: process.env.MODEL_ROUTER_BACKGROUND,
};

export function restoreEnv(): void {
  for (const [key, value] of [
    ["HOME", saved.HOME], ["USERPROFILE", saved.USERPROFILE], ["MODEL_ROUTER_ENFORCE", saved.ENFORCE], ["XDG_STATE_HOME", saved.XDG_STATE_HOME],
    ["MODEL_ROUTER_BACKGROUND", saved.BACKGROUND],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  invalidateConfigCache();
}

export async function bootBgHost(options: BootOptions = {}): Promise<BgHost> {
  const home = options.home ?? mkdtempSync(join(tmpdir(), "omr-v2-bg-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // QA-2.1-8: the per-user pending journal dir (`resolvePendingJournalDir`) must resolve inside the test home on every platform
  // (a CI runner's own XDG_STATE_HOME would otherwise share one journal across tests). `restoreEnv` puts the old value back.
  process.env.XDG_STATE_HOME = join(home, ".local", "state");
  const project = join(home, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(dirname(overridePath()), { recursive: true });
  // QA-2.1-8: pending.jsonl lives in the durable per-user state dir (`resolvePendingJournalDir`), here inside the test's home (a
  // restart re-uses `options.home`). QA-2.1-26: the outcome store has its own dir, separate from the journal's, so a plugin that
  // fell back to a journal next to the outcome store would miss `journalPath` and the tests would see it.
  const journalDir = resolvePendingJournalDir({ homedir: home, platform: process.platform, xdgStateHome: process.env.XDG_STATE_HOME });
  const outcomes = join(home, "outcomes");
  const journalPath = join(journalDir, "pending.jsonl");
  const given = (options.overrides ?? {}) as { routing?: Record<string, unknown> };
  writeFileSync(overridePath(), JSON.stringify({ ...given, routing: { ...(given.routing ?? {}), outcomes: { path: outcomes } } }), "utf-8");
  invalidateConfigCache();

  const sessions = new Map<string, SessionSpec>(Object.entries(options.sessions ?? {}));
  const childContext = new Map<string, unknown[]>();
  const synthetic: SyntheticCall[] = [];
  let syntheticGate: Promise<void> | undefined;
  let syntheticFailure: Error | undefined;
  const busy = new Set<string>();
  const deliveries = { steer: 0, wake: 0 };
  const sessionHooks: Record<string, (event: never) => Promise<void>> = {};
  const toolHooks: Record<string, (event: never) => Promise<void>> = {};
  const queue: unknown[] = [];
  let wake = (): void => undefined;
  let waiting = false;
  const registrations: Array<{ dispose: () => Promise<void> }> = [];
  const register = () => {
    const value = { dispose: async () => undefined };
    registrations.push(value);
    return value;
  };
  const noop = async () => register();

  const failingSessionLookups = new Set<string>();
  let hostRunnerTurns = 0;
  const sessionGet = async ({ sessionID }: { sessionID: string }) => {
    if (failingSessionLookups.has(sessionID)) throw new Error(`session ${sessionID} lookup failed (fake host)`);
    const spec = sessions.get(sessionID);
    return {
      id: sessionID,
      ...(spec?.parentID === undefined ? {} : { parentID: spec.parentID }),
      ...(spec?.agent === undefined ? {} : { agent: spec.agent }),
      location: { directory: spec?.directory ?? project },
    };
  };

  const interrupts: string[] = [];
  // `hostRunner`: every history entry carries an id, as on a v2 host (the runner's resume marker is the newest one).
  const withIds = (entries: unknown[]): unknown[] => entries.map((entry, index) =>
    entry !== null && typeof entry === "object" && !("id" in entry) ? { id: `h-${index}`, ...entry } : entry);
  const session: Record<string, unknown> = {
    get: sessionGet,
    update: async () => undefined,
    context: async ({ sessionID }: { sessionID: string }) => {
      const entries = childContext.get(sessionID) ?? [];
      return options.hostRunner === true ? withIds(entries) : entries;
    },
    ...(options.hostRunner !== true ? {} : {
      wait: async () => undefined,
      interrupt: async ({ sessionID }: { sessionID: string }) => {
        interrupts.push(sessionID);
        return { interrupted: true };
      },
    }),
    prompt: async () => undefined,
    hook: async (name: string, cb: (event: never) => Promise<void>) => {
      if (name === "compaction" && options.omitCompaction === true) throw new Error("compaction hook unsupported");
      sessionHooks[name] = cb;
      return register();
    },
  };
  if (options.omitSynthetic !== true) {
    // A host delivers a `resume: true` entry as a steer to a parent that is mid-turn and as one wake to an idle parent.
    session.synthetic = async (input: SyntheticCall) => {
      const delivery = busy.has(input.sessionID) ? "steer" : "wake";
      if (input.resume === true) deliveries[delivery] += 1;
      synthetic.push({ ...input, delivery });
      if (syntheticGate !== undefined) await syntheticGate;
      if (syntheticFailure !== undefined) throw syntheticFailure;
    };
  }

  // DF-1.1-1: the opt-in native `subagent` tool (absent unless `nativeSubagent` is given, so the host is unchanged by default).
  const stub = options.nativeSubagent;
  const nativeTools = stub === undefined ? {} : {
    list: async () => [{
      id: "subagent",
      execute: async (args: Record<string, unknown>, toolContext: { agent?: unknown; sessionID?: unknown; messageID?: unknown; id?: unknown; progress?: unknown; signal?: unknown }) => {
        const progress = toolContext.progress;
        const call: NativeSubagentCall = {
          args, agent: toolContext.agent, sessionID: toolContext.sessionID, messageID: toolContext.messageID, callID: toolContext.id,
          ...(typeof progress === "function"
            ? { progress: async (metadata: Record<string, unknown>) => { await Reflect.apply(progress, toolContext, [metadata]); } }
            : {}),
          ...(toolContext.signal instanceof AbortSignal ? { signal: toolContext.signal } : {}),
        };
        stub.calls.push(call);
        if (stub.respond === undefined) throw new Error(`Tool.Error: Subagent denied: ${String(args.agent)}`);
        const resumed = args.sessionID;
        if (options.hostRunner !== true || typeof resumed !== "string") return stub.respond(call);
        // 2.3+: the host answers a resume `running`; the child's turn lands in its history, which the runner reads after `wait`.
        const answer = await stub.respond(call) as { output?: { status?: unknown; output?: unknown } } | undefined;
        const text = answer?.output?.status === "completed" && typeof answer.output.output === "string" ? answer.output.output : undefined;
        const turn = ++hostRunnerTurns;
        childContext.set(resumed, [
          ...withIds(childContext.get(resumed) ?? []),
          { id: `h-run-${turn}-user`, role: "user", content: [{ type: "text", text: String(args.prompt) }] },
          ...(text === undefined ? [] : [{ id: `h-run-${turn}-answer`, role: "assistant", content: [{ type: "text", text }], finish: "stop", time: { created: 1, completed: 2 } }]),
        ]);
        return { output: { sessionID: resumed, status: "running", output: "Working in the background" } };
      },
    }],
  };

  const ctx = {
    location: { directory: project, project: { directory: project } },
    agent: { reload: async () => undefined, list: async () => ({ data: [] }), transform: noop },
    command: { reload: async () => undefined, transform: noop },
    tool: {
      ...nativeTools,
      transform: noop,
      hook: async (name: string, cb: (event: never) => Promise<void>) => {
        toolHooks[name] = cb;
        return register();
      },
    },
    session,
    permission: { hook: noop },
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        signal.addEventListener("abort", () => wake(), { once: true });
        while (!signal.aborted) {
          if (queue.length > 0) yield queue.shift();
          else {
            waiting = true;
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            waiting = false;
          }
        }
      },
    },
  };

  if (options.journalText !== undefined) {
    // The previous process's journal, written by the real journal writer: it creates its directory itself (no mkdirSync
    // workaround) and every record has reached the file before the plugin boots. `journalText` is JSON lines.
    const previous = createPendingFileJournal(journalPath, { compactAtStart: false });
    for (const line of options.journalText.split("\n")) {
      if (line.trim() === "") continue;
      await previous.append(JSON.parse(line) as PendingRecord, { fsync: true });
    }
    await previous.flush();
  }

  // DF-1.1-1: with the native `subagent` stub, the real v2 runtime (as src/v2.ts builds it) runs the graders through it.
  const runtime = stub === undefined ? undefined : createV2Runtime(ctx as unknown as Parameters<typeof createV2Runtime>[0]);

  // `productionPorts`: the plugin ports src/v2.ts hands the adapter (each captured from the plugin's own callback, as there).
  type AdapterOptions = NonNullable<Parameters<typeof registerV2Hooks>[3]>;
  const ports: { ingest?: AdapterOptions["ingest"]; budgetSnapshot?: AdapterOptions["budgetSnapshot"]; executorChildGuard?: AdapterOptions["executorChildGuard"] } = {};
  // As src/v2.ts (its `routerHostBudget` and `onHostBudget`): the plugin's outcome folding reads the adapter's host-budget observer.
  let observeHostBudget: Parameters<NonNullable<AdapterOptions["onHostBudget"]>>[0] | undefined;
  const portCallbacks = options.productionPorts !== true ? {} : {
    routerHostBudget: (childSessionID: string, stepLimit: number | null) => observeHostBudget?.(childSessionID, stepLimit),
    routerOnIngest: (created: NonNullable<AdapterOptions["ingest"]>) => { ports.ingest = created; },
    routerOnBudgetSnapshot: (read: NonNullable<AdapterOptions["budgetSnapshot"]>) => { ports.budgetSnapshot = read; },
    routerOnExecutorChildGuard: (port: NonNullable<AdapterOptions["executorChildGuard"]>) => { ports.executorChildGuard = port; },
  };

  const hooks = await ModelRouterPlugin({
    ...portCallbacks,
    directory: project,
    worktree: project,
    project: {},
    serverUrl: new URL("http://localhost"),
    $: () => undefined,
    ...(options.routerHost === "v1" ? {} : { routerHost: "v2" }),
    routerObservations: options.observations,
    client: { session: { get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }) } },
    ...(runtime === undefined ? {} : { routerChildRunner: runtime.childRunner }),
  } as unknown as Parameters<typeof ModelRouterPlugin>[0]);

  // The sink the adapter hands the plugin's finish API: the gate's verdicts reach the held store through it.
  const attachFinish: unknown = Reflect.get(hooks, ROUTER_FINISH_ATTACH);
  let captured: HeldResults | undefined;
  let attachInput: Readonly<Record<string, unknown>> | undefined;
  // The attach slot is read-only on the plugin's hooks object, so the adapter gets a copy whose slot records the sink.
  const descriptors = Object.getOwnPropertyDescriptors(hooks);
  Reflect.deleteProperty(descriptors, ROUTER_FINISH_ATTACH);
  const seen: Hooks = Object.create(Object.getPrototypeOf(hooks), descriptors);
  if (typeof attachFinish === "function") {
    Object.defineProperty(seen, ROUTER_FINISH_ATTACH, {
      value: (input: { held: HeldResults } & Record<string, unknown>): unknown => {
        captured = input.held;
        attachInput = { ...input };
        return Reflect.apply(attachFinish, hooks, [input]);
      },
    });
  }

  const cleanup = await registerV2Hooks(ctx as unknown as Context, seen, runtime, {
    observations: options.routerHost === "v1" ? undefined : options.observations,
    ...(ports.ingest === undefined ? {} : { ingest: ports.ingest }),
    ...(ports.budgetSnapshot === undefined ? {} : { budgetSnapshot: ports.budgetSnapshot }),
    ...(ports.executorChildGuard === undefined ? {} : { executorChildGuard: ports.executorChildGuard }),
    ...(options.productionPorts !== true ? {} : { onHostBudget: (observe: Parameters<NonNullable<AdapterOptions["onHostBudget"]>>[0]) => { observeHostBudget = observe; } }),
    ...(options.onHostBudgetSettle === undefined ? {} : { hostBudget: settleHooked(createHostBudgetObserver(), options.onHostBudgetSettle) }),
  });

  const turns = async (n = 40): Promise<void> => {
    for (let i = 0; i < n; i += 1) await Promise.resolve();
  };
  const hook = (table: Record<string, (event: never) => Promise<void>>, name: string): AnyHook => {
    const found = table[name];
    if (found === undefined) throw new Error(`the adapter registered no ${name} hook`);
    return found;
  };
  const drain = async (): Promise<void> => {
    for (let i = 0; i < 200 && (queue.length > 0 || !waiting); i += 1) await turns(5);
    await turns();
  };
  const settleBackground: unknown = Reflect.get(cleanup, V2_BACKGROUND_SETTLED);
  if (typeof settleBackground !== "function") throw new Error("the adapter exposes no V2_BACKGROUND_SETTLED");
  const settled = async (): Promise<void> => {
    await drain();
    await (settleBackground as () => Promise<void>)();
    // What the settled work handed back to the event loop (a queued event, a post's continuation) is drained too.
    await drain();
  };
  let disposed = false;

  return {
    home,
    project,
    journalPath,
    sessions,
    failingSessionLookups,
    childContext,
    synthetic,
    deliveries,
    holdSynthetic() {
      let open: () => void = () => undefined;
      syntheticGate = new Promise<void>((resolve) => { open = resolve; });
      return () => {
        syntheticGate = undefined;
        open();
      };
    },
    failSynthetic(error = new Error("synthetic refused")) {
      syntheticFailure = error;
    },
    setBusy(sessionID, isBusy) {
      if (isBusy) busy.add(sessionID);
      else busy.delete(sessionID);
    },
    get heldSink(): HeldResults {
      if (captured === undefined) throw new Error("the plugin did not attach the finish API");
      return captured;
    },
    get attachInput(): Readonly<Record<string, unknown>> | undefined {
      return attachInput;
    },
    sessionHooks,
    toolHooks,
    hooks,
    runtime,
    interrupts,
    emit(event) {
      queue.push(event);
      wake();
    },
    drain,
    settled,
    async before(event) {
      await hook(toolHooks, "execute.before")(event as never);
      return event;
    },
    async after(event) {
      await hook(toolHooks, "execute.after")(event as never);
      return event;
    },
    async context(event) {
      await hook(sessionHooks, "context")(event as never);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      // QA-2.1-8: the queued events and the work they started settle first; the adapter's cleanup then waits (bounded) for its
      // background work in flight (verdict posts, recoveries); only then is the home (and the journal in it) removed.
      await drain();
      await cleanup();
      invalidateConfigCache();
      await removeDirWhenReleased(home);
    },
  };
}

/** `vi.fn`-free helper kept for symmetry with other harnesses. */
export const noopFn = vi.fn();
