/**
 * Phase 2.4 (M8): the cost doctor — findings, the `/router` section and the throttled notice.
 *
 * The findings tests run `runAdvisor` over configs built from the shipped `tiers.json` and hand-made host catalogs and
 * agent lists (pure, no host). Nothing here touches the real user directories: HOME and the temp directory are
 * redirected by the test setup, and every state directory is a fresh temp directory.
 */
import { spawnSync } from "node:child_process";
import { supportsPlainNodeTypeScript } from "../helpers/node-typescript";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ModelRouterPlugin from "../../src/index";
import { PLAN_HELP_LINES } from "../../src/commands/output";
import * as platformModule from "../../src/executor/platform";
import type { RouterPluginInput } from "../../src/compat/child-session";
import { invalidateConfigCache, loadConfig, overridePath, resolveRolesRouting, routerStatusLines, setConfigBuildHost, validateConfig } from "../../src/router/config";
import { locationOutsideWorkRoots } from "../../src/router/work-roots";
import { DECISIONS_FILE, acquireOutcomes, createPersister, createSideLogs, makeKey, nodePersistDeps } from "../../src/routing/outcomes";
import type { DecisionRow, DispatchTimingRow, OrchestratorTurnRow } from "../../src/routing/outcomes";
import { readLastCheckpoint } from "../../src/routing/commands/stats";
import { recordRoleOrphan, resetRoleOrphansForTests } from "../../src/routing/roles/orphans";
import { advisorSettings, createAdvisorNotifier, noticeFiles } from "../../src/routing/advisor";
import type { AdvisorFs, AdvisorNotifierDeps, AdvisorSettings } from "../../src/routing/advisor";
import type { RouterConfig, TierConfig } from "../../src/router/config";
import { buildEscalatePolicy } from "../../src/escalate/ladder";
import { withLegacyPresets } from "../helpers/legacy-presets";

// A pass-through spy on the persister factory the plugin's advisor gatherer reads the decision log with (3.4 wiring tests).
vi.mock("../../src/routing/outcomes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/routing/outcomes")>();
  return { ...actual, createPersister: vi.fn(actual.createPersister) };
});
import {
  CAPABILITY_EVIDENCE_MIN_GAP,
  CAPABILITY_EVIDENCE_MIN_SAMPLES,
  CAPABILITY_EVIDENCE_MIN_Z,
  HOST_SMALL_MODEL_FAMILIES,
  catalogFromProviders,
  cheapestTitleModel,
  formatFindings,
  formatNotice,
  hostConfigFromAgents,
  hostSmallModel,
  noticeWorthy,
  runAdvisor,
  twoProportionZ,
} from "../../src/routing/advisor";
import type { AdvisorCatalogModel, AdvisorExtras, Finding, FindingId, HostConfigView } from "../../src/routing/advisor";
import type { CapabilityStatsRow } from "../../src/routing/outcomes";

const here = dirname(fileURLToPath(import.meta.url));
const shipped: Record<string, unknown> = JSON.parse(readFileSync(join(here, "../../tiers.json"), "utf-8"));

const SONNET = "anthropic/claude-sonnet-5-5";
const OPUS = "anthropic/claude-opus-5-5";
/** The bundled `anthropic` medium and heavy models; the built-in cost and capability tables cover the 5.5 ones above, not these. */
const BUNDLED_SONNET = "anthropic/claude-sonnet-5-6";
const BUNDLED_OPUS = "anthropic/claude-opus-5-6";

interface CfgOver {
  readonly preset?: string;
  readonly presets?: Record<string, Record<string, Partial<TierConfig>>>;
  /** `undefined` = no routing block at all. */
  readonly routing?: Record<string, unknown>;
  readonly escalate?: Record<string, unknown>;
  /** 2.5.0 presets put back as a user override would (2.6.0 dropped them from the bundled file). */
  readonly legacy?: ReadonlyArray<"hybrid-2" | "fable-effort" | "anthropic">;
}

function cfgOf(over: CfgOver = {}): RouterConfig {
  const raw = withLegacyPresets(structuredClone(shipped) as { presets: Record<string, unknown> } & Record<string, unknown>, over.legacy ?? []) as Record<string, unknown>;
  const presets = raw.presets as Record<string, Record<string, unknown>>;
  for (const [name, preset] of Object.entries(over.presets ?? {})) {
    presets[name] = Object.fromEntries(
      Object.entries(preset).map(([tier, config]) => [tier, { description: "test tier", whenToUse: ["testing"], ...config }]),
    );
  }
  raw.activePreset = over.preset ?? "anthropic";
  if (over.routing !== undefined) raw.routing = over.routing;
  if (over.escalate !== undefined) {
    const enforcement = raw.enforcement as Record<string, unknown>;
    enforcement.escalate = { ...(enforcement.escalate as Record<string, unknown>), ...over.escalate };
  }
  return validateConfig(raw);
}

const OWNER: Record<string, Partial<TierConfig>> = {
  fast: { model: SONNET, variant: "low", costRatio: 1 },
  medium: { model: SONNET, variant: "medium", costRatio: 5 },
  heavy: { model: OPUS, variant: "xhigh", costRatio: 20 },
};

function model(ref: string, over: Partial<AdvisorCatalogModel> = {}): AdvisorCatalogModel {
  const [providerID, ...rest] = ref.split("/");
  return {
    providerID: providerID!,
    id: rest.join("/"),
    enabled: true,
    status: "active",
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
    cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }],
    limit: { context: 1_000_000, output: 64_000 },
    ...over,
  };
}

// The bundled `anthropic` preset's fast tier. No `family` and the helper's default (Sonnet) price, so the title-model
// findings — the host's own pick (`hostSmallModel`) and "a cheaper title-eligible model" — are unaffected by its presence.
const HAIKU = "anthropic/claude-haiku-5-5";
const CATALOG: AdvisorCatalogModel[] = [
  model(SONNET),
  model(OPUS, { cost: [{ input: 15, output: 75, cache: { read: 1.5, write: 18 } }] }),
  model(HAIKU, { variants: ["none", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })) }),
  model(BUNDLED_SONNET),
  model(BUNDLED_OPUS, { cost: [{ input: 15, output: 75, cache: { read: 1.5, write: 18 } }] }),
];

const noHost: HostConfigView = { agents: [] };
const hostWith = (...agents: Array<Record<string, unknown>>): HostConfigView => hostConfigFromAgents(agents);
/** An anthropic session (priced Sonnet) whose title agent has no model; with CATALOG_CHEAP the host finds no small model for it. */
const TITLE_HOST = hostConfigFromAgents(
  [
    { id: "title", mode: "primary", hidden: true },
    { id: "summary", mode: "primary", hidden: true },
    // the router's own tier agents are there, as on a host the plugin is registered in (a missing one is a finding that notifies: QA-2.4-R2-7)
    ...["fast", "medium", "heavy"].map((id) => ({ id, mode: "subagent" })),
  ],
  { providerID: "anthropic", modelID: "claude-sonnet-5-5" },
);
const CHEAP = model("x/cheap", { cost: [{ input: 1, output: 1, cache: { read: 0, write: 0 } }] });
const CATALOG_CHEAP: AdvisorCatalogModel[] = [...CATALOG, CHEAP];

function ids(findings: readonly Finding[]): FindingId[] {
  return findings.map((f) => f.id);
}
function find(findings: readonly Finding[], id: FindingId, subject?: string): Finding | undefined {
  return findings.find((f) => f.id === id && (subject === undefined || f.subject === subject));
}

// ---------------------------------------------------------------------------
// The title model and the cheapest-model suggestion (F4, A2)
// ---------------------------------------------------------------------------

describe("cost doctor: the title model (QA-2.4-1, QA-2.4-2, QA-2.4-11)", () => {
  const cheap = model("opencode-go/deepseek-v4.1-flash", { cost: [{ input: 0.15, output: 0.6, cache: { read: 0, write: 0 } }] });
  const haiku = model("anthropic/claude-haiku-4-5", { family: "claude-haiku", cost: [{ input: 1, output: 5, cache: { read: 0.1, write: 1.25 } }] });
  /** An anthropic session on a priced Sonnet; the title agent has no model of its own. */
  const host = (primary: { providerID: string; modelID: string | null } | null = { providerID: "anthropic", modelID: "claude-sonnet-5-5" }): HostConfigView =>
    hostConfigFromAgents([{ id: "title", mode: "primary", hidden: true }, { id: "summary", mode: "primary", hidden: true }], primary);
  const doctor = (catalog: AdvisorCatalogModel[], hostView: HostConfigView | null = host()) => runAdvisor(cfgOf({ routing: {} }), hostView, catalog);

  it("does NOT fire when the host's own pick finds a small model of the session's provider (a claude-haiku for an anthropic session)", () => {
    expect(find(doctor([...CATALOG, haiku, cheap]), "title-model-unset")).toBeUndefined();
    // …for each family the host looks for, in any order of the catalog
    for (const family of HOST_SMALL_MODEL_FAMILIES) {
      const small = model("anthropic/some-small", { family });
      expect(hostSmallModel([...CATALOG, small], "anthropic")?.family).toBe(family);
      expect(find(doctor([...CATALOG, small, cheap]), "title-model-unset")).toBeUndefined();
    }
  });

  it("the host's pick is by family order and by provider, and only among eligible models (enabled, active, text in and out)", () => {
    const luna = model("anthropic/lunar", { family: "gpt-luna" });
    const flash = model("anthropic/flashy", { family: "gemini-flash" });
    expect(hostSmallModel([flash, haiku, luna], "anthropic")?.id).toBe("lunar"); // gpt-luna first
    expect(hostSmallModel([haiku, flash], "anthropic")?.id).toBe("flashy"); // gemini-flash before claude-haiku
    expect(hostSmallModel([model("openai/claude-haiku-x", { family: "claude-haiku" })], "anthropic")).toBeNull(); // another provider's
    for (const broken of [
      { ...haiku, enabled: false },
      { ...haiku, status: "beta" },
      { ...haiku, status: "deprecated" },
      { ...haiku, capabilities: { tools: true, input: ["image"], output: ["text"] } },
      { ...haiku, capabilities: { tools: true, input: ["text"], output: ["image"] } },
      { ...haiku, capabilities: null },
    ]) {
      expect(hostSmallModel([broken], "anthropic"), JSON.stringify(broken.status ?? broken.capabilities)).toBeNull();
    }
    expect(hostSmallModel([model("anthropic/plain", { family: "something-else" })], "anthropic")).toBeNull();
  });

  it("fires when the host would find no small model for the session's provider, with the cheapest eligible priced model and the right target", () => {
    const findings = doctor([...CATALOG, cheap]);
    const title = find(findings, "title-model-unset", "title");
    expect(title?.severity).toBe("saving");
    expect(title?.target).toBe("host"); // QA-2.4-2: this fix is for opencode.json, not the router overrides
    expect(title?.snippet).toBe(JSON.stringify({ agents: { title: { model: "opencode-go/deepseek-v4.1-flash" } } }));
    expect(title?.snippetV1).toBe(`${JSON.stringify({ agent: { title: { model: "opencode-go/deepseek-v4.1-flash" } } })} or ${JSON.stringify({ small_model: "opencode-go/deepseek-v4.1-flash" })}`);
    expect(title?.message).toContain("finds no small model of anthropic");
    expect(title?.message).toContain("gpt-luna, gemini-flash-lite, gemini-flash, claude-haiku");
    expect(title?.message).toContain("anthropic/claude-sonnet-5-5"); // what is paid today: the session's own model
    expect(title?.message).toContain("subscription provider"); // D6: opencode-go prices are relative weights
    expect(title?.message).not.toContain("most expensive model in the session"); // the old, wrong claim
  });

  it("never reports a summary model: the host has no consumer of one", () => {
    expect(ids(doctor([...CATALOG, cheap])).filter((id) => String(id).includes("summary"))).toEqual([]);
    expect(find(doctor([...CATALOG, cheap]), "title-model-unset", "summary")).toBeUndefined();
  });

  it("stays silent when the title agent has a model, is not listed, or the session's provider or the catalog is unknown", () => {
    const set = hostConfigFromAgents([{ id: "title", mode: "primary", hidden: true, model: { providerID: "openai", id: "gpt-6-luna", variant: "low" } }], { providerID: "anthropic", modelID: "claude-sonnet-5-5" });
    expect(find(doctor([...CATALOG, cheap], set), "title-model-unset")).toBeUndefined();
    expect(find(doctor([...CATALOG, cheap], hostConfigFromAgents([], { providerID: "anthropic", modelID: "x" })), "title-model-unset")).toBeUndefined();
    expect(find(doctor([...CATALOG, cheap], host(null)), "title-model-unset")).toBeUndefined(); // the pick cannot be predicted
    expect(find(runAdvisor(cfgOf({ routing: {} }), host(), null), "title-model-unset")).toBeUndefined();
    expect(find(doctor([...CATALOG, cheap], null), "title-model-unset")).toBeUndefined();
  });

  it("claims no saving when the session's own model is already the cheapest, or when nothing priced can be suggested", () => {
    const cheapSession = [model(SONNET, { cost: [{ input: 0.1, output: 0.1, cache: { read: 0, write: 0 } }] }), model(OPUS), cheap];
    expect(find(doctor(cheapSession), "title-model-unset")).toBeUndefined();
    expect(find(doctor([model("x/unpriced", { cost: [] }), ...CATALOG.map((m) => ({ ...m, cost: [] }))]), "title-model-unset")).toBeUndefined();
  });

  it("suggests with the host's test (enabled, active, text in and out), not with tool support; skips disabled, beta, text-less and unpriced models", () => {
    const noTools = model("x/no-tools", { capabilities: { tools: false, input: ["text"], output: ["text"] }, cost: [{ input: 0.2, output: 0.2, cache: { read: 0, write: 0 } }] });
    expect(cheapestTitleModel([...CATALOG, noTools, cheap])?.ref).toBe("x/no-tools"); // tools are not needed for a title
    const ineligible = [
      model("x/disabled", { enabled: false, cost: [{ input: 0.01, output: 0.01, cache: { read: 0, write: 0 } }] }),
      model("x/enabled-unset", { enabled: undefined as unknown as boolean, cost: [{ input: 0.01, output: 0.01, cache: { read: 0, write: 0 } }] }),
      model("x/beta", { status: "beta", cost: [{ input: 0.01, output: 0.01, cache: { read: 0, write: 0 } }] }),
      model("x/old", { status: "deprecated", cost: [{ input: 0.01, output: 0.01, cache: { read: 0, write: 0 } }] }),
      model("x/image-out", { capabilities: { tools: true, input: ["text"], output: ["image"] }, cost: [{ input: 0.01, output: 0.01, cache: { read: 0, write: 0 } }] }),
      model("x/no-capabilities", { capabilities: null, cost: [{ input: 0.01, output: 0.01, cache: { read: 0, write: 0 } }] }),
      model("x/unpriced", { cost: [] }),
      model("x/zero", { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }),
    ];
    expect(cheapestTitleModel([...ineligible, ...CATALOG, cheap])?.ref).toBe("opencode-go/deepseek-v4.1-flash");
    expect(cheapestTitleModel(ineligible)).toBeNull();
  });

  it("never suggests a model that is not in the catalog it was given (randomised catalogs), and never when the host already has a small model", () => {
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const families = [...HOST_SMALL_MODEL_FAMILIES, "other"];
    for (let round = 0; round < 300; round += 1) {
      const catalog = Array.from({ length: 1 + Math.floor(next() * 8) }, (_, n) =>
        model(`p${Math.floor(next() * 3)}/m${n}`, {
          family: families[Math.floor(next() * families.length)]!,
          enabled: next() > 0.3,
          status: next() > 0.8 ? "deprecated" : next() > 0.8 ? "beta" : "active",
          capabilities: next() > 0.4 ? { tools: next() > 0.3, input: next() > 0.2 ? ["text"] : ["image"], output: next() > 0.2 ? ["text"] : ["image"] } : null,
          cost: next() > 0.3 ? [{ input: Math.floor(next() * 20) / 4, output: Math.floor(next() * 40) / 4, cache: { read: 0, write: 0 } }] : [],
        }),
      );
      const providerID = `p${Math.floor(next() * 3)}`;
      const finding = find(runAdvisor(cfgOf({ routing: {} }), hostConfigFromAgents([{ id: "title", mode: "primary", hidden: true }], { providerID, modelID: null }), catalog), "title-model-unset");
      if (finding === undefined) continue;
      expect(hostSmallModel(catalog, providerID)).toBeNull(); // fires only when the host would find nothing
      const ref = (JSON.parse(finding.snippet ?? "null") as { agents: { title: { model: string } } }).agents.title.model;
      const entry = catalog.find((m) => `${m.providerID}/${m.id}` === ref);
      expect(entry).toBeDefined();
      expect(entry?.enabled).toBe(true);
      expect(entry?.status).toBe("active");
      expect(entry?.capabilities?.input?.some((i) => i.startsWith("text"))).toBe(true);
      expect(entry?.capabilities?.output?.some((o) => o.startsWith("text"))).toBe(true);
    }
  });
});
// ---------------------------------------------------------------------------
// Ladder against the catalog (QA-1.1-9)
// ---------------------------------------------------------------------------

