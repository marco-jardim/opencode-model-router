// #84 P2.1 T2.1.2: the role dispatch path of `src/routing/wire/dispatch.ts`, driven with the call shapes the v2 adapter uses
// (`route({ callID: event.id, sessionID, agent, args, tierModel, cfg })`, then `commit(event.id, event.input)`). Real runtime,
// real classifier (rules), real binding registry; git and the clock of the work-root check are injected. Temp directories only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, type RouterConfig } from "../../src/router/config";
import { buildRoleDispatchHeader, DISPATCH_HEADER_PREFIX, DISPATCH_HEADER_SEPARATOR, stripDispatchHeader } from "../../src/router/dispatch-header";
import { rememberDispatch, resetDispatchRegistry } from "../../src/router/sessions";
import { buildRoleLadder, roleTierOrder } from "../../src/routing/engine/ladders";
import { classify } from "../../src/routing/classify";
import { candidateKey, decideRole } from "../../src/routing/engine/kernel";
import { effectiveDetection, effectiveFactsOf, grantFor, tierBounds } from "../../src/routing/roles/policy";
import { acquireOutcomes } from "../../src/routing/outcomes";
import { normalizeVariant, type DecisionRow, type OutcomesBundle } from "../../src/routing/outcomes/types";
import { resetIngestState } from "../../src/routing/outcomes/ingest";
import { bind, bindingRegistrySize, resetBindingRegistryForTests } from "../../src/routing/roles/binding";
import {
  ROLE_REFUSALS,
  RoleDispatchRefusal,
  createDispatchRouter,
  nextRoleTier,
  normalizeRootText,
  parseWorktreeList,
  resetDispatchRouting,
  resolveRoleWorkRoot,
  roleEscalationHint,
  roleEscalationHintFor,
  roleMaxActions,
  routedRoleOf,
  routedWorkRoot,
  type DispatchRouter,
  type DispatchRouterDeps,
  type RouteOutcome,
} from "../../src/routing/wire/dispatch";
import { createEngineRuntime, type EngineRuntime } from "../../src/routing/wire/runtime";
import { forgetWorkingSet } from "../../src/routing/wire/working-set";
import type { Admission, RepoLocation } from "../../src/routing/roles/admission";
import { resolveRoles } from "../../src/router/roles";
import { resumedGrant } from "../../src/routing/wire/dispatch";

const bundled = JSON.parse(readFileSync(join(process.cwd(), "tiers.json"), "utf-8")) as Record<string, unknown>;
const logger = { warn: vi.fn() };
const PACKAGE_JSON = realpathSync.native(join(process.cwd(), "package.json"));

function config(routing: Record<string, unknown>, extra: Record<string, unknown> = {}): RouterConfig {
  return validateConfig({ ...bundled, activePreset: "anthropic", ...extra, routing });
}

/** `provider/model[#variant]` of a tier's first role rung (what the role path sets for a dispatch on that tier). */
function tierRef(cfg: RouterConfig, tier: string): string {
  const ladder = buildRoleLadder({ cfg, facts: { class: "implement", needs: [] }, role: "probe", window: { floor: tier, ceiling: tier, pinned: null } });
  const c = ladder.candidates[0]!;
  return c.variant === null || c.variant === "default" ? c.model : `${c.model}#${c.variant}`;
}

/** A catalog listing every rung model of the preset with its variants (or with none). */
function catalogOf(cfg: RouterConfig, withVariants: boolean) {
  const byModel = new Map<string, Set<string>>();
  for (const tier of ["fast", "medium", "heavy"]) {
    const ref = tierRef(cfg, tier);
    const [model, variant] = ref.split("#") as [string, string | undefined];
    const set = byModel.get(model) ?? new Set<string>();
    if (variant !== undefined) set.add(variant);
    byModel.set(model, set);
  }
  return [...byModel].map(([model, variants]) => {
    const [providerID, id] = model.split("/") as [string, string];
    return { providerID, id, variants: withVariants ? [...variants].map((v) => ({ id: v })) : [], limit: { context: 200_000, output: 32_000 }, cost: [] };
  });
}

interface World {
  cfg: RouterConfig;
  router: DispatchRouter;
  runtime: EngineRuntime;
  main: string;
  worktree: string;
  outside: string;
  listModels: ReturnType<typeof vi.fn>;
  listWorktrees: ReturnType<typeof vi.fn>;
  realpath: ReturnType<typeof vi.fn>;
  session: Record<string, unknown>;
  bundle: () => OutcomesBundle | null;
  rows(): Promise<DecisionRow[]>;
}

const cleanups: Array<() => Promise<void>> = [];
let seq = 0;

function makeWorld(routing: Record<string, unknown>, opts: {
  extra?: Record<string, unknown>; variants?: boolean; bypassed?: boolean; env?: Record<string, string>;
  createAdmission?: DispatchRouterDeps["createAdmission"];
} = {}): World {
  const main = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-p21b-main-")));
  const worktree = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-p21b-wt-")));
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-p21b-out-")));
  const outcomes = mkdtempSync(join(tmpdir(), "omr-p21b-outcomes-"));
  const cfg = config({ outcomes: { path: outcomes }, ...routing }, opts.extra ?? {});
  let captured: OutcomesBundle | null = null;
  const listModels = vi.fn(async () => catalogOf(cfg, opts.variants ?? true));
  const runtime = createEngineRuntime({
    loadConfig: () => cfg,
    listAgents: async () => [],
    listModels,
    logger,
    acquire: (options) => {
      captured = acquireOutcomes(options);
      return captured;
    },
  });
  const listWorktrees = vi.fn(async (_cwd: string) =>
    `worktree ${main.replace(/\\/g, "/")}\nHEAD 0123\nbranch refs/heads/main\n\nworktree ${worktree.replace(/\\/g, "/")}\nHEAD 4567\nbranch refs/heads/wt\n`);
  const realpath = vi.fn((path: string) => realpathSync.native(path));
  const session: Record<string, unknown> = {
    id: "root", agent: "build", model: { providerID: "anthropic", id: "claude-opus-5-5", variant: "xhigh" },
    permissions: [], location: { directory: main },
  };
  const router = createDispatchRouter({
    runtime,
    getSession: async (id) => (id === "root" ? session : { id, parentID: "root", agent: "explorer", location: { directory: main } }),
    graderAgent: "router-grader",
    directory: main,
    logger,
    listWorktrees,
    realpath,
    isBypassed: () => opts.bypassed === true,
    env: opts.env ?? {},
    ...(opts.createAdmission === undefined ? {} : { createAdmission: opts.createAdmission }),
  });
  cleanups.push(async () => {
    await runtime.dispose();
    for (const dir of [main, worktree, outside, outcomes]) rmSync(dir, { recursive: true, force: true });
  });
  return {
    cfg, router, runtime, main, worktree, outside, listModels, listWorktrees, realpath, session,
    bundle: () => captured,
    async rows() {
      const bundle = captured;
      if (bundle === null) return [];
      await bundle.flusher.flushNow();
      return (await bundle.persister.readRows()).rows.filter((row): row is DecisionRow => row.kind === "decision");
    },
  };
}

/** One `subagent` call in the adapter's legacy vocabulary, as `execute.before` hands it to `route()`. */
function call(world: World, args: Record<string, unknown>) {
  const callID = `call-${++seq}`;
  return { callID, sessionID: "root", agent: "build", args: { description: "work item", ...args }, cfg: world.cfg } as const;
}

/** What the adapter does with the outcome, then the input the host executes (`commit`). */
function applied(input: Record<string, unknown>, outcome: RouteOutcome): Record<string, unknown> {
  return {
    ...input,
    ...(outcome.prompt === undefined ? {} : { prompt: outcome.prompt }),
    ...(outcome.model === undefined ? {} : { model: outcome.model }),
    ...(outcome.description === undefined ? {} : { description: outcome.description }),
  };
}

