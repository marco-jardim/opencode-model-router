/**
 * #108 slice 5: guard accounting for `gd_` handle expansions. Under a role profile an expansion (router_git_show with a string
 * `handle`) is a read: clause 4 (redundant_read) for every role, clause 5 (read_budget) for producers; a different `lines` range
 * or `force` is another read. The tier policy (and OpenCode v1, which has no role profiles) classifies it as other, as every
 * router_git_* call. The read-only cap banner counts it only when the caller says the session is a role's.
 */
import { describe, expect, it } from "vitest";
import { createGuardStore } from "../../src/guard/store";
import { buildGuardPolicy, guardAfterCall, guardBeforeCall } from "../../src/guard/enforce";
import { classify } from "../../src/guard/guards";
import { fingerprintToolCall } from "../../src/guard/fingerprint";
import { createSessionStore, isHandleExpansion } from "../../src/router/sessions";
import type { GuardProfile } from "../../src/router/guard-profile";
import type { RouterConfig } from "../../src/router/config";

type Store = ReturnType<typeof createGuardStore>;

const tiers = {
  fast: { model: "p/fast", description: "fast tier", whenToUse: [] },
  medium: { model: "p/medium", description: "medium tier", whenToUse: [] },
  heavy: { model: "p/heavy", description: "heavy tier", whenToUse: [] },
};
function cfgOf(mode: "enforced" | "advisory"): RouterConfig {
  return { activePreset: "default", presets: { default: tiers }, rules: [], defaultTier: "medium", enforcement: { mode, guard: {} } } as unknown as RouterConfig;
}
const reader: GuardProfile = { kind: "reader", budget: 40, cumulative: 120 };
const producer: GuardProfile = { kind: "producer", budget: 40, cumulative: 120 };
const H = "gd_3f9a1c2b0e";
let seq = 0;
const sid = (label: string) => `gh-${label}-${++seq}`;

/** One tool call through both guard hooks; returns the before result and the output the child sees. */
function call(store: Store, cfg: RouterConfig, session: string, tool: string, args: Record<string, unknown>, profile?: GuardProfile) {
  const before = guardBeforeCall({ cfg, tier: "medium", sessionID: session, tool, toolArgs: args, store, env: {}, ...(profile ? { profile } : {}) });
  const output = { output: "ok" as unknown };
  if (!before.block) guardAfterCall({ cfg, tier: "medium", sessionID: session, tool, toolArgs: args, output, store, ...(profile ? { profile } : {}) });
  return { before, output: String(output.output) };
}