describe("cost doctor: ladder rungs against the catalog", () => {
  const owner = (over: CfgOver = {}): RouterConfig => cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: {}, ...over });

  it("a catalog that matches the ladder yields no catalog finding", () => {
    const findings = runAdvisor(owner(), noHost, CATALOG);
    expect(ids(findings).filter((id) => ["model-not-in-catalog", "no-tool-support", "variant-not-offered", "effort-not-offered"].includes(id))).toEqual([]);
  });

  it("model-not-in-catalog fires for a missing, disabled or deprecated model and clears when it is there", () => {
    expect(find(runAdvisor(owner(), noHost, [CATALOG[0]!]), "model-not-in-catalog", "heavy")).toBeDefined();
    expect(find(runAdvisor(owner(), noHost, [CATALOG[0]!, { ...CATALOG[1]!, enabled: false }]), "model-not-in-catalog", "heavy")?.message).toContain("not enabled or deprecated");
    expect(find(runAdvisor(owner(), noHost, CATALOG), "model-not-in-catalog")).toBeUndefined();
  });

  it("no-tool-support fires for a rung whose model has no tool calls", () => {
    const findings = runAdvisor(owner(), noHost, [CATALOG[0]!, { ...CATALOG[1]!, capabilities: { tools: false } }]);
    expect(find(findings, "no-tool-support", "heavy")?.severity).toBe("warning");
  });

  it("variant-not-offered fires for a variant the model lacks (and for a candidate rung's variant), never for an omitted one", () => {
    const lacking = runAdvisor(owner(), noHost, [model(SONNET, { variants: [{ id: "high" }] }), CATALOG[1]!]);
    expect(find(lacking, "variant-not-offered", "fast")?.message).toContain("only high");
    expect(find(lacking, "variant-not-offered", "medium")).toBeDefined();
    const withCandidate = cfgOf({
      preset: "tst",
      presets: { tst: { ...OWNER, medium: { ...OWNER.medium!, candidates: [{ variant: "medium", costRatio: 5 }, { variant: "turbo", costRatio: 8 }] } } },
      routing: {},
    });
    expect(find(runAdvisor(withCandidate, noHost, CATALOG), "variant-not-offered", "medium")?.message).toContain("turbo");
    const bare = cfgOf({ preset: "tst", presets: { tst: { fast: { model: SONNET, costRatio: 1 }, medium: { model: SONNET, costRatio: 5 }, heavy: OWNER.heavy! } }, routing: {} });
    expect(find(runAdvisor(bare, noHost, [model(SONNET, { variants: [] }), CATALOG[1]!]), "variant-not-offered")).toBeUndefined();
  });

  it("effort-not-offered is informational and fires only when the catalog lists variants without that effort", () => {
    const efforts = cfgOf({ preset: "tst", presets: { tst: { fast: { model: SONNET, effort: "low", costRatio: 1 }, medium: OWNER.medium!, heavy: OWNER.heavy! } }, routing: {} });
    expect(find(runAdvisor(efforts, noHost, CATALOG), "effort-not-offered")).toBeUndefined();
    const narrow = runAdvisor(efforts, noHost, [model(SONNET, { variants: [{ id: "high" }, { id: "max" }] }), CATALOG[1]!]);
    expect(find(narrow, "effort-not-offered", "fast")?.severity).toBe("info");
  });

  it("every catalog check stays silent when the catalog is unknown or empty", () => {
    for (const catalog of [null, []] as const) {
      const findings = runAdvisor(owner(), noHost, catalog);
      expect(ids(findings).filter((id) => ["model-not-in-catalog", "no-tool-support", "variant-not-offered", "unpriced-model"].includes(id))).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Variant ladders (1.5 handoffs, A20, F5)
// ---------------------------------------------------------------------------

describe("cost doctor: variant ladders", () => {
  it("variant-effort fires for every bundled-preset tier that sets variant and effort (QA-2.3-13) and matches the runner's own policy", () => {
    const cfg = cfgOf({ preset: "anthropic", routing: {} });
    const findings = runAdvisor(cfg, noHost, CATALOG);
    const flagged = findings.filter((f) => f.id === "variant-effort").map((f) => f.subject).sort();
    const policy = buildEscalatePolicy(cfg, { host: "v2", variantSteps: "auto", catalog: (m) => CATALOG.find((c) => `${c.providerID}/${c.id}` === m) ?? null });
    const effortTiers = Object.entries(policy.variants?.perTier ?? {}).filter(([, info]) => info.effortConfigured === true).map(([name]) => name).sort();
    expect(flagged.length).toBeGreaterThan(0);
    expect(flagged).toEqual(effortTiers); // the advisor and the ladder agree on which tiers lose their variant steps
    const medium = find(findings, "variant-effort", "medium");
    expect(medium?.severity).toBe("warning");
    expect(medium?.message).toContain("candidates");
    expect(medium?.message).toContain("Drop the effort");
    const snippet = JSON.parse(medium?.snippet ?? "null") as { presets: Record<string, Record<string, { candidates: Array<{ variant: string; costRatio?: number }> }>> };
    const candidates = snippet.presets.anthropic!.medium!.candidates;
    expect(candidates[0]).toEqual({ variant: "high", costRatio: 5 }); // the tier's own rung first (bundled medium = Sonnet 5.6 high) (a list without it is ignored)
    expect(candidates.slice(1).map((c) => c.variant)).toEqual(["xhigh", "max"]);
  });

  it("clears without effort on the tier, and does not fire without a routing block (variant steps are then off)", () => {
    const noEffort = cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: {} });
    expect(find(runAdvisor(noEffort, noHost, CATALOG), "variant-effort")).toBeUndefined();
    const withoutRouting = cfgOf({ preset: "anthropic" });
    expect(find(runAdvisor(withoutRouting, noHost, CATALOG), "variant-effort")).toBeUndefined();
    const explicitNone = cfgOf({ preset: "anthropic", routing: {}, escalate: { variantSteps: "none" } });
    expect(find(runAdvisor(explicitNone, noHost, CATALOG), "variant-effort")).toBeUndefined();
  });

  it("reports rejected candidates, candidates on another model and tiers covered by a variant ladder", () => {
    const cfg = cfgOf({
      preset: "tst",
      presets: {
        tst: {
          fast: { model: SONNET, variant: "low", costRatio: 1, candidates: [{ variant: "low", costRatio: 1 }, { variant: "turbo", costRatio: 2 }, { model: OPUS, variant: "high", costRatio: 9 }] },
          medium: OWNER.medium!,
          heavy: OWNER.heavy!,
        },
      },
      routing: {},
    });
    const findings = runAdvisor(cfg, noHost, CATALOG);
    expect(find(findings, "rejected-candidates", "fast")?.message).toContain("turbo");
    expect(find(findings, "foreign-candidates", "fast")?.message).toContain(`${OPUS}#high`);
    // medium's base (sonnet#medium) is covered by what fast's variant ladder reaches: fast has candidates low only, so nothing
    expect(find(findings, "covered-tier", "medium")).toBeUndefined();
    const catalogLadder = runAdvisor(cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: {} }), noHost, CATALOG);
    expect(find(catalogLadder, "covered-tier", "medium")?.message).toContain("#xhigh");
  });

  it("variant-ladder-budget fires when a tier's variant steps reach maxTotalAttempts - 1 and clears with a larger budget", () => {
    const base = cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: {} });
    const fired = find(runAdvisor(base, noHost, CATALOG), "variant-ladder-budget", "fast");
    expect(fired?.severity).toBe("info");
    expect(fired?.message).toContain("low → medium → high → xhigh");
    const roomy = cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: {}, escalate: { maxTotalAttempts: 8 } });
    expect(find(runAdvisor(roomy, noHost, CATALOG), "variant-ladder-budget")).toBeUndefined();
  });

  it("attempts-without-variants fires with variantSteps none and one attempt per tier, and clears otherwise", () => {
    const none = cfgOf({ preset: "tst", presets: { tst: OWNER }, escalate: { variantSteps: "none", maxAttemptsPerTier: 1 } });
    expect(find(runAdvisor(none, noHost, CATALOG), "attempts-without-variants")?.snippet).toBe(JSON.stringify({ enforcement: { escalate: { variantSteps: "auto" } } }));
    // QA-3.1-5 (A33): one attempt per tier does NOT mean "escalate straight away": the ladder re-runs the same rung once first.
    const message = find(runAdvisor(none, noHost, CATALOG), "attempts-without-variants")?.message ?? "";
    expect(message).toContain("re-runs the same rung once in a fresh child, then escalates");
    expect(message).toContain("variant steps would retry a higher variant on the same session");
    expect(message).not.toContain("escalates straight");
    expect(message).toContain("on tiers without effort/thinking/reasoning");
    const twice = cfgOf({ preset: "tst", presets: { tst: OWNER }, escalate: { variantSteps: "none", maxAttemptsPerTier: 2 } });
    expect(find(runAdvisor(twice, noHost, CATALOG), "attempts-without-variants")).toBeUndefined();
    const auto = cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: {} });
    expect(find(runAdvisor(auto, noHost, CATALOG), "attempts-without-variants")).toBeUndefined();
  });

  it("attempts-without-variants is silent when every ladder tier sets effort (the bundled anthropic preset), and fires when one does not (QA-3.1-R2-5)", () => {
    const off = { variantSteps: "none", maxAttemptsPerTier: 1 } as const;
    // anthropic: fast `low`, medium `medium`, heavy `xhigh` effort on every tier: variant steps would change nothing there (A20).
    const anthropic = cfgOf({ escalate: off });
    expect(Object.values(anthropic.presets.anthropic!).every((tier) => tier.effort !== undefined)).toBe(true);
    expect(find(runAdvisor(anthropic, noHost, CATALOG), "attempts-without-variants")).toBeUndefined();
    // hybrid-2 (the 2.5.0 block, defined as a user override since 2.6.0 dropped it): only `fast` has no effort, so variant
    // steps help on that tier and the finding stands.
    const hybrid = cfgOf({ preset: "hybrid-2", legacy: ["hybrid-2"], escalate: off });
    expect(hybrid.presets["hybrid-2"]!.fast!.effort).toBeUndefined();
    expect(find(runAdvisor(hybrid, noHost, CATALOG), "attempts-without-variants")?.message).toContain("on tiers without effort/thinking/reasoning");
    // a custom ladder naming only effort tiers is silent too, and one naming the effort-free tier fires
    const onlyEffort = cfgOf({ preset: "hybrid-2", legacy: ["hybrid-2"], escalate: { ...off, ladder: ["medium", "heavy"] } });
    expect(find(runAdvisor(onlyEffort, noHost, CATALOG), "attempts-without-variants")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Pricing, roles, tier agents, classifier model
// ---------------------------------------------------------------------------

describe("cost doctor: pricing, roles and agents", () => {
  const owner = (over: CfgOver = {}): RouterConfig => cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: {}, ...over });

  it("unpriced-model lists the ladder's unpriced models and clears when they are priced", () => {
    const unpriced = [model(SONNET, { cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] }), model(OPUS, { cost: [] })];
    const finding = find(runAdvisor(owner(), noHost, unpriced), "unpriced-model");
    expect(finding?.severity).toBe("info");
    expect(finding?.subject).toBe(`${SONNET}, ${OPUS}`);
    expect(finding?.message).toContain("costRatio");
    expect(find(runAdvisor(owner(), noHost, CATALOG), "unpriced-model")).toBeUndefined();
  });

  it("subscription-pricing fires when a ladder model's provider is a subscription provider", () => {
    const sub = cfgOf({ preset: "tst", presets: { tst: { ...OWNER, fast: { model: "github-copilot/gpt-6-luna", costRatio: 1 } } }, routing: {} });
    const catalog = [...CATALOG, model("github-copilot/gpt-6-luna")];
    expect(find(runAdvisor(sub, noHost, catalog), "subscription-pricing")?.subject).toBe("github-copilot");
    expect(find(runAdvisor(owner(), noHost, CATALOG), "subscription-pricing")).toBeUndefined();
  });

  it("native-role-unmatched-rung fires for a role agent whose model is no rung, only with a live engine", () => {
    const host = hostWith({ id: "explore", mode: "subagent", hidden: false, model: { providerID: "anthropic", id: "claude-haiku-4-5" } });
    const shadow = owner({ routing: { engine: "shadow" } });
    const finding = find(runAdvisor(shadow, host, CATALOG), "native-role-unmatched-rung", "explore");
    expect(finding?.message).toContain("anthropic/claude-haiku-4-5");
    expect(finding?.message).toContain("tier fast");
    expect(find(runAdvisor(owner({ routing: { engine: "static" } }), host, CATALOG), "native-role-unmatched-rung")).toBeUndefined();
    const matching = hostWith({ id: "explore", mode: "subagent", hidden: false, model: { providerID: "anthropic", id: "claude-sonnet-5-5", variant: "low" } });
    expect(find(runAdvisor(shadow, matching, CATALOG), "native-role-unmatched-rung")).toBeUndefined();
    const noModel = hostWith({ id: "explore", mode: "subagent", hidden: false });
    expect(find(runAdvisor(shadow, noModel, CATALOG), "native-role-unmatched-rung")).toBeUndefined();
  });

  it("tier-agent-unavailable fires for a tier the host does not offer as a subagent, and clears when it does", () => {
    const missing = hostWith({ id: "fast", mode: "subagent", hidden: false }, { id: "medium", mode: "subagent", hidden: false }, { id: "build", mode: "primary", hidden: false });
    const findings = runAdvisor(owner(), missing, CATALOG);
    expect(find(findings, "tier-agent-unavailable", "heavy")?.message).toContain("agent-unavailable");
    expect(find(findings, "tier-agent-unavailable", "fast")).toBeUndefined();
    const hidden = hostWith({ id: "fast", mode: "subagent", hidden: true }, { id: "medium", mode: "subagent", hidden: false }, { id: "heavy", mode: "primary", hidden: false });
    expect(find(runAdvisor(owner(), hidden, CATALOG), "tier-agent-unavailable", "fast")?.message).toContain("hidden");
    expect(find(runAdvisor(owner(), hidden, CATALOG), "tier-agent-unavailable", "heavy")?.message).toContain("primary");
    const all = hostWith(...["fast", "medium", "heavy"].map((id) => ({ id, mode: "subagent", hidden: false })));
    expect(find(runAdvisor(owner(), all, CATALOG), "tier-agent-unavailable")).toBeUndefined();
    expect(find(runAdvisor(owner(), noHost, CATALOG), "tier-agent-unavailable")).toBeUndefined();
  });

  it("classifier-model-missing fires only for the host backend whose model the catalog lacks", () => {
    const missing = owner({ routing: { classifier: { backend: "host", model: "openai/gpt-6-luna#low", timeoutMs: 1000 } } });
    expect(find(runAdvisor(missing, noHost, CATALOG), "classifier-model-missing")?.subject).toBe("openai/gpt-6-luna#low");
    const present = runAdvisor(missing, noHost, [...CATALOG, model("openai/gpt-6-luna")]);
    expect(find(present, "classifier-model-missing")).toBeUndefined();
    const http = owner({ routing: { classifier: { backend: "openai-compatible", model: "ollama/llama3", baseUrl: "http://localhost:11434/v1" } } });
    expect(find(runAdvisor(http, noHost, CATALOG), "classifier-model-missing")).toBeUndefined();
    expect(find(runAdvisor(owner(), noHost, CATALOG), "classifier-model-missing")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Failure policy and rendering
// ---------------------------------------------------------------------------

describe("cost doctor: failure policy and rendering", () => {
  it("a throwing check is logged and skipped, the other checks still run, nothing is thrown", () => {
    const poisoned = model("x/poison", {});
    Object.defineProperty(poisoned, "capabilities", { get: () => { throw new Error("catalog getter exploded"); } });
    const warn = vi.fn();
    const findings = runAdvisor(cfgOf({ routing: {} }), TITLE_HOST, [...CATALOG, poisoned], { warn });
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]![0])).toContain("check title-model failed");
    expect(JSON.stringify(warn.mock.calls[0]![1])).toContain("exploded");
    expect(find(findings, "variant-effort")).toBeDefined(); // a later check still ran
    expect(() => runAdvisor(cfgOf({ routing: {} }), TITLE_HOST, [...CATALOG, poisoned])).not.toThrow(); // and with no logger
  });

  it("findings are sorted warning, saving, info", () => {
    const findings = runAdvisor(cfgOf({ routing: {} }), TITLE_HOST, CATALOG_CHEAP);
    const order = findings.map((f) => f.severity);
    expect(order).toEqual([...order].sort((a, b) => ["warning", "saving", "info"].indexOf(a) - ["warning", "saving", "info"].indexOf(b)));
    expect(new Set(order).size).toBeGreaterThan(1);
  });

  it("formatFindings renders a header, one line per finding and the fix snippet, and says what was skipped", () => {
    const findings = runAdvisor(cfgOf({ routing: {} }), TITLE_HOST, CATALOG_CHEAP);
    const lines = formatFindings(findings);
    expect(lines[0]).toMatch(/^Cost doctor: \d+ findings? \(\d+ warning, \d+ saving, \d+ info\)$/);
    expect(lines.some((l) => l.startsWith("  [saving] title-model-unset (title): "))).toBe(true);
    expect(lines).toContain(`      fix (opencode.json): ${JSON.stringify({ agents: { title: { model: "x/cheap" } } })}`); // a host fix names the host file
    expect(lines.some((l) => l.startsWith("      v1 form (opencode.json): ") && l.includes("small_model"))).toBe(true);
    expect(lines.some((l) => l.startsWith("      fix (opencode-model-router.overrides.jsonc): "))).toBe(true); // a router fix names the overrides file
    expect(formatFindings([])).toEqual(["Cost doctor: no findings."]);
    expect(formatFindings([], { hostKnown: false, catalogKnown: false })[0]).toContain("agent list and model catalog were unavailable");
    expect(formatFindings([], { hostKnown: true, catalogKnown: false })[0]).toContain("model catalog was unavailable");
  });

  it("the notice is one line, mentions /router, and exists only when a warning or a saving does", () => {
    const warning: Finding = { id: "variant-effort", severity: "warning", target: "router", subject: "medium", message: "x".repeat(400), snippet: null, snippetV1: null, bundledTier: false, notify: true };
    const info: Finding = { id: "unpriced-model", severity: "info", target: "router", subject: "", message: "just so you know", snippet: null, snippetV1: null, bundledTier: false, notify: false };
    expect(noticeWorthy([info])).toBe(false);
    expect(formatNotice([info])).toBeNull();
    expect(noticeWorthy([info, warning])).toBe(true);
    const notice = formatNotice([info, warning]);
    expect(notice).not.toBeNull();
    expect(notice).not.toContain("\n");
    expect(notice).toContain("/router");
    expect(notice!.length).toBeLessThan(400);
    expect(notice).toContain("1 finding worth a look (1 warning, 0 saving)");
  });

  it("QA-2.4-16: an agent whose mode is not subagent, primary or all is not judged: mode is null and the agent checks stay silent", () => {
    const view = hostConfigFromAgents([{ id: "fast", mode: "weird", hidden: false }, { id: "medium", hidden: false }, { id: "explore", mode: 7, hidden: false, model: { providerID: "anthropic", id: "claude-haiku-4-5" } }]);
    expect(view.agents.map((a) => a.mode)).toEqual([null, null, null]);
    const cfgTst = cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: { engine: "shadow" } });
    const findings = runAdvisor(cfgTst, view, CATALOG);
    expect(find(findings, "tier-agent-unavailable", "fast")).toBeUndefined(); // unknown mode: not judged
    expect(find(findings, "tier-agent-unavailable", "medium")).toBeUndefined();
    expect(find(findings, "tier-agent-unavailable", "heavy")).toBeDefined(); // genuinely absent from the list
    expect(find(findings, "native-role-unmatched-rung", "explore")).toBeUndefined();
  });

  it("catalogFromProviders reads a config.providers() payload (enabled models with cost and capabilities) and rejects other shapes", () => {
    const payload = {
      providers: [
        { id: "anthropic", models: { "claude-haiku-4-5": { id: "claude-haiku-4-5", status: "active", enabled: true, family: "claude-haiku", capabilities: { tools: true, input: ["text", "image"], output: ["text"] }, cost: [{ input: 1, output: 5, cache: { read: 0, write: 0 } }], variants: [{ id: "high" }] } } },
        { id: "p", models: { keyed: { status: "beta" }, junk: 3 } },
        { name: "no id", models: {} },
      ],
      default: {},
    };
    const catalog = catalogFromProviders(payload);
    expect(catalog?.map((m) => `${m.providerID}/${m.id}`)).toEqual(["anthropic/claude-haiku-4-5", "p/keyed"]);
    expect(catalog?.[0]).toMatchObject({ enabled: true, status: "active", family: "claude-haiku", capabilities: { tools: true, input: ["text", "image"], output: ["text"] } });
    expect(catalog?.[1]).toMatchObject({ status: "beta", capabilities: null });
    expect(hostSmallModel(catalog ?? [], "anthropic")?.id).toBe("claude-haiku-4-5"); // what the adapter hands over is enough for the host's pick
    expect(catalogFromProviders(undefined)).toBeNull();
    expect(catalogFromProviders({ providers: "x" })).toBeNull();
    expect(catalogFromProviders({ providers: [] })).toEqual([]);
  });
  it("hostConfigFromAgents reads id, model reference, mode and hidden, and skips junk", () => {
    const view = hostConfigFromAgents([
      { id: "title", mode: "primary", hidden: true },
      { id: "explore", mode: "subagent", model: { providerID: "anthropic", id: "claude-haiku-4-5", variant: "high" } },
      { mode: "subagent" },
      null,
      "x",
    ]);
    expect(view.agents).toEqual([
      { id: "title", model: null, mode: "primary", hidden: true },
      { id: "explore", model: "anthropic/claude-haiku-4-5#high", mode: "subagent", hidden: false },
    ]);
  });
});

