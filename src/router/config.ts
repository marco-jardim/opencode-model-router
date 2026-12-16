import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve as resolvePath, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { executorPlatformSupported } from "../executor/platform";
import { EXECUTOR_LIMITS, type ExecutorConfig, type RunCommandRef } from "../executor/types";
import { formatRouterLine } from "./build-info";
import { defaultAnthropicCapability, defaultAnthropicCostRatio } from "./cost-table";
import { parseJsonc } from "./jsonc";
import type { DelegateInstructionsPolicy } from "./instructions";
import type { PluginLogger } from "./logger";
import { sanitizePluginAgents, type PluginAgentConfig } from "./plugin-agents";
// Runtime cycle config <-> roles: both sides use the other only inside functions, never at module evaluation.
import { resolveRoleTable, type ExplorationConfig, type RunConfig } from "./roles";
import {
  DEFAULT_RUN_COMMANDS,
  DEFAULT_RUN_SCRIPTS,
  DEFAULT_REPO_APPROVAL_DAYS,
  DEFAULT_REPO_DEPTH,
  DEFAULT_RUN_TIMEOUT_MS,
  ROLES_V1_NOTICE,
  collectRolesIssues,
  sanitizeDelegation,
  sanitizeExploration,
  sanitizeRepoApprovalDays,
  sanitizeRepoDepth,
  sanitizeRepoExclude,
  sanitizeRepoParents,
  sanitizeRoleAgents,
  sanitizeRun,
  sanitizeWorkRoots,
  type DelegationMode,
  type RoleAgentCustomisation,
} from "./roles-config";

/**
 * Filename of the optional user overrides file (global and project copies share
 * it). `.jsonc` so comments and trailing commas are allowed; mirrors the
 * `opencode-model-router.*` prefix of the state file.
 */
export const OVERRIDE_FILENAME = "opencode-model-router.overrides.jsonc";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ThinkingConfig {
  budgetTokens?: number;
}

export interface ReasoningConfig {
  effort?: "low" | "medium" | "high";
  summary?: "auto" | "always" | "never";
}

/**
 * Provider-agnostic reasoning effort for a tier.
 *
 * `xhigh` and `max` exist because Anthropic's adaptive models accept them;
 * OpenAI's reasoning effort parameter (`reasoningEffort`) stops at `high`, so
 * the registration path downgrades those two with a warning (see
 * `src/router/agent-options.ts`).
 */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/**
 * Wording style of the default system prompt handed to a tier agent.
 *
 * `prescriptive` uses the enumerated `tierPrompts` from tiers.json; `goal-oriented`
 * uses the goal + constraints defaults in `src/router/prompts.ts`; `auto` (the
 * default when unset) picks goal-oriented for strong models and prescriptive for
 * the rest.
 */
export const PROMPT_STYLES = ["prescriptive", "goal-oriented", "auto"] as const;

export type PromptStyle = (typeof PROMPT_STYLES)[number];

/**
 * Model-ID patterns, matched as substrings of a tier's model ID with case and
 * separators normalized (see flattenModelID in ./prompts).
 */
export interface ModelGenerationsConfig {
  strong?: string[];
}

// Curated per model, NOT by generation. There used to be a `claude5x` list that
// this one spread, with a note claiming "strong is a superset of claude5x by
// construction — every Claude 5.x model is a strong model". Both halves stopped
// being true: `claude-opus-5` was added here without being added there, and
// `claude-sonnet-5` ships on two tiers as a Claude 5.x model that is
// deliberately not strong. Worse, the `claude5x` config field was validated and
// documented but never read — the spread happened once at module load from the
// default array, so a user override could not reach it. Generation is not the
// criterion; whether goal-oriented prompting suits the model is.
export const DEFAULT_STRONG_MODEL_PATTERNS = [
  "claude-fable-5",
  "claude-mythos-5",
  "opus-4-8",
  "claude-opus-5",
];

export interface TierConfig {
  model: string;
  /** Host-enforced read-only tools. Defaults to true for fast, false otherwise. */
  readOnly?: boolean;
  variant?: string;
  /**
   * Provider-agnostic effort. Loses to an explicit `thinking` budget on
   * Anthropic and to an explicit `reasoning.effort` on OpenAI. When unset, no
   * effort key is registered at all.
   */
  effort?: EffortLevel;
  thinking?: ThinkingConfig;
  reasoning?: ReasoningConfig;
  costRatio?: number;
  color?: string;
  /** Optional human-readable blurb shown in `/tiers` and the agent registration. */
  description?: string;
  steps?: number;
  prompt?: string;
  /**
   * Wording style of the default prompt for this tier. Ignored when `prompt` is
   * set — an explicit per-tier prompt always wins. Defaults to `auto`.
   */
  promptStyle?: PromptStyle;
  /** Optional use-case hints shown in `/tiers`. */
  whenToUse?: string[];
  /**
   * Ordered `(model, variant, costRatio)` rungs the routing engine may use for
   * this tier. Absent or empty = the tier's own single `(model, variant,
   * costRatio)`. See {@link resolveCandidates}.
   */
  candidates?: TierCandidate[];
}

export type Preset = Record<string, TierConfig>;

export interface FallbackConfig {
  global?: Record<string, string[]>;
  presets?: Record<string, Record<string, string[]>>;
}

/**
 * Opt-in endpoint health preflight (v2 only). When enabled, before a tier
 * subagent is dispatched the router probes the tier model's provider
 * `/models` endpoint (TTL-cached) and, if it is unreachable or the model is
 * absent, escalates the dispatch to the next tier up (fast→medium→heavy).
 * Absent or `{ enabled: false }` ⇒ inert, no probe, today's behaviour.
 */
export interface HealthCheckConfig {
  /** Master switch. Default false (inert). */
  enabled?: boolean;
  /** TTL of a provider health result, ms. Default 45000. */
  ttlMs?: number;
  /** Per-probe request timeout, ms. Default 1500. */
  timeoutMs?: number;
  /**
   * Per-tier opt-out: a tier set to `false` is never probed and never
   * escalated away from (treated as always-up — e.g. a remote floor tier).
   * A tier set to `true` is probed even if it would otherwise be skipped.
   * Absent tier ⇒ probed (when enabled).
   */
  probe?: Record<string, boolean>;
}

export interface ModeConfig {
  defaultTier: string;
  description: string;
  overrideRules?: string[];
}

export interface EnforcementConfig {
  mode?: "off" | "advisory" | "enforced";
  /** Default 1; warned in "advisory" mode (bundled default), refused in "enforced" mode, ignored in "off"; null disables. */
  maxDelegationDepth?: number | null;
  envGate?: string;
  perTier?: Record<string, "off" | "advisory" | "enforced">;
  guard?: { readDraftCap?: number; sameOpRetryCap?: number; blockSelfScript?: boolean; deliverableFirst?: boolean; budget?: number; blockScriptWrites?: boolean };
  verify?: { require?: "never" | "whenDoDPresent" | "always"; requireExplicitDoD?: boolean; preferDeterministic?: boolean; graderPolicy?: "atLeastProducerTier"; graderTemperature?: number | null; graderTemperatureModels?: string[]; minGraderTier?: string | null;
    /** Ceiling for one producer `session.prompt` turn, in ms. Default 600000. */
    delegateTimeoutMs?: number;
    /** Reject unavailable verification. Default false; never escalates it. */
    strictUnverifiable?: boolean;
    /** Deprecated: `false` maps to `failureRecheck: false` (explicit `failureRecheck` wins). No default. */
    testBaseline?: boolean;
    /** Bounds the whole git-only reference capture, in ms. Default 15000. */
    baselineTimeoutMs?: number;
    /** Override tier ceilings: fast 60000 / medium 180000 / heavy 600000 ms. The bundled tiers.json sets 120000. */
    graderTimeoutMs?: number;
    /** Deadline for every synchronous verification, in ms. Default 300000. */
    gateBudgetMs?: number;
    /** Which tests a verification runs. Default "affected". */
    testScope?: "affected" | "full";
    /** Worker cap passed to runners that support one (integer >= 1). Default 2. */
    maxWorkers?: number;
    /** Run verification commands at below-normal priority. Default true. */
    lowPriority?: boolean;
    /** Machine-wide verification slots (integer >= 1). Default max(1, floor(cores / 8)). */
    maxConcurrentVerifications?: number;
    /** Mode for dispatches without a `VERIFY:` directive. Default "deferred". */
    defaultVerify?: "deferred" | "required";
    /** Longest wait for the reference capture before the producer starts, in ms (0 = never wait). Default 5000. */
    captureWaitMs?: number;
    /** Also run deferred verifications in the background. Default false. */
    background?: boolean;
    /** How long an unverified delegation stays verifiable, in ms (integer >= 1). Default 3600000. */
    pendingTtlMs?: number;
    /**
     * Maximum wait for a verification slot, in ms (0 = no wait). Default 60000.
     *
     * Residual (QA-1.4-21): a lock whose owner is not provably dead is reclaimed
     * only by a caller that waits or stays alive through ~8 s of observation, so
     * a very short wait may give up on a slot that a longer one would reclaim.
     */
    slotWaitMs?: number;
    /** Coalescing window, in ms (0 = no batching). Default 2000. */
    batchWindowMs?: number;
    /** Capture a reference and recheck scoped failures against it. Default true. */
    failureRecheck?: boolean;
    /** Budget for the reference re-run, in ms (integer >= 1). Default 60000. */
    recheckTimeoutMs?: number };
  escalate?: EscalateConfig;
  proportional?: { trivialBypass?: boolean; trivialClassifier?: string };
}

export interface EscalateConfig {
  floorTier?: string | null;
  ladder?: string[];
  maxAttemptsPerTier?: number;
  maxTotalAttempts?: number;
  costCeiling?: { base?: string; multiple?: number };
  /** Bump reasoning effort before escalating tiers. Default true. */
  effortBump?: boolean;
  /** Maximum reasoning effort for a bump. Default "xhigh". */
  effortBumpMax?: EffortLevel;
  /**
   * Retry on the same model's next variant before escalating the model (D10).
   * OpenCode v2 only; ignored on v1. Default "auto".
   */
  variantSteps?: VariantStepsMode;
}

// ---------------------------------------------------------------------------
// Cost-aware routing (#74): the `routing` block, tier candidates, variant steps
// ---------------------------------------------------------------------------

/** `static` = the shipped taxonomy only; the others add the engine of #74. */
export const ROUTING_ENGINES = ["static", "shadow", "advise", "enforce"] as const;
export type RoutingEngine = (typeof ROUTING_ENGINES)[number];

/** How much a wrong, undetected result is worth in the expected-cost formula (D8). */
export const ROUTING_PROFILES = ["frugal", "balanced", "safe"] as const;
export type RoutingProfile = (typeof ROUTING_PROFILES)[number];

export const CLASSIFIER_BACKENDS = ["rules", "host", "openai-compatible", "typesafe"] as const;
export type ClassifierBackend = (typeof CLASSIFIER_BACKENDS)[number];

/**
 * The task classes `routing.roles` may name. The classifier (Phase 1.2) assigns
 * one of these to every dispatch; `other` is the catch-all.
 */
export const ROUTING_TASK_CLASSES = [
  "search",
  "recon",
  "mechanical",
  "implement",
  "debug",
  "design",
  "review",
  "other",
] as const;
export type RoutingTaskClass = (typeof ROUTING_TASK_CLASSES)[number];

export const VARIANT_STEP_MODES = ["auto", "none"] as const;
export type VariantStepsMode = (typeof VARIANT_STEP_MODES)[number];

/** Which host runs the plugin; `v2` is OpenCode v2 (D1). */
export type RouterHost = "v1" | "v2";

/**
 * One rung of a tier's ladder. `model` falls back to the tier's own model;
 * `variant` is NOT inherited (omitted = the model's default variant); `costRatio`
 * falls back to the tier's own for the tier's own rung, else (v2) to the built-in
 * Anthropic cost table, else to the tier's.
 */
export interface TierCandidate {
  model?: string;
  variant?: string;
  costRatio?: number;
}

/** Verification-depth → probability that a wrong result is caught (D8). */
export interface DetectionConfig {
  deterministic?: number;
  grader?: number;
  none?: number;
}

/** Per-preset override of the classifier's `backend` / `model`. */
export interface ClassifierPresetOverride {
  backend?: ClassifierBackend;
  model?: string | null;
}

export interface ClassifierConfig {
  backend?: ClassifierBackend;
  /** Catalog ref `provider/model[#variant]`; required when the effective backend is not `rules` (D3). */
  model?: string | null;
  /** `openai-compatible` / `typesafe` only. */
  baseUrl?: string | null;
  apiKeyEnv?: string | null;
  timeoutMs?: number;
  samples?: 1 | 3;
  maxStateChars?: number;
  presets?: Record<string, ClassifierPresetOverride>;
}

export interface OutcomesConfig {
  path?: string | null;
  halfLifeDays?: number;
  maxEffectiveSamples?: number;
}

export interface SessionReuseConfig {
  maxContextFraction?: number;
}

export interface AdvisorConfig {
  enabled?: boolean;
  noticeIntervalHours?: number;
  /** `false` = the cost doctor never notifies (the `/router` section stays). Default `true`. */
  notify?: boolean;
}

/** `routing.background.mode`: `auto` (router decides), `model` (the model decides), `off`. OpenCode v2 only. */
export type BackgroundMode = "auto" | "model" | "off";
/** `routing.leases.mode`: `enforce` or `off`. OpenCode v2 only. */
export type LeasesMode = "enforce" | "off";
/** `routing.leases.run`: how `router_run` treats a leased target. OpenCode v2 only. */
export type LeasesRunPolicy = "annotate" | "refuse";

export interface BackgroundConfig {
  mode?: BackgroundMode;
  /** Predicted duration (ms) from which `auto` runs a dispatch in the background. 0..3600000. */
  minPredictedMs?: number;
}

export interface LeasesConfig {
  mode?: LeasesMode;
  run?: LeasesRunPolicy;
}

/** Stale role-child resumes (OpenCode v2 only). */
export interface OrphansConfig {
  resume?: "refuse" | "allow";
}

/** `routing.continuation.budget` (OpenCode v2 only): `once` continues a held role child once after `NEED MORE: budget`. */
export type ContinuationBudgetMode = "off" | "once";
const CONTINUATION_BUDGET_MODES: readonly ContinuationBudgetMode[] = ["off", "once"];

/** Continuing a held role dispatch (OpenCode v2 only). */
export interface ContinuationConfig {
  budget?: ContinuationBudgetMode;
}

/**
 * `routing.executor` (OpenCode v2 only), as written: every field optional. The trusted keys
 * (`slotsDir`, `integrationChecks`, `phaseSuite`, `provision`, `python`) are global only (D18).
 */
export type ExecutorOverrides = Partial<Omit<ExecutorConfig, "circuitBreaker">> & {
  circuitBreaker?: Partial<ExecutorConfig["circuitBreaker"]>;
};

export type RoleFloorMode = "strict" | "gated";

export interface RoutingConfig {
  background?: BackgroundConfig;
  leases?: LeasesConfig;
  orphans?: OrphansConfig;
  /** OpenCode v2 only; read through {@link resolveContinuation}, which gives the default on v1. */
  continuation?: ContinuationConfig;
  /** OpenCode v2 only; v1 ignores the block (see configuredV2OnlyKeys). */
  executor?: ExecutorOverrides;
  engine?: RoutingEngine;
  profile?: RoutingProfile;
  margin?: number;
  minClassConfidence?: number;
  detection?: DetectionConfig;
  classifier?: ClassifierConfig;
  /** Task class → ordered agent ids. Absent = host default (D12); `{}` = none. */
  roles?: Record<string, string[]>;
  outcomes?: OutcomesConfig;
  sessionReuse?: SessionReuseConfig;
  advisor?: AdvisorConfig;
  /** `tiers` (default) or `roles`; global and project layers. Inert on v1. */
  delegation?: DelegationMode;
  /** Global only. Authority floor policy; default strict. Inert on v1. */
  roleFloor?: RoleFloorMode;
  /** Global only. `rate` 0..0.2, default 0; `requireDetection` is fixed. Inert on v1. */
  exploration?: Partial<ExplorationConfig>;
  /** Global only. `router_run` allow-list. Inert on v1. */
  run?: Partial<RunConfig>;
  /** Global only. Absolute globs with a static long-form prefix; default none. */
  workRoots?: string[];
  /** Global only. Literal absolute directories below which a git top level is an admissible work root (cross-repo, Phase 1). Inert on v1. */
  repoParents?: string[];
  /** Global only. Levels below a parent, 1–4; default 2. */
  repoDepth?: number;
  /** Global only. Absolute globs never admitted below a parent. */
  repoExclude?: string[];
  /** Global only. Days an approved repository outside the parents stays approved after its last use, 1–90; default 14. Inert on v1. */
  repoApprovalDays?: number;
}

export interface RouterConfig {
  /**
   * Detect a delegate that hands a dispatch back having made zero tool calls
   * while complaining about tool availability, and annotate the result so the
   * orchestrator retries instead of escalating a tier on a refusal that was
   * never tested. Defaults to true.
   */
  falseRefusalDetection?: boolean;
  /**
   * Prepend a short mechanical header to every task dispatch: tier identity,
   * working directory, tool-schema authority, empty-results-are-results, the
   * read-only budget, and the false-refusal notice. Defaults to true. Set false
   * to restore the pre-feature behaviour where this guidance existed only if the
   * orchestrator remembered to write it.
   */
  dispatchHeader?: boolean;
  /**
   * Repair a task dispatch that arrives without a prompt: copy a non-empty
   * description into the prompt, or refuse the call with a readable
   * explanation when neither carries any work. Defaults to true. Set false to
   * restore the pre-feature behaviour where the harness rejected such a call
   * with a bare schema error.
   */
  taskPromptRepair?: boolean;
  /**
   * DELEGATE sessions only, never the orchestrator. `strip-global` (default)
   * removes instruction files outside the project, where orchestrator personas
   * normally live, and keeps project-local files. `strip-all` removes every
   * instruction file; `keep` restores pre-feature behaviour.
   */
  delegateInstructions?: DelegateInstructionsPolicy;
  activePreset: string;
  activeMode?: string;
  presets: Record<string, Preset>;
  rules: string[];
  defaultTier: string;
  fallback?: FallbackConfig;
  taskPatterns?: Record<string, string[]>;
  modes?: Record<string, ModeConfig>;
  /** Global default prompts per tier name. A preset-level tier.prompt overrides this. */
  tierPrompts?: Record<string, string>;
  /**
   * Optional user overrides for the goal-oriented tier prompts. The defaults ship
   * in code (`src/router/prompts.ts`); an entry here replaces the built-in for
   * that tier name.
   */
  tierPromptsGoalOriented?: Record<string, string>;
  /** Shared model-generation pattern lists; see {@link ModelGenerationsConfig}. */
  modelGenerations?: ModelGenerationsConfig;
  /** Read-only tool-call caps per tier, enforced at runtime via tool.execute.after banner injection. */
  tierCaps?: Record<string, number>;
  enforcement?: EnforcementConfig;
  /**
   * Claude-model anti-narration guardrail. When true, appends the anti-narration
   * clause to Claude orchestrator/tier prompts and runs the post-hoc narration
   * detector. Off by default: the clause costs ~162 tokens per Claude dispatch
   * and the detector is non-blocking telemetry that false-positives on normal
   * "Now I'll add X" phrasing.
   */
  antiNarration?: boolean;
  /**
   * Opt-in map of pre-existing agent name → tier name, e.g.
   * `{ "ContextScout": "fast" }`. Listed agents are repointed at the active
   * preset's model for that tier, so they follow `/preset` instead of pinning
   * a model id in their own definition. Absent or empty ⇒ feature is off and
   * no agent is touched.
   *
   * Keys are opencode agent names — the frontmatter `name:` field when a
   * markdown agent declares one, otherwise its path-derived name. List only
   * subagents; a primary agent is the orchestrator.
   */
  subagentTiers?: Record<string, string>;
  /**
   * Subagents defined by the router config instead of opencode.json (#81):
   * name → tier, description, optional prompt/steps and a router-published
   * permission policy (`readOnly` and/or `permission`, plus `allowTools`).
   * Only tiers.json and the global override may set it (A18). Validated per
   * entry after merge: a bad entry is dropped with a config notice, never the
   * layer. Absent ⇒ nothing is registered.
   */
  agents?: Record<string, PluginAgentConfig>;
  /**
   * Narrowing-only customisation of the shipped role agents (agent name → partial spec).
   * tiers.json and the global override only; validated per entry, never dropping the layer.
   */
  roleAgents?: Record<string, RoleAgentCustomisation>;
  /** Experimental, opt-in features. Off by default. */
  experimental?: { verifiedDelegateTool?: boolean };
  /** Cost-aware routing engine (#74). Absent = today's static routing, byte for byte. */
  routing?: RoutingConfig;
  /** Opt-in endpoint health preflight with upward tier escalation (v2 only). Absent/disabled = inert. */
  healthCheck?: HealthCheckConfig;
}

export interface RouterState {
  activePreset?: string;
  activeMode?: string;
  enforcementMode?: "off" | "advisory" | "enforced";
}

// ---------------------------------------------------------------------------
// Config loader with caching
// ---------------------------------------------------------------------------

/**
 * Cache state for one project directory. Hosts such as OpenCode v2 run one
 * plugin instance per project directory inside a single process, so the cache
 * cannot be a single module-level slot: each directory has its own project
 * override file and therefore its own config, fingerprint and last-good state.
 */
interface ConfigCacheEntry {
  config: RouterConfig | null;
  dirty: boolean;
  fingerprint: string;
  /** Source locations (paths only, no mtimes) that produced `config`. */
  sourceKey: string;
  /** Sources that were already failing when `config` was built (tolerated). */
  tolerated: Set<string>;
  /** Last hot-reload failure (null when the most recent rebuild succeeded). */
  reloadError: string | null;
  /** Fingerprint a reload-failure warning was last emitted for (warn once each). */
  warnedFingerprint: string | null;
  /** Non-fatal findings of the build that produced `config` (see {@link getConfigNotices}). */
  notices: ConfigNotice[];
}

/** Keyed by {@link normalizeProjectDir}. */
const _configCaches = new Map<string, ConfigCacheEntry>();

function getCacheEntry(key: string): ConfigCacheEntry {
  let entry = _configCaches.get(key);
  if (!entry) {
    entry = {
      config: null,
      dirty: true,
      fingerprint: "",
      sourceKey: "",
      tolerated: new Set<string>(),
      reloadError: null,
      warnedFingerprint: null,
      notices: [],
    };
    _configCaches.set(key, entry);
  }
  return entry;
}

/**
 * `realpathSync` that fails soft: an unresolvable path is used as-is, which is
 * no worse than not resolving at all.
 */
function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Canonical form of a project directory: absolute and symlink-resolved, so the
 * same directory reached through different spellings shares one cache entry
 * and compares equal to the (resolved) home directory. A missing or empty `dir`
 * means "the process working directory at call time".
 */
function normalizeProjectDir(dir?: string): string {
  return realpathOrSelf(dir ? resolvePath(dir) : process.cwd());
}

/**
 * A non-fatal finding of a config build: something was ignored or looks wrong,
 * but the config still loaded. `source` is the file concerned, when one is.
 */
export interface ConfigNotice {
  source?: string;
  message: string;
  /** About a key OpenCode v2 alone reads (QA-4.1-9): a v1 host does not log it, see {@link setConfigNoticeHost}. */
  v2Only?: boolean;
}

/** The host whose plugin logs the config notices; `undefined` until index.ts sets it (logs them all). */
let configNoticeHost: RouterHost | undefined;

/** Set by index.ts at startup: on `v1` the `v2Only` notices are not logged (QA-4.1-9). */
export function setConfigNoticeHost(host: RouterHost | undefined): void {
  configNoticeHost = host;
}

/** The host the configs of this process are built for (#80); `undefined` until the v2 entry sets it, built as on v1. */
let configBuildHost: RouterHost | undefined;

/** The host the configs are being built for right now (see {@link setConfigBuildHost}); a seam for code that sets and restores it. */
export function getConfigBuildHost(): RouterHost | undefined {
  return configBuildHost;
}

/**
 * #80: set by the OpenCode v2 entry (src/v2.ts) before its first loadConfig(). On `v2` a `null` inside an override layer's
 * `presets` removes the inherited key (see {@link mergeLayerData}); otherwise, as on v1, that `null` is a value, which
 * validation refuses and the key-path drop removes with a notice. A change marks every cached config stale.
 */
export function setConfigBuildHost(host: RouterHost | undefined): void {
  if (host === configBuildHost) return;
  configBuildHost = host;
  invalidateConfigCache();
}

/**
 * The notices of the config last built for `dir` (default: the working
 * directory): keys dropped from the project layer, unknown `routing` keys, and
 * the like. Empty when there are none. `/router` lists them.
 */
export function getConfigNotices(dir?: string): readonly ConfigNotice[] {
  const notices = _configCaches.get(normalizeProjectDir(dir))?.notices ?? [];
  return configNoticeHost === "v1" ? notices.filter((notice) => notice.v2Only !== true) : notices;
}

/**
 * Why the last config rebuild failed for `dir` (default: the working
 * directory), or null when it succeeded. When a source (tiers.json, an
 * overrides file, or the state file) becomes invalid after a successful load,
 * loadConfig() keeps serving the last valid config and records the reason here
 * instead of throwing or silently dropping layers.
 */
export function getConfigReloadError(dir?: string): string | null {
  return _configCaches.get(normalizeProjectDir(dir))?.reloadError ?? null;
}

/** Mark every directory's config cache as stale so it is re-read on next access. */
export function invalidateConfigCache(): void {
  for (const entry of _configCaches.values()) entry.dirty = true;
}

function getPluginRoot(): string {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  return join(__dirname, "../.."); // src/router/ -> plugin root
}

export function configPath(): string {
  return join(getPluginRoot(), "tiers.json");
}

/**
 * Path to the global user overrides file. Lives in the stable opencode config
 * dir (next to the state file) so it survives plugin updates — unlike the
 * bundled tiers.json, which sits in the cache dir and is overwritten on every
 * update. Anything here is deep-merged over the bundled config.
 */
export function overridePath(): string {
  return join(homedir(), ".config", "opencode", OVERRIDE_FILENAME);
}

