/**
 * src/router/health.ts — opt-in endpoint health preflight (v2 only).
 *
 * Before a tier subagent is dispatched, the router may probe the tier model's
 * provider `/models` endpoint (OpenAI-compatible). If the tier is down (the
 * endpoint is unreachable or the model id is absent), the dispatch keeps its
 * agent and carries the model of the next tier up that is not down, in the
 * preset's tier order (`healthLadder`). Results are TTL-cached so the probe
 * adds no perceptible latency and a pod that flaps is re-checked within one
 * TTL window. No network/SDK beyond a single `fetch`; the live provider list
 * and clock are injected so the resolver is unit-testable.
 */
import { resolveActiveTiers, type Preset, type RouterConfig } from "./config";
import { presetTierOrder } from "./roles";

export type TierHealth = "up" | "down" | "unknown";

/** One provider's endpoint as the host reports it (`Provider.options`). */
export interface ProviderEndpoint {
  providerId: string;
  baseURL?: string;
  apiKey?: string;
}

export interface HealthResolverDeps {
  cfg: RouterConfig;
  /** The host's provider list, mapped to endpoints. A throw is treated as "none". */
  listProviders: () => Promise<ProviderEndpoint[]>;
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injectable clock (ms). Defaults to `Date.now`. */
  now?: () => number;
  /** Receives one line per escalation/decision, secret-free. */
  log?: (message: string) => void;
}

interface ProbeResult {
  reachable: boolean;
  /** Set when a response was received (any status). */
  httpStatus?: number;
  /** The endpoint answered with a redirect, which the probe does not follow. */
  redirected?: boolean;
  /** Model ids from an OpenAI-compatible `{ data: [{ id }] }` body; absent when the body has no `data` array or a malformed one. */
  modelIds?: Set<string>;
}

/** Split a `provider/model` ref. Returns the bare string as the model when unprefixed. */
export function splitModelRef(model: string): { providerId: string; modelId: string } {
  const i = model.indexOf("/");
  return i < 0 ? { providerId: "", modelId: model } : { providerId: model.slice(0, i), modelId: model.slice(i + 1) };
}

/** A dispatch ref without its `#variant` (`provider/model`, the id form the endpoint lists). */
export function stripVariant(model: string): string {
  const hash = model.lastIndexOf("#");
  return hash > 0 ? model.slice(0, hash) : model;
}

/**
 * The model ref a resume or a fresh dispatch carries when its tier escalated: the escalated tier's first candidate as
 * `provider/model[#variant]` (`""`/`"default"` variants say nothing, as in the dispatch refs).
 */
export function resumeModelRef(
  candidates: readonly { readonly model: string; readonly variant?: string }[],
): string | undefined {
  const first = candidates[0];
  if (first === undefined) return undefined;
  const variant = first.variant;
  return variant === undefined || variant === "" || variant === "default" ? first.model : `${first.model}#${variant}`;
}

export interface HealthResolver {
  /** Health of a tier's primary model: "down" on a refused/timeout probe, a non-2xx response outside auth/rate-limit 401/403/429 and redirects (which are "unknown"; a redirect is never followed), or a model id absent from the listed `data` (an empty list included); a 2xx without a model list (no JSON, no `data` array, a non-empty `data` without a string `id`) is "unknown". Concurrent probes for one model coalesce into a single fetch. */
  tierHealth(model: string): Promise<TierHealth>;
  /**
   * Whether a dispatch on `tier` carrying `model` (a dispatch ref, `provider/model[#variant]`) lands on a dead endpoint: never
   * for a `probe: false` tier; otherwise the TTL-cached {@link tierHealth} of the model WITHOUT its `#variant` is "down"
   * ("unknown" is not down).
   */
  modelDown(tier: string, model: string): Promise<boolean>;
  /**
   * The tier to dispatch on, starting at `requested` and escalating up `ladder`
   * while a tier's primary candidate is down. A tier with `probe: false` is
   * treated as always-up and stops the walk. Returns the requested tier when
   * every probed tier is down (the dispatch is left to fail naturally).
   */
  resolveTier(requested: string, ladder: readonly string[], candidatesOf: (tier: string) => readonly string[]): Promise<{ tier: string; changed: boolean }>;
}

