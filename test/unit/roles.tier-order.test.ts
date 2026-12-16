/**
 * Slice 2.4: the tier order of a preset (`presetTierOrderDetail`, so role ranges, the health ladder and the graders) is
 * the `costRatio` order, and on OpenCode v2 its tiers with a capability score are re-sorted by it among the slots they
 * already occupy. An unscored tier keeps its slot, and a re-sort that would put `fast`/`medium`/`heavy` against their
 * names is refused: it must never cost a role.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyTierDefaults, resolveActiveTiers, setConfigBuildHost, validateConfig, type Preset, type RouterConfig, type TierConfig } from "../../src/router/config";
import { presetTierOrder, presetTierOrderDetail, resolveRoleTable } from "../../src/router/roles";

const shipped = JSON.parse(readFileSync(join(process.cwd(), "tiers.json"), "utf-8")) as Record<string, unknown> & {
  presets: Record<string, Record<string, TierConfig>>;
};

const HAIKU = "anthropic/claude-haiku-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const OPUS = "anthropic/claude-opus-5-5";
/** No capability score in the built-in table. */
const OTHER = "openai/gpt-6.1-sol-fast";

beforeEach(() => setConfigBuildHost("v2"));
afterEach(() => setConfigBuildHost(undefined));

const tier = (t: Partial<TierConfig> & { model: string }): TierConfig => ({ description: "test tier", whenToUse: ["testing"], ...t }) as TierConfig;

/** A preset of tiers by name with their rung and `costRatio`. */
function presetOf(spec: Record<string, [model: string, variant: string | undefined, costRatio: number | undefined]>): Preset {
  return Object.fromEntries(
    Object.entries(spec).map(([name, [model, variant, costRatio]]) => [
      name,
      tier({ model, ...(variant === undefined ? {} : { variant }), ...(costRatio === undefined ? {} : { costRatio }) }),
    ]),
  );
}

/** A roles-mode config of one preset, completed as loadConfig does. */
function rolesConfig(preset: Preset): RouterConfig {
  const cfg = validateConfig(structuredClone({ ...shipped, presets: { p: preset }, activePreset: "p", routing: { delegation: "roles" } }));
  applyTierDefaults(cfg);
  return cfg;
}

describe("presetTierOrderDetail on OpenCode v2", () => {
  it("re-sorts the scored tiers by capability score among the slots they occupy", () => {
    // By cost: mini (2), strong (5), weak (10); by score: Haiku 25, Opus 58, Sonnet 41.
    const preset = presetOf({ mini: [HAIKU, "medium", 2], strong: [OPUS, "xhigh", 5], weak: [SONNET, "high", 10] });
    expect(presetTierOrderDetail(preset)).toEqual({ order: ["mini", "weak", "strong"], by: "capability" });
    expect(presetTierOrder(preset)).toEqual(["mini", "weak", "strong"]);
  });

  it("keeps the slot of a tier without a score, and breaks a score tie by cost then listing order", () => {
    const preset = presetOf({
      top: [OPUS, "xhigh", 1],
      odd: [OTHER, undefined, 3],
      mid: [SONNET, "high", 5],
      low: [HAIKU, "medium", 9],
    });
    // Cost order: top, odd, mid, low. The scored slots are 0, 2 and 3; the unscored `odd` stays at slot 1.
    expect(presetTierOrderDetail(preset)).toEqual({ order: ["low", "odd", "mid", "top"], by: "capability" });
    const tied = presetOf({ b: [SONNET, "high", 7], a: [SONNET, "high", 7], c: [HAIKU, "medium", 9] });
    expect(presetTierOrderDetail(tied).order).toEqual(["c", "b", "a"]);
  });

  it("is the cost order when fewer than two tiers have a score", () => {
    const preset = presetOf({ a: [OTHER, undefined, 4], b: [SONNET, "high", 1], c: [OTHER, "x", 9] });
    expect(presetTierOrderDetail(preset)).toEqual({ order: ["b", "a", "c"], by: "costRatio" });
  });

  it("is the listing order when a tier has no costRatio", () => {
    const preset = presetOf({ heavy: [OPUS, "xhigh", 20], fast: [HAIKU, "medium", undefined] });
    expect(presetTierOrderDetail(preset)).toEqual({ order: ["heavy", "fast"], by: "listing" });
  });

  it("refuses a re-sort that would invert fast/medium/heavy, keeps the cost order and says which pair", () => {
    // Priced fast < medium < heavy, but the scores run the other way: the order stays by cost.
    const preset = presetOf({ fast: [OPUS, "xhigh", 1], medium: [SONNET, "high", 5], heavy: [HAIKU, "medium", 9] });
    expect(presetTierOrderDetail(preset)).toEqual({ order: ["fast", "medium", "heavy"], by: "costRatio", kept: ["fast", "medium"] });
  });

  it("orders a preset by capability when only the costRatio order inverts the names", () => {
    const preset = presetOf({ fast: [HAIKU, "medium", 10], medium: [SONNET, "high", 5], heavy: [OPUS, "xhigh", 1] });
    expect(presetTierOrderDetail(preset)).toEqual({ order: ["fast", "medium", "heavy"], by: "capability", costInverted: ["fast", "medium"] });
  });

  it("does not mutate the preset and returns a fresh array", () => {
    const preset = presetOf({ mini: [HAIKU, "medium", 2], strong: [OPUS, "xhigh", 5], weak: [SONNET, "high", 10] });
    const before = JSON.stringify(preset);
    const a = presetTierOrder(preset);
    a.reverse();
    expect(presetTierOrder(preset)).toEqual(["mini", "weak", "strong"]);
    expect(JSON.stringify(preset)).toBe(before);
  });
});