/**
 * Default location of the project-local overrides file
 * (`.opencode/opencode-model-router.overrides.jsonc` in the project directory,
 * or in the current working directory when `dir` is omitted). This is the path
 * to *create* the file at; the actual lookup walks upward — see
 * {@link findProjectOverride}. Used for display when no project file is found.
 *
 * The project file is deep-merged *after* (and therefore wins over) the global
 * overrides file, so a team can commit a shared file that unifies routing for
 * the project on top of each member's personal global file.
 */
export function localOverridePath(dir?: string): string {
  return join(dir ? resolvePath(dir) : process.cwd(), ".opencode", OVERRIDE_FILENAME);
}

/**
 * Repo-root markers. Each is one-per-repository, so finding one means the
 * ancestor is a project root. `package.json` is deliberately NOT a marker: in a
 * monorepo, `<repo>/packages/app/package.json` would stop the walk before it
 * ever reached `<repo>/.opencode/`.
 */
const REPO_MARKERS = [".git", ".hg", ".svn"] as const;

/**
 * Hard ceiling on how many levels the walk may climb above the starting
 * directory. Deep working directories in a monorepo
 * (`<repo>/packages/<pkg>/src/<area>/<sub>/…`) sit roughly 8 levels below the
 * root, so 16 leaves generous headroom while keeping the walk bounded on trees
 * that contain no repo marker at all.
 */
const MAX_WALK_DEPTH = 16;

/** errno code of a thrown fs error, or "UNKNOWN" when it carries none. */
function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "UNKNOWN";
}

/**
 * ENOENT (nothing there) and ENOTDIR (a path component is a file) both mean the
 * path is gone. Every other errno (EACCES, EIO, ELOOP, …) means "cannot tell",
 * which is NOT the same as "removed".
 */
function isGoneError(err: unknown): boolean {
  const code = errnoCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** A stat that failed for a reason other than the path being gone. */
interface StatFailure {
  code: string;
  message: string;
}

/**
 * Outcome of looking at a config source: it is there, it is definitely gone, or
 * it could not be inspected. Unlike `existsSync` — which folds every error into
 * `false` — this keeps "removed" and "unreachable" apart, so a transient I/O
 * error or a directory that lost search permission is never mistaken for the
 * user deleting the file.
 */
type StatKind = "present" | "missing" | StatFailure;

function statKind(p: string): StatKind {
  try {
    statSync(p);
    return "present";
  } catch (err) {
    if (isGoneError(err)) return "missing";
    return { code: errnoCode(err), message: (err as Error).message };
  }
}

/**
 * Locate the project-local overrides file by walking upward from `dir` (the
 * host-provided project directory), so the project config is found even when
 * opencode is launched from a subdirectory. When `dir` is omitted the walk
 * starts at the process working directory; hosts that change the working
 * directory away from the project (OpenCode v2 server mode chdirs to $HOME)
 * must pass the project directory explicitly.
 *
 * The walk stops at the first of these, whichever comes first:
 *   - an ancestor containing a repo marker (`.git`, `.hg`, `.svn`), after
 *     checking that ancestor;
 *   - `MAX_WALK_DEPTH` levels above the starting directory;
 *   - the user's home directory, which is never treated as a project directory
 *     unless it is itself a repo root;
 *   - the filesystem root.
 *
 * The depth ceiling and the home-directory boundary matter because a directory
 * tree with no repo marker anywhere would otherwise be walked all the way to the
 * filesystem root, silently adopting an unrelated ancestor's override file.
 * Returns the resolved path, or undefined when no file applies.
 *
 * Only ENOENT/ENOTDIR count as "no file here". A candidate that cannot be
 * inspected for any other reason (EACCES on a parent directory, a transient
 * I/O error) is still returned and ends the walk — the nearest override wins,
 * so it must not be skipped in favour of an ancestor's file — and the later
 * read reports it as a failure instead of the source silently vanishing. A
 * repo marker that cannot be inspected is likewise treated as present, so the
 * walk never climbs past a project root it merely failed to stat.
 */
export function findProjectOverride(dir?: string): string | undefined {
  return walkForProjectOverride(normalizeProjectDir(dir));
}

/** `startDir` must already be normalized (see {@link normalizeProjectDir}). */
function walkForProjectOverride(startDir: string): string | undefined {
  // Both sides of the $HOME comparison below have to be resolved the same way.
  // process.cwd() returns a realpath, while homedir() returns $HOME verbatim, so
  // on any system where $HOME contains a symlinked component (macOS temp dirs,
  // containers, some NFS homes) a raw string compare never matches and the home
  // boundary silently stops applying. A host-provided project directory gets
  // the same treatment (normalizeProjectDir). Fail soft: an unresolvable path
  // is used as-is, which is no worse than not comparing at all.
  let dir = startDir;
  const home = realpathOrSelf(homedir());
  let depth = 0;

  for (;;) {
    const hasMarker = REPO_MARKERS.some((m) => statKind(join(dir, m)) !== "missing");

    // $HOME is not a project directory. Only look inside it when it is itself a
    // repo root (a dotfiles repo), otherwise `~/.opencode/…` would be picked up
    // by any unrelated scratch directory below it.
    if (dir === home && !hasMarker) return undefined;

    const candidate = join(dir, ".opencode", OVERRIDE_FILENAME);
    if (statKind(candidate) !== "missing") return candidate;

    if (hasMarker) return undefined; // reached the project root, no file
    if (dir === home) return undefined; // home was a repo root; never go above it
    if (++depth >= MAX_WALK_DEPTH) return undefined;

    const parent = dirname(dir);
    if (parent === dir) return undefined; // filesystem root
    dir = parent;
  }
}

export function statePath(): string {
  return join(
    homedir(),
    ".config",
    "opencode",
    "opencode-model-router.state.json",
  );
}

export function resolvePresetName(
  cfg: RouterConfig,
  requestedPreset: string,
): string | undefined {
  if (cfg.presets[requestedPreset]) {
    return requestedPreset;
  }

  const normalized = requestedPreset.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }

  return Object.keys(cfg.presets).find(
    (name) => name.toLowerCase() === normalized,
  );
}

/** True for a non-null, non-array object literal. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Split a tier model reference (`"provider/model"`) into its parts. Splits on
 * the FIRST slash only, so multi-segment model ids (e.g.
 * `openrouter/deepseek/deepseek-v3.2`) keep their full model id.
 *
 * Lives here rather than in catalog.ts because the `provider/model` shape is a
 * property of the config format, not of the catalog. Config load and catalog
 * lookup have to agree on what a well-formed ref is; sharing one function is
 * what makes "it validated at load" mean "it will parse later". catalog.ts
 * re-exports it so the reference is still reachable from where it is used.
 */
export function parseModelRef(
  ref: string,
): { providerId: string; modelId: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { providerId: ref.slice(0, i), modelId: ref.slice(i + 1) };
}

/**
 * Shape of every preset and every tier within it. Returns the presets map so
 * the caller can hand it to validateActivePreset without re-narrowing.
 */
function validatePresets(obj: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(obj.presets)) {
    throw new Error("tiers.json: 'presets' must be a non-null object");
  }

  const presets = obj.presets as Record<string, unknown>;
  for (const [presetName, preset] of Object.entries(presets)) {
    if (
      typeof preset !== "object" ||
      preset === null ||
      Array.isArray(preset)
    ) {
      throw new Error(`tiers.json: preset '${presetName}' must be an object`);
    }
    const tiers = preset as Record<string, unknown>;
    const presetRungs: PresetRungs = { current: [], legacy: [] };
    for (const [tierName, tier] of Object.entries(tiers)) {
      if (typeof tier !== "object" || tier === null) {
        throw new Error(
          `tiers.json: tier '${presetName}.${tierName}' must be an object`,
        );
      }
      const t = tier as Record<string, unknown>;
      if (t.readOnly !== undefined && typeof t.readOnly !== "boolean") {
        throw new Error(`tiers.json: '${presetName}.${tierName}.readOnly' must be a boolean`);
      }
      // `model` is the only required tier field — so an overrides file can define
      // a new preset/tier with just `{ "model": "..." }`. The rest are optional
      // and only type-checked when present.
      if (typeof t.model !== "string" || !t.model) {
        throw new Error(
          `tiers.json: '${presetName}.${tierName}.model' must be a non-empty string`,
        );
      }
      // Same reasoning as effort and promptStyle below, one step earlier: a ref
      // missing its provider (`claude-sonnet-5`) or missing its model
      // (`anthropic/`) used to load clean and only surface much later, as a
      // catalog issue on a turn that happened to fetch the catalog — or never,
      // if the fetch failed. The shape is knowable without the network, so it
      // is decided here. parseModelRef is the same function the catalog lookup
      // uses, so passing this guarantees the ref parses there too.
      if (!parseModelRef(t.model)) {
        throw new Error(
          `tiers.json: '${presetName}.${tierName}.model' must be 'provider/model' (got '${t.model}')`,
        );
      }
      if (t.description !== undefined && typeof t.description !== "string") {
        throw new Error(
          `tiers.json: '${presetName}.${tierName}.description' must be a string`,
        );
      }
      if (t.whenToUse !== undefined && !Array.isArray(t.whenToUse)) {
        throw new Error(
          `tiers.json: '${presetName}.${tierName}.whenToUse' must be an array`,
        );
      }
      // A typo'd effort would otherwise load clean and be silently dropped at
      // registration time, leaving a tier running at the provider default with
      // only a warning nobody reads.
      if (
        t.effort !== undefined &&
        !EFFORT_LEVELS.some((level) => level === t.effort)
      ) {
        throw new Error(
          `tiers.json: preset '${presetName}' tier '${tierName}': effort must be one of ${EFFORT_LEVELS.join(", ")}`,
        );
      }
      // On v2 a tier's costRatio prices its rung in the router's decisions, and
      // the built-in table makes the key optional: a stated one must be usable
      // (v1 keeps ignoring a bad one and falling back to the name's default).
      if (
        configBuildHost === "v2" &&
        t.costRatio !== undefined &&
        (typeof t.costRatio !== "number" || !Number.isFinite(t.costRatio) || t.costRatio <= 0)
      ) {
        throw new Error(
          `tiers.json: '${presetName}.${tierName}.costRatio' must be a number > 0 (got ${describeValue(t.costRatio)})`,
        );
      }
      // Same reasoning as effort: a typo'd style would otherwise load clean and
      // silently fall back to the prescriptive prompt with nothing said.
      if (
        t.promptStyle !== undefined &&
        !PROMPT_STYLES.some((style) => style === t.promptStyle)
      ) {
        throw new Error(
          `tiers.json: preset '${presetName}' tier '${tierName}': promptStyle must be one of ${PROMPT_STYLES.join("|")}`,
        );
      }
      // The tier's own variant is what a candidates list is matched against.
      if (t.variant !== undefined && (typeof t.variant !== "string" || !VARIANT_ID_PATTERN.test(t.variant))) {
        throw new Error(
          `tiers.json: '${presetName}.${tierName}.variant' must be a non-empty string without whitespace or '#' (got ${describeValue(t.variant)})`,
        );
      }
      const candidates = validateTierCandidates(t, `${presetName}.${tierName}`, tierName);
      const rungs = tierPresetRungs(tierName, t, t.model, candidates);
      presetRungs.current.push(...rungs.current);
      presetRungs.legacy.push(...rungs.legacy);
    }
    assertConsistentRungCosts(presetName, presetRungs);
  }

  return presets;
}

/** `activePreset` names a preset that exists. */
function validateActivePreset(
  obj: Record<string, unknown>,
  presets: Record<string, unknown>,
): void {
  // `activePreset` has to name a preset that actually exists. It is the key most
  // likely to be typo'd in a hand-edited override file, and without this the bad
  // name loads clean and routing quietly runs on whatever the state file or the
  // bundled default left behind, with nothing said. Matching is case-insensitive
  // to agree with resolvePresetName, which is what `/preset` uses.
  const activePresetName = obj.activePreset as string;
  const presetNames = Object.keys(presets);
  const activeExists =
    Object.prototype.hasOwnProperty.call(presets, activePresetName) ||
    presetNames.some(
      (n) => n.toLowerCase() === activePresetName.trim().toLowerCase(),
    );
  if (!activeExists) {
    throw new Error(
      `tiers.json: 'activePreset' is '${activePresetName}', which is not a defined preset (defined: ${presetNames.join(", ")})`,
    );
  }
}

/** Top-level keys that are required, or optional with a fixed type. */
function validateCoreKeys(obj: Record<string, unknown>): void {
  if (!Array.isArray(obj.rules)) {
    throw new Error("tiers.json: 'rules' must be an array of strings");
  }
  if (typeof obj.defaultTier !== "string") {
    throw new Error("tiers.json: 'defaultTier' must be a string");
  }
  if (obj.antiNarration !== undefined && typeof obj.antiNarration !== "boolean") {
    throw new Error("tiers.json: 'antiNarration' must be a boolean");
  }
}

function validateDispatchHeader(obj: Record<string, unknown>): void {
  if (obj.dispatchHeader !== undefined && typeof obj.dispatchHeader !== "boolean") {
    throw new Error("tiers.json: 'dispatchHeader' must be a boolean");
  }
}

function validateTaskPromptRepair(obj: Record<string, unknown>): void {
  if (obj.taskPromptRepair !== undefined && typeof obj.taskPromptRepair !== "boolean") {
    throw new Error("tiers.json: 'taskPromptRepair' must be a boolean");
  }
}

function validateFalseRefusalDetection(obj: Record<string, unknown>): void {
  if (obj.falseRefusalDetection !== undefined && typeof obj.falseRefusalDetection !== "boolean") {
    throw new Error("tiers.json: 'falseRefusalDetection' must be a boolean");
  }
}

function validateDelegateInstructions(obj: Record<string, unknown>): void {
  if (obj.delegateInstructions === undefined) return;
  if (!["strip-global", "strip-all", "keep"].some((policy) => policy === obj.delegateInstructions)) {
    throw new Error(
      "tiers.json: 'delegateInstructions' must be one of strip-global|strip-all|keep",
    );
  }
}

function validateModes(obj: Record<string, unknown>): void {
  // Validate modes if present
  if (obj.modes !== undefined) {
    if (!isPlainObject(obj.modes)) {
      throw new Error("tiers.json: 'modes' must be an object");
    }
    const modes = obj.modes as Record<string, unknown>;
    for (const [modeName, mode] of Object.entries(modes)) {
      if (typeof mode !== "object" || mode === null) {
        throw new Error(`tiers.json: mode '${modeName}' must be an object`);
      }
      const m = mode as Record<string, unknown>;
      if (typeof m.defaultTier !== "string") {
        throw new Error(
          `tiers.json: mode '${modeName}.defaultTier' must be a string`,
        );
      }
      if (typeof m.description !== "string") {
        throw new Error(
          `tiers.json: mode '${modeName}.description' must be a string`,
        );
      }
    }
  }
}

function validateTierCaps(obj: Record<string, unknown>): void {
  // Validate tierCaps if present
  if (obj.tierCaps !== undefined) {
    if (!isPlainObject(obj.tierCaps)) {
      throw new Error("tiers.json: 'tierCaps' must be an object");
    }
    const tc = obj.tierCaps as Record<string, unknown>;
    for (const [tierName, cap] of Object.entries(tc)) {
      if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 1) {
        throw new Error(
          `tiers.json: tierCaps.'${tierName}' must be a positive integer`,
        );
      }
    }
  }
}

function validateTierPrompts(obj: Record<string, unknown>): void {
  // Validate tierPrompts if present
  if (obj.tierPrompts !== undefined) {
    if (!isPlainObject(obj.tierPrompts)) {
      throw new Error("tiers.json: 'tierPrompts' must be an object");
    }
    const tp = obj.tierPrompts as Record<string, unknown>;
    for (const [tierName, prompt] of Object.entries(tp)) {
      if (typeof prompt !== "string") {
        throw new Error(
          `tiers.json: tierPrompts.'${tierName}' must be a string`,
        );
      }
    }
  }
}

function validateTierPromptsGoalOriented(obj: Record<string, unknown>): void {
  // Validate tierPromptsGoalOriented if present
  if (obj.tierPromptsGoalOriented !== undefined) {
    if (!isPlainObject(obj.tierPromptsGoalOriented)) {
      throw new Error("tiers.json: 'tierPromptsGoalOriented' must be an object");
    }
    const tp = obj.tierPromptsGoalOriented as Record<string, unknown>;
    for (const [tierName, prompt] of Object.entries(tp)) {
      if (typeof prompt !== "string") {
        throw new Error(
          `tiers.json: tierPromptsGoalOriented.'${tierName}' must be a string`,
        );
      }
    }
  }
}

function validateModelGenerations(obj: Record<string, unknown>): void {
  // Validate modelGenerations if present. Element-level non-strings are tolerated
  // and filtered at match time rather than rejected here, so one bad entry in an
  // override file cannot drop the whole layer.
  if (obj.modelGenerations !== undefined) {
    if (!isPlainObject(obj.modelGenerations)) {
      throw new Error("tiers.json: modelGenerations must be an object");
    }
    const modelGenerations = obj.modelGenerations as Record<string, unknown>;
    // Only `strong` is validated because only `strong` is read. Unknown keys —
    // including the removed `claude5x` — are ignored rather than rejected, so an
    // existing tiers.json carrying one still loads.
    if (
      modelGenerations.strong !== undefined &&
      !Array.isArray(modelGenerations.strong)
    ) {
      throw new Error("tiers.json: modelGenerations.strong must be an array");
    }
  }
}

function validateSubagentTiers(obj: Record<string, unknown>): void {
  if (obj.subagentTiers === undefined) return;
  if (!isPlainObject(obj.subagentTiers)) {
    throw new Error("tiers.json: 'subagentTiers' must be an object");
  }
  for (const [agentName, tierName] of Object.entries(obj.subagentTiers)) {
    if (typeof tierName !== "string" || tierName === "") {
      throw new Error(
        `tiers.json: subagentTiers.'${agentName}' must be a non-empty tier name`,
      );
    }
  }
  // Deliberately not checking that the tier exists: a map may name a tier that
  // only some presets define, and switching preset must never brick startup.
  // Unknown tiers are skipped at resolve time (see resolveSubagentOverrides).
}

function validateTaskPatterns(obj: Record<string, unknown>): void {
  // Validate taskPatterns if present
  if (obj.taskPatterns !== undefined) {
    if (!isPlainObject(obj.taskPatterns)) {
      throw new Error("tiers.json: 'taskPatterns' must be an object");
    }
    const tp = obj.taskPatterns as Record<string, unknown>;
    for (const [tierName, patterns] of Object.entries(tp)) {
      if (!Array.isArray(patterns)) {
        throw new Error(
          `tiers.json: taskPatterns.'${tierName}' must be an array of strings`,
        );
      }
    }
  }
}

/**
 * Largest delay `setTimeout` honours (2^31 - 1 ms). Node and bun clamp any
 * larger delay to 1 ms, turning a "huge" budget into an immediate timeout.
 */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Equals the depth tracker's MAX_DEPTH_HOPS (src/router/depth.ts, Phase 1.2),
 * so a cycle or over-long chain counted as 32 is refused under every configured limit.
 */
export const MAX_DELEGATION_DEPTH_LIMIT = 32;

/** Total, typed and bounded rendering of an invalid config value. */
function describeValue(value: unknown): string {
  let description: string;
  try {
    if (typeof value === "string") description = JSON.stringify(value);
    else if (typeof value === "number") description = Object.is(value, -0) ? "-0" : String(value);
    else if (typeof value === "bigint") description = `${value}n`;
    else if (value === null) description = "null";
    else if (typeof value === "object") {
      const tag = Array.isArray(value) ? "array" : "object";
      description = `${tag} ${JSON.stringify(value) ?? "<unserializable>"}`;
    } else if (typeof value === "function") description = "<function>";
    else description = String(value);
  } catch {
    description = `<${typeof value}>`;
  }
  if (description.length <= 80) return description;
  // Keep the 80-code-unit bound without splitting a surrogate pair.
  const end = /[\uD800-\uDBFF]/.test(description[78]!) && /[\uDC00-\uDFFF]/.test(description[79]!) ? 78 : 79;
  return `${description.slice(0, end)}…`;
}

/** Opt-in redaction for credential-capable paths, without changing legacy diagnostics. */
function describeRoutingValue(value: unknown, path: string): string {
  const secretPath = /(?:^|\.)(?:classifier|typesafe|apiKey[^.]*|token|headers?)(?:\.|$)/i.test(path);
  // A malformed routing container can itself contain a nested classifier block.
  const routingContainer = path === "routing" && value !== null && typeof value === "object";
  if (!secretPath && !routingContainer) return describeValue(value);
  if (value === null) return "null";
  const kind = Array.isArray(value) ? "array" : typeof value;
  return `${kind}; value not shown`;
}

/**
 * Validate the opt-in `healthCheck` block. Returns a normalized copy (only the
 * known keys) or undefined when absent. Throws on a wrong-typed value, like the
 * enforcement validators, so a bad block is caught at load.
 */
function validateHealthCheck(value: unknown): HealthCheckConfig | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new Error("tiers.json: healthCheck must be an object");
  }
  rejectPrototypeKeys(value, "healthCheck");
  const out: HealthCheckConfig = {};
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") {
      throw new Error(`tiers.json: healthCheck.enabled must be a boolean (got ${describeValue(value.enabled)})`);
    }
    out.enabled = value.enabled;
  }
  if (value.ttlMs !== undefined) {
    if (typeof value.ttlMs !== "number" || !Number.isFinite(value.ttlMs) || value.ttlMs <= 0) {
      throw new Error(`tiers.json: healthCheck.ttlMs must be a number > 0 (got ${describeValue(value.ttlMs)})`);
    }
    out.ttlMs = value.ttlMs;
  }
  if (value.timeoutMs !== undefined) {
    if (typeof value.timeoutMs !== "number" || !Number.isFinite(value.timeoutMs) || value.timeoutMs <= 0) {
      throw new Error(`tiers.json: healthCheck.timeoutMs must be a number > 0 (got ${describeValue(value.timeoutMs)})`);
    }
    out.timeoutMs = value.timeoutMs;
  }
  if (value.probe !== undefined) {
    if (!isPlainObject(value.probe)) {
      throw new Error(`tiers.json: healthCheck.probe must be an object of tier -> boolean (got ${describeValue(value.probe)})`);
    }
    rejectPrototypeKeys(value.probe, "healthCheck.probe");
    const probe: Record<string, boolean> = {};
    for (const [tier, flag] of Object.entries(value.probe)) {
      if (typeof flag !== "boolean") {
        throw new Error(`tiers.json: healthCheck.probe.${tier} must be a boolean (got ${describeValue(flag)})`);
      }
      probe[tier] = flag;
    }
    out.probe = probe;
  }
  return out;
}

/** Copy without invoking accessors again; include defined get-only Proxy values. */
function withValidatedSnapshots<T extends object>(
  obj: T,
  snapshots: Record<string, unknown>,
): T {
  const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(obj);
  let changed = false;
  for (const [key, value] of Object.entries(snapshots)) {
    if (value !== undefined || Object.hasOwn(descriptors, key) || key in obj) {
      descriptors[key] = { value, writable: true, enumerable: true, configurable: true };
      changed = true;
    }
  }
  if (!changed) return obj;
  // Keep inherited config values and array identity, not just own descriptors.
  const copy: object = Array.isArray(obj) ? [] : Object.create(Object.getPrototypeOf(obj));
  if (Array.isArray(obj)) Object.setPrototypeOf(copy, Object.getPrototypeOf(obj));
  Object.defineProperties(copy, descriptors);
  if (Object.isFrozen(obj)) Object.freeze(copy);
  return copy as T;
}

/** Reject keys that could reparent a later Object.assign copy. */
function rejectPrototypeKeys(obj: object, path: string): void {
  for (const key of ["__proto__", "constructor", "prototype"] as const) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new Error(`tiers.json: ${path} must not contain the key "${key}"`);
    }
  }
}

