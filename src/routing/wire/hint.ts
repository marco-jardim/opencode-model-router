/**
 * Context-hook side of the engine (M7, Phase 2.2.1): the generated `R:` line and the per-turn hint.
 *
 * `static` and `shadow` leave the system prompt byte-identical (the snapshots pin it). `advise` and `enforce`:
 *  - swap the taxonomy line of the delegation protocol for `generateTaxonomy(...)` (a class moves only when the winner
 *    has ≥ 5 recorded outcomes, so the line stays the shipped one until evidence exists, D2), and append the route-line
 *    paragraph of `protocol.ts`;
 *  - in advise only, add the per-turn hint: stable class and destination text, computed from the latest user message with
 *    the RULES classifier only (a hint never costs a model call) and cached for the turn, so it does not change between the
 *    steps of one turn. Without a turn-state registry it is one extra system part; with one (Phase 1.2) nothing is pushed:
 *    the hint is kept per session and rendered by the `route-hint` provider into the turn-state tail, and the generated `R:`
 *    line is frozen per session (reused while the config object and the dispatching agent, model and permissions are the
 *    same) so no router system part changes between turns. Fresh routing evidence still reaches the model through the hint.
 *
 * The hint and the generated `R:` line come from the same kernel, but the hint is only emitted when the kernel says
 * `switched` for the class's static tier, i.e. when it agrees with a move the line itself could make (QA focus: a hint
 * must never contradict the `R:` line). Errors are logged and the system prompt stays as the legacy hook built it.
 *
 * Roles mode (`routing.delegation: "roles"`, plan #84 T2.2.1): nothing is added or rewritten — no per-turn hint, no tier
 * `R:` line, no route-line paragraph. The roles protocol carries its own class → role line and route-line keys, and a
 * hint or a tier line would name tiers; a router text that changes per turn would also cost the orchestrator its
 * prompt cache. The check is the roles protocol's heading among the router's own parts, i.e. the text the orchestrator
 * actually carries: a roles config with no enabled role falls back to the tiers protocol, augmented as in tiers mode.
 */

import {
  DELEGATION_PROTOCOL_HEADING,
  ROLES_PROTOCOL_HEADING,
  buildRouteLineProtocol,
  swapTaxonomyLine,
} from "../../router/protocol";
/** The roles heading only counts at the start of a line (QA-P22-2-4): a part that merely quotes it mid-line is not the roles protocol. */
const ROLES_HEADING_LINE = /^## Role Delegation Protocol \(MANDATORY\)$/m;

import type { TurnStateRegistry } from "../../compat/turn-state";
import { classify } from "../classify";
import { CLASS_STATIC_TIER, type TaskFacts } from "../classify/types";
import { buildLadder, decide, floorRankOf, generateTaxonomy, resolveChosen } from "../engine";
import { detectionOf, weakerDetection } from "../engine/plan";
import type { Decision, HostAgentInfo } from "../engine/types";
import type { AgentView } from "./host-info";
import { sessionRulesOf, type EngineRuntime, type Prepared, type WireLogger } from "./runtime";

/** The generated line is recomputed at most this often (and whenever the config object changes). */
export const TAXONOMY_TTL_MS = 60_000;
const TAXONOMY_MEMO_LIMIT = 16;
/** The user text the hint classifies is cut to this many characters. */
export const HINT_MAX_USER_CHARS = 4_000;
const HINT_MEMO_LIMIT = 100;
const DESCRIPTION_MAX = 60;

