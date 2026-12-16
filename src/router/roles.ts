import { DETECTIONS, type Detection } from "../routing/classify/types";
import { EFFORT_LEVELS, resolveActiveTiers, tierCapabilityScore, type EffortLevel, type Preset, type RouterConfig, type TierConfig } from "./config";
import { GIT_TOOL_NAMES } from "./git-tools";
import { pluginAgentPolicy, type PluginAgentConfig } from "./plugin-agents";
import { CONTEXT7_DOC_TOOLS, permissionMatches, permissionRules, type PermissionMap } from "./read-only";
import { AUTHORITY_ACTIONS, narrowRoleSpec, type RolesIssue } from "./roles-config";

export type RoleKind =
  | "explore"
  | "research"
  | "run"
  | "implement"
  | "review"
  | "design"
  | "general";

export type AuthorityAction =
  | "read"
  | "glob"
  | "grep"
  | "router_git"
  | "router_run"
  | "edit"
  | "webfetch"
  | "websearch"
  | "context7"
  | "execute";

export interface RoleSpec {
  agent: string;
  kind: RoleKind;
  description: string;
  prompt: string;
  authority: {
    mode: "fixed" | "dynamic";
    allow: readonly AuthorityAction[];
    deny: readonly AuthorityAction[];
  };
  tierRange: { floor: string; ceiling: string };
  assurance: Detection;
  guard: "reader" | "producer";
  budget: Readonly<Record<string, number>>;
  enabled: boolean;
}

export interface RolesRoutingConfig {
  delegation: "tiers" | "roles";
  workRoots: readonly string[];
}

export interface ExplorationConfig {
  rate: number;
  requireDetection: "deterministic";
}

export interface RunConfig {
  scripts: readonly string[];
  commands: Readonly<
    Record<string, { argv: readonly string[]; args?: readonly string[] }>
  >;
  timeoutMs: number;
}

// ---------------------------------------------------------------------------
// Separation rule (I4): action classes and the validator
// ---------------------------------------------------------------------------

export type ActionClass = "local" | "exec" | "write" | "egress";

/** Class of each role action (plan §2.2). `execute` (Code Mode) is egress: its inner calls are never checked. */
export const ACTION_CLASS: Readonly<Record<AuthorityAction, ActionClass>> = Object.freeze({
  read: "local",
  glob: "local",
  grep: "local",
  router_git: "local",
  router_run: "exec",
  edit: "write",
  webfetch: "egress",
  websearch: "egress",
  context7: "egress",
  execute: "egress",
});

/** Host action names of the local class; `external_directory` counts as local (§2.2, R4). */
const HOST_LOCAL: ReadonlySet<string> = new Set(["read", "glob", "grep", "list", "lsp", "skill", "external_directory", "router_git", ...GIT_TOOL_NAMES]);
const HOST_WRITE: ReadonlySet<string> = new Set(["edit", "write", "patch", "multiedit", "apply_patch"]);
/** Host actions that reach neither repository data nor the network. */
const HOST_NEUTRAL: ReadonlySet<string> = new Set(["todowrite", "todoread", "question"]);

/**
 * Class of an action or host tool name. Anything not known to be local, exec, write or
 * neutral is egress: `shell`/`bash`, MCP tools (`context7_*`, `brave_*`, …), `execute`,
 * `subagent`/`task`/`delegate`, and unknown names (fail closed).
 */
export function classifyAction(name: string): ActionClass | "neutral" {
  const n = name.toLowerCase();
  if (Object.hasOwn(ACTION_CLASS, n)) return ACTION_CLASS[n as AuthorityAction];
  if (HOST_LOCAL.has(n)) return "local";
  if (HOST_WRITE.has(n)) return "write";
  if (HOST_NEUTRAL.has(n)) return "neutral";
  return "egress";
}

/** Why a grant violates the separation rule (local, exec or write together with egress), or undefined. */
export function separationProblem(actions: Iterable<string>): string | undefined {
  const near: string[] = [];
  const far: string[] = [];
  for (const action of actions) {
    const cls = classifyAction(action);
    if (cls === "egress") far.push(action);
    else if (cls !== "neutral") near.push(action);
  }
  if (near.length === 0 || far.length === 0) return undefined;
  return `grants local/exec/write (${near.join(", ")}) together with egress (${far.join(", ")}): separation rule I4`;
}

