import { describe, it, expect, vi } from "vitest";
import * as health from "../../src/router/health";
import { createHealthResolver, resumeModelRef, splitModelRef, type ProviderEndpoint } from "../../src/router/health";
import type { RouterConfig } from "../../src/router/config";

/** Minimal cfg with the healthCheck block under test. */
function cfgWith(healthCheck: RouterConfig["healthCheck"]): RouterConfig {
  return { healthCheck } as unknown as RouterConfig;
}

/** A fetch stub returning a JSON body with the given model ids, or throwing. */
function fetchWith(ids: string[] | "error"): typeof fetch {
  return (async () => {
    if (ids === "error") throw new Error("ECONNREFUSED");
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: ids.map((id) => ({ id })) }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

/** A fetch stub answering with the given HTTP status (non-2xx bodies are not parsed). */
function fetchWithStatus(status: number): typeof fetch {
  return (async () => ({ ok: false, status, json: async () => ({}) }) as unknown as Response) as unknown as typeof fetch;
}

const endpoints: ProviderEndpoint[] = [
  { providerId: "pod", baseURL: "http://pod.local/v1", apiKey: "k" },
  { providerId: "remote" }, // no baseURL ⇒ unknown
];

function resolver(
  healthCheck: RouterConfig["healthCheck"],
  ids: string[] | "error",
  now?: () => number,
) {
  return createHealthResolver({
    cfg: cfgWith(healthCheck),
    listProviders: async () => endpoints,
    fetchImpl: fetchWith(ids),
    now,
  });
}

describe("splitModelRef", () => {
  it("splits provider/model", () => {
    expect(splitModelRef("pod/Groot-19B")).toEqual({ providerId: "pod", modelId: "Groot-19B" });
  });
  it("treats an unprefixed ref as a bare model", () => {
    expect(splitModelRef("Groot-19B")).toEqual({ providerId: "", modelId: "Groot-19B" });
  });
});

describe("createHealthResolver — tierHealth", () => {
  it("is up when the model id is present", async () => {
    const r = resolver({ enabled: true }, ["Groot-19B", "other"]);
    expect(await r.tierHealth("pod/Groot-19B")).toBe("up");
  });

  it("is down when the endpoint refuses the connection", async () => {
    const r = resolver({ enabled: true }, "error");
    expect(await r.tierHealth("pod/Groot-19B")).toBe("down");
  });

  it("is down when the model id is absent from the catalog", async () => {
    const r = resolver({ enabled: true }, ["other"]);
    expect(await r.tierHealth("pod/Groot-19B")).toBe("down");
  });

  it("is down on a non-2xx response (a stopped pod proxy answers 404 for every path)", async () => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: (async () => ({ ok: false, status: 404, json: async () => ({}) }) as unknown as Response) as unknown as typeof fetch,
    });
    expect(await r.tierHealth("pod/Groot-19B")).toBe("down");
  });

  it("is unknown (treated up) when the provider has no baseURL", async () => {
    const r = resolver({ enabled: true }, ["Groot-19B"]);
    expect(await r.tierHealth("remote/anything")).toBe("unknown");
  });

  it.each([401, 403, 429])("is unknown on HTTP %i (auth/rate-limit means busy or misconfigured, not gone)", async (status) => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: fetchWithStatus(status),
    });
    expect(await r.tierHealth("pod/Groot-19B")).toBe("unknown");
  });

  it.each([
    ["no data key", { object: "list" }],
    ["data not an array", { data: { id: "Groot-19B" } }],
    ["a null body", null],
  ])("is unknown, not down, on a 200 whose body has no `data` array (%s): there is no model list to miss the id from", async (_label, body) => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: (async () => ({ ok: true, status: 200, json: async () => body }) as unknown as Response) as unknown as typeof fetch,
    });
    expect(await r.tierHealth("pod/Groot-19B")).toBe("unknown");
  });

  it("is unknown on a 200 whose body is not JSON: there is no model list to read", async () => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        json: async () => { throw new SyntaxError("Unexpected token '<'"); },
      }) as unknown as Response) as unknown as typeof fetch,
    });
    expect(await r.tierHealth("pod/Groot-19B")).toBe("unknown");
  });

  it("is unknown on a 200 whose non-empty `data` has no string `id`: a malformed list, not one that lacks the model", async () => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ name: "Groot-19B" }, { id: 7 }, null] }),
      }) as unknown as Response) as unknown as typeof fetch,
    });
    expect(await r.tierHealth("pod/Groot-19B")).toBe("unknown");
  });

  it("stays down on a 200 with an empty `data` list: the endpoint serves no model, so not this one", async () => {
    const r = resolver({ enabled: true }, []);
    expect(await r.tierHealth("pod/Groot-19B")).toBe("down");
  });

  it.each([404, 503])("stays down on HTTP %i (the auth/rate-limit exception does not swallow other non-2xx)", async (status) => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: fetchWithStatus(status),
    });
    expect(await r.tierHealth("pod/Groot-19B")).toBe("down");
  });
});