// ---------------------------------------------------------------------------
// /router stats and the checkpoint line (2.4.5, D18)
// ---------------------------------------------------------------------------

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT = join(REPO_ROOT, "scripts", "routing-stats.ts");
const KEY_MEDIUM = makeKey("implement", { origin: "router", id: "medium" }, "anthropic", "claude-sonnet-5-5");
const KEY_EXPLORE = makeKey("search", { origin: "host", id: "explore" }, "anthropic", "claude-haiku-4-5");

function choiceOf(key: string, agent: string, origin: "router" | "host", model: string) {
  return { key: key as DecisionRow["chosen"]["key"], agent, origin, model, variant: "default" };
}

function decisionRow(id: string, ts: string, over: Partial<DecisionRow> = {}): DecisionRow {
  return {
    v: 1,
    kind: "decision",
    ts,
    sessionID: "s1",
    decisionID: id,
    mode: "shadow",
    childSessionID: null,
    facts: { class: "implement", risk: "low", scope: "single", needs: ["edit"], confidence: 0.9, source: "rules" },
    chosen: choiceOf(KEY_MEDIUM, "medium", "router", "anthropic/claude-sonnet-5-5"),
    best: choiceOf(KEY_EXPLORE, "explore", "host", "anthropic/claude-haiku-4-5"),
    switched: true,
    pinned: false,
    unit: "ratio",
    costs: { [KEY_MEDIUM]: 5, [KEY_EXPLORE]: 2 },
    confidence: 0.7,
    reason: "switched: cheaper",
    step: "dispatch",
    resume: false,
    ...over,
  };
}