function oneLine(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

/**
 * Stable one-line class/destination text for a decision that wants to leave the orchestrator's usual agent, or `null` when there is
 * nothing to say: no switch, no target, a pinned decision, or a switch inside the same agent (a variant change of the pick
 * says nothing the orchestrator can act on, QA-2.2-6).
 */
export function buildHint(decision: Decision, facts: Pick<TaskFacts, "class">, descriptions: ReadonlyMap<string, string>): string | null {
  const { target, best, chosen } = decision;
  if (!decision.switched || decision.pinned || target === null || best === null) return null;
  if (target.agent.id === chosen.agent) return null;
  const described = descriptions.get(target.agent.id);
  const destination = `@${target.agent.id}${described === undefined ? "" : ` (${oneLine(described, DESCRIPTION_MAX)})`}`;
  return `Route hint: for ${facts.class} work like this turn, prefer ${destination}.`;
}

/**
 * A user-role text that is harness input, not the user's ask (#191): a child report (the host's `<subagent …>` on 2.0.x and the
 * router's held placeholder; the host's `<background-result …>`, of any kind, on 2.3+) or the router's `<router-verdict …>`
 * entry. On 2.3+ every dispatch reports back this way inside the same turn; read as the ask, it changed the turn's hint.
 */
const HARNESS_ENTRY = /^\s*<(?:subagent|background-result|router-verdict)[\s>]/;

/** Text of the latest user message that is the user's own (not a synthetic `Instructions from:` attachment nor harness input). */
export function latestUserText(messages: readonly unknown[] | undefined): string | null {
  if (messages === undefined) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (typeof message !== "object" || message === null || (message as { role?: unknown }).role !== "user") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    const texts = content
      .filter((part): part is { type: "text"; text: string } =>
        typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string")
      .map((part) => part.text)
      .filter((text) => !/^Instructions from:/m.test(text) && !HARNESS_ENTRY.test(text));
    if (texts.length > 0) return texts.join("\n").slice(0, HINT_MAX_USER_CHARS);
  }
  return null;
}

export interface ContextInput {
  readonly sessionID: string;
  readonly agent: string;
  /** `provider/model` of the model about to answer (the orchestrator's). */
  readonly parentModel: string | null;
  readonly messages?: readonly unknown[];
  /** The router config the hook already loaded. */
  readonly cfg?: Prepared["cfg"];
}

export interface SystemAugmenter {
  /**
   * Called by the context hook after the legacy hook has pushed its text. Rewrites the protocol text in `system` in place
   * and pushes the hint, registering both in `added` (the texts whose vocabulary the adapter translates); with a turn-state
   * registry the hint is kept for the `route-hint` provider instead and nothing is pushed. Never throws.
   */
  augment(input: ContextInput, system: string[], added: Set<string>): Promise<void>;
}

export interface SystemAugmenterDeps {
  readonly runtime: EngineRuntime;
  readonly getSession: (sessionID: string) => Promise<unknown>;
  readonly logger: WireLogger;
  readonly now?: () => number;
  /** v2 only (Phase 1.2): when present the hint goes to the turn-state tail instead of the system array and the `R:` line is frozen per session. */
  readonly turnState?: TurnStateRegistry;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSystemAugmenter(deps: SystemAugmenterDeps): SystemAugmenter {
  const now = deps.now ?? (() => Date.now());
  // QA-2.2-9: the line depends on the config, the dispatching agent, its (and its session's) permissions and the orchestrator's model.
  const taxonomyMemo = new Map<string, { cfg: Prepared["cfg"]; at: number; line: string }>();
  const hints = new Map<string, { key: string; hint: string | null }>();
  // Phase 1.2 (v2 only): the hint of the current request per session, read by the `route-hint` provider; and the frozen `R:` line.
  const routeHints = new Map<string, string>();
  const frozenLines = new Map<string, { memoKey: string; cfg: Prepared["cfg"]; line: string }>();

  if (deps.turnState !== undefined) {
    try {
      deps.turnState.registerTurnStateProvider({
        name: "route-hint",
        order: 90,
        render: (sid) => routeHints.get(sid),
      });
    } catch (error) {
      deps.logger.warn("[router] turn state: the route-hint provider could not be registered", { error: describeError(error) });
    }
  }

  const taxonomyLine = (prepared: Prepared, view: AgentView, input: ContextInput): string => {
    const memoKey = `${input.agent}\u0000${input.parentModel ?? ""}\u0000${JSON.stringify(view.parentRules)}`;
    if (deps.turnState === undefined) return computedTaxonomyLine(prepared, view, input, memoKey);
    // 1.2.4.d: reused while the key (agent name, parent model, parent rules) and the config object are unchanged, so the system prompt
    // does not move between turns. The line is regenerated (an accepted cache break) only when one of those changes: a config/env
    // change, a model switch, other rules. A changed agent catalog alone does not refresh it (a removed host agent can stay named).
    const frozen = frozenLines.get(input.sessionID);
    if (frozen !== undefined && frozen.memoKey === memoKey && frozen.cfg === prepared.cfg) {
      frozenLines.delete(input.sessionID);
      frozenLines.set(input.sessionID, frozen);
      return frozen.line;
    }
    const line = computedTaxonomyLine(prepared, view, input, memoKey);
    frozenLines.delete(input.sessionID);
    frozenLines.set(input.sessionID, { memoKey, cfg: prepared.cfg, line });
    while (frozenLines.size > HINT_MEMO_LIMIT) frozenLines.delete(frozenLines.keys().next().value as string);
    return line;
  };

  const computedTaxonomyLine = (prepared: Prepared, view: AgentView, input: ContextInput, memoKey: string): string => {
    const t = now();
    const memo = taxonomyMemo.get(memoKey);
    if (memo !== undefined && memo.cfg === prepared.cfg && t - memo.at < TAXONOMY_TTL_MS) return memo.line;
    const line = generateTaxonomy({
      cfg: prepared.cfg,
      routing: prepared.routing,
      host: "v2",
      store: prepared.store,
      agents: view.infos,
      pricing: (model) => prepared.catalog.pricing(model),
      session: prepared.session,
      parentModel: input.parentModel,
      logger: deps.logger,
    });
    taxonomyMemo.delete(memoKey);
    taxonomyMemo.set(memoKey, { cfg: prepared.cfg, at: t, line });
    while (taxonomyMemo.size > TAXONOMY_MEMO_LIMIT) taxonomyMemo.delete(taxonomyMemo.keys().next().value as string);
    return line;
  };

  const hintFor = async (prepared: Prepared, view: AgentView, input: ContextInput): Promise<string | null> => {
    const text = latestUserText(input.messages);
    if (text === null) return null;
    const key = `${text.length}:${text.slice(0, 200)}:${text.slice(-200)}`;
    const memo = hints.get(input.sessionID);
    if (memo !== undefined && memo.key === key) return memo.hint;
    const result = await classify({ prompt: text }, { ...deps.runtime.classifyDeps(prepared), backend: null });
    const staticTier = CLASS_STATIC_TIER[result.facts.class];
    let hint: string | null = null;
    if (staticTier !== null) {
      const infos: readonly HostAgentInfo[] = view.infos;
      const chosen = resolveChosen({ cfg: prepared.cfg, agents: infos, agent: staticTier, parentModel: input.parentModel });
      if (chosen !== null) {
        const ladder = buildLadder({
          cfg: prepared.cfg,
          routing: prepared.routing,
          facts: result.facts,
          agents: infos,
          pricing: (model) => prepared.catalog.pricing(model),
          parentModel: input.parentModel,
          logger: deps.logger,
          session: prepared.session,
        });
        const decision = decide({
          facts: result.facts,
          chosen,
          ladder,
          // A34 (QA-G-B2): a route-line `d=` never raises detection above what the text's own `[acceptance]` block gives.
          detection: weakerDetection(result.detection, detectionOf(text)),
          pin: false,
          routing: prepared.routing,
          store: prepared.store,
          floorRank: floorRankOf(prepared.cfg),
        });
        hint = buildHint(decision, result.facts, view.descriptions);
      }
    }
    hints.delete(input.sessionID);
    hints.set(input.sessionID, { key, hint });
    while (hints.size > HINT_MEMO_LIMIT) hints.delete(hints.keys().next().value as string);
    return hint;
  };

  return {
    async augment(input, system, added): Promise<void> {
      // A request that returns early below (roles, static, shadow, no orchestrator) must leave no hint of an earlier one behind.
      routeHints.delete(input.sessionID);
      try {
        // Roles mode: no hint part, and the protocol text stays exactly as the legacy hook built it. Keyed on the roles
        // protocol the orchestrator actually carries (QA-P22-1-5): `delegation: "roles"` with no enabled role keeps the
        // tiers protocol, which is then augmented like tiers mode.
        if (system.some((text) => added.has(text) && ROLES_HEADING_LINE.test(text))) return;
        const protocolAt: number[] = [];
        system.forEach((text, index) => {
          if (added.has(text) && text.includes(DELEGATION_PROTOCOL_HEADING)) protocolAt.push(index);
        });
        if (protocolAt.length === 0) return; // not the orchestrator (the legacy hook pushed no protocol)
        const prepared = await deps.runtime.prepare(input.cfg);
        if (prepared === null) return; // static: byte-identical
        const mode = prepared.settings.engine;
        if (mode !== "advise" && mode !== "enforce") return; // shadow: the text is the shipped one
        const session = await deps.getSession(input.sessionID);
        const view = await deps.runtime.agents(input.agent, sessionRulesOf(session));
        if (view === null) return;
        const line = taxonomyLine(prepared, view, input);
        const paragraph = buildRouteLineProtocol(mode);
        for (const index of protocolAt) {
          const original = system[index] as string;
          const rewritten = `${swapTaxonomyLine(original, prepared.cfg, line)}\n\n${paragraph}`;
          added.add(rewritten);
          system[index] = rewritten;
        }
        const hint = mode === "advise" ? await hintFor(prepared, view, input) : null;
        if (hint !== null) {
          if (deps.turnState !== undefined) {
            // The tail carries the hint (provider `route-hint`); nothing is pushed into the system array.
            routeHints.set(input.sessionID, hint);
            while (routeHints.size > HINT_MEMO_LIMIT) routeHints.delete(routeHints.keys().next().value as string);
          } else {
            added.add(hint);
            system.push(hint);
          }
        }
      } catch (error) {
        deps.logger.warn("[router] routing: the protocol could not be adapted to the engine; the shipped text stays", { error: describeError(error) });
      }
    },
  };
}
