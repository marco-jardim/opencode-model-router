/**
 * #191: under `routing.background.mode: "off"` the v2 adapter attaches the finish API with `leaseGateScope: "held"`. The gate of
 * a background finish (held, or not held because holding was unavailable) waits for the file leases of its tree like under
 * `auto`; a foreground check (OpenCode 2.0.x) keeps the timing and result it had without a lease gate.
 *
 * The lease wait is made by a `testsPass` check (wiring.ts, `leaseWaitApplies`); to observe it for any gate, every gate's
 * `buildGateDeps` probes the lease gate the plugin handed the wiring exactly when that check would wait: with the plugin's
 * `leaseGateScope` and the gate's own `backgroundFinish` flag, through the wiring's real decision.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hooks } from "@opencode-ai/plugin";
import ModelRouterPlugin from "../../src/index";
import { ROUTER_FINISH_ATTACH, type FinishApi, type FinishAttach } from "../../src/compat/background";
import { invalidateConfigCache } from "../../src/router/config";
import { removeDirWhenReleased } from "../helpers/remove-dir";

vi.mock("../../src/verify/wiring", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/verify/wiring")>();
  return {
    ...actual,
    createVerificationWiring: (...args: Parameters<typeof actual.createVerificationWiring>) => {
      const deps = args[0];
      const wiring = actual.createVerificationWiring(...args);
      const buildGateDeps = wiring.buildGateDeps;
      Reflect.set(wiring, "buildGateDeps", (...gateArgs: Parameters<typeof buildGateDeps>) => {
        const backgroundFinish = gateArgs[7] === true;
        if (actual.leaseWaitApplies(deps.leaseGateScope?.(), backgroundFinish)) {
          void deps.leaseGate?.waitTreeFree("probe-tree", { producer: "probe" }, 0, new AbortController().signal);
        }
        return buildGateDeps(...gateArgs);
      });
      return wiring;
    },
  };
});

const saved = {
  HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, MODEL_ROUTER_ENFORCE: process.env.MODEL_ROUTER_ENFORCE,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
};
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omr-bg-lease-scope-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_STATE_HOME = join(home, ".local", "state");
  process.env.MODEL_ROUTER_ENFORCE = "1";
  writeFileSync(join(home, "present-file.txt"), "ok");
  invalidateConfigCache();
});

afterEach(async () => {
  for (const key of ["HOME", "USERPROFILE", "MODEL_ROUTER_ENFORCE", "XDG_STATE_HOME"] as const) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  invalidateConfigCache();
  await removeDirWhenReleased(home);
});

const PROMPT = "Create the file.\n[acceptance]\ncheck: fileExists path=present-file.txt\n[/acceptance]";
const VERIFIED = "[router \u2713 verified: deterministic]";

type Hook = (input: unknown, output: unknown) => Promise<void>;

async function attach(scope: "held" | undefined): Promise<{ hooks: Hooks; api: FinishApi; waits: () => number }> {
  const hooks: Hooks = await ModelRouterPlugin({
    directory: home, worktree: home, project: {}, serverUrl: new URL("http://localhost"), $: () => undefined, routerHost: "v2",
    client: { session: { get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }) } },
  } as unknown as Parameters<typeof ModelRouterPlugin>[0]);
  const channel: unknown = Reflect.get(hooks, ROUTER_FINISH_ATTACH);
  if (typeof channel !== "function") throw new Error("the plugin exposes no finish attach channel");
  const waitTreeFree = vi.fn(async () => ({ waitedMs: 0, holders: [] as string[], fileCount: 0 }));
  const api = (channel as FinishAttach)({
    host: "v2", held: { verdict: async () => undefined }, leaseGate: { waitTreeFree },
    ...(scope === undefined ? {} : { leaseGateScope: scope }),
  });
  if (api === undefined) throw new Error("v2 attach returned no finish API");
  return { hooks, api, waits: () => waitTreeFree.mock.calls.length };
}

async function before(hooks: Hooks, callID: string): Promise<void> {
  await (hooks["tool.execute.before"] as unknown as Hook)({ tool: "task", sessionID: "ses_parent", callID }, { args: { subagent_type: "fast", prompt: PROMPT } });
}

/** A foreground (completed) result through the legacy after-hook: the 2.0.x path. */
async function foreground(hooks: Hooks, callID: string): Promise<string> {
  await before(hooks, callID);
  const output = { output: "<task_result>\nDONE.\n</task_result>", metadata: { sessionId: `child-${callID}` } };
  await (hooks["tool.execute.after"] as unknown as Hook)({ tool: "task", sessionID: "ses_parent", callID, args: { subagent_type: "fast", prompt: PROMPT } }, output);
  return output.output;
}

/** A held finish (a verifying call the host ran in the background); resolves once its gate settled. */
async function held(hooks: Hooks, api: FinishApi, callID: string): Promise<void> {
  await before(hooks, callID);
  const handle = api.reserveHeld("ses_parent", callID);
  if (handle === undefined) throw new Error("no handle reserved");
  const result = await api.finish({
    callID, parentSessionID: "ses_parent", childSessionID: `child-${callID}`, outputText: "DONE.", status: "succeeded",
    mode: "background", heldHandle: handle, endedAt: Date.now(),
  });
  expect(result.verification).toEqual({ kind: "held", handle });
  await api.idle();
}

/** A background finish that is not held (holding unavailable, a failed journal or hold write, the hold limit). */
async function unheldBackground(hooks: Hooks, api: FinishApi, callID: string): Promise<void> {
  await before(hooks, callID);
  const result = await api.finish({
    callID, parentSessionID: "ses_parent", childSessionID: `child-${callID}`, outputText: "DONE.", status: "succeeded",
    mode: "background", endedAt: Date.now(),
  });
  expect(result.verification).toEqual({ kind: "required", verdict: "PASS" });
}

describe("#191: the lease gate scoped to held gates (routing.background.mode: off)", () => {
  it("leaseGateScope held: a foreground check does not wait for the lease gate; a held gate does", async () => {
    const { hooks, api, waits } = await attach("held");
    const output = await foreground(hooks, "call-fg");
    expect(output).toContain(VERIFIED); // the foreground gate ran
    expect(waits()).toBe(0);
    await held(hooks, api, "call-held");
    expect(waits()).toBeGreaterThan(0);
  }, 30_000);

  it("leaseGateScope held: a background finish that is not held waits for the lease gate too", async () => {
    const { hooks, api, waits } = await attach("held");
    await unheldBackground(hooks, api, "call-unheld");
    expect(waits()).toBeGreaterThan(0);
  }, 30_000);

  it("without a scope (auto, model) the foreground check waits too, as before", async () => {
    const { hooks, waits } = await attach(undefined);
    const output = await foreground(hooks, "call-fg-auto");
    expect(output).toContain(VERIFIED);
    expect(waits()).toBeGreaterThan(0);
  }, 30_000);
});