function validateEnforcement(value: unknown): Record<string, unknown> | undefined {
  // Validate enforcement if present (optional — absent means no enforcement)
  if (value !== undefined) {
    if (!isPlainObject(value)) {
      throw new Error("tiers.json: enforcement must be an object");
    }
    const enforcement = value as Record<string, unknown>;
    rejectPrototypeKeys(enforcement, "enforcement");
    const maxDelegationDepth = enforcement.maxDelegationDepth;
    if (
      maxDelegationDepth !== undefined &&
      maxDelegationDepth !== null &&
      (typeof maxDelegationDepth !== "number" ||
        !Number.isSafeInteger(maxDelegationDepth) ||
        maxDelegationDepth < 1 ||
        maxDelegationDepth > MAX_DELEGATION_DEPTH_LIMIT)
    ) {
      throw new Error(
        `tiers.json: enforcement.maxDelegationDepth must be null or an integer from 1 to 32 (got ${describeValue(maxDelegationDepth)})`,
      );
    }
    if (enforcement.mode !== undefined) {
      if (!["off", "advisory", "enforced"].includes(enforcement.mode as string)) {
        throw new Error(
          "tiers.json: enforcement.mode must be one of off|advisory|enforced",
        );
      }
    }
    if (enforcement.envGate !== undefined) {
      if (typeof enforcement.envGate !== "string" || !enforcement.envGate) {
        throw new Error(
          "tiers.json: enforcement.envGate must be a non-empty string",
        );
      }
    }
    if (enforcement.verify !== undefined) {
      // A non-object (including `null`) would skip every check below, and an
      // override `verify: null` would erase the whole bundled block on merge.
      if (!isPlainObject(enforcement.verify)) {
        throw new Error("tiers.json: enforcement.verify must be an object");
      }
      const verify = enforcement.verify as Record<string, unknown>;
      rejectPrototypeKeys(verify, "enforcement.verify");
      if (verify.testBaseline !== undefined && typeof verify.testBaseline !== "boolean") {
        throw new Error("tiers.json: enforcement.verify.testBaseline must be a boolean");
      }
      if (verify.strictUnverifiable !== undefined && typeof verify.strictUnverifiable !== "boolean") {
        throw new Error("tiers.json: enforcement.verify.strictUnverifiable must be a boolean");
      }
      if (
        verify.graderPolicy !== undefined &&
        verify.graderPolicy !== "atLeastProducerTier"
      ) {
        throw new Error(
          'tiers.json: enforcement.verify.graderPolicy must be "atLeastProducerTier"',
        );
      }
      // `null` is the shipped default and means "no floor" — same as absent.
      if (
        verify.minGraderTier !== undefined &&
        verify.minGraderTier !== null &&
        typeof verify.minGraderTier !== "string"
      ) {
        throw new Error(
          "tiers.json: enforcement.verify.minGraderTier must be a string or null",
        );
      }
      if (verify.graderTemperature !== undefined && verify.graderTemperature !== null) {
        if (
          typeof verify.graderTemperature !== "number" ||
          !Number.isFinite(verify.graderTemperature) ||
          verify.graderTemperature < 0
        ) {
          throw new Error(
            "tiers.json: enforcement.verify.graderTemperature must be a number >= 0 or null",
          );
        }
      }
      if (verify.graderTemperatureModels !== undefined) {
        if (!Array.isArray(verify.graderTemperatureModels)) {
          throw new Error("tiers.json: enforcement.verify.graderTemperatureModels must be an array");
        }
        for (const entry of verify.graderTemperatureModels) {
          const slash = typeof entry === "string" ? entry.indexOf("/") : -1;
          if (typeof entry !== "string" || slash < 1 || !entry.slice(0, slash).trim() || !entry.slice(slash + 1).trim()) {
            throw new Error("tiers.json: enforcement.verify.graderTemperatureModels entries must be non-empty provider/model strings");
          }
        }
      }
      // Time-box ceilings. `>= 1` and not `>= 0`: a 0 or negative budget is
      // almost always meant as "no timeout", and silently reading it as an
      // immediately-expiring one would make every delegation fail. Reject it
      // at the config boundary and say so, rather than guessing.
      for (const key of [
        "delegateTimeoutMs",
        "graderTimeoutMs",
        "gateBudgetMs",
        "baselineTimeoutMs",
        "pendingTtlMs",
        "recheckTimeoutMs",
      ] as const) {
        const value = verify[key];
        if (value !== undefined) {
          if (
            !Number.isInteger(value) ||
            (value as number) < 1 ||
            (value as number) > MAX_TIMER_MS
          ) {
            throw new Error(
              `tiers.json: enforcement.verify.${key} must be an integer >= 1 and <= ${MAX_TIMER_MS} (milliseconds)`,
            );
          }
        }
      }
      // Waits/windows where 0 is meaningful ("no wait", "no batching").
      for (const key of ["captureWaitMs", "slotWaitMs", "batchWindowMs"] as const) {
        const value = verify[key];
        if (
          value !== undefined &&
          (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_TIMER_MS)
        ) {
          throw new Error(
            `tiers.json: enforcement.verify.${key} must be an integer >= 0 and <= ${MAX_TIMER_MS} (milliseconds)`,
          );
        }
      }
      // Safe integers only: `1e21` passes `Number.isInteger` but stringifies to
      // `1e+21`, which no test runner parses as a worker count.
      for (const key of ["maxWorkers", "maxConcurrentVerifications"] as const) {
        const value = verify[key];
        if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 1)) {
          throw new Error(`tiers.json: enforcement.verify.${key} must be an integer >= 1`);
        }
      }
      for (const key of ["lowPriority", "background", "failureRecheck"] as const) {
        const value = verify[key];
        if (value !== undefined && typeof value !== "boolean") {
          throw new Error(`tiers.json: enforcement.verify.${key} must be a boolean`);
        }
      }
      if (
        verify.testScope !== undefined &&
        verify.testScope !== "affected" &&
        verify.testScope !== "full"
      ) {
        throw new Error(
          'tiers.json: enforcement.verify.testScope must be "affected" or "full"',
        );
      }
      if (
        verify.defaultVerify !== undefined &&
        verify.defaultVerify !== "deferred" &&
        verify.defaultVerify !== "required"
      ) {
        throw new Error(
          'tiers.json: enforcement.verify.defaultVerify must be "deferred" or "required"',
        );
      }
      if (
        verify.requireExplicitDoD !== undefined &&
        typeof verify.requireExplicitDoD !== "boolean"
      ) {
        throw new Error(
          "tiers.json: enforcement.verify.requireExplicitDoD must be a boolean",
        );
      }
    }
    const escalateValue = enforcement.escalate;
    const snapshots: Record<string, unknown> = { maxDelegationDepth, escalate: escalateValue };
    if (
      escalateValue !== undefined &&
      typeof escalateValue === "object" &&
      escalateValue !== null
    ) {
      const escalate = escalateValue as Record<string, unknown>;
      rejectPrototypeKeys(escalate, "enforcement.escalate");
      const effortBump = escalate.effortBump;
      if (effortBump !== undefined && typeof effortBump !== "boolean") {
        throw new Error(`tiers.json: enforcement.escalate.effortBump must be a boolean (got ${describeValue(effortBump)})`);
      }
      const effortBumpMax = escalate.effortBumpMax;
      if (
        effortBumpMax !== undefined &&
        !EFFORT_LEVELS.some((level) => level === effortBumpMax)
      ) {
        throw new Error(
          `tiers.json: enforcement.escalate.effortBumpMax must be one of ${EFFORT_LEVELS.join("|")} (got ${describeValue(effortBumpMax)})`,
        );
      }
      const variantSteps = escalate.variantSteps;
      if (variantSteps !== undefined && !pickEnum(VARIANT_STEP_MODES, variantSteps)) {
        throw new Error(
          `tiers.json: enforcement.escalate.variantSteps must be one of ${VARIANT_STEP_MODES.join("|")} (got ${describeValue(variantSteps)})`,
        );
      }
      snapshots.escalate = withValidatedSnapshots(escalate, { effortBump, effortBumpMax, variantSteps });
      if (
        escalate.costCeiling !== undefined &&
        typeof escalate.costCeiling === "object" &&
        escalate.costCeiling !== null
      ) {
        const costCeiling = escalate.costCeiling as Record<string, unknown>;
        if (costCeiling.multiple !== undefined) {
          if (
            typeof costCeiling.multiple !== "number" ||
            costCeiling.multiple <= 0
          ) {
            throw new Error(
              "tiers.json: enforcement.escalate.costCeiling.multiple must be a number > 0",
            );
          }
        }
      }
      if (escalate.ladder !== undefined) {
        if (
          !Array.isArray(escalate.ladder) ||
          !escalate.ladder.every((s: unknown) => typeof s === "string")
        ) {
          throw new Error(
            "tiers.json: enforcement.escalate.ladder must be an array of strings",
          );
        }
      }
      if (escalate.maxAttemptsPerTier !== undefined) {
        if (
          typeof escalate.maxAttemptsPerTier !== "number" ||
          !Number.isInteger(escalate.maxAttemptsPerTier) ||
          escalate.maxAttemptsPerTier < 0
        ) {
          throw new Error(
            "tiers.json: enforcement.escalate.maxAttemptsPerTier must be an integer >= 0",
          );
        }
      }
      if (escalate.maxTotalAttempts !== undefined) {
        if (
          typeof escalate.maxTotalAttempts !== "number" ||
          !Number.isInteger(escalate.maxTotalAttempts) ||
          escalate.maxTotalAttempts < 1
        ) {
          throw new Error(
            "tiers.json: enforcement.escalate.maxTotalAttempts must be an integer >= 1",
          );
        }
      }
      if (
        escalate.floorTier !== undefined &&
        escalate.floorTier !== null &&
        typeof escalate.floorTier !== "string"
      ) {
        throw new Error(
          "tiers.json: enforcement.escalate.floorTier must be a string or null",
        );
      }
    }
    if (
      enforcement.perTier !== undefined &&
      typeof enforcement.perTier === "object" &&
      enforcement.perTier !== null &&
      !Array.isArray(enforcement.perTier)
    ) {
      const perTier = enforcement.perTier as Record<string, unknown>;
      for (const [tierName, tierMode] of Object.entries(perTier)) {
        if (!["off", "advisory", "enforced"].includes(tierMode as string)) {
          throw new Error(
            `tiers.json: enforcement.perTier.${tierName} must be one of off|advisory|enforced`,
          );
        }
      }
    }
    if (
      enforcement.guard !== undefined &&
      typeof enforcement.guard === "object" &&
      enforcement.guard !== null
    ) {
      const guard = enforcement.guard as Record<string, unknown>;
      if (guard.budget !== undefined) {
        if (
          typeof guard.budget !== "number" ||
          !Number.isFinite(guard.budget) ||
          guard.budget < 1
        ) {
          throw new Error("tiers.json: enforcement.guard.budget must be a number >= 1");
        }
      }
      if (guard.blockScriptWrites !== undefined) {
        if (typeof guard.blockScriptWrites !== "boolean") {
          throw new Error(
            "tiers.json: enforcement.guard.blockScriptWrites must be a boolean",
          );
        }
      }
      for (const key of ["readDraftCap", "sameOpRetryCap"] as const) {
        if (guard[key] !== undefined) {
          if (
            typeof guard[key] !== "number" ||
            !Number.isInteger(guard[key]) ||
            (guard[key] as number) < 0
          ) {
            throw new Error(
              `tiers.json: enforcement.guard.${key} must be an integer >= 0`,
            );
          }
        }
      }
      for (const key of ["blockSelfScript", "deliverableFirst"] as const) {
        if (guard[key] !== undefined && typeof guard[key] !== "boolean") {
          throw new Error(
            `tiers.json: enforcement.guard.${key} must be a boolean`,
          );
        }
      }
    }
    if (
      enforcement.proportional !== undefined &&
      typeof enforcement.proportional === "object" &&
      enforcement.proportional !== null
    ) {
      const proportional = enforcement.proportional as Record<string, unknown>;
      if (
        proportional.trivialBypass !== undefined &&
        typeof proportional.trivialBypass !== "boolean"
      ) {
        throw new Error(
          "tiers.json: enforcement.proportional.trivialBypass must be a boolean",
        );
      }
    }
    return withValidatedSnapshots(enforcement, snapshots);
  }
}

// ---------------------------------------------------------------------------
// Cost-aware routing validation (#74)
//
// Unknown keys inside `routing` are ignored, not rejected: that is the policy of
// every other block in this file (see modelGenerations), so a config written for
// a newer release still loads on an older one. The only keys refused are the
// prototype-reparenting ones (rejectPrototypeKeys), as for `enforcement`.
// Validators read every value exactly once and return a plain snapshot of what
// they validated, so a config object cannot change between check and use.
// ---------------------------------------------------------------------------

/**
 * Agent ids in `routing.roles`: host agent names, case-sensitive (an agent may be
 * called `ContextScout` or `team/helper`; QA-1.1-5). Nothing that could not be a
 * name: no empty id, no whitespace, no `#`.
 */
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_./-]*$/;

/**
 * An agent id: {@link AGENT_ID_PATTERN}, and nothing path-like beyond a plain
 * `a/b`: no empty, `.` or `..` segment (`a//b`, `a/../b`, `a/./b`) and no
 * trailing `/` or `.` (QA-1.1-27).
 */
function isAgentId(id: string): boolean {
  return (
    AGENT_ID_PATTERN.test(id) &&
    !id.endsWith("/") &&
    !id.endsWith(".") &&
    !id.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  );
}
/** Environment variable names (`classifier.apiKeyEnv`). */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A variant id: non-empty, no whitespace, no `#` (the ref separator). */
const VARIANT_ID_PATTERN = /^[^\s#]+$/;

/** `value` as a member of `allowed`, narrowed without a cast. */
function pickEnum<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return allowed.find((candidate) => candidate === value);
}

function readEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
): T | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  const hit = pickEnum(allowed, value);
  if (hit === undefined) {
    throw new Error(
      `tiers.json: ${path}.${key} must be one of ${allowed.join("|")} (got ${describeRoutingValue(value, `${path}.${key}`)})`,
    );
  }
  return hit;
}

interface NumberRule {
  min: number;
  max: number;
  /** `min` itself is not allowed (an open lower bound). */
  minExclusive?: boolean;
  integer?: boolean;
}

function readNumber(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  rule: NumberRule,
): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  const inRange =
    typeof value === "number" &&
    Number.isFinite(value) &&
    (!rule.integer || Number.isInteger(value)) &&
    (rule.minExclusive ? value > rule.min : value >= rule.min) &&
    value <= rule.max;
  if (typeof value !== "number" || !inRange) {
    const lower = rule.minExclusive ? `> ${rule.min}` : `>= ${rule.min}`;
    throw new Error(
      `tiers.json: ${path}.${key} must be ${rule.integer ? "an integer" : "a number"} ${lower} and <= ${rule.max} (got ${describeRoutingValue(value, `${path}.${key}`)})`,
    );
  }
  return value;
}

function readBoolean(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`tiers.json: ${path}.${key} must be a boolean (got ${describeRoutingValue(value, `${path}.${key}`)})`);
  }
  return value;
}

/** A nested object block; `null` and arrays are refused (an override `null` would erase a block). */
function readBlock(
  parent: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> | undefined {
  const value = parent[key];
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new Error(`tiers.json: ${path}.${key} must be an object (got ${describeRoutingValue(value, `${path}.${key}`)})`);
  }
  rejectPrototypeKeys(value, `${path}.${key}`);
  return value;
}

/**
 * An absolute path, or `~` / `~/…` / `~\...` (the home directory; expanded by
 * resolveRouting). On Windows "absolute" means a drive letter (`C:\x`, `C:/x`) or
 * a UNC path (`\\server\share`): a rooted path without a drive (`\x`, `/x`) is
 * relative to the current drive and so to wherever the process happens to run
 * (QA-1.1-27).
 */
function isAbsoluteOrHomePath(value: string): boolean {
  if (value === "~" || /^~[\\/]/.test(value)) return true;
  if (!isAbsolute(value)) return false;
  return process.platform !== "win32" || /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(value);
}

/** `provider/model` or `provider/model#variant` (a catalog reference). */
function isCatalogRef(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const hash = value.indexOf("#");
  if (hash === -1) return parseModelRef(value) !== undefined;
  return VARIANT_ID_PATTERN.test(value.slice(hash + 1)) && parseModelRef(value.slice(0, hash)) !== undefined;
}

/** `model` / `backend` pair read from a classifier block or a per-preset override. */
function readClassifierModel(obj: Record<string, unknown>, path: string): string | null | undefined {
  const model = obj.model;
  if (model === undefined || model === null) return model;
  if (!isCatalogRef(model)) {
    throw new Error(
      `tiers.json: ${path}.model must be null or a 'provider/model[#variant]' string (got ${describeRoutingValue(model, `${path}.model`)})`,
    );
  }
  return model;
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** D3: a backend other than `rules` needs a model; the HTTP backends also need a URL. */
function assertClassifierUsable(
  path: string,
  backend: ClassifierBackend,
  model: string | null | undefined,
  baseUrl: string | null | undefined,
  modelKeys: string,
): void {
  if (backend === "rules") return;
  if (typeof model !== "string" || model === "") {
    throw new Error(
      `tiers.json: ${modelKeys} must be a non-empty 'provider/model[#variant]' string when ${path}.backend is "${backend}" (the classifier is never picked automatically)`,
    );
  }
  if ((backend === "openai-compatible" || backend === "typesafe") && !baseUrl) {
    throw new Error(
      `tiers.json: routing.classifier.baseUrl must be an http(s) URL when ${path}.backend is "${backend}"`,
    );
  }
}

function validateClassifier(routing: Record<string, unknown>): ClassifierConfig | undefined {
  const c = readBlock(routing, "classifier", "routing");
  if (c === undefined) return undefined;
  const path = "routing.classifier";
  const out: ClassifierConfig = {};

  const backend = readEnum(c, "backend", path, CLASSIFIER_BACKENDS);
  if (backend !== undefined) out.backend = backend;

  const model = readClassifierModel(c, path);
  if (model !== undefined) out.model = model;

  const baseUrl = c.baseUrl;
  if (baseUrl !== undefined && baseUrl !== null) {
    if (typeof baseUrl !== "string" || !isHttpUrl(baseUrl)) {
      throw new Error(
        `tiers.json: ${path}.baseUrl must be null or an http(s) URL (value not shown)`,
      );
    }
  }
  if (baseUrl !== undefined) out.baseUrl = baseUrl;

  const apiKeyEnv = c.apiKeyEnv;
  if (apiKeyEnv !== undefined && apiKeyEnv !== null) {
    if (typeof apiKeyEnv !== "string" || !ENV_NAME_PATTERN.test(apiKeyEnv)) {
      throw new Error(
        `tiers.json: ${path}.apiKeyEnv must be null or an environment variable name (value not shown)`,
      );
    }
  }
  if (apiKeyEnv !== undefined) out.apiKeyEnv = apiKeyEnv;

  const timeoutMs = readNumber(c, "timeoutMs", path, { min: 100, max: 30_000, integer: true });
  if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;

  const samples = c.samples;
  if (samples !== undefined) {
    if (samples !== 1 && samples !== 3) {
      throw new Error(`tiers.json: ${path}.samples must be 1 or 3 (got ${describeRoutingValue(samples, `${path}.samples`)})`);
    }
    out.samples = samples;
  }

  const maxStateChars = readNumber(c, "maxStateChars", path, { min: 200, max: 20_000, integer: true });
  if (maxStateChars !== undefined) out.maxStateChars = maxStateChars;

  const presets = readBlock(c, "presets", path);
  if (presets !== undefined) {
    const snapshot: Record<string, ClassifierPresetOverride> = {};
    for (const [presetName, entry] of Object.entries(presets)) {
      const entryPath = `${path}.presets.'${presetName}'`;
      if (!isPlainObject(entry)) {
        throw new Error(`tiers.json: ${entryPath} must be an object (got ${describeRoutingValue(entry, entryPath)})`);
      }
      rejectPrototypeKeys(entry, entryPath);
      const override: ClassifierPresetOverride = {};
      const entryBackend = readEnum(entry, "backend", entryPath, CLASSIFIER_BACKENDS);
      if (entryBackend !== undefined) override.backend = entryBackend;
      const entryModel = readClassifierModel(entry, entryPath);
      if (entryModel !== undefined) override.model = entryModel;
      snapshot[presetName] = override;
    }
    out.presets = snapshot;
  }

  // The top level and every per-preset override must each resolve to a usable
  // classifier, whichever layer supplied which key.
  const effectiveBackend = out.backend ?? "rules";
  assertClassifierUsable(path, effectiveBackend, out.model, out.baseUrl, `${path}.model`);
  for (const [presetName, override] of Object.entries(out.presets ?? {})) {
    const entryPath = `${path}.presets.'${presetName}'`;
    assertClassifierUsable(
      entryPath,
      override.backend ?? effectiveBackend,
      override.model !== undefined ? override.model : out.model,
      out.baseUrl,
      `${path}.model or ${entryPath}.model`,
    );
  }
  return out;
}

function validateRoles(routing: Record<string, unknown>): Record<string, string[]> | undefined {
  const roles = readBlock(routing, "roles", "routing");
  if (roles === undefined) return undefined;
  const out: Record<string, string[]> = {};
  for (const [taskClass, agents] of Object.entries(roles)) {
    if (!pickEnum(ROUTING_TASK_CLASSES, taskClass)) {
      throw new Error(
        `tiers.json: routing.roles class '${taskClass}' must be one of ${ROUTING_TASK_CLASSES.join("|")}`,
      );
    }
    // An empty list is allowed: it means "no native candidates for this class"
    // (a deliberate deviation from "non-empty arrays", QA-1.1-7).
    if (!Array.isArray(agents)) {
      throw new Error(
        `tiers.json: routing.roles.'${taskClass}' must be an array of agent ids (got ${describeValue(agents)})`,
      );
    }
    const ids: string[] = [];
    for (const agent of agents as unknown[]) {
      if (typeof agent !== "string" || !isAgentId(agent)) {
        throw new Error(
          `tiers.json: routing.roles.'${taskClass}' entries must be agent ids matching ${AGENT_ID_PATTERN.source}, without '.' or '..' segments and not ending in '/' or '.' (got ${describeValue(agent)})`,
        );
      }
      ids.push(agent);
    }
    out[taskClass] = ids;
  }
  return out;
}

const BACKGROUND_MODES: readonly BackgroundMode[] = ["auto", "model", "off"];

/**
 * Environment override for `routing.background.mode` (OpenCode v2): `off`, `model` or `auto`, case-insensitive, highest
 * priority. For one-shot runs (`opencode run`, CI, scripts): the host exits when the orchestrator ends its turn, so a
 * background dispatch is lost; `MODEL_ROUTER_BACKGROUND=off` keeps every dispatch foreground without editing the config.
 */
export const BACKGROUND_ENV = "MODEL_ROUTER_BACKGROUND";

/** The mode `BACKGROUND_ENV` asks for; unset or empty: none; any other value: none plus the issue to warn once. */
export function backgroundModeFromEnv(raw: string | undefined): { mode?: BackgroundMode; issue?: string } {
  if (raw === undefined || raw.trim() === "") return {};
  const value = raw.trim().toLowerCase();
  if ((BACKGROUND_MODES as readonly string[]).includes(value)) return { mode: value as BackgroundMode };
  return { issue: `${BACKGROUND_ENV}="${raw}" is not one of ${BACKGROUND_MODES.join("|")}; ignored, routing.background.mode applies` };
}

const LEASES_MODES: readonly LeasesMode[] = ["enforce", "off"];
const LEASES_RUN_POLICIES: readonly LeasesRunPolicy[] = ["annotate", "refuse"];
const BACKGROUND_MIN_PREDICTED_MAX_MS = 3_600_000;

interface TolerantBlock<T> {
  readonly value: T | undefined;
  readonly issues: string[];
}

function showTolerant(value: unknown): string {
  const text = typeof value === "string" ? JSON.stringify(value) : (JSON.stringify(value) ?? String(value));
  return text.length <= 60 ? text : `${text.slice(0, 59)}…`;
}

/** One tolerant enum key: an invalid value yields an issue and no value (the default applies). */
function tolerantEnum<T extends string>(
  block: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
  fallback: T,
  issues: string[],
): T | undefined {
  const raw = block[key];
  if (raw === undefined) return undefined;
  const hit = pickEnum(allowed, raw);
  if (hit !== undefined) return hit;
  issues.push(`${path}.${key} must be ${allowed.join("|")} (got ${showTolerant(raw)}); using ${fallback}`);
  return undefined;
}

/**
 * `routing.background` (OpenCode v2 only). Tolerant like the roles keys: an invalid
 * entry never throws, it is reported in `issues` and the default applies.
 */
function sanitizeBackground(value: unknown): TolerantBlock<BackgroundConfig> {
  const issues: string[] = [];
  if (value === undefined) return { value: undefined, issues };
  if (!isPlainObject(value)) {
    issues.push(`routing.background must be an object (got ${showTolerant(value)}); ignored`);
    return { value: undefined, issues };
  }
  const out: BackgroundConfig = {};
  const mode = tolerantEnum(value, "mode", "routing.background", BACKGROUND_MODES, ROUTING_DEFAULTS.background.mode, issues);
  if (mode !== undefined) out.mode = mode;
  const ms = value.minPredictedMs;
  if (ms !== undefined) {
    if (typeof ms === "number" && Number.isInteger(ms) && ms >= 0 && ms <= BACKGROUND_MIN_PREDICTED_MAX_MS) {
      out.minPredictedMs = ms;
    } else {
      issues.push(
        `routing.background.minPredictedMs must be an integer from 0 to ${BACKGROUND_MIN_PREDICTED_MAX_MS} (got ${showTolerant(ms)}); using ${ROUTING_DEFAULTS.background.minPredictedMs}`,
      );
    }
  }
  return { value: out, issues };
}

/** `routing.roleFloor` (v2 roles only): an invalid value fails closed to strict, with an issue. */
export function sanitizeRoleFloor(value: unknown): TolerantBlock<RoleFloorMode> {
  const issues: string[] = [];
  const mode = tolerantEnum({ roleFloor: value }, "roleFloor", "routing", ["strict", "gated"] as const, "strict", issues);
  return { value: mode ?? (value === undefined ? undefined : "strict"), issues };
}

/** `routing.leases` (OpenCode v2 only); tolerant, see {@link sanitizeBackground}. */
function sanitizeLeases(value: unknown): TolerantBlock<LeasesConfig> {
  const issues: string[] = [];
  if (value === undefined) return { value: undefined, issues };
  if (!isPlainObject(value)) {
    issues.push(`routing.leases must be an object (got ${showTolerant(value)}); ignored`);
    return { value: undefined, issues };
  }
  const out: LeasesConfig = {};
  const mode = tolerantEnum(value, "mode", "routing.leases", LEASES_MODES, ROUTING_DEFAULTS.leases.mode, issues);
  if (mode !== undefined) out.mode = mode;
  const run = tolerantEnum(value, "run", "routing.leases", LEASES_RUN_POLICIES, ROUTING_DEFAULTS.leases.run, issues);
  if (run !== undefined) out.run = run;
  return { value: out, issues };
}

/** `routing.orphans` (OpenCode v2 only); tolerant, see {@link sanitizeBackground}. */
function sanitizeOrphans(value: unknown): TolerantBlock<OrphansConfig> {
  const issues: string[] = [];
  if (value === undefined) return { value: undefined, issues };
  if (!isPlainObject(value)) {
    issues.push(`routing.orphans must be an object (got ${showTolerant(value)}); ignored`);
    return { value: undefined, issues };
  }
  const out: OrphansConfig = {};
  const resume = tolerantEnum(value, "resume", "routing.orphans", ["refuse", "allow"] as const, ROUTING_DEFAULTS.orphans.resume, issues);
  if (resume !== undefined) out.resume = resume;
  return { value: out, issues };
}

/** `routing.continuation` (OpenCode v2 only); tolerant, see {@link sanitizeBackground}. */
function sanitizeContinuation(value: unknown): TolerantBlock<ContinuationConfig> {
  const issues: string[] = [];
  if (value === undefined) return { value: undefined, issues };
  if (!isPlainObject(value)) {
    issues.push(`routing.continuation must be an object (got ${showTolerant(value)}); ignored`);
    return { value: undefined, issues };
  }
  const out: ContinuationConfig = {};
  const budget = tolerantEnum(value, "budget", "routing.continuation", CONTINUATION_BUDGET_MODES, CONTINUATION_DEFAULTS.budget, issues);
  if (budget !== undefined) out.budget = budget;
  return { value: out, issues };
}

const EXECUTOR_APPROVE_MODES = ["ask", "auto"] as const;
const EXECUTOR_CROSS_PHASE_MODES = ["gate", "inferred"] as const;
const EXECUTOR_LAND_MODES = ["ff-when-clean", "manual"] as const;
const EXECUTOR_INTEGER_KEYS = [
  "maxParallel",
  "batchMax",
  "maxAttempts",
  "qaMaxRounds",
  "sharedContextChars",
  "capacityCooldownMs",
  "capacityPauseMs",
  "wakeDebounceMs",
] as const;
const EXECUTOR_BREAKER_INTEGER_KEYS = ["minAttempts", "consecutiveFailures"] as const;
const UNSAFE_OBJECT_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

/** An inclusive-range number key; an invalid value yields an issue and no value (the default applies). */
function tolerantRange(
  block: Record<string, unknown>,
  key: string,
  path: string,
  range: readonly [number, number],
  fallback: number,
  integer: boolean,
  issues: string[],
): number | undefined {
  const raw = block[key];
  if (raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw) && (!integer || Number.isInteger(raw)) && raw >= range[0] && raw <= range[1]) {
    return raw;
  }
  issues.push(
    `${path}.${key} must be ${integer ? "an integer" : "a number"} from ${range[0]} to ${range[1]} (got ${showTolerant(raw)}); using ${fallback}`,
  );
  return undefined;
}

