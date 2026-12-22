/**
 * The built-in Anthropic tables as `config.ts` applies them: on the v2 build host only. The cost table is the default
 * of a tier's and of a candidate rung's `costRatio` (explicit > the own rung's stated price > table > the name's
 * default / the tier's), and what that does to validation, the protocol line, the escalation ladder, the cost advisor
 * and the role table. The capability table is read through `rungCapabilityScore`, `tierCapabilityScore` and
 * `resolveCandidateScores`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  alignStatedRungPrices,
  applyTierDefaults,
  candidatesProblem,
  collectPresetLadderNotices,
  getConfigNotices,
  invalidateConfigCache,
  loadConfig,
  overridePath,
  resolveCandidateScores,
  resolveCandidates,
  rungCapabilityScore,
  setConfigBuildHost,
  tierCapabilityScore,
  tierWithDefaults,
  validateConfig,
  type RouterConfig,
  type TierConfig,
} from "../../src/router/config";
import { buildDelegationProtocol } from "../../src/router/protocol";
import { resolveRoleTable } from "../../src/router/roles";
import { advance, newLadderState, nextAction, recordAttempt, type EscalatePolicy } from "../../src/escalate/ladder";
import { runAdvisor } from "../../src/routing/advisor";
import type { AdvisorCatalogModel } from "../../src/routing/advisor";

const shipped = JSON.parse(readFileSync(join(process.cwd(), "tiers.json"), "utf-8")) as Record<string, unknown> & {
  presets: Record<string, Record<string, TierConfig>>;
};

const SONNET = "anthropic/claude-sonnet-5-5";
const OPUS = "anthropic/claude-opus-5-5";
const HAIKU = "anthropic/claude-haiku-5-5";

type TierCandidate = NonNullable<TierConfig["candidates"]>[number];

/**
 * The bundled `anthropic` and `hybrid` tiers on the models the tables were measured on (the shipped ones are 5.6, which the
 * tables do not cover): {@link measured} is the shipped file rewritten, {@link writeMeasured} the same as a user's override.
 */
const MEASURED = {
  anthropic: { medium: { model: SONNET }, heavy: { model: OPUS } },
  hybrid: { heavy: { model: OPUS } },
};

const measured = structuredClone(shipped);
for (const [preset, tiers] of Object.entries(MEASURED)) {
  for (const [name, over] of Object.entries(tiers)) Object.assign(measured.presets[preset]![name]!, over);
}

/** {@link writeOverride} of {@link MEASURED}, with `anthropic.medium` patched by `medium`. */
function writeMeasured(medium: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): void {
  writeOverride({
    ...extra,
    presets: { ...MEASURED, anthropic: { ...MEASURED.anthropic, medium: { ...MEASURED.anthropic.medium, ...medium } } },
  });
}

let tmpHome = "";
let savedEnv: { HOME: string | undefined; USERPROFILE: string | undefined };

beforeEach(() => {
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  tmpHome = mkdtempSync(join(tmpdir(), "oc-mr-cost-table-"));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  setConfigBuildHost("v2");
  invalidateConfigCache();
});

afterEach(() => {
  setConfigBuildHost(undefined);
  for (const key of ["HOME", "USERPROFILE"] as const) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  invalidateConfigCache();
});

/** A tier of a hand-made preset (the bundled tiers carry a description and `whenToUse`; the validator wants no more than the model). */
const tier = (t: Record<string, unknown>): Record<string, unknown> => ({ description: "test tier", whenToUse: ["testing"], ...t });

/** The bundled config with `presets` replaced by `presets` and `extra` merged in, the first of them active. */
function rawOf(presets: Record<string, Record<string, Record<string, unknown>>>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const built = Object.fromEntries(
    Object.entries(presets).map(([name, p]) => [name, Object.fromEntries(Object.entries(p).map(([t, v]) => [t, tier(v)]))]),
  );
  return { ...structuredClone(shipped), presets: built, activePreset: Object.keys(presets)[0], ...extra };
}

/** What `loadConfig` does to a validated config before anyone reads it, under the host set right now. */
function buildOf(raw: unknown): RouterConfig {
  const cfg = validateConfig(structuredClone(raw));
  alignStatedRungPrices(cfg);
  applyTierDefaults(cfg);
  return cfg;
}

const costOf = (cfg: RouterConfig, preset: string, name: string): number | undefined => cfg.presets[preset]![name]!.costRatio;

function writeOverride(content: unknown): void {
  const path = overridePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(content), "utf-8");
  invalidateConfigCache();
}

/** A config whose active preset `p` has only `medium`, completed as loadConfig would. */
function mediumOnly(medium: TierConfig): RouterConfig {
  return { activePreset: "p", presets: { p: { medium: tierWithDefaults("medium", medium) } } } as unknown as RouterConfig;
}

