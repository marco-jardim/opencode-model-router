import type { PluginInput } from "@opencode-ai/plugin";
import type { RunnerCatalogModel } from "../escalate/resume";
import type { CatalogModel, Ingest } from "../routing/outcomes/ingest";
import type { HostGenerate } from "../routing/classify/types";
import type { V2Observations } from "./v2-observations";
import type { HealthResolverSource } from "../router/health";

/** Marks the legacy tool.execute.before output bag when verification starts for
 * that task call. V1 hosts read only output.args, so this symbol is invisible. */
export const TASK_VERIFICATION = Symbol.for("opencode-model-router.task-verification");

/** An advisory depth banner for this call; the v2 bridge delivers it. */
export const DEPTH_BANNER = Symbol.for("opencode-model-router.depth-banner");

/**
 * v2: the calling session's own directory (its location, where the host resolves its relative paths), set by the v2 bridge on
 * the legacy tool.execute.before INPUT of a write-class call; the git metadata guard resolves against it. `null` (#161): the
 * bridge could not learn it (its lookup failed and no directory is known), so the guard refuses the write for a session it has
 * not proven to be the root. V1 hosts never set it.
 */
export const SESSION_DIRECTORY = Symbol.for("opencode-model-router.session-directory");
/** The value under {@link SESSION_DIRECTORY}: the session's directory, or `null` when it is unknown. */
export type SessionDirectory = string | null;

/** A host-owned child lifecycle, so v2 never fabricates REST sessions or IDs. */
export interface ChildSessionRequest {
  /** v2-only read-only grading diagnostics, started after the runner's session/cwd preparation. */
  service?: import("../executor/observations").ServiceObservation;
  onServiceStart?: () => void;
  parentSessionID?: string;
  cwd?: string;
  agent?: string;
  model?: { providerID: string; modelID: string; variant?: string };
  system?: string;
  prompt: string;
  signal?: AbortSignal;
  /**
   * Resume this existing child (the host `subagent` call's `sessionID`, D11) instead of creating one: the
   * history is kept, `agent`/`model` switch it when they differ. The runner checks that it is a child of the
   * calling session first and rejects with {@link ResumeRejectedError} otherwise, before anything is sent.
   * `onCreated(resumeSessionID)` runs for a resumed child too (after that check, before the host runs it), so
   * one callback registers every child the request runs on; `cwd` is not applied again.
   */
  resumeSessionID?: string;
  /**
   * Whether the child is the runner's own (default `true`): the runner records every child it starts or resumes, and the
   * adapter then treats the host's report of that child as a runner report (#174, `isRunnerChild`). `false` records nothing,
   * for a run on a child whose reports are not the runner's (a resumed role child); the run is otherwise the same.
   */
  internal?: boolean;
  /** Runs before the child can start its first model request. */
  onCreated(sessionID: string): Promise<void>;
  /** Runs once when progress or the completed result confirms which child the host actually ran. */
  onConfirmed?(sessionID: string): Promise<void>;
}

/**
 * A resume that was refused before the child ran: the session is gone, or it is not a child of the calling
 * session. Nothing was sent, so the caller may start a fresh child for the same attempt (D11 fallback).
 */
export class ResumeRejectedError extends Error {
  constructor(readonly sessionID: string, reason: string) {
    super(`[model-router] cannot resume child session ${sessionID}: ${reason}`);
    this.name = "ResumeRejectedError";
  }
}

export interface ChildSessionRunner {
  run(request: ChildSessionRequest): Promise<{ sessionID: string; text: string }>;
  dispose(sessionID: string): Promise<void>;
}

export type RouterPluginInput = PluginInput & {
  routerChildRunner?: ChildSessionRunner;
  /**
   * Set only by src/v2.ts: the activation's endpoint health resolver source (`healthCheck`), shared with the v2 adapter's dispatch
   * preflight so the grader preflight uses the same cache. Absent (OpenCode v1): the grader preflight is inert.
   */
  routerHealthResolver?: HealthResolverSource;
  /** Set only by src/v2.ts; absent = v1 host (A3). */
  routerHost?: "v2";
  /** Diagnostic-only; supplied by v2 setup, never activated on v1. */
  routerObservations?: V2Observations;
  /**
   * Set only by src/v2.ts: the host model catalog (`ctx.model.list`): prices child steps (A1) and, with its `variants`
   * and `limit`, lets the delegate ladder validate variants and size resumes (D10/D11, Phase 2.3).
   */
  routerCatalog?: () => Promise<readonly (CatalogModel & RunnerCatalogModel)[]>;
  /**
   * Set only by src/v2.ts: the host's agents (`ctx.agent.list().data`, Agent.Info records). The cost doctor (Phase 2.4) reads which
   * agents have a model of their own (title, summary, the role agents) and which tier agents the host offers.
   */
  routerAgents?: () => Promise<readonly unknown[]>;
  /**
   * Set only by src/v2.ts: the host's synthetic transcript entry (`ctx.session.synthetic`, `resume: false`), the call the adapter already uses
   * for its config-reload and narration notices. The cost doctor's notice goes through it, never into the user's message.
   */
  routerSynthetic?: (input: { sessionID: string; text: string; description: string }) => Promise<void>;
  /** Set only by src/v2.ts: the host `generate` (the `host` classifier backend of `/annotate-plan`, A4); absent when the host has none. */
  routerGenerate?: HostGenerate;
  /** Set only by src/v2.ts: receives this plugin instance's telemetry ingest, whose step events the v2 adapter feeds (QA-2.1-7). */
  routerOnIngest?: (ingest: Ingest) => void;
};