// Includes plain-node CLI subprocesses and real persisted fixtures.
describe("D18 /router stats and the checkpoint line", { timeout: 60_000 }, () => {
  type Hooks = { "command.execute.before"(input: unknown, output: { parts: Array<{ text: string }> }): Promise<void>; dispose(): Promise<void> };
  let home: string;
  let store: string;
  let savedHome: string | undefined;
  let savedProfile: string | undefined;
  const instances: Hooks[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "router-stats-"));
    store = join(home, "store");
    mkdirSync(store, { recursive: true });
    savedHome = process.env.HOME;
    savedProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    invalidateConfigCache();
  });

  afterEach(async () => {
    for (const hooks of instances.splice(0)) await hooks.dispose();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
    invalidateConfigCache();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  async function plugin(routing: Record<string, unknown> | null, host: "v2" | "v1" = "v2"): Promise<Hooks> {
    mkdirSync(dirname(overridePath()), { recursive: true });
    writeFileSync(overridePath(), JSON.stringify(routing === null ? {} : { routing }));
    invalidateConfigCache();
    const ctx = { directory: home, worktree: home, client: {}, ...(host === "v2" ? { routerHost: "v2" as const } : {}) };
    const hooks = (await ModelRouterPlugin(ctx as unknown as RouterPluginInput)) as unknown as Hooks;
    instances.push(hooks);
    return hooks;
  }

  const ask = async (hooks: Hooks, args: string): Promise<string> => {
    const out = { parts: [] as Array<{ text: string }> };
    await hooks["command.execute.before"]({ command: "router", arguments: args }, out);
    return out.parts[0]?.text ?? "";
  };

  const script = (...args: string[]) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
    return { stdout: result.stdout, stderr: result.stderr, status: result.status };
  };

  function seed(...rows: DecisionRow[]): void {
    writeFileSync(join(store, DECISIONS_FILE), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }

  const ROWS = [
    decisionRow("D0", "2026-10-05T10:00:00.000Z"), // before the window
    decisionRow("D1", "2026-10-06T10:00:00.000Z", { reason: "kept:evidence: the cheapest option needs 5 outcomes", switched: false, trace: { routeLines: { count: 0, conflict: false, edgeOnly: true }, backend: null, argmin: choiceOf(KEY_EXPLORE, "explore", "host", "anthropic/claude-haiku-4-5") } }),
    decisionRow("D2", "2026-10-06T11:00:00.000Z", { resume: true }),
  ];

  // The subprocess needs default TS stripping; module-level stats tests still run on Node 22 before 22.18.
  it.skipIf(!supportsPlainNodeTypeScript())("D18: prints exactly the stdout of scripts/routing-stats.ts for the same store and window", async () => {
    seed(...ROWS);
    const hooks = await plugin({ engine: "shadow", outcomes: { path: store } });
    const since = "2026-10-06T00:00:00Z";
    const reference = script("--dir", store, "--since", since);
    expect(reference.status).toBe(0);
    const text = await ask(hooks, `stats --since ${since}`);
    expect(`${text}\n`).toBe(reference.stdout);
    expect(text).toContain("| Dispatches | 2 |"); // D0 is outside the window
    expect(text).toContain("| Kept for lack of evidence (A27, fresh dispatches) | 1 of 1 fresh routed dispatches |"); // D2 resumes a child (A30): outside the figure
    expect(text).toContain("| Orchestrator resumes (task_id / sessionID; not a ladder step, never switched, outside every routing metric) | 1 of 2 routed dispatches |");
    expect(text).toContain(`| ${KEY_EXPLORE.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")} | 1 |`); // the trace.argmin table (A27, DF3)
    expect(text).toContain("cover trusted classes only"); // QA-2.1-10
    // no window: all three rows; and the JSON form is the script's too
    expect(`${await ask(hooks, "stats")}\n`).toBe(script("--dir", store).stdout);
    expect(`${await ask(hooks, "stats --json")}\n`).toBe(script("--dir", store, "--json").stdout);
  });

  // 1.1.4: the dispatch-duration table and the cache-read share line, from the side logs of the same directory.
  it.skipIf(!supportsPlainNodeTypeScript())("D18: with seeded timing and turn rows both renderers print the same text, and the base output is unchanged", async () => {
    seed(...ROWS);
    const hooks = await plugin({ engine: "shadow", outcomes: { path: store } });
    const since = "2026-10-06T00:00:00Z";
    const without = script("--dir", store, "--since", since).stdout;
    expect(without).not.toContain("Dispatch durations");
    expect(without).not.toContain("cache-read share");
    expect(`${await ask(hooks, `stats --since ${since}`)}\n`).toBe(without);

    const logs = createSideLogs(store, nodePersistDeps({ warn: () => undefined }));
    const timing = (n: number, role: string, durationMs: number, over: Partial<DispatchTimingRow> = {}): DispatchTimingRow => ({
      kind: "dispatch-timing",
      v: 1,
      ts: "2026-10-06T12:00:00.000Z",
      parentSessionID: "s1",
      childSessionID: `c${n}`,
      callID: `call${n}`,
      role,
      class: "implement",
      scope: "single",
      tier: "medium",
      model: "anthropic/claude-sonnet-5-5",
      background: false,
      startedAt: Date.parse("2026-10-06T12:00:00.000Z"),
      endedAt: Date.parse("2026-10-06T12:00:00.000Z") + durationMs,
      durationMs,
      outcome: "succeeded",
      capacity: null,
      ...over,
    });
    const turn = (n: number, ts: string, input: number, cacheRead: number, cacheWrite: number): OrchestratorTurnRow => ({
      kind: "orchestrator-turn",
      v: 1,
      ts,
      sessionID: "s1",
      turn: n,
      steps: 1,
      input,
      cacheRead,
      cacheWrite,
    });
    await logs.appendTimings([
      timing(1, "builder", 10_000),
      timing(2, "builder", 20_000),
      timing(3, "builder", 30_000),
      timing(4, "builder", 90_000, { outcome: "failed" }), // not succeeded: excluded
      timing(5, "builder", 900_000, { capacity: "rate-limit" }), // capacity: excluded
      timing(6, "reviewer", 4_000),
      timing(7, "builder", 500_000, { ts: "2026-10-05T12:00:00.000Z" }), // before the window
    ]);
    await logs.appendTurns([
      turn(1, "2026-10-06T12:00:00.000Z", 100, 900, 0), // 90 %
      turn(2, "2026-10-06T13:00:00.000Z", 500, 500, 0), // 50 %
      turn(3, "2026-10-06T14:00:00.000Z", 0, 0, 0), // zero denominator: excluded
      turn(4, "2026-10-05T14:00:00.000Z", 1, 0, 99), // before the window
    ]);

    const reference = script("--dir", store, "--since", since);
    expect(reference.status).toBe(0);
    const text = await ask(hooks, `stats --since ${since}`);
    expect(`${text}\n`).toBe(reference.stdout);
    expect(reference.stdout.startsWith(without)).toBe(true); // the new rows only append
    expect(text).toContain("### Dispatch durations");
    expect(text).toContain("| builder | 20.0s | 30.0s | 3 |");
    expect(text).toContain("| reviewer | 4.0s | 4.0s | 1 |");
    expect(text).toContain("Orchestrator cache-read share: p50 50.0%, p10 50.0% over 2 turns");
    expect(`${await ask(hooks, "stats --json")}\n`).toBe(script("--dir", store, "--json").stdout);

    // v1 never renders the new sections.
    const v1 = await plugin({ engine: "shadow", outcomes: { path: store } }, "v1");
    const v1Text = await ask(v1, `stats --since ${since}`);
    expect(v1Text).not.toContain("Dispatch durations");
    expect(v1Text).not.toContain("cache-read share");
    expect(`${v1Text}\n`).toBe(without);
  });

  // QA-1.1-12, QA-1.1-13: the --json keys, a window, and the notes of the side logs.
  it.skipIf(!supportsPlainNodeTypeScript())("--json: durations (ms) and cacheShare (0-1) appear only with rows and follow --until; side logs count as outcome data and report skipped lines", async () => {
    seed(ROWS[1]!);
    const bare = JSON.parse(script("--dir", store, "--json").stdout) as Record<string, unknown>;
    expect("durations" in bare).toBe(false);
    expect("cacheShare" in bare).toBe(false);

    const hooks = await plugin({ engine: "shadow", outcomes: { path: store } });
    const logs = createSideLogs(store, nodePersistDeps({ warn: () => undefined }));
    const t = (day: string): number => Date.parse(`2026-10-${day}T12:00:00.000Z`);
    const timing = (n: number, day: string, durationMs: number): DispatchTimingRow => ({
      kind: "dispatch-timing",
      v: 1,
      ts: new Date(t(day)).toISOString(),
      parentSessionID: "s1",
      childSessionID: `c${n}`,
      callID: `call${n}`,
      role: "builder",
      class: "implement",
      scope: "single",
      tier: "medium",
      model: "anthropic/claude-sonnet-5-5",
      background: false,
      startedAt: t(day),
      endedAt: t(day) + durationMs,
      durationMs,
      outcome: "succeeded",
      capacity: null,
    });
    const turn = (n: number, day: string, input: number, cacheRead: number): OrchestratorTurnRow => ({
      kind: "orchestrator-turn",
      v: 1,
      ts: new Date(t(day)).toISOString(),
      sessionID: "s1",
      turn: n,
      steps: 1,
      input,
      cacheRead,
      cacheWrite: 0,
    });
    await logs.appendTimings([timing(1, "06", 10_000), timing(2, "06", 30_000), timing(3, "08", 50_000)]);
    await logs.appendTurns([turn(1, "06", 100, 900), turn(2, "06", 500, 500), turn(3, "08", 0, 100)]);

    const all = JSON.parse(script("--dir", store, "--json").stdout) as { durations?: unknown; cacheShare?: unknown };
    expect(all.durations).toEqual([{ role: "builder", p50: 30_000, p90: 50_000, n: 3 }]); // milliseconds
    expect(all.cacheShare).toEqual({ p50: 0.9, p10: 0.5, turns: 3 }); // shares, 0..1

    const until = "2026-10-07T00:00:00Z";
    const early = JSON.parse(script("--dir", store, "--until", until, "--json").stdout) as { durations?: unknown; cacheShare?: unknown };
    expect(early.durations).toEqual([{ role: "builder", p50: 10_000, p90: 30_000, n: 2 }]);
    expect(early.cacheShare).toEqual({ p50: 0.5, p10: 0.5, turns: 2 });
    expect(JSON.parse(await ask(hooks, `stats --until ${until} --json`))).toEqual(early);

    // a window without rows drops the keys again
    const none = JSON.parse(script("--dir", store, "--until", "2026-10-01", "--json").stdout) as Record<string, unknown>;
    expect("durations" in none).toBe(false);
    expect("cacheShare" in none).toBe(false);

    // side-log notes, like the decision log's
    const fsMod = await import("node:fs");
    fsMod.appendFileSync(join(store, "timings.jsonl"), 'not json\n{"kind":"dispatch-timing","v":2}\n');
    fsMod.appendFileSync(join(store, "turns.jsonl"), "also not json\n");
    const noted = script("--dir", store);
    expect(noted.stderr).toContain("routing-stats: skipped 1 unreadable timing-log line(s)");
    expect(noted.stderr).toContain("routing-stats: skipped 1 timing-log row(s) written by a newer version");
    expect(noted.stderr).toContain("routing-stats: skipped 1 unreadable turn-log line(s)");

    // a directory that holds only side logs is not "no outcome data"
    const sideOnly = join(home, "side-only");
    const onlyLogs = createSideLogs(sideOnly, nodePersistDeps({ warn: () => undefined }));
    await onlyLogs.appendTimings([timing(9, "06", 5_000)]);
    const only = script("--dir", sideOnly);
    expect(only.stderr).not.toContain("no outcome data");
    expect(only.stdout).toContain("### Dispatch durations");
    const nothing = script("--dir", join(home, "nothing-here"));
    expect(nothing.stderr).toContain("no outcome data");
  });

  it("flushes the rows still queued in memory first, so the table is current", async () => {
    seed(ROWS[1]!);
    const hooks = await plugin({ engine: "shadow", outcomes: { path: store } });
    const bundle = acquireOutcomes({ dir: store, tuning: {}, logger: { warn: () => undefined } });
    try {
      await bundle.ready;
      bundle.flusher.enqueue(decisionRow("Q1", "2026-10-06T12:00:00.000Z"));
      expect(bundle.flusher.pendingRows).toBe(1);
      const text = await ask(hooks, "stats");
      expect(text).toContain("| Dispatches | 2 |");
      expect(bundle.flusher.pendingRows).toBe(0);
    } finally {
      await bundle.release();
    }
  });

  it.skipIf(!supportsPlainNodeTypeScript())("static: reads the directory without creating or quarantining anything, and --dir overrides the configured store", async () => {
    seed(ROWS[1]!, ROWS[2]!);
    const before = readdirSync(store).sort();
    const hooks = await plugin({ engine: "static" });
    const text = await ask(hooks, `stats --dir ${store}`);
    expect(text).toContain("| Dispatches | 2 |");
    expect(readdirSync(store).sort()).toEqual(before); // read-only: no outcomes.json, no temp files
    expect(`${text}\n`).toBe(script("--dir", store).stdout);
  });

  it.each(["v1", "v2"] as const)("without a routing block /router stats is the legacy help on %s (D1)", async (host) => {
    const hooks = await plugin(null, host);
    const before = readdirSync(store).sort();
    expect(await ask(hooks, `stats --dir ${store}`)).toBe(await ask(hooks, "help"));
    expect(await ask(hooks, "stats")).not.toContain("/router stats");
    expect(readdirSync(store).sort()).toEqual(before);
  });

  it("a usage error comes back as the script prints it, and an empty store says so", async () => {
    const hooks = await plugin({ engine: "shadow", outcomes: { path: store } });
    const bad = await ask(hooks, "stats --bogus");
    expect(bad).toContain("routing-stats: unknown argument: --bogus");
    expect(bad).toContain("Usage: node scripts/routing-stats.ts");
    const empty = await ask(hooks, "stats");
    expect(empty).toContain("| Dispatches | 0 |");
    expect(empty).toContain(`routing-stats: no outcome data in ${store}`);
    const dir = join(home, "elsewhere");
    expect(await ask(hooks, `stats --dir ${dir}`)).toContain("routing-stats: no outcome data in");
  });

  it("works on a v1 host too (read-only over the configured directory)", async () => {
    seed(ROWS[1]!);
    const hooks = await plugin({ outcomes: { path: store } }, "v1");
    expect(await ask(hooks, "stats")).toContain("| Dispatches | 1 |");
    expect(readdirSync(store)).toEqual([DECISIONS_FILE]);
  });

  it("the help lists /router stats, and the bare /router shows the marker and the last checkpoint", async () => {
    const hooks = await plugin({ engine: "shadow", outcomes: { path: store } });
    const bare = await ask(hooks, "");
    expect(bare).toContain("`/router stats [--since <ISO>]`");
    expect(bare).toMatch(/^router: engine=shadow build=\S+\+\S+$/m);
    expect(bare).toMatch(/^router: last checkpoint=DF\d+$/m);
  });

  it("readLastCheckpoint takes the last `## DF<n>` heading, and is null without a record", () => {
    const root = join(home, "plugin");
    mkdirSync(join(root, "docs", "qa", "cost-aware-routing"), { recursive: true });
    expect(readLastCheckpoint(() => root)).toBeNull();
    writeFileSync(join(root, "docs", "qa", "cost-aware-routing", "dogfood.md"), "# Dogfood\n\n## DF0 — baseline\n\ntext ## DF9 not a heading\n\n## DF1 — after wave 1\n\n### DF7 sub\n\n## DF2 — after phase 2.2\n\n## Summary\n");
    expect(readLastCheckpoint(() => root)).toBe("DF2");
    expect(readLastCheckpoint(() => { throw new Error("no root"); })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The throttled notice (2.4.2; reworked for QA-2.4-5, -6, -7, -8, -10)
// ---------------------------------------------------------------------------

function memoryFs(
  files: Map<string, string> = new Map(),
  options: { failWrites?: boolean; failReads?: boolean } = {},
): AdvisorFs & { files: Map<string, string>; mtimes: Map<string, number>; clock: { now: number } | null } {
  /** File times: set when a file is written through this fs (from `clock`, which `notifier` assigns); a seeded file has none (= long ago). */
  const mtimes = new Map<string, number>();
  const fs: AdvisorFs & { files: Map<string, string>; mtimes: Map<string, number>; clock: { now: number } | null } = {
    files,
    mtimes,
    clock: null,
    async mkdirp() {},
    async readText(path) {
      if (options.failReads === true && path.includes("advisor-notice") && path.endsWith(".json")) throw new Error("disk unreadable");
      return files.get(path) ?? null;
    },
    async writeDurable(path, data) {
      if (options.failWrites === true) throw new Error("disk full");
      files.set(path, data);
      mtimes.set(path, fs.clock?.now ?? 0);
    },
    async appendText(path, data) {
      files.set(path, (files.get(path) ?? "") + data);
    },
    async rename(from, to) {
      const body = files.get(from);
      if (body === undefined) throw Object.assign(new Error(`ENOENT: ${from}`), { code: "ENOENT" }); // exactly one of two racing renames wins
      files.set(to, body);
      mtimes.set(to, mtimes.get(from) ?? 0);
      files.delete(from);
      mtimes.delete(from);
    },
    async unlink(path) {
      files.delete(path);
      mtimes.delete(path);
    },
    async stat(path) {
      const body = files.get(path);
      return body === undefined ? null : { size: body.length, mtimeMs: mtimes.get(path) ?? 0 };
    },
    async readdir() {
      return [];
    },
    // synchronous body: like O_EXCL, exactly one of two racing callers creates the file
    async createExclusive(path, data) {
      if (files.has(path)) return false;
      files.set(path, data);
      mtimes.set(path, fs.clock?.now ?? 0);
      return true;
    },
  };
  return fs;
}
const HOUR = 3_600_000;
const PROJECT = "/work/project";
const STATE_PATH = join("/state", noticeFiles(PROJECT).state);
const LOCK_PATH = join("/state", noticeFiles(PROJECT).lock);
const stateOf = (fs: ReturnType<typeof memoryFs>): Record<string, unknown> => JSON.parse(fs.files.get(STATE_PATH) ?? "null") as Record<string, unknown>;

describe("cost doctor: the throttled notice (context delivery)", () => {
  const settings = (over: Partial<AdvisorSettings> = {}): AdvisorSettings => ({ dir: "/state", project: PROJECT, intervalMs: 24 * HOUR, deliver: "context", ...over });
  /** One finding that notifies: the title agent has no model and the host finds no small model. */
  const withFinding = async () => ({ host: TITLE_HOST, catalog: CATALOG_CHEAP });
  /** The same finding plus a second one (the host has no `fast` agent: an environment finding that notifies), so the set differs. */
  const withTwoFindings = async () => ({
    host: hostConfigFromAgents(
      [
        { id: "title", mode: "primary", hidden: true },
        { id: "summary", mode: "primary", hidden: true },
        { id: "medium", mode: "subagent" },
        { id: "heavy", mode: "subagent" },
      ],
      { providerID: "anthropic", modelID: "claude-sonnet-5-5" },
    ),
    catalog: CATALOG_CHEAP,
  });  const without = async () => ({ host: noHost, catalog: CATALOG });
  /** A ladder whose catalog matches and carries no effort: only informational findings. */
  const QUIET_CFG = () => cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: {} });

  function notifier(fs: ReturnType<typeof memoryFs>, clock: { now: number }, extra: Partial<AdvisorNotifierDeps> = {}) {
    const warn = vi.fn();
    fs.clock = clock; // the file times of what this notifier writes are the test clock's
    const gather = vi.fn(extra.gather ?? withFinding);
    const instance = createAdvisorNotifier({
      settings: () => settings(),
      config: () => cfgOf({ routing: {} }),
      logger: { warn },
      now: () => clock.now,
      fs,
      sleep: async () => undefined,
      ...extra,
      gather,
    });
    return { instance, warn, gather };
  }
  /** One turn: start a check when due, wait for it, and take a pending notice. */
  async function turn(n: ReturnType<typeof notifier>): Promise<string | null> {
    n.instance.poll();
    await n.instance.settled();
    return n.instance.take();
  }

  it.each(["check", "claim"] as const)("dispose waits for an in-flight %s write and its lock release", async (phase) => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const n = notifier(fs, clock);
    if (phase === "claim") {
      n.instance.poll();
      await n.instance.settled();
    }
    let releaseWrite!: () => void;
    let releaseUnlock!: () => void;
    let enteredWrite!: () => void;
    let enteredUnlock!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const unlockGate = new Promise<void>((resolve) => { releaseUnlock = resolve; });
    const writing = new Promise<void>((resolve) => { enteredWrite = resolve; });
    const unlocking = new Promise<void>((resolve) => { enteredUnlock = resolve; });
    const write = fs.writeDurable.bind(fs);
    const unlink = fs.unlink.bind(fs);
    fs.writeDurable = async (path, data) => { enteredWrite(); await writeGate; await write(path, data); };
    fs.unlink = async (path) => {
      if (path === LOCK_PATH) { enteredUnlock(); await unlockGate; }
      await unlink(path);
    };
    const operation = phase === "claim" ? n.instance.take() : (n.instance.poll(), n.instance.settled());
    await writing;
    let done = false;
    const disposed = n.instance.dispose();
    const completed = disposed.then(() => { done = true; });
    try {
      expect(n.instance.dispose()).toBe(disposed);
      await Promise.resolve();
      expect(done).toBe(false);
      expect(fs.files.has(LOCK_PATH)).toBe(true);
      releaseWrite();
      await unlocking;
      expect(done).toBe(false);
      expect(fs.files.has(LOCK_PATH)).toBe(true);
    } finally {
      releaseWrite();
      releaseUnlock();
      await Promise.all([operation, completed]);
    }
    expect(done).toBe(true);
    expect(fs.files.has(LOCK_PATH)).toBe(false);
    const calls = n.gather.mock.calls.length;
    const persisted = [...fs.files.entries()];
    clock.now += 8 * 24 * HOUR;
    n.instance.poll();
    expect(n.instance.maybePending()).toBe(false);
    expect(await n.instance.take()).toBeNull();
    await n.instance.settled();
    expect(n.gather).toHaveBeenCalledTimes(calls);
    expect([...fs.files.entries()]).toEqual(persisted);
  });

  it("fires once: the check runs in the background, the notice is handed over once, and the state records what the user was told", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const n = notifier(fs, clock);
    expect(n.instance.maybePending()).toBe(true); // the persisted state has not been read yet
    n.instance.poll();
    await n.instance.settled();
    expect(n.instance.maybePending()).toBe(true);
    expect(stateOf(fs)).toMatchObject({ version: 3, project: PROJECT, pendingKeys: ["title-model-unset:title"], lastNoticeAt: null });
    const text = await n.instance.take();
    expect(text).toContain("[model-router] Cost doctor:");
    expect(text).toMatch(/\(\d+ warning, \d+ saving\)/);
    expect(await n.instance.take()).toBeNull(); // exactly once
    expect(n.instance.maybePending()).toBe(false);
    expect(stateOf(fs)).toMatchObject({ pendingText: null, pendingKeys: null, noticedKeys: ["title-model-unset:title"], lastNoticeAt: "2026-10-06T12:00:00.000Z", lastRunAt: "2026-10-06T12:00:00.000Z" });
    expect(fs.files.has(LOCK_PATH)).toBe(false); // the lock is always released
    expect(n.gather).toHaveBeenCalledTimes(1);
  });

  it("QA-2.4-5: an unchanged set of findings is not announced again, a changed one is, and an unchanged one is only a weekly reminder", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const n = notifier(fs, clock);
    expect(await turn(n)).not.toBeNull();
    clock.now += 25 * HOUR; // the next check is due, nothing changed
    expect(await turn(n)).toBeNull();
    expect(n.gather).toHaveBeenCalledTimes(2);
    expect(stateOf(fs)).toMatchObject({ lastRunAt: "2026-10-07T13:00:00.000Z", lastNoticeAt: "2026-10-06T12:00:00.000Z" });
    for (let day = 0; day < 4; day += 1) {
      clock.now += 25 * HOUR;
      expect(await turn(n)).toBeNull(); // checked every day, never repeated
    }
    clock.now += 48 * HOUR; // more than 7 days after the notice: a reminder
    expect(await turn(n)).not.toBeNull();
    // a different set of findings is news, even the day after
    const changing = notifier(fs, clock, { gather: withTwoFindings, config: () => cfgOf({ routing: {} }) });
    clock.now += 25 * HOUR;
    const second = await turn(changing);
    expect(second).not.toBeNull(); // the second finding is news
  });

  it("a different notice-worthy set is announced; findings that go away and come back are announced again", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    let which: () => Promise<{ host: HostConfigView | null; catalog: AdvisorCatalogModel[] | null }> = withFinding;
    const n = notifier(fs, clock, { gather: () => which(), config: () => cfgOf({ routing: {} }) });
    expect(await turn(n)).not.toBeNull();
    which = async () => ({ host: TITLE_HOST, catalog: CATALOG }); // no cheaper model any more: the title finding is gone, the effort ones are bundled
    clock.now += 25 * HOUR;
    expect(await turn(n)).toBeNull();
    expect(stateOf(fs)).toMatchObject({ noticedKeys: [] }); // cleared: a return is a change
    which = withFinding;
    clock.now += 25 * HOUR;
    expect(await turn(n)).not.toBeNull();
  });

  it("is throttled across restarts: a new notifier over the same state neither checks nor notices inside the interval", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    expect(await turn(notifier(fs, clock))).not.toBeNull();
    clock.now += 3 * HOUR;
    const restarted = notifier(fs, clock);
    expect(await turn(restarted)).toBeNull();
    expect(restarted.gather).not.toHaveBeenCalled();
  });

  it("QA-2.4-8: a notice a process produced and never delivered is persisted, and the next process delivers it once its own check has confirmed it", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const first = notifier(fs, clock);
    first.instance.poll();
    await first.instance.settled();
    expect(stateOf(fs).pendingText).toContain("Cost doctor"); // produced, not delivered: the process "dies" here
    clock.now += 5 * 60_000;
    const second = notifier(fs, clock);
    expect(second.instance.maybePending()).toBe(true);
    expect(await second.instance.take()).toBeNull(); // the very first turn: read from the file, not confirmed
    expect(second.gather).not.toHaveBeenCalled();
    second.instance.poll(); // the confirming check is not throttled by the interval
    await second.instance.settled();
    expect(second.gather).toHaveBeenCalledTimes(1);
    const text = await second.instance.take();
    expect(text).toContain("Cost doctor");
    expect(stateOf(fs)).toMatchObject({ pendingText: null, noticedKeys: ["title-model-unset:title"] });
    expect(await notifier(fs, clock).instance.take()).toBeNull();
    second.instance.poll();
    await second.instance.settled();
    expect(second.gather).toHaveBeenCalledTimes(1); // and nothing more is asked of the host
  });
  it("QA-2.4-6/10: two processes never both deliver one notice, and never both produce one", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    // both decide at the same time: one pending notice results, delivered once
    const a = notifier(fs, clock);
    const b = notifier(fs, clock);
    a.instance.poll();
    b.instance.poll();
    await Promise.all([a.instance.settled(), b.instance.settled()]);
    const delivered = await Promise.all([a.instance.take(), b.instance.take(), a.instance.take(), b.instance.take()]);
    expect(delivered.filter((text) => text !== null)).toHaveLength(1);
    expect(fs.files.has(LOCK_PATH)).toBe(false);
    // a notice pending in the state: two fresh processes race to take it
    const fs2 = memoryFs();
    const first = notifier(fs2, clock);
    first.instance.poll();
    await first.instance.settled();
    const c = notifier(fs2, clock);
    const d = notifier(fs2, clock);
    c.instance.poll(); // each confirms the notice first
    d.instance.poll();
    await Promise.all([c.instance.settled(), d.instance.settled()]);
    const raced = await Promise.all([c.instance.take(), d.instance.take(), c.instance.take(), d.instance.take()]);
    expect(raced.filter((text) => text !== null)).toHaveLength(1);
    expect(fs2.files.has(LOCK_PATH)).toBe(false);
  });

  it("a fresh lock held by another process makes this one wait (nothing decided, backed off); a stale one is taken over", async () => {
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const busy = memoryFs(new Map([[LOCK_PATH, String(clock.now - 1_000)]]));
    busy.mtimes.set(LOCK_PATH, clock.now - 1_000);
    const n = notifier(busy, clock);
    n.instance.poll();
    await n.instance.settled();
    expect(busy.files.has(STATE_PATH)).toBe(false);
    expect(n.instance.maybePending()).toBe(true); // it will read the state again next time
    n.instance.poll();
    await n.instance.settled();
    expect(n.gather).toHaveBeenCalledTimes(1); // inside the 30 s back-off: no second attempt
    busy.files.delete(LOCK_PATH);
    clock.now += 60_000;
    expect(await turn(n)).not.toBeNull();
    // QA-2.4-R2-4: stale = the FILE is older than the minimum age, whatever the body says (a body that looks fresh, garbage, or nothing)
    for (const body of [String(clock.now), "garbage", ""]) {
      const fs = memoryFs(new Map([[LOCK_PATH, body]]));
      fs.mtimes.set(LOCK_PATH, clock.now - 120_000);
      expect(await turn(notifier(fs, clock)), `body ${JSON.stringify(body)}`).not.toBeNull();
      expect(fs.files.has(LOCK_PATH)).toBe(false);
      expect([...fs.files.keys()].filter((path) => path.includes(".stale-"))).toEqual([]); // the renamed lock is removed
    }
  });

  it("QA-2.4-R2-4: a fresh lock is never taken over, empty or not: its body says nothing about its age", async () => {
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    for (const body of ["", "0", "garbage", String(clock.now - 3_600_000)]) {
      const fs = memoryFs(new Map([[LOCK_PATH, body]]));
      fs.mtimes.set(LOCK_PATH, clock.now - 2_000); // its holder created it two seconds ago and has not written to it yet
      const rename = vi.spyOn(fs, "rename");
      const unlink = vi.spyOn(fs, "unlink");
      const n = notifier(fs, clock);
      n.instance.poll();
      await n.instance.settled();
      expect(fs.files.get(LOCK_PATH), `body ${JSON.stringify(body)}`).toBe(body);
      expect(rename).not.toHaveBeenCalled();
      expect(unlink).not.toHaveBeenCalled();
      expect(fs.files.has(STATE_PATH)).toBe(false); // nothing was decided
    }
  });

  it("QA-2.4-R2-4: of two processes finding the same stale lock only one takes it over (by renaming it), and they never both decide", async () => {
    const fs = memoryFs(new Map([[LOCK_PATH, ""]]));
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    fs.mtimes.set(LOCK_PATH, clock.now - 120_000);
    const rename = vi.spyOn(fs, "rename");
    const a = notifier(fs, clock);
    const b = notifier(fs, clock);
    a.instance.poll();
    b.instance.poll();
    await Promise.all([a.instance.settled(), b.instance.settled()]);
    const taken = await Promise.all([a.instance.take(), b.instance.take(), a.instance.take(), b.instance.take()]);
    expect(taken.filter((text) => text !== null)).toHaveLength(1);
    const graves = rename.mock.calls.filter(([, to]) => String(to).includes(".stale-"));
    expect(graves.length).toBeGreaterThanOrEqual(1);
    expect(new Set(graves.map(([, to]) => String(to))).size).toBe(graves.length); // every takeover has a name of its own
    expect(fs.files.has(LOCK_PATH)).toBe(false);
    expect([...fs.files.keys()].filter((path) => path.includes(".stale-"))).toEqual([]);
  });

  it("QA-2.4-R2-4: a lock that turns out to be live after it was renamed is put back, and this process waits", async () => {
    const fs = memoryFs(new Map([[LOCK_PATH, "held"]]));
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    fs.mtimes.set(LOCK_PATH, clock.now - 120_000);
    const real = fs.stat.bind(fs);
    let looks = 0;
    vi.spyOn(fs, "stat").mockImplementation(async (path) => {
      looks += 1;
      if (path === LOCK_PATH) return { size: 4, mtimeMs: clock.now - 120_000 }; // it looked stale…
      const moved = await real(path);
      return moved === null ? null : { ...moved, mtimeMs: clock.now - 1_000 }; // …but what was moved is a lock someone refreshed since
    });
    const n = notifier(fs, clock);
    n.instance.poll();
    await n.instance.settled();
    expect(looks).toBeGreaterThanOrEqual(2);
    expect(fs.files.get(LOCK_PATH)).toBe("held"); // back where it was
    expect([...fs.files.keys()].filter((path) => path.includes(".stale-"))).toEqual([]);
    expect(fs.files.has(STATE_PATH)).toBe(false);
  });

  it("QA-2.4-R2-5: the state is per project: two projects over one directory keep their own throttle and notice", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const inProject = (project: string) => notifier(fs, clock, { settings: () => settings({ project }) });
    const a = inProject("/work/a");
    const b = inProject("/work/b");
    expect(noticeFiles("/work/a").state).not.toBe(noticeFiles("/work/b").state);
    expect(noticeFiles("/work/a").lock).not.toBe(noticeFiles("/work/b").lock);
    expect(noticeFiles("/work/a")).toEqual(noticeFiles("/work/a"));
    a.instance.poll();
    await a.instance.settled();
    const fileA = join("/state", noticeFiles("/work/a").state);
    const fileB = join("/state", noticeFiles("/work/b").state);
    expect(fs.files.has(fileA)).toBe(true);
    expect(fs.files.has(fileB)).toBe(false);
    // project A's notice, still pending, is never handed to project B; B has nothing throttled and checks for itself
    expect(await b.instance.take()).toBeNull();
    expect(JSON.parse(fs.files.get(fileA)!)).toMatchObject({ project: "/work/a" });
    expect(await turn(b)).toContain("Cost doctor");
    expect(JSON.parse(fs.files.get(fileB)!)).toMatchObject({ project: "/work/b", noticedKeys: ["title-model-unset:title"] });
    expect(await a.instance.take()).toContain("Cost doctor"); // and A still gets its own
  });

  it("QA-2.4-R2-5: a state file that names another project is ignored and rewritten", async () => {
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const foreign = JSON.stringify({ version: 3, project: "/work/elsewhere", lastRunAt: new Date(clock.now).toISOString(), lastNoticeAt: null, noticedKeys: [], pendingText: "someone else's notice", pendingKeys: ["x:y"] });
    const fs = memoryFs(new Map([[STATE_PATH, foreign]]));
    const n = notifier(fs, clock);
    expect(await n.instance.take()).toBeNull();
    const text = await turn(n);
    expect(text).toContain("Cost doctor");
    expect(text).not.toContain("someone else");
    expect(n.warn.mock.calls.some(([m]) => String(m).includes("belongs to another project"))).toBe(true);
    expect(stateOf(fs)).toMatchObject({ project: PROJECT });
  });

  it("QA-2.4-R2-5: a notice left by a previous process is dropped when the findings it was about are no longer current", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const first = notifier(fs, clock);
    first.instance.poll();
    await first.instance.settled();
    expect(stateOf(fs).pendingKeys).toEqual(["title-model-unset:title"]);
    clock.now += 5 * 60_000;
    // the user has fixed what it was about: the check of the next process finds nothing worth a notice
    const second = notifier(fs, clock, { gather: without });
    second.instance.poll();
    await second.instance.settled();
    expect(await second.instance.take()).toBeNull();
    expect(stateOf(fs)).toMatchObject({ pendingText: null, pendingKeys: null, noticedKeys: [] });
    expect(second.instance.maybePending()).toBe(false);
    expect(await notifier(fs, clock).instance.take()).toBeNull(); // and no later process is handed it either
    // a notice about DIFFERENT findings replaces it: the new one is delivered, never the old text
    const fs2 = memoryFs();
    const old = notifier(fs2, clock);
    old.instance.poll();
    await old.instance.settled();
    const oldText = stateOf(fs2).pendingText as string;
    const changed = notifier(fs2, clock, { gather: withTwoFindings });
    changed.instance.poll();
    await changed.instance.settled();
    const text = await changed.instance.take();
    expect(text).not.toBeNull();
    expect(text).not.toBe(oldText);
    expect((stateOf(fs2).noticedKeys as string[]).length).toBeGreaterThan(1);
  });

  it("QA-2.4-R2-6: only a finding not announced yet (or the weekly reminder) notifies; a set that only shrank does not", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    let which: () => Promise<{ host: HostConfigView | null; catalog: AdvisorCatalogModel[] | null }> = withTwoFindings;
    const n = notifier(fs, clock, { gather: () => which() });
    expect(await turn(n)).not.toBeNull();
    const both = stateOf(fs).noticedKeys as string[];
    expect(both.length).toBeGreaterThan(1);
    which = withFinding; // one of the two is fixed: a subset of what the user was told
    clock.now += 25 * HOUR;
    expect(await turn(n)).toBeNull();
    const one = stateOf(fs).noticedKeys as string[];
    expect(one).toEqual(["title-model-unset:title"]);
    expect(stateOf(fs)).toMatchObject({ pendingText: null, pendingKeys: null });
    which = withTwoFindings; // the one that went away is back: news again
    clock.now += 25 * HOUR;
    expect(await turn(n)).not.toBeNull();
    expect(stateOf(fs).noticedKeys).toEqual(both);
    which = withFinding; // shrinks again, and a week after the last notice the reminder is due even though nothing is new
    clock.now += 25 * HOUR;
    expect(await turn(n)).toBeNull();
    clock.now += 8 * 24 * HOUR;
    expect(await turn(n)).not.toBeNull();
    // log mode: the same rule, in memory
    const log = notifier(memoryFs(), clock, { settings: () => settings({ deliver: "log" }), gather: () => which() });
    const logged = (): number => log.warn.mock.calls.filter(([m]) => String(m).startsWith("[model-router] Cost doctor:")).length;
    which = withTwoFindings;
    log.instance.poll();
    await log.instance.settled();
    expect(logged()).toBe(1);
    which = withFinding;
    clock.now += 25 * HOUR;
    log.instance.poll();
    await log.instance.settled();
    expect(logged()).toBe(1); // shrunk: not logged again
    which = withTwoFindings;
    clock.now += 25 * HOUR;
    log.instance.poll();
    await log.instance.settled();
    expect(logged()).toBe(2); // the finding that came back
  });
  it("QA-2.4-10: log mode throttles in memory only, reads and writes no file, logs a changed set and a weekly reminder", async () => {
    const fs = memoryFs();
    const read = vi.spyOn(fs, "readText");
    const write = vi.spyOn(fs, "writeDurable");
    const lock = vi.spyOn(fs, "createExclusive");
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const logged = (n: ReturnType<typeof notifier>): number => n.warn.mock.calls.filter(([m]) => String(m).startsWith("[model-router] Cost doctor:")).length;
    const n = notifier(fs, clock, { settings: () => settings({ deliver: "log" }) });
    n.instance.poll();
    await n.instance.settled();
    expect(logged(n)).toBe(1);
    expect(n.instance.maybePending()).toBe(false);
    expect(await n.instance.take()).toBeNull(); // log mode never hands a notice to the context
    clock.now += 25 * HOUR;
    n.instance.poll();
    await n.instance.settled();
    expect(logged(n)).toBe(1); // unchanged
    clock.now += 8 * 24 * HOUR;
    n.instance.poll();
    await n.instance.settled();
    expect(logged(n)).toBe(2); // weekly reminder
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(fs.files.size).toBe(0);
    const restarted = notifier(fs, clock, { settings: () => settings({ deliver: "log" }) });
    restarted.instance.poll();
    await restarted.instance.settled();
    expect(logged(restarted)).toBe(1); // memory only: a new process says it again
  });

  it("a check with nothing worth a notice persists its time, so it does not run again inside the interval", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    const quiet = notifier(fs, clock, { gather: without, config: QUIET_CFG });
    expect(await turn(quiet)).toBeNull();
    expect(stateOf(fs)).toMatchObject({ lastNoticeAt: null, noticedKeys: [], pendingText: null });
    clock.now += HOUR;
    expect(await turn(quiet)).toBeNull();
    expect(quiet.gather).toHaveBeenCalledTimes(1);
  });

  it("is inert when settings say so: no host call, no read, no write, no lock", async () => {
    const fs = memoryFs();
    const spies = [vi.spyOn(fs, "readText"), vi.spyOn(fs, "writeDurable"), vi.spyOn(fs, "createExclusive")];
    const { instance, gather } = notifier(fs, { now: 0 }, { settings: () => null });
    for (let i = 0; i < 3; i += 1) {
      instance.poll();
      await instance.settled();
      expect(instance.maybePending()).toBe(false);
      expect(await instance.take()).toBeNull();
    }
    expect(gather).not.toHaveBeenCalled();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("a failing host call is logged, never thrown, nothing is written, and the next try waits for the back-off", async () => {
    const fs = memoryFs();
    const clock = { now: Date.parse("2026-10-06T12:00:00Z") };
    let fail = true;
    const n = notifier(fs, clock, { backoffMs: 10 * 60_000, gather: async () => { if (fail) throw new Error("host down"); return withFinding(); } });
    n.instance.poll();
    await n.instance.settled();
    expect(n.warn.mock.calls.some(([m, extra]) => String(m).includes("the check failed") && JSON.stringify(extra).includes("host down"))).toBe(true);
    expect(fs.files.has(STATE_PATH)).toBe(false);
    clock.now += 5 * 60_000;
    n.instance.poll();
    await n.instance.settled();
    expect(n.gather).toHaveBeenCalledTimes(1); // inside the back-off
    fail = false;
    clock.now += 6 * 60_000;
    expect(await turn(n)).not.toBeNull();
    expect(n.gather).toHaveBeenCalledTimes(2);
  });

  it("an unwritable state file is logged and the notice is still delivered (once, in this process)", async () => {
    const fs = memoryFs(new Map(), { failWrites: true });
    const n = notifier(fs, { now: Date.parse("2026-10-06T12:00:00Z") });
    const text = await turn(n);
    expect(text).toContain("Cost doctor");
    expect(await n.instance.take()).toBeNull();
    expect(n.warn.mock.calls.some(([m]) => String(m).includes("could not save the notice state"))).toBe(true);
  });

  it("an unreadable state file is reported and treated as absent; a state of another version is rewritten", async () => {
    for (const content of ["{not json", JSON.stringify({ version: 1, lastRunAt: "2026-10-06T00:00:00Z", lastNoticeAt: null, fingerprint: "" }), JSON.stringify({ version: 2, lastRunAt: "2026-10-06T00:00:00Z", lastNoticeAt: null, noticedFingerprint: null, pendingText: "stale", pendingFingerprint: "x" })]) {
      const fs = memoryFs(new Map([[STATE_PATH, content]]));
      const n = notifier(fs, { now: Date.parse("2026-10-06T12:00:00Z") });
      expect(await turn(n)).not.toBeNull();
      expect(n.warn.mock.calls.some(([m]) => String(m).includes("unreadable or of another version"))).toBe(true);
      expect(stateOf(fs)).toMatchObject({ version: 3, project: PROJECT });
    }
    const failing = memoryFs(new Map(), { failReads: true });
    const n = notifier(failing, { now: Date.parse("2026-10-06T12:00:00Z") });
    expect(await turn(n)).not.toBeNull(); // no coordination possible: it still delivers
    expect(n.warn.mock.calls.some(([m]) => String(m).includes("could not read the notice state"))).toBe(true);
  });

  it("advisorSettings: inactive on v1, without a routing block, with enabled or notify false; delivery follows the engine; the interval has a floor", () => {
    const env = { tmpdir: "/tmp-x", homedir: "/home-x" };
    expect(advisorSettings(cfgOf({ routing: {} }), "v1", env)).toBeNull();
    expect(advisorSettings(cfgOf(), "v2", env)).toBeNull(); // no routing block: today's behaviour, byte for byte
    expect(advisorSettings(cfgOf({ routing: { advisor: { enabled: false } } }), "v2", env)).toBeNull();
    expect(advisorSettings(cfgOf({ routing: { advisor: { notify: false } } }), "v2", env)).toBeNull(); // QA-2.4-5
    expect(advisorSettings(cfgOf({ routing: { engine: "advise", advisor: { notify: true } } }), "v2", env)).not.toBeNull();
    const shadow = advisorSettings(cfgOf({ routing: { engine: "shadow", advisor: { noticeIntervalHours: 2 } } }), "v2", env);
    expect(shadow).toMatchObject({ deliver: "log", intervalMs: 2 * HOUR });
    expect(shadow?.dir).toBe(join("/tmp-x", "opencode-model-router-trajectory"));
    expect(advisorSettings(cfgOf({ routing: { engine: "advise" } }), "v2", env)?.deliver).toBe("context");
    const absolute = process.platform === "win32" ? "C:\\data\\omr" : "/data/omr";
    expect(advisorSettings(cfgOf({ routing: { engine: "enforce", outcomes: { path: absolute } } }), "v2", env)).toMatchObject({ deliver: "context", dir: absolute });
    expect(advisorSettings(cfgOf({ routing: { engine: "static" } }), "v2", env)?.deliver).toBe("log");
    // QA-2.4-7: the validator refuses 0 and 0.5; a config built around it still never checks more often than hourly
    const bypass = (hours: number): RouterConfig => {
      const base = cfgOf({ routing: { engine: "advise" } });
      return { ...base, routing: { ...base.routing, advisor: { enabled: true, noticeIntervalHours: hours } } };
    };
    for (const hours of [0, 0.01, -5, Number.NaN]) {
      expect(advisorSettings(bypass(hours), "v2", env)?.intervalMs, `hours=${hours}`).toBeGreaterThanOrEqual(HOUR);
    }
    expect(advisorSettings(bypass(0), "v2", env)?.intervalMs).toBe(HOUR);
    expect(advisorSettings(bypass(Number.NaN), "v2", env)?.intervalMs).toBe(24 * HOUR);
    expect(() => cfgOf({ routing: { advisor: { noticeIntervalHours: 0 } } })).toThrow(/noticeIntervalHours must be a number >= 1/);
  });
});

