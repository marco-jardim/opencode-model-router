import { describe, expect, it } from "vitest";
import { EFFORT_LEVELS } from "../../src/router/config";
import {
  ANTHROPIC_CAPABILITY_TABLE,
  ANTHROPIC_COST_TABLE,
  anthropicCostFamily,
  costEffortKey,
  defaultAnthropicCapability,
  defaultAnthropicCostRatio,
} from "../../src/router/cost-table";

// Artificial Analysis Intelligence Index v5.0.2, fetched 2026-12-16: cost per task at list price normalized to
// Haiku 5.5 medium = 1 (one decimal), and the index score as published.
const COST = {
  haiku: { low: 0.4, medium: 1, high: 1.9, xhigh: 3.2, max: 5.5 },
  sonnet: { low: 1.5, medium: 2.3, high: 4.8, xhigh: 12, max: 29.5 },
  opus: { low: 2.9, medium: 7.2, high: 10.2, xhigh: 17.8, max: 29.5 },
  fable: { low: 9.1, medium: 11.2, high: 26.7, xhigh: 43.6, max: 78.1 },
} as const;

const SCORE = {
  haiku: { low: 19, medium: 25, high: 30, xhigh: 35, max: 37 },
  sonnet: { low: 26, medium: 31, high: 41, xhigh: 50, max: 55 },
  opus: { low: 35, medium: 48, high: 52, xhigh: 58, max: 59 },
  fable: { low: 54, medium: 56, high: 62, xhigh: 62, max: 65 },
} as const;

type Family = keyof typeof COST;
const FAMILIES = Object.keys(COST) as Family[];
const MODELS: Record<Family, string> = {
  haiku: "anthropic/claude-haiku-5-5",
  sonnet: "anthropic/claude-sonnet-5-5",
  opus: "anthropic/claude-opus-5-5",
  fable: "anthropic/claude-fable-5-2",
};

describe.each([
  ["ANTHROPIC_COST_TABLE", ANTHROPIC_COST_TABLE, COST],
  ["ANTHROPIC_CAPABILITY_TABLE", ANTHROPIC_CAPABILITY_TABLE, SCORE],
] as const)("%s", (_name, table, expected) => {
  it("holds the 20 cells of the Artificial Analysis data, one row per family", () => {
    expect(table).toEqual(expected);
    expect(Object.keys(table)).toEqual(["haiku", "sonnet", "opus", "fable"]);
  });

  it.each(FAMILIES)("the %s row has exactly the effort levels, lowest first", (family) => {
    expect(Object.keys(table[family])).toEqual([...EFFORT_LEVELS]);
  });

  it("is frozen at every level", () => {
    expect(Object.isFrozen(table)).toBe(true);
    for (const row of Object.values(table)) expect(Object.isFrozen(row)).toBe(true);
  });

  it("never decreases as the effort rises, within each family", () => {
    for (const family of FAMILIES) {
      const values = EFFORT_LEVELS.map((level) => table[family][level]);
      expect(values, family).toEqual([...values].sort((a, b) => a - b));
    }
  });
});

describe("measured facts the tables carry", () => {
  it("Sonnet at max scores below Opus at xhigh", () => {
    expect(ANTHROPIC_CAPABILITY_TABLE.sonnet.max).toBeLessThan(ANTHROPIC_CAPABILITY_TABLE.opus.xhigh);
  });

  it("Opus at low scores above Sonnet at medium", () => {
    expect(ANTHROPIC_CAPABILITY_TABLE.opus.low).toBeGreaterThan(ANTHROPIC_CAPABILITY_TABLE.sonnet.medium);
  });

  it("Fable at low scores below Opus at xhigh", () => {
    expect(ANTHROPIC_CAPABILITY_TABLE.fable.low).toBeLessThan(ANTHROPIC_CAPABILITY_TABLE.opus.xhigh);
  });

  it("Haiku 5.5 at medium is the unit of the cost table", () => {
    expect(ANTHROPIC_COST_TABLE.haiku.medium).toBe(1);
  });
});