/** Stands for every tool name the router cannot list (MCP servers added later): egress. */
const UNLISTED_TOOL_PROBE = "mcp_unlisted_tool";
const PROBE_ACTIONS: readonly string[] = [...new Set([
  ...AUTHORITY_ACTIONS, ...HOST_LOCAL, ...HOST_WRITE, ...HOST_NEUTRAL,
  "shell", "bash", "browser", "subagent", "task", "delegate", "codesearch", ...CONTEXT7_DOC_TOOLS, "brave_web_search",
  UNLISTED_TOOL_PROBE,
])];

/**
 * Action names a permission map can grant (allow or ask). Over-approximates: an action counts
 * as granted when some allow/ask rule matches it and no later blanket (`*` resource) deny does.
 * A wildcard key also grants every probe it matches, and its own (unknown, so egress) name.
 */
export function grantedActions(permission: PermissionMap): string[] {
  const rules = permissionRules(permission);
  const candidates = new Set([...PROBE_ACTIONS, ...rules.map((r) => r.action)]);
  const granted: string[] = [];
  for (const name of candidates) {
    const hit = rules.some((rule, i) => rule.effect !== "deny" && permissionMatches(name, rule.action)
      && !rules.slice(i + 1).some((later) => later.effect === "deny" && later.resource === "*" && permissionMatches(name, later.action)));
    if (hit) granted.push(name);
  }
  return granted;
}

/**
 * Separation check of a #81 plugin agent, over the policy the router would publish for it
 * on v2. `context7` defaults to true (the read-only base then grants the context7 tools).
 */
export function pluginAgentSeparationProblem(entry: unknown, context7 = true): string | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return "is not an agent definition";
  let permission: PermissionMap;
  try {
    permission = pluginAgentPolicy(entry as Pick<PluginAgentConfig, "readOnly" | "allowTools" | "permission">, { context7, host: "v2" }).permission;
  } catch {
    return "has a permission policy that cannot be evaluated";
  }
  return separationProblem(grantedActions(permission));
}

// ---------------------------------------------------------------------------
// Shipped role specs (plan §2.2 as amended by R6)
// ---------------------------------------------------------------------------

const ROLE_KINDS: readonly RoleKind[] = ["explore", "research", "run", "implement", "review", "design", "general"];
const CANONICAL_TIERS: readonly string[] = ["fast", "medium", "heavy"];

/** Work-root rule (§2.2, R3/R4) carried by every shipped role prompt. */
export const WORK_ROOT_RULE =
  "Work root: work only inside this dispatch's work root, named on the router's `Working directory:` line, else in ENVIRONMENT; without either it is the session directory. The router's `Working directory:` line and the work root in this dispatch's ENVIRONMENT win over the working directory in the host's environment block. Paths anywhere else are denied. If you have `router_run`, pass `cwd` = the work root.";
/** Return contract carried by every shipped role prompt. */
export const RETURN_CONTRACT =
  "Return: start with `DONE:`, `NEED MORE:` or `ESCALATE:`, then the result with evidence as `file:line`.";
/** Producer roles: a denied edit is an authority escalation, never a diff in prose. */
export const EDIT_DENIED_RULE = "If `edit` is denied return `ESCALATE: authority`; never deliver a diff as text.";

const LOCAL: readonly AuthorityAction[] = ["read", "glob", "grep", "router_git"];

function freezeSpec(spec: RoleSpec): RoleSpec {
  return Object.freeze({
    ...spec,
    authority: Object.freeze({
      mode: spec.authority.mode,
      allow: Object.freeze([...spec.authority.allow]),
      deny: Object.freeze([...spec.authority.deny]),
    }),
    tierRange: Object.freeze({ ...spec.tierRange }),
    budget: Object.freeze({ ...spec.budget }),
  });
}

function role(
  agent: string,
  kind: RoleKind,
  mode: "fixed" | "dynamic",
  allow: readonly AuthorityAction[],
  range: readonly [floor: string, ceiling: string],
  assurance: Detection,
  guard: "reader" | "producer",
  budget: Record<string, number>,
  description: string,
  intro: readonly string[],
): RoleSpec {
  return freezeSpec({
    agent,
    kind,
    description,
    prompt: [...intro, WORK_ROOT_RULE, RETURN_CONTRACT].join("\n"),
    // The deny list is the complement of the allow list, so `execute` is denied to every role.
    authority: { mode, allow, deny: AUTHORITY_ACTIONS.filter((a) => !allow.includes(a)) },
    tierRange: { floor: range[0], ceiling: range[1] },
    assurance,
    guard,
    budget,
    enabled: true,
  });
}

/**
 * Role agents that share their name with a host-native agent. In roles mode the router
 * registers each with its own prompt and policy, replacing the host's native agent of that
 * name; in tiers mode and on v1 the native agent is untouched (P2.1 implements, T2.1.1).
 */