describe("cost doctor: effort-variant-mismatch (QA-3.2, O-32-5; QA-3.2-R2-1, R2-8)", () => {
  const SHADOW = { engine: "shadow" } as const;
  const TIERS = { ...OWNER, medium: { model: SONNET, variant: "medium", effort: "xhigh", costRatio: 5 } } as const;
  // variant steps off: `variant-effort` is silent there, so the mismatch is the only thing left to say about the tier
  const mismatched = (): RouterConfig => cfgOf({ preset: "tst", presets: { tst: TIERS }, routing: SHADOW, escalate: { variantSteps: "none" } });
  const warningsOf = (findings: readonly Finding[], subject: string) => findings.filter((f) => f.severity === "warning" && f.subject === subject && (f.id === "variant-effort" || f.id === "effort-variant-mismatch"));

  it("fires for a tier whose effort differs from its variant while variant steps are off, and says the wire runs the effort while keys and stats name the variant", () => {
    const found = find(runAdvisor(mismatched(), noHost, CATALOG), "effort-variant-mismatch", "medium");
    expect(found?.severity).toBe("warning");
    expect(found?.target).toBe("router");
    expect(found?.message).toContain("sets variant medium but effort xhigh");
    expect(found?.message).toContain("the request runs effort xhigh");
    expect(found?.message).toContain("measured on Anthropic Messages"); // R2-8: what was measured, not a general claim
    expect(found?.message).toContain(`${SONNET}#medium`);
    expect(found?.message).toContain("routing:stats");
    expect(JSON.parse(found?.snippet ?? "null")).toEqual({ presets: { tst: { medium: { variant: "xhigh" } } } });
    expect(found?.bundledTier).toBe(false); // the user's own preset: it notifies
    expect(found?.notify).toBe(true);
    // the other tiers (no effort) are not flagged
    expect(runAdvisor(mismatched(), noHost, CATALOG).filter((f) => f.id === "effort-variant-mismatch").map((f) => f.subject)).toEqual(["medium"]);
  });

  it("R2-1: with variant steps on, the same tier gets ONE warning (variant-effort), not two", () => {
    const steps = cfgOf({ preset: "tst", presets: { tst: TIERS }, routing: SHADOW }); // routing block, variantSteps auto
    const findings = runAdvisor(steps, noHost, CATALOG);
    expect(find(findings, "variant-effort", "medium")?.severity).toBe("warning");
    expect(find(findings, "effort-variant-mismatch")).toBeUndefined();
    expect(warningsOf(findings, "medium")).toHaveLength(1);
    // and with them off it is the other way round: still one
    const off = runAdvisor(mismatched(), noHost, CATALOG);
    expect(find(off, "variant-effort", "medium")).toBeUndefined();
    expect(warningsOf(off, "medium")).toHaveLength(1);
    expect(warningsOf(off, "medium")[0]!.id).toBe("effort-variant-mismatch");
  });

  it("is silent when effort and variant agree (the shipped anthropic preset), when only one is set, and while the engine is static", () => {
    const off = { variantSteps: "none" } as const;
    expect(find(runAdvisor(cfgOf({ preset: "anthropic", routing: SHADOW, escalate: off }), noHost, CATALOG), "effort-variant-mismatch")).toBeUndefined();
    expect(find(runAdvisor(cfgOf({ preset: "tst", presets: { tst: OWNER }, routing: SHADOW, escalate: off }), noHost, CATALOG), "effort-variant-mismatch")).toBeUndefined();
    const effortOnly = cfgOf({ preset: "tst", presets: { tst: { ...OWNER, medium: { model: SONNET, effort: "xhigh", costRatio: 5 } } }, routing: SHADOW, escalate: off });
    expect(find(runAdvisor(effortOnly, noHost, CATALOG), "effort-variant-mismatch")).toBeUndefined();
    const stat = cfgOf({ preset: "tst", presets: { tst: TIERS }, routing: { engine: "static" }, escalate: off });
    expect(find(runAdvisor(stat, noHost, CATALOG), "effort-variant-mismatch")).toBeUndefined();
    expect(find(runAdvisor(cfgOf({ preset: "tst", presets: { tst: TIERS }, escalate: off }), noHost, CATALOG), "effort-variant-mismatch")).toBeUndefined(); // no routing block
  });

  it("offers no variant snippet when the catalog does not offer the effort as a variant of the model", () => {
    const narrow = [model(SONNET, { variants: [{ id: "low" }, { id: "medium" }] }), model(OPUS)];
    const found = find(runAdvisor(mismatched(), noHost, narrow), "effort-variant-mismatch", "medium");
    expect(found?.snippet).toBeNull();
    expect(found?.message).not.toContain("(snippet)");
    expect(found?.message).toContain("drop the effort setting");
  });

  it("on a tier the user changed it notifies; an unmodified bundled tier has no mismatch at all", () => {
    const modified = structuredClone(shipped.presets as Record<string, Record<string, Partial<TierConfig>>>).anthropic!;
    const bundled = cfgOf({ preset: "anthropic", routing: SHADOW, escalate: { variantSteps: "none" } });
    expect(runAdvisor(bundled, noHost, CATALOG).filter((f) => f.id === "effort-variant-mismatch")).toEqual([]);
    modified.medium = { ...modified.medium!, effort: "medium" }; // the user's change: now variant high, effort medium
    const changed = runAdvisor(cfgOf({ preset: "anthropic", presets: { anthropic: modified }, routing: SHADOW, escalate: { variantSteps: "none" } }), noHost, CATALOG);
    expect(find(changed, "effort-variant-mismatch", "medium")).toMatchObject({ severity: "warning", notify: true, bundledTier: false });
    expect(formatFindings(changed).some((l) => l.includes("[warning] effort-variant-mismatch (medium)"))).toBe(true);
  });
});
describe("cost doctor: findings on bundled tiers never notify (QA-2.4-5)", () => {
  it("variant-effort on the unmodified bundled anthropic preset is listed (bundledTier) but is not notice-worthy", () => {
    const findings = runAdvisor(cfgOf({ preset: "anthropic", routing: {} }), noHost, CATALOG);
    const effort = findings.filter((f) => f.id === "variant-effort");
    expect(effort.length).toBeGreaterThan(0);
    expect(effort.every((f) => f.bundledTier && !f.notify)).toBe(true);
    expect(noticeWorthy(findings)).toBe(false);
    expect(formatNotice(findings)).toBeNull();
    // still shown in /router, with the reason
    const lines = formatFindings(findings);
    expect(lines.some((l) => l.includes("[warning] variant-effort (medium)") && l.includes("never in a notice"))).toBe(true);
  });

  it("QA-2.4-R2-7: only the findings about a tier's CONFIGURATION are quiet on an unmodified bundled tier; those about the user's environment notify", () => {
    // the host offers none of the bundled models, has no tool support on the one it offers, and no agent of the router's tiers
    const elsewhere = runAdvisor(cfgOf({ preset: "anthropic", routing: {} }), hostWith({ id: "other", mode: "subagent" }), [model("x/other")]);
    for (const id of ["model-not-in-catalog", "tier-agent-unavailable"] as const) {
      const found = elsewhere.filter((f) => f.id === id);
      expect(found.length, id).toBeGreaterThan(0);
      expect(found.every((f) => !f.bundledTier && f.notify), id).toBe(true);
    }
    const noTools = runAdvisor(cfgOf({ preset: "anthropic", routing: {} }), noHost, [model(BUNDLED_SONNET, { capabilities: { tools: false, input: ["text"], output: ["text"] } }), model(BUNDLED_OPUS)]);
    expect(noTools.filter((f) => f.id === "no-tool-support").every((f) => !f.bundledTier && f.notify)).toBe(true);
    expect(find(noTools, "no-tool-support")).toBeDefined();
    // the configuration findings of the same tiers stay quiet
    const shape = runAdvisor(cfgOf({ preset: "anthropic", routing: {} }), noHost, CATALOG);
    for (const f of shape.filter((finding) => ["variant-effort", "rejected-candidates", "foreign-candidates", "covered-tier", "variant-ladder-budget", "effort-not-offered"].includes(finding.id))) {
      expect(f, f.id).toMatchObject({ bundledTier: true, notify: false });
    }
  });

  it("a tier the user changed notifies again, and so do host findings and findings on the user's own preset", () => {
    const modified = structuredClone(shipped.presets as Record<string, Record<string, Partial<TierConfig>>>).anthropic!;
    modified.medium = { ...modified.medium!, costRatio: 6 }; // an override touched it
    const findings = runAdvisor(cfgOf({ preset: "anthropic", presets: { anthropic: modified }, routing: {} }), noHost, CATALOG);
    const bySubject = new Map(findings.filter((f) => f.id === "variant-effort").map((f) => [f.subject, f]));
    expect(bySubject.get("medium")).toMatchObject({ bundledTier: false, notify: true });
    expect(bySubject.get("fast")).toMatchObject({ bundledTier: true, notify: false });
    expect(noticeWorthy(findings)).toBe(true);
    const own = runAdvisor(cfgOf({ preset: "tst", presets: { tst: { ...OWNER, fast: { ...OWNER.fast!, effort: "low" } } }, routing: {} }), noHost, CATALOG);
    expect(find(own, "variant-effort", "fast")).toMatchObject({ bundledTier: false, notify: true });
    const title = runAdvisor(cfgOf({ routing: {} }), TITLE_HOST, CATALOG_CHEAP);
    expect(find(title, "title-model-unset")).toMatchObject({ bundledTier: false, notify: true }); // not tier-scoped
    expect(findings.filter((f) => f.severity === "info").every((f) => !f.notify)).toBe(true);
  });
});