describe("anthropicCostFamily", () => {
  it.each([
    ["anthropic/claude-haiku-5-5", "haiku"],
    ["anthropic/claude-sonnet-5-5", "sonnet"],
    ["anthropic/claude-opus-5-5", "opus"],
    ["anthropic/claude-fable-5-2", "fable"],
    ["anthropic/claude-haiku-5-5-20260922", "haiku"],
    ["anthropic/claude-sonnet-5-5-20260922", "sonnet"],
    ["anthropic/claude-opus-5-5-20260922", "opus"],
    ["anthropic/claude-fable-5-2-20260922", "fable"],
    ["anthropic/claude-opus-5-5-latest", "opus"],
  ])("%s is %s (a measured version, optionally dated)", (model, family) => {
    expect(anthropicCostFamily(model)).toBe(family);
  });

  it.each([
    "anthropic/claude-haiku-4-5",
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-opus-4-1",
    "anthropic/claude-opus-4-8",
    "anthropic/claude-opus-9",
    "anthropic/claude-fable-5-1",
    "anthropic/claude-fable-6-0",
    "anthropic/claude-sonnet-5",
    "anthropic/claude-sonnet-5-4",
    "anthropic/claude-sonnet-5-50",
    "anthropic/claude-sonnet-5-5-1",
    "anthropic/claude-haiku-5-2",
    "anthropic/claude-fable-5-5",
    "anthropic/claude-opus-5-5-2026",
  ])("%s is another version than the measured ones: not a table model", (model) => {
    expect(anthropicCostFamily(model)).toBeUndefined();
  });

  it.each([
    "anthropic/claude-3-5-sonnet",
    "anthropic/claude-3-5-haiku-20241022",
    "anthropic/claude-mythos-5",
    "anthropic/claude-sonnet",
    "anthropic/sonnet-5-5",
    "anthropic/",
    "claude-sonnet-5-5",
    "github-copilot/claude-sonnet-5",
    "github-copilot/claude-haiku-4.5",
    "openrouter/anthropic/claude-sonnet-5-5",
    "Anthropic/claude-sonnet-5-5",
    "anthropic/Claude-Sonnet-5-5",
    "openai/gpt-6.1-sol-fast",
    "",
  ])("%j is not a table model", (model) => {
    expect(anthropicCostFamily(model)).toBeUndefined();
  });

  it("is not fooled by a non-string", () => {
    expect(anthropicCostFamily(undefined)).toBeUndefined();
    expect(anthropicCostFamily(null)).toBeUndefined();
    expect(anthropicCostFamily(5)).toBeUndefined();
    expect(anthropicCostFamily({})).toBeUndefined();
  });
});

describe("costEffortKey", () => {
  it.each(EFFORT_LEVELS)("a variant that is the effort level %s is the key", (level) => {
    expect(costEffortKey(level, undefined)).toBe(level);
  });

  it("the variant wins over the effort", () => {
    expect(costEffortKey("high", "low")).toBe("high");
  });

  it("the effort is the key when the variant is no effort level", () => {
    expect(costEffortKey("fast", "xhigh")).toBe("xhigh");
    expect(costEffortKey(undefined, "max")).toBe("max");
    expect(costEffortKey("", "medium")).toBe("medium");
  });

  it("is case-sensitive", () => {
    expect(costEffortKey("High", undefined)).toBeUndefined();
    expect(costEffortKey("XHIGH", "Low")).toBeUndefined();
    expect(costEffortKey("High", "low")).toBe("low");
  });

  it("is undefined when neither is an effort level, or not a string", () => {
    expect(costEffortKey(undefined, undefined)).toBeUndefined();
    expect(costEffortKey("thinking", "ultra")).toBeUndefined();
    expect(costEffortKey(3, null)).toBeUndefined();
    // Own keys of the table row only: no prototype names.
    expect(costEffortKey("constructor", "toString")).toBeUndefined();
  });
});

describe.each([
  ["defaultAnthropicCostRatio", defaultAnthropicCostRatio, COST],
  ["defaultAnthropicCapability", defaultAnthropicCapability, SCORE],
] as const)("%s", (_name, lookup, expected) => {
  for (const family of FAMILIES) {
    for (const level of EFFORT_LEVELS) {
      it(`${family} at ${level} is ${expected[family][level]} (by variant and by effort)`, () => {
        expect(lookup(MODELS[family], level, undefined)).toBe(expected[family][level]);
        expect(lookup(MODELS[family], undefined, level)).toBe(expected[family][level]);
      });
    }
  }

  it("is undefined for an uncovered model or an uncovered effort", () => {
    expect(lookup("github-copilot/claude-sonnet-5", "high", "high")).toBeUndefined();
    expect(lookup("openai/gpt-6.1-sol-fast", "high", "high")).toBeUndefined();
    expect(lookup("anthropic/claude-sonnet-5-5", undefined, undefined)).toBeUndefined();
    expect(lookup("anthropic/claude-sonnet-5-5", "turbo", undefined)).toBeUndefined();
  });
});

describe("the bundled rungs", () => {
  it("are priced 1 (Haiku medium), 4.8 (Sonnet high), 17.8 (Opus xhigh) and 10.2 (Opus high)", () => {
    expect(defaultAnthropicCostRatio("anthropic/claude-haiku-5-5", "medium", "medium")).toBe(1);
    expect(defaultAnthropicCostRatio("anthropic/claude-sonnet-5-5", "high", "high")).toBe(4.8);
    expect(defaultAnthropicCostRatio("anthropic/claude-opus-5-5", "xhigh", "xhigh")).toBe(17.8);
    expect(defaultAnthropicCostRatio("anthropic/claude-opus-5-5", "high", "high")).toBe(10.2);
  });
});
