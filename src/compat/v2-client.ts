import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { ResumeRejectedError, type ChildSessionRequest, type ChildSessionRunner } from "./child-session";
import { historyHasEntry, lastAssistantReply, newestEntryId } from "./child-history";
import { markRunnerDispatch, runnerDescription } from "../router/sessions";
import {
  ContextSupersededError,
  type ChildRunner,
  type ContextRef,
  type RetainedContextInfo,
} from "../executor/types";

/**
 * A detached run (3.1.5, memo M30): pinned to a context the executor captured earlier (`context`), owned by the
 * executor's own `signal`, and never forwarding progress to the parent call. With `detached` absent the request is
 * the plain one. `model.variant` also accepts `null`, the executor's spelling of "no variant".
 */
export type V2RunRequest = Omit<ChildSessionRequest, "model"> & {
  model?: { providerID: string; modelID: string; variant?: string | null };
  detached?: true;
  context?: ContextRef;
};

/** The v2 runner: the legacy child-session surface, the executor's `ChildRunner`, and pinning of retained contexts. */
export type V2ChildRunner = ChildSessionRunner & ChildRunner & {
  /** Keeps the session's retained context out of the LRU until the returned function is called. Nests. */
  pin(sessionID: string): () => void;
};

export interface V2RuntimeOptions {
  /** Tests only: fixes the process identity (16 lowercase hex). */
  bootID?: string;
  /** Tests only: the clock behind `RetainedContextInfo.capturedAt` and the runner-child registry's expiry. */
  now?: () => number;
  /** Tests only: overrides {@link RESUME_MARKER_TIMEOUT_MS}. */
  resumeMarkerTimeoutMs?: number;
}

export const V2_GRADER_AGENT = "model-router-grader";
const RETAINED_CONTEXT_LIMIT = 500;
/** How long a delegation waits for the host to remove a child it started by mistake before it reports the error. */
export const STRAY_CLEANUP_TIMEOUT_MS = 2_000;
const PENDING_RESULT_ERROR = "[model-router] native subagent did not return a completed child result; verification cannot use a pending result";
/**
 * #167: how long a resume reads its child's history for the marker before it goes on without one. A plan-executor resume
 * runs inside the executor's 30 s confirmation window (LAUNCH_CONFIRM_TIMEOUT_MS, armed before the runner is called and
 * settled by the resumed child's first step), so a slow read must not spend it.
 */
export const RESUME_MARKER_TIMEOUT_MS = 5_000;
/**
 * #174: how long, and how many, of the children this runner started (or resumed) stay known after their run ends. Since
 * OpenCode 2.3.0 the host reports every finished child to its parent, after the runner removed it too; the context hook asks
 * `isRunnerChild` so that report never shows the orchestrator the child's raw text.
 */
export const RUNNER_CHILD_TTL_MS = 60 * 60 * 1000;
export const MAX_RUNNER_CHILDREN = 1000;

/**
 * #167: `promise`, or a rejection with `signal.reason` as soon as `signal` aborts. The promise adapter of `@opencode/plugin`
 * (2.0.31 to 2.4.1) ignores request options, so a host call given `{ signal }` is not cancelled there; this ends the wait for it
 * anyway. A later settlement of the abandoned promise is absorbed (no unhandled rejection), and the listener is removed.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}

/** The small v1 client surface still used by the shared hooks. */
/** Why a runtime's lifetime ended: OpenCode disposed this plugin instance. */
export const ROUTER_DISPOSED_REASON = "this router plugin instance was disposed (OpenCode reloaded the plugin or evicted its location)";
/**
 * A router tool call that reached a disposed runtime. The adapter's cleanup disposes the runtime before the tool registrations
 * (v2-hooks.ts `cleanup`), so the host can still route a call here in between: it is refused before it starts, and says so.
 */
export const ROUTER_DISPOSED_TOOL_TEXT = `[router] Not run: ${ROUTER_DISPOSED_REASON} before this tool call started; nothing ran. Call the tool again.`;

/** The lifetime's abort reason, and what a call that reached a disposed runtime throws (never an anonymous AbortError). */
export class RouterDisposedError extends Error {
  constructor(message: string = ROUTER_DISPOSED_REASON) {
    super(message);
    this.name = "RouterDisposedError";
  }
}