describe("cost doctor: dominated-rung (OpenCode v2, built-in cost and capability tables)", () => {
  // sonnet#max costs 29.5x for score 55; opus#xhigh costs 17.8x for score 58: the first is dominated by the second
  const DOMINATED = {
    fast: { model: SONNET, variant: "low" },
    medium: { model: OPUS, variant: "xhigh" },
    heavy: { model: SONNET, variant: "max" },
  } as const;
  const dominated = (tiers: Record<string, Partial<TierConfig>> = DOMINATED) => cfgOf({ preset: "tst", presets: { tst: tiers } });

  afterEach(() => {
    setConfigBuildHost(undefined);
  });

  it("fires on a v2 user preset with a scored rung that another, cheaper rung beats, naming both", () => {
    setConfigBuildHost("v2");
    const findings = runAdvisor(dominated(), noHost, CATALOG);
    const found = findings.filter((f) => f.id === "dominated-rung");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "info", target: "router", subject: "heavy", snippet: null, notify: false, bundledTier: false });
    expect(found[0]!.message).toContain(`${SONNET}#max (29.5x, score 55) is dominated by ${OPUS}#xhigh (17.8x, score 58)`);
    expect(noticeWorthy(findings)).toBe(false);
    expect(formatNotice(findings)).toBeNull();
    expect(formatFindings(findings).some((l) => l.includes("[info] dominated-rung (heavy)"))).toBe(true);
  });

  it("names the cheapest dominating rung and reports each dominated rung once, also when it is listed in two tiers", () => {
    setConfigBuildHost("v2");
    const cfg = dominated({
      fast: { model: OPUS, variant: "high", candidates: [{ variant: "high" }, { variant: "xhigh" }] }, // 10.2x/52, 17.8x/58
      medium: { model: SONNET, variant: "xhigh", candidates: [{ variant: "xhigh" }, { variant: "max" }] }, // 12x/50, 29.5x/55
      heavy: { model: SONNET, variant: "max" }, // the same rung as medium's second candidate
    });
    const messages = runAdvisor(cfg, noHost, CATALOG).filter((f) => f.id === "dominated-rung").map((f) => f.message);
    // sonnet#xhigh is beaten by opus#high (the cheapest rung with a score of 50 or more below 12x); sonnet#max by opus#xhigh
    expect(messages.filter((m) => m.startsWith(`${SONNET}#xhigh (12x, score 50) is dominated by ${OPUS}#high (10.2x, score 52)`))).toHaveLength(1);
    expect(messages.filter((m) => m.startsWith(`${SONNET}#max (29.5x, score 55) is dominated by ${OPUS}#xhigh (17.8x, score 58)`))).toHaveLength(1);
    expect(messages).toHaveLength(2);
  });

  it("is silent on every bundled preset as shipped", () => {
    setConfigBuildHost("v2");
    for (const preset of Object.keys(shipped.presets as Record<string, unknown>)) {
      const found = runAdvisor(cfgOf({ preset }), noHost, CATALOG).filter((f) => f.id === "dominated-rung");
      expect(found.map((f) => f.message), preset).toEqual([]);
    }
  });

  it("is silent on OpenCode v1 and with the host unset, where no rung has a score", () => {
    setConfigBuildHost("v2");
    const cfg = dominated();
    expect(find(runAdvisor(cfg, noHost, CATALOG), "dominated-rung")).toBeDefined();
    for (const host of ["v1", undefined] as const) {
      setConfigBuildHost(host);
      expect(find(runAdvisor(cfg, noHost, CATALOG), "dominated-rung"), String(host)).toBeUndefined();
      expect(find(runAdvisor(dominated(), noHost, CATALOG), "dominated-rung"), String(host)).toBeUndefined();
    }
  });

  it("ignores rungs without a score: they neither dominate nor are dominated", () => {
    setConfigBuildHost("v2");
    const cfg = dominated({
      fast: { model: "x/cheap", costRatio: 0.1 }, // cheaper than everything, but unscored: dominates nothing
      medium: { model: OPUS, variant: "xhigh" },
      heavy: { model: "x/dear", costRatio: 100 }, // dearer than everything, but unscored: dominated by nothing
    });
    expect(runAdvisor(cfg, noHost, CATALOG).filter((f) => f.id === "dominated-rung")).toEqual([]);
  });
});