/**
 * Repo-independent rules for `routing.executor.slotsDir` on `platform`. win32: an absolute drive path
 * (`C:\…`), not a drive root, not UNC / device, and free of `*`. POSIX (#192): an absolute path, not `/`,
 * without `//`, `*`, a `.`/`..` segment or a control character. Returns the problem, or `undefined`
 * when valid. The repository-relative rules are {@link validateSlotsDir}.
 */
export function slotsDirProblem(value: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return posixSlotsDirProblem(value);
  if (value.includes("*")) return "must not contain '*'";
  if (/^[\\/]{2}/.test(value)) return "must not be a UNC or device path";
  if (!/^[A-Za-z]:[\\/]/.test(value)) return "must be an absolute path on a drive (like C:\\.omr-slots)";
  if (/^[A-Za-z]:[\\/]*$/.test(win32.normalize(value))) return "must not be a drive root";
  // QA-4.1-4: Win32 strips a trailing dot or space from a segment and expands an 8.3 short name,
  // so such a spelling can name another directory than the one the repository rules compared.
  const segments = value.slice(2).split(/[\\/]+/).filter((s) => s !== "");
  if (segments.some((s) => s.endsWith(".") || s.endsWith(" "))) return "must not have a path segment ending in '.' or a space";
  if (segments.some((s) => /~[0-9]+(\.[^.]*)?$/.test(s))) return "must not use an 8.3 short name (a '~N' segment)";
  return undefined;
}

/** #192: the stored text of a `slotsDir`: on POSIX without a trailing `/` (`/` itself is kept); win32 as written. */
export function slotsDirText(value: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? value : value.replace(/^(.+?)\/+$/, "$1");
}

/** The POSIX rules of {@link slotsDirProblem} (as the text rules of a work root, `rootTextProblem`). */
function posixSlotsDirProblem(value: string): string | undefined {
  if (value.includes("*")) return "must not contain '*'";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "must not contain a control character";
  if (!value.startsWith("/")) return "must be an absolute path (like /home/me/.omr-slots)";
  if (value.includes("//")) return "must not contain '//'";
  if (value === "/") return "must not be the filesystem root";
  if (value.split("/").some((s) => s === "." || s === "..")) return "must not have a '.' or '..' segment";
  return undefined;
}

/**
 * Resolve links of the longest existing prefix of `p`; the missing tail is appended unchanged.
 * `realpathSync.native` (QA-4.1-4): on win32 it also resolves junctions and 8.3 short names.
 */
export function realpathOfExistingPrefix(p: string): string {
  const tail: string[] = [];
  let current = p;
  for (;;) {
    try {
      return tail.length === 0 ? realpathSync.native(current) : join(realpathSync.native(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return p;
      tail.push(current.slice(parent.length).replace(/^[\\/]+/, ""));
      current = parent;
    }
  }
}

export type SlotsDirCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * The repository-relative rules for `routing.executor.slotsDir` (D18), for approval, where the
 * repository is known (the approve-time call comes with the release that registers the executor,
 * Phase 5.1): `slotsDir` must pass {@link slotsDirProblem}, sit on the repository's drive, and be
 * neither inside nor an ancestor of `toplevel` (the repository's top-level directory). Native
 * realpaths (junctions, 8.3 names resolved) are compared, case-insensitively on win32.
 */
export function validateSlotsDir(slotsDir: string, toplevel: string): SlotsDirCheck {
  const base = slotsDirProblem(slotsDir, process.platform);
  if (base !== undefined) return { ok: false, reason: base };
  const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  const pathApi = process.platform === "win32" ? win32 : posix;
  const slots = fold(pathApi.resolve(realpathOfExistingPrefix(slotsDir)));
  const repo = fold(pathApi.resolve(realpathOfExistingPrefix(toplevel)));
  if (fold(pathApi.parse(slots).root) !== fold(pathApi.parse(repo).root)) {
    return { ok: false, reason: "must be on the repository's drive" };
  }
  const within = (outer: string, inner: string): boolean => {
    const rel = pathApi.relative(outer, inner);
    return rel === "" || !(rel === ".." || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel));
  };
  if (within(repo, slots)) return { ok: false, reason: "must not be inside the repository" };
  if (within(slots, repo)) return { ok: false, reason: "must not be an ancestor of the repository" };
  return { ok: true };
}

/** A `[{script, args}]` list (a `router_run`-style reference); `undefined` when any entry is malformed. */
function parseRunRefs(value: unknown): RunCommandRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RunCommandRef[] = [];
  for (const entry of value as unknown[]) {
    if (!isPlainObject(entry) || typeof entry.script !== "string" || entry.script.trim() === "") return undefined;
    const args = entry.args === undefined ? [] : entry.args;
    if (!Array.isArray(args) || !(args as unknown[]).every((a) => typeof a === "string")) return undefined;
    out.push({ script: entry.script, args: [...(args as string[])] });
  }
  return out;
}

/** `{ <manager>: string[][] }` (argv arrays); `undefined` when malformed. */
function parseProvision(value: unknown): Record<string, string[][]> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, string[][]> = {};
  for (const [manager, argvs] of Object.entries(value)) {
    if (manager === "" || UNSAFE_OBJECT_KEYS.includes(manager) || !Array.isArray(argvs)) return undefined;
    const list: string[][] = [];
    for (const argv of argvs as unknown[]) {
      if (!Array.isArray(argv) || argv.length === 0) return undefined;
      if (!(argv as unknown[]).every((a) => typeof a === "string") || (argv as string[])[0] === "") return undefined;
      list.push([...(argv as string[])]);
    }
    out[manager] = list;
  }
  return out;
}

/**
 * `routing.executor` (OpenCode v2 only), tolerant like {@link sanitizeBackground}: an invalid entry
 * never throws, it is reported in `issues` and the default applies. The trusted keys are dropped
 * from a project layer before this runs (`GLOBAL_ONLY_ROUTING_KEYS`).
 */
function sanitizeExecutor(value: unknown): TolerantBlock<ExecutorOverrides> {
  const issues: string[] = [];
  if (value === undefined) return { value: undefined, issues };
  if (!isPlainObject(value)) {
    issues.push(`routing.executor must be an object (got ${showTolerant(value)}); ignored`);
    return { value: undefined, issues };
  }
  const p = "routing.executor";
  const d = ROUTING_DEFAULTS.executor;
  const out: ExecutorOverrides = {};

  for (const key of EXECUTOR_INTEGER_KEYS) {
    const v = tolerantRange(value, key, p, EXECUTOR_LIMITS[key], d[key], true, issues);
    if (v !== undefined) out[key] = v;
  }
  const approve = tolerantEnum(value, "approve", p, EXECUTOR_APPROVE_MODES, d.approve, issues);
  if (approve !== undefined) out.approve = approve;
  const crossPhase = tolerantEnum(value, "crossPhase", p, EXECUTOR_CROSS_PHASE_MODES, d.crossPhase, issues);
  if (crossPhase !== undefined) out.crossPhase = crossPhase;
  const land = tolerantEnum(value, "land", p, EXECUTOR_LAND_MODES, d.land, issues);
  if (land !== undefined) out.land = land;

  const rawSlotsDir = value.slotsDir;
  if (rawSlotsDir !== undefined) {
    // #192: on POSIX a trailing `/` is dropped before the rules and storage, so the pool and the role-agent grant see one name.
    const slotsDir = typeof rawSlotsDir === "string" ? slotsDirText(rawSlotsDir, process.platform) : rawSlotsDir;
    const problem = slotsDir === null ? undefined : typeof slotsDir !== "string" ? "must be a string or null" : slotsDirProblem(slotsDir, process.platform);
    if (problem === undefined) out.slotsDir = slotsDir as string | null;
    else issues.push(`${p}.slotsDir ${problem} (got ${showTolerant(rawSlotsDir)}); using ${d.slotsDir}`);
  }

  const checks = value.integrationChecks;
  if (checks !== undefined) {
    const refs = checks === "auto" ? "auto" : parseRunRefs(checks);
    if (refs !== undefined) out.integrationChecks = refs;
    else issues.push(`${p}.integrationChecks must be "auto" or an array of {script, args} (got ${showTolerant(checks)}); using ${d.integrationChecks}`);
  }
  const suite = value.phaseSuite;
  if (suite !== undefined) {
    const refs = suite === "auto" || suite === "full" || suite === "off" ? suite : parseRunRefs(suite);
    if (refs !== undefined) out.phaseSuite = refs;
    else issues.push(`${p}.phaseSuite must be "auto", "full", "off" or an array of {script, args} (got ${showTolerant(suite)}); using ${d.phaseSuite}`);
  }
  const provision = value.provision;
  if (provision !== undefined) {
    const parsed = provision === "auto" ? "auto" : parseProvision(provision);
    if (parsed !== undefined) out.provision = parsed;
    else issues.push(`${p}.provision must be "auto" or an object of argv arrays per manager (got ${showTolerant(provision)}); using ${d.provision}`);
  }
  const python = value.python;
  if (python !== undefined) {
    if (typeof python === "string" && (python === "auto" || (isAbsolute(python) && !python.includes("\0")))) out.python = python;
    else issues.push(`${p}.python must be "auto" or an absolute path (got ${showTolerant(python)}); using ${d.python}`);
  }

  const breaker = value.circuitBreaker;
  if (breaker !== undefined) {
    if (!isPlainObject(breaker)) {
      issues.push(`${p}.circuitBreaker must be an object (got ${showTolerant(breaker)}); ignored`);
    } else {
      const bp = `${p}.circuitBreaker`;
      const b: Partial<ExecutorConfig["circuitBreaker"]> = {};
      const ratio = tolerantRange(breaker, "failureRatio", bp, EXECUTOR_LIMITS.failureRatio, d.circuitBreaker.failureRatio, false, issues);
      if (ratio !== undefined) b.failureRatio = ratio;
      for (const key of EXECUTOR_BREAKER_INTEGER_KEYS) {
        const v = tolerantRange(breaker, key, bp, EXECUTOR_LIMITS[key], d.circuitBreaker[key], true, issues);
        if (v !== undefined) b[key] = v;
      }
      out.circuitBreaker = b;
    }
  }
  return { value: out, issues };
}

/**
 * The v2-only `routing` keys the raw config configures, as dotted paths in a fixed order.
 * `raw` is the config as written (its `routing` block is read) or the `routing` block
 * itself. A key counts when it is present and not `undefined`, whether or not its value is
 * valid. On v1, where they are ignored, `index.ts` logs ONE notice per process that names
 * every configured key (QA-2.1-32). A `routing.executor` that is not an object is named as
 * `routing.executor` (QA-4.1-19): v1 does not log its validation issue.
 */
export function configuredV2OnlyKeys(raw: unknown): string[] {
  const routing = isPlainObject(raw) && isPlainObject(raw.routing) ? raw.routing : isPlainObject(raw) ? raw : undefined;
  if (routing === undefined) return [];
  const keys: string[] = [];
  const candidates: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["background", ["mode", "minPredictedMs"]],
    ["leases", ["mode", "run"]],
    ["orphans", ["resume"]],
  ];
  for (const [block, children] of candidates) {
    const value = routing[block];
    if (!isPlainObject(value)) {
      if (block === "orphans" && value !== undefined) keys.push("routing.orphans");
      continue;
    }
    for (const child of children) {
      if (Object.hasOwn(value, child) && value[child] !== undefined) keys.push(`routing.${block}.${child}`);
    }
  }
  const executor = routing.executor;
  if (!isPlainObject(executor)) {
    // QA-4.1-19: an executor that is not an object is named whole; its validation issue is v2-only.
    if (Object.hasOwn(routing, "executor") && executor !== undefined) keys.push("routing.executor");
  } else {
    for (const child of ROUTING_KNOWN_KEYS.executor!) {
      if (!Object.hasOwn(executor, child) || executor[child] === undefined) continue;
      const nested = executor[child];
      if (child === "circuitBreaker" && isPlainObject(nested)) {
        for (const leaf of ROUTING_KNOWN_KEYS.circuitBreaker!) {
          if (Object.hasOwn(nested, leaf) && nested[leaf] !== undefined) keys.push(`routing.executor.circuitBreaker.${leaf}`);
        }
      } else {
        keys.push(`routing.executor.${child}`);
      }
    }
  }
  return keys;
}

/**
 * Validate `routing` and return a snapshot of the validated values (or
 * `undefined` when absent). Defaults are NOT applied here; see resolveRouting.
 */
function validateRouting(value: unknown): RoutingConfig | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new Error(`tiers.json: 'routing' must be an object (got ${describeRoutingValue(value, "routing")})`);
  }
  rejectPrototypeKeys(value, "routing");
  const routing = value;
  const out: RoutingConfig = {};

  const engine = readEnum(routing, "engine", "routing", ROUTING_ENGINES);
  if (engine !== undefined) out.engine = engine;
  const profile = readEnum(routing, "profile", "routing", ROUTING_PROFILES);
  if (profile !== undefined) out.profile = profile;
  const margin = readNumber(routing, "margin", "routing", { min: 0, max: 0.9 });
  if (margin !== undefined) out.margin = margin;
  const minClassConfidence = readNumber(routing, "minClassConfidence", "routing", { min: 0, max: 1 });
  if (minClassConfidence !== undefined) out.minClassConfidence = minClassConfidence;

  const detection = readBlock(routing, "detection", "routing");
  if (detection !== undefined) {
    const d: DetectionConfig = {};
    for (const key of ["deterministic", "grader", "none"] as const) {
      const v = readNumber(detection, key, "routing.detection", { min: 0, max: 1 });
      if (v !== undefined) d[key] = v;
    }
    // A deeper check cannot catch less than a shallower one (QA-1.1-13); compared
    // on the effective values, so one key can break the order against a default.
    const dd = ROUTING_DEFAULTS.detection;
    const effective = {
      deterministic: d.deterministic ?? dd.deterministic,
      grader: d.grader ?? dd.grader,
      none: d.none ?? dd.none,
    };
    if (!(effective.deterministic >= effective.grader && effective.grader >= effective.none)) {
      throw new Error(
        `tiers.json: routing.detection must satisfy deterministic >= grader >= none, because a deeper check cannot catch less than a shallower one (got deterministic ${effective.deterministic}, grader ${effective.grader}, none ${effective.none})`,
      );
    }
    out.detection = d;
  }

  const classifier = validateClassifier(routing);
  if (classifier !== undefined) out.classifier = classifier;
  const roles = validateRoles(routing);
  if (roles !== undefined) out.roles = roles;

  // Roles keys (#84): tolerant per entry, never throw (see roles-config.ts).
  const delegation = sanitizeDelegation(routing.delegation).value;
  if (delegation !== undefined) out.delegation = delegation;
  const roleFloor = sanitizeRoleFloor(routing.roleFloor).value;
  if (roleFloor !== undefined) out.roleFloor = roleFloor;
  const exploration = sanitizeExploration(routing.exploration).value;
  if (exploration !== undefined) out.exploration = exploration;
  const run = sanitizeRun(routing.run).value;
  if (run !== undefined) out.run = run;
  const workRoots = sanitizeWorkRoots(routing.workRoots).value;
  if (workRoots !== undefined) out.workRoots = workRoots;
  const repoParents = sanitizeRepoParents(routing.repoParents).value;
  if (repoParents !== undefined) out.repoParents = repoParents;
  const repoDepth = sanitizeRepoDepth(routing.repoDepth).value;
  if (repoDepth !== undefined) out.repoDepth = repoDepth;
  const repoExclude = sanitizeRepoExclude(routing.repoExclude).value;
  if (repoExclude !== undefined) out.repoExclude = repoExclude;
  const repoApprovalDays = sanitizeRepoApprovalDays(routing.repoApprovalDays).value;
  if (repoApprovalDays !== undefined) out.repoApprovalDays = repoApprovalDays;

  // Phase 2.1 keys (OpenCode v2 only): tolerant, issues surface as notices.
  const background = sanitizeBackground(routing.background).value;
  if (background !== undefined) out.background = background;
  const leases = sanitizeLeases(routing.leases).value;
  if (leases !== undefined) out.leases = leases;
  const orphans = sanitizeOrphans(routing.orphans).value;
  if (orphans !== undefined) out.orphans = orphans;
  const continuation = sanitizeContinuation(routing.continuation).value;
  if (continuation !== undefined) out.continuation = continuation;
  const executor = sanitizeExecutor(routing.executor).value;
  if (executor !== undefined) out.executor = executor;

  const outcomes = readBlock(routing, "outcomes", "routing");
  if (outcomes !== undefined) {
    const o: OutcomesConfig = {};
    const path = outcomes.path;
    if (path !== undefined) {
      if (path !== null && (typeof path !== "string" || !isAbsoluteOrHomePath(path))) {
        throw new Error(
          `tiers.json: routing.outcomes.path must be null or an absolute path; a leading ~ means the home directory (got ${describeValue(path)})`,
        );
      }
      o.path = path;
    }
    const halfLifeDays = readNumber(outcomes, "halfLifeDays", "routing.outcomes", { min: 1, max: 365 });
    if (halfLifeDays !== undefined) o.halfLifeDays = halfLifeDays;
    const maxEffectiveSamples = readNumber(outcomes, "maxEffectiveSamples", "routing.outcomes", {
      min: 5,
      max: 1000,
    });
    if (maxEffectiveSamples !== undefined) o.maxEffectiveSamples = maxEffectiveSamples;
    out.outcomes = o;
  }

  const sessionReuse = readBlock(routing, "sessionReuse", "routing");
  if (sessionReuse !== undefined) {
    const s: SessionReuseConfig = {};
    const maxContextFraction = readNumber(sessionReuse, "maxContextFraction", "routing.sessionReuse", {
      min: 0,
      max: 0.95,
      minExclusive: true,
    });
    if (maxContextFraction !== undefined) s.maxContextFraction = maxContextFraction;
    out.sessionReuse = s;
  }

  const advisor = readBlock(routing, "advisor", "routing");
  if (advisor !== undefined) {
    const a: AdvisorConfig = {};
    const enabled = readBoolean(advisor, "enabled", "routing.advisor");
    if (enabled !== undefined) a.enabled = enabled;
    const notify = readBoolean(advisor, "notify", "routing.advisor");
    if (notify !== undefined) a.notify = notify;
    const noticeIntervalHours = readNumber(advisor, "noticeIntervalHours", "routing.advisor", {
      min: 1,
      max: 720,
    });
    if (noticeIntervalHours !== undefined) a.noticeIntervalHours = noticeIntervalHours;
    out.advisor = a;
  }

  return out;
}

/** A `candidates` entry after validation (every key optional, see {@link TierCandidate}). */
type CandidateSpec = TierCandidate;

/** The identity of a rung: its model and variant (an omitted variant is the default variant). */
function rungKey(model: string, variant: string | undefined): string {
  return `${model}\u0000${variant ?? ""}`;
}

/** The keys of a tier (raw or validated) the cost resolution reads. */
interface CostSource {
  model?: unknown;
  variant?: unknown;
  effort?: unknown;
  costRatio?: unknown;
  candidates?: unknown;
}