describe.each([undefined, "v1"] as const)("presetTierOrderDetail with the build host %s", (host) => {
  it("is the costRatio order, whatever the scores would say", () => {
    setConfigBuildHost(host);
    const preset = presetOf({ mini: [HAIKU, "medium", 2], strong: [OPUS, "xhigh", 5], weak: [SONNET, "high", 10] });
    expect(presetTierOrderDetail(preset)).toEqual({ order: ["mini", "strong", "weak"], by: "costRatio" });
    const inverted = presetOf({ fast: [OPUS, "xhigh", 1], medium: [SONNET, "high", 5], heavy: [HAIKU, "medium", 9] });
    expect(presetTierOrderDetail(inverted)).toEqual({ order: ["fast", "medium", "heavy"], by: "costRatio" });
  });
});

describe("every bundled preset", () => {
  it.each(Object.keys(shipped.presets))("%s keeps its order on v2", (name) => {
    const live = (host: "v2" | undefined): string[] => {
      setConfigBuildHost(host);
      const cfg = validateConfig(structuredClone({ ...shipped, activePreset: name }));
      applyTierDefaults(cfg);
      return presetTierOrder(resolveActiveTiers(cfg));
    };
    const v2 = live("v2");
    expect(v2).toEqual(live(undefined));
    expect(v2).toEqual(["fast", "medium", "heavy"]);
  });
});

describe("the role table", () => {
  it("never loses a role to the capability order: an inversion falls back to the cost order, with one issue", () => {
    const cfg = rolesConfig(presetOf({ fast: [OPUS, "xhigh", 1], medium: [SONNET, "high", 5], heavy: [HAIKU, "medium", 9] }));
    const table = resolveRoleTable(cfg, "v2");
    expect(table.roles.size).toBeGreaterThan(0);
    const issues = table.issues.filter((issue) => /capability score/.test(issue.message));
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toBe(
      "preset p: ordering its tiers by capability score would make medium weaker than fast, against the tier names role ranges and floors use; the costRatio order is kept",
    );
    // The same roles as without the capability scores.
    setConfigBuildHost(undefined);
    expect([...resolveRoleTable(cfg, "v2").roles.keys()]).toEqual([...table.roles.keys()]);
  });

  it("says nothing when the cost order is itself inverted: the pinned cost message disables the role as before", () => {
    // Cost order heavy < medium < fast, and every score agrees with that: the capability order is the same inversion.
    const cfg = rolesConfig(presetOf({ fast: [OPUS, "xhigh", 10], medium: [SONNET, "high", 5], heavy: [HAIKU, "medium", 1] }));
    const table = resolveRoleTable(cfg, "v2");
    expect(table.issues.filter((issue) => /capability score/.test(issue.message))).toEqual([]);
    expect(table.issues.some((issue) => /cheaper than/.test(issue.message))).toBe(true);
    // Exactly the roles, and the messages, the cost order alone gave.
    setConfigBuildHost(undefined);
    const before = resolveRoleTable(cfg, "v2");
    expect([...table.roles.keys()]).toEqual([...before.roles.keys()]);
    expect(table.issues.map((issue) => issue.message)).toEqual(before.issues.map((issue) => issue.message));
  });

  it("keeps a role the cost order disabled when the scores order the names correctly, with one notice", () => {
    const cfg = rolesConfig(presetOf({ fast: [HAIKU, "medium", 10], medium: [SONNET, "high", 5], heavy: [OPUS, "xhigh", 1] }));
    const table = resolveRoleTable(cfg, "v2");
    expect(table.issues.filter((issue) => /cheaper than/.test(issue.message))).toEqual([]);
    const notices = table.issues.filter((issue) => /costs less than/.test(issue.message));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.message).toBe(
      "presets.p: `medium` costs less than `fast` (5x vs 10x); roles stay on because capability scores order them correctly — check the costRatio.",
    );
    // v1 and an unset host: the cost order alone, no notice.
    for (const host of [undefined, "v1"] as const) {
      setConfigBuildHost(host);
      const before = resolveRoleTable(cfg, "v2");
      expect(before.issues.some((issue) => /cheaper than/.test(issue.message))).toBe(true);
      expect(before.issues.filter((issue) => /costs less than/.test(issue.message))).toEqual([]);
      expect(table.roles.size).toBeGreaterThan(before.roles.size);
      for (const name of before.roles.keys()) expect(table.roles.has(name)).toBe(true);
    }
  });

  it("has no such notice when the cost order is fine, or the capability order is refused", () => {
    const fine = rolesConfig(presetOf({ fast: [HAIKU, "medium", 1], medium: [SONNET, "high", 5], heavy: [OPUS, "xhigh", 20] }));
    expect(resolveRoleTable(fine, "v2").issues.filter((issue) => /costs less than/.test(issue.message))).toEqual([]);
    const refused = rolesConfig(presetOf({ fast: [OPUS, "xhigh", 1], medium: [SONNET, "high", 5], heavy: [HAIKU, "medium", 9] }));
    expect(resolveRoleTable(refused, "v2").issues.filter((issue) => /costs less than/.test(issue.message))).toEqual([]);
  });

  it("leaves the bundled presets without a capability or cost-order notice", () => {
    for (const name of Object.keys(shipped.presets)) {
      const cfg = validateConfig(structuredClone({ ...shipped, activePreset: name, routing: { delegation: "roles" } }));
      applyTierDefaults(cfg);
      expect(resolveRoleTable(cfg, "v2").issues.filter((issue) => /capability scores? |costs less than/.test(issue.message))).toEqual([]);
    }
  });
});