describe("createHealthResolver — resolveTier escalation", () => {
  const ladder = ["fast", "medium", "heavy"];
  const candidates: Record<string, string[]> = {
    fast: ["pod/groot"],
    medium: ["pod/qwen"],
    heavy: ["remote/deepseek"],
  };
  const candidatesOf = (tier: string) => candidates[tier] ?? [];

  it("keeps the requested tier when it is up", async () => {
    const r = resolver({ enabled: true }, ["groot", "qwen", "deepseek"]);
    expect(await r.resolveTier("fast", ladder, candidatesOf)).toEqual({ tier: "fast", changed: false });
  });

  it.each([401, 403, 429])("keeps the requested tier on HTTP %i (unknown, not down)", async (status) => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: fetchWithStatus(status),
    });
    expect(await r.resolveTier("fast", ladder, candidatesOf)).toEqual({ tier: "fast", changed: false });
  });

  it("keeps the requested tier on a 200 whose body has no `data` array (unknown, not down)", async () => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ object: "list" }) }) as unknown as Response) as unknown as typeof fetch,
    });
    expect(await r.resolveTier("fast", ladder, candidatesOf)).toEqual({ tier: "fast", changed: false });
  });

  it("escalates fast→heavy when fast and medium are down and heavy is a probe:false floor", async () => {
    // pod endpoints down (model absent), remote has no baseURL ⇒ unknown/up.
    const r = resolver({ enabled: true, probe: { heavy: false } }, ["nope"]);
    expect(await r.resolveTier("fast", ladder, candidatesOf)).toEqual({ tier: "heavy", changed: true });
  });

  it("stops at a probe:false tier without probing it", async () => {
    const r = resolver({ enabled: true, probe: { medium: false } }, "error");
    // fast down (error), medium probe:false ⇒ treated up, stop there.
    expect(await r.resolveTier("fast", ladder, candidatesOf)).toEqual({ tier: "medium", changed: true });
  });

  it("keeps the requested tier when every probed tier is down", async () => {
    const r = resolver({ enabled: true }, "error");
    // all three on the pod ⇒ all down ⇒ keep fast, let it fail naturally.
    const allPod = (tier: string) => [tier === "heavy" ? "pod/deepseek" : candidates[tier][0]];
    expect(await r.resolveTier("fast", ladder, allPod)).toEqual({ tier: "fast", changed: false });
  });
});

describe("createHealthResolver — probe hardening and the branches without a test (#319, smaller items)", () => {
  const ladder = ["fast", "medium", "heavy"];

  /**
   * An endpoint whose `/models` redirects, as fetch answers it per `redirect` mode: `manual` returns the redirect response itself
   * (`shape`: a real 3xx, or the spec's opaque redirect), `error` rejects, and `follow` (the default) answers with what the
   * `Location` target lists, reached with the Authorization header.
   */
  function redirecting(shape: { status: number; type: string }) {
    return vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if (init?.redirect === "error") throw new TypeError("fetch failed: unexpected redirect");
      if (init?.redirect === "manual") {
        return { ok: false, status: shape.status, type: shape.type, json: async () => ({}) } as unknown as Response;
      }
      return { ok: true, status: 200, type: "basic", json: async () => ({ data: [{ id: "Groot-19B" }] }) } as unknown as Response;
    });
  }

  it.each([
    ["301", { status: 301, type: "basic" }],
    ["302", { status: 302, type: "basic" }],
    ["307", { status: 307, type: "basic" }],
    ["308", { status: 308, type: "basic" }],
    ["an opaque redirect (status 0)", { status: 0, type: "opaqueredirect" }],
  ])("never follows a redirect (%s): one request with `redirect: \"manual\"`, nothing to the target, and the health is unknown", async (_label, shape) => {
    const fetchImpl = redirecting(shape);
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(await r.tierHealth("pod/Groot-19B")).toBe("unknown");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith("http://pod.local/v1/models", expect.objectContaining({ redirect: "manual" }));
  });

  it("does not escalate a tier whose endpoint redirects: a redirect is unknown, as 401/403/429 are", async () => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: redirecting({ status: 308, type: "basic" }) as unknown as typeof fetch,
    });
    const candidatesOf = (tier: string) => ({ fast: ["pod/groot"], medium: ["pod/qwen"], heavy: ["remote/deepseek"] })[tier] ?? [];
    expect(await r.resolveTier("fast", ladder, candidatesOf)).toEqual({ tier: "fast", changed: false });
  });

  it("a provider listing that throws gives no endpoint: unknown, never down, so nothing escalates and nothing is probed", async () => {
    const fetchImpl = vi.fn(fetchWith(["nope"]));
    const log = vi.fn();
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => { throw new Error("host unavailable"); },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      log,
    });
    expect(await r.tierHealth("pod/groot")).toBe("unknown");
    expect(await r.resolveTier("fast", ladder, (tier) => ({ fast: ["pod/groot"], medium: ["pod/qwen"] })[tier] ?? [])).toEqual({ tier: "fast", changed: false });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("provider list failed"));
  });

  it("pins current behaviour, not a requirement: a requested tier off the ladder is probed first, then the walk restarts from the bottom of the ladder", async () => {
    // `mini` (off the ladder) is down; the walk goes on at the ladder's first tier, `fast`, which is up.
    const r = resolver({ enabled: true }, ["groot"]);
    const candidatesOf = (tier: string) => ({ mini: ["pod/mini"], fast: ["pod/groot"], medium: ["pod/qwen"], heavy: ["remote/deepseek"] })[tier] ?? [];
    expect(await r.resolveTier("mini", ladder, candidatesOf)).toEqual({ tier: "fast", changed: true });
  });
});