/** A usable costRatio: a finite number above 0. */
function isCostRatio(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** The built-in Anthropic table's value for a rung; on `v2` only (v1 and an unset host keep the per-tier defaults). */
function tableCostRatio(model: unknown, variant: unknown, effort: unknown): number | undefined {
  return configBuildHost === "v2" ? defaultAnthropicCostRatio(model, variant, effort) : undefined;
}

/**
 * The built-in capability score of a rung (Artificial Analysis Intelligence Index, see `cost-table.ts`), on `v2`
 * only: `undefined` on v1, with the host unset, or for a model or effort the table does not cover. A tier's own rung
 * passes the tier's `effort`; any other rung has none of its own and is looked up by its `variant` only.
 */
export function rungCapabilityScore(model: string, variant: string | undefined, effort?: string): number | undefined {
  return configBuildHost === "v2" ? defaultAnthropicCapability(model, variant, effort) : undefined;
}

/** The capability score of a tier's own rung, by its `(model, variant, effort)`; see {@link rungCapabilityScore}. */
export function tierCapabilityScore(tier: TierConfig): number | undefined {
  return rungCapabilityScore(tier.model, tier.variant, tier.effort);
}

/**
 * The `costRatio` the tier's own rung states in its `candidates` (the first entry naming the tier's own
 * `(model, variant)`, as {@link ownRungProblem} finds it), when it is usable. Tolerates an unvalidated list.
 */
function ownRungStatedCost(tier: CostSource): number | undefined {
  const listed = tier.candidates;
  if (!Array.isArray(listed) || typeof tier.model !== "string") return undefined;
  const ownKey = rungKey(tier.model, typeof tier.variant === "string" ? tier.variant : undefined);
  for (const entry of listed) {
    if (!isPlainObject(entry)) continue;
    const model = entry.model === undefined ? tier.model : entry.model;
    const variant = entry.variant;
    if (typeof model !== "string" || (variant !== undefined && typeof variant !== "string")) continue;
    if (rungKey(model, variant) !== ownKey) continue;
    return isCostRatio(entry.costRatio) ? entry.costRatio : undefined;
  }
  return undefined;
}

/**
 * A tier's own costRatio: the one it states; else (on v2) the one its own rung states in `candidates`, then the
 * built-in table's for its `(model, variant, effort)`; else the conventional default of its name.
 */
function tierCostRatioOf(tierName: string, tier: CostSource): number {
  const explicit = tier.costRatio;
  if (isCostRatio(explicit)) return explicit;
  if (configBuildHost === "v2") {
    const own = ownRungStatedCost(tier);
    if (own !== undefined) return own;
  }
  return tableCostRatio(tier.model, tier.variant, tier.effort) ?? tierDefaultsFor(tierName).costRatio;
}

/** A tier's costRatio as 2.17.0 resolved it: the one it states, else the conventional default of its name (no table). */
function legacyTierCostRatioOf(tierName: string, tier: CostSource): number {
  const explicit = tier.costRatio;
  return isCostRatio(explicit) ? explicit : tierDefaultsFor(tierName).costRatio;
}

/**
 * The costRatio of one `candidates` entry: the one it states; the tier's own
 * when it is the tier's own rung (a rung has one price); else (on v2) the
 * built-in table's for `(model, variant)`, which has no effort of its own; else
 * the tier's.
 */
function candidateCostRatioOf(
  tierModel: string,
  tierVariant: string | undefined,
  tierCost: number,
  c: CandidateSpec,
): number {
  if (c.costRatio !== undefined) return c.costRatio;
  const model = c.model ?? tierModel;
  if (rungKey(model, c.variant) === rungKey(tierModel, tierVariant)) return tierCost;
  return tableCostRatio(model, c.variant, undefined) ?? tierCost;
}

/**
 * Why a non-empty `candidates` list cannot be used next to the tier's own rung,
 * or `undefined` when it can (QA-1.1-3, made non-fatal by QA-1.1-25):
 *
 * - it must contain the tier's own effective `(model, variant)`: the static choice
 *   has to be one of the rungs, or the engine's degenerate case (D2) would have
 *   nothing to start from;
 * - that rung's `costRatio` is the tier's own (explicit, else the v2 table's, else
 *   the name's default), so it must equal it or be omitted.
 *
 * It is a *problem*, not a validation error: a plugin update that changes a
 * bundled tier's variant would otherwise make a user's override file invalid and
 * drop the whole layer. The list is ignored instead (the ladder is the tier's own
 * rung) and the reason is noticed at load.
 */
function ownRungProblem(
  tierModel: string,
  tierVariant: string | undefined,
  tierCostRatio: number,
  candidates: readonly CandidateSpec[],
): string | undefined {
  // `candidates` is non-empty: both callers check, an empty list means "none".
  const ownKey = rungKey(tierModel, tierVariant);
  const index = candidates.findIndex((c) => rungKey(c.model ?? tierModel, c.variant) === ownKey);
  if (index === -1) {
    return `it does not contain the tier's own rung (model ${tierModel}, variant ${tierVariant ?? "default"})`;
  }
  const declared = candidates[index]!.costRatio;
  if (declared !== undefined && declared !== tierCostRatio) {
    return `its own rung (candidates[${index}]) has costRatio ${declared}, not the tier's ${tierCostRatio}`;
  }
  return undefined;
}

/**
 * `tiers.<t>.candidates`: ordered rungs of a tier's ladder, in escalation order.
 * Throws for anything malformed; returns the validated entries.
 *
 * - `model` falls back to the tier's own; an omitted `variant` is the model's
 *   default variant; an omitted `costRatio` is the tier's own for its own rung,
 *   else (on v2) the built-in table's for a covered Anthropic rung, else the tier's.
 * - No two rungs may name the same effective `(model, variant)`.
 * - Order (QA-1.1-12): the list is walked upward on failure, and a cheaper later rung
 *   is not an escalation. The error is the 2.17.0 one: the price a pair has without the
 *   built-in table (the entry's, else the tier's stated one, else the name's default) must
 *   not decrease, unless on v2 both rungs have a capability score and the later one is no
 *   weaker. A weaker later rung, or a descent only the table's prices create, is a notice
 *   ({@link collectPresetLadderNotices}), never an error.
 *
 * The own-rung rules are NOT enforced here: see {@link ownRungProblem}.
 */
function validateTierCandidates(
  tier: Record<string, unknown>,
  label: string,
  tierName: string,
): CandidateSpec[] | undefined {
  const candidates = tier.candidates;
  if (candidates === undefined) return undefined;
  if (!Array.isArray(candidates)) {
    throw new Error(`tiers.json: '${label}.candidates' must be an array`);
  }
  const seen = new Map<string, number>();
  const tierModel = String(tier.model);
  const specs: CandidateSpec[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const entry: unknown = candidates[i];
    const where = `${label}.candidates[${i}]`;
    if (!isPlainObject(entry)) {
      throw new Error(`tiers.json: '${where}' must be an object`);
    }
    rejectPrototypeKeys(entry, `${label}.candidates[${i}]`);
    const model = entry.model;
    if (model !== undefined && (typeof model !== "string" || !parseModelRef(model))) {
      throw new Error(
        `tiers.json: '${where}.model' must be 'provider/model' (got ${describeValue(model)})`,
      );
    }
    const variant = entry.variant;
    if (variant !== undefined && (typeof variant !== "string" || !VARIANT_ID_PATTERN.test(variant))) {
      throw new Error(
        `tiers.json: '${where}.variant' must be a non-empty string without whitespace or '#' (got ${describeValue(variant)})`,
      );
    }
    const costRatio = entry.costRatio;
    if (
      costRatio !== undefined &&
      (typeof costRatio !== "number" || !Number.isFinite(costRatio) || costRatio <= 0)
    ) {
      throw new Error(
        `tiers.json: '${where}.costRatio' must be a number > 0 (got ${describeValue(costRatio)})`,
      );
    }
    const effectiveModel = typeof model === "string" ? model : tierModel;
    const key = rungKey(effectiveModel, typeof variant === "string" ? variant : undefined);
    const first = seen.get(key);
    if (first !== undefined) {
      throw new Error(
        `tiers.json: '${where}' repeats (model, variant) = (${effectiveModel}, ${typeof variant === "string" ? variant : "default"}) of candidates[${first}]`,
      );
    }
    seen.set(key, i);
    const spec: CandidateSpec = {};
    if (typeof model === "string") spec.model = model;
    if (typeof variant === "string") spec.variant = variant;
    if (typeof costRatio === "number") spec.costRatio = costRatio;
    specs.push(spec);
  }
  const rungs = ladderRungsOf(tierName, tier, specs);
  const verdict = ladderVerdicts(rungs).find((v) => v.kind === "throw");
  if (verdict !== undefined) {
    const i = verdict.index;
    // The prices 2.17.0 gave the pair (no table), so a list that throws here would have thrown before the table.
    throw new Error(
      `tiers.json: '${label}.candidates[${i}]' has costRatio ${rungs[i]!.legacyCostRatio}, lower than candidates[${i - 1}] (${rungs[i - 1]!.legacyCostRatio}): candidates are listed in escalation order, so costRatio must not decrease`,
    );
  }
  return specs;
}

/** One rung of a `candidates` list with the prices and score the ordering rule compares. */
interface LadderRung {
  model: string;
  variant: string | undefined;
  /** The price in effect (the table's on v2 when nothing states one). */
  costRatio: number;
  /** The price 2.17.0 gave it: the entry's, else the tier's stated one, else the name default (no table). */
  legacyCostRatio: number;
  /** The built-in capability score (OpenCode v2, covered Anthropic rungs only). */
  score: number | undefined;
}

/** The comparable rungs of a tier's `candidates` list; the tier's own rung is scored with the tier's `effort`. */
function ladderRungsOf(tierName: string, tier: CostSource, specs: readonly CandidateSpec[]): LadderRung[] {
  const tierModel = String(tier.model);
  const tierVariant = typeof tier.variant === "string" ? tier.variant : undefined;
  const tierEffort = typeof tier.effort === "string" ? tier.effort : undefined;
  const tierCost = tierCostRatioOf(tierName, tier);
  const legacyTierCost = legacyTierCostRatioOf(tierName, tier);
  return specs.map((c) => {
    const model = c.model ?? tierModel;
    const own = rungKey(model, c.variant) === rungKey(tierModel, tierVariant);
    return {
      model,
      variant: c.variant,
      costRatio: candidateCostRatioOf(tierModel, tierVariant, tierCost, c),
      legacyCostRatio: c.costRatio ?? legacyTierCost,
      score: rungCapabilityScore(model, c.variant, own ? tierEffort : undefined),
    };
  });
}

/**
 * What the ordering rule makes of each adjacent pair `(index - 1, index)` that is not in order. `throw`: the list
 * descends in the prices 2.17.0 gave it, and no score excuses that. `weaker`: both rungs are scored and the later one
 * is weaker, without a 2.17.0 price descent. `price`: a rung has no score, and only table prices make the cost descend.
 * A pair whose later rung is no weaker by score is in order whatever it costs.
 */
function ladderVerdicts(rungs: readonly LadderRung[]): Array<{ index: number; kind: "throw" | "weaker" | "price" }> {
  const out: Array<{ index: number; kind: "throw" | "weaker" | "price" }> = [];
  for (let i = 1; i < rungs.length; i++) {
    const prev = rungs[i - 1]!;
    const cur = rungs[i]!;
    const legacyDown = cur.legacyCostRatio < prev.legacyCostRatio;
    if (prev.score !== undefined && cur.score !== undefined) {
      if (!(cur.score < prev.score)) continue;
      out.push({ index: i, kind: legacyDown ? "throw" : "weaker" });
    } else if (legacyDown) {
      out.push({ index: i, kind: "throw" });
    } else if (cur.costRatio < prev.costRatio) {
      out.push({ index: i, kind: "price" });
    }
  }
  return out;
}

/**
 * v2: the candidate-order findings that are notices, never errors (see {@link ladderVerdicts}): a later rung weaker
 * than the one before it by capability score, or a descent in cost that only the built-in table creates. Reads the
 * tiers as validated, before {@link applyTierDefaults} fills prices in. A tier whose list cannot be read is skipped
 * (validation already threw on it). `[]` off v2.
 */
export function collectPresetLadderNotices(rawPresets: unknown): ConfigNotice[] {
  if (configBuildHost !== "v2" || !isPlainObject(rawPresets)) return [];
  const notices: ConfigNotice[] = [];
  for (const [presetName, preset] of Object.entries(rawPresets)) {
    if (!isPlainObject(preset)) continue;
    for (const [tierName, tier] of Object.entries(preset)) {
      if (!isPlainObject(tier) || typeof tier.model !== "string" || !Array.isArray(tier.candidates)) continue;
      const specs = readCandidateSpecs(tier.candidates);
      if (specs === undefined || specs.length === 0) continue;
      // A list that is ignored (no own rung, or a different price on it) is not walked: nothing to say about its order.
      const tierVariant = typeof tier.variant === "string" ? tier.variant : undefined;
      if (ownRungProblem(tier.model, tierVariant, tierCostRatioOf(tierName, tier), specs) !== undefined) continue;
      const rungs = ladderRungsOf(tierName, tier, specs);
      for (const { index, kind } of ladderVerdicts(rungs)) {
        if (kind === "throw") continue;
        const prev = rungs[index - 1]!;
        const cur = rungs[index]!;
        const where = `presets.${presetName}.${tierName}.candidates[${index}]`;
        notices.push({
          v2Only: true,
          message:
            kind === "weaker"
              ? `${where} has a lower capability score (${cur.score}) than candidates[${index - 1}] (${prev.score}): candidates are walked upward on failure, so a weaker later rung is not an escalation`
              : `${where} costs ${cur.costRatio}, lower than candidates[${index - 1}] (${prev.costRatio}), only because the built-in Anthropic cost table prices one of them: candidates are listed in escalation order (state costRatio on the rungs to set the order)`,
        });
      }
    }
  }
  return notices;
}

/** The entries of a `candidates` list when every one is shaped as validation requires, else `undefined`. */
function readCandidateSpecs(list: readonly unknown[]): CandidateSpec[] | undefined {
  const specs: CandidateSpec[] = [];
  for (const entry of list) {
    if (!isPlainObject(entry)) return undefined;
    const { model, variant, costRatio } = entry;
    if (model !== undefined && typeof model !== "string") return undefined;
    if (variant !== undefined && typeof variant !== "string") return undefined;
    if (costRatio !== undefined && !isCostRatio(costRatio)) return undefined;
    const spec: CandidateSpec = {};
    if (model !== undefined) spec.model = model;
    if (variant !== undefined) spec.variant = variant;
    if (costRatio !== undefined) spec.costRatio = costRatio;
    specs.push(spec);
  }
  return specs;
}

/** One rung of a tier as the validator sees it, for the per-preset costRatio check. */
interface PresetRung {
  model: string;
  variant: string | undefined;
  costRatio: number;
  /** Where it was written, for the error message. */
  source: string;
  /** True for a rung of an explicit `candidates` list (the tier's own implicit rung is not). */
  explicit: boolean;
  /** True when the user wrote this rung's price down (an entry's costRatio, or the tier's for its own rung). */
  stated: boolean;
  /** The tier it belongs to. */
  tier: string;
  /** True for the tier's own rung (its price is the tier's `costRatio`). */
  own: boolean;
  /** The index in the tier's `candidates` (`undefined` for the own rung standing alone). */
  index: number | undefined;
}

/** The rungs of a preset as the one-price check sees them: those of this version, and those 2.17.0 had (no table). */
interface PresetRungs {
  current: PresetRung[];
  legacy: PresetRung[];
}

/**
 * The rungs a validated tier adds to its preset's one-price check: its `candidates` when the list is usable next
 * to the tier's own rung, else that own rung alone. Twice: as this version has them (`current`) and as 2.17.0 had
 * them, with the prices and the list usability of that version (`legacy`; the same as `current` off v2).
 */
function tierPresetRungs(
  tierName: string,
  tier: CostSource,
  tierModel: string,
  candidates: readonly CandidateSpec[] | undefined,
): PresetRungs {
  const tierVariant = typeof tier.variant === "string" ? tier.variant : undefined;
  const tierCostRatio = tierCostRatioOf(tierName, tier);
  const legacyTierCost = legacyTierCostRatioOf(tierName, tier);
  const ownStated = isCostRatio(tier.costRatio) || (configBuildHost === "v2" && ownRungStatedCost(tier) !== undefined);
  const listed = candidates !== undefined && candidates.length > 0 ? candidates : undefined;
  const ownRung = (costRatio: number, stated: boolean): PresetRung => ({
    model: tierModel,
    variant: tierVariant,
    costRatio,
    source: `${tierName} (own rung)`,
    explicit: false,
    stated,
    tier: tierName,
    own: true,
    index: undefined,
  });
  const current: PresetRung[] =
    listed !== undefined && ownRungProblem(tierModel, tierVariant, tierCostRatio, listed) === undefined
      ? listed.map((c, i) => {
          const own = rungKey(c.model ?? tierModel, c.variant) === rungKey(tierModel, tierVariant);
          return {
            model: c.model ?? tierModel,
            variant: c.variant,
            costRatio: candidateCostRatioOf(tierModel, tierVariant, tierCostRatio, c),
            source: `${tierName}.candidates[${i}]`,
            explicit: true,
            stated: c.costRatio !== undefined || (own && ownStated),
            tier: tierName,
            own,
            index: i,
          };
        })
      : [ownRung(tierCostRatio, isCostRatio(tier.costRatio))];
  const legacy: PresetRung[] =
    listed !== undefined && ownRungProblem(tierModel, tierVariant, legacyTierCost, listed) === undefined
      ? listed.map((c, i) => ({
          model: c.model ?? tierModel,
          variant: c.variant,
          costRatio: c.costRatio ?? legacyTierCost,
          source: `${tierName}.candidates[${i}]`,
          explicit: true,
          stated: c.costRatio !== undefined,
          tier: tierName,
          own: rungKey(c.model ?? tierModel, c.variant) === rungKey(tierModel, tierVariant),
          index: i,
        }))
      : [ownRung(legacyTierCost, isCostRatio(tier.costRatio))];
  return { current, legacy };
}

/**
 * Within one preset a `(model, variant)` has ONE costRatio (QA-1.1-26): the
 * engine prices a candidate by that pair, so two tiers (or a tier and a
 * candidate list) quoting different ratios for the same pair would make the
 * choice depend on which tier asked. Only pairs involving an explicit
 * `candidates` entry are checked: several bundled tiers legitimately share one
 * model at different effort levels and ratios, and say nothing about variants.
 *
 * `hard` is the first difference among the rungs as 2.17.0 had them (`legacy`: no table, and a `candidates` list
 * counts only where 2.17.0 used it): an error. Every other difference among the rungs of this version (`current`)
 * is `soft`: a notice, never an error. On v1 both views are the same, so every difference is hard, as before.
 * A soft difference where exactly one side states its price gets that price on both sides (`price`, applied by
 * {@link alignStatedRungPrices}); where both or neither state one, each tier keeps its own.
 */
function rungCostConflicts(presetName: string, rungs: PresetRungs): { hard?: string; soft: SoftConflict[] } {
  // The pairs 2.17.0 would have refused: the rungs it had (a list it ignored contributes none) at its prices.
  const legacyConflicts = new Set<string>();
  const legacyFirst = new Map<string, PresetRung>();
  for (const rung of rungs.legacy) {
    const key = rungKey(rung.model, rung.variant);
    const prior = legacyFirst.get(key);
    if (prior === undefined) legacyFirst.set(key, rung);
    else if (prior.costRatio !== rung.costRatio && (prior.explicit || rung.explicit)) legacyConflicts.add(key);
  }
  const pairOf = (rung: PresetRung): string => `(model, variant) = (${rung.model}, ${rung.variant ?? "default"})`;
  const soft: SoftConflict[] = [];
  const seen = new Map<string, PresetRung>();
  for (const rung of rungs.current) {
    const key = rungKey(rung.model, rung.variant);
    const prior = seen.get(key);
    if (prior === undefined) {
      seen.set(key, rung);
      continue;
    }
    if (prior.costRatio === rung.costRatio || !(prior.explicit || rung.explicit)) continue;
    if (legacyConflicts.has(key)) {
      return {
        hard: `tiers.json: preset '${presetName}': ${pairOf(rung)} has costRatio ${rung.costRatio} in '${rung.source}' but ${prior.costRatio} in '${prior.source}'; within a preset one (model, variant) has one costRatio`,
        soft: [],
      };
    }
    const price = prior.stated && !rung.stated ? prior.costRatio : rung.stated && !prior.stated ? rung.costRatio : undefined;
    soft.push({
      message:
        `presets.${presetName}: ${pairOf(rung)} costs ${rung.costRatio} in '${rung.source}' but ${prior.costRatio} in '${prior.source}', a difference that the 2.17.0 prices (no built-in Anthropic cost table, a candidates list used only next to a matching own rung) do not have; ` +
        (price !== undefined
          ? `the stated price ${price} applies to both`
          : "each tier keeps its own price (state the same costRatio on both to align them)"),
      price,
      rungs: [prior, rung],
    });
  }
  return { soft };
}

/** A soft price difference of one preset: the notice, the price both sides take (when exactly one states it), and the two rungs. */
interface SoftConflict {
  message: string;
  price: number | undefined;
  rungs: [PresetRung, PresetRung];
}

/** Throws the first hard price difference of a preset (see {@link rungCostConflicts}). */
function assertConsistentRungCosts(presetName: string, rungs: PresetRungs): void {
  const { hard } = rungCostConflicts(presetName, rungs);
  if (hard !== undefined) throw new Error(hard);
}

/** The soft price differences of every preset of a validated config, by preset name (v2 only; `[]` elsewhere). */
function presetSoftConflicts(cfg: RouterConfig): Array<{ presetName: string; conflicts: SoftConflict[] }> {
  if (configBuildHost !== "v2") return [];
  return Object.entries(cfg.presets).map(([presetName, preset]) => {
    const all: PresetRungs = { current: [], legacy: [] };
    for (const [tierName, tier] of Object.entries(preset)) {
      const rungs = tierPresetRungs(tierName, tier, tier.model, tier.candidates);
      all.current.push(...rungs.current);
      all.legacy.push(...rungs.legacy);
    }
    return { presetName, conflicts: rungCostConflicts(presetName, all).soft };
  });
}

/**
 * v2: the soft price differences of every preset (see {@link rungCostConflicts}), one message each. Reads the tiers
 * as validated, before {@link applyTierDefaults} fills prices in (which would hide what the user stated).
 */
function presetRungCostNotices(cfg: RouterConfig): string[] {
  return presetSoftConflicts(cfg).flatMap(({ conflicts }) => conflicts.map((c) => c.message));
}

/**
 * v2: gives both sides of a soft price difference the one price that exactly one side states, so the price of a
 * `(model, variant)` does not depend on which tier is asked. Runs before {@link applyTierDefaults} on the validated
 * config. A tier's own rung takes it as the tier's `costRatio` (the tier's other unpriced rungs keep the price they
 * had, pinned on their entries); another rung takes it as its entry's `costRatio`. A `candidates` array and its
 * entries are replaced, never mutated in place (merged layers share them); the tier object itself is written, as
 * {@link applyTierDefaults} writes it.
 */
export function alignStatedRungPrices(cfg: RouterConfig): void {
  for (const { presetName, conflicts } of presetSoftConflicts(cfg)) {
    const preset = cfg.presets[presetName]!;
    for (const conflict of conflicts) {
      if (conflict.price === undefined) continue;
      for (const rung of conflict.rungs) {
        if (rung.stated || rung.costRatio === conflict.price) continue;
        const tier = preset[rung.tier];
        if (tier === undefined) continue;
        if (!rung.own) {
          const listed = tier.candidates;
          if (rung.index === undefined || listed === undefined || listed[rung.index] === undefined) continue;
          tier.candidates = listed.map((c, i) => (i === rung.index ? { ...c, costRatio: conflict.price } : c));
          continue;
        }
        // The tier's own price: pin the price every other unpriced rung of the list has now, then reprice the tier.
        const oldTierCost = tierCostRatioOf(rung.tier, tier);
        if (Array.isArray(tier.candidates)) {
          const ownKey = rungKey(tier.model, tier.variant);
          tier.candidates = tier.candidates.map((c) =>
            c.costRatio !== undefined || rungKey(c.model ?? tier.model, c.variant) === ownKey
              ? c
              : { ...c, costRatio: candidateCostRatioOf(tier.model, tier.variant, oldTierCost, c) },
          );
        }
        tier.costRatio = conflict.price;
      }
    }
  }
}
/** True when the tier lists at least one explicit candidate (an empty list counts as none). */
export function hasExplicitCandidates(tier: TierConfig): boolean {
  return Array.isArray(tier.candidates) && tier.candidates.length > 0;
}

/**
 * Why the tier's `candidates` are ignored (the ladder is then the tier's own
 * rung), or `undefined` when they are used or there are none (QA-1.1-25):
 * the list lacks the tier's own `(model, variant)`, or states another
 * `costRatio` for it. Loading reports it as a config notice.
 */
export function candidatesProblem(tierName: string, tier: TierConfig): string | undefined {
  const listed = tier.candidates;
  if (listed === undefined || listed.length === 0) return undefined;
  return ownRungProblem(tier.model, tier.variant, tierCostRatioOf(tierName, tier), listed);
}

/**
 * Validate a raw parsed config. Strict and throwing by design: the bundled
 * tiers.json must be valid on its own, and loadConfig turns a throw from an
 * override layer into a warning plus a fallback rather than a crash.
 * Returns a copy when enforcement is present (even an undefined accessor),
 * snapshotting its depth/effort values without mutating the caller. Copies
 * preserve prototypes, arrays, unrelated descriptors and source frozenness.
 *
 * Section order matters and is preserved from when this was one function: a
 * config with several problems reports the same first error it always did.
 */
export function validateConfig(raw: unknown): RouterConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("tiers.json: expected a JSON object at root");
  }


  const obj = raw as Record<string, unknown>;

  if (typeof obj.activePreset !== "string" || !obj.activePreset) {
    throw new Error("tiers.json: 'activePreset' must be a non-empty string");
  }

  const presets = validatePresets(obj);
  validateActivePreset(obj, presets);
  validateCoreKeys(obj);
  validateModes(obj);
  validateTierCaps(obj);
  validateTierPrompts(obj);
  validateTierPromptsGoalOriented(obj);
  validateModelGenerations(obj);
  validateTaskPatterns(obj);
  validateSubagentTiers(obj);
  const enforcement = validateEnforcement(obj.enforcement);
  validateDelegateInstructions(obj);
  validateDispatchHeader(obj);
  validateTaskPromptRepair(obj);
  validateFalseRefusalDetection(obj);
  const routing = validateRouting(obj.routing);
  const healthCheck = validateHealthCheck(obj.healthCheck);
  // Never throws: a bad entry is dropped, and buildConfig reports it as a notice.
  const roleAgents = sanitizeRoleAgents(obj.roleAgents).value;

  const cfg = raw as RouterConfig;
  return withValidatedSnapshots(cfg, { enforcement, routing, roleAgents, healthCheck });
}

/**
 * Recursively merge `override` onto `base`. Plain objects merge key-by-key;
 * arrays and scalars are replaced wholesale (so e.g. an overridden `rules` or
 * `whenToUse` list replaces rather than appends). `undefined` values in the
 * override are skipped so they never blow away a base value. With
 * `nullRemoves` (#80), a `null` in the override removes the key from the
 * result instead, at every depth, and one with nothing to remove leaves no
 * trace; an array is still replaced as a whole, `null` entries included.
 */
export function deepMerge(base: unknown, override: unknown, options: { nullRemoves?: boolean } = {}): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override;
  }

  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    // `__proto__` from a parsed override would replace the merged object's own
    // prototype rather than becoming a key. Whoever writes the config file can
    // already do worse, so this is tidiness rather than a boundary, but a merge
    // helper should not be the thing that reparents an object.
    if (key === "__proto__" || key === "constructor") continue;
    if (options.nullRemoves === true) {
      const inherited = Object.hasOwn(result, key) ? result[key] : undefined;
      if (value === null) delete result[key];
      // An object with nothing to merge into is merged into `{}`, so a `null` inside it is dropped as well.
      else if (isPlainObject(value)) result[key] = deepMerge(isPlainObject(inherited) ? inherited : {}, value, options);
      else result[key] = value;
      continue;
    }
    result[key] =
      key in result && isPlainObject(result[key]) && isPlainObject(value)
        ? deepMerge(result[key], value)
        : value;
  }
  return result;
}

/**
 * Read and parse the optional user overrides file. Returns the parsed object,
 * or undefined when the file is absent/unreadable/invalid. Parse and shape
 * errors are surfaced via console.warn (never thrown) so a typo in the
 * overrides file can never brick opencode startup — but the user still gets a
 * visible reason why their override was ignored.
 */