export function createV2Runtime(ctx: Plugin.Context, options: V2RuntimeOptions = {}) {
  type ToolScope = { context: ToolContext; active: boolean; info: RetainedContextInfo };
  const refOf = (info: RetainedContextInfo): ContextRef => ({ bootID: info.bootID, epoch: info.epoch, callID: info.callID });
  const nowMs = options.now ?? Date.now;
  const markerTimeoutMs = options.resumeMarkerTimeoutMs ?? RESUME_MARKER_TIMEOUT_MS;
  const currentTool = new AsyncLocalStorage<ToolScope>();
  const retainedContexts = new Map<string, ToolScope>();
  const lifetime = new AbortController();
  const childSystems = new Map<string, string>();
  const activeChildren = new Map<string, AbortController>();
  /** Identifies this runtime instance; part of every captured context identity (memo 3.1.1 M21). */
  const bootID = options.bootID ?? randomBytes(8).toString("hex");
  /** One counter per instance, shared by all sessions, so `<bootID>:<epoch>` is unique. */
  let captureEpoch = 0;
  /** Sessions whose retained context the LRU must not evict (M23); a count per session so pins nest. */
  const pinned = new Map<string, number>();
  const captureListeners = new Set<(info: RetainedContextInfo) => void>();
  /**
   * #174: the children this runner started or resumed (a stray the host started instead too), each until when it is known.
   * Noted when the runner learns the id and again when the run ends; never dropped by the child's removal or deletion (the
   * host reports it to the parent after that). Bounded: RUNNER_CHILD_TTL_MS after the last note, MAX_RUNNER_CHILDREN oldest first out.
   */
  const runnerChildren = new Map<string, number>();
  const noteRunnerChild = (sessionID: string): void => {
    runnerChildren.delete(sessionID);
    runnerChildren.set(sessionID, nowMs() + RUNNER_CHILD_TTL_MS);
    for (const old of runnerChildren.keys()) {
      if (runnerChildren.size <= MAX_RUNNER_CHILDREN) break;
      runnerChildren.delete(old);
    }
  };

  const interrupt = async (sessionID: string, signal?: AbortSignal) => {
    activeChildren.get(sessionID)?.abort();
    return ctx.session.interrupt({ sessionID }, signal ? { signal } : undefined);
  };

  const client = {
    session: {
      async get(input: { path: { id: string }; signal?: AbortSignal }) {
        return { data: await ctx.session.get({ sessionID: input.path.id }, input.signal ? { signal: input.signal } : undefined) };
      },
      async abort(input: { path: { id: string }; signal?: AbortSignal }) {
        return { data: await interrupt(input.path.id, input.signal) };
      },
    },
    config: {
      async providers() {
        const location = { directory: ctx.location.directory };
        const [providers, models, defaultModel] = await Promise.all([
          ctx.provider.list({ location }),
          ctx.model.list({ location }),
          ctx.model.default({ location }),
        ]);
        return {
          data: {
            providers: providers.data.map(provider => ({
              id: provider.id,
              name: provider.name,
              models: Object.fromEntries(models.data
                .filter(model => model.providerID === provider.id && model.enabled)
                // `id` and `status` are what the v1 shape had; the rest lets the cost doctor (Phase 2.4) read the SAME call instead of a second
                // `model.list` (QA-2.4-3). v1 consumers (`normalizeCatalog`) ignore the extra fields.
                .map(model => [model.id, {
                  id: model.id,
                  status: model.status,
                  enabled: model.enabled,
                  family: model.family,
                  capabilities: model.capabilities,
                  cost: model.cost,
                  variants: model.variants,
                  limit: model.limit,
                }])),
            })),
            default: defaultModel.data
              ? { [defaultModel.data.providerID]: defaultModel.data.id }
              : {},
          },
        };
      },
    },
    // v2 has no app.log endpoint. createPluginLogger uses its console fallback.
  };

  /**
   * Stop and remove a child the host started that no caller knows (QA-2.3-5). Bounded (QA-2.3-R2-3): resolves with ""
   * when it is gone, otherwise with a sentence for the error (a failure, or a removal still running after
   * STRAY_CLEANUP_TIMEOUT_MS, which then finishes or fails in the background without anyone waiting for it). Never rejects.
   */
  const removeStray = async (sessionID: string): Promise<string> => {
    const removal = childRunner.dispose(sessionID).then(
      () => "",
      (error: unknown) => `; removing it failed (${error instanceof Error ? error.message : String(error)})`,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(`; removing it did not finish within ${STRAY_CLEANUP_TIMEOUT_MS} ms and may still be running`), STRAY_CLEANUP_TIMEOUT_MS);
      if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
    });
    try {
      return await Promise.race([removal, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  const childRunner: V2ChildRunner = {
    bootID,
    retainedContext(sessionID) {
      return retainedContexts.get(sessionID)?.info ?? null;
    },
    onContextCaptured(listener) {
      captureListeners.add(listener);
      return () => { captureListeners.delete(listener); };
    },
    pin(sessionID) {
      pinned.set(sessionID, (pinned.get(sessionID) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (pinned.get(sessionID) ?? 1) - 1;
        if (left > 0) pinned.set(sessionID, left);
        else pinned.delete(sessionID);
      };
    },
    async run(request: V2RunRequest) {
      lifetime.signal.throwIfAborted();
      const detached = request.detached === true;
      // #174: every child of this run is recorded as the runner's own, unless the caller says its reports are not the runner's.
      const internal = request.internal !== false;
      const noteChild = (sessionID: string): void => { if (internal) noteRunnerChild(sessionID); };
      let detachedScope: ToolScope | undefined;
      if (detached) {
        // The executor's pinned capture, checked before any host call (memo M30.3): it is the retained entry or nothing.
        const wanted = request.context;
        if (!wanted || !request.signal || !request.parentSessionID) {
          throw new Error("[model-router] a detached child run requires a parent session, a pinned context and a signal");
        }
        const entry = retainedContexts.get(request.parentSessionID);
        if (!entry || entry.info.bootID !== wanted.bootID || entry.info.epoch !== wanted.epoch || entry.info.callID !== wanted.callID) {
          throw new ContextSupersededError(wanted, entry ? refOf(entry.info) : null);
        }
        detachedScope = entry;
      }
      const current = currentTool.getStore();
      // A shared background worker can run in a different caller's async
      // scope. Only a real context previously observed for the requested
      // parent may authorize that dispatch; never manufacture call/message IDs.
      const scope = detachedScope ?? (request.parentSessionID && request.parentSessionID !== current?.context.sessionID
        ? retainedContexts.get(request.parentSessionID)
        : current);
      if (!scope) throw new Error("[model-router] v2 child dispatch requires an active tool context or a retained context matching its parent");
      const toolContext = scope.context;
      // Retained-scope permission prompts remain attributed to the originating
      // real call IDs, never fabricated replacements.
      const native = (await ctx.tool.list()).find(tool => tool.id === "subagent");
      if (!native) throw new Error("[model-router] OpenCode v2's native subagent tool is unavailable");
      const controller = new AbortController();
      // Deferred verification outlives its originating tool call. Its own
      // deadline and plugin lifetime govern cancellation once that call ends.
      const signal = AbortSignal.any([
        lifetime.signal, controller.signal,
        ...(scope.active && !detached ? [toolContext.signal] : []),
        ...(request.signal ? [request.signal] : []),
      ]);
      signal.throwIfAborted();
      const resumeID = request.resumeSessionID;
      let resumeMarker: string | undefined;
      if (resumeID !== undefined) {
        // The host resumes any session id it is given, so ours checks that the child exists and belongs to the
        // calling session before anything is sent. Whatever the lookup says other than "my child", the caller
        // falls back to a fresh child.
        const parent = scope.context.sessionID;
        let info: { parentID?: unknown } | undefined;
        try {
          info = await ctx.session.get({ sessionID: resumeID }, { signal });
        } catch (error) {
          signal.throwIfAborted();
          throw new ResumeRejectedError(resumeID, `session lookup failed (${error instanceof Error ? error.message : String(error)})`);
        }
        if (info?.parentID !== parent) throw new ResumeRejectedError(resumeID, `it is not a child of session ${parent}`);
        // #167: the newest entry before this run, so a waited result is read only from what the run adds (the previous
        // turn's answer stays in the history). Unreadable, or not read within RESUME_MARKER_TIMEOUT_MS, means no marker: a
        // foreground result does not need one.
        const markerDeadline = new AbortController();
        const markerTimer = setTimeout(() => markerDeadline.abort(new Error("[model-router] the resumed child's history was not read in time")), markerTimeoutMs);
        if (typeof markerTimer === "object" && typeof markerTimer.unref === "function") markerTimer.unref();
        const markerSignal = AbortSignal.any([signal, markerDeadline.signal]);
        try {
          resumeMarker = newestEntryId(await untilAborted(ctx.session.context({ sessionID: resumeID }, { signal: markerSignal }), markerSignal));
        } catch {
          signal.throwIfAborted();
        } finally {
          clearTimeout(markerTimer);
        }
      }
      // A resumed child is known up front: the host does not create one, and a progress event for another id is an error.
      let childID: string | undefined = resumeID;
      let confirmed = false;
      const confirmChild = async (sessionID: string): Promise<void> => {
        if (confirmed) return;
        confirmed = true;
        await request.onConfirmed?.(sessionID);
      };
      /** Set when the host answered a resume with another child; thrown from `run` whatever the host made of the progress error. */
      let strayResume: ResumeRejectedError | undefined;
      if (resumeID !== undefined) {
        noteChild(resumeID);
        activeChildren.set(resumeID, controller);
        if (request.system) childSystems.set(resumeID, request.system);
      }
      const model = request.model;
      // 2.2 / 2.3 single writer (QA-2.2-1): announce the native call to the 2.2 dispatch router, which must leave it alone
      // (this runner has chosen the agent and model#variant, writes the attempt's row and registers the child itself). Measured on 2.0.22
      // (Phase 3.2, H4): the host runs no plugin tool hook for a call made through `ctx.tool.list()`, so the router never sees it and the
      // mark is withdrawn below unconsumed; it is defensive, for a host that does hook such calls.
      let withdrawMark: (() => void) | undefined;
      let service: ReturnType<NonNullable<ChildSessionRequest["service"]>["start"]>;
      let serviceAttempted = false;
      const startService = (): void => {
        if (serviceAttempted || request.service === undefined) return;
        serviceAttempted = true;
        try {
          request.onServiceStart?.();
          // Native progress brackets a prompt, not provider attempts. This API exposes no retry/startup
          // boundaries inside execute, so its elapsed time is insufficient intrinsic-service evidence.
          service = request.service.start("service-unattributed", "grading");
        } catch { /* Diagnostics only. */ }
      };
      try {
        // A resumed child is registered here, before the host can run it, exactly like a created one is in `progress`.
        if (resumeID !== undefined) {
          await request.onCreated(resumeID);
          signal.throwIfAborted();
          startService();
        }
        withdrawMark = markRunnerDispatch({ parentSessionID: toolContext.sessionID, agent: request.agent ?? V2_GRADER_AGENT, prompt: request.prompt });
        const result = await native.execute({
          agent: request.agent ?? V2_GRADER_AGENT,
          description: runnerDescription(request.agent),
          prompt: request.prompt,
          ...(model ? { model: `${model.providerID}/${model.modelID}${model.variant ? `#${model.variant}` : ""}` } : {}),
          ...(resumeID !== undefined ? { sessionID: resumeID } : {}),
          background: false,
        }, {
          ...toolContext,
          signal,
          async progress(metadata) {
            const sessionID = metadata.sessionID;
            if (typeof sessionID === "string" && sessionID !== childID) {
              noteChild(sessionID);
              if (childID) {
                // The host started another child than the one this call is about (a resume that did not resume, or a
                // second child): no caller knows its id, so it is stopped and removed here before the error, or it
                // would live until the host is restarted (QA-2.3-5). The original child is interrupted below.
                // The removal is bounded (QA-2.3-R2-3): a host that hangs on it must not hang the delegation, and the error
                // says so instead of hiding it.
                const cleanup = await removeStray(sessionID);
                if (resumeID !== undefined && childID === resumeID) {
                  // A resume that did not resume: the caller starts a fresh child for the same attempt (D11 fallback)
                  // instead of counting a failed attempt. Kept aside so the host's own wrapping of a progress error
                  // cannot hide the type.
                  strayResume = new ResumeRejectedError(resumeID, `the host started another child (${sessionID}) instead${cleanup}`);
                  throw strayResume;
                }
                throw new Error(`[model-router] native subagent changed its child session ID (${childID} -> ${sessionID}${cleanup})`);
              }
              childID = sessionID;
              activeChildren.set(sessionID, controller);
              if (request.system) childSystems.set(sessionID, request.system);
              // The native subagent awaits progress after creating its child and
              // before prompting it. Register guards and scope graders here.
              await request.onCreated(sessionID);
              if (request.cwd) await ctx.session.move({ sessionID, directory: request.cwd }, { signal });
              signal.throwIfAborted();
            }
            if (typeof sessionID === "string" && sessionID === childID) await confirmChild(sessionID);
            // V2 rejects progress outside a running call. Deferred/queued graders
            // retain settled parent contexts; also tolerate settlement during progress.
            if (scope.active && !detached) {
              try { await toolContext.progress(metadata); }
              catch (error) { if (scope.active) throw error; }
            }
            // The native host prompts only after this progress callback: child creation, cwd move and
            // registration are preparation, not grading. This callback adds no host call or await.
            if (childID !== undefined) startService();
          },
        });
        const output = result.output as { sessionID?: unknown; status?: unknown; output?: unknown } | undefined;
        // #174: whatever the result says, a child it names was started by this call (also one no progress event announced).
        if (typeof output?.sessionID === "string" && output.sessionID !== "") noteChild(output.sessionID);
        const named = childID !== undefined && output?.sessionID === childID;
        let text = named && output?.status === "completed" && typeof output.output === "string" ? output.output : undefined;
        // #167: our child, still at work. Since OpenCode 2.3.0 the native subagent always answers at once with `status: "running"`
        // (reported on 2.4.1), whatever `background: false` says. It is waited for below; any other result is final.
        const pending = named && text === undefined && output?.status === "running";
        // The span ends "completed" only for a child that really completed; a pending child's span ends after its wait, or in the catch.
        if (!pending) service?.end(signal.aborted ? "interrupted" : text !== undefined ? "completed" : "error");
        // A named child confirms an attempted resume even when its result failed or was aborted.
        if (childID && named) await confirmChild(childID);
        signal.throwIfAborted();
        if (resumeID !== undefined && typeof output?.sessionID === "string" && output.sessionID !== resumeID) {
          const cleanup = await removeStray(output.sessionID);
          throw new ResumeRejectedError(resumeID, `the host started another child (${output.sessionID}) instead${cleanup}`);
        }
        let resumeMiss: string | undefined;
        if (childID && pending) {
          // Bounded by the combined signal (the grader's deadline and cancellation), even on a host whose `wait` ignores it;
          // a rejected or aborted wait reaches the catch, which interrupts the child. `{ signal }` is passed for hosts that honour it.
          // A resume without its marker can never be graded (see below): it fails at once rather than after the wait.
          if (typeof ctx.session.wait !== "function") throw new Error(PENDING_RESULT_ERROR);
          if (resumeID !== undefined && resumeMarker === undefined) {
            throw new Error(`${PENDING_RESULT_ERROR} (resume: no history marker could be read before the run)`);
          }
          await untilAborted(ctx.session.wait({ sessionID: childID }, { signal }), signal);
          signal.throwIfAborted();
          const history = await untilAborted(ctx.session.context({ sessionID: childID }, { signal }), signal);
          signal.throwIfAborted();
          // Only the turn's newest assistant entry, with text and a completed step, is the answer (`final`): a draft before a
          // tool call never is. A resume reads only entries after its marker, and only an answer to its own prompt there: a run
          // that ended before taking its prompt leaves the previous turn's answer newest. A marker that is gone gives no answer.
          const reply = resumeID === undefined ? lastAssistantReply(history, { final: true })
            : resumeMarker === undefined ? undefined
            : lastAssistantReply(history, { final: true, after: { id: resumeMarker, prompt: request.prompt } });
          // A resume without an answer says which of its own checks failed (a host that rewrites the prompt shows up here).
          if (reply === undefined && resumeMarker !== undefined) {
            resumeMiss = historyHasEntry(history, resumeMarker) ? "no answer to this run's prompt after the marker" : "the history marker is gone";
          }
          // No answer, an empty one, or a turn that ended in an error or whose run ended failed or interrupted (`wait` resolves
          // for those too) is never a result.
          if (reply !== undefined && !reply.failed && reply.text.trim() !== "") text = reply.text;
        }
        if (!childID || text === undefined) {
          throw new Error(resumeMiss === undefined ? PENDING_RESULT_ERROR : `${PENDING_RESULT_ERROR} (resume: ${resumeMiss})`);
        }
        if (pending) service?.end("completed");
        await confirmChild(childID);
        return { sessionID: childID, text };
      } catch (error) {
        service?.end(signal.aborted ? "interrupted" : "error");
        controller.abort();
        if (childID && activeChildren.get(childID) === controller) {
          try { await ctx.session.interrupt({ sessionID: childID }); } catch { /* keep the original dispatch failure */ }
        }
        throw strayResume ?? error;
      } finally {
        withdrawMark?.(); // a hook that never fired must not leave a mark behind
        if (childID) noteChild(childID); // #174: known for RUNNER_CHILD_TTL_MS after the run, whatever its end
        if (childID && activeChildren.get(childID) === controller) {
          childSystems.delete(childID);
          activeChildren.delete(childID);
        }
      }
    },
    async dispose(sessionID) {
      childSystems.delete(sessionID);
      await interrupt(sessionID);
      // Removal was added in 2.0.21; older hosts retain child history.
      // disposeChildSession catches cleanup failures without masking the result.
      if (typeof ctx.session.remove === "function") await ctx.session.remove({ sessionID });
    },
  };

  return {
    client,
    childRunner,
    /**
     * Runs `operation` with `context` as its tool context. `retain: false` (QA-PDF12-7) is for a context the plugin rebuilt
     * from journaled data (a background finish, a restored hold): it is used for this operation only and never becomes the
     * parent's retained context, so a later grader of that parent cannot inherit its caller agent.
     */
    async withToolContext<T>(context: ToolContext, operation: () => Promise<T>, options?: { retain?: boolean }): Promise<T> {
      // A call the host routed to this instance after its dispose: refused with the cause, before anything of it ran.
      if (lifetime.signal.aborted) throw new RouterDisposedError(ROUTER_DISPOSED_TOOL_TEXT);
      const retain = options?.retain !== false;
      const info: RetainedContextInfo = {
        sessionID: context.sessionID,
        callID: context.id,
        messageID: context.messageID,
        agent: context.agent,
        capturedAt: new Date(nowMs()).toISOString() as RetainedContextInfo["capturedAt"],
        bootID,
        // A rebuilt context (retain: false) is not a capture: it neither advances the epoch nor notifies listeners.
        epoch: retain ? ++captureEpoch : captureEpoch,
      };
      const scope: ToolScope = { context, active: true, info };
      if (retain) {
        retainedContexts.delete(context.sessionID);
        retainedContexts.set(context.sessionID, scope);
        // The least recently captured unpinned session goes first (M23); pinned sessions are skipped, so a pinned
        // orchestrator can let the map exceed the limit by the number of pins.
        if (retainedContexts.size > RETAINED_CONTEXT_LIMIT) {
          for (const sessionID of retainedContexts.keys()) {
            if (retainedContexts.size <= RETAINED_CONTEXT_LIMIT) break;
            if (!pinned.has(sessionID)) retainedContexts.delete(sessionID);
          }
        }
        for (const listener of [...captureListeners]) {
          try { listener(info); } catch { /* a listener never breaks the tool call */ }
        }
      }
      try {
        return await currentTool.run(scope, operation);
      } finally {
        scope.active = false;
      }
    },
    applyChildSystem(sessionID: string, system: SessionContext["system"]): void {
      const text = childSystems.get(sessionID);
      if (text && !system.some(part => part.text === text)) system.push({ type: "text", text });
    },
    /**
     * #174: whether `sessionID` is a child this runner started or resumed, within RUNNER_CHILD_TTL_MS of its run (also after the
     * child was removed or deleted: `forgetSession` and `childRunner.dispose` leave it known).
     */
    isRunnerChild(sessionID: string): boolean {
      const until = runnerChildren.get(sessionID);
      if (until === undefined) return false;
      if (nowMs() <= until) return true;
      runnerChildren.delete(sessionID);
      return false;
    },
    forgetSession(sessionID: string): void {
      retainedContexts.delete(sessionID);
      childSystems.delete(sessionID);
      activeChildren.get(sessionID)?.abort();
    },
    async dispose(): Promise<void> {
      // A named reason: every `throwIfAborted` and abort-linked wait of this runtime reports the disposal, not a bare abort.
      lifetime.abort(new RouterDisposedError());
      captureListeners.clear();
      pinned.clear();
      runnerChildren.clear();
      const sessions = [...activeChildren.keys()];
      retainedContexts.clear();
      childSystems.clear();
      await Promise.allSettled(sessions.map(sessionID => interrupt(sessionID)));
      activeChildren.clear();
    },
  };
}

export type V2Runtime = ReturnType<typeof createV2Runtime>;