describe("createHealthResolver — modelDown (the model a routed dispatch carries)", () => {
  it("probes the model without its #variant: a listed model is not down whatever variant the dispatch names", async () => {
    const r = resolver({ enabled: true }, ["Groot-19B"]);
    expect(await r.modelDown("fast", "pod/Groot-19B#high")).toBe(false);
  });

  it("is down when the model, its variant stripped, is absent from the list", async () => {
    const r = resolver({ enabled: true }, ["Groot-19B"]);
    expect(await r.modelDown("heavy", "pod/llama-70b#high")).toBe(true);
  });

  it("is never down on a `probe: false` tier, and probes nothing for it", async () => {
    const fetchImpl = vi.fn(fetchWith("error"));
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true, probe: { heavy: false } }),
      listProviders: async () => endpoints,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(await r.modelDown("heavy", "pod/Groot-19B")).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([401, 429])("is not down when the probe is unknown (HTTP %i)", async (status) => {
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: fetchWithStatus(status),
    });
    expect(await r.modelDown("heavy", "pod/Groot-19B#high")).toBe(false);
  });

  it("is not down on a provider without a baseURL (unknown)", async () => {
    const r = resolver({ enabled: true }, "error");
    expect(await r.modelDown("heavy", "remote/deepseek#high")).toBe(false);
  });

  it("answers from the probe resolveTier already cached, the variant stripped: no second fetch", async () => {
    const fetchImpl = vi.fn(fetchWith(["nope"]));
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await r.resolveTier("fast", ["fast", "medium", "heavy"], (tier) => ({ fast: ["pod/groot"], medium: ["pod/qwen"], heavy: ["remote/deepseek"] })[tier] ?? []);
    const probes = fetchImpl.mock.calls.length;
    expect(await r.modelDown("medium", "pod/qwen#high")).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(probes);
  });
});

describe("createHealthResolver — TTL cache", () => {
  it("re-probes only after the TTL elapses", async () => {
    let calls = 0;
    let t = 1_000;
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true, ttlMs: 10_000 }),
      listProviders: async () => endpoints,
      fetchImpl: (async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "groot" }] }) } as unknown as Response;
      }) as unknown as typeof fetch,
      now: () => t,
    });
    expect(await r.tierHealth("pod/groot")).toBe("up");
    expect(await r.tierHealth("pod/groot")).toBe("up");
    expect(calls).toBe(1); // cached within TTL
    t += 10_001;
    expect(await r.tierHealth("pod/groot")).toBe("up");
    expect(calls).toBe(2); // re-probed after TTL
  });
});