describe("a tier's costRatio: explicit > the built-in table > the name's default (v2)", () => {
  const t = (over: Record<string, unknown>): TierConfig => ({ model: SONNET, ...over }) as TierConfig;

  it("takes the table value of (model family, variant or effort) when the tier states none", () => {
    expect(tierWithDefaults("medium", t({ variant: "high", effort: "high" })).costRatio).toBe(4.8);
    expect(tierWithDefaults("heavy", t({ model: OPUS, variant: "xhigh", effort: "xhigh" })).costRatio).toBe(17.8);
    expect(tierWithDefaults("heavy", t({ model: OPUS, variant: "high", effort: "high" })).costRatio).toBe(10.2);
    expect(tierWithDefaults("medium", t({ variant: "medium" })).costRatio).toBe(2.3);
    expect(tierWithDefaults("medium", t({ model: "anthropic/claude-fable-5-2", effort: "max" })).costRatio).toBe(78.1);
    // Other versions of a covered family were not measured: the name's default.
    expect(tierWithDefaults("medium", t({ model: "anthropic/claude-sonnet-4-6", variant: "high" })).costRatio).toBe(5);
    expect(tierWithDefaults("heavy", t({ model: "anthropic/claude-opus-4-1", variant: "xhigh" })).costRatio).toBe(20);
    expect(tierWithDefaults("heavy", t({ model: "anthropic/claude-fable-5-1", effort: "max" })).costRatio).toBe(20);
  });

  it("covers Haiku: medium is the unit, low is cheaper", () => {
    expect(tierWithDefaults("fast", t({ model: HAIKU, variant: "medium", effort: "medium" })).costRatio).toBe(1);
    expect(tierWithDefaults("fast", t({ model: HAIKU, variant: "low" })).costRatio).toBe(0.4);
    expect(tierWithDefaults("medium", t({ model: HAIKU, variant: "medium" })).costRatio).toBe(1); // not the name's 5
  });

  it("reads the variant first, then the effort", () => {
    expect(tierWithDefaults("medium", t({ variant: "low", effort: "max" })).costRatio).toBe(1.5);
    expect(tierWithDefaults("medium", t({ variant: "thinking", effort: "high" })).costRatio).toBe(4.8);
    expect(tierWithDefaults("medium", t({ effort: "xhigh" })).costRatio).toBe(12);
  });

  it("lets an explicit costRatio win, even over a covered rung", () => {
    expect(tierWithDefaults("medium", t({ variant: "high", costRatio: 7 })).costRatio).toBe(7);
    expect(tierWithDefaults("heavy", t({ model: OPUS, variant: "xhigh", costRatio: 20 })).costRatio).toBe(20);
  });

  it("falls back to the name's default for a rung the table does not cover and every other model", () => {
    expect(tierWithDefaults("heavy", t({})).costRatio).toBe(20); // no variant, no effort: nothing to look up
    expect(tierWithDefaults("heavy", t({ variant: "turbo" })).costRatio).toBe(20);
    expect(tierWithDefaults("medium", t({ model: "github-copilot/claude-sonnet-5", variant: "high" })).costRatio).toBe(5);
    expect(tierWithDefaults("medium", t({ model: "openrouter/anthropic/claude-sonnet-5-5", variant: "high" })).costRatio).toBe(5);
    expect(tierWithDefaults("medium", t({ model: "openai/gpt-6.1-sol-fast", variant: "high" })).costRatio).toBe(5);
    expect(tierWithDefaults("heavy", t({ model: "google/gemini-3.1-pro-preview", variant: "high" })).costRatio).toBe(20);
  });

  it("prices a custom tier name from the table, and falls back to 1 when the table has nothing", () => {
    expect(tierWithDefaults("scout", t({ model: OPUS, effort: "low" })).costRatio).toBe(2.9);
    expect(tierWithDefaults("scout", t({ model: "openai/gpt-6-luna-fast" })).costRatio).toBe(1);
    expect(tierWithDefaults("constructor", t({ model: "openai/gpt-6-luna-fast" })).costRatio).toBe(1);
    expect(tierWithDefaults("constructor", t({ model: SONNET, effort: "high" })).costRatio).toBe(4.8);
  });

  it("is the same function without the v2 host: the name's default, whatever the model", () => {
    setConfigBuildHost(undefined);
    expect(tierWithDefaults("medium", t({ variant: "high", effort: "high" })).costRatio).toBe(5);
    expect(tierWithDefaults("heavy", t({ model: OPUS, variant: "xhigh" })).costRatio).toBe(20);
    expect(tierWithDefaults("medium", t({ model: HAIKU, variant: "medium" })).costRatio).toBe(5);
    expect(tierWithDefaults("scout", t({ model: OPUS, effort: "low" })).costRatio).toBe(1);
    expect(tierWithDefaults("medium", t({ variant: "high", costRatio: 7 })).costRatio).toBe(7);
    setConfigBuildHost("v1");
    expect(tierWithDefaults("medium", t({ variant: "high", effort: "high" })).costRatio).toBe(5);
  });

  it("keeps a costRatio that is not undefined as it is, as v1 does (a null stays null)", () => {
    const raw = { model: SONNET, variant: "high", costRatio: null } as unknown as TierConfig;
    expect(tierWithDefaults("medium", raw).costRatio).toBeNull();
  });

  it("fills steps by tier name and keeps an explicit one", () => {
    expect(tierWithDefaults("fast", t({})).steps).toBe(30);
    expect(tierWithDefaults("medium", t({})).steps).toBe(50);
    expect(tierWithDefaults("heavy", t({})).steps).toBe(120);
    expect(tierWithDefaults("scout", t({})).steps).toBe(50);
    expect(tierWithDefaults("heavy", t({ steps: 7 })).steps).toBe(7);
  });

  it("does not mutate the tier it is given, and applyTierDefaults writes the result into the tier", () => {
    const input = Object.freeze(t({ variant: "high" }));
    expect(tierWithDefaults("medium", input)).toEqual({ model: SONNET, variant: "high", costRatio: 4.8, steps: 50 });
    expect(input).toEqual({ model: SONNET, variant: "high" });
    const cfg = { presets: { p: { medium: t({ variant: "high" }) } } } as unknown as RouterConfig;
    applyTierDefaults(cfg);
    expect(cfg.presets.p!.medium).toEqual({ model: SONNET, variant: "high", costRatio: 4.8, steps: 50 });
  });
});