describe("cost doctor: capability-evidence (OpenCode v2, first-attempt verdicts against the built-in scores)", () => {
  // sonnet#high scores 41, opus#xhigh 58 (built-in table); the preset below holds both
  const LOW = `${SONNET}#high`;
  const HIGH = `${OPUS}#xhigh`;
  const preset = () => cfgOf({ preset: "tst", presets: { tst: { fast: { model: SONNET, variant: "low" }, medium: { model: SONNET, variant: "high" }, heavy: { model: OPUS, variant: "xhigh" } } } });
  const stat = (cls: string, ref: string, passes: number, n: number): CapabilityStatsRow => ({ class: cls, ref, n, passes, rate: passes / n });
  const run = (stats: readonly CapabilityStatsRow[] | null | undefined, extras: AdvisorExtras = { host: "v2" }, cfg: RouterConfig = preset()) =>
    runAdvisor(cfg, noHost, CATALOG, undefined, stats === undefined ? extras : { ...extras, capabilityStats: stats }).filter((f) => f.id === "capability-evidence");
  /** The lower-scored rung passes `lowPasses` of `lowN`, the higher-scored one `highPasses` of `highN`, in class implement. */
  const pair = (lowPasses: number, lowN: number, highPasses: number, highN: number) => [stat("implement", LOW, lowPasses, lowN), stat("implement", HIGH, highPasses, highN)];

  beforeEach(() => {
    setConfigBuildHost("v2");
  });
  afterEach(() => {
    setConfigBuildHost(undefined);
  });

  it("pins the thresholds: 20 first-attempt verdicts, a gap of 0.10 and a one-sided z of 1.64", () => {
    expect([CAPABILITY_EVIDENCE_MIN_SAMPLES, CAPABILITY_EVIDENCE_MIN_GAP, CAPABILITY_EVIDENCE_MIN_Z]).toEqual([20, 0.1, 1.64]);
    expect(twoProportionZ(18, 20, 12, 20)).toBeCloseTo(0.3 / Math.sqrt(0.75 * 0.25 * 0.1), 10);
    expect(twoProportionZ(10, 20, 10, 20)).toBe(0);
    expect(twoProportionZ(20, 20, 20, 20)).toBe(0); // no variance, no evidence
    expect(twoProportionZ(5, 0, 5, 20)).toBe(0);
  });

  it("fires on v2 when the lower-scored rung passes clearly more often, with the exact message", () => {
    const found = run(pair(18, 20, 12, 20));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: "capability-evidence", severity: "info", target: "router", subject: "implement", snippet: null, notify: false, bundledTier: false });
    expect(found[0]!.message).toBe(
      `For implement tasks, ${LOW} (score 41) passed 18 of 20 first-attempt verifications (90%), more than ${HIGH} (score 58) with 12 of 20 (60%): ` +
        "the built-in capability scores (Artificial Analysis Intelligence Index, external data) rank them the other way. Evidence, not a verdict: the work routed to each rung differs.",
    );
    expect(noticeWorthy(run(pair(18, 20, 12, 20)))).toBe(false);
    expect(formatFindings(found).some((l) => l.includes("[info] capability-evidence (implement)"))).toBe(true);
  });

  it("is silent when either rung has fewer than 20 first-attempt verdicts", () => {
    expect(run(pair(18, 19, 12, 20))).toEqual([]);
    expect(run(pair(18, 20, 11, 19))).toEqual([]);
    expect(run(pair(19, 19, 0, 19))).toEqual([]);
    expect(run(pair(18, 20, 12, 20))).toHaveLength(1); // the same evidence at 20 each
  });

  it("is silent when the gap is below 0.10, and fires at a gap of exactly 0.10 once z allows it", () => {
    expect(run(pair(13, 20, 12, 20))).toEqual([]); // 0.05
    expect(run(pair(279, 400, 240, 400))).toEqual([]); // 0.0975: z is large, the gap is not enough
    expect(run(pair(280, 400, 240, 400))).toHaveLength(1); // 0.70 - 0.60: the boundary is inclusive
  });

  it("is silent when z is below 1.64, however large the gap", () => {
    expect(run(pair(15, 20, 13, 20))).toEqual([]); // gap 0.10, z 0.69
    expect(run(pair(36, 60, 28, 60))).toEqual([]); // gap 0.13, z 1.46
    expect(run(pair(38, 60, 28, 60))).toHaveLength(1); // gap 0.17, z 1.84
  });

  it("is silent when the higher-scored rung passes at least as often, or in another class", () => {
    expect(run(pair(12, 20, 18, 20))).toEqual([]);
    expect(run(pair(15, 20, 15, 20))).toEqual([]);
    expect(run([stat("implement", LOW, 18, 20), stat("review", HIGH, 12, 20)])).toEqual([]);
  });

  it("reports one finding per class of contradicting rungs, sorted by class", () => {
    const found = run([stat("implement", LOW, 18, 20), stat("implement", HIGH, 12, 20), stat("review", LOW, 19, 20), stat("review", HIGH, 10, 20)]);
    expect(found.map((f) => f.subject)).toEqual(["implement", "review"]);
  });

  it("is silent without statistics", () => {
    expect(run(undefined)).toEqual([]);
    expect(run(null)).toEqual([]);
    expect(run([])).toEqual([]);
  });

  it("is silent on OpenCode v1 and when the host is unknown, however clear the evidence", () => {
    expect(run(pair(18, 20, 12, 20))).toHaveLength(1);
    expect(run(pair(18, 20, 12, 20), { host: "v1" })).toEqual([]);
    expect(run(pair(18, 20, 12, 20), {})).toEqual([]);
    setConfigBuildHost("v1");
    expect(run(pair(18, 20, 12, 20))).toEqual([]); // no scores on a v1 build
    setConfigBuildHost(undefined);
    expect(run(pair(18, 20, 12, 20))).toEqual([]);
  });

  it("is silent when a rung has no known score, or is not a rung of the preset", () => {
    const unscored = cfgOf({ preset: "tst", presets: { tst: { fast: { model: "x/cheap", costRatio: 1 }, medium: { model: SONNET, variant: "high" }, heavy: { model: OPUS, variant: "xhigh" } } } });
    expect(run([stat("implement", "x/cheap#default", 20, 20), stat("implement", HIGH, 10, 20)], { host: "v2" }, unscored)).toEqual([]);
    expect(run([stat("implement", `${SONNET}#max`, 20, 20), stat("implement", HIGH, 10, 20)])).toEqual([]); // sonnet#max is not in this preset
    expect(run([stat("implement", LOW, 18, 20), stat("implement", "x/other#default", 12, 20)])).toEqual([]);
  });
});
// ---------------------------------------------------------------------------
// In the plugin: the /router section and the notice in the orchestrator's context
// ---------------------------------------------------------------------------