function readOverridesAt(
  op: string,
  failures?: SourceFailure[],
): Record<string, unknown> | undefined {
  // Only ENOENT/ENOTDIR mean the file is absent. Any other stat error (EACCES on
  // a parent directory, a transient I/O error) is a failure, never a removal —
  // otherwise a reload would swap the last valid config for lower-priority
  // defaults.
  const kind = statKind(op);
  if (kind === "missing") return undefined;

  let text: string;
  try {
    if (kind !== "present") throw new Error(kind.message);
    text = readFileSync(op, "utf-8");
  } catch (err) {
    // The file is there but unreadable (permissions, a dangling symlink, a
    // race with a delete). Every other failure below says so; staying silent
    // here makes an unreadable override look exactly like an absent one.
    const reason = `cannot read it — ${(err as Error).message}`;
    console.warn(`[model-router] ignoring ${op}: ${reason}`);
    failures?.push({ source: op, message: `${op}: ${reason}` });
    return undefined;
  }

  try {
    const parsed = parseJsonc(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      const reason = "expected a JSON object at root";
      console.warn(`[model-router] ignoring ${op}: ${reason}`);
      failures?.push({ source: op, message: `${op}: ${reason}` });
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    const reason = `invalid JSONC — ${(err as Error).message}`;
    console.warn(`[model-router] ignoring ${op}: ${reason}`);
    failures?.push({ source: op, message: `${op}: ${reason}` });
    return undefined;
  }
}

/**
 * A source that exists on disk but could not be used while building the
 * config. `source` is a stable key (a file path, or the joined layer paths for
 * a combined-merge failure); `message` is the user-facing reason.
 */
interface SourceFailure {
  source: string;
  message: string;
}

/**
 * The ordered override layers (lowest priority first): global, then
 * project-local. Each present, well-formed file becomes a layer that is
 * deep-merged over the ones before it.
 */
export interface OverrideLayer {
  path: string;
  data: Record<string, unknown>;
  project?: boolean;
}

/**
 * `routing` keys that decide where task text is sent or where outcome data is
 * written. A repository-controlled file must not be able to set them (A18,
 * QA-1.1-2): cloning a project would otherwise let its author point the
 * classifier at their own server. Only the global override may.
 */
const GLOBAL_ONLY_ROUTING_KEYS: ReadonlyArray<readonly [block: string, key: string]> = [
  ["classifier", "backend"],
  ["classifier", "model"],
  ["classifier", "baseUrl"],
  ["classifier", "apiKeyEnv"],
  ["classifier", "presets"],
  ["outcomes", "path"],
  // D18: the plan executor runs these in the user's checkout and on its drive; a repository
  // must not choose its own slot directory, check commands, provisioning argv or interpreter.
  ["executor", "slotsDir"],
  ["executor", "integrationChecks"],
  ["executor", "phaseSuite"],
  ["executor", "provision"],
  ["executor", "python"],
];

/** Roles keys (#84) a project layer must not carry; `routing.delegation` is allowed there. */
const GLOBAL_ONLY_ROLES_ROUTING_KEYS = [
  "roleFloor",
  "exploration",
  "run",
  "workRoots",
  "repoParents",
  "repoDepth",
  "repoExclude",
  "repoApprovalDays",
] as const;

function stripGlobalOnlyRolesKeys(data: Record<string, unknown>): string[] {
  const dropped: string[] = [];
  if (Object.hasOwn(data, "roleAgents")) {
    delete data.roleAgents;
    dropped.push("roleAgents");
  }
  const routing = data.routing;
  if (isPlainObject(routing)) {
    for (const key of GLOBAL_ONLY_ROLES_ROUTING_KEYS) {
      if (Object.hasOwn(routing, key)) {
        delete routing[key];
        dropped.push(`routing.${key}`);
      }
    }
    if (dropped.length > 0 && Object.keys(routing).length === 0) delete data.routing;
  }
  return dropped;
}

/**
 * Remove the global-only `routing` keys from a project layer, and a `routing.executor` that is not
 * a plain object (QA-4.1-2); returns what was dropped.
 */
function stripGlobalOnlyRoutingKeys(data: Record<string, unknown>): string[] {
  const routing = data.routing;
  if (!isPlainObject(routing)) return [];
  const dropped: string[] = [];
  const touched = new Set<string>();
  // QA-4.1-2: an `executor` that is not a plain object (`null`, `[]`, a scalar) would replace the
  // lower layer's block wholesale in deepMerge, and tolerant validation would then reset every
  // trusted executor key to its default. The project layer may not do that; the block goes.
  // QA-4.1-18: `executor` only. A non-object `classifier` or `outcomes` still fails validation,
  // which drops the project layer (fail closed, the v1 behaviour).
  if (Object.hasOwn(routing, "executor") && routing.executor !== undefined && !isPlainObject(routing.executor)) {
    delete routing.executor;
    dropped.push("routing.executor");
  }
  for (const [block, key] of GLOBAL_ONLY_ROUTING_KEYS) {
    const target = routing[block];
    if (isPlainObject(target) && Object.hasOwn(target, key)) {
      delete target[key];
      dropped.push(`routing.${block}.${key}`);
      touched.add(block);
    }
  }
  // A block that stripping left empty goes too, and so does an emptied `routing`:
  // any `routing` block, however empty, changes behaviour (variantSteps defaults
  // to `auto` under one, A15), and the project file must not do that by accident.
  for (const block of touched) {
    const target = routing[block];
    if (isPlainObject(target) && Object.keys(target).length === 0) delete routing[block];
  }
  if (dropped.length > 0 && Object.keys(routing).length === 0) delete data.routing;
  return dropped;
}

function collectOverrideLayers(
  dir: string,
  failures?: SourceFailure[],
  notices?: ConfigNotice[],
): OverrideLayer[] {
  const layers: OverrideLayer[] = [];
  // Lowest priority first: global, then project-local (found by upward search
  // from the project directory).
  const sources = [
    { path: overridePath(), project: false },
    { path: walkForProjectOverride(dir), project: true },
  ];
  for (const { path: p, project } of sources) {
    if (!p) continue;
    const data = readOverridesAt(p, failures);
    if (!data) continue;
    if (project) {
      const dropped = stripGlobalOnlyRoutingKeys(data);
      // QA-4.1-19: the executor keys get their own notice, flagged v2-only (a v1 host ignores the block).
      const isExecutorKey = (key: string): boolean => key === "routing.executor" || key.startsWith("routing.executor.");
      for (const [keys, v2Only] of [[dropped.filter((k) => !isExecutorKey(k)), false], [dropped.filter(isExecutorKey), true]] as const) {
        if (keys.length === 0) continue;
        const message = `ignoring ${keys.join(", ")} from ${p}: only the global override may set it`;
        notices?.push(v2Only ? { source: p, message, v2Only } : { source: p, message });
      }
      // #84: a repository may pick `routing.delegation`, but not customise role agents, grant
      // exploration, define `router_run` commands or widen the work roots.
      const rolesDropped = stripGlobalOnlyRolesKeys(data);
      if (rolesDropped.length > 0) {
        notices?.push({
          source: p,
          message: `ignoring ${rolesDropped.join(", ")} from ${p}: only tiers.json or the global override may set it`,
        });
      }
      // A18 (#81): a cloned repository must not register agents, let alone
      // ones with permissions. The rest of the project layer still applies.
      if (Object.hasOwn(data, "agents")) {
        delete data.agents;
        notices?.push({
          source: p,
          message: `ignoring agents from ${p}: only tiers.json or the global override may define agents (A18)`,
        });
      }
    }
    layers.push({ path: p, data, project });
  }
  return layers;
}

/** The notices of the build that produced each config object (the cache hands the same object back until a reload). */
const noticesByConfig = new WeakMap<RouterConfig, readonly ConfigNotice[]>();

/** The merged config as written (before validation) behind each built config object; see {@link configAsWritten}. */
const rawByConfig = new WeakMap<RouterConfig, unknown>();

/**
 * The config `cfg` was validated from, as written: tiers.json with the override layers merged
 * (after the project-layer trust rules), or `cfg` itself when it was not built by loadConfig.
 * Validation drops an invalid tolerant entry from `cfg`; this still has it (QA-4.1-9).
 */
export function configAsWritten(cfg: RouterConfig): unknown {
  return rawByConfig.has(cfg) ? rawByConfig.get(cfg) : cfg; // not built here (a test's literal): as validated
}

/** Notice texts already logged in this process (bounded); see {@link warnConfigNotices}. */
const loggedNoticeTexts = new Set<string>();

/**
 * Log, through the plugin logger, each notice of `cfg` whose text has not been
 * logged yet in this process (QA-1.1-23). `config.ts` itself never writes
 * notices to the console: `console.warn` from a plugin paints over the TUI, and
 * keying on the config fingerprint made a state-file write (`/preset`,
 * `/budget`) re-log a typo that had not changed. The dedupe key is the text,
 * which already names the file or the keys concerned.
 */
export function warnConfigNotices(
  cfg: RouterConfig | undefined,
  logger: Pick<PluginLogger, "warn">,
): void {
  if (cfg === undefined) return;
  for (const notice of noticesByConfig.get(cfg) ?? []) {
    if (configNoticeHost === "v1" && notice.v2Only === true) continue; // QA-4.1-9: the v1 notice names the key instead
    if (loggedNoticeTexts.has(notice.message)) continue;
    if (loggedNoticeTexts.size >= 256) loggedNoticeTexts.clear();
    loggedNoticeTexts.add(notice.message);
    logger.warn(notice.message, notice.source === undefined ? undefined : { source: notice.source });
  }
}

/**
 * What to log after every `loadConfig()`: the once-per-process deprecation
 * warning and any new config notices, both through the plugin logger.
 */
export function warnConfigIssues(
  cfg: RouterConfig | undefined,
  logger: PluginLogger,
): void {
  warnDeprecatedVerifyKeys(cfg, logger);
  warnConfigNotices(cfg, logger);
}

/**
 * Canonical per-tier defaults, keyed by the conventional tier names. They are
 * the last resort of `costRatio` (on v2 the built-in Anthropic cost table comes
 * first, see {@link tierCostRatioOf}) and the only source of `steps`, so a preset
 * defined in an overrides file with only `model` per tier gets a sensible cost
 * ladder and turn budgets.
 */
const TIER_DEFAULTS: Record<string, { costRatio: number; steps: number }> = {
  fast: { costRatio: 1, steps: 30 },
  medium: { costRatio: 5, steps: 50 },
  heavy: { costRatio: 20, steps: 120 },
};
const FALLBACK_TIER_DEFAULTS = { costRatio: 1, steps: 50 };

/** Defaults of a tier by name; own keys only, so `constructor` or `toString` are not tiers (QA-1.1-19). */
function tierDefaultsFor(tierName: string): { costRatio: number; steps: number } {
  return Object.hasOwn(TIER_DEFAULTS, tierName) ? TIER_DEFAULTS[tierName]! : FALLBACK_TIER_DEFAULTS;
}

/**
 * `tier` with `costRatio`/`steps` filled in where it omits them (a copy; `tier`,
 * its `candidates` array and its entries are never mutated, merged layers share
 * them). `costRatio`: the built-in table on v2, else the conventional default of
 * the tier's name (a `costRatio` that is not `undefined` is kept as is, as on v1).
 * `candidates`: on v2 a rung that is not the tier's own and omits `costRatio` gets
 * the table's value when it has one (as a new entry), so the ladder runner, which
 * reads only an explicit `costRatio`, prices it.
 */
export function tierWithDefaults(tierName: string, tier: TierConfig): TierConfig {
  const out: TierConfig = {
    ...tier,
    costRatio: tier.costRatio !== undefined ? tier.costRatio : tierCostRatioOf(tierName, tier),
    steps: tier.steps !== undefined ? tier.steps : tierDefaultsFor(tierName).steps,
  };
  const listed = tier.candidates;
  if (Array.isArray(listed) && listed.length > 0) {
    const ownKey = rungKey(tier.model, tier.variant);
    let changed = false;
    const filled = listed.map((c) => {
      if (c.costRatio !== undefined || rungKey(c.model ?? tier.model, c.variant) === ownKey) return c;
      const priced = tableCostRatio(c.model ?? tier.model, c.variant, undefined);
      if (priced === undefined) return c;
      changed = true;
      return { ...c, costRatio: priced };
    });
    if (changed) out.candidates = filled;
  }
  return out;
}

/**
 * Fill in `costRatio`/`steps` for any tier that omits them (see
 * {@link tierWithDefaults}). Runs after merge so override-defined presets behave
 * well without restating the conventional values; the effective numbers then
 * show up in `/tiers` and the injected protocol.
 */
export function applyTierDefaults(cfg: RouterConfig): void {
  for (const preset of Object.values(cfg.presets)) {
    for (const [tierName, tier] of Object.entries(preset)) {
      Object.assign(tier, tierWithDefaults(tierName, tier));
    }
  }
}

/**
 * Every file location that feeds loadConfig() for the (normalized) project
 * directory `dir` (undefined = none applicable).
 */
function sourcePaths(dir: string): Array<string | undefined> {
  return [configPath(), overridePath(), walkForProjectOverride(dir), statePath()];
}

/**
 * mtime/ctime/size fingerprint of every file that feeds loadConfig(). ctime is
 * included because restoring access to a previously unreadable file (chmod)
 * changes ctime but not mtime/size, and that must trigger a retry. Only
 * ENOENT/ENOTDIR map to `missing` (removal); any other stat error maps to
 * `error:<code>`, a distinct marker, so losing access to a file is never
 * fingerprinted — or reloaded — as if it had been deleted.
 */
function sourceFingerprint(paths: Array<string | undefined>): string {
  return paths
    .map((p) => {
      if (!p) return "none";
      try {
        const st = statSync(p);
        return `${p}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
      } catch (err) {
        return isGoneError(err) ? `${p}:missing` : `${p}:error:${errnoCode(err)}`;
      }
    })
    .join("|");
}

/**
 * Load the effective config for the project directory `dir` (the host-provided
 * project dir; defaults to the process working directory). Each directory has
 * its own cache entry, so several project instances sharing one process never
 * see or overwrite each other's config.
 */
export function loadConfig(dir?: string): RouterConfig {
  const projectDir = normalizeProjectDir(dir);
  const entry = getCacheEntry(projectDir);
  const paths = sourcePaths(projectDir);
  const fingerprint = sourceFingerprint(paths);
  if (entry.config && !entry.dirty && fingerprint === entry.fingerprint) {
    return entry.config;
  }

  // A previous config is only a valid fallback when it was built for the same
  // project identity: HOME + the normalized project dir (the cache key) + the
  // state path. Deliberately NOT the resolved override file paths: a project
  // override created after startup must not turn a broken file into a
  // tolerated "first load".
  const sourceKey = [homedir(), projectDir, statePath()].join("|");
  const previous =
    entry.config !== null && sourceKey === entry.sourceKey ? entry.config : null;

  const failures: SourceFailure[] = [];
  const notices: ConfigNotice[] = [];
  let cfg: RouterConfig;
  try {
    cfg = buildConfig(projectDir, failures, notices);
  } catch (err) {
    // First load: unchanged behaviour — throw. Reload: keep the last good one.
    if (!previous) throw err;
    return keepLastValidConfig(
      entry,
      previous,
      fingerprint,
      `${configPath()}: ${(err as Error).message}`,
    );
  }

  if (previous) {
    // Sources that were already failing when `previous` was built are an
    // accepted state (e.g. a broken override at startup); only a source that
    // newly broke counts as a failed reload.
    const regressions = failures.filter((f) => !entry.tolerated.has(f.source));
    if (regressions.length > 0) {
      return keepLastValidConfig(
        entry,
        previous,
        fingerprint,
        regressions.map((f) => f.message).join("\n"),
      );
    }
  }

  entry.config = cfg;
  entry.fingerprint = fingerprint;
  entry.sourceKey = sourceKey;
  entry.tolerated = new Set(failures.map((f) => f.source));
  entry.dirty = false;
  entry.reloadError = null;
  entry.warnedFingerprint = null;
  entry.notices = notices;
  noticesByConfig.set(cfg, notices);
  return cfg;
}

/**
 * Reload failed: keep serving `previous` (same object reference), remember the
 * fingerprint so we do not retry on every message until a file changes (or
 * invalidateConfigCache() is called), record the reason, and warn once per
 * failed fingerprint. All state lives on the directory's own cache `entry`.
 */
function keepLastValidConfig(
  entry: ConfigCacheEntry,
  previous: RouterConfig,
  fingerprint: string,
  message: string,
): RouterConfig {
  entry.fingerprint = fingerprint;
  entry.dirty = false;
  entry.reloadError = message;
  if (entry.warnedFingerprint !== fingerprint) {
    entry.warnedFingerprint = fingerprint;
    console.warn(
      `[model-router] config reload failed — keeping last valid config: ${message}`,
    );
  }
  return previous;
}

/** Keys each `routing` block understands; anything else is ignored (and noticed). */
const ROUTING_KNOWN_KEYS: Readonly<Record<string, readonly string[]>> = {
  routing: [
    "engine",
    "profile",
    "margin",
    "minClassConfidence",
    "detection",
    "classifier",
    "roles",
    "outcomes",
    "sessionReuse",
    "advisor",
    "delegation",
    "roleFloor",
    "exploration",
    "run",
    "workRoots",
    "repoParents",
    "repoDepth",
    "repoExclude",
    "repoApprovalDays",
    "background",
    "leases",
    "orphans",
    "continuation",
    "executor",
  ],
  background: ["mode", "minPredictedMs"],
  leases: ["mode", "run"],
  orphans: ["resume"],
  continuation: ["budget"],
  executor: [
    "maxParallel",
    "slotsDir",
    "approve",
    "crossPhase",
    "land",
    "batchMax",
    "maxAttempts",
    "qaMaxRounds",
    "integrationChecks",
    "phaseSuite",
    "provision",
    "python",
    "sharedContextChars",
    "capacityCooldownMs",
    "capacityPauseMs",
    "wakeDebounceMs",
    "circuitBreaker",
  ],
  circuitBreaker: ["failureRatio", "minAttempts", "consecutiveFailures"],
  detection: ["deterministic", "grader", "none"],
  classifier: ["backend", "model", "baseUrl", "apiKeyEnv", "timeoutMs", "samples", "maxStateChars", "presets"],
  preset: ["backend", "model"],
  outcomes: ["path", "halfLifeDays", "maxEffectiveSamples"],
  sessionReuse: ["maxContextFraction"],
  advisor: ["enabled", "noticeIntervalHours", "notify"],
};

/**
 * Paths of the keys inside a raw `routing` block that nothing reads
 * (`routing.margn`, `routing.classifier.bakend`, …). Validation ignores them, as
 * it does everywhere in this file; this makes the typo visible (QA-1.1-10).
 */
export function findUnknownRoutingKeys(routing: unknown): string[] {
  if (!isPlainObject(routing)) return [];
  const unknown: string[] = [];
  const check = (obj: Record<string, unknown>, known: readonly string[], path: string): void => {
    for (const key of Object.keys(obj)) {
      if (!known.includes(key)) unknown.push(`${path}.${key}`);
    }
  };
  check(routing, ROUTING_KNOWN_KEYS.routing!, "routing");
  for (const block of ["detection", "classifier", "outcomes", "sessionReuse", "advisor", "background", "leases", "orphans", "continuation"] as const) {
    const value = routing[block];
    if (isPlainObject(value)) check(value, ROUTING_KNOWN_KEYS[block]!, `routing.${block}`);
  }
  const executor = routing.executor;
  if (isPlainObject(executor)) {
    check(executor, ROUTING_KNOWN_KEYS.executor!, "routing.executor");
    if (isPlainObject(executor.circuitBreaker)) {
      check(executor.circuitBreaker, ROUTING_KNOWN_KEYS.circuitBreaker!, "routing.executor.circuitBreaker");
    }
  }
  const classifier = routing.classifier;
  const presets = isPlainObject(classifier) ? classifier.presets : undefined;
  if (isPlainObject(presets)) {
    for (const [name, entry] of Object.entries(presets)) {
      if (isPlainObject(entry)) check(entry, ROUTING_KNOWN_KEYS.preset!, `routing.classifier.presets.${name}`);
    }
  }
  return unknown;
}

/**
 * OpenCode's built-in primary and internal agents. None of them can be a
 * subagent candidate, so `routing.roles` naming one is useless (QA-1.1-18); it is
 * accepted (the host's agent set is not known at load) but noticed, and the
 * engine must skip it.
 */
export const ROUTING_RESERVED_AGENTS = ["build", "plan", "title", "summary", "compaction"] as const;

/**
 * Findings about a routing block that loaded fine but probably is not what the
 * author meant: unknown keys, `roles` naming reserved agents, per-preset
 * classifier overrides naming no preset. `rawRouting` is the merged block as
 * written (validation drops unknown keys from the snapshot); `cfg` is the
 * validated config.
 */
export function collectRoutingNotices(rawRouting: unknown, cfg: RouterConfig): string[] {
  return collectTaggedRoutingNotices(rawRouting, cfg).map((notice) => notice.message);
}

/**
 * The v2-only `routing` blocks: a v1 host ignores them and does not log their validation issues or unknown keys (tagged `v2Only`).
 * Its one notice ({@link configuredV2OnlyKeys}) names the configured keys of every block but `continuation`, which v1 ignores silently.
 */
const V2_ONLY_ROUTING_BLOCKS = ["background", "leases", "orphans", "continuation", "executor"] as const;

/**
 * {@link collectRoutingNotices}, each message tagged `v2Only` when it is about a v2-only block
 * (QA-4.1-9, QA-4.1-19): its validation issues and its unknown keys, which get their own message.
 */
function collectTaggedRoutingNotices(rawRouting: unknown, cfg: RouterConfig): Array<{ message: string; v2Only: boolean }> {
  const tagged: Array<{ message: string; v2Only: boolean }> = [];
  const messages: string[] = [];
  const unknownMessage = (keys: readonly string[]): string =>
    `ignoring unknown routing key${keys.length === 1 ? "" : "s"}: ${keys.join(", ")}`;
  const inV2OnlyBlock = (key: string): boolean => V2_ONLY_ROUTING_BLOCKS.some((block) => key.startsWith(`routing.${block}.`));
  const unknown = findUnknownRoutingKeys(rawRouting);
  const unknownShared = unknown.filter((key) => !inV2OnlyBlock(key));
  const unknownV2Only = unknown.filter(inV2OnlyBlock);
  if (unknownShared.length > 0) tagged.push({ message: unknownMessage(unknownShared), v2Only: false });
  if (unknownV2Only.length > 0) tagged.push({ message: unknownMessage(unknownV2Only), v2Only: true });
  if (isPlainObject(rawRouting)) {
    for (const message of [
      ...sanitizeRoleFloor(rawRouting.roleFloor).issues,
      ...sanitizeBackground(rawRouting.background).issues,
      ...sanitizeLeases(rawRouting.leases).issues,
      ...sanitizeOrphans(rawRouting.orphans).issues,
      ...sanitizeContinuation(rawRouting.continuation).issues,
      // QA-62C-2: the plan executor is inert off Windows, Linux and macOS (G-16), so its values are not validated there.
      ...(executorPlatformSupported() ? sanitizeExecutor(rawRouting.executor).issues : []),
    ]) {
      tagged.push({ message, v2Only: true });
    }
  }
  for (const [taskClass, agents] of Object.entries(cfg.routing?.roles ?? {})) {
    for (const agent of agents) {
      if (ROUTING_RESERVED_AGENTS.some((reserved) => reserved === agent)) {
        messages.push(
          `routing.roles.'${taskClass}' names '${agent}', an OpenCode primary/internal agent that cannot be a subagent; it will be skipped`,
        );
      }
    }
  }
  for (const [presetName, preset] of Object.entries(cfg.presets)) {
    for (const [tierName, tier] of Object.entries(preset)) {
      const problem = candidatesProblem(tierName, tier);
      if (problem !== undefined) {
        messages.push(
          `presets.${presetName}.${tierName}.candidates are ignored, the tier's ladder is its own rung: ${problem}`,
        );
      }
    }
  }
  for (const name of Object.keys(cfg.routing?.classifier?.presets ?? {})) {
    if (resolvePresetName(cfg, name) === undefined) {
      messages.push(
        `routing.classifier.presets.'${name}' matches no preset (defined: ${Object.keys(cfg.presets).join(", ")}); the override is unused`,
      );
    }
  }
  return [...tagged, ...messages.map((message) => ({ message, v2Only: false }))];
}
/**
 * `routing.roles` is replaced wholesale by the highest-priority layer that sets
 * it, not merged class by class (QA-1.1-7): the default is replaced as a whole
 * too, so a layer's `roles` is the complete list of what it wants, and a class
 * it leaves out cannot be re-enabled by a lower layer.
 */
function replaceRolesWholesale(merged: unknown, layers: readonly OverrideLayer[]): unknown {
  if (!isPlainObject(merged) || !isPlainObject(merged.routing)) return merged;
  for (let i = layers.length - 1; i >= 0; i--) {
    const routing = layers[i]!.data.routing;
    if (isPlainObject(routing) && Object.hasOwn(routing, "roles") && routing.roles !== undefined) {
      return { ...merged, routing: { ...merged.routing, roles: routing.roles } };
    }
  }
  return merged;
}

/** An inclusive-range number as {@link tolerantRange} accepts it. */
function inRange(value: unknown, range: readonly [number, number], integer: boolean): value is number {
  return typeof value === "number" && Number.isFinite(value) && (!integer || Number.isInteger(value))
    && value >= range[0] && value <= range[1];
}

/** The tightest value of each `routing.executor` mode key: the only one a project layer may pick (A-4.1-2). */
const EXECUTOR_TIGHTEST_MODES = [
  ["approve", EXECUTOR_APPROVE_MODES, "ask"],
  ["land", EXECUTOR_LAND_MODES, "manual"],
  ["crossPhase", EXECUTOR_CROSS_PHASE_MODES, "gate"],
] as const;

/** The `routing.executor` budgets a project layer may only lower (A-4.1-2); the timing keys are not budgets. */
const EXECUTOR_BUDGET_KEYS = ["maxParallel", "batchMax", "maxAttempts", "qaMaxRounds", "sharedContextChars"] as const;

/**
 * A-4.1-2 (the A35 precedent of the classifier budgets): a project layer may tighten the plan
 * executor's approval, landing, cross-phase, budget and circuit-breaker keys, never loosen them.
 * `merged` is the executor block after deepMerge, `requested` the project layer's block,
 * `inherited` the lower layers' block. A value counts as what sanitizeExecutor makes of it (an
 * invalid one is the default); a loosening one is dropped, so the lower-layer value stays, and
 * reported once per key. Returns a copy: deepMerge can share an override-only block.
 */
function boundProjectExecutor(
  merged: Record<string, unknown>,
  requested: Record<string, unknown>,
  inherited: unknown,
  path: string,
  notices: ConfigNotice[],
): Record<string, unknown> {
  const lower = isPlainObject(inherited) ? inherited : {};
  const out: Record<string, unknown> = { ...merged };
  const d = ROUTING_DEFAULTS.executor;
  const drop = (target: Record<string, unknown>, source: Record<string, unknown>, key: string, name: string): void => {
    if (Object.hasOwn(source, key) && source[key] !== undefined) target[key] = source[key];
    else delete target[key];
    notices.push({
      source: path,
      message: `A18: ignoring routing.executor.${name} from ${path}: project overrides may only tighten the lower-layer value (A-4.1-2)`,
      v2Only: true,
    });
  };
  // Every budget and breaker value is tighter when lower: min(lower layer, project value).
  const bound = (
    target: Record<string, unknown>,
    source: Record<string, unknown>,
    block: Record<string, unknown>,
    key: string,
    name: string,
    range: readonly [number, number],
    integer: boolean,
    fallback: number,
  ): void => {
    const value = block[key];
    if (value === undefined) return;
    const ceiling = inRange(source[key], range, integer) ? source[key] : fallback;
    const effective = inRange(value, range, integer) ? value : fallback;
    if (effective > ceiling) drop(target, source, key, name);
  };

  for (const key of EXECUTOR_BUDGET_KEYS) bound(out, lower, requested, key, key, EXECUTOR_LIMITS[key], true, d[key]);
  for (const [key, modes, tightest] of EXECUTOR_TIGHTEST_MODES) {
    const value = requested[key];
    if (value === undefined) continue;
    const valid = (v: unknown): v is string => typeof v === "string" && (modes as readonly string[]).includes(v);
    const ceiling = valid(lower[key]) ? lower[key] : d[key];
    const effective = valid(value) ? value : d[key];
    if (effective !== tightest && effective !== ceiling) drop(out, lower, key, key);
  }

  const breaker = requested.circuitBreaker;
  if (breaker !== undefined) {
    if (!isPlainObject(breaker)) {
      // sanitizeExecutor would ignore the block, so the defaults would replace the lower values.
      if (lower.circuitBreaker !== undefined) drop(out, lower, "circuitBreaker", "circuitBreaker");
    } else {
      const lowerBreaker = isPlainObject(lower.circuitBreaker) ? lower.circuitBreaker : {};
      const b: Record<string, unknown> = isPlainObject(out.circuitBreaker) ? { ...out.circuitBreaker } : {};
      const db = d.circuitBreaker;
      bound(b, lowerBreaker, breaker, "failureRatio", "circuitBreaker.failureRatio", EXECUTOR_LIMITS.failureRatio, false, db.failureRatio);
      for (const key of EXECUTOR_BREAKER_INTEGER_KEYS) {
        bound(b, lowerBreaker, breaker, key, `circuitBreaker.${key}`, EXECUTOR_LIMITS[key], true, db[key]);
      }
      out.circuitBreaker = b;
    }
  }
  return out;
}