describe("slice 2.0 (a): an own rung that states a price sets an unpriced tier's price (v2)", () => {
  const sonnetHigh = (over: Record<string, unknown> = {}): TierConfig =>
    ({ model: SONNET, variant: "high", effort: "high", ...over }) as TierConfig;
  const ladderOf = (medium: TierConfig) =>
    resolveCandidates("medium", mediumOnly(medium)).map((rung) => [rung.variant, rung.costRatio]);

  it("prices the tier at its own rung's costRatio, over the table, and keeps the list", () => {
    const medium = sonnetHigh({ candidates: [{ variant: "high", costRatio: 5 }, { variant: "xhigh" }] });
    expect(candidatesProblem("medium", medium)).toBeUndefined();
    expect(tierWithDefaults("medium", medium).costRatio).toBe(5);
    expect(ladderOf(medium)).toEqual([
      ["high", 5],
      ["xhigh", 12],
    ]);
  });

  it("a later, stronger rung priced under the own rung's price is in order: the capability score decides, no notice", () => {
    const raw = rawOf({ p: { fast: { model: HAIKU }, medium: { model: SONNET, variant: "high", candidates: [{ variant: "high", costRatio: 13 }, { variant: "xhigh" }] } } });
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    expect(collectPresetLadderNotices((raw as { presets: unknown }).presets)).toEqual([]);
  });

  it("lets the tier's own costRatio still win: a different own-rung price is then a candidates problem", () => {
    expect(candidatesProblem("medium", sonnetHigh({ costRatio: 4, candidates: [{ variant: "high", costRatio: 5 }] }))).toMatch(/has costRatio 5, not the tier's 4/);
  });

  it("keeps a list through loadConfig with no 'candidates are ignored' notice", () => {
    writeMeasured({ candidates: [{ variant: "high", costRatio: 5 }, { variant: "xhigh" }] });
    const cfg = loadConfig();
    expect(costOf(cfg, "anthropic", "medium")).toBe(5);
    expect(resolveCandidates("medium", cfg).map((rung) => rung.costRatio)).toEqual([5, 12]);
    expect(getConfigNotices().filter((n) => /candidates are ignored/.test(n.message))).toEqual([]);
  });

  it("is v2 only: on v1 an own-rung price other than the name default still makes the list ignored", () => {
    setConfigBuildHost(undefined);
    expect(candidatesProblem("medium", sonnetHigh({ candidates: [{ variant: "high", costRatio: 8 }] }))).toMatch(/has costRatio 8, not the tier's 5/);
    expect(candidatesProblem("medium", sonnetHigh({ candidates: [{ variant: "high", costRatio: 5 }] }))).toBeUndefined();
    setConfigBuildHost("v2");
    expect(candidatesProblem("medium", sonnetHigh({ candidates: [{ variant: "high", costRatio: 8 }] }))).toBeUndefined();
  });

  it("ignores an own-rung entry that is not usable, and the first own entry decides", () => {
    // Not a price: the tier keeps the table's (validation refuses the entry itself).
    expect(tierWithDefaults("medium", sonnetHigh({ candidates: [{ variant: "high", costRatio: 0 }] })).costRatio).toBe(4.8);
    const odd = sonnetHigh({ candidates: [{ model: 7 }, { variant: 3 }, { variant: "xhigh", costRatio: 30 }, { variant: "high", costRatio: 6 }, { variant: "high", costRatio: 9 }] as unknown as TierCandidate[] });
    expect(tierWithDefaults("medium", odd).costRatio).toBe(6);
    expect(tierWithDefaults("medium", sonnetHigh({ candidates: "x" as unknown as TierCandidate[] })).costRatio).toBe(4.8);
  });

  it("reads an unvalidated list safely: the validator still reports a bad entry with its own message", () => {
    const raw = rawOf({ p: { fast: { model: HAIKU }, medium: { model: SONNET, variant: "high", candidates: [null, { variant: "high", costRatio: 5 }] } } });
    expect(() => validateConfig(structuredClone(raw))).toThrow(/tiers\.json: 'p\.medium\.candidates\[0\]' must be an object/);
  });
});

describe("a candidate rung's costRatio: explicit > the tier's own rung > the table > the tier's", () => {
  const base = (over: Record<string, unknown> = {}): TierConfig =>
    ({ model: SONNET, variant: "high", effort: "high", ...over }) as TierConfig;
  const ladderOf = (medium: TierConfig) =>
    resolveCandidates("medium", mediumOnly(medium)).map((rung) => [rung.variant, rung.costRatio]);

  it("prices a rung of a covered model from the table, the tier's own rung at the tier's price", () => {
    expect(ladderOf(base({ candidates: [{ variant: "high" }, { variant: "xhigh" }, { variant: "max" }] }))).toEqual([
      ["high", 4.8],
      ["xhigh", 12],
      ["max", 29.5],
    ]);
  });

  it("keeps the tier's price on its own rung, explicit or the table's, never the table's for that variant", () => {
    expect(ladderOf(base({ costRatio: 9, candidates: [{ variant: "high" }, { variant: "xhigh" }] }))).toEqual([
      ["high", 9],
      ["xhigh", 12],
    ]);
    // The own rung of an effort-configured tier is found by (model, variant), as the validator finds it.
    expect(ladderOf(base({ model: OPUS, variant: "xhigh", effort: "xhigh", candidates: [{ variant: "xhigh" }, { variant: "max" }] }))).toEqual([
      ["xhigh", 17.8],
      ["max", 29.5],
    ]);
  });

  it("prices a rung of another covered model by its own family", () => {
    expect(ladderOf(base({ candidates: [{ variant: "high" }, { model: OPUS, variant: "xhigh" }] }))).toEqual([
      ["high", 4.8],
      ["xhigh", 17.8],
    ]);
  });

  it("lets an explicit costRatio win over the table", () => {
    expect(ladderOf(base({ candidates: [{ variant: "high" }, { variant: "xhigh", costRatio: 99 }] }))).toEqual([
      ["high", 4.8],
      ["xhigh", 99],
    ]);
  });

  it("inherits the tier's price for a rung the table does not cover", () => {
    expect(ladderOf(base({ candidates: [{ variant: "high" }, { variant: "fast-mode" }] }))).toEqual([
      ["high", 4.8],
      ["fast-mode", 4.8],
    ]);
    expect(ladderOf(base({ candidates: [{ variant: "high" }, { model: "openai/gpt-6.1-sol-fast", variant: "high" }, { model: "github-copilot/claude-sonnet-5", variant: "xhigh" }] }))).toEqual([
      ["high", 4.8],
      ["high", 4.8],
      ["xhigh", 4.8],
    ]);
  });

  it("is the tier's price for every rung without the v2 host", () => {
    setConfigBuildHost(undefined);
    expect(ladderOf(base({ candidates: [{ variant: "high" }, { variant: "xhigh" }, { model: OPUS, variant: "max" }] }))).toEqual([
      ["high", 5],
      ["xhigh", 5],
      ["max", 5],
    ]);
  });
});

describe("tierWithDefaults fills candidate prices as new objects and never mutates its input", () => {
  const frozen = <T extends object>(value: T): T => Object.freeze(value);

  it("replaces only the rungs that are not the tier's own, state no costRatio and have a table value", () => {
    const own = frozen({ variant: "high" });
    const covered = frozen({ variant: "xhigh" });
    const cross = frozen({ model: OPUS, variant: "xhigh" });
    const uncovered = frozen({ variant: "fast-mode" });
    const explicit = frozen({ variant: "max", costRatio: 50 });
    const candidates = frozen([own, covered, cross, uncovered, explicit]);
    const input = frozen({ model: SONNET, variant: "high", candidates }) as TierConfig;

    const out = tierWithDefaults("medium", input);

    expect(out.candidates).not.toBe(candidates);
    expect(out.candidates).toEqual([{ variant: "high" }, { variant: "xhigh", costRatio: 12 }, { model: OPUS, variant: "xhigh", costRatio: 17.8 }, { variant: "fast-mode" }, { variant: "max", costRatio: 50 }]);
    const [a, b, c, d, e] = out.candidates!;
    expect(a).toBe(own);
    expect(d).toBe(uncovered);
    expect(e).toBe(explicit);
    expect(b).not.toBe(covered);
    expect(c).not.toBe(cross);
    // The input is exactly what it was: arrays and entries are shared between merged layers.
    expect(candidates).toEqual([{ variant: "high" }, { variant: "xhigh" }, { model: OPUS, variant: "xhigh" }, { variant: "fast-mode" }, { variant: "max", costRatio: 50 }]);
    expect("costRatio" in covered).toBe(false);
    expect("costRatio" in cross).toBe(false);
    expect(input.costRatio).toBeUndefined();
  });

  it("keeps the very same candidates when no rung gets a price, and without the v2 host", () => {
    const candidates = frozen([frozen({ variant: "high" }), frozen({ variant: "fast-mode" })]);
    const input = frozen({ model: SONNET, variant: "high", candidates }) as TierConfig;
    expect(tierWithDefaults("medium", input).candidates).toBe(candidates);

    const priced = frozen({ model: SONNET, variant: "high", candidates: frozen([frozen({ variant: "high" }), frozen({ variant: "xhigh" })]) }) as TierConfig;
    setConfigBuildHost(undefined);
    expect(tierWithDefaults("medium", priced).candidates).toBe(priced.candidates);
  });

  it("leaves a tier without candidates, or with an empty list, as it is", () => {
    expect("candidates" in tierWithDefaults("medium", { model: SONNET, variant: "high" })).toBe(false);
    const empty: TierCandidate[] = [];
    expect(tierWithDefaults("medium", { model: SONNET, variant: "high", candidates: empty }).candidates).toBe(empty);
  });

  it("does not touch the arrays of the raw config it was built from", () => {
    const listed = [{ variant: "high" }, { variant: "xhigh" }];
    const raw = rawOf({ p: { fast: { model: HAIKU }, medium: { model: SONNET, variant: "high", candidates: listed }, heavy: { model: OPUS, variant: "xhigh" } } });
    const cfg = buildOf(raw);
    expect(listed).toEqual([{ variant: "high" }, { variant: "xhigh" }]);
    expect(cfg.presets.p!.medium!.candidates).toEqual([{ variant: "high" }, { variant: "xhigh", costRatio: 12 }]);
  });
});

describe("validation sees the resolved values (v2)", () => {
  const tiers = (medium: Record<string, unknown>, extra: Record<string, Record<string, unknown>> = {}) =>
    rawOf({ p: { fast: { model: HAIKU, variant: "medium", effort: "medium" }, medium, ...extra } });

  it("accepts a list whose table prices descend, which the tier's price alone would let through: a notice", () => {
    const raw = tiers({ model: SONNET, variant: "high", candidates: [{ variant: "high" }, { variant: "medium" }] });
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    expect(collectPresetLadderNotices((raw as { presets: unknown }).presets)).toHaveLength(1);
    // The same file on v1: both rungs cost the tier's 5, and there is nothing to say.
    setConfigBuildHost(undefined);
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    expect(collectPresetLadderNotices((raw as { presets: unknown }).presets)).toEqual([]);
    setConfigBuildHost("v1");
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    expect(collectPresetLadderNotices((raw as { presets: unknown }).presets)).toEqual([]);
  });

  it("accepts an ascending list of table prices", () => {
    const raw = tiers({ model: SONNET, variant: "medium", candidates: [{ variant: "medium" }, { variant: "high" }, { variant: "xhigh" }] });
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
  });

  it("accepts a cross-family list that descends (opus rung, then a sonnet rung) with a notice", () => {
    const raw = tiers({ model: OPUS, variant: "xhigh", candidates: [{ variant: "xhigh" }, { model: SONNET, variant: "high" }] });
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    const notices = collectPresetLadderNotices((raw as { presets: unknown }).presets);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ v2Only: true });
    expect(notices[0]!.message).toMatch(/^presets\.p\.medium\.candidates\[1\] has a lower capability score \(41\) than candidates\[0\] \(58\)/);
  });

  it.each([0, -1, "5", Number.NaN, Number.POSITIVE_INFINITY, null])("refuses a tier costRatio of %j", (value) => {
    const raw = tiers({ model: SONNET, variant: "high", costRatio: value });
    expect(() => validateConfig(structuredClone(raw))).toThrow(/tiers\.json: 'p\.medium\.costRatio' must be a number > 0 \(got /);
  });

  it("accepts a positive finite tier costRatio, and a missing one", () => {
    expect(() => validateConfig(structuredClone(tiers({ model: SONNET, variant: "high", costRatio: 0.5 })))).not.toThrow();
    expect(() => validateConfig(structuredClone(tiers({ model: SONNET, variant: "high" })))).not.toThrow();
  });

  it("does not validate the tier costRatio on v1: a bad one loads there, as before", () => {
    setConfigBuildHost(undefined);
    for (const value of [0, -1, "5"]) {
      expect(() => validateConfig(structuredClone(tiers({ model: SONNET, variant: "high", costRatio: value })))).not.toThrow();
    }
  });
});

describe("slice 2.0 (b): one price per (model, variant) within a preset", () => {
  /** `medium` is Sonnet high with no costRatio (table 4.8 on v2, name default 5 in 2.17.0); `heavy` quotes that pair. */
  const preset = (quoted: Record<string, unknown>, medium: Record<string, unknown> = {}) => ({
    p: {
      fast: { model: HAIKU, variant: "medium", effort: "medium" },
      medium: { model: SONNET, variant: "high", effort: "high", ...medium },
      heavy: { model: OPUS, variant: "xhigh", effort: "xhigh", candidates: [{ model: SONNET, variant: "high", ...quoted }, { variant: "xhigh" }] },
    },
  });

  it("does not throw when the difference exists only because one side is table-priced", () => {
    const raw = rawOf(preset({ costRatio: 5 }));
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    const cfg = buildOf(raw);
    // The one stated price (heavy's 5) applies to both sides, whichever tier asks.
    expect(costOf(cfg, "p", "medium")).toBe(5);
    expect(resolveCandidates("medium", cfg).map((rung) => rung.costRatio)).toEqual([5]);
    expect(resolveCandidates("heavy", cfg).map((rung) => rung.costRatio)).toEqual([5, 17.8]);
  });

  it("gives a table-priced candidate entry the price another tier states for it", () => {
    // medium states 11 for its own rung (Sonnet high) and lists Sonnet xhigh (table 12); heavy states 11 for Sonnet xhigh.
    // 2.17.0 priced both at 11 (the tier's), so the difference is the table's alone.
    const raw = rawOf({
      p: {
        fast: { model: HAIKU, variant: "medium", effort: "medium" },
        medium: { model: SONNET, variant: "high", effort: "high", costRatio: 11, candidates: [{ variant: "high" }, { variant: "xhigh" }] },
        heavy: { model: OPUS, variant: "xhigh", effort: "xhigh", candidates: [{ model: SONNET, variant: "xhigh", costRatio: 11 }, { variant: "xhigh" }] },
      },
    });
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    const cfg = buildOf(raw);
    expect(resolveCandidates("medium", cfg).map((rung) => rung.costRatio)).toEqual([11, 11]);
    expect(resolveCandidates("heavy", cfg).map((rung) => rung.costRatio)).toEqual([11, 17.8]);
  });

  it("M3: a list that 2.17.0 ignored (its own-rung price differed from the name default) is not a hard conflict on v2", () => {
    const raw = rawOf({
      P: {
        medium: { model: "openai/x", candidates: [{ costRatio: 4 }, { variant: "high" }] },
        heavy: { model: "openai/x", variant: "high", costRatio: 20 },
      },
    });
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    // On 2.17.0 (no host) it loads clean too.
    setConfigBuildHost(undefined);
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    setConfigBuildHost("v2");
    writeOverride({ presets: (raw as { presets: unknown }).presets, activePreset: "P" });
    const cfg = loadConfig();
    expect(cfg.activePreset).toBe("P");
    const notices = getConfigNotices().filter((n) => /one costRatio|2\.17\.0 prices/.test(n.message));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ v2Only: true });
    expect(notices[0]!.message).toMatch(/^presets\.P: \(model, variant\) = \(openai\/x, high\) costs 20 in 'heavy \(own rung\)' but 4 in 'medium\.candidates\[1\]'/);
    expect(notices[0]!.message).toMatch(/the stated price 20 applies to both/);
    expect(resolveCandidates("medium", cfg).map((rung) => rung.costRatio)).toEqual([4, 20]);
  });

  it("reports it as a v2-only config notice through loadConfig", () => {
    writeOverride({ presets: preset({ costRatio: 5 }), activePreset: "p" });
    const cfg = loadConfig();
    expect(cfg.activePreset).toBe("p");
    const notices = getConfigNotices().filter((n) => /2\.17\.0 prices/.test(n.message));
    expect(notices).toEqual([
      {
        message:
          "presets.p: (model, variant) = (anthropic/claude-sonnet-5-5, high) costs 5 in 'heavy.candidates[0]' but 4.8 in 'medium (own rung)', a difference that the 2.17.0 prices (no built-in Anthropic cost table, a candidates list used only next to a matching own rung) do not have; the stated price 5 applies to both",
        v2Only: true,
      },
    ]);
    expect(costOf(cfg, "p", "medium")).toBe(5);
    expect(resolveCandidates("heavy", cfg).map((rung) => rung.costRatio)).toEqual([5, 17.8]);
  });

  it("says nothing when both sides agree on the table price", () => {
    writeOverride({ presets: preset({ costRatio: 4.8 }), activePreset: "p" });
    loadConfig();
    expect(getConfigNotices().filter((n) => /cost table|one costRatio/.test(n.message))).toEqual([]);
  });

  it("still throws when the prices differ without the table too", () => {
    // 6 against the name default 5 (2.17.0) and against the table's 4.8 (now): a conflict either way.
    expect(() => validateConfig(structuredClone(rawOf(preset({ costRatio: 6 }))))).toThrow(
      /\(model, variant\) = \(anthropic\/claude-sonnet-5-5, high\) has costRatio 6 in 'heavy\.candidates\[0\]' but 4\.8 in 'medium \(own rung\)'; within a preset one \(model, variant\) has one costRatio/,
    );
    // The tier states 6, the quote says 5: a conflict with or without the table.
    expect(() => validateConfig(structuredClone(rawOf(preset({ costRatio: 5 }, { costRatio: 6 }))))).toThrow(/has costRatio 5 in 'heavy\.candidates\[0\]' but 6 in 'medium \(own rung\)'/);
  });

  it("drops the override key with a notice when the difference is a hard one", () => {
    writeOverride({ presets: preset({ costRatio: 6 }), activePreset: "p" });
    loadConfig();
    expect(getConfigNotices().some((n) => /one costRatio/.test(n.message))).toBe(true);
  });

  it("is unchanged on v1: no table, the 2.17.0 prices agree, so nothing to say or throw", () => {
    setConfigBuildHost(undefined);
    const raw = rawOf(preset({ costRatio: 5 }));
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    expect(() => validateConfig(structuredClone(rawOf(preset({ costRatio: 6 }))))).toThrow(/has costRatio 6 in 'heavy\.candidates\[0\]' but 5 in 'medium \(own rung\)'/);
    writeOverride({ presets: preset({ costRatio: 5 }), activePreset: "p" });
    loadConfig();
    expect(getConfigNotices().filter((n) => /cost table/.test(n.message))).toEqual([]);
  });
});