export const HOST_NATIVE_ROLE_NAMES: readonly string[] = Object.freeze(["general"]);

/**
 * The action class each role kind is defined by. `roleAgents.<name>.deny` may narrow a role,
 * but a role left without any action of its class is disabled with a notice (QA-P11-1-8).
 */
export const DEFINING_CLASS: Readonly<Record<RoleKind, ActionClass>> = Object.freeze({
  explore: "local",
  research: "egress",
  run: "exec",
  implement: "local",
  review: "local",
  design: "local",
  general: "local",
});

/**
 * The shipped role agents (v2, `routing.delegation: "roles"`).
 *
 * They live in code, not in tiers.json, for four reasons: (1) authority must never come from a
 * file that is deep-merged with user layers (a user `roleAgents.x.authority` would widen it);
 * (2) a `roleAgents` key in tiers.json would make `resolveRolesRouting` treat every config as
 * "roles keys set" and print the v1 notice; (3) `buildConfig` reports every non-customisable
 * field of `roleAgents` as an unknown-field notice; (4) a new top-level tiers.json key changes
 * tiers mode (I1) and the docs-drift guard. Users narrow them through `roleAgents` (global layer
 * only).
 *
 * Assurance (QA-P11-1-5): implementer and general ship `none`. The role's default assurance is
 * descriptive only: it never sets a dispatch's detection. The effective detection comes only from
 * the router's gate (`deterministic` when it runs the acceptance checks), the route line's `d=`
 * claim and the prompt's `[acceptance]` block (§2.1, `routing/roles/policy.ts` effectiveDetection:
 * otherwise the weaker of the two, capped at `grader`); in roles mode a missing claim counts as
 * `none`, so no dispatch claims evidence it does not carry.
 *
 * `general` is also a host-native agent name: see {@link HOST_NATIVE_ROLE_NAMES}.
 */
export const SHIPPED_ROLE_SPECS: readonly RoleSpec[] = Object.freeze([
  role("explorer", "explore", "fixed", LOCAL, ["fast", "medium"], "none", "reader", { fast: 30, medium: 40 },
    "Read-only codebase exploration: finds files, symbols and facts in the work root.",
    ["You are explorer, a read-only code explorer. Find files, symbols and facts with read, glob, grep and router_git. Never edit, run commands or use the web; report findings, not plans."]),
  role("researcher", "research", "fixed", ["webfetch", "websearch", "context7"], ["fast", "medium"], "none", "reader", { fast: 30, medium: 40 },
    "Web and library documentation research (webfetch, websearch, context7); no local file access.",
    ["You are researcher. Answer from the web and library documentation with webfetch, websearch and context7. You have no local file access and cannot edit or run anything. Cite every source by URL (in place of `file:line`) and mark unverified claims."]),
  role("runner", "run", "fixed", [...LOCAL, "router_run"], ["fast", "medium"], "deterministic", "reader", { fast: 25, medium: 40 },
    "Runs the repository's checks (tests, typecheck, lint, build) with router_run and reports the results; never edits.",
    ["You are runner. Run the requested checks with router_run (package scripts or configured commands) and read files only to explain failures. Never edit. Report each run's exit code and quote the failing output."]),
  role("implementer", "implement", "dynamic", [...LOCAL, "edit", "router_run"], ["fast", "heavy"], "none", "producer", { fast: 40, medium: 80, heavy: 120 },
    "Implements a scoped change in the work root; runs checks when the task needs them.",
    ["You are implementer. Make the requested change with edit, minimal and in scope; read before you edit. Run checks with router_run only when you have it. If another action is needed, return `ESCALATE: authority` naming it.", EDIT_DENIED_RULE]),
  role("reviewer", "review", "fixed", [...LOCAL, "router_run"], ["heavy", "heavy"], "none", "reader", { heavy: 120 },
    "Read-only senior review: defects, risks and regressions, confirmed with router_run where a run settles them.",
    ["You are reviewer, a read-only senior reviewer. Find defects, risks and regressions; confirm a claim with router_run when a run settles it. Never edit. Rank findings by severity."]),
  role("architect", "design", "fixed", LOCAL, ["medium", "heavy"], "none", "reader", { medium: 80, heavy: 120 },
    "Read-only design analysis: framing, options, tradeoffs and a recommendation.",
    ["You are architect, a read-only design consultant. From the given context and the code, return the problem framing, options, tradeoffs and a recommendation. Never edit or run anything."]),
  role("general", "general", "dynamic", [...LOCAL, "edit", "router_run"], ["fast", "heavy"], "none", "producer", { fast: 40, medium: 80, heavy: 120 },
    "General-purpose work in the work root; its authority follows the task's needs (local, edit, router_run).",
    ["You are general. Do the task with the tools you are granted. If an action you need is not granted, return `ESCALATE: authority` naming it.", EDIT_DENIED_RULE]),
]);