describe("createHealthResolver — concurrent probes", () => {
  it("coalesces parallel tierHealth calls for one model into a single fetch", async () => {
    let calls = 0;
    const r = createHealthResolver({
      cfg: cfgWith({ enabled: true }),
      listProviders: async () => endpoints,
      fetchImpl: (async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "groot" }] }) } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    const results = await Promise.all([r.tierHealth("pod/groot"), r.tierHealth("pod/groot"), r.tierHealth("pod/groot")]);
    expect(results).toEqual(["up", "up", "up"]);
    expect(calls).toBe(1); // three callers raced one probe
    expect(await r.tierHealth("pod/groot")).toBe("up");
    expect(calls).toBe(1); // TTL caching still in force afterwards
  });
});
describe("createHealthResolverSource — one resolver per activation, rebuilt when healthCheck changes (#319 item 2)", () => {
  const ladder = ["fast", "medium", "heavy"];
  const candidatesOf = (tier: string) => ({ fast: ["pod/groot"], medium: ["pod/qwen"], heavy: ["remote/deepseek"] })[tier] ?? [];
  const sourceWith = (fetchImpl: typeof fetch, listProviders = vi.fn(async () => endpoints)) => ({
    listProviders,
    source: health.createHealthResolverSource({ listProviders, fetchImpl }),
  });

  it("is inert while healthCheck is off: no resolver, no listing, no probe", async () => {
    const fetchImpl = vi.fn(fetchWith(["groot"]));
    const { source, listProviders } = sourceWith(fetchImpl as unknown as typeof fetch);
    expect(source(cfgWith(undefined))).toBeUndefined();
    expect(source(cfgWith({ enabled: false, probe: { fast: false } }))).toBeUndefined();
    expect(listProviders).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("hands every caller the same resolver for one healthCheck value: one listing and one probe serve them all", async () => {
    const fetchImpl = vi.fn(fetchWith(["nope"]));
    const { source, listProviders } = sourceWith(fetchImpl as unknown as typeof fetch);
    const first = source(cfgWith({ enabled: true }))!;
    const second = source(cfgWith({ enabled: true }))!;
    expect(second).toBe(first);
    expect(await first.tierHealth("pod/groot")).toBe("down");
    expect(await second.tierHealth("pod/groot")).toBe("down");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(listProviders).toHaveBeenCalledTimes(1);
  });

  it("rebuilds the resolver when a reload changes healthCheck: a tier turned `probe: false` is honoured by the next call", async () => {
    const fetchImpl = vi.fn(fetchWith(["nope"]));
    const { source } = sourceWith(fetchImpl as unknown as typeof fetch);
    expect(await source(cfgWith({ enabled: true }))!.resolveTier("fast", ladder, candidatesOf)).toEqual({ tier: "heavy", changed: true });
    const reloaded = source(cfgWith({ enabled: true, probe: { fast: false } }))!;
    expect(await reloaded.resolveTier("fast", ladder, candidatesOf)).toEqual({ tier: "fast", changed: false });
  });
});

describe("healthLadder — the tiers the preflight walks, in the preset's tier order (#319)", () => {
  const presetCfg = (preset: Record<string, unknown>) => ({ activePreset: "p", presets: { p: preset } }) as unknown as RouterConfig;

  it("orders the tiers cheapest first by costRatio, whatever order the preset lists them in", () => {
    expect(health.healthLadder(presetCfg({
      medium: { model: "pod/qwen", costRatio: 3 },
      heavy: { model: "remote/deepseek", costRatio: 9 },
      fast: { model: "pod/groot", costRatio: 1 },
    }))).toEqual(["fast", "medium", "heavy"]);
  });

  it("leaves out a tier an override removed (null), and still orders the rest by cost", () => {
    expect(health.healthLadder(presetCfg({
      heavy: { model: "remote/deepseek", costRatio: 9 },
      mini: null,
      fast: { model: "pod/groot", costRatio: 1 },
    }))).toEqual(["fast", "heavy"]);
  });

  it("resolves the active preset as the candidates do: an activePreset that differs from its key only by case is that preset", () => {
    const cfg = {
      activePreset: "LOCAL",
      presets: {
        other: { heavy: { model: "remote/deepseek", costRatio: 1 }, fast: { model: "pod/groot", costRatio: 2 } },
        local: {
          medium: { model: "pod/qwen", costRatio: 3 },
          fast: { model: "pod/groot", costRatio: 1 },
          heavy: { model: "remote/deepseek", costRatio: 9 },
        },
      },
    } as unknown as RouterConfig;
    expect(health.healthLadder(cfg)).toEqual(["fast", "medium", "heavy"]);
  });

  it("keeps the listing order when a tier has no costRatio (presetTierOrder's own fallback)", () => {
    expect(health.healthLadder(presetCfg({
      heavy: { model: "remote/deepseek", costRatio: 9 },
      fast: { model: "pod/groot" },
    }))).toEqual(["heavy", "fast"]);
  });
});

describe("resumeModelRef", () => {
  it("carries the escalated tier's first candidate, with a variant only when it says one", () => {
    expect(resumeModelRef([{ model: "custom-gpu/groot-19b" }])).toBe("custom-gpu/groot-19b");
    expect(resumeModelRef([{ model: "opencode-go/deepseek-v4.1-flash", variant: "high" }])).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(resumeModelRef([{ model: "a/b", variant: "default" }, { model: "c/d" }])).toBe("a/b");
  });

  it("says nothing for a tier with no candidate", () => {
    expect(resumeModelRef([])).toBeUndefined();
  });
});