/**
 * #80: `data` deep-merged onto `lower`. On OpenCode v2 ({@link setConfigBuildHost}) a `null` inside the layer's `presets` (a
 * preset, a tier, a tier key, at any depth) removes that key from the result, so a layer can drop what it inherits
 * (`"effort": null` on a bundled tier); validation and the key-path drop then judge the result like any other. Outside
 * `presets`, and on v1, a `null` is a value as before: several keys take `null` as a setting
 * (`enforcement.maxDelegationDepth`, `enforcement.verify.graderTemperature`, …), and inside `presets` no key does.
 */
function mergeLayerData(lower: unknown, data: Record<string, unknown>): unknown {
  const merged = deepMerge(lower, data);
  if (configBuildHost !== "v2" || !isPlainObject(merged) || !isPlainObject(data.presets)) return merged;
  const lowerPresets = isPlainObject(lower) ? lower.presets : undefined;
  return { ...merged, presets: deepMerge(isPlainObject(lowerPresets) ? lowerPresets : {}, data.presets, { nullRemoves: true }) };
}

/** Merge an override while keeping project classifier budgets and executor keys within the lower layers' bounds. */
function mergeOverrideLayer(lower: unknown, layer: OverrideLayer, notices: ConfigNotice[]): unknown {
  const merged = mergeLayerData(lower, layer.data);
  if (!layer.project || !isPlainObject(merged) || !isPlainObject(merged.routing)) return merged;
  const projectRouting = layer.data.routing;
  const lowerRouting = isPlainObject(lower) ? lower.routing : undefined;
  const projectExecutor = isPlainObject(projectRouting) ? projectRouting.executor : undefined;
  const mergedExecutor = merged.routing.executor;
  const executorBounded = isPlainObject(mergedExecutor) && isPlainObject(projectExecutor)
    ? { ...merged, routing: { ...merged.routing, executor: boundProjectExecutor(mergedExecutor, projectExecutor, isPlainObject(lowerRouting) ? lowerRouting.executor : undefined, layer.path, notices) } }
    : merged;
  return boundProjectClassifier(executorBounded, lower, layer, notices);
}

/** Keep the project classifier budgets within the lower layers' bounds (A35); `merged` already holds the project layer. */
function boundProjectClassifier(merged: Record<string, unknown>, lower: unknown, layer: OverrideLayer, notices: ConfigNotice[]): unknown {
  if (!isPlainObject(merged.routing)) return merged;
  const classifier = merged.routing.classifier;
  const projectRouting = layer.data.routing;
  const projectClassifier = isPlainObject(projectRouting) ? projectRouting.classifier : undefined;
  if (!isPlainObject(classifier) || !isPlainObject(projectClassifier)) return merged;
  const lowerRouting = isPlainObject(lower) ? lower.routing : undefined;
  const lowerClassifier = isPlainObject(lowerRouting) ? lowerRouting.classifier : undefined;
  const bounded = { ...classifier };
  // A18 / A35: a repository may tighten the user's exposure/latency budgets, never widen them.
  for (const key of ["maxStateChars", "samples", "timeoutMs"] as const) {
    const requested = projectClassifier[key];
    const inherited = isPlainObject(lowerClassifier) ? lowerClassifier[key] : undefined;
    const validInherited = typeof inherited === "number" && Number.isInteger(inherited)
      && (key === "samples" ? inherited === 1 || inherited === 3
        : key === "maxStateChars" ? inherited >= 200 && inherited <= 20_000
          : inherited >= 100 && inherited <= 30_000);
    const ceiling = validInherited ? inherited : ROUTING_DEFAULTS.classifier[key];
    if (typeof requested === "number" && Number.isFinite(requested) && typeof ceiling === "number" && requested > ceiling) {
      bounded[key] = ceiling;
      notices.push({ source: layer.path, message: `A18: clamping routing.classifier.${key} from ${layer.path} to ${ceiling}: project overrides may only tighten the lower-layer value (A35)` });
    }
  }
  // deepMerge can share an override-only block: do not mutate a source layer used by fallback merges.
  return { ...merged, routing: { ...merged.routing, classifier: bounded } };
}

/** A key path dropped from an override layer (#80), with the validation error that kept it out. */
interface DroppedKeyPath {
  path: readonly string[];
  reason: string;
}

/**
 * #80: the dropped key paths split further before giving up on them: `presets`, one preset, one
 * preset tier. Every other top-level key is kept or dropped as a whole.
 */
function refinableKeyPath(path: readonly string[], value: unknown): value is Record<string, unknown> {
  return path[0] === "presets" && path.length <= 3 && isPlainObject(value) && Object.keys(value).length > 0;
}

/** The value at `path` in `obj` (own keys only), or `undefined`. */
function valueAtKeyPath(obj: unknown, path: readonly string[]): unknown {
  let current = obj;
  for (const key of path) {
    if (!isPlainObject(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * `obj` without the key at `path`. An object the removal leaves empty goes too, so dropping every
 * key of a block is the same as dropping the block. Copies along `path` only; never mutates `obj`.
 */
function withoutKeyPath(obj: Record<string, unknown>, path: readonly string[]): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined || !Object.hasOwn(obj, head)) return obj;
  let replacement: Record<string, unknown> | undefined; // undefined: the key goes
  if (rest.length > 0) {
    const value = obj[head];
    if (!isPlainObject(value)) return obj;
    const pruned = withoutKeyPath(value, rest);
    if (pruned === value) return obj;
    replacement = Object.keys(pruned).length > 0 ? pruned : undefined;
  }
  // Object.fromEntries defines each key, so an own `__proto__` key stays a key and reparents nothing.
  return Object.fromEntries(
    Object.entries(obj).flatMap(([key, value]): Array<[string, unknown]> => {
      if (key !== head) return [[key, value]];
      return replacement === undefined ? [] : [[key, replacement]];
    }),
  );
}

/**
 * #80: the key paths of an override layer to drop so that the config validates, instead of the
 * whole layer. `errorWith(data)` validates the config with the layer's data replaced by `data` and
 * returns the error message, or `undefined` when it is valid; the caller has checked that the
 * layer's absence (`{}`) is valid. Deterministic, in file order: every top-level key starts out
 * dropped and comes back when the config still validates with it; a `presets` block that cannot
 * come back is split into its presets, a preset into its tiers, a tier into its keys, each restored
 * the same way; a last pass restores a key that only failed because of one dropped later (an
 * `activePreset` naming a preset whose bad tier key came out after it). One validation per key
 * tried, plus that pass.
 */
function isolateInvalidKeys(
  data: Record<string, unknown>,
  errorWith: (pruned: Record<string, unknown>) => string | undefined,
): { data: Record<string, unknown>; dropped: DroppedKeyPath[] } {
  let dropped: DroppedKeyPath[] = Object.keys(data).map((key) => ({ path: [key], reason: "" }));
  const pruned = (entries: readonly DroppedKeyPath[]): Record<string, unknown> =>
    entries.reduce((acc, entry) => withoutKeyPath(acc, entry.path), data);
  /** Restore `entry` when the config validates with it; otherwise record why it stays dropped. */
  const tryRestore = (entry: DroppedKeyPath): boolean => {
    const rest = dropped.filter((other) => other !== entry);
    const error = errorWith(pruned(rest));
    if (error === undefined) {
      dropped = rest;
      return true;
    }
    entry.reason = error;
    return false;
  };
  for (const entry of [...dropped]) tryRestore(entry);
  for (let i = 0; i < dropped.length; i++) {
    const entry = dropped[i]!;
    const value = valueAtKeyPath(data, entry.path);
    if (!refinableKeyPath(entry.path, value)) continue;
    const children = Object.keys(value).map((key) => ({ path: [...entry.path, key], reason: entry.reason }));
    dropped.splice(i, 1, ...children);
    for (const child of children) tryRestore(child);
    i--; // position i now holds the first child still dropped, or the next entry: visit it
  }
  for (let restored = true; restored;) {
    restored = false;
    for (const entry of [...dropped]) if (tryRestore(entry)) restored = true;
  }
  return { data: pruned(dropped), dropped };
}

/**
 * Build a fresh config from tiers.json + override layers + persisted state.
 * Throws only when tiers.json itself is unreadable/invalid. Override and state
 * problems are warned about, skipped, and appended to `failures`.
 */
function buildConfig(
  dir: string,
  failures: SourceFailure[],
  notices: ConfigNotice[],
): RouterConfig {
  const base = JSON.parse(readFileSync(configPath(), "utf-8"));
  const layers = collectOverrideLayers(dir, failures, notices);

  // Bundled config must be valid on its own — throw otherwise (unchanged
  // behaviour). Override layers are then applied on top.
  let cfg = validateConfig(base);
  let rawUsed: unknown = base;

  if (layers.length > 0) {
    // The merge notices (A18 clamps) of one attempt; only the attempt whose result is used
    // reports them, so a fallback merge does not push them twice (QA-4.1-21).
    const merge = (ls: OverrideLayer[], attemptNotices: ConfigNotice[]): unknown =>
      replaceRolesWholesale(
        ls.reduce<unknown>((acc, l) => mergeOverrideLayer(acc, l, attemptNotices), base),
        ls,
      );

    try {
      const attemptNotices: ConfigNotice[] = [];
      const merged = merge(layers, attemptNotices);
      cfg = validateConfig(merged);
      rawUsed = merged;
      notices.push(...attemptNotices);
    } catch (err) {
      // A bad override must never brick startup, and one bad value must not discard the
      // rest of its file, let alone a good file (#80). The layers are settled one at a
      // time, each on top of those already settled. QA-4.1-21: the global layer goes
      // first, so a project file cannot force a conflict with a value valid on its own
      // and so drop the user's global keys; a broken global file still lets a project
      // file apply. A layer that validates whole is kept whole. Otherwise only the key
      // paths that keep it from validating are dropped, each with a notice
      // (isolateInvalidKeys); when every top-level key of the layer has to go, the layer
      // is dropped as a whole, with the log lines it always had.
      console.warn(
        `[model-router] combined overrides are invalid (${(err as Error).message}); dropping the invalid keys or layer(s)`,
      );
      const layerPaths = layers.map((l) => l.path).join(" + ");
      failures.push({
        source: layerPaths,
        message: `${layerPaths}: combined overrides are invalid — ${(err as Error).message}`,
      });
      const order = [
        ...layers.map((_, i) => i).filter((i) => !layers[i]!.project).reverse(),
        ...layers.map((_, i) => i).filter((i) => layers[i]!.project === true).reverse(),
      ];
      /** The layers settled so far, in priority order, with layer `i` as `layer`. */
      const settledWith = (kept: ReadonlyArray<OverrideLayer | undefined>, i: number, layer: OverrideLayer): OverrideLayer[] =>
        kept.map((l, j) => (j === i ? layer : l)).filter((l): l is OverrideLayer => l !== undefined);
      const validationError = (raw: unknown): string | undefined => {
        try {
          validateConfig(raw);
          return undefined;
        } catch (validationErr) {
          return (validationErr as Error).message;
        }
      };
      // The merge notices (A18 clamps) of a trial merge are not reported: only the final merge's are.
      const errorWith = (kept: ReadonlyArray<OverrideLayer | undefined>, i: number, layer: OverrideLayer): string | undefined =>
        validationError(merge(settledWith(kept, i, layer), []));
      const kept: Array<OverrideLayer | undefined> = layers.map(() => undefined);
      const droppedWhole: number[] = [];
      for (const i of order) {
        const layer = layers[i]!;
        if (errorWith(kept, i, layer) === undefined) {
          kept[i] = layer;
          continue;
        }
        const isolated = isolateInvalidKeys(layer.data, (data) => errorWith(kept, i, { ...layer, data }));
        const keptSomeKey = Object.keys(layer.data).some(
          (key) => !isolated.dropped.some((d) => d.path.length === 1 && d.path[0] === key),
        );
        if (keptSomeKey && errorWith(kept, i, { ...layer, data: isolated.data }) === undefined) {
          kept[i] = { ...layer, data: isolated.data };
          for (const { path, reason } of isolated.dropped) {
            const keyPath = path.join(".");
            console.warn(`[model-router] ignoring ${keyPath} from ${layer.path}: ${reason}`);
            notices.push({
              source: layer.path,
              message: `ignoring ${keyPath} from ${layer.path}: ${reason}; the rest of the file applies`,
            });
          }
          continue;
        }
        // Not isolated: the layer goes as a whole, as before #80.
        droppedWhole.push(i);
        const aloneError = validationError(merge([layer], []));
        if (aloneError !== undefined) {
          console.warn(`[model-router] ignoring ${layer.path}: ${aloneError}`);
          failures.push({ source: layer.path, message: `${layer.path}: ${aloneError}` });
        }
      }
      if (kept.some((l) => l !== undefined)) {
        for (const i of droppedWhole.sort((a, b) => a - b)) {
          console.warn(`[model-router] dropped override layer ${layers[i]!.path}`);
        }
      }
      const used = kept.filter((l): l is OverrideLayer => l !== undefined);
      const attemptNotices: ConfigNotice[] = [];
      const settled = used.length > 0 ? merge(used, attemptNotices) : base;
      cfg = validateConfig(settled);
      rawUsed = settled;
      notices.push(...attemptNotices);
    }
  }

  try {
    const stateKind = statKind(statePath());
    if (stateKind !== "missing") {
      // Present-but-uninspectable (EACCES, EIO, …) is a failure, not an absent
      // state file: reverting the persisted preset on a transient error would
      // be silent data loss.
      if (stateKind !== "present") throw new Error(`cannot read it — ${stateKind.message}`);
      const state = JSON.parse(
        readFileSync(statePath(), "utf-8"),
      ) as RouterState;
      if (state.activePreset) {
        const resolved = resolvePresetName(cfg, state.activePreset);
        if (resolved) {
          cfg.activePreset = resolved;
        } else {
          // A preset saved by `/preset` that no layer defines any more (2.6.0 removed the bundled
          // `hybrid-2` and `fable-effort`). The config still loads on the configured activePreset,
          // but saying so beats routing quietly on a different preset.
          notices.push({
            source: statePath(),
            message: `the preset '${state.activePreset}' chosen with /preset is not defined (defined: ${Object.keys(cfg.presets).join(", ")}); using '${cfg.activePreset}'`,
          });
        }
      }
      if (state.activeMode && cfg.modes?.[state.activeMode]) {
        cfg.activeMode = state.activeMode;
      }
      if (state.enforcementMode) {
        cfg.enforcement = { ...(cfg.enforcement ?? {}), mode: state.enforcementMode };
      }
    }
  } catch (err) {
    // State read errors never block startup: keep tiers.json defaults. They are
    // recorded so a state file that breaks on a later reload is reported (and
    // the last valid config kept) rather than silently reverting the preset.
    failures.push({
      source: statePath(),
      message: `${statePath()}: ${(err as Error).message}`,
    });
  }

  // Before the defaults are filled in: the soft price differences depend on which prices the user stated.
  for (const message of presetRungCostNotices(cfg)) notices.push({ message, v2Only: true });
  notices.push(...collectPresetLadderNotices(cfg.presets));
  alignStatedRungPrices(cfg);
  applyTierDefaults(cfg);
  const rawRouting = isPlainObject(rawUsed) ? rawUsed.routing : undefined;
  // QA-4.1-9, QA-4.1-19: a notice about a v2-only block (background, leases, executor) is not logged on v1
  // (warnConfigNotices); index.ts names the configured keys in its one notice instead.
  for (const { message, v2Only } of collectTaggedRoutingNotices(rawRouting, cfg)) {
    notices.push(v2Only ? { message, v2Only } : { message });
  }
  const rawRoleAgents = isPlainObject(rawUsed) ? rawUsed.roleAgents : undefined;
  for (const issue of collectRolesIssues(rawRouting, rawRoleAgents)) notices.push({ message: issue.message });
  dropIgnoredCandidates(cfg);
  applyPluginAgents(cfg, layers, notices);
  applyRoleNotices(cfg, notices);
  rawByConfig.set(cfg, rawUsed);
  return cfg;
}

/** Prefix of every role-table notice: they describe roles mode, which only OpenCode v2 runs (QA-P11-2-1). */
export const ROLE_NOTICE_PREFIX = "roles mode (OpenCode v2 only): ";

/** The role-table resolver used for notices; replaceable in tests only. */
let roleTableResolver: typeof resolveRoleTable = resolveRoleTable;

/** Test-only: replace the resolver {@link applyRoleNotices} calls; no argument restores it. */
export function setRoleTableResolverForTest(resolver?: typeof resolveRoleTable): void {
  roleTableResolver = resolver ?? resolveRoleTable;
}

/**
 * Roles mode (#84): the notices of resolving the role table — unknown `roleAgents` names,
 * clamped budgets and ranges, disabled roles, #81 `agents` that replace or are dropped for a
 * role — so they reach `/router` with the other config notices. Pure; the host is not known
 * here, so the table is resolved as on v2 and every notice says it is about roles mode (on v1
 * the roles keys stay inert). It never throws: a failure is one notice, and the config loads
 * (QA-P11-2-2).
 */
function applyRoleNotices(cfg: RouterConfig, notices: ConfigNotice[]): void {
  if (cfg.routing?.delegation !== "roles") return;
  try {
    for (const issue of roleTableResolver(cfg, "v2").issues) notices.push({ message: `${ROLE_NOTICE_PREFIX}${issue.message}` });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    notices.push({ message: `roles: the role table could not be resolved (${reason}); no role agent will be registered` });
  }
}

/**
 * Validate the merged `agents` block per entry against the active preset (#81).
 * Runs after the persisted preset is applied, so a `/preset` rebuild re-checks
 * every `tier`. A bad entry is removed with a notice naming its key path and
 * file; the other entries, the layer and `routing` are kept (#80).
 */
/**
 * The one preset resolver for plugin agents: validation, registration and the status lines all use it,
 * so they cannot disagree (QA-81-9). Case-insensitive like /preset; falls back to the first preset.
 */
export function resolveActiveTiers(cfg: RouterConfig): Preset {
  const name = resolvePresetName(cfg, cfg.activePreset);
  return (name !== undefined ? cfg.presets[name] : undefined) ?? Object.values(cfg.presets)[0] ?? {};
}

function applyPluginAgents(cfg: RouterConfig, layers: readonly OverrideLayer[], notices: ConfigNotice[]): void {
  if (!Object.hasOwn(cfg, "agents")) return;
  const tiers = resolveActiveTiers(cfg);
  const { agents, issues } = sanitizePluginAgents(cfg.agents, { activePreset: cfg.activePreset, tiers });
  // Project layers never carry `agents` (stripped while collecting), so the
  // source is the global override when it names the entry, else tiers.json.
  const globalAgents = layers.find((layer) => !layer.project)?.data.agents;
  for (const issue of issues) {
    const name = issue.name;
    const source = isPlainObject(globalAgents) && (name === undefined || Object.hasOwn(globalAgents, name))
      ? layers.find((layer) => !layer.project)!.path
      : configPath();
    notices.push({ source, message: `${issue.path}: ${issue.message} (${source})` });
  }
  if (agents === undefined) delete cfg.agents;
  else cfg.agents = agents;
}

/**
 * Remove, from the built config, every `candidates` list that loading reports as
 * ignored ({@link candidatesProblem}), after the notice has been recorded
 * (QA-1.1-30). Leaving it on `tier.candidates` would make `hasExplicitCandidates`
 * and any code that reads the raw list disagree with `resolveCandidates`, which
 * already treats the tier as having only its own rung. Runs on the config this
 * build created, never on a caller's object.
 */
function dropIgnoredCandidates(cfg: RouterConfig): void {
  for (const preset of Object.values(cfg.presets)) {
    for (const [tierName, tier] of Object.entries(preset)) {
      if (candidatesProblem(tierName, tier) !== undefined) delete tier.candidates;
    }
  }
}

// ---------------------------------------------------------------------------
// State persistence helpers
// ---------------------------------------------------------------------------

/** Read current persisted state (or empty object on failure). */
export function readState(): RouterState {
  try {
    if (existsSync(statePath())) {
      return JSON.parse(readFileSync(statePath(), "utf-8")) as RouterState;
    }
  } catch {
    // ignore
  }
  return {};
}

/** Write state to disk atomically (merges with existing keys). */
export function writeState(patch: Partial<RouterState>): void {
  const state = { ...readState(), ...patch };
  const p = statePath();
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf-8");
  renameSync(tmp, p);
}

// ---------------------------------------------------------------------------
// Enforcement helpers
// ---------------------------------------------------------------------------

/** The single place the delegation-depth default is applied; null disables it. */
export function resolveDepthLimit(cfg: RouterConfig): number | null {
  const depth = cfg.enforcement?.maxDelegationDepth;
  return depth === undefined ? 1 : depth;
}

/** The single place effort-bump defaults are applied, without mutating config. */
export function resolveEffortBump(cfg: RouterConfig): { enabled: boolean; max: EffortLevel } {
  const escalate = cfg.enforcement?.escalate;
  return {
    enabled: escalate?.effortBump ?? true,
    max: escalate?.effortBumpMax ?? "xhigh",
  };
}

/** Returns the effective enforcement mode. Missing enforcement ⇒ mode:"advisory". */
export function normalizeEnforcement(
  e: EnforcementConfig | undefined,
): { mode: "off" | "advisory" | "enforced" } {
  return { mode: e?.mode ?? "advisory" };
}

/** Fully defaulted verification budget (§1.4). */
export interface VerifyBudget {
  testScope: "affected" | "full";
  maxWorkers: number;
  lowPriority: boolean;
  maxConcurrentVerifications: number;
  defaultVerify: "deferred" | "required";
  captureWaitMs: number;
  background: boolean;
  pendingTtlMs: number;
  slotWaitMs: number;
  batchWindowMs: number;
  failureRecheck: boolean;
  recheckTimeoutMs: number;
  baselineTimeoutMs: number;
  gateBudgetMs: number;
}

export interface ResolveVerifyBudgetOptions {
  /** Core count; defaults to `os.availableParallelism()`. Injected by tests. */
  cores?: number;
}

let warnedTestBaselineDeprecated = false;

/** Test-only: re-arm the once-per-process `testBaseline` deprecation warning. */
export function resetVerifyBudgetWarnings(): void {
  warnedTestBaselineDeprecated = false;
}

/**
 * Logs the once-per-process deprecation warning for `enforcement.verify.testBaseline`
 * (any value) through the plugin logger. Call once after every `loadConfig()`.
 * Kept apart from `resolveVerifyBudget` so that function stays pure.
 */
export function warnDeprecatedVerifyKeys(
  cfg: RouterConfig | undefined,
  logger: PluginLogger,
): void {
  const v = cfg?.enforcement?.verify;
  if (
    warnedTestBaselineDeprecated ||
    !isPlainObject(v) ||
    !Object.prototype.hasOwnProperty.call(v, "testBaseline") ||
    v.testBaseline === undefined
  ) {
    return;
  }
  warnedTestBaselineDeprecated = true;
  logger.warn(
    "enforcement.verify.testBaseline is deprecated; use enforcement.verify.failureRecheck",
    { key: "testBaseline" },
  );
}

/**
 * The single place verification-budget defaults are applied. Pure and
 * synchronous: no module state, no logging (see `warnDeprecatedVerifyKeys`).
 * Reads own properties only, so a value inherited through a prototype is never
 * applied. A non-finite or `< 1` core count (including `Infinity`) counts as 1.
 */
export function resolveVerifyBudget(
  cfg: RouterConfig | undefined,
  opts: ResolveVerifyBudgetOptions = {},
): VerifyBudget {
  const raw = cfg?.enforcement?.verify;
  const v: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const own = <T>(key: string): T | undefined =>
    Object.prototype.hasOwnProperty.call(v, key) && v[key] !== undefined
      ? (v[key] as T)
      : undefined;

  const testBaseline = own<boolean>("testBaseline");

  const failureRecheck =
    own<boolean>("failureRecheck") ?? (testBaseline === false ? false : true);

  const cores = opts.cores ?? availableParallelism();
  const coreCount = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1;

  // QA-1.6-8: waiting for the reference capture longer than the capture itself
  // may take is pointless, so the wait never exceeds baselineTimeoutMs.
  const baselineTimeoutMs = own<number>("baselineTimeoutMs") ?? 15_000;
  const captureWaitMs = Math.min(own<number>("captureWaitMs") ?? 5000, baselineTimeoutMs);

  return {
    testScope: own<"affected" | "full">("testScope") ?? "affected",
    maxWorkers: own<number>("maxWorkers") ?? 2,
    lowPriority: own<boolean>("lowPriority") ?? true,
    maxConcurrentVerifications:
      own<number>("maxConcurrentVerifications") ?? Math.max(1, Math.floor(coreCount / 8)),
    defaultVerify: own<"deferred" | "required">("defaultVerify") ?? "deferred",
    captureWaitMs,
    background: own<boolean>("background") ?? false,
    pendingTtlMs: own<number>("pendingTtlMs") ?? 3_600_000,
    slotWaitMs: own<number>("slotWaitMs") ?? 60_000,
    batchWindowMs: own<number>("batchWindowMs") ?? 2000,
    failureRecheck,
    recheckTimeoutMs: own<number>("recheckTimeoutMs") ?? 60_000,
    baselineTimeoutMs,
    gateBudgetMs: own<number>("gateBudgetMs") ?? 300_000,
  };
}

// ---------------------------------------------------------------------------
// Cost-aware routing helpers (#74)
// ---------------------------------------------------------------------------

/** The single log line of D1; also the exact text tests pin. */
export const ROUTING_ENGINE_IGNORED_ON_V1 = "routing.engine ignored on OpenCode v1";

/**
 * D12: the roles applied on OpenCode v2 when `routing.roles` is not set. On v1
 * the default is `{}` (D1). Setting `roles: {}` disables native candidates.
 */
export const DEFAULT_V2_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  search: Object.freeze(["explore"]),
  implement: Object.freeze(["general"]),
  debug: Object.freeze(["general"]),
  review: Object.freeze(["general"]),
});