export function createHealthResolver(deps: HealthResolverDeps): HealthResolver {
  const ttlMs = deps.cfg.healthCheck?.ttlMs ?? 45_000;
  const timeoutMs = deps.cfg.healthCheck?.timeoutMs ?? 1_500;
  const doFetch = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});

  // Provider list is cached alongside health so a dispatch does at most one
  // host call + one probe per TTL window.
  let providerCache: { at: number; endpoints: ProviderEndpoint[] } | undefined;
  const healthCache = new Map<string, { at: number; status: TierHealth }>();
  // In-flight probes keyed by model so concurrent callers share one fetch.
  const inFlight = new Map<string, Promise<TierHealth>>();

  async function endpoints(): Promise<ProviderEndpoint[]> {
    if (providerCache && now() - providerCache.at < ttlMs) return providerCache.endpoints;
    let eps: ProviderEndpoint[] = [];
    try {
      eps = await deps.listProviders();
    } catch (error) {
      log(`[router] health: provider list failed (${String(error)}); treating endpoints as unknown`);
    }
    providerCache = { at: now(), endpoints: eps };
    return eps;
  }

  async function probe(baseURL: string, apiKey: string | undefined): Promise<ProbeResult> {
    const url = `${baseURL.replace(/\/+$/, "")}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // The abort timer must not keep the process alive on its own.
    if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
    try {
      const headers: Record<string, string> = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      // `redirect: "manual"`: the probe never contacts the redirect target, so the Authorization header never follows it.
      const res = await doFetch(url, { method: "GET", headers, signal: controller.signal, redirect: "manual" });
      // A redirect (a 3xx, or the opaque redirect a spec runtime returns under "manual") says nothing about health.
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) return { reachable: true, redirected: true };
      if (!res.ok) return { reachable: true, httpStatus: res.status };
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return { reachable: true, httpStatus: res.status };
      }
      const data = (body as { data?: unknown } | null)?.data;
      // No `data` array: there is no model list to miss the id from (unknown, not an empty list).
      if (!Array.isArray(data)) return { reachable: true, httpStatus: res.status };
      const ids = new Set<string>();
      for (const m of data) {
        const id = (m as { id?: unknown } | null)?.id;
        if (typeof id === "string") ids.add(id);
      }
      // A non-empty list without a single string `id` is malformed, not a list that lacks the model (unknown). An empty
      // `data` stays a list: the endpoint serves no model, so the id is absent.
      if (data.length > 0 && ids.size === 0) return { reachable: true, httpStatus: res.status };
      return { reachable: true, httpStatus: res.status, modelIds: ids };
    } catch (error) {
      return { reachable: false };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Endpoint lookup + probe + classification; the unit concurrent callers dedupe onto. */
  async function probeAndCache(model: string): Promise<TierHealth> {
    const { providerId, modelId } = splitModelRef(model);
    const ep = (await endpoints()).find((p) => p.providerId === providerId);
    // No baseURL (e.g. a host-managed remote provider) ⇒ unknown, treated as up.
    if (!ep || !ep.baseURL) return "unknown";
    const result = await probe(ep.baseURL, ep.apiKey);
    let status: TierHealth;
    if (!result.reachable) status = "down"; // connection failure or timeout ⇒ gone
    // Auth (401/403), rate-limit (429) and a redirect mean busy, misconfigured or moved, not gone ⇒
    // "unknown" (resolveTier escalates only on "down"). Other non-2xx stays down:
    // RunPod and similar proxies answer 404 for every path when the pod is stopped.
    else if (result.redirected === true) status = "unknown";
    else if (result.httpStatus === 401 || result.httpStatus === 403 || result.httpStatus === 429) status = "unknown";
    else if (result.httpStatus !== undefined && (result.httpStatus < 200 || result.httpStatus >= 300)) status = "down";
    // A 2xx without a model list (no `data` array, or a body that is not JSON) cannot say the id is absent ⇒ "unknown".
    else if (result.modelIds === undefined) status = "unknown";
    else if (!result.modelIds.has(modelId)) status = "down";
    else status = "up";
    healthCache.set(model, { at: now(), status });
    return status;
  }

  async function tierHealth(model: string): Promise<TierHealth> {
    const cached = healthCache.get(model);
    if (cached && now() - cached.at < ttlMs) return cached.status;
    const pending = inFlight.get(model);
    if (pending) return pending; // a probe is already running ⇒ share it
    const task = probeAndCache(model);
    inFlight.set(model, task);
    try {
      return await task;
    } finally {
      inFlight.delete(model);
    }
  }

  async function resolveTier(
    requested: string,
    ladder: readonly string[],
    candidatesOf: (tier: string) => readonly string[],
  ): Promise<{ tier: string; changed: boolean }> {
    const start = ladder.indexOf(requested);
    const order = start < 0 ? [requested, ...ladder] : [...ladder.slice(start)];
    for (const tier of order) {
      if (deps.cfg.healthCheck?.probe?.[tier] === false) {
        return { tier, changed: tier !== requested }; // never probed ⇒ always-up floor
      }
      const primary = candidatesOf(tier)[0];
      if (!primary) return { tier, changed: tier !== requested };
      const health = await tierHealth(primary);
      if (health !== "down") {
        if (tier !== requested) log(`[router] health: @${requested} endpoint down; escalating to @${tier}`);
        return { tier, changed: tier !== requested };
      }
    }
    return { tier: requested, changed: false }; // everything probed is down; let it fail naturally
  }

  async function modelDown(tier: string, model: string): Promise<boolean> {
    if (deps.cfg.healthCheck?.probe?.[tier] === false) return false; // never probed ⇒ never down
    // The endpoint lists bare ids: `model#high` would read as an absent id.
    return (await tierHealth(stripVariant(model))) === "down";
  }

  return { tierHealth, resolveTier, modelDown };
}