describe("slice 2.3: candidate order by capability score (v2)", () => {
  /** `medium` is Sonnet high (41), so xhigh is 50 and medium is lower; `fast-mode` has no score. 2.17.0 prices: all 5 unless stated. */
  const rawWith = (candidates: Array<Record<string, unknown>>) =>
    rawOf({ p: { fast: { model: HAIKU, variant: "medium", effort: "medium" }, medium: { model: SONNET, variant: "high", effort: "high", candidates } } });
  const presetsOf = (raw: Record<string, unknown>) => raw.presets;
  const noticesOf = (candidates: Array<Record<string, unknown>>) => collectPresetLadderNotices(presetsOf(rawWith(candidates)));

  const rows: Array<{
    name: string;
    list: Array<Record<string, unknown>>;
    v2: "ok" | "throw" | "notice";
    /** The same list without the table (v1, unset host): the 2.17.0 verdict. */
    legacy: "ok" | "throw";
  }> = [
    { name: "scores known, up, price down: ok", list: [{ variant: "high" }, { variant: "xhigh", costRatio: 1 }], v2: "ok", legacy: "throw" },
    { name: "scores known, up, price up: ok", list: [{ variant: "high" }, { variant: "xhigh", costRatio: 9 }], v2: "ok", legacy: "ok" },
    { name: "scores known, down, price down: throw", list: [{ variant: "xhigh", costRatio: 12 }, { variant: "high", costRatio: 5 }], v2: "throw", legacy: "throw" },
    { name: "scores known, down, legacy price flat: notice", list: [{ variant: "high" }, { variant: "medium" }], v2: "notice", legacy: "ok" },
    { name: "scores known, down, stated price not lower: notice", list: [{ variant: "xhigh" }, { variant: "high", costRatio: 5 }], v2: "notice", legacy: "ok" },
    { name: "a score unknown, legacy price down: throw", list: [{ variant: "fast-mode", costRatio: 9 }, { variant: "high", costRatio: 5 }], v2: "throw", legacy: "throw" },
    { name: "a score unknown, legacy flat, table price down: notice", list: [{ variant: "high" }, { variant: "xhigh" }, { variant: "fast-mode" }], v2: "notice", legacy: "ok" },
    { name: "a score unknown, nothing descends: ok", list: [{ variant: "high" }, { variant: "fast-mode", costRatio: 6 }], v2: "ok", legacy: "ok" },
  ];

  it.each(rows)("v2: $name", ({ list, v2 }) => {
    const raw = rawWith(list);
    if (v2 === "throw") {
      expect(() => validateConfig(structuredClone(raw))).toThrow(/candidates\[\d\]' has costRatio .+, lower than candidates\[\d\] \(.+\): candidates are listed in escalation order, so costRatio must not decrease/);
      return;
    }
    expect(() => validateConfig(structuredClone(raw))).not.toThrow();
    const notices = collectPresetLadderNotices(presetsOf(raw));
    expect(notices.length > 0).toBe(v2 === "notice");
    for (const notice of notices) expect(notice.v2Only).toBe(true);
  });

  it.each([undefined, "v1"] as const)("host %s: the 2.17.0 verdict and no notice, whatever the scores", (host) => {
    setConfigBuildHost(host);
    for (const { list, legacy } of rows) {
      const raw = rawWith(list);
      if (legacy === "throw") expect(() => validateConfig(structuredClone(raw))).toThrow(/escalation order, so costRatio must not decrease/);
      else expect(() => validateConfig(structuredClone(raw))).not.toThrow();
      expect(collectPresetLadderNotices(presetsOf(raw))).toEqual([]);
    }
  });

  it("every v2 throw is one 2.17.0 threw too, with its message (prices without the table)", () => {
    const list = [{ variant: "xhigh", costRatio: 12 }, { variant: "high", costRatio: 5 }];
    const message = (): string => {
      try {
        validateConfig(structuredClone(rawWith(list)));
      } catch (err) {
        return (err as Error).message;
      }
      return "";
    };
    const onV2 = message();
    setConfigBuildHost(undefined);
    expect(onV2).toBe(message());
    expect(onV2).toBe("tiers.json: 'p.medium.candidates[1]' has costRatio 5, lower than candidates[0] (12): candidates are listed in escalation order, so costRatio must not decrease");
  });

  it("names the weaker rung, and the table-only price descent, in a v2-only notice", () => {
    const weaker = noticesOf([{ variant: "high" }, { variant: "medium" }]);
    expect(weaker).toHaveLength(1);
    expect(weaker[0]).toMatchObject({ v2Only: true });
    expect(weaker[0]!.message).toMatch(/^presets\.p\.medium\.candidates\[1\] has a lower capability score \(\d+\) than candidates\[0\] \(41\)/);
    const price = noticesOf([{ variant: "high" }, { variant: "xhigh" }, { variant: "fast-mode" }]);
    expect(price).toHaveLength(1);
    expect(price[0]!.message).toMatch(/^presets\.p\.medium\.candidates\[2\] costs 4\.8, lower than candidates\[1\] \(12\), only because the built-in Anthropic cost table/);
  });

  it("says nothing of a list that is ignored (no own rung) or cannot be read", () => {
    expect(noticesOf([{ variant: "xhigh" }, { variant: "medium" }])).toEqual([]);
    expect(collectPresetLadderNotices({ p: { medium: { model: SONNET, variant: "high", candidates: [null, 3] } } })).toEqual([]);
    expect(collectPresetLadderNotices(undefined)).toEqual([]);
  });

  it("reaches the loaded config's notices, tagged v2Only", () => {
    writeMeasured({ candidates: [{ variant: "high" }, { variant: "medium" }] });
    const cfg = loadConfig();
    expect(cfg.presets.anthropic!.medium!.candidates).toHaveLength(2);
    const found = getConfigNotices().filter((n) => /capability score/.test(n.message));
    expect(found).toHaveLength(1);
    expect(found[0]!.v2Only).toBe(true);
  });
});

describe("loadConfig", () => {
  const costs = (cfg: RouterConfig, preset: string) => Object.fromEntries(Object.entries(cfg.presets[preset]!).map(([name, t]) => [name, t.costRatio]));

  it("prices the bundled presets 1 / 5 / 20 on v2: the tables do not cover their 5.6 models", () => {
    const cfg = loadConfig();
    expect(costs(cfg, "anthropic")).toEqual({ fast: 1, medium: 5, heavy: 20 });
    expect(costs(cfg, "hybrid")).toEqual({ fast: 1, medium: 5, heavy: 20 });
  });

  it("prices the anthropic preset on 5.5 models 1 / 4.8 / 17.8 and the hybrid heavy tier 10.2 on v2", () => {
    writeMeasured();
    const cfg = loadConfig();
    expect(costs(cfg, "anthropic")).toEqual({ fast: 1, medium: 4.8, heavy: 17.8 });
    expect(costs(cfg, "hybrid")).toEqual({ fast: 1, medium: 5, heavy: 10.2 });
  });

  it.each([undefined, "v1"] as const)("keeps 1 / 5 / 20 and 20 with the build host %s", (host) => {
    setConfigBuildHost(host);
    const cfg = loadConfig();
    expect(costs(cfg, "anthropic")).toEqual({ fast: 1, medium: 5, heavy: 20 });
    expect(costs(cfg, "hybrid")).toEqual({ fast: 1, medium: 5, heavy: 20 });
  });

  it("changes no other bundled tier: github-copilot, openai, google and zai price the same on both hosts", () => {
    const v2 = loadConfig();
    setConfigBuildHost(undefined);
    const v1 = loadConfig();
    const others = Object.keys(shipped.presets).filter((name) => name !== "anthropic" && name !== "hybrid");
    expect(others).toEqual(expect.arrayContaining(["github-copilot", "openai", "google", "zai"]));
    for (const name of others) expect(v2.presets[name], name).toEqual(v1.presets[name]);
    expect(costs(v1, "zai")).toEqual({ fast: 1, medium: 3, heavy: 6 });
    // The hybrid's other tiers and the anthropic fast tier price the same too.
    expect(v2.presets.hybrid!.fast).toEqual(v1.presets.hybrid!.fast);
    expect(v2.presets.hybrid!.medium).toEqual(v1.presets.hybrid!.medium);
    expect(v2.presets.anthropic!.fast).toEqual(v1.presets.anthropic!.fast);
  });

  it("states no costRatio for the bundled tiers the table prices; the Haiku tiers state 1, the table's value", () => {
    expect("costRatio" in shipped.presets.anthropic!.medium!).toBe(false);
    expect("costRatio" in shipped.presets.anthropic!.heavy!).toBe(false);
    expect("costRatio" in shipped.presets.hybrid!.heavy!).toBe(false);
    expect(shipped.presets.anthropic!.fast!.costRatio).toBe(1);
    expect(shipped.presets.hybrid!.fast!.costRatio).toBe(1);
    expect(tierWithDefaults("fast", { ...shipped.presets.anthropic!.fast!, costRatio: undefined }).costRatio).toBe(1);
  });

  it("rebuilds the config when the build host changes", () => {
    writeMeasured();
    const asV2 = loadConfig();
    expect(costOf(asV2, "anthropic", "heavy")).toBe(17.8);
    expect(loadConfig()).toBe(asV2);
    setConfigBuildHost(undefined);
    const asV1 = loadConfig();
    expect(asV1).not.toBe(asV2);
    expect(costOf(asV1, "anthropic", "heavy")).toBe(20);
    setConfigBuildHost("v2");
    const again = loadConfig();
    expect(again).not.toBe(asV1);
    expect(costOf(again, "anthropic", "heavy")).toBe(17.8);
  });

  it("lets an override's explicit costRatio win over the table", () => {
    writeMeasured({ costRatio: 7 });
    const cfg = loadConfig();
    expect(costs(cfg, "anthropic")).toEqual({ fast: 1, medium: 7, heavy: 17.8 });
    expect(getConfigNotices().filter((n) => /costRatio/.test(n.message))).toEqual([]);
  });

  it("prices an override that changes a tier's variant by the new rung", () => {
    writeMeasured({ variant: "xhigh", effort: "xhigh" });
    expect(costOf(loadConfig(), "anthropic", "medium")).toBe(12);
  });

  it.each([0, -1, "5"])("drops an invalid tier costRatio (%j) from an override with a notice; the tier gets the table's value", (value) => {
    writeMeasured({ costRatio: value });
    const cfg = loadConfig();
    expect(costOf(cfg, "anthropic", "medium")).toBe(4.8);
    expect(costOf(cfg, "anthropic", "heavy")).toBe(17.8);
    const notices = getConfigNotices().filter((n) => /costRatio/.test(n.message));
    expect(notices.length).toBeGreaterThan(0);
    expect(notices[0]!.message).toMatch(/must be a number > 0/);
  });

  it("does not drop it on v1, which never checked the tier's costRatio", () => {
    setConfigBuildHost(undefined);
    writeMeasured({ costRatio: 0 });
    const cfg = loadConfig();
    expect(getConfigNotices().filter((n) => /costRatio/.test(n.message))).toEqual([]);
    expect(costOf(cfg, "anthropic", "medium")).toBe(0);
  });
});

describe("the protocol line", () => {
  it("renders the table prices: (4.8x) for Sonnet high, (17.8x) for Opus xhigh and (2.3x) for Sonnet medium", () => {
    const high = buildOf(rawOf({ p: { fast: { model: HAIKU, variant: "medium", effort: "medium" }, medium: { model: SONNET, variant: "high", effort: "high" }, heavy: { model: OPUS, variant: "xhigh", effort: "xhigh" } } }));
    expect(buildDelegationProtocol(high)).toContain("@fast=claude-haiku-5-5/medium(1x) @medium=claude-sonnet-5-5/high(4.8x) @heavy=claude-opus-5-5/xhigh(17.8x)");
    const medium = buildOf(rawOf({ p: { fast: { model: HAIKU, variant: "medium", effort: "medium" }, medium: { model: SONNET, variant: "medium", effort: "medium" }, heavy: { model: OPUS, variant: "xhigh", effort: "xhigh" } } }));
    expect(buildDelegationProtocol(medium)).toContain("@medium=claude-sonnet-5-5/medium(2.3x)");
  });

  it("is the 1x, 5x and 20x of the name defaults without the v2 host", () => {
    setConfigBuildHost(undefined);
    const cfg = buildOf(rawOf({ p: { fast: { model: HAIKU, variant: "medium" }, medium: { model: SONNET, variant: "high" }, heavy: { model: OPUS, variant: "xhigh" } } }));
    expect(buildDelegationProtocol(cfg)).toContain("@fast=claude-haiku-5-5/medium(1x) @medium=claude-sonnet-5-5/high(5x) @heavy=claude-opus-5-5/xhigh(20x)");
  });
});

describe("the escalation ladder, priced from the loaded config", () => {
  const policyOf = (costMultiple: number): EscalatePolicy => ({ ladder: ["fast", "medium", "heavy"], floorTier: null, maxAttemptsPerTier: 1, maxTotalAttempts: 4, costMultiple });

  /** Every attempt fails; each is charged its tier's costRatio. The tiers run, then the reason the ladder gave up. */
  function walk(cfg: RouterConfig, preset: string, start: string, costMultiple = 4): string[] {
    const policy = policyOf(costMultiple);
    const tiers = cfg.presets[preset]!;
    let state = newLadderState(start, policy);
    const trace: string[] = [];
    for (let i = 0; i < 10; i++) {
      state = recordAttempt(state, tiers[state.currentTier]!.costRatio);
      trace.push(state.currentTier);
      const action = nextAction(state, { pass: false, reasons: ["failed"] }, policy);
      if (action.action === "give_up") return [...trace, action.reason!];
      state = advance(state, action);
    }
    throw new Error("the ladder did not stop");
  }

  const hybrid = (): RouterConfig => buildOf({ ...structuredClone(measured), activePreset: "hybrid" });
  const anthropic = (): RouterConfig => buildOf({ ...structuredClone(measured), activePreset: "anthropic" });

  it("hybrid on v2 (5, 5, then heavy 10.2): 20.2 is over the ceiling of 20, so it gives up on cost after one heavy attempt", () => {
    expect(walk(hybrid(), "hybrid", "medium")).toEqual(["medium", "medium", "heavy", "cost ceiling exceeded"]);
  });

  it("anthropic on v2: from medium (4.8, 9.6, 27.4 > 19.2) and from fast (1, 2, 6.8 > 4) it gives up on cost", () => {
    expect(walk(anthropic(), "anthropic", "medium")).toEqual(["medium", "medium", "heavy", "cost ceiling exceeded"]);
    expect(walk(anthropic(), "anthropic", "fast")).toEqual(["fast", "fast", "medium", "cost ceiling exceeded"]);
  });

  it("anthropic from medium with multiple 6 (ceiling 28.8 covers 27.4): heavy runs twice, then the attempt cap, on both hosts", () => {
    expect(walk(anthropic(), "anthropic", "medium", 6)).toEqual(["medium", "medium", "heavy", "heavy", "max total attempts (4) reached"]);
    setConfigBuildHost(undefined);
    expect(walk(anthropic(), "anthropic", "medium", 6)).toEqual(["medium", "medium", "heavy", "heavy", "max total attempts (4) reached"]);
  });

  it("hybrid on v1 (heavy costs 20) gives up on cost, as before", () => {
    setConfigBuildHost(undefined);
    expect(walk(hybrid(), "hybrid", "medium")).toEqual(["medium", "medium", "heavy", "cost ceiling exceeded"]);
  });
});

describe("the cost advisor", () => {
  const model = (ref: string): AdvisorCatalogModel => {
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
    };
  };

  it("counts the stock anthropic tiers of a loadConfig-built v2 config as bundled: listed, never notified", () => {
    writeOverride({ routing: {} });
    const cfg = loadConfig();
    expect(cfg.activePreset).toBe("anthropic");
    expect(costOf(cfg, "anthropic", "medium")).toBe(5);
    const { medium, heavy } = cfg.presets.anthropic!;
    const findings = runAdvisor(cfg, { agents: [] }, [model(medium!.model), model(heavy!.model), model(HAIKU)]);
    const effort = findings.filter((f) => f.id === "variant-effort");
    expect(effort.map((f) => f.subject).sort()).toEqual(["fast", "heavy", "medium"]);
    expect(effort.every((f) => f.bundledTier && !f.notify)).toBe(true);
  });

  it("notifies again once an override changes the tier's price", () => {
    writeOverride({ routing: {}, presets: { anthropic: { medium: { costRatio: 6 } } } });
    const cfg = loadConfig();
    const { medium, heavy } = cfg.presets.anthropic!;
    const findings = runAdvisor(cfg, { agents: [] }, [model(medium!.model), model(heavy!.model), model(HAIKU)]);
    const byTier = new Map(findings.filter((f) => f.id === "variant-effort").map((f) => [f.subject, f]));
    expect(byTier.get("medium")).toMatchObject({ bundledTier: false, notify: true });
    expect(byTier.get("heavy")).toMatchObject({ bundledTier: true, notify: false });
  });
});