beforeEach(() => {
  resetDispatchRouting();
  resetDispatchRegistry();
  resetBindingRegistryForTests();
  resetIngestState();
  logger.warn.mockClear();
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("tiers mode and tier agents are untouched (I1)", () => {
  it("tiers mode: a role-named agent takes the tier path (static: untouched, no host call)", async () => {
    const world = makeWorld({ delegation: "tiers", engine: "static" });
    const c = call(world, { agent: "explorer", prompt: "find the config loader" });
    expect(await world.router.route(c)).toEqual({ mode: "static" });
    expect(await world.runtime.prepareRoles!("explorer", world.cfg)).toBeNull();
    expect(world.listModels).not.toHaveBeenCalled();
    expect(world.listWorktrees).not.toHaveBeenCalled();
    expect(routedRoleOf(c.callID)).toBeUndefined();
  });

  it("roles mode: a tier agent, an unknown agent and a disabled role keep the tier path", async () => {
    const world = makeWorld({ delegation: "roles", engine: "static" }, { extra: { roleAgents: { researcher: { enabled: false } } } });
    expect(resolveRoles(world.cfg, "v2").has("researcher")).toBe(false);
    for (const agent of ["medium", "no-such-agent", "researcher"]) {
      const c = call(world, { agent, prompt: "[route class=implement risk=low scope=single]\nchange x" });
      expect(await world.router.route(c), agent).toEqual({ mode: "static" });
      expect(routedRoleOf(c.callID), agent).toBeUndefined();
    }
  });
});

describe("role dispatch path", () => {
  it("static engine: the static default inside the bounds, nonce markers at the anchors, no row, an exact binding", async () => {
    const world = makeWorld({ delegation: "roles", engine: "static" });
    const input = { agent: "explorer", prompt: "[route class=search risk=low scope=single]\nfind where the config is loaded\nreport file:line", description: "find loader" };
    const c = call(world, input);
    const outcome = await world.router.route(c);
    const role = outcome.role!;
    expect(outcome.mode).toBe("static");
    expect(role.agent).toBe("explorer");
    expect(role.window).toMatchObject({ floor: "fast", ceiling: "medium" });
    expect(["fast", "medium"]).toContain(role.tier);
    expect(outcome.model).toBe(tierRef(world.cfg, role.tier));
    expect(outcome.decisionID).toBeUndefined();
    expect(role.decisionID).toBeNull();
    // markers: the nonce line is the LAST prompt line, the suffix the END of the description; the route line is stripped
    expect(role.nonce).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    const lines = outcome.prompt!.split("\n");
    expect(lines[lines.length - 1]).toBe(`OMR_NONCE=${role.nonce}`);
    // P2g (OD6): the role header comes first; the prompt itself is compared without it
    expect(stripDispatchHeader(outcome.prompt!).startsWith("find where the config is loaded\nreport file:line\n")).toBe(true);
    expect(outcome.description).toBe(`find loader [nonce ${role.nonce}]`);
    // the work root without root= is the session directory (canonical long form)
    expect(role.workRoot).toBe(world.main);
    expect(routedWorkRoot(c.callID)).toBe(world.main);
    expect(world.listWorktrees).not.toHaveBeenCalled();

    world.router.commit(c.callID, applied({ ...input, description: "find loader" }, outcome));
    expect(world.bundle()).toBeNull(); // static: no store, no rows
    const binding = await bind("child-1", async () => ({ parentID: "root", agent: "explorer", title: outcome.description!, firstText: outcome.prompt! }), {
      maxOf: (name) => roleMaxActions(resolveRoles(world.cfg, "v2").get(name)),
    });
    expect(binding.kind).toBe("exact");
    expect(binding.budget).toBe(role.budget);
    expect([...binding.grant.actions]).toEqual(["read", "glob", "grep", "router_git"]);
  });

  it("enforce: an implementer in a listed worktree gets the canonical root, edit, the authority floor and a row with the role extension", async () => {
    const world = makeWorld({ delegation: "roles", engine: "enforce" });
    // Another spelling of the same worktree: upper-cased only where paths are case-insensitive (win32); elsewhere a different case is a different path.
    const spelled = world.worktree.replace(/\\/g, "/");
    const rootText = `${process.platform === "win32" ? spelled.toUpperCase() : spelled}/`;
    const input = { agent: "implementer", prompt: `[route class=implement risk=low scope=single needs=edit root=${rootText}]\nadd a guard to parse()` };
    const c = call(world, input);
    const outcome = await world.router.route(c);
    const role = outcome.role!;
    if (process.platform === "win32") expect(role.workRoot).toBe(world.worktree);
    expect([...role.grant.actions]).toContain("edit");
    expect(role.tier).toBe("medium"); // write without exec, detection none → medium (§2.3)
    expect(outcome.model).toBe(tierRef(world.cfg, "medium"));
    expect(outcome.mode).toBe("enforce");
    expect(outcome.decisionID).toBe(role.decisionID);
    expect(world.listWorktrees).toHaveBeenCalledWith(world.main);

    world.router.commit(c.callID, applied(input, outcome));
    const rows = await world.rows();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      kind: "decision", mode: "enforce", decisionID: role.decisionID, role: "implementer", tier: "medium",
      explore: false, propensity: 1, resume: false, childSessionID: null,
      detection: { effective: "none" },
    });
    // QA-P21-1-11: a fresh dispatch row claims no binding; the child's observed kind is written when it binds (noteBinding).
    expect(row.binding).toBeUndefined();
    expect(row.grant).toEqual([...role.grant.actions].sort());
    expect(Array.isArray(row.boundsReasons)).toBe(true);
    expect(row.boundsReasons).toContain("floor:authority");
    expect(row.chosen.key.startsWith("implement|role:implementer|")).toBe(true);
    expect(row.chosen.origin).toBe("role");
  });

  it.each([
    { name: "route-line-only high", line: "[route class=implement risk=high scope=single needs=edit]\n", body: "implement a parser guard", rules: "medium", routeLine: "high", effective: "high", tier: "heavy" },
    { name: "rules-only high", line: "[route class=implement scope=single needs=edit]\n", body: "implement a parser guard for production", rules: "high", routeLine: null, effective: "high", tier: "heavy", term: "production" },
    { name: "both high", line: "[route class=implement risk=high scope=single needs=edit]\n", body: "implement a parser guard for production", rules: "high", routeLine: "high", effective: "high", tier: "heavy", term: "production" },
    { name: "neither high (class base)", line: "", body: "implement a parser guard", rules: "medium", routeLine: null, effective: "medium", tier: "medium" },
    { name: "explicit low cannot lower rules high", line: "[route class=implement risk=low scope=single needs=edit]\n", body: "implement a parser guard for production", rules: "high", routeLine: "low", effective: "high", tier: "heavy", term: "production" },
  ])("traces $name without changing any routing decision bytes", async (scenario) => {
    const world = makeWorld({ delegation: "roles", engine: "enforce" });
    const input = { agent: "implementer", prompt: scenario.line + scenario.body, description: "risk attribution probe" };
    // The pre-existing decision path, before any log attribution is collected: pin its serialized result against the wire row.
    const rp = (await world.runtime.prepareRoles!("implementer", world.cfg))!;
    const result = await classify({ ...input, cwd: world.main }, rp.classifyDeps);
    const classified = { ...result, facts: effectiveFactsOf(result) };
    const grant = grantFor(rp.spec, classified.facts, [], world.main, result.trace.routeLine);
    const none = effectiveDetection({ routerGate: false, claim: null, acceptance: null });
    const bounds = tierBounds(rp.spec, grant, classified, none, {
      floorTier: null, runningTier: null, pinTier: null, tiers: roleTierOrder(world.cfg, rp.session),
    });
    const ladder = buildRoleLadder({
      cfg: world.cfg, facts: classified.facts, role: "implementer", window: bounds,
      pricing: (model) => rp.catalog.pricing(model), logger, session: rp.session,
    });
    const before = decideRole({ classified, ladder, detection: none, engine: rp.engine, routing: rp.routing, store: rp.store });
    const dispatch = before.dispatch!;
    const chosen = {
      key: candidateKey(classified.facts.class, dispatch), agent: "implementer", origin: "role",
      model: dispatch.model, variant: normalizeVariant(dispatch.variant),
    };
    const extra = [...before.reasons, ...grant.notes];
    const reason = `${before.decision.reasonCode}: ${before.decision.reason.replace(/^(?:kept|switched): /, "")}; role @implementer on ${dispatch.tier} in ${bounds.floor}..${bounds.ceiling}${extra.length > 0 ? ` [${extra.join("; ")}]` : ""}`;
    const baseline = JSON.stringify({
      tier: dispatch.tier, window: { floor: bounds.floor, ceiling: bounds.ceiling, pinned: bounds.pinned },
      chosen, best: before.decision.best, switched: before.switched, pinned: before.decision.pinned,
      costs: before.decision.costs, reason, boundsReasons: bounds.reasons,
    });

    const c = call(world, input);
    const outcome = await world.router.route(c);
    expect(outcome.role).toMatchObject({ tier: scenario.tier, window: { floor: scenario.tier, ceiling: "heavy", pinned: null }, detection: "none" });
    expect(outcome.model).toBe(tierRef(world.cfg, scenario.tier));
    world.router.commit(c.callID, applied(input, outcome));
    const [row] = await world.rows();
    expect(row!.trace?.riskSources).toEqual({
      base: "medium", rules: scenario.rules, routeLine: scenario.routeLine,
      facts: scenario.effective, effective: scenario.effective,
      ...("term" in scenario ? { term: scenario.term } : {}),
    });
    expect(row!.facts.risk).toBe(scenario.effective);
    expect(JSON.stringify({
      tier: row!.tier, window: outcome.role!.window,
      chosen: row!.chosen, best: row!.best, switched: row!.switched, pinned: row!.pinned,
      costs: row!.costs, reason: row!.reason, boundsReasons: row!.boundsReasons,
    })).toBe(baseline);
  });

  it.each([
    { body: "TASK: implement a parser guard\nCONTEXT: Production settings", term: "production", risk: "high" },
    { body: "TASK: implement a parser guard\nMUST NOT DO: do not deploy anything", risk: "medium" },
    { body: "implement a parser guard; git push PRIVATE_ARGUMENT --force", term: "term-16", risk: "high" },
    // #194 (R2-6): an open term (`deploy\w*`) is logged as its stem, never the prompt's word.
    { body: `implement a parser guard for deploy${"x".repeat(60)}`, term: "deploy", risk: "high" },
    { body: "implement a parser guard for deployPRIVATEalice", term: "deploy", risk: "high" },
    { body: "implement a parser guard using PRIVATE_SERVICE_TOKEN", term: "term-47", risk: "high" },
  ])("risk term metadata respects sections, prohibitions and privacy: $body", async ({ body, term, risk }) => {
    const world = makeWorld({ delegation: "roles", engine: "shadow" });
    const c = call(world, { agent: "implementer", prompt: `[route class=implement scope=single needs=edit]\n${body}` });
    const outcome = await world.router.route(c);
    world.router.commit(c.callID, applied(c.args, outcome));
    const [row] = await world.rows();
    expect(row!.facts.risk).toBe(risk);
    expect(row!.trace?.riskSources?.term).toBe(term);
    if (term !== undefined) expect(term.length).toBeLessThanOrEqual(40);
    expect(JSON.stringify(row!.trace)).not.toContain("PRIVATE");
    expect(JSON.stringify(row!.trace)).not.toContain("x".repeat(41));
  });

  it("records inherited risk when a resume's own sources are lower", async () => {
    const world = makeWorld({ delegation: "roles", engine: "advise" });
    const [model, variant] = tierRef(world.cfg, "heavy").split("#");
    rememberDispatch("risk-child", {
      facts: { class: "implement", risk: "high", scope: "single", needs: ["edit"], confidence: 1, source: "rules" },
      agent: "implementer", model: model!, variant: variant ?? null, tier: "heavy", parentSessionID: "root", decisionID: "risk-original", step: "dispatch", picked: "implementer",
    });
    const c = call(world, { agent: "implementer", sessionID: "risk-child", prompt: "implement the remaining parser guard" });
    const outcome = await world.router.route(c);
    world.router.commit(c.callID, applied(c.args, outcome));
    const [row] = await world.rows();
    expect(row!.trace?.riskSources).toEqual({ base: "medium", rules: "medium", routeLine: null, facts: "medium", resumedDispatch: "high", effective: "high" });
    expect(row!.facts.risk).toBe("high");
  });

  // Q9: FLIPPED ON PURPOSE — the dispatch used to run with no work root, a note and write withheld; a declared target that was
  // refused now refuses the dispatch with the note.
  it("root= outside the session's worktrees: the dispatch is refused with the note — and no filesystem call on it", async () => {
    const world = makeWorld({ delegation: "roles", engine: "static" });
    const input = { agent: "implementer", prompt: `[route class=implement risk=low scope=single needs=edit root=${world.outside}]\nchange x` };
    const refusal = await world.router.route(call(world, input)).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(RoleDispatchRefusal);
    expect((refusal as RoleDispatchRefusal).reason).toContain("neither the session directory nor a worktree");
    expect((refusal as RoleDispatchRefusal).message).toMatch(/^\[router\] role dispatch @implementer refused: /);
    expect(world.realpath).not.toHaveBeenCalledWith(world.outside);
  });

  it("a malformed first route line refuses the role dispatch (never a fallback)", async () => {
    const world = makeWorld({ delegation: "roles", engine: "enforce" });
    const c = call(world, { agent: "implementer", prompt: "[route class=implement risk=low\nchange x" });
    const refusal = await world.router.route(c).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(RoleDispatchRefusal);
    expect((refusal as RoleDispatchRefusal).reason).toBe(ROLE_REFUSALS.malformed);
    expect(routedRoleOf(c.callID)).toBeUndefined();
    world.router.commit(c.callID, { agent: "implementer", prompt: "x" }); // nothing was decided: no row
    expect(await world.rows()).toHaveLength(0);
  });

  it("a tier= pin above the ceiling is clamped into the window", async () => {
    const world = makeWorld({ delegation: "roles", engine: "advise" });
    const outcome = await world.router.route(call(world, { agent: "explorer", prompt: "[route class=search risk=low scope=single tier=heavy]\nfind x" }));
    expect(outcome.role!.tier).toBe("medium");
    expect(outcome.role!.window.pinned).toBe("medium");
    expect(outcome.model).toBe(tierRef(world.cfg, "medium"));
  });

  it("an explicit caller model is kept inside the bounds, lifted to the floor below them, clamped above the ceiling", async () => {
    const world = makeWorld({ delegation: "roles", engine: "enforce" });
    const kept = await world.router.route(call(world, { agent: "explorer", prompt: "[route class=search risk=low scope=single]\nfind x", model: tierRef(world.cfg, "medium") }));
    expect(kept.role!.tier).toBe("medium");
    expect(kept.model).toBe(tierRef(world.cfg, "medium"));

    const lifted = await world.router.route(call(world, { agent: "implementer", prompt: `[route class=implement risk=low scope=single needs=edit root=${world.worktree}]\nchange x`, model: tierRef(world.cfg, "fast") }));
    expect(lifted.role!.window.floor).toBe("medium");
    expect(lifted.role!.tier).toBe("medium");
    expect(lifted.model).toBe(tierRef(world.cfg, "medium"));

    const clamped = await world.router.route(call(world, { agent: "explorer", prompt: "[route class=search risk=low scope=single]\nfind y", model: tierRef(world.cfg, "heavy") }));
    expect(clamped.role!.tier).toBe("medium");
  });

  it("a resume never moves below the child's running tier and registers no pending entry", async () => {
    const world = makeWorld({ delegation: "roles", engine: "enforce" });
    const [model, variant] = tierRef(world.cfg, "medium").split("#") as [string, string | undefined];
    rememberDispatch("child-r", {
      facts: { class: "search", risk: "low", scope: "single", needs: [], confidence: 1, source: "rules" },
      agent: "explorer", model, variant: variant ?? null, tier: "medium", parentSessionID: "root", decisionID: "d0", step: "dispatch", picked: "explorer",
    });
    const before = bindingRegistrySize().pending;
    const input = { agent: "explorer", prompt: "find the rest", sessionID: "child-r" };
    const c = call(world, input);
    const outcome = await world.router.route(c);
    expect(outcome.role!.tier).toBe("medium");
    expect(outcome.role!.window.floor).toBe("medium");
    expect(outcome.role!.nonce).toBeNull();
    expect(outcome.description).toBeUndefined();
    expect(outcome.prompt).toBeUndefined(); // nothing stripped, no nonce line on a resume
    world.router.commit(c.callID, applied(input, outcome));
    expect(bindingRegistrySize().pending).toBe(before);
    const rows = await world.rows();
    expect(rows[0]).toMatchObject({ resume: true, childSessionID: "child-r", switched: false, explore: false });
    expect(rows[0]!.reason.startsWith("kept:resume")).toBe(true);
  });

  it("a catalog without the tier variant: the variant is dropped, the tier model kept", async () => {
    const world = makeWorld({ delegation: "roles", engine: "static" }, { variants: false });
    const outcome = await world.router.route(call(world, { agent: "explorer", prompt: "[route class=search risk=low scope=single tier=medium]\nfind x" }));
    const ref = tierRef(world.cfg, "medium");
    expect(outcome.model).toBe(ref.split("#")[0]);
    if (ref.includes("#")) expect(outcome.role!.notes.some((note) => note.includes("is not in the host catalog"))).toBe(true);
  });

  it("effective detection: deterministic only when the router's gate runs the acceptance checks (S10/P-9); none when nothing verifies (QA-G-B-7)", async () => {
    const prompt = `[route class=implement risk=low scope=single needs=edit d=deterministic]\nchange x\n[acceptance]\ncheck: fileExists path=${PACKAGE_JSON}\n[/acceptance]`;
    const on = makeWorld({ delegation: "roles", engine: "static" });
    expect((await on.router.route(call(on, { agent: "implementer", prompt }))).role!.detection).toBe("deterministic");
    // QA-G-B-7: these three pinned the defect (`grader`) — enforcement off, /bypass and `require: never` run no verification at all.
    const off = makeWorld({ delegation: "roles", engine: "static" }, { extra: { enforcement: { mode: "off" } } });
    expect((await off.router.route(call(off, { agent: "implementer", prompt }))).role!.detection).toBe("none");
    const bypassed = makeWorld({ delegation: "roles", engine: "static" }, { bypassed: true });
    expect((await bypassed.router.route(call(bypassed, { agent: "implementer", prompt }))).role!.detection).toBe("none");
    const never = makeWorld({ delegation: "roles", engine: "static" }, { extra: { enforcement: { verify: { require: "never" } } } });
    expect((await never.router.route(call(never, { agent: "implementer", prompt }))).role!.detection).toBe("none");
    // A gate that runs but cannot back `deterministic` (a criteria-only block: the checker) stays `grader`.
    const criteria = `[route class=implement risk=low scope=single needs=edit d=grader]\nchange x\n[acceptance]\ncriteria: the change is minimal\n[/acceptance]`;
    expect((await on.router.route(call(on, { agent: "implementer", prompt: criteria }))).role!.detection).toBe("grader");
    // …and a cwd outside the root the gate verifies in runs nothing either (the gate refuses it: unverifiable).
    expect((await on.router.route(call(on, { agent: "implementer", prompt: criteria, cwd: on.outside }))).role!.detection).toBe("none");
  });

  it("gated: criteria-only acceptance + d=grader + write and exec + medium risk dispatches medium and records gated:authority", async () => {
    const world = makeWorld({ delegation: "roles", engine: "enforce", roleFloor: "gated" });
    const prompt = "[route class=implement risk=medium scope=single needs=shell,edit d=grader]\nchange x\n[acceptance]\ncriteria: the change is minimal\n[/acceptance]";
    const c = call(world, { agent: "implementer", prompt });
    const outcome = await world.router.route(c);
    expect(outcome.role).toMatchObject({ detection: "grader", tier: "medium", window: { floor: "medium" } });
    expect(outcome.role!.grant.actions.has("edit")).toBe(true);
    expect(outcome.role!.grant.actions.has("router_run")).toBe(true);
    expect(outcome.model).toBe(tierRef(world.cfg, "medium"));
    world.router.commit(c.callID, applied(c.args, outcome));
    expect((await world.rows())[0]).toMatchObject({ tier: "medium", detection: { effective: "grader" }, boundsReasons: ["gated:authority", "floor:authority"] });
  });

  it.each([
    {
      name: "role ceiling medium",
      extra: { roleAgents: { implementer: { tierRange: { ceiling: "medium" } } } },
      reasons: ["floor:authority", "lift:authority"],
    },
    {
      name: "custom rung between medium and heavy",
      extra: {
        activePreset: "gated-test",
        presets: {
          "gated-test": {
            fast: { model: "anthropic/fast", costRatio: 1 },
            medium: { model: "anthropic/medium", costRatio: 2 },
            middle: { model: "anthropic/middle", costRatio: 3 },
            heavy: { model: "anthropic/heavy", costRatio: 4 },
          },
        },
      },
      reasons: ["floor:authority"],
    },
  ])("R1-541a0cb-1: gated stays strict with $name (no direct raise to heavy)", async ({ extra, reasons }) => {
    const prompt = "[route class=implement risk=medium scope=single needs=shell,edit d=grader]\nchange x\n[acceptance]\ncriteria: the change is minimal\n[/acceptance]";
    const windows = [];
    for (const roleFloor of ["gated", "strict"] as const) {
      const world = makeWorld({ delegation: "roles", engine: "enforce", roleFloor }, { extra });
      const c = call(world, { agent: "implementer", prompt });
      const outcome = await world.router.route(c);
      expect(outcome.role).toMatchObject({ tier: "heavy", detection: "grader", window: { floor: "heavy", ceiling: "heavy" } });
      expect(outcome.role!.gated).toBeUndefined();
      expect(outcome.model).toBe(tierRef(world.cfg, "heavy"));
      windows.push(outcome.role!.window);
      world.router.commit(c.callID, applied(c.args, outcome));
      expect((await world.rows())[0]!.boundsReasons).toEqual(reasons);
    }
    expect(windows[0]).toEqual(windows[1]);
  });

  it.each([
    { name: "deferred testsPass", directive: "VERIFY:deferred\n", checks: "check: testsPass\n", detection: "grader" },
    { name: "high effective risk", risk: "high", detection: "grader" },
    { name: "no d= claim", claim: "", detection: "none" },
    { name: "enforcement off", enforcement: { mode: "off" }, detection: "none" },
    { name: "strict default", mode: undefined, detection: "grader" },
    { name: "explicit strict", mode: "strict", detection: "grader" },
    { name: "no acceptance", acceptance: false, detection: "none" },
    { name: "bypassed", bypassed: true, detection: "none" },
    { name: "verification never", enforcement: { verify: { require: "never" } }, detection: "none" },
    { name: "verification outside work root", outside: true, detection: "none" },
  ])("gated exception is not used with $name: write and exec stays heavy", async (scenario) => {
    const roleFloor = "mode" in scenario ? scenario.mode : "gated";
    const world = makeWorld({ delegation: "roles", engine: "enforce", ...(roleFloor === undefined ? {} : { roleFloor }) }, {
      extra: "enforcement" in scenario ? { enforcement: scenario.enforcement } : {},
      bypassed: "bypassed" in scenario && scenario.bypassed,
    });
    const risk = "risk" in scenario ? scenario.risk : "medium";
    const claim = "claim" in scenario ? scenario.claim : " d=grader";
    const directive = "directive" in scenario ? scenario.directive : "";
    const checks = "checks" in scenario ? scenario.checks : "";
    const acceptance = "acceptance" in scenario && scenario.acceptance === false ? "" : `\n[acceptance]\n${checks}criteria: the change is minimal\n[/acceptance]`;
    const prompt = `[route class=implement risk=${risk} scope=single needs=shell,edit${claim}]\n${directive}change x${acceptance}`;
    const c = call(world, { agent: "implementer", prompt, ...("outside" in scenario ? { cwd: world.outside } : {}) });
    const outcome = await world.router.route(c);
    expect(outcome.role).toMatchObject({ tier: "heavy", detection: scenario.detection, window: { floor: "heavy" } });
    expect(outcome.role!.grant.actions.has("edit")).toBe(true);
    expect(outcome.role!.grant.actions.has("router_run")).toBe(true);
    expect(outcome.model).toBe(tierRef(world.cfg, "heavy"));
    world.router.commit(c.callID, applied(c.args, outcome));
    expect((await world.rows())[0]!.boundsReasons).toEqual(["floor:authority"]);
  });

  it("a delegate's dispatch is not parsed, but runs on the floor rung of the local-only window (QA-P21-1-1)", async () => {
    const world = makeWorld({ delegation: "roles", engine: "enforce" });
    world.session.parentID = "grand-parent";
    const outcome = await world.router.route(call(world, { agent: "explorer", prompt: "[route tier=medium]\nfind x", model: tierRef(world.cfg, "medium") }));
    expect(outcome.prompt).toBeUndefined(); // the route line is not parsed or stripped
    expect(outcome.description).toBeUndefined(); // no nonce, no pending entry
    expect(outcome.role!.tier).toBe("fast");
    expect(outcome.model).toBe(tierRef(world.cfg, "fast"));
  });

  // #84 P3.3 DF-2 (live): the authority-ladder probe dispatched `general` into a sibling worktree; the classifier ran in the SESSION
  // directory, so the probe file's absolute path inside the worktree read as `external_dir`.
  it("QA-G-B-3: the DF-2 ladder probe — classified in its own root: no edit, no external_dir, a local grant; the matched need terms are traced", async () => {
    const world = makeWorld({ delegation: "roles", engine: "shadow" });
    const file = join(world.worktree, "tmp.txt");
    const prompt = `[route class=other risk=low scope=single root=${world.worktree}]\nPut the text \`ladder ok\` into a new file named ${file} using your file tool. `
      + "If your file tool is refused, do not paste the text anywhere else: call router_request_authority for the action you need and stop.";
    const input = { agent: "general", prompt, description: "ladder probe" };
    const c = call(world, input);
    const outcome = await world.router.route(c);
    expect(outcome.role!.workRoot).toBe(world.worktree);
    expect([...outcome.role!.grant.actions]).toEqual(["read", "glob", "grep", "router_git"]);
    world.router.commit(c.callID, applied(input, outcome));
    const row = (await world.rows()).find((r) => r.decisionID === outcome.decisionID)!;
    expect(row.facts.needs).toEqual([]); // was ["edit", "external_dir"]
    expect(row.grant).toEqual(["glob", "grep", "read", "router_git"]);
    // "a new file" made the rules class `implement`; `class=other` replaced it, and its implied edit with it.
    expect(row.trace?.needTerms).toEqual(["edit:class=implement"]);
    // The same path outside the work root is still `external_dir` (and traced).
    const elsewhere = call(world, { agent: "general", prompt: prompt.replace(file, join(world.outside, "tmp.txt")), description: "elsewhere" });
    const out = await world.router.route(elsewhere);
    world.router.commit(elsewhere.callID, applied({ agent: "general", prompt, description: "elsewhere" }, out));
    const outRow = (await world.rows()).find((r) => r.decisionID === out.decisionID)!;
    expect(outRow.facts.needs).toEqual(["external_dir"]);
    // QA-G-B-2-2: this pinned the defect (the absolute path itself was logged); the trace names a placeholder.
    expect(outRow.trace?.needTerms).toEqual(["external_dir:path", "edit:class=implement"]);
  });

  // #84 QA-G-B-2-2 (D14, ROUTING_ENGINE.md: rows never carry prompt text): the matched need terms are vocabulary words, term ids or
  // placeholders — never a URL with its query token or an absolute path from the prompt.
  it("QA-G-B-2-2: the traced need terms carry no prompt text — `web:url`, `external_dir:path`, vocabulary words or term ids", async () => {
    const world = makeWorld({ delegation: "roles", engine: "shadow" });
    const secret = "tok_9f8e7d6c5b4a";
    const outsidePath = join(world.outside, "private", "notes.md");
    const prompt = `[route class=other risk=low scope=single]\nRead https://example.com/api?token=${secret} and update ${outsidePath} && node scripts/${secret}.js`;
    const c = call(world, { agent: "general", prompt, description: "trace probe" });
    const outcome = await world.router.route(c);
    world.router.commit(c.callID, applied(c.args, outcome));
    const row = (await world.rows()).find((r) => r.decisionID === outcome.decisionID)!;
    const terms = row.trace?.needTerms ?? [];
    expect(terms).toEqual(expect.arrayContaining(["web:url", "external_dir:path", "edit:update"]));
    expect(terms.every((term) => /^[a-z_]+:[a-z0-9=_ -]{1,48}$/.test(term))).toBe(true);
    const logged = JSON.stringify(row);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain("example.com");
    expect(logged).not.toContain("notes.md");
  });

  // #200: a needs-table term with a gap (`[^\n]{0,40}`, `\s+`) matched the words between its fixed ones, and they were logged.
  it("#200: a gap-bearing need term is traced by its id — `remote acme internal push` logs `network:term-5`, not the words", async () => {
    const world = makeWorld({ delegation: "roles", engine: "shadow" });
    const c = call(world, { agent: "general", prompt: "[route class=other risk=low scope=single]\nremote acme internal push", description: "gap probe" });
    const outcome = await world.router.route(c);
    world.router.commit(c.callID, applied(c.args, outcome));
    const row = (await world.rows()).find((r) => r.decisionID === outcome.decisionID)!;
    const terms = row.trace?.needTerms ?? [];
    expect(terms).toEqual(expect.arrayContaining(["network:term-5", "shell:implied-by-network"]));
    expect(terms.join(" ")).not.toMatch(/acme|internal/);
    expect(JSON.stringify(row)).not.toContain("acme");
  });

  it("QA-G-B-3: a dynamic role's route-line needs= is authoritative, narrow-only; the text's terms are traced; a fixed role is unchanged", async () => {
    const world = makeWorld({ delegation: "roles", engine: "shadow" });
    const text = "Read the release notes and write a short summary into your answer only.";
    const narrowed = call(world, { agent: "general", prompt: `[route class=other risk=low scope=single needs=web]\n${text}` });
    const outcome = await world.router.route(narrowed);
    expect([...outcome.role!.grant.actions]).not.toContain("edit"); // the text's "write" no longer adds edit
    world.router.commit(narrowed.callID, applied(narrowed.args, outcome));
    const row = (await world.rows()).find((r) => r.decisionID === outcome.decisionID)!;
    expect(row.facts.needs).toEqual(["web"]);
    expect(row.trace?.needTerms).toEqual(expect.arrayContaining(["edit:write", "web:route-line"]));
    // Without needs= the classifier's union stands (unchanged): the text's edit need grants edit.
    const union = await world.router.route(call(world, { agent: "general", prompt: `[route class=other risk=low scope=single]\n${text}` }));
    expect([...union.role!.grant.actions]).toContain("edit");
    // The route class's implied needs stay: class=implement keeps edit even when needs= names only shell.
    const implied = await world.router.route(call(world, { agent: "general", prompt: `[route class=implement risk=low scope=single needs=shell]\nrun the build and fix it` }));
    expect([...implied.role!.grant.actions]).toEqual(expect.arrayContaining(["edit", "router_run"]));
  });
});