/**
 * The ladder the preflight walks (dispatch and grader alike): the tiers of the active preset, resolved by `resolveActiveTiers`
 * (the case-insensitive `resolvePresetName` the candidates use, as role ranges do), in `presetTierOrder` (weakest first: by
 * `costRatio` when every tier has one, else as listed; on OpenCode v2 the tiers with a capability score are re-sorted by it
 * among the slots they occupy, never against the `fast`/`medium`/`heavy` names), without a tier an override removed (`null`). A preset that lists
 * `heavy` before `fast` with those costs still escalates upward.
 */
export function healthLadder(cfg: RouterConfig): string[] {
  const tiers = resolveActiveTiers(cfg);
  const live: Preset = {};
  for (const name of Object.keys(tiers)) if (tiers[name] != null) live[name] = tiers[name];
  return presetTierOrder(live);
}

/** The resolver for a config: `undefined` while `healthCheck` is off. */
export type HealthResolverSource = (cfg: RouterConfig) => HealthResolver | undefined;

/**
 * One resolver source per activation (#319 item 2): every caller handed the same source shares one resolver, so one TTL cache
 * and one in-flight dedup. While `healthCheck` is off it returns `undefined` and lists, probes and builds nothing. A config
 * whose `healthCheck` block differs from the one the resolver was built with (a reload changing `probe`, `ttlMs`,
 * `timeoutMs`) gets a new resolver, and the old cache goes with the old one.
 */
export function createHealthResolverSource(deps: Omit<HealthResolverDeps, "cfg">): HealthResolverSource {
  let built: { key: string; resolver: HealthResolver } | undefined;
  return (cfg) => {
    if (cfg.healthCheck?.enabled !== true) return undefined;
    const key = JSON.stringify(cfg.healthCheck);
    if (built === undefined || built.key !== key) built = { key, resolver: createHealthResolver({ ...deps, cfg }) };
    return built.resolver;
  };
}