/**
 * Every problem of a role spec. Always: kind, mode, actions, `execute` allowed or not denied
 * (R6/P-6), the separation rule (I4), tier range, assurance, guard, budget. `shipped` adds the
 * prompt contract, the work-root rule, a complete allow/deny partition and budgets per tier.
 */
export function roleSpecProblems(spec: RoleSpec, opts: { shipped?: boolean } = {}): string[] {
  const p: string[] = [];
  if (!ROLE_KINDS.includes(spec.kind)) p.push(`kind ${String(spec.kind)} is not a role kind`);
  if (typeof spec.description !== "string" || spec.description.trim() === "") p.push("description is empty");
  if (typeof spec.prompt !== "string" || spec.prompt.trim() === "") p.push("prompt is empty");
  const { mode, allow, deny } = spec.authority;
  if (mode !== "fixed" && mode !== "dynamic") p.push(`authority.mode ${String(mode)} is not fixed|dynamic`);
  const unknown = [...allow, ...deny].filter((a) => !AUTHORITY_ACTIONS.includes(a));
  if (unknown.length > 0) p.push(`unknown actions: ${unknown.join(", ")}`);
  const both = allow.filter((a) => deny.includes(a));
  if (both.length > 0) p.push(`actions both allowed and denied: ${both.join(", ")}`);
  if (allow.includes("execute")) p.push("allows execute (Code Mode inner calls are never permission-checked, R6/P-6)");
  if (!deny.includes("execute")) p.push("does not deny execute (R6/P-6)");
  const separation = separationProblem(allow);
  if (separation !== undefined) p.push(separation);
  const { floor, ceiling } = spec.tierRange;
  if (typeof floor !== "string" || floor === "" || typeof ceiling !== "string" || ceiling === "") p.push("tierRange needs a floor and a ceiling");
  if (!DETECTIONS.includes(spec.assurance)) p.push(`assurance ${String(spec.assurance)} is not ${DETECTIONS.join("|")}`);
  if (spec.guard !== "reader" && spec.guard !== "producer") p.push(`guard ${String(spec.guard)} is not reader|producer`);
  const budget = Object.entries(spec.budget);
  if (budget.length === 0) p.push("has no budget");
  for (const [tier, n] of budget) if (!(typeof n === "number" && Number.isFinite(n) && n > 0)) p.push(`budget.${tier} must be > 0`);
  if (typeof spec.enabled !== "boolean") p.push("enabled must be a boolean");
  if (opts.shipped === true) {
    const open = AUTHORITY_ACTIONS.filter((a) => !allow.includes(a) && !deny.includes(a));
    if (open.length > 0) p.push(`neither allows nor denies ${open.join(", ")}`);
    for (const marker of ["`DONE:`", "`NEED MORE:`", "`ESCALATE:`", "`file:line`"]) {
      if (!spec.prompt.includes(marker)) p.push(`prompt lacks ${marker}`);
    }
    if (!spec.prompt.includes(WORK_ROOT_RULE)) p.push("prompt lacks the work-root rule");
    if (allow.includes("edit") && !spec.prompt.includes(EDIT_DENIED_RULE)) p.push("prompt lacks the edit-denied rule");
    const lo = CANONICAL_TIERS.indexOf(floor);
    const hi = CANONICAL_TIERS.indexOf(ceiling);
    if (lo === -1 || hi === -1 || lo > hi) p.push(`tierRange ${floor}..${ceiling} is not inside ${CANONICAL_TIERS.join("..")}`);
    else {
      const want = CANONICAL_TIERS.slice(lo, hi + 1).join(",");
      const got = Object.keys(spec.budget).join(",");
      if (got !== want) p.push(`budget tiers ${got} differ from the range ${want}`);
    }
  }
  return p;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface RoleTable {
  /** Enabled role agents by name (frozen). */
  readonly roles: ReadonlyMap<string, RoleSpec>;
  /** Notices: clamps, narrowing issues, dropped or replacing #81 agents, invalid roles. */
  readonly issues: readonly RolesIssue[];
  /** #81 `agents` with a shipped role name that fail the separation rule: not to be registered in roles mode. */
  readonly droppedAgents: readonly string[];
  /** #81 `agents` with a shipped role name that pass it: they replace the shipped role. */
  readonly replacedRoles: readonly string[];
}

/** Node's `util.inspect` hook (a registered symbol, so no `node:util` import is needed). */
const INSPECT_CUSTOM: unique symbol = Symbol.for("nodejs.util.inspect.custom");

/**
 * Read-only view of the role table. It is not a `Map`, so `Map.prototype.set.call(table, …)`
 * cannot reach the entries (QA-P11-1-10); the backing map is a private field.
 */
class RoleMap implements ReadonlyMap<string, RoleSpec> {
  readonly #map: Map<string, RoleSpec>;

  constructor(entries: Iterable<readonly [string, RoleSpec]>) {
    this.#map = new Map(entries);
    Object.freeze(this);
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: string): RoleSpec | undefined {
    return this.#map.get(key);
  }

  has(key: string): boolean {
    return this.#map.has(key);
  }

  forEach(callbackfn: (value: RoleSpec, key: string, map: ReadonlyMap<string, RoleSpec>) => void, thisArg?: unknown): void {
    this.#map.forEach((value, key) => callbackfn.call(thisArg, value, key, this));
  }

  entries() {
    return this.#map.entries();
  }

  keys() {
    return this.#map.keys();
  }

  values() {
    return this.#map.values();
  }

  [Symbol.iterator]() {
    return this.#map[Symbol.iterator]();
  }

  get [Symbol.toStringTag](): string {
    return "RoleMap";
  }

  /** `util.inspect` shows the entries like a Map's; a copy, so an inspector cannot change the table (QA-P11-2-5). */
  [INSPECT_CUSTOM](): Map<string, RoleSpec> {
    return new Map(this.#map);
  }
}

/** A fresh empty table per call: nothing is shared between callers (QA-P11-1-10). */
function emptyTable(): RoleTable {
  return Object.freeze({
    roles: new RoleMap([]),
    issues: Object.freeze([]),
    droppedAgents: Object.freeze([]),
    replacedRoles: Object.freeze([]),
  });
}

/** Heading of the block a custom prompt always ends with. */
export const CONTRACT_HEADING = "Router contract (overrides the text above):";

/**
 * A custom `roleAgents.<name>.prompt` replaces the shipped text, never the contract: a fixed,
 * delimited block with the work-root rule, the return contract and (for roles that can edit) the
 * edit-denied rule is always appended, last, so text in the custom prompt can neither drop nor
 * neutralise it (QA-P11-1-4). Applied once per resolution to the configured text.
 */
export function withContract(prompt: string, shipped: RoleSpec): string {
  const lines = [WORK_ROOT_RULE, RETURN_CONTRACT, ...(shipped.authority.allow.includes("edit") ? [EDIT_DENIED_RULE] : [])];
  return `${prompt.trimEnd()}\n\n${CONTRACT_HEADING}\n${lines.join("\n")}`;
}

/**
 * Tier names of a preset from cheapest (weakest) to dearest (strongest); see {@link presetTierOrderDetail}. Role tier
 * ranges are positions in this order; consumers must use it too.
 */
export function presetTierOrder(preset: Preset): string[] {
  return presetTierOrderDetail(preset).order;
}

/** The tier order of a preset and what decided it. */
export interface PresetTierOrderDetail {
  readonly order: string[];
  /**
   * `listing`: a tier has no `costRatio`, so the order is as listed. `costRatio`: by `costRatio`, ties in listing
   * order. `capability`: the `costRatio` order with its scored tiers re-sorted by capability score (OpenCode v2).
   */
  readonly by: "capability" | "costRatio" | "listing";
  /**
   * Set when the capability re-sort was refused because it would put two canonical tier names against their order
   * (`[lowerName, higherName]`, as {@link costInversion} reports): the `costRatio` order is kept instead.
   */
  readonly kept?: readonly [string, string];
  /**
   * Set with `by: "capability"` when the `costRatio` order alone puts two canonical tier names against their order
   * (`[lowerName, higherName]`) and the capability order does not: the roles stay enabled, and the cost is suspect.
   */
  readonly costInverted?: readonly [string, string];
}

/**
 * The order of {@link presetTierOrder}, with its reason. Without a `costRatio` on every tier it is the listing order.
 * Otherwise it starts from the `costRatio` order (cheapest first, ties in listing order); on OpenCode v2 the tiers that
 * have a capability score (`tierCapabilityScore`, the built-in Anthropic table) are then re-sorted among the slots
 * they already occupy, by score, then `costRatio`, then listing order, so an unscored tier keeps its place. A re-sort
 * that would put two of `fast`/`medium`/`heavy` against their names is refused (`kept`): role ranges and floors are
 * those names, and the capability order must never disable a role the `costRatio` order enables.
 */
export function presetTierOrderDetail(preset: Preset): PresetTierOrderDetail {
  const names = Object.keys(preset);
  const costs = names.map((n) => (preset[n] as { costRatio?: unknown } | undefined)?.costRatio);
  if (!costs.every((c) => typeof c === "number" && Number.isFinite(c))) return { order: names, by: "listing" };
  const byCost = names.map((n, i) => ({ n, c: costs[i] as number, i })).sort((a, b) => a.c - b.c || a.i - b.i);
  const costOrder = byCost.map((x) => x.n);
  const scored = byCost
    .map((entry, slot) => ({ ...entry, slot, score: scoreOf(preset[entry.n]) }))
    .filter((entry): entry is typeof entry & { score: number } => entry.score !== undefined);
  if (scored.length < 2) return { order: costOrder, by: "costRatio" };
  const resorted = [...scored].sort((a, b) => a.score - b.score || a.c - b.c || a.i - b.i);
  const order = [...costOrder];
  scored.forEach((entry, k) => {
    order[entry.slot] = resorted[k]!.n;
  });
  const inverted = canonicalInversion(order);
  if (inverted !== undefined) return { order: costOrder, by: "costRatio", kept: inverted };
  const costInverted = canonicalInversion(costOrder);
  return costInverted === undefined ? { order, by: "capability" } : { order, by: "capability", costInverted };
}

/** The capability score of a tier (OpenCode v2 only), tolerating a tier that is not a full `TierConfig`. */
function scoreOf(tier: unknown): number | undefined {
  if (tier === null || typeof tier !== "object") return undefined;
  const t = tier as { model?: unknown; variant?: unknown; effort?: unknown };
  if (typeof t.model !== "string") return undefined;
  return tierCapabilityScore({
    model: t.model,
    ...(typeof t.variant === "string" ? { variant: t.variant } : {}),
    ...(isEffortLevel(t.effort) ? { effort: t.effort } : {}),
  });
}

/** True for one of the effort levels a tier may set. */
function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && EFFORT_LEVELS.some((level) => level === value);
}

/** Two canonical tiers `order` puts against their canonical name order (`[lowerName, higherName]`), or undefined. */
function canonicalInversion(order: readonly string[]): readonly [string, string] | undefined {
  const present = CANONICAL_TIERS.filter((t) => order.includes(t));
  for (let i = 1; i < present.length; i++) {
    if (order.indexOf(present[i]!) < order.indexOf(present[i - 1]!)) return [present[i - 1]!, present[i]!];
  }
  return undefined;
}

/**
 * The shipped range placed on the active preset's tier order, narrowing only (QA-P11-1-2). The order is the cost
 * order, adjusted by capability score on OpenCode v2 ({@link presetTierOrderDetail}). It
 * starts at the lowest canonical tier (fast/medium/heavy) inside the shipped range and runs up
 * the order while it stays inside: a canonical tier outside the shipped range ends it and
 * is never included; a non-canonical tier (say `mini`) is included only below a canonical tier
 * that is inside. Undefined when no canonical tier of the preset lies inside the range.
 */
function placeRange(range: RoleSpec["tierRange"], order: readonly string[]): RoleSpec["tierRange"] | undefined {
  const lo = CANONICAL_TIERS.indexOf(range.floor);
  const hi = CANONICAL_TIERS.indexOf(range.ceiling);
  const inside = (tier: string): boolean => {
    const k = CANONICAL_TIERS.indexOf(tier);
    return k !== -1 && k >= lo && k <= hi;
  };
  const start = order.findIndex(inside);
  if (start === -1) return undefined;
  let end = start;
  for (let i = start + 1; i < order.length; i++) {
    const tier = order[i]!;
    if (inside(tier)) end = i;
    else if (CANONICAL_TIERS.includes(tier)) break;
  }
  return { floor: order[start]!, ceiling: order[end]! };
}

/**
 * A budget for every tier of the placed range (QA-P11-1-2): a tier the shipped budget does not
 * name gets the role's smallest shipped budget, with a notice (`roleAgents.<name>.budget` may
 * then set it up to twice that); budgets of tiers outside the range are dropped.
 */
function placeBudget(spec: RoleSpec, range: RoleSpec["tierRange"], order: readonly string[], preset: string, issues: RolesIssue[]): Record<string, number> {
  const smallest = Math.min(...Object.values(spec.budget));
  const budget: Record<string, number> = {};
  for (const tier of order.slice(order.indexOf(range.floor), order.indexOf(range.ceiling) + 1)) {
    if (Object.hasOwn(spec.budget, tier)) budget[tier] = spec.budget[tier]!;
    else {
      budget[tier] = smallest;
      issues.push({
        path: `roleAgents.${spec.agent}.budget.${tier}`,
        message: `role ${spec.agent}: tier ${tier} of preset ${preset} has no shipped budget; using ${smallest} (roleAgents.${spec.agent}.budget.${tier} may set up to ${2 * smallest})`,
      });
    }
  }
  return budget;
}

/**
 * Two canonical tiers of the shipped range that the preset's cost order puts against their
 * canonical name order (`heavy` cheaper than `medium`, say), or undefined. Such a role is
 * disabled (QA-P11-2-3): the §2.3 tier floors are canonical names, and on an inverted order a
 * floor of `medium` would sit above a ceiling of `heavy`. Fail closed; the bundled presets are
 * all ordered fast < medium < heavy.
 */
function costInversion(range: RoleSpec["tierRange"], order: readonly string[]): readonly [lowerName: string, higherName: string] | undefined {
  const lo = CANONICAL_TIERS.indexOf(range.floor);
  const hi = CANONICAL_TIERS.indexOf(range.ceiling);
  const present = CANONICAL_TIERS.slice(lo, hi + 1).filter((t) => order.includes(t));
  for (let i = 1; i < present.length; i++) {
    if (order.indexOf(present[i]!) < order.indexOf(present[i - 1]!)) return [present[i - 1]!, present[i]!];
  }
  return undefined;
}

/** Tiers of the spec's range (positions in `order`) without a budget > 0. */
function budgetGaps(spec: RoleSpec, order: readonly string[]): string[] {
  const f = order.indexOf(spec.tierRange.floor);
  const c = order.indexOf(spec.tierRange.ceiling);
  if (f === -1 || c === -1 || f > c) return [`tierRange ${spec.tierRange.floor}..${spec.tierRange.ceiling} is not a range of the preset`];
  return order.slice(f, c + 1).filter((t) => !(Object.hasOwn(spec.budget, t) && spec.budget[t]! > 0)).map((t) => `no budget for tier ${t}`);
}

/**
 * The role table for a host, with its notices. Empty on v1 and unless `routing.delegation` is
 * `roles`. Otherwise: each shipped spec (an invalid one is skipped, fail closed), placed on the
 * active preset's tiers, narrowed by `roleAgents.<name>`, re-validated (I4), disabled roles
 * left out. A #81 `agents` entry with a role name replaces the role when it passes the
 * separation rule, else it is dropped and the shipped role stays (tiers mode/v1: untouched).
 */
export function resolveRoleTable(
  cfg: RouterConfig,
  host: "v1" | "v2",
  opts: { context7?: boolean; shipped?: readonly RoleSpec[] } = {},
): RoleTable {
  if (host !== "v2" || cfg.routing?.delegation !== "roles") return emptyTable();
  const shipped = opts.shipped ?? SHIPPED_ROLE_SPECS;
  const detail = presetTierOrderDetail(resolveActiveTiers(cfg));
  const order = detail.order;
  const custom = cfg.roleAgents ?? {};
  const agents: Record<string, unknown> = cfg.agents ?? {};
  const roles = new Map<string, RoleSpec>();
  const issues: RolesIssue[] = [];
  // The costRatio order puts two canonical names against their order but the capability order does not: roles stay on,
  // and the costRatio is suspect; say so once. (An order that stays inverted disables roles with its own, pinned, message.)
  if (detail.costInverted !== undefined) {
    const [lower, higher] = detail.costInverted;
    const tiers = resolveActiveTiers(cfg);
    const cost = (name: string): number | undefined => (tiers[name] as { costRatio?: number } | undefined)?.costRatio;
    issues.push({
      path: "tiers",
      message: `presets.${cfg.activePreset}: \`${higher}\` costs less than \`${lower}\` (${cost(higher)}x vs ${cost(lower)}x); roles stay on because capability scores order them correctly — check the costRatio.`,
    });
  }
  // The capability order was refused (it would invert the canonical names) while the costRatio order it falls back to
  // is sound: say so once.
  if (detail.kept !== undefined && canonicalInversion(order) === undefined) {
    issues.push({
      path: "tiers",
      message: `preset ${cfg.activePreset}: ordering its tiers by capability score would make ${detail.kept[1]} weaker than ${detail.kept[0]}, against the tier names role ranges and floors use; the costRatio order is kept`,
    });
  }
  const droppedAgents: string[] = [];
  const replacedRoles: string[] = [];
  const names = new Set(shipped.map((s) => s.agent));
  for (const name of Object.keys(custom)) {
    if (!names.has(name)) issues.push({ path: `roleAgents.${name}`, message: `roleAgents.${name} is not a shipped role agent (${[...names].join("|")}); ignored` });
  }
  for (const spec of shipped) {
    const base = `roleAgents.${spec.agent}`;
    const invalid = roleSpecProblems(spec, { shipped: true });
    if (invalid.length > 0) {
      issues.push({ path: base, message: `shipped role ${spec.agent} is invalid (${invalid.join("; ")}); not registered` });
      continue;
    }
    if (Object.hasOwn(agents, spec.agent)) {
      const problem = pluginAgentSeparationProblem(agents[spec.agent], opts.context7 ?? true);
      if (problem !== undefined) {
        droppedAgents.push(spec.agent);
        issues.push({ path: `agents.${spec.agent}`, message: `agents.${spec.agent} ${problem}; dropped in roles mode, the shipped role agent is kept` });
      } else {
        replacedRoles.push(spec.agent);
        issues.push({ path: `agents.${spec.agent}`, message: `agents.${spec.agent} replaces the shipped role agent ${spec.agent} in roles mode` });
        continue;
      }
    }
    const inversion = costInversion(spec.tierRange, order);
    if (inversion !== undefined) {
      issues.push({
        path: `${base}.tierRange`,
        message: `role ${spec.agent}: preset ${cfg.activePreset} makes ${inversion[1]} cheaper than ${inversion[0]} (costRatio), against the tier names its range and floors use; role disabled`,
      });
      continue;
    }
    const placed = placeRange(spec.tierRange, order);
    if (placed === undefined) {
      issues.push({ path: `${base}.tierRange`, message: `role ${spec.agent}: no tier of preset ${cfg.activePreset} lies inside ${spec.tierRange.floor}..${spec.tierRange.ceiling}; role disabled` });
      continue;
    }
    // A shipped spec's budget names exactly its canonical tiers, cheapest first (roleSpecProblems).
    const shippedTiers = Object.keys(spec.budget).join(",");
    const placedTiers = order.slice(order.indexOf(placed.floor), order.indexOf(placed.ceiling) + 1).join(",");
    if (placedTiers !== shippedTiers) {
      issues.push({ path: `${base}.tierRange`, message: `role ${spec.agent}: preset ${cfg.activePreset} does not match ${spec.tierRange.floor}..${spec.tierRange.ceiling}; using ${placed.floor}..${placed.ceiling} (${placedTiers})` });
    }
    const placedSpec: RoleSpec = { ...spec, tierRange: placed, budget: placeBudget(spec, placed, order, cfg.activePreset, issues) };
    const own = Object.hasOwn(custom, spec.agent) ? custom[spec.agent] : undefined;
    const narrowed = narrowRoleSpec(placedSpec, own, order);
    issues.push(...narrowed.issues);
    if (!narrowed.spec.enabled) continue;
    // `deny` may only narrow: a role left without the class it is defined by is disabled (QA-P11-1-8).
    const definedBy = DEFINING_CLASS[spec.kind];
    if (!narrowed.spec.authority.allow.some((a) => ACTION_CLASS[a] === definedBy)) {
      const left = narrowed.spec.authority.allow.join(", ") || "no action";
      issues.push({ path: `${base}.deny`, message: `${base}.deny removes every ${definedBy} action of role ${spec.agent}, which it is defined by (left: ${left}); role disabled` });
      continue;
    }
    if (own?.prompt !== undefined) narrowed.spec = { ...narrowed.spec, prompt: withContract(own.prompt, spec) };
    // Narrowing cannot create a violation or a tier without a budget; validate anyway (I4).
    const problems = [...roleSpecProblems(narrowed.spec), ...budgetGaps(narrowed.spec, order)];
    if (problems.length > 0) {
      issues.push({ path: base, message: `role ${spec.agent} after customisation is invalid (${problems.join("; ")}); not registered` });
      continue;
    }
    roles.set(spec.agent, freezeSpec(narrowed.spec));
  }
  return Object.freeze({
    roles: new RoleMap(roles),
    issues: Object.freeze(issues),
    droppedAgents: Object.freeze(droppedAgents),
    replacedRoles: Object.freeze(replacedRoles),
  });
}

/** Resolves the role table for a host. Empty on v1 and in `tiers` mode. */
export function resolveRoles(cfg: RouterConfig, host: "v1" | "v2"): ReadonlyMap<string, RoleSpec> {
  return resolveRoleTable(cfg, host).roles;
}