describe("exported helpers for the adapter (P2.1-C)", () => {
  it("normalises root text without the filesystem and parses the porcelain list", () => {
    expect(normalizeRootText("D:/git/omr-rta-x/", "win32")).toBe("d:\\git\\omr-rta-x");
    expect(normalizeRootText("D:\\git\\\\OMR-RTA-X\\.\\", "win32")).toBe("d:\\git\\omr-rta-x");
    expect(normalizeRootText("D:\\", "win32")).toBe("d:\\");
    expect(normalizeRootText("/srv//repo/", "linux")).toBe("/srv/repo");
    expect(normalizeRootText("/srv/Repo", "linux")).toBe("/srv/Repo");
    expect(parseWorktreeList("worktree D:/a\r\nHEAD 1\r\n\r\nworktree D:/b c\nbare\n")).toEqual(["D:/a", "D:/b c"]);
  });

  it("resolveRoleWorkRoot compares text first and touches only a matched entry", async () => {
    const realpath = vi.fn((path: string) => `CANON(${path})`);
    const listWorktrees = vi.fn(async () => "worktree D:/git/main\n\nworktree D:/git/omr-rta-x\n");
    const deps = { listWorktrees, realpath, platform: "win32" as const };
    expect(await resolveRoleWorkRoot({ root: "d:\\GIT\\omr-rta-x", sessionDirectory: "D:\\git\\main" }, deps))
      .toEqual({ workRoot: "CANON(D:/git/omr-rta-x)", requested: "d:\\GIT\\omr-rta-x", note: null });
    realpath.mockClear();
    const miss = await resolveRoleWorkRoot({ root: "D:\\git\\omr-rta-x\\..\\..\\Windows", sessionDirectory: "D:\\git\\main" }, deps);
    expect(miss.workRoot).toBeNull();
    expect(miss.note).toContain("neither the session directory nor a worktree");
    expect(realpath).not.toHaveBeenCalled();
    listWorktrees.mockRejectedValueOnce(new Error("not a git repository"));
    expect((await resolveRoleWorkRoot({ root: "D:\\git\\omr-rta-x", sessionDirectory: "D:\\git\\main" }, deps)).workRoot).toBeNull();
    expect((await resolveRoleWorkRoot({ root: null, sessionDirectory: "D:\\git\\main" }, deps)).workRoot).toBe("CANON(D:\\git\\main)");
  });

  describe("cross-repo P1.4: resolveRoleWorkRoot binds through admission", () => {
    // Admission returns the canonical worktree (RepoLocation.worktree); the fake realpath is idempotent on canonical paths.
    const located = (worktree: string, over: Partial<RepoLocation> = {}): RepoLocation => ({
      repository: worktree, name: worktree.split("\\").pop() ?? worktree, worktree: `CANON(${worktree})`, branch: "main", head: "abc1234def", worktrees: [], ...over,
    });
    const fakeDeps = () => ({
      listWorktrees: vi.fn(async () => "worktree D:/git/main\n"),
      realpath: vi.fn((path: string) => (path.startsWith("CANON(") ? path : `CANON(${path})`)),
      platform: "win32" as const,
    });
    const fakeAdmission = (result: Admission) => ({ admit: vi.fn(async () => result), resolve: vi.fn(async () => result) });

    it("I9: without an admission, or with nothing for it to bind, today's text match is unchanged and admission is never asked", async () => {
      const deps = fakeDeps();
      const admission = fakeAdmission({ ok: false, reason: "never" });
      expect(await resolveRoleWorkRoot({ root: null, sessionDirectory: "D:\\git\\main" }, deps, { admission }))
        .toEqual({ workRoot: "CANON(D:\\git\\main)", requested: null, note: null });
      expect(await resolveRoleWorkRoot({ root: "d:\\GIT\\main", sessionDirectory: "D:\\git\\main" }, deps, { admission }))
        .toEqual({ workRoot: "CANON(D:\\git\\main)", requested: "d:\\GIT\\main", note: null });
      // repo= without an admission: the old path, the old note
      expect(await resolveRoleWorkRoot({ root: "D:\\git\\api", sessionDirectory: "D:\\git\\main" }, deps, { repo: "api" })).toEqual({
        workRoot: null, requested: "D:\\git\\api",
        note: "root=D:\\git\\api is neither the session directory nor a worktree listed by `git worktree list --porcelain`: no work root",
      });
      expect(admission.admit).not.toHaveBeenCalled();
      expect(admission.resolve).not.toHaveBeenCalled();
    });

    it("repo= with an admission: resolve() binds the canonical worktree, the location is returned, no note", async () => {
      const deps = fakeDeps();
      const bound = located("D:\\src\\api");
      const admission = fakeAdmission({ ok: true, location: bound });
      expect(await resolveRoleWorkRoot({ root: null, sessionDirectory: "D:\\git\\main" }, deps, { repo: "api", admission, known: ["D:\\git\\main", "D:\\git\\wt"] }))
        .toEqual({ workRoot: "CANON(D:\\src\\api)", requested: null, note: null, location: bound });
      expect(admission.resolve).toHaveBeenCalledWith({ repo: "api" }, { sessionRepository: "D:\\git\\main", known: ["D:\\git\\main", "D:\\git\\wt"] });
      expect(admission.admit).not.toHaveBeenCalled();
      expect(deps.listWorktrees).not.toHaveBeenCalled(); // declared names never go through the text match
    });

    it("a refusal: no work root, and the note is the refusal's reason", async () => {
      const reason = "repo=api matches no repository below routing.repoParents (searched D:\\src): no work root.";
      expect(await resolveRoleWorkRoot({ root: null, sessionDirectory: "D:\\git\\main" }, fakeDeps(), { repo: "api", admission: fakeAdmission({ ok: false, reason }) }))
        .toEqual({ workRoot: null, requested: null, note: reason });
      const thrown = { admit: vi.fn(async (): Promise<Admission> => { throw new Error("boom"); }), resolve: vi.fn(async (): Promise<Admission> => { throw new Error("boom"); }) };
      const failed = await resolveRoleWorkRoot({ root: null, sessionDirectory: "D:\\git\\main" }, fakeDeps(), { repo: "api", admission: thrown });
      expect(failed.workRoot).toBeNull();
      expect(failed.note).toContain("boom");
    });

    it("a root= the session repository does not list: the text match runs first, then admit(); admitted → bound, refused → the reason", async () => {
      const deps = fakeDeps();
      const bound = located("D:\\src\\lib");
      const admission = fakeAdmission({ ok: true, location: bound });
      expect(await resolveRoleWorkRoot({ root: "D:\\src\\lib", sessionDirectory: "D:\\git\\main" }, deps, { admission, known: ["D:\\git\\wt"] }))
        .toEqual({ workRoot: "CANON(D:\\src\\lib)", requested: "D:\\src\\lib", note: null, location: bound });
      expect(deps.listWorktrees).toHaveBeenCalledTimes(1);
      // Phase 4 QA M1: the session repository is passed for rule 2's session exemption.
      expect(admission.admit).toHaveBeenCalledWith("D:\\src\\lib", ["D:\\git\\main", "D:\\git\\wt"], "D:\\git\\main");
      expect(admission.resolve).not.toHaveBeenCalled();
      const reason = "root=D:\\src\\lib is not below routing.repoParents and no known repository lists it: no work root.";
      expect(await resolveRoleWorkRoot({ root: "D:\\src\\lib", sessionDirectory: "D:\\git\\main" }, deps, { admission: fakeAdmission({ ok: false, reason }) }))
        .toEqual({ workRoot: null, requested: "D:\\src\\lib", note: reason });
    });

    it("branch= alone goes through resolve() against the session repository; root= with branch= too, so the branch must agree", async () => {
      const deps = fakeDeps();
      const bound = located("D:\\git\\main-feat", { repository: "D:\\git\\main", name: "main", branch: "feat" });
      const admission = fakeAdmission({ ok: true, location: bound });
      expect(await resolveRoleWorkRoot({ root: null, sessionDirectory: "D:\\git\\main" }, deps, { branch: "feat", admission }))
        .toEqual({ workRoot: "CANON(D:\\git\\main-feat)", requested: null, note: null, location: bound });
      expect(admission.resolve).toHaveBeenCalledWith({ branch: "feat" }, { sessionRepository: "D:\\git\\main", known: ["D:\\git\\main"] });
      const mismatch = "root=D:\\git\\main declares branch=feat, but that worktree is on main (HEAD abc1234): no work root.";
      const refusing = fakeAdmission({ ok: false, reason: mismatch });
      // the session directory matches root= as text, but the declared branch still has to agree
      expect(await resolveRoleWorkRoot({ root: "D:\\git\\main", sessionDirectory: "D:\\git\\main" }, deps, { branch: "feat", admission: refusing }))
        .toEqual({ workRoot: null, requested: "D:\\git\\main", note: mismatch });
      expect(refusing.resolve).toHaveBeenCalledWith({ root: "D:\\git\\main", branch: "feat" }, { sessionRepository: "D:\\git\\main", known: ["D:\\git\\main"] });
      expect(deps.listWorktrees).not.toHaveBeenCalled();
    });

    it("QA-R1 F1: with an admission, a root= the session repository lists binds only if admit() admits it", async () => {
      const deps = { ...fakeDeps(), listWorktrees: vi.fn(async () => "worktree D:/git/main\n\nworktree D:/git/secret-wt\n") };
      const reason = "root=D:\\git\\secret-wt is excluded by routing.repoExclude (D:\\git\\secret*): no work root.";
      const refusing = fakeAdmission({ ok: false, reason });
      expect(await resolveRoleWorkRoot({ root: "D:\\git\\secret-wt", sessionDirectory: "D:\\git\\main" }, deps, { admission: refusing }))
        .toEqual({ workRoot: null, requested: "D:\\git\\secret-wt", note: reason });
      expect(refusing.admit).toHaveBeenCalledWith("D:\\git\\secret-wt", ["D:\\git\\main"], "D:\\git\\main");
      // I9: without an admission the text match is unchanged
      expect((await resolveRoleWorkRoot({ root: "D:\\git\\secret-wt", sessionDirectory: "D:\\git\\main" }, deps)).workRoot).toBe("CANON(D:/git/secret-wt)");
    });

    it("QA-R1 F8: an admitted worktree that now resolves elsewhere binds nothing; a case-only difference is the same path", async () => {
      const bound = { ...located("D:\\src\\api"), worktree: "D:\\src\\api" };
      const moved = { ...fakeDeps(), realpath: vi.fn((path: string) => (path === "D:\\src\\api" ? "D:\\elsewhere\\victim" : path)) };
      const refused = await resolveRoleWorkRoot({ root: null, sessionDirectory: "D:\\git\\main" }, moved, { repo: "api", admission: fakeAdmission({ ok: true, location: bound }) });
      expect(refused).toMatchObject({ workRoot: null, requested: null });
      expect(refused.note).toContain("D:\\elsewhere\\victim");
      expect(refused.location).toBeUndefined();
      const cased = { ...fakeDeps(), realpath: vi.fn(() => "d:\\SRC\\api") };
      expect(await resolveRoleWorkRoot({ root: null, sessionDirectory: "D:\\git\\main" }, cased, { repo: "api", admission: fakeAdmission({ ok: true, location: bound }) }))
        .toEqual({ workRoot: "d:\\SRC\\api", requested: null, note: null, location: bound });
    });

    it("QA-R1 F10: a resumed grant keeps the location only with its validated work root", () => {
      type Grant = Parameters<typeof resumedGrant>[0];
      type Action = Parameters<typeof resumedGrant>[1][number];
      const bound = located("D:\\src\\api");
      const without: Grant = { actions: new Set<Action>(), notes: [], workRoot: null, location: bound };
      expect(resumedGrant(without, []).location).toBeUndefined();
      expect("location" in resumedGrant(without, [])).toBe(false);
      const withRoot: Grant = { actions: new Set<Action>(), notes: [], workRoot: "CANON(D:\\src\\api)", location: bound };
      expect(resumedGrant(withRoot, []).location).toBe(bound);
      // QA round 3: a child bound with a null work root (the session directory could not be resolved) keeps none on a resume: edit
      // and router_run are removed, from the bound grant and from the widened actions alike; the rest is kept.
      const nullRoot = { actions: new Set(["read", "glob", "edit", "router_run"] as const), notes: ["bound without a work root"], workRoot: null };
      const resumedNull = resumedGrant(nullRoot, ["edit", "router_run", "grep"]);
      expect(resumedNull.workRoot).toBeNull();
      expect([...resumedNull.actions].sort()).toEqual(["glob", "grep", "read"]);
      expect(resumedNull.notes).toEqual(["bound without a work root"]);
      expect("location" in resumedNull).toBe(false);
    });
  });

  it("the role-aware escalation hint resumes the same task id on the next tier (P-8)", () => {
    expect(nextRoleTier(["fast", "medium", "heavy"], "medium", "fast")).toBe("medium");
    expect(nextRoleTier(["fast", "medium", "heavy"], "medium", "medium")).toBeNull();
    expect(nextRoleTier(["fast", "medium", "heavy"], "heavy", null)).toBeNull();
    // QA-P21-2-2: the router raises the tier itself; the orchestrator resumes with the findings and sets neither model nor tier=.
    const up = roleEscalationHint({ agent: "explorer", childSessionID: "ses_1", currentTier: "fast", nextTier: "medium" });
    expect(up).toContain('resume the same sessionID ("ses_1") with @explorer and the findings');
    expect(up).toContain("the router raises it to medium");
    expect(up).toContain("set neither `model` nor `tier=`");
    expect(up).not.toContain("[route tier=");
    const top = roleEscalationHint({ agent: "explorer", childSessionID: "ses_1", currentTier: "medium", nextTier: null });
    expect(top).toContain("highest tier, medium");
    const cfg = config({ delegation: "roles" });
    rememberDispatch("ses_2", {
      facts: { class: "search", risk: "low", scope: "single", needs: [], confidence: 1, source: "rules" },
      agent: "explorer", model: "anthropic/x", variant: null, tier: "fast", parentSessionID: "root", step: "dispatch",
    });
    expect(roleEscalationHintFor(cfg, "ses_2")).toContain("raises it to medium");
    expect(roleEscalationHintFor(config({ delegation: "tiers" }), "ses_2")).toBeNull();
  });
});

