/**
 * Built-in tables for Anthropic models, keyed by (model family, effort level). OpenCode v2 only: `config.ts`
 * consults them when the config is built for the v2 host and falls back to the conventional per-tier defaults
 * everywhere else. Pure: no I/O, no state, a type-only import from `./config`.
 *
 * Source of both tables: Artificial Analysis Intelligence Index v5.0.2, fetched 2026-12-16. The high-effort runs
 * there include Claude Code's refusal fallback, so their cost and score carry that path too.
 */

import type { EffortLevel } from "./config";

export type AnthropicFamily = "haiku" | "sonnet" | "opus" | "fable";

/** The effort levels of a table row, lowest first (kept equal to `EFFORT_LEVELS` by a test). */
const EFFORT_KEYS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

type FamilyTable = Readonly<Record<AnthropicFamily, Readonly<Record<EffortLevel, number>>>>;

function row(low: number, medium: number, high: number, xhigh: number, max: number): Readonly<Record<EffortLevel, number>> {
  return Object.freeze({ low, medium, high, xhigh, max });
}

/**
 * Relative price of one task: the Artificial Analysis Intelligence Index v5.0.2 cost per task at list price
 * (2026-12-16), normalized to Haiku 5.5 at medium effort = 1 and rounded to one decimal.
 */
export const ANTHROPIC_COST_TABLE: FamilyTable = Object.freeze({
  haiku: row(0.4, 1, 1.9, 3.2, 5.5),
  sonnet: row(1.5, 2.3, 4.8, 12, 29.5),
  opus: row(2.9, 7.2, 10.2, 17.8, 29.5),
  fable: row(9.1, 11.2, 26.7, 43.6, 78.1),
});

/** Capability score: the Artificial Analysis Intelligence Index v5.0.2 score (2026-12-16), as published. */
export const ANTHROPIC_CAPABILITY_TABLE: FamilyTable = Object.freeze({
  haiku: row(19, 25, 30, 35, 37),
  sonnet: row(26, 31, 41, 50, 55),
  opus: row(35, 48, 52, 58, 59),
  fable: row(54, 56, 62, 62, 65),
});

/**
 * Capability score points that stand for one rank of the escalate ladder: the bundled Anthropic medium → heavy gap
 * (Sonnet at `high`, 41, to Opus at `xhigh`, 58; Artificial Analysis Intelligence Index v5.0.2). The kernel divides a rung's
 * score distance from its tier's own rung by this to place it within a rank (a fraction of a rank, at most half).
 */
export const CAPABILITY_SCORE_PER_RANK = 17;

const ANTHROPIC_PREFIX = "anthropic/";
/**
 * The models the tables were measured on: Haiku 5.5, Sonnet 5.5, Opus 5.5 and Fable 5.2. After the version an
 * optional dated or suffixed snapshot id may follow (`-20260922`, `-latest`), never another version.
 * 5.6 is not covered: Artificial Analysis publishes it only on Index v5.1, which it states is not
 * directly comparable with v5.0.2.
 */
const FAMILY_PATTERN = /^claude-(?:(haiku)-5-5|(sonnet)-5-5|(opus)-5-5|(fable)-5-2)(?:-[A-Za-z][\w.]*|-\d{8})?$/;

/**
 * The table family of a model ref. Only direct Anthropic refs of the measured
 * versions (`anthropic/claude-haiku-5-5`, `-sonnet-5-5`, `-opus-5-5`,
 * `-fable-5-2`, optionally followed by a date such as `-20260922`) qualify: a
 * reseller of the same model (`github-copilot/…`, `openrouter/anthropic/…`)
 * prices differently, and any other version (`claude-opus-4-1`,
 * `claude-sonnet-4-6`, `claude-fable-5-1`) was not measured, nor is the older
 * `claude-3-5-sonnet` naming (version before family) covered.
 */
export function anthropicCostFamily(model: unknown): AnthropicFamily | undefined {
  if (typeof model !== "string" || !model.startsWith(ANTHROPIC_PREFIX)) return undefined;
  const match = FAMILY_PATTERN.exec(model.slice(ANTHROPIC_PREFIX.length));
  if (match === null) return undefined;
  if (match[1] !== undefined) return "haiku";
  if (match[2] !== undefined) return "sonnet";
  if (match[3] !== undefined) return "opus";
  return "fable";
}

function isEffortKey(value: unknown): value is EffortLevel {
  return typeof value === "string" && EFFORT_KEYS.some((level) => level === value);
}

/** The table column of a rung: its variant when that is an effort level (case-sensitive), else the tier's effort. */
export function costEffortKey(variant: unknown, effort: unknown): EffortLevel | undefined {
  if (isEffortKey(variant)) return variant;
  if (isEffortKey(effort)) return effort;
  return undefined;
}

function lookup(table: FamilyTable, model: unknown, variant: unknown, effort: unknown): number | undefined {
  const family = anthropicCostFamily(model);
  if (family === undefined) return undefined;
  const key = costEffortKey(variant, effort);
  return key === undefined ? undefined : table[family][key];
}

/** The cost table value for `(model, variant, effort)`, or `undefined` when the model or the effort is not covered. */
export function defaultAnthropicCostRatio(model: unknown, variant: unknown, effort: unknown): number | undefined {
  return lookup(ANTHROPIC_COST_TABLE, model, variant, effort);
}

/** The capability score for `(model, variant, effort)`, or `undefined` when the model or the effort is not covered. */
export function defaultAnthropicCapability(model: unknown, variant: unknown, effort: unknown): number | undefined {
  return lookup(ANTHROPIC_CAPABILITY_TABLE, model, variant, effort);
}