describe("handle expansions in the guard (#108 slice 5)", () => {
  it("a role policy classifies an expansion as a read; the tier policy (as on OpenCode v1) as other; router_git_diff stays other", () => {
    const role = buildGuardPolicy(cfgOf("enforced"), "medium", producer);
    const tier = buildGuardPolicy(cfgOf("enforced"), "medium");
    expect(role.handleReads).toBe(true);
    expect(tier).not.toHaveProperty("handleReads");
    expect(classify({ tool: "router_git_show", args: { handle: H } }, role)).toBe("read");
    expect(classify({ tool: "router_git_show", args: { handle: H } }, tier)).toBe("other");
    for (const args of [{ ref: "HEAD" }, { handle: 7 }, {}]) expect(classify({ tool: "router_git_show", args }, role)).toBe("other");
    expect(classify({ tool: "router_git_diff", args: {} }, role)).toBe("other");
    expect(classify({ tool: "router_git_status", args: {} }, role)).toBe("other");
    expect(isHandleExpansion("router_git_show", { handle: H })).toBe(true);
    expect(isHandleExpansion("router_git_show", { handle: undefined })).toBe(false);
    expect(isHandleExpansion("router_git_show", { handle: H, lines: "3-9", side: "old" })).toBe(true);
    expect(isHandleExpansion("router_git_diff", { handle: H })).toBe(false);
    expect(isHandleExpansion("router_git_show", null)).toBe(false);
  });

  it("enforced: an identical expansion is denied by redundant_read; another lines range passes; force passes once", () => {
    const store = createGuardStore();
    const cfg = cfgOf("enforced");
    const session = sid("redundant");
    expect(call(store, cfg, session, "router_git_show", { handle: H, lines: "1-40" }, reader).before.block).toBe(false);
    const repeat = call(store, cfg, session, "router_git_show", { lines: "1-40", handle: H }, reader).before;
    expect(repeat).toMatchObject({ block: true, guard: "redundant_read" });
    expect(repeat.message).toContain(`router_git_show:${H}:default:1-40`);
    expect(call(store, cfg, session, "router_git_show", { handle: H, lines: "41-80" }, reader).before.block).toBe(false);
    expect(call(store, cfg, session, "router_git_show", { handle: H, lines: "1-40", side: "old" }, reader).before.block).toBe(false);
    expect(call(store, cfg, session, "router_git_show", { handle: H, lines: "1-40", force: true }, reader).before.block).toBe(false);
    expect(call(store, cfg, session, "router_git_show", { handle: H, lines: "1-40", force: true }, reader).before).toMatchObject({ block: true, guard: "redundant_read" });
    // Each expansion that ran counted as one read.
    expect(store.get(session)?.readCount).toBe(4);
    // Not a read for the tier policy: the same repeat passes.
    const tierSession = sid("tier");
    for (let i = 0; i < 3; i++) expect(call(store, cfg, tierSession, "router_git_show", { handle: H }).before.block).toBe(false);
    expect(store.get(tierSession)?.readCount).toBe(0);
  });

  it("advisory: an identical expansion is flagged, never refused", () => {
    const store = createGuardStore();
    const session = sid("advisory");
    call(store, cfgOf("advisory"), session, "router_git_show", { handle: H }, reader);
    const second = call(store, cfgOf("advisory"), session, "router_git_show", { handle: H }, reader);
    expect(second.before).toMatchObject({ block: false, guard: "redundant_read" });
    expect(second.output).toContain("[\u26a0 GUARD:redundant_read]");
  });

  it("a producer's expansions run into read_budget like reads; router_git_diff calls never count as reads", () => {
    const store = createGuardStore();
    const cfg = cfgOf("enforced");
    const session = sid("producer");
    for (let i = 1; i <= 3; i++) expect(call(store, cfg, session, "router_git_show", { handle: H, lines: `${i}` }, producer).before.block).toBe(false);
    expect(call(store, cfg, session, "router_git_show", { handle: H, lines: "4" }, producer).before).toMatchObject({ block: true, guard: "read_budget" });
    const other = sid("diffs");
    for (let i = 0; i < 4; i++) expect(call(store, cfg, other, "router_git_diff", {}, producer).before.block).toBe(false);
    expect(store.get(other)?.readCount).toBe(0);
  });

  it("a malformed expansion (refused before git runs) is never a read and keeps the default capped fingerprint", () => {
    const huge = `gd_${"a".repeat(100 * 1024)}`;
    const role = buildGuardPolicy(cfgOf("enforced"), "medium", reader);
    const malformed: Record<string, unknown>[] = [{ handle: huge }, { handle: "x" }, { handle: H.toUpperCase() }, { handle: H, lines: "0-3" }, { handle: H, side: "both" }];
    for (const args of malformed) {
      expect(isHandleExpansion("router_git_show", args)).toBe(false);
      expect(classify({ tool: "router_git_show", args }, role)).toBe("other");
      expect(fingerprintToolCall("router_git_show", args)).toBe(`router_git_show:${JSON.stringify(args).slice(0, 120)}`);
    }
    expect(fingerprintToolCall("router_git_show", { handle: huge })).toHaveLength("router_git_show:".length + 120);
    // Repeating it is not a repeated read, and it is not counted as one.
    const store = createGuardStore();
    const session = sid("malformed");
    for (let i = 0; i < 3; i++) expect(call(store, cfgOf("enforced"), session, "router_git_show", { handle: huge }, reader).before.block).toBe(false);
    expect(store.get(session)?.readCount).toBe(0);
    const sessions = createSessionStore();
    sessions.registerFromChatMessage({ agent: "fast", sessionID: "gh-malformed" }, { parts: [{ text: "recon" }] },
      { tierCaps: { fast: 8, medium: 5, heavy: 3 } } as unknown as RouterConfig, ["fast", "medium", "heavy"]);
    for (const args of [{ handle: huge }, { handle: "x" }]) {
      const out: Record<string, unknown> = { output: "RESULT" };
      sessions.recordToolCall({ sessionID: "gh-malformed", tool: "router_git_show", args }, out, { roleExpansionReads: true });
      expect(out.output).toBe("RESULT");
    }
  });

  it("the fingerprint of an expansion is canonical and stable; without a handle the default fingerprint stays", () => {
    expect(fingerprintToolCall("router_git_show", { handle: H })).toBe(`router_git_show:${H}:default:all`);
    expect(fingerprintToolCall("router_git_show", { side: "old", lines: "3-9", handle: H })).toBe(`router_git_show:${H}:old:3-9`);
    expect(fingerprintToolCall("router_git_show", { handle: H, lines: "3-9", side: "old" })).toBe(fingerprintToolCall("router_git_show", { side: "old", handle: H, lines: "3-9" }));
    expect(fingerprintToolCall("router_git_show", { handle: H, force: true })).toBe(`router_git_show:${H}:default:all:force`);
    expect(fingerprintToolCall("router_git_show", { handle: H, force: false })).toBe(`router_git_show:${H}:default:all`);
    expect(fingerprintToolCall("router_git_show", { ref: "HEAD" })).toBe('router_git_show:{"ref":"HEAD"}');
    expect(fingerprintToolCall("router_git_diff", { mode: "stat" })).toBe('router_git_diff:{"mode":"stat"}');
  });

  it("recordToolCall: an expansion gets the cap banner (and REDUNDANT on a repeat) only with the role flag; router_git_diff never", () => {
    const store = createSessionStore();
    const cfg = { tierCaps: { fast: 8, medium: 5, heavy: 3 } } as unknown as RouterConfig;
    store.registerFromChatMessage({ agent: "fast", sessionID: "gh-banner" }, { parts: [{ text: "recon" }] }, cfg, ["fast", "medium", "heavy"]);
    const plain: Record<string, unknown> = { output: "RESULT" };
    store.recordToolCall({ sessionID: "gh-banner", tool: "router_git_show", args: { handle: H } }, plain);
    expect(plain.output).toBe("RESULT");
    const first: Record<string, unknown> = { output: "RESULT" };
    store.recordToolCall({ sessionID: "gh-banner", tool: "router_git_show", args: { handle: H } }, first, { roleExpansionReads: true });
    expect(first.output).toBe("RESULT\n\n[cap: 1/8]");
    const again: Record<string, unknown> = { output: "RESULT" };
    store.recordToolCall({ sessionID: "gh-banner", tool: "router_git_show", args: { handle: H } }, again, { roleExpansionReads: true });
    expect(again.output).toContain("[cap: 2/8]");
    expect(again.output).toContain("[\u26a0 REDUNDANT: this is the same router_git_show you ran at call #1.");
    for (const args of [{}, { mode: "stat" }]) {
      const out: Record<string, unknown> = { output: "RESULT" };
      store.recordToolCall({ sessionID: "gh-banner", tool: "router_git_diff", args }, out, { roleExpansionReads: true });
      expect(out.output).toBe("RESULT");
    }
    const show: Record<string, unknown> = { output: "RESULT" };
    store.recordToolCall({ sessionID: "gh-banner", tool: "router_git_show", args: { ref: "HEAD" } }, show, { roleExpansionReads: true });
    expect(show.output).toBe("RESULT");
  });
});