// A test may await several background checks; keep its timeout above the combined polling deadlines.
describe("cost doctor in the plugin", { timeout: 60_000 }, () => {
  type Hooks = {
    "command.execute.before"(input: unknown, output: { parts: Array<{ text: string }> }): Promise<void>;
    "experimental.chat.system.transform"(input: unknown, output: { system: string[] }): Promise<void>;
    "chat.message"(input: unknown, output: { message: unknown; parts: Array<{ type?: string; text: string; synthetic?: boolean }> }): Promise<void>;
    dispose(): Promise<void>;
  };
  let home: string;
  let store: string;
  let savedHome: string | undefined;
  let savedProfile: string | undefined;
  const instances: Hooks[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "router-doctor-"));
    store = join(home, "store");
    savedHome = process.env.HOME;
    savedProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    invalidateConfigCache();
    resetRoleOrphansForTests();
  });

  afterEach(async () => {
    for (const hooks of instances.splice(0)) await hooks.dispose();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
    invalidateConfigCache();
    resetRoleOrphansForTests();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  interface Host {
    readonly agents?: () => Promise<readonly unknown[]>;
    readonly catalog?: () => Promise<readonly unknown[]>;
    readonly logs: string[];
    readonly agentCalls: () => number;
    /** `client.config.providers()` calls (what `/router` already made at 1fc94a3, and what the doctor now reuses). */
    readonly providerCalls: () => number;
    /** `routerCatalog` calls: the doctor no longer makes any. */
    readonly catalogCalls: () => number;
    /** What the plugin handed to the host's synthetic-message call (`ctx.session.synthetic`). */
    readonly synthetic: Array<{ sessionID: string; text: string; description: string }>;
  }

  /** Raw host records (Agent.Info / Model.Info) as the v2 adapter hands them over. */
  const rawAgents = (titleModel?: { providerID: string; id: string }): unknown[] => [
    { id: "title", mode: "primary", hidden: true, ...(titleModel === undefined ? {} : { model: titleModel }) },
    { id: "summary", mode: "primary", hidden: true },
    ...["fast", "medium", "heavy"].map((id) => ({ id, mode: "subagent", hidden: false })),
  ];
  const rawCatalog = (): unknown[] => [
    ...CATALOG,
    model("opencode-go/deepseek-v4.1-flash", { cost: [{ input: 0.15, output: 0.6, cache: { read: 0, write: 0 } }] }),
  ];

  async function plugin(over: { routing?: Record<string, unknown> | null; host?: "v1" | "v2"; agents?: Host["agents"]; catalog?: Host["catalog"]; parents?: Record<string, string>; synthetic?: boolean | "fail"; preset?: string; presets?: Record<string, unknown> }): Promise<{ hooks: Hooks; host: Host }> {
    const routing = over.routing === undefined ? null : over.routing;
    mkdirSync(dirname(overridePath()), { recursive: true });
    writeFileSync(overridePath(), JSON.stringify({ activePreset: over.preset ?? "anthropic", ...(over.presets === undefined ? {} : { presets: over.presets }), ...(routing === null ? {} : { routing }) }));
    invalidateConfigCache();
    const logs: string[] = [];
    let agentCalls = 0;
    let providerCalls = 0;
    let catalogCalls = 0;
    const synthetic: Host["synthetic"] = [];
    const agents = over.agents ?? (async () => rawAgents());
    const catalog = over.catalog ?? (async () => rawCatalog());
    /** The v2 adapter's `config.providers()` payload: enabled models per provider, with cost and capabilities. */
    const providers = async (): Promise<{ data: unknown }> => {
      providerCalls += 1;
      const byProvider = new Map<string, Record<string, unknown>>();
      for (const entry of await catalog()) {
        const m = entry as AdvisorCatalogModel;
        const models = byProvider.get(m.providerID) ?? {};
        models[m.id] = m;
        byProvider.set(m.providerID, models);
      }
      return { data: { providers: [...byProvider].map(([id, models]) => ({ id, models })), default: {} } };
    };
    const ctx = {
      directory: home,
      worktree: home,
      client: {
        app: { log: async (request: { body: { message: string } }) => { logs.push(request.body.message); return {}; } },
        session: { get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, ...(over.parents?.[path.id] === undefined ? {} : { parentID: over.parents[path.id] }) } }) },
        ...((over.host ?? "v2") === "v2" ? { config: { providers } } : {}),
      },
      ...((over.host ?? "v2") === "v2"
        ? {
            routerHost: "v2" as const,
            routerAgents: async () => { agentCalls += 1; return agents(); },
            routerCatalog: async () => { catalogCalls += 1; return catalog(); },
            ...(over.synthetic === false
              ? {}
              : {
                  routerSynthetic: async (notice: { sessionID: string; text: string; description: string }) => {
                    if (over.synthetic === "fail") throw new Error("session is gone");
                    synthetic.push(notice);
                  },
                }),
          }
        : {}),
    };
    const hooks = (await ModelRouterPlugin(ctx as unknown as RouterPluginInput)) as unknown as Hooks;
    instances.push(hooks);
    return { hooks, host: { logs, agentCalls: () => agentCalls, providerCalls: () => providerCalls, catalogCalls: () => catalogCalls, synthetic } };
  }

  const ask = async (hooks: Hooks, args = ""): Promise<string> => {
    const out = { parts: [] as Array<{ text: string }> };
    await hooks["command.execute.before"]({ command: "router", arguments: args }, out);
    return out.parts[0]?.text ?? "";
  };
  const turn = async (hooks: Hooks, sessionID = "root-1"): Promise<string[]> => {
    const output = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]({ sessionID, model: { providerID: "anthropic", modelID: "claude-sonnet-5-5" } }, output);
    return output.system;
  };
  /** A user message arriving at the `chat.message` hook; returns the parts the plugin left on it (the user's own first). */
  const userMessage = async (hooks: Hooks, sessionID: string, text: string): Promise<Array<{ type?: string; text: string; synthetic?: boolean }>> => {
    const output = { message: { agent: "build" }, parts: [{ type: "text", text }] as Array<{ type?: string; text: string; synthetic?: boolean }> };
    await hooks["chat.message"]({ sessionID, agent: "build" }, output);
    return output.parts;
  };
  async function until(condition: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await condition()).toBe(true);
  }

  // The atomic rename makes the state file visible BEFORE checkContext updates its
  // in-memory pending notice. The producer releases its lock only after that update.
  // Waiting for both avoids consuming a root message in the middle of production.
  const noticeStateReady = (): boolean => {
    const names = existsSync(store) ? readdirSync(store) : [];
    return names.some((n) => n.startsWith("advisor-notice.") && n.endsWith(".json"))
      && !names.some((n) => n.startsWith("advisor-notice.") && n.endsWith(".lock"));
  };

  it("/router shows the Cost doctor on v2: the title finding with its cheapest-model fix, from the host's own agents and catalog", async () => {
    const { hooks } = await plugin({ routing: { engine: "shadow", outcomes: { path: store } } });
    await turn(hooks); // the host's title pick depends on the session's provider: the first orchestrator turn tells the router which
    const text = await ask(hooks);
    expect(text).toContain("Cost doctor: ");
    expect(text).toContain("[saving] title-model-unset (title)");
    expect(text).toContain(`fix (opencode.json): ${JSON.stringify({ agents: { title: { model: "opencode-go/deepseek-v4.1-flash" } } })}`);
    expect(text).toContain("v1 form (opencode.json): ");
    expect(text).toContain("small_model");
    expect(text).toContain("[warning] variant-effort"); // the bundled anthropic preset carries variant + effort (QA-2.3-13)
    expect(text).toContain("Decision log: a ladder-attempt row's confidence"); // decision 16
    expect(text.indexOf("router: engine=shadow")).toBeLessThan(text.indexOf("Cost doctor: "));
  });

  describe("capability-evidence through the plugin's own gatherer (3.4)", () => {
    const decisionLogReads = (): number => vi.mocked(createPersister).mock.calls.filter(([dir]) => dir === store).length;
    /** 20 first-attempt verdicts on each of the anthropic `medium` (Sonnet 5.5 high, score 41) and `heavy` (Opus 5.5 xhigh, 58) rungs. */
    function seedEvidence(): void {
      const sonnet = makeKey("implement", { origin: "router", id: "medium" }, "anthropic", "claude-sonnet-5-5", "high");
      const opus = makeKey("implement", { origin: "router", id: "heavy" }, "anthropic", "claude-opus-5-5", "xhigh");
      const ts = new Date().toISOString();
      const rows: unknown[] = [];
      for (const [prefix, key, passes] of [["s", sonnet, 18], ["o", opus, 12]] as const) {
        for (let i = 0; i < 20; i++) {
          const id = `${prefix}${i}`;
          rows.push({ v: 1, kind: "verdict", ts, sessionID: "s1", decisionID: id, childSessionID: `c-${id}`, attemptID: `c-${id}:0`, key, verdict: i < passes ? "pass" : "fail", step: "dispatch" });
        }
      }
      mkdirSync(store, { recursive: true });
      writeFileSync(join(store, DECISIONS_FILE), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    }

    beforeEach(() => {
      vi.mocked(createPersister).mockClear();
      setConfigBuildHost("v2"); // what the v2 adapter (server.ts) sets before the plugin loads its config
    });
    afterEach(() => {
      setConfigBuildHost(undefined);
    });

    it("/router on a v2 tiers-mode live engine shows the capability-evidence line, reading the decision log once", async () => {
      seedEvidence();
      // on 5.5 models: the table does not score the bundled 5.6 ones
      const { hooks } = await plugin({ routing: { engine: "shadow", outcomes: { path: store } }, presets: { anthropic: { medium: { model: SONNET }, heavy: { model: OPUS } } } });
      const before = decisionLogReads();
      const text = await ask(hooks);
      expect(text).toContain("[info] capability-evidence (implement)");
      expect(text).toContain("anthropic/claude-sonnet-5-5#high (score 41) passed 18 of 20");
      expect(decisionLogReads() - before).toBe(1);
    });

    it("/router reads nothing when no rung of the active preset has a capability score", async () => {
      seedEvidence();
      const { hooks } = await plugin({ routing: { engine: "shadow", outcomes: { path: store } }, preset: "openai" });
      const before = decisionLogReads();
      const text = await ask(hooks);
      expect(text).toContain("Cost doctor: ");
      expect(text).not.toContain("capability-evidence");
      expect(decisionLogReads() - before).toBe(0);
    });

    it("a static engine has no decision log to read", async () => {
      seedEvidence();
      const { hooks } = await plugin({ routing: { engine: "static", outcomes: { path: store } } });
      const before = decisionLogReads();
      expect(await ask(hooks)).not.toContain("capability-evidence");
      expect(decisionLogReads() - before).toBe(0);
    });

    it("on v1 (and in tiers mode, no roles) nothing reads the log and no line appears", async () => {
      seedEvidence();
      const { hooks } = await plugin({ routing: { engine: "shadow", outcomes: { path: store } }, host: "v1" });
      const before = decisionLogReads();
      expect(await ask(hooks)).not.toContain("capability-evidence");
      expect(decisionLogReads() - before).toBe(0);
    });

    it("the periodic notifier never asks for the capability statistics: no read of the log in tiers mode", async () => {
      seedEvidence();
      const { hooks, host } = await plugin({ routing: { engine: "advise", outcomes: { path: store } } });
      const before = decisionLogReads();
      await turn(hooks);
      await until(async () => {
        await userMessage(hooks, "root-1", "hello");
        return host.agentCalls() > 0 && host.providerCalls() > 0; // the notifier's check has gathered its inputs
      });
      expect(decisionLogReads() - before).toBe(0);
      expect(host.synthetic.every((n) => !n.text.includes("capability-evidence"))).toBe(true);
    });
  });

  it.each(["allow", "refuse"] as const)("v2 /router reports stale resumes as info, not a notice, with resume=%s", async (resume) => {
    mkdirSync(store, { recursive: true });
    const row = decisionRow("stale", new Date().toISOString(), {
      role: "implementer", tier: "medium", resume: true, binding: "unknown", childSessionID: "stale-child",
    });
    const note = { ...row, reason: "note:binding:unknown" };
    const old = { ...row, decisionID: "old", childSessionID: "old-child", ts: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() };
    writeFileSync(join(store, DECISIONS_FILE), [row, note, note, old].map((r) => JSON.stringify(r)).join("\n") + "\n");
    recordRoleOrphan("refused-1", "refused");
    recordRoleOrphan("refused-2", "refused");
    recordRoleOrphan("lost", "lost");
    const { hooks, host } = await plugin({
      routing: { delegation: "roles", engine: "advise", orphans: { resume }, outcomes: { path: store } },
      agents: async () => rawAgents({ providerID: "anthropic", id: "claude-sonnet-5-5" }),
    });
    const text = await ask(hooks);
    expect(text).toContain("[info] role-child-stale-resume:");
    expect(text).toContain("1 resumed unknown-binding row in the decision-log window (pending)");
    expect(text).toContain("2 stale resumes refused by this process (cleaned)");
    expect(text).not.toContain("role-binding-unknown");
    const snippet = 'fix (opencode-model-router.overrides.jsonc): {"routing":{"orphans":{"resume":"refuse"}}}';
    if (resume === "allow") expect(text).toContain(snippet);
    else expect(text).not.toContain(snippet);
    await turn(hooks);
    await until(noticeStateReady);
    await userMessage(hooks, "root-1", "continue");
    expect(host.synthetic).toEqual([]);
  });

  it("v2 /router warns only about fresh unknown bindings in its 7-day window", async () => {
    mkdirSync(store, { recursive: true });
    const row = decisionRow("fresh", new Date().toISOString(), {
      role: "implementer", binding: "unknown", childSessionID: "fresh-child", reason: "note:binding:unknown",
    });
    const resumed = { ...row, decisionID: "resumed", resume: true, childSessionID: "resumed-child" };
    const old = { ...row, decisionID: "old-fresh", ts: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() };
    writeFileSync(join(store, DECISIONS_FILE), [row, row, resumed, old].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const { hooks } = await plugin({ routing: { delegation: "roles", engine: "shadow", outcomes: { path: store } } });
    const text = await ask(hooks);
    expect(text).toContain("[warning] role-binding-unknown: 1 child session could not be bound");
    expect(text).toContain("[info] role-child-stale-resume:");
    expect(text).toContain("1 resumed unknown-binding row in the decision-log window (pending)");
  });

  it("v2 /router shows cleaned resumes even with a static engine and no decision log", async () => {
    recordRoleOrphan("refused", "refused");
    const { hooks } = await plugin({ routing: { delegation: "roles", engine: "static" } });
    const text = await ask(hooks);
    expect(text).toContain("[info] role-child-stale-resume:");
    expect(text).toContain("0 resumed unknown-binding rows in the decision-log window (pending)");
    expect(text).toContain("1 stale resume refused by this process (cleaned)");
    expect(text).not.toContain("role-binding-unknown");
  });

  it("the finding clears once the host has a title model", async () => {
    const { hooks } = await plugin({ routing: {}, agents: async () => rawAgents({ providerID: "openai", id: "gpt-6-luna" }) });
    await turn(hooks);
    const text = await ask(hooks);
    expect(text).not.toContain("title-model-unset");
    expect(text).not.toContain("summary-model-unset");
  });

  it("before the first orchestrator turn the title check is skipped and says so (the session's provider is not known yet)", async () => {
    const { hooks } = await plugin({ routing: {} });
    const text = await ask(hooks);
    expect(text).not.toContain("title-model-unset");
    expect(text).toContain("the session's model is not known yet");
  });

  it("shows what was skipped when the host's agents or catalog are unavailable, and still prints the rest of /router", async () => {
    const { hooks, host } = await plugin({ routing: {}, agents: async () => { throw new Error("agents down"); }, catalog: async () => { throw new Error("catalog down"); } });
    const text = await ask(hooks);
    expect(text).toContain("agent list and model catalog were unavailable");
    expect(text).toContain("/router overrides");
    expect(host.logs.some((m) => m.includes("the host agent list is unavailable"))).toBe(true);
  });

  it("routing.advisor.enabled false switches the section off, and v1 has no section at all", async () => {
    expect(await ask((await plugin({ routing: { advisor: { enabled: false } } })).hooks)).toContain("Cost doctor: disabled");
    const v1 = await plugin({ routing: {}, host: "v1" });
    expect(await ask(v1.hooks)).not.toContain("Cost doctor");
  });

  it("advise: the notice is a synthetic transcript entry, once; the user's prompt is byte-identical; the system prompt never carries it (QA-2.4-R2-1)", async () => {
    const { hooks, host } = await plugin({ routing: { engine: "advise", outcomes: { path: store } } });
    const first = await turn(hooks);
    expect(first.some((p) => p.includes("Cost doctor"))).toBe(false); // the first turn only starts the check
    let seen = 0;
    await until(async () => {
      const parts = await userMessage(hooks, "root-1", "hello");
      seen += 1;
      expect(parts).toEqual([{ type: "text", text: "hello" }]); // unchanged, with or without a pending notice
      return host.synthetic.length > 0;
    });
    expect(host.synthetic).toHaveLength(1);
    expect(host.synthetic[0]).toMatchObject({ sessionID: "root-1", description: "Model router cost doctor" });
    expect(host.synthetic[0]!.text).toContain("[model-router] Cost doctor:");
    expect(host.synthetic[0]!.text).toContain("say it once");
    expect(seen).toBeGreaterThan(0);
    const parts = await userMessage(hooks, "root-1", "again");
    expect(parts).toEqual([{ type: "text", text: "again" }]);
    expect(host.synthetic).toHaveLength(1); // handed over once
    expect((await turn(hooks)).some((p) => p.includes("Cost doctor"))).toBe(false); // and the system prompt never carries it
    await until(noticeStateReady); // one state file per project (QA-2.4-R2-5), producer/claim lock released
    expect(readdirSync(store).filter((name) => name.endsWith(".lock"))).toEqual([]); // the lock is released
    // a restart: same directory, nothing is due and nothing is pending
    const again = await plugin({ routing: { engine: "advise", outcomes: { path: store } } });
    for (let i = 0; i < 3; i += 1) {
      expect(await userMessage(again.hooks, `s${i}`, "hi")).toEqual([{ type: "text", text: "hi" }]);
      await turn(again.hooks, `s${i}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(again.host.synthetic).toHaveLength(0);
    expect(again.host.agentCalls()).toBe(0); // throttled before any host call
  });

  it("plugin dispose drains a background advisor check before its store can be removed", async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const { hooks } = await plugin({
      routing: { engine: "advise", outcomes: { path: store } },
      agents: async () => { started(); await gate; return rawAgents(); },
    });
    await turn(hooks);
    await entered;
    let done = false;
    const disposal = hooks.dispose().then(() => { done = true; });
    try {
      // Drain microtasks so an incorrectly immediate disposal would have resolved.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(done).toBe(false);
    } finally {
      release();
      await disposal;
    }
    expect(done).toBe(true);
    expect(noticeStateReady()).toBe(true);
    expect(readdirSync(store).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  });

  it("QA-2.4-8 / R2-5: a notice a previous process left pending is delivered by the next one only after its own check has confirmed it is still current", async () => {
    const first = await plugin({ routing: { engine: "advise", outcomes: { path: store } } });
    await turn(first.hooks);
    await until(() => {
      try {
        return (JSON.parse(readFileSync(join(store, readdirSync(store).find((n) => n.startsWith("advisor-notice") && n.endsWith(".json"))!), "utf-8")) as { pendingText: string | null }).pendingText !== null;
      } catch {
        return false; // not written yet
      }
    });
    await first.hooks.dispose();
    instances.splice(instances.indexOf(first.hooks), 1);
    const second = await plugin({ routing: { engine: "advise", outcomes: { path: store } } });
    expect(await userMessage(second.hooks, "root-9", "first message")).toEqual([{ type: "text", text: "first message" }]);
    expect(second.host.synthetic).toHaveLength(0); // not yet: it is only a notice from the file until this process has looked at the host itself
    await turn(second.hooks); // the confirming check runs in the background
    await until(async () => {
      await userMessage(second.hooks, "root-9", "next message");
      return second.host.synthetic.length > 0;
    });
    expect(second.host.synthetic[0]).toMatchObject({ sessionID: "root-9", description: "Model router cost doctor" });
    expect(second.host.synthetic[0]!.text).toContain("Cost doctor");
    expect(second.host.synthetic).toHaveLength(1);
  });
  it("a subagent's or a grader's message never takes the notice; the root session still gets it afterwards", async () => {
    const { hooks, host } = await plugin({ routing: { engine: "advise", outcomes: { path: store } }, parents: { "child-1": "root-1" } });
    await turn(hooks);
    await until(noticeStateReady);
    expect(await userMessage(hooks, "child-1", "do the thing")).toEqual([{ type: "text", text: "do the thing" }]);
    expect(host.synthetic).toHaveLength(0);
    await userMessage(hooks, "root-1", "hello");
    await until(() => host.synthetic.length === 1);
    expect(host.synthetic[0]!.sessionID).toBe("root-1");
  });

  it("without a synthetic-message call on the host (v1, an older adapter) the notice is a log line, once, and the user's message is untouched", async () => {
    const { hooks, host } = await plugin({ routing: { engine: "advise", outcomes: { path: store } }, synthetic: false });
    await turn(hooks);
    await until(noticeStateReady);
    expect(await userMessage(hooks, "root-1", "hello")).toEqual([{ type: "text", text: "hello" }]);
    expect(host.logs.filter((m) => m.startsWith("[model-router] Cost doctor:"))).toHaveLength(1);
    await userMessage(hooks, "root-1", "again");
    expect(host.logs.filter((m) => m.startsWith("[model-router] Cost doctor:"))).toHaveLength(1);
  });

  it("a failing synthetic call is logged and never reaches the turn", async () => {
    const { hooks, host } = await plugin({ routing: { engine: "advise", outcomes: { path: store } }, synthetic: "fail" });
    await turn(hooks);
    await until(noticeStateReady);
    expect(await userMessage(hooks, "root-1", "hello")).toEqual([{ type: "text", text: "hello" }]);
    await until(() => host.logs.some((m) => m.includes("notice not delivered")));
  });

  it("shadow: the notice is logged, never delivered into the session", async () => {
    const { hooks, host } = await plugin({ routing: { engine: "shadow", outcomes: { path: store } } });
    await turn(hooks);
    await until(() => host.logs.some((m) => m.startsWith("[model-router] Cost doctor:")));
    expect(await userMessage(hooks, "root-1", "hi")).toEqual([{ type: "text", text: "hi" }]);
    expect(host.synthetic).toHaveLength(0);
    expect((await turn(hooks)).some((p) => p.includes("Cost doctor"))).toBe(false);
    expect((existsSync(store) ? readdirSync(store) : []).some((n) => n.startsWith("advisor-notice"))).toBe(false); // log mode writes no state file (QA-2.4-10)
  });

  it("routing.advisor.notify: false silences the notice in every mode, and the /router section stays", async () => {
    const { hooks, host } = await plugin({ routing: { engine: "advise", outcomes: { path: store }, advisor: { notify: false } } });
    await turn(hooks);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await userMessage(hooks, "root-1", "hi")).toEqual([{ type: "text", text: "hi" }]);
    expect(host.synthetic).toHaveLength(0);
    expect(host.logs.some((m) => m.includes("Cost doctor:"))).toBe(false);
    expect(existsSync(store) ? readdirSync(store) : []).toEqual([]);
    expect(await ask(hooks)).toContain("Cost doctor: ");
  });

  it("without a routing block nothing runs and nothing is written (§1.2): no host call, no log line, no file", async () => {
    const { hooks, host } = await plugin({ routing: null });
    const system = await turn(hooks);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await turn(hooks);
    expect(system.some((p) => p.includes("Cost doctor"))).toBe(false);
    expect(host.agentCalls()).toBe(0);
    expect(host.logs.some((m) => m.includes("Cost doctor"))).toBe(false);
    expect(readdirSync(home).sort()).not.toContain("store");
  });

  /** `/router` as 1fc94a3 printed it (the help text, frozen from that commit's `buildRouterHelp`), before the status lines. */
  const ROUTER_HELP_1FC94A3 = [
    "# Model Router",
    "Enforcement: **advisory**",
    "",
    "Commands:",
    "- `/router enforce <off|advisory|enforced>` — set hard-block enforcement (persisted)",
    "- `/router overrides` — show the global + project override file paths and precedence",
    "- `/router models [provider]` — list valid model ids from your configured providers",
    "- `/tiers`, `/preset`, `/budget`, `/bypass`, `/annotate-plan`",
  ].join("\n");

  it("QA-2.4-3: without a routing block a bare /router on v2 is byte-identical to 1fc94a3's, and makes no agent or model-list call", async () => {
    const { hooks, host } = await plugin({ routing: null });
    await turn(hooks); // even after an orchestrator turn
    const text = await ask(hooks);
    const status = routerStatusLines(loadConfig(home), "v2");
    expect(text).toBe(`${ROUTER_HELP_1FC94A3}\n${status.join("\n")}\n\n`.replace(/\n\n$/, "")); // help, then the status lines, nothing else
    expect(text).not.toContain("Cost doctor");
    expect(text).not.toContain("last checkpoint");
    expect(text).not.toContain("/router stats");
    expect(host.agentCalls()).toBe(0);
    expect(host.catalogCalls()).toBe(0);
    expect(host.providerCalls()).toBe(1); // the model check `/router` always made: one call, as before
  });

  it("G-2: v2 with executor-capable routing lists every plan help line", async () => {
    // G-16: the executor (and its help) is Windows-only; drive the platform seam to Windows on every CI runner.
    const platform = vi.spyOn(platformModule, "executorPlatformSupported").mockReturnValue(true);
    // QA-62C-6: a supported platform logs no executor platform notice (reset first, so an earlier notice cannot hide one).
    platformModule.resetExecutorPlatformNotice();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { hooks, host } = await plugin({ routing: { delegation: "roles", leases: { mode: "enforce" }, outcomes: { path: store } } });
      const text = await ask(hooks);
      for (const line of PLAN_HELP_LINES) expect(text).toContain(line);
      const notice = (message: unknown): boolean => JSON.stringify(message).includes(platformModule.EXECUTOR_PLATFORM_NOTICE);
      expect(warn.mock.calls.filter(notice)).toEqual([]);
      expect(host.logs.filter(notice)).toEqual([]);
    } finally {
      warn.mockRestore();
      platform.mockRestore();
      platformModule.resetExecutorPlatformNotice();
    }
  });

  it("G-16: off Windows the same executor-capable routing lists no plan help line", async () => {
    const platform = vi.spyOn(platformModule, "executorPlatformSupported").mockReturnValue(false);
    try {
      const { hooks } = await plugin({ routing: { delegation: "roles", leases: { mode: "enforce" }, outcomes: { path: store } } });
      const text = await ask(hooks);
      for (const line of PLAN_HELP_LINES) expect(text).not.toContain(line);
    } finally {
      platform.mockRestore();
    }
  });

  it.each([
    {},
    { delegation: "tiers", leases: { mode: "enforce" } },
    { delegation: "roles", leases: { mode: "off" } },
  ])("G-2: routing that cannot assemble an executor does not list plan help: %j", async routing => {
    const { hooks } = await plugin({ routing: { ...routing, outcomes: { path: store } } });
    expect(await ask(hooks)).not.toContain(PLAN_HELP_LINES[0]);
  });

  it("G-2: a v2 location outside the executor work roots does not list plan help", async () => {
    const directory = join(home, "another-location");
    mkdirSync(directory);
    // Windows TEMP can contain an 8.3 component; workRoots deliberately refuses that spelling.
    // Use a real, canonical entry and prove it survived config loading before testing the gate.
    const workRoot = realpathSync.native(directory);
    const { hooks } = await plugin({ routing: { delegation: "roles", leases: { mode: "enforce" },
      workRoots: [workRoot], outcomes: { path: store } } });
    const routing = resolveRolesRouting(loadConfig(home), "v2");
    expect(routing.workRoots).toEqual([workRoot]);
    expect(locationOutsideWorkRoots(home, routing.workRoots)).toBe(true);
    expect(await ask(hooks)).not.toContain(PLAN_HELP_LINES[0]);
  });

  it("QA-2.4-3: with a routing block the doctor reads the SAME config.providers() call as the model check, never routerCatalog", async () => {
    const { hooks, host } = await plugin({ routing: { engine: "shadow", outcomes: { path: store } } });
    await turn(hooks);
    const before = host.providerCalls();
    const text = await ask(hooks);
    expect(text).toContain("Cost doctor: ");
    expect(text).toContain("/router stats");
    expect(text).toMatch(/^router: last checkpoint=DF\d+$/m);
    expect(host.providerCalls() - before).toBe(1);
    expect(host.catalogCalls()).toBe(0);
  });

  it("QA-2.4-15: a failure inside the doctor prints a one-line error for it, logs it, and keeps the rest of /router", async () => {
    const poisoned = { get id(): string { throw new Error("agent record exploded"); } };
    const { hooks, host } = await plugin({ routing: { engine: "shadow", outcomes: { path: store } }, agents: async () => [poisoned] });
    const text = await ask(hooks);
    expect(text).toContain("Cost doctor: unavailable (Error: agent record exploded).");
    expect(text).toContain("/router overrides");
    expect(host.logs.some((m) => m.includes("cost doctor failed"))).toBe(true);
  });
});