describe("roles mode on the bundled presets (v2)", () => {
  const cases = [
    ...Object.keys(shipped.presets).map((preset) => [preset, "as shipped", shipped] as const),
    ...Object.keys(MEASURED).map((preset) => [preset, "on 5.5 models", measured] as const),
  ];

  it.each(cases)("%s %s: no preset cost order is inverted, so no role is disabled for it", (preset, _label, raw) => {
    const cfg = buildOf({ ...structuredClone(raw), activePreset: preset, routing: { delegation: "roles" } });
    const table = resolveRoleTable(cfg, "v2");
    expect(table.issues.filter((issue) => /cheaper than/.test(issue.message))).toEqual([]);
    expect(table.roles.size).toBeGreaterThan(0);
    const tiers = cfg.presets[preset]!;
    expect(tiers.fast!.costRatio!).toBeLessThanOrEqual(tiers.medium!.costRatio!);
    expect(tiers.medium!.costRatio!).toBeLessThanOrEqual(tiers.heavy!.costRatio!);
  });
});

describe("scores: the capability table through the config accessors", () => {
  /** Own rung `custom` (no effort level) at effort high; the others are looked up by their variant only. */
  const ladderTier = (): TierConfig =>
    ({
      model: SONNET,
      variant: "custom",
      effort: "high",
      candidates: [{ variant: "custom" }, { variant: "xhigh" }, { model: OPUS, variant: "max" }, { variant: "turbo" }],
    }) as TierConfig;

  it("v2: scores a rung by family and variant, else the effort it is given", () => {
    expect(rungCapabilityScore(SONNET, "high")).toBe(41);
    expect(rungCapabilityScore(OPUS, undefined, "xhigh")).toBe(58);
    expect(rungCapabilityScore(HAIKU, "medium", "low")).toBe(25);
    expect(rungCapabilityScore(SONNET, "fast-mode")).toBeUndefined();
    expect(rungCapabilityScore("github-copilot/claude-sonnet-5", "high")).toBeUndefined();
  });

  it("v2: a tier is scored by its own (model, variant, effort)", () => {
    expect(tierCapabilityScore({ model: SONNET, variant: "high", effort: "high" })).toBe(41);
    expect(tierCapabilityScore({ model: SONNET, variant: "custom", effort: "xhigh" })).toBe(50);
    expect(tierCapabilityScore({ model: "openai/gpt-6.1-sol-fast", variant: "high" })).toBeUndefined();
  });

  it("v2: resolveCandidateScores is index-aligned with resolveCandidates; the own rung reads the tier's effort, the others their variant only", () => {
    const cfg = mediumOnly(ladderTier());
    const scores = resolveCandidateScores("medium", cfg);
    expect(scores).toEqual([41, 50, 59, undefined]);
    expect(scores).toHaveLength(resolveCandidates("medium", cfg).length);
    expect(Object.isFrozen(scores)).toBe(true);
  });

  it("v2: a tier without a usable list has one score, its own; an unknown tier has none", () => {
    expect(resolveCandidateScores("medium", mediumOnly({ model: OPUS, variant: "xhigh", effort: "xhigh" }))).toEqual([58]);
    expect(resolveCandidateScores("medium", mediumOnly({ model: OPUS, variant: "xhigh", candidates: [] }))).toEqual([58]);
    // A list without the own rung is ignored: the ladder, and so the scores, are the own rung alone.
    const ignored = mediumOnly({ model: OPUS, variant: "xhigh", candidates: [{ variant: "max" }] });
    expect(resolveCandidates("medium", ignored)).toHaveLength(1);
    expect(resolveCandidateScores("medium", ignored)).toEqual([58]);
    expect(resolveCandidateScores("heavy", ignored)).toEqual([]);
    expect(resolveCandidateScores("constructor", ignored)).toEqual([]);
  });

  it("v2: the anthropic tiers on 5.5 models score 25 (Haiku medium), 41 (Sonnet high) and 58 (Opus xhigh)", () => {
    writeMeasured();
    const cfg = loadConfig();
    expect(["fast", "medium", "heavy"].map((name) => resolveCandidateScores(name, cfg))).toEqual([[25], [41], [58]]);
  });

  it("v2: of the bundled anthropic tiers only Haiku is scored; the 5.6 ones are not covered", () => {
    const cfg = loadConfig();
    expect(["fast", "medium", "heavy"].map((name) => resolveCandidateScores(name, cfg))).toEqual([[25], [undefined], [undefined]]);
  });

  it.each([undefined, "v1"] as const)("with the build host %s every accessor is undefined, still index-aligned", (host) => {
    setConfigBuildHost(host);
    expect(rungCapabilityScore(SONNET, "high")).toBeUndefined();
    expect(tierCapabilityScore({ model: SONNET, variant: "high", effort: "high" })).toBeUndefined();
    const cfg = mediumOnly(ladderTier());
    expect(resolveCandidateScores("medium", cfg)).toEqual([undefined, undefined, undefined, undefined]);
    expect(resolveCandidateScores("medium", cfg)).toHaveLength(resolveCandidates("medium", cfg).length);
    expect(resolveCandidateScores("heavy", cfg)).toEqual([]);
  });
});