/**
 * Every default of the `routing` block except `roles`, whose default depends on
 * the host. `docs/CONFIG_REFERENCE.md` documents exactly these values and a
 * test keeps the two in step.
 */
export const ROUTING_DEFAULTS = Object.freeze({
  engine: "static" as RoutingEngine,
  profile: "balanced" as RoutingProfile,
  margin: 0.2,
  minClassConfidence: 0.7,
  detection: Object.freeze({ deterministic: 0.95, grader: 0.7, none: 0.3 }),
  classifier: Object.freeze({
    backend: "rules" as ClassifierBackend,
    model: null,
    baseUrl: null,
    apiKeyEnv: null,
    timeoutMs: 1500,
    samples: 1 as 1 | 3,
    maxStateChars: 2000,
  }),
  outcomes: Object.freeze({ path: null, halfLifeDays: 14, maxEffectiveSamples: 50 }),
  sessionReuse: Object.freeze({ maxContextFraction: 0.6 }),
  advisor: Object.freeze({ enabled: true, noticeIntervalHours: 24, notify: true }),
  // OpenCode v2 only; v1 ignores these blocks (see configuredV2OnlyKeys).
  background: Object.freeze({ mode: "auto" as BackgroundMode, minPredictedMs: 45_000 }),
  leases: Object.freeze({ mode: "enforce" as LeasesMode, run: "annotate" as LeasesRunPolicy }),
  orphans: Object.freeze({ resume: "refuse" as const }),
  // OpenCode v2 only (plan executor); v1 ignores the block (see configuredV2OnlyKeys). Ranges: EXECUTOR_LIMITS.
  executor: Object.freeze({
    maxParallel: 4,
    slotsDir: null as string | null,
    approve: "ask" as ExecutorConfig["approve"],
    crossPhase: "gate" as ExecutorConfig["crossPhase"],
    land: "ff-when-clean" as ExecutorConfig["land"],
    batchMax: 4,
    maxAttempts: 3,
    qaMaxRounds: 3,
    integrationChecks: "auto" as ExecutorConfig["integrationChecks"],
    phaseSuite: "auto" as ExecutorConfig["phaseSuite"],
    provision: "auto" as ExecutorConfig["provision"],
    python: "auto",
    sharedContextChars: 12_000,
    capacityCooldownMs: 120_000,
    capacityPauseMs: 900_000,
    wakeDebounceMs: 5_000,
    circuitBreaker: Object.freeze({ failureRatio: 0.4, minAttempts: 5, consecutiveFailures: 3 }),
  }),
});

export interface ResolvedClassifier {
  readonly backend: ClassifierBackend;
  readonly model: string | null;
  readonly baseUrl: string | null;
  readonly apiKeyEnv: string | null;
  readonly timeoutMs: number;
  readonly samples: 1 | 3;
  readonly maxStateChars: number;
  readonly presets: Readonly<Record<string, Readonly<ClassifierPresetOverride>>>;
}

/** What {@link resolveRouting} applied on top of the file, so `/router` can show it. */
export interface RoutingApplied {
  readonly host: RouterHost;
  /** `routing.engine` as written (or the default), before the v1 coercion. */
  readonly requestedEngine: RoutingEngine;
  /** True when the engine was forced to `static` because the host is v1. */
  readonly engineCoerced: boolean;
  /** `configured`: `routing.roles` was set; `default`: the D12 v2 default; `none`: v1 without roles. */
  readonly rolesSource: "configured" | "default" | "none";
}

/** A fully populated, deeply frozen view of `routing` for one host. */
export interface ResolvedRouting {
  /** The effective engine: `static` on v1 whatever the file says (D1). */
  readonly engine: RoutingEngine;
  readonly profile: RoutingProfile;
  readonly margin: number;
  readonly minClassConfidence: number;
  readonly detection: Readonly<Required<DetectionConfig>>;
  readonly classifier: ResolvedClassifier;
  /** Class → ordered, de-duplicated agent ids. */
  readonly roles: Readonly<Record<string, readonly string[]>>;
  readonly outcomes: Readonly<{ path: string | null; halfLifeDays: number; maxEffectiveSamples: number }>;
  readonly sessionReuse: Readonly<Required<SessionReuseConfig>>;
  readonly advisor: Readonly<Required<AdvisorConfig>>;
  readonly background: Readonly<Required<BackgroundConfig>>;
  readonly leases: Readonly<Required<LeasesConfig>>;
  readonly orphans: Readonly<Required<OrphansConfig>>;
  /** Plan executor (v2 only); the defaults on v1, where the block is ignored. */
  readonly executor: Readonly<ExecutorConfig>;
  readonly applied: RoutingApplied;
}

/** `~` and `~/x` become paths under the home directory; anything else is returned as is. */
function expandHomePath(value: string | null): string | null {
  if (value === null) return null;
  if (value === "~") return homedir();
  return /^~[\\/]/.test(value) ? join(homedir(), value.slice(2)) : value;
}

let warnedEngineIgnoredOnV1 = false;
const warnedRoutingIssues = new Set<string>();

/** Test-only: re-arm the once-per-process "engine ignored on v1" notice. */
export function resetRoutingWarnings(): void {
  warnedEngineIgnoredOnV1 = false;
  warnedRoutingIssues.clear();
  loggedNoticeTexts.clear();
}

const freezeRunRefs = (refs: ExecutorConfig["integrationChecks"]): ExecutorConfig["integrationChecks"] =>
  refs === "auto" ? refs : (Object.freeze(refs.map((ref) => Object.freeze({ script: ref.script, args: Object.freeze([...ref.args]) }))) as unknown as RunCommandRef[]);

/**
 * `routing.executor` with the defaults applied: deeply frozen, never aliasing the config. An invalid
 * value warns once per process (like `background`) and its default applies. `undefined` = all defaults.
 */
function resolveExecutor(
  raw: ExecutorOverrides | undefined,
  logger: Pick<PluginLogger, "warn"> | undefined,
): Readonly<ExecutorConfig> {
  const d = ROUTING_DEFAULTS.executor;
  const sanitized = sanitizeExecutor(raw);
  // QA-62C-2: off Windows, Linux and macOS the executor is inert (G-16): invalid values still fall back to their defaults,
  // silently.
  for (const issue of executorPlatformSupported() ? sanitized.issues : []) {
    if (warnedRoutingIssues.has(issue)) continue;
    warnedRoutingIssues.add(issue);
    if (logger) logger.warn(issue);
    else console.warn(`[model-router] ${issue}`);
  }
  const e = sanitized.value ?? {};
  const provision = e.provision ?? d.provision;
  const phaseSuite = e.phaseSuite ?? d.phaseSuite;
  return Object.freeze({
    maxParallel: e.maxParallel ?? d.maxParallel,
    slotsDir: e.slotsDir ?? d.slotsDir,
    approve: e.approve ?? d.approve,
    crossPhase: e.crossPhase ?? d.crossPhase,
    land: e.land ?? d.land,
    batchMax: e.batchMax ?? d.batchMax,
    maxAttempts: e.maxAttempts ?? d.maxAttempts,
    qaMaxRounds: e.qaMaxRounds ?? d.qaMaxRounds,
    integrationChecks: freezeRunRefs(e.integrationChecks ?? d.integrationChecks),
    phaseSuite: phaseSuite === "off" || phaseSuite === "full" ? phaseSuite : freezeRunRefs(phaseSuite),
    provision:
      provision === "auto"
        ? provision
        : (Object.freeze(
            Object.fromEntries(
              Object.entries(provision).map(([manager, argvs]) => [
                manager,
                Object.freeze(argvs.map((argv) => Object.freeze([...argv]))),
              ]),
            ),
          ) as unknown as Record<string, string[][]>),
    python: e.python ?? d.python,
    sharedContextChars: e.sharedContextChars ?? d.sharedContextChars,
    capacityCooldownMs: e.capacityCooldownMs ?? d.capacityCooldownMs,
    capacityPauseMs: e.capacityPauseMs ?? d.capacityPauseMs,
    wakeDebounceMs: e.wakeDebounceMs ?? d.wakeDebounceMs,
    circuitBreaker: Object.freeze({
      failureRatio: e.circuitBreaker?.failureRatio ?? d.circuitBreaker.failureRatio,
      minAttempts: e.circuitBreaker?.minAttempts ?? d.circuitBreaker.minAttempts,
      consecutiveFailures: e.circuitBreaker?.consecutiveFailures ?? d.circuitBreaker.consecutiveFailures,
    }),
  });
}

/** Roles as fresh, de-duplicated, frozen arrays; never aliases the config. */
function freezeRoles(
  roles: Readonly<Record<string, readonly string[]>>,
): Readonly<Record<string, readonly string[]>> {
  const out: Record<string, readonly string[]> = {};
  for (const [taskClass, agents] of Object.entries(roles)) {
    out[taskClass] = Object.freeze([...new Set(agents)]);
  }
  return Object.freeze(out);
}

/**
 * The single place the `routing` defaults are applied. Pure apart from the
 * once-per-process notice below, and never mutates `cfg`.
 *
 * - `host: "v2"` applies the D12 default for `roles` when the key is absent.
 * - `host: "v1"` forces `engine` to `static` (D1) and defaults `roles` to `{}`;
 *   an explicit `routing.roles` is kept (the text-only v1 opt-in).
 *
 * The coercion is reported once per process through `logger` (its console
 * fallback adds the `[model-router]` prefix) or, without one, `console.warn`.
 */
export function resolveRouting(
  cfg: RouterConfig | undefined,
  host: RouterHost,
  logger?: Pick<PluginLogger, "warn">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedRouting {
  const r: RoutingConfig = cfg?.routing ?? {};
  const d = ROUTING_DEFAULTS;
  const requestedEngine = r.engine ?? d.engine;
  const engineCoerced = host === "v1" && requestedEngine !== "static";
  if (engineCoerced && !warnedEngineIgnoredOnV1) {
    warnedEngineIgnoredOnV1 = true;
    if (logger) logger.warn(ROUTING_ENGINE_IGNORED_ON_V1);
    else console.warn(`[model-router] ${ROUTING_ENGINE_IGNORED_ON_V1}`);
  }

  // routing.background / routing.leases: an invalid value warns once and the default applies.
  const sanitizedBackground = sanitizeBackground(r.background);
  const sanitizedLeases = sanitizeLeases(r.leases);
  const sanitizedOrphans = sanitizeOrphans(host === "v2" ? r.orphans : undefined);
  const background = sanitizedBackground.value;
  const leases = sanitizedLeases.value;
  // MODEL_ROUTER_BACKGROUND wins over routing.background.mode; an unknown value warns once (below) and is ignored.
  const envBackground = backgroundModeFromEnv(env[BACKGROUND_ENV]);
  for (const issue of [...sanitizedBackground.issues, ...sanitizedLeases.issues, ...sanitizedOrphans.issues, ...(envBackground.issue === undefined ? [] : [envBackground.issue])]) {
    if (warnedRoutingIssues.has(issue)) continue;
    warnedRoutingIssues.add(issue);
    if (logger) logger.warn(issue);
    else console.warn(`[model-router] ${issue}`);
  }

  // routing.executor: v2 only. On v1 the block is ignored (one notice names the configured keys).
  const executor = resolveExecutor(host === "v2" ? r.executor : undefined, host === "v2" ? logger : undefined);

  const c: ClassifierConfig = r.classifier ?? {};
  const presets: Record<string, Readonly<ClassifierPresetOverride>> = {};
  for (const [name, override] of Object.entries(c.presets ?? {})) {
    presets[name] = Object.freeze({ ...override });
  }

  const rolesSource: RoutingApplied["rolesSource"] =
    r.roles !== undefined ? "configured" : host === "v2" ? "default" : "none";
  const roles = freezeRoles(r.roles ?? (host === "v2" ? DEFAULT_V2_ROLES : {}));

  return Object.freeze({
    engine: host === "v1" ? "static" : requestedEngine,
    profile: r.profile ?? d.profile,
    margin: r.margin ?? d.margin,
    minClassConfidence: r.minClassConfidence ?? d.minClassConfidence,
    detection: Object.freeze({
      deterministic: r.detection?.deterministic ?? d.detection.deterministic,
      grader: r.detection?.grader ?? d.detection.grader,
      none: r.detection?.none ?? d.detection.none,
    }),
    classifier: Object.freeze({
      backend: c.backend ?? d.classifier.backend,
      model: c.model ?? d.classifier.model,
      baseUrl: c.baseUrl ?? d.classifier.baseUrl,
      apiKeyEnv: c.apiKeyEnv ?? d.classifier.apiKeyEnv,
      timeoutMs: c.timeoutMs ?? d.classifier.timeoutMs,
      samples: c.samples ?? d.classifier.samples,
      maxStateChars: c.maxStateChars ?? d.classifier.maxStateChars,
      presets: Object.freeze(presets),
    }),
    roles,
    outcomes: Object.freeze({
      path: expandHomePath(r.outcomes?.path ?? d.outcomes.path),
      halfLifeDays: r.outcomes?.halfLifeDays ?? d.outcomes.halfLifeDays,
      maxEffectiveSamples: r.outcomes?.maxEffectiveSamples ?? d.outcomes.maxEffectiveSamples,
    }),
    sessionReuse: Object.freeze({
      maxContextFraction: r.sessionReuse?.maxContextFraction ?? d.sessionReuse.maxContextFraction,
    }),
    advisor: Object.freeze({
      enabled: r.advisor?.enabled ?? d.advisor.enabled,
      noticeIntervalHours: r.advisor?.noticeIntervalHours ?? d.advisor.noticeIntervalHours,
      notify: r.advisor?.notify ?? d.advisor.notify,
    }),
    background: Object.freeze({
      mode: envBackground.mode ?? background?.mode ?? d.background.mode,
      minPredictedMs: background?.minPredictedMs ?? d.background.minPredictedMs,
    }),
    leases: Object.freeze({
      mode: leases?.mode ?? d.leases.mode,
      run: leases?.run ?? d.leases.run,
    }),
    orphans: Object.freeze({ resume: sanitizedOrphans.value?.resume ?? d.orphans.resume }),
    executor,
    applied: Object.freeze({ host, requestedEngine, engineCoerced, rolesSource }),
  });
}

/** The default of `routing.continuation` (OpenCode v2 only). */
export const CONTINUATION_DEFAULTS = Object.freeze({ budget: "off" as ContinuationBudgetMode });

/**
 * `routing.continuation` with its default applied, for one host: read on v2 only (on v1 the block is ignored and the default
 * applies, with no notice of its own). An invalid value warns once per text through `logger` (else `console.warn`) and the
 * default applies, as in {@link resolveRouting}. Separate from {@link ResolvedRouting}, whose every leaf has a documented row.
 */
export function resolveContinuation(
  cfg: RouterConfig | undefined,
  host: RouterHost,
  logger?: Pick<PluginLogger, "warn">,
): Readonly<Required<ContinuationConfig>> {
  const sanitized = sanitizeContinuation(host === "v2" ? cfg?.routing?.continuation : undefined);
  for (const issue of sanitized.issues) {
    if (warnedRoutingIssues.has(issue)) continue;
    warnedRoutingIssues.add(issue);
    if (logger) logger.warn(issue);
    else console.warn(`[model-router] ${issue}`);
  }
  return Object.freeze({ budget: sanitized.value?.budget ?? CONTINUATION_DEFAULTS.budget });
}

/** The roles keys with their defaults applied, for one host (#84). Never mutates `cfg`. */
export interface ResolvedRolesRouting {
  readonly delegation: DelegationMode;
  readonly roleFloor: RoleFloorMode;
  readonly exploration: Readonly<ExplorationConfig>;
  readonly run: Readonly<RunConfig>;
  readonly workRoots: readonly string[];
  /** Cross-repo (Phase 1): admissible repositories lie 1..repoDepth levels below these directories. */
  readonly repoParents: readonly string[];
  readonly repoDepth: number;
  readonly repoExclude: readonly string[];
  /** Cross-repo (Phase 4): days an approval outside the parents lasts after its last use (1–90, default 14). */
  readonly repoApprovalDays: number;
  /** True on v1 when roles keys were set: they are validated but have no effect. */
  readonly inert: boolean;
}

let warnedRolesInertOnV1 = false;

/** Test-only: re-arm the once-per-process "roles delegation requires v2" notice. */
export function resetRolesWarnings(): void {
  warnedRolesInertOnV1 = false;
}

/**
 * Defaults for `routing.delegation`, `roleFloor`, `exploration`, `run` and `workRoots`. On v1 (`routerHost`
 * `v1`) delegation is always `tiers`, and one notice says so when any of delegation `roles`,
 * `roleAgents`, `roleFloor`, `exploration`, `run` or `workRoots` was set. Exploration is off (rate 0) unless
 * the effective delegation is `roles`. Switching `delegation` is only a config value here;
 * registration follows a hot reload elsewhere. The plugin logs the v1 notice at start-up by
 * calling this with its logger next to `resolveRouting` (wired with the roles runtime, #84 P2.1).
 */
export function resolveRolesRouting(
  cfg: RouterConfig | undefined,
  host: RouterHost,
  logger?: Pick<PluginLogger, "warn">,
): ResolvedRolesRouting {
  const r: RoutingConfig = cfg?.routing ?? {};
  const requested = r.delegation ?? "tiers";
  const touched = requested === "roles" || cfg?.roleAgents !== undefined || r.exploration !== undefined
    || r.run !== undefined || r.workRoots !== undefined
    || r.repoParents !== undefined || r.repoDepth !== undefined || r.repoExclude !== undefined
    || r.repoApprovalDays !== undefined || r.roleFloor !== undefined;
  const inert = host === "v1" && touched;
  if (inert && !warnedRolesInertOnV1) {
    warnedRolesInertOnV1 = true;
    if (logger) logger.warn(ROLES_V1_NOTICE);
    else console.warn(`[model-router] ${ROLES_V1_NOTICE}`);
  }
  const delegation: DelegationMode = host === "v1" ? "tiers" : requested;
  return Object.freeze({
    delegation,
    roleFloor: host === "v1" ? "strict" : (r.roleFloor ?? "strict"),
    exploration: Object.freeze({
      rate: delegation === "roles" ? (r.exploration?.rate ?? 0) : 0,
      requireDetection: "deterministic" as const,
    }),
    run: Object.freeze({
      scripts: Object.freeze([...(r.run?.scripts ?? DEFAULT_RUN_SCRIPTS)]),
      commands: Object.freeze({ ...(r.run?.commands ?? DEFAULT_RUN_COMMANDS) }),
      timeoutMs: r.run?.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
    }),
    workRoots: Object.freeze([...(r.workRoots ?? [])]),
    repoParents: Object.freeze([...(r.repoParents ?? [])]),
    repoDepth: r.repoDepth ?? DEFAULT_REPO_DEPTH,
    repoExclude: Object.freeze([...(r.repoExclude ?? [])]),
    repoApprovalDays: r.repoApprovalDays ?? DEFAULT_REPO_APPROVAL_DAYS,
    inert,
  });
}

/**
 * The key of `presets` that names `presetName`: an exact match, else a
 * case-insensitive, trimmed one, like {@link resolvePresetName} (what `/preset`
 * uses), so `Anthropic` and `anthropic` are the same preset (QA-1.1-14).
 * Own keys only.
 */
function findPresetOverrideKey(
  presets: Readonly<Record<string, unknown>>,
  presetName: string,
): string | undefined {
  if (Object.hasOwn(presets, presetName)) return presetName;
  const normalized = presetName.trim().toLowerCase();
  if (normalized === "") return undefined;
  return Object.keys(presets).find((key) => key.trim().toLowerCase() === normalized);
}

/**
 * The classifier settings that apply while `presetName` is the active preset:
 * the top-level block with that preset's `backend` / `model` override on top.
 * The preset name is matched like `/preset` matches it (exact, then
 * case-insensitive); a `presets` key that matches no preset is noticed at load.
 */
export function resolveClassifierForPreset(
  classifier: ResolvedClassifier,
  presetName: string,
): ResolvedClassifier {
  const key = findPresetOverrideKey(classifier.presets, presetName);
  const override = key === undefined ? undefined : classifier.presets[key];
  if (override === undefined) return classifier;
  return Object.freeze({
    ...classifier,
    backend: override.backend ?? classifier.backend,
    model: override.model !== undefined ? override.model : classifier.model,
  });
}

/**
 * `enforcement.escalate.variantSteps` for one host (A15, QA-1.1-4).
 *
 * - On v1 it is always `none`: variant steps do not exist there (D1), so even an
 *   explicit value is ignored.
 * - On v2 an explicit value always wins. Absent, the default is `auto` when the
 *   config has a `routing` block and `none` when it has not, so that a config
 *   without `routing` keeps today's ladder byte for byte (D2).
 */
export function resolveVariantSteps(cfg: RouterConfig | undefined, host: RouterHost): VariantStepsMode {
  if (host === "v1") return "none";
  const explicit = cfg?.enforcement?.escalate?.variantSteps;
  if (explicit !== undefined) return explicit;
  return cfg?.routing !== undefined ? "auto" : "none";
}

/** One rung of a tier's ladder, fully resolved. */
export interface ResolvedCandidate {
  readonly model: string;
  /** Absent = the model's default variant. */
  readonly variant?: string;
  readonly costRatio: number;
}

const NO_CANDIDATES: readonly ResolvedCandidate[] = Object.freeze([]);

/**
 * The ladder of rungs for `tierName` in the active preset (D10, D12).
 *
 * Without `candidates` (or with an empty list) it is exactly one rung: the
 * tier's own `(model, variant, costRatio)`. With `candidates` it is those
 * entries, in order, each completed from the tier: `model` is inherited when
 * omitted, `variant` is not, and `costRatio` is the entry's own, else (on v2) the
 * built-in table's for a covered Anthropic rung, else the tier's. An unknown tier yields an
 * empty ladder. Never throws.
 */
export function resolveCandidates(tierName: string, cfg: RouterConfig): readonly ResolvedCandidate[] {
  const tier = activeTierOf(tierName, cfg);
  if (tier === undefined) return NO_CANDIDATES;

  const tierCostRatio = tier.costRatio ?? tierCostRatioOf(tierName, tier);
  const rung = (model: string, variant: string | undefined, costRatio: number): ResolvedCandidate =>
    Object.freeze(variant === undefined ? { model, costRatio } : { model, variant, costRatio });

  const listed = ladderEntries(tierName, tier);
  if (listed === undefined) return Object.freeze([rung(tier.model, tier.variant, tierCostRatio)]);
  return Object.freeze(
    listed.map((c) =>
      rung(c.model ?? tier.model, c.variant, candidateCostRatioOf(tier.model, tier.variant, tierCostRatio, c)),
    ),
  );
}

/** The tier `tierName` of the active preset (own keys only), or `undefined`. */
function activeTierOf(tierName: string, cfg: RouterConfig): TierConfig | undefined {
  const presetName = resolvePresetName(cfg, cfg.activePreset);
  const preset = presetName !== undefined && Object.hasOwn(cfg.presets, presetName) ? cfg.presets[presetName] : undefined;
  return preset !== undefined && Object.hasOwn(preset, tierName) ? preset[tierName] : undefined;
}

/** The tier's usable `candidates` list, or `undefined` when its ladder is its own rung alone. */
function ladderEntries(tierName: string, tier: TierConfig): readonly TierCandidate[] | undefined {
  const listed = tier.candidates;
  return listed === undefined || candidatesProblem(tierName, tier) !== undefined || !hasExplicitCandidates(tier)
    ? undefined
    : listed;
}

const NO_SCORES: readonly (number | undefined)[] = Object.freeze([]);

/**
 * The capability score of each rung of {@link resolveCandidates}, index-aligned with it (the same length, the same
 * order). The tier's own rung is scored by the tier's `(model, variant, effort)`, any other rung by its
 * `(model, variant)` only. OpenCode v2 only: on v1 or with the host unset every entry is `undefined`, as is the entry
 * of a rung the built-in table does not cover. An unknown tier yields `[]`. Never throws.
 */
export function resolveCandidateScores(tierName: string, cfg: RouterConfig): readonly (number | undefined)[] {
  const tier = activeTierOf(tierName, cfg);
  if (tier === undefined) return NO_SCORES;
  const listed = ladderEntries(tierName, tier);
  if (listed === undefined) return Object.freeze([tierCapabilityScore(tier)]);
  const ownKey = rungKey(tier.model, tier.variant);
  return Object.freeze(
    listed.map((c) => {
      const model = c.model ?? tier.model;
      return rungKey(model, c.variant) === ownKey ? tierCapabilityScore(tier) : rungCapabilityScore(model, c.variant);
    }),
  );
}
/**
 * The extra lines of the bare `/router` status view: the marker
 * `router: engine=<mode> build=<version>+<sha7>` (the engine is the one
 * *applied* on `host`, so always `static` on v1) followed by one
 * `router: config notice: …` line per notice of the config last loaded for `dir`
 * (QA-1.1-10). Passing `logger` makes the once-per-process v1 notice go through
 * the plugin logger.
 */
export function routerStatusLines(
  cfg: RouterConfig,
  host: RouterHost,
  logger?: Pick<PluginLogger, "warn">,
  dir?: string,
): string[] {
  return [
    formatRouterLine(resolveRouting(cfg, host, logger).engine),
    ...pluginAgentLines(cfg),
    ...getConfigNotices(dir).map((notice) => `router: config notice: ${notice.message}`),
  ];
}

/**
 * The `/router` "Plugin agents" listing (#81): one line per agent of the
 * `agents` block. Empty without the block, so `/router` output is unchanged.
 */
export function pluginAgentLines(cfg: RouterConfig): string[] {
  const agents = cfg.agents;
  if (agents === undefined) return [];
  const names = Object.keys(agents);
  if (names.length === 0) return [];
  const preset = resolveActiveTiers(cfg);
  return [
    "router: Plugin agents:",
    ...names.map((name) => {
      const agent = agents[name];
      const tier = preset !== undefined && Object.hasOwn(preset, agent.tier) ? preset[agent.tier] : undefined;
      const policy = agent.readOnly === true ? "read-only" : "custom permission";
      const model = tier === undefined ? "?" : `${tier.model}${tier.variant ? `#${tier.variant}` : ""}`;
      return `router:   ${name} → ${agent.tier} (${model}), ${policy}`;
    }),
  ];
}