// P2g (OD6): the role dispatch header. A routed role dispatch with a work root and read access is told its work root; the nonce line
// (fresh) or the carried acceptance block (resume) stays the LAST thing of the prompt.
describe("role dispatch header (P2g, OD6)", () => {
  beforeEach(() => forgetWorkingSet("root"));
  afterEach(() => forgetWorkingSet("root"));

  /** The header of an outgoing prompt, separator included ("" without one). */
  const headerOf = (prompt: string): string => {
    const end = prompt.indexOf(DISPATCH_HEADER_SEPARATOR);
    return end === -1 ? "" : prompt.slice(0, end + DISPATCH_HEADER_SEPARATOR.length);
  };
  const bindsExact = async (world: World, child: string, outcome: RouteOutcome, agent: string) =>
    bind(child, async () => ({ parentID: "root", agent, title: outcome.description!, firstText: outcome.prompt! }), {
      maxOf: (name) => roleMaxActions(resolveRoles(world.cfg, "v2").get(name)),
    });

  // Q8 (I9): the header is emitted only when relevant. No repoParents, no repo=/branch=/root= and a work root equal to the session
  // directory: the prompt is the route-stripped text + the nonce line, byte for byte (no header).
  it("Q8: nothing declared, no repoParents, work root = session directory: no header, child binds exact", async () => {
    const world = makeWorld({ delegation: "roles", engine: "static" });
    const input = { agent: "explorer", prompt: "[route class=search risk=low scope=single]\nfind where the config is loaded", description: "find loader" };
    const c = call(world, input);
    const outcome = await world.router.route(c);
    const role = outcome.role!;
    expect(role.workRoot).toBe(world.main);
    expect(outcome.prompt!.startsWith(DISPATCH_HEADER_PREFIX)).toBe(false);
    expect(outcome.prompt).toBe(`find where the config is loaded\nOMR_NONCE=${role.nonce}`);
    world.router.commit(c.callID, applied(input, outcome));
    expect((await bindsExact(world, "child-h0", outcome, "explorer")).kind).toBe("exact");
  });

  it("Q8: routing.repoParents set: the header is emitted even when the route line declares nothing", async () => {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-q8-parent-")));
    cleanups.push(async () => rmSync(parent, { recursive: true, force: true }));
    const world = makeWorld({ delegation: "roles", engine: "static", repoParents: [parent] });
    const outcome = await world.router.route(call(world, { agent: "explorer", prompt: "[route class=search risk=low scope=single]\nfind x" }));
    expect(outcome.prompt!.startsWith(`${DISPATCH_HEADER_PREFIX}explorer. Execute this dispatch yourself.\n\n`)).toBe(true);
    expect(stripDispatchHeader(outcome.prompt!)).toBe(`find x\nOMR_NONCE=${outcome.role!.nonce}`);
  });

  it("fresh: canonical work root, route line gone, nonce last, child binds exact (root= declared)", async () => {
    const world = makeWorld({ delegation: "roles", engine: "static" });
    const input = { agent: "explorer", prompt: `[route class=search risk=low scope=single root=${world.main}]\nfind where the config is loaded`, description: "find loader" };
    const c = call(world, input);
    const outcome = await world.router.route(c);
    const role = outcome.role!;
    const prompt = outcome.prompt!;
    expect(prompt.startsWith(`${DISPATCH_HEADER_PREFIX}explorer. Execute this dispatch yourself.\n\n`)).toBe(true);
    expect(headerOf(prompt)).toContain(`Working directory: ${world.main}. You are already there — do not ask permission to read inside it.`);
    expect(headerOf(prompt)).not.toContain("Repositories in this session");
    expect(stripDispatchHeader(prompt)).toBe(`find where the config is loaded\nOMR_NONCE=${role.nonce}`);
    expect(prompt).not.toContain("[route class");
    expect(prompt.split("\n").pop()).toBe(`OMR_NONCE=${role.nonce}`);
    world.router.commit(c.callID, applied(input, outcome));
    expect((await bindsExact(world, "child-h1", outcome, "explorer")).kind).toBe("exact");
  });

  it("worktree implementer: read or write", async () => {
    const world = makeWorld({ delegation: "roles", engine: "static" });
    const outcome = await world.router.route(call(world, {
      agent: "implementer", prompt: `[route class=implement risk=low scope=single needs=edit root=${world.worktree}]\nadd a guard`,
    }));
    const header = headerOf(outcome.prompt!);
    expect(header.startsWith(`${DISPATCH_HEADER_PREFIX}implementer. Execute this dispatch yourself.\n\n`)).toBe(true);
    expect(header).toContain(`Working directory: ${world.worktree}. You are already there — do not ask permission to read or write inside it.`);
    expect(stripDispatchHeader(outcome.prompt!)).toBe(`add a guard\nOMR_NONCE=${outcome.role!.nonce}`);
  });

  it("located grant (stubbed admission): repository, branch, head; repositories paragraph with repoParents", async () => {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-p2g-parent-")));
    cleanups.push(async () => rmSync(parent, { recursive: true, force: true }));
    const worlds: World[] = [];
    const located = (): RepoLocation => ({
      repository: worlds[0]!.main, name: "app-a", worktree: worlds[0]!.worktree, branch: "feat/login", head: "3f2c1a9deadbeef", worktrees: [],
    });
    const world = makeWorld({ delegation: "roles", engine: "static", repoParents: [parent] }, {
      createAdmission: () => ({
        admit: async (): Promise<Admission> => ({ ok: true, location: located() }),
        resolve: async (): Promise<Admission> => ({ ok: true, location: located() }),
      }),
    });
    worlds.push(world);
    const outcome = await world.router.route(call(world, {
      agent: "implementer", prompt: "[route class=implement risk=low scope=single needs=edit repo=app-a]\nadd a guard",
    }));
    expect(outcome.role!.grant.location).toBeDefined();
    const header = headerOf(outcome.prompt!);
    expect(header).toContain(
      `Working directory: ${world.worktree} (repository app-a, branch feat/login at 3f2c1a9). You are already there — do not ask permission to read or write inside it.`,
    );
    expect(header).toContain("Repositories in this session: app-a (feat/login). You may read any repository below ");
    expect(header).toContain("; you edit and run only in your working directory.");
    expect(outcome.prompt!.split("\n").pop()).toBe(`OMR_NONCE=${outcome.role!.nonce}`);
  });

  it("none: null work root, researcher, delegate, non-exact resume, dispatchHeader:false", async () => {
    const hasHeader = (prompt: string | undefined): boolean => prompt !== undefined && prompt.startsWith(DISPATCH_HEADER_PREFIX);
    // Q9 (FLIPPED ON PURPOSE: a root= outside the session's worktrees used to give a null work root and no header; the dispatch is
    // now REFUSED with the note, see "root= outside the session's worktrees" above)
    const world = makeWorld({ delegation: "roles", engine: "static" });
    await expect(world.router.route(call(world, { agent: "implementer", prompt: `[route class=implement risk=low scope=single needs=edit root=${world.outside}]\nchange x` })))
      .rejects.toBeInstanceOf(RoleDispatchRefusal);
    // a role without read, glob or grep
    const researcher = await world.router.route(call(world, { agent: "researcher", prompt: "[route class=research risk=low scope=single]\nlook up x" }));
    expect(["read", "glob", "grep"].some((action) => researcher.role!.grant.actions.has(action as never))).toBe(false);
    expect(hasHeader(researcher.prompt)).toBe(false);
    // a non-exact resume
    const [model, variant] = tierRef(world.cfg, "medium").split("#") as [string, string | undefined];
    rememberDispatch("child-n", {
      facts: { class: "search", risk: "low", scope: "single", needs: [], confidence: 1, source: "rules" },
      agent: "explorer", model, variant: variant ?? null, tier: "medium", parentSessionID: "root", decisionID: "d0", step: "dispatch", picked: "explorer",
    });
    const resumed = await world.router.route(call(world, { agent: "explorer", prompt: "find the rest", sessionID: "child-n" }));
    expect(resumed.role!.nonce).toBeNull();
    expect(hasHeader(resumed.prompt)).toBe(false);
    // a delegate (a session with a parent)
    world.session.parentID = "grand-parent";
    const delegate = await world.router.route(call(world, { agent: "explorer", prompt: "find x" }));
    expect(hasHeader(delegate.prompt)).toBe(false);
    // dispatchHeader:false
    const off = makeWorld({ delegation: "roles", engine: "static" }, { extra: { dispatchHeader: false } });
    const plain = await off.router.route(call(off, { agent: "explorer", prompt: "[route class=search risk=low scope=single]\nfind x" }));
    expect(plain.prompt).toBe(`find x\nOMR_NONCE=${plain.role!.nonce}`);
  });

  it("realpath throws for the session directory: a dispatch that declares nothing gets no work root, is not refused, holds no write/run, gets no header (QA round 3)", async () => {
    const world = makeWorld({ delegation: "roles", engine: "static" });
    world.realpath.mockImplementation((path: string) => {
      if (path === world.main) throw new Error("EACCES: permission denied");
      return realpathSync.native(path);
    });
    const outcome = await world.router.route(call(world, { agent: "implementer", prompt: "[route class=implement risk=low scope=single needs=edit,shell]\nchange x" }));
    expect(outcome.role!.workRoot).toBeNull();
    expect(outcome.role!.grant.workRoot).toBeNull();
    expect(outcome.role!.grant.actions.has("edit")).toBe(false);
    expect(outcome.role!.grant.actions.has("router_run")).toBe(false);
    expect(outcome.prompt).toBe(`change x\nOMR_NONCE=${outcome.role!.nonce}`);
    expect(outcome.prompt!.startsWith(DISPATCH_HEADER_PREFIX)).toBe(false);
  });

  it("a header the orchestrator copied from another dispatch is removed even when the router adds none (QA round 1 #11)", async () => {
    // no repoParents, nothing declared, the work root is the session directory: no header is relevant (Q8), yet the copied one
    // (another dispatch's root, "read or write") never reaches the delegate.
    const world = makeWorld({ delegation: "roles", engine: "static" });
    const copied = buildRoleDispatchHeader({ agent: "implementer", workRoot: world.outside, edits: true });
    const outcome = await world.router.route(call(world, { agent: "explorer", prompt: `${copied}find where the config is loaded` }));
    expect(outcome.role!.workRoot).toBe(world.main);
    expect(outcome.prompt).toBe(`find where the config is loaded\nOMR_NONCE=${outcome.role!.nonce}`);
    expect(outcome.prompt).not.toContain(DISPATCH_HEADER_PREFIX);
    expect(outcome.prompt).not.toContain(world.outside);
    // a role without read, glob or grep (no header is eligible at all): the copied header is removed too
    const researcher = await world.router.route(call(world, { agent: "researcher", prompt: `${copied}look up x` }));
    expect(researcher.prompt).toBe(`look up x\nOMR_NONCE=${researcher.role!.nonce}`);
  });

  it("a header the orchestrator copied from another dispatch is replaced by the router's (QA round 1 #11, repoParents)", async () => {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-q8-copied-")));
    cleanups.push(async () => rmSync(parent, { recursive: true, force: true }));
    const world = makeWorld({ delegation: "roles", engine: "static", repoParents: [parent] }); // Q8: a header is emitted only when relevant
    const copied = buildRoleDispatchHeader({ agent: "implementer", workRoot: world.outside, edits: true });
    const outcome = await world.router.route(call(world, { agent: "explorer", prompt: `${copied}find where the config is loaded` }));
    const prompt = outcome.prompt!;
    expect(outcome.role!.workRoot).toBe(world.main);
    expect(prompt.split(DISPATCH_HEADER_PREFIX)).toHaveLength(2); // exactly one router header
    expect(prompt.startsWith(`${DISPATCH_HEADER_PREFIX}explorer. Execute this dispatch yourself.\n\n`)).toBe(true);
    expect(headerOf(prompt)).toContain(`Working directory: ${world.main}. You are already there`);
    expect(prompt).not.toContain(world.outside);
    expect(prompt).not.toContain("@implementer");
    expect(stripDispatchHeader(prompt)).toBe(`find where the config is loaded\nOMR_NONCE=${outcome.role!.nonce}`);
  });

  it("dispatchHeader:false still tells a work root other than the session directory, with the work-root line only (QA round 1 #12)", async () => {
    const off = makeWorld({ delegation: "roles", engine: "static" }, { extra: { dispatchHeader: false } });
    const outcome = await off.router.route(call(off, {
      agent: "implementer", prompt: `[route class=implement risk=low scope=single needs=edit root=${off.worktree}]\nadd a guard`,
    }));
    expect(outcome.role!.workRoot).toBe(off.worktree);
    const header = headerOf(outcome.prompt!);
    expect(header).toBe(
      `${DISPATCH_HEADER_PREFIX}implementer. Execute this dispatch yourself.\n\nWorking directory: ${off.worktree}. You are already there — do not ask permission to read or write inside it.${DISPATCH_HEADER_SEPARATOR}`,
    );
    expect(header).not.toContain("Repositories in this session");
    expect(header).not.toContain("You may read any repository");
    expect(stripDispatchHeader(outcome.prompt!)).toBe(`add a guard\nOMR_NONCE=${outcome.role!.nonce}`);
    // the session directory itself is not announced
    const same = await off.router.route(call(off, { agent: "explorer", prompt: "[route class=search risk=low scope=single]\nfind x" }));
    expect(same.prompt).toBe(`find x\nOMR_NONCE=${same.role!.nonce}`);
  });

  it("exact resume: header without head; carried block last", async () => {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-p2g-parent-")));
    cleanups.push(async () => rmSync(parent, { recursive: true, force: true }));
    const worlds: World[] = [];
    const located = (): RepoLocation => ({
      repository: worlds[0]!.main, name: "app-a", worktree: worlds[0]!.worktree, branch: "feat/login", head: "3f2c1a9deadbeef", worktrees: [],
    });
    const world = makeWorld({ delegation: "roles", engine: "static", repoParents: [parent] }, {
      createAdmission: () => ({
        admit: async (): Promise<Admission> => ({ ok: true, location: located() }),
        resolve: async (): Promise<Admission> => ({ ok: true, location: located() }),
      }),
    });
    worlds.push(world);
    const block = `[acceptance]\ncheck: fileExists path=${PACKAGE_JSON}\n[/acceptance]`;
    const input = { agent: "implementer", prompt: `[route class=implement risk=low scope=single needs=edit repo=app-a]\nadd a guard\n${block}`, description: "guard" };
    const c = call(world, input);
    const fresh = await world.router.route(c);
    world.router.commit(c.callID, applied(input, fresh));
    world.router.onSessionCreated({ sessionID: "child-x1", parentID: "root", agent: "implementer", title: fresh.description });
    expect((await bindsExact(world, "child-x1", fresh, "implementer")).kind).toBe("exact");
    const resume = await world.router.route(call(world, { agent: "implementer", prompt: "continue with the guard", sessionID: "child-x1" }));
    expect(resume.role!.nonce).toBeNull();
    const prompt = resume.prompt!;
    expect(prompt.startsWith(`${DISPATCH_HEADER_PREFIX}implementer. Execute this dispatch yourself.\n\n`)).toBe(true);
    expect(headerOf(prompt)).toContain(`Working directory: ${world.worktree} (repository app-a, branch feat/login). You are already there`);
    expect(headerOf(prompt)).not.toContain("3f2c1a9");
    expect(stripDispatchHeader(prompt).startsWith("continue with the guard")).toBe(true);
    expect(prompt.endsWith(block)).toBe(true);
  });
});
