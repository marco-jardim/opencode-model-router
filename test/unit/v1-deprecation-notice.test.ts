/**
 * ADR 0009 D2 (#279): on OpenCode v1 the plugin logs ONE deprecation notice per process, through the plugin logger, and
 * nothing else changes (the v1 goldens in test/golden/ pin the prompt, tool and command surface). On v2 it never logs it.
 *
 * The "already logged" flag is module state of src/index.ts, as for the v2-only keys notice (`bootV1` in
 * config-executor.test.ts), so each test starts from a fresh module graph (`vi.resetModules()`): one graph = one process.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RouterPluginInput } from "../../src/compat/child-session";

const NOTICE =
  'OpenCode v1 support ends in opencode-model-router 3.0.0; upgrade OpenCode with "opencode upgrade --major" (https://anoma.ly/notes/opencode-2-0)';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A fresh HOME with an empty global override, so no ambient configuration is read. */
function home(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omr-v1-deprecation-")));
  temps.push(dir);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("MODEL_ROUTER_ENFORCE", "");
  return dir;
}

/** A fresh module graph (a new process, as far as module state goes) with the default configuration. */
async function freshProcess() {
  vi.resetModules();
  const config = await import("../../src/router/config");
  const index = await import("../../src/index");
  const rolesConfig = await import("../../src/router/roles-config");
  mkdirSync(dirname(config.overridePath()), { recursive: true });
  writeFileSync(config.overridePath(), "{}", "utf-8");
  config.invalidateConfigCache();
  return { plugin: index.default, notice: rolesConfig.V1_DEPRECATION_NOTICE, config };
}

/** Every warn/info line: the opencode log endpoint (`client.app.log`) and the console fallback. */
function capture() {
  const log = vi.fn(async (_input: { body: { level: string; message: string } }) => ({}));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const lines = (): Array<{ via: "log" | "console"; level: string; message: string }> => [
    ...log.mock.calls.map(([input]) => ({ via: "log" as const, level: input.body.level, message: input.body.message })),
    ...warn.mock.calls.map((call) => ({ via: "console" as const, level: "warn", message: call.map(String).join(" ") })),
    ...info.mock.calls.map((call) => ({ via: "console" as const, level: "info", message: call.map(String).join(" ") })),
  ];
  return { log, lines };
}

/** A v1 plugin instance (no `routerHost`), the shape roles.v1-fallback.test.ts uses. */
async function startV1(plugin: (input: RouterPluginInput) => Promise<unknown>, dir: string, log?: (input: never) => Promise<unknown>) {
  const hooks = await plugin({
    directory: dir, worktree: dir,
    client: {
      session: { get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id } }) },
      ...(log ? { app: { log } } : {}),
    },
  } as unknown as RouterPluginInput) as { dispose?: () => Promise<void> };
  await hooks.dispose?.();
}

/** A v2 plugin instance (`routerHost: "v2"`), the shape plugin-agents-v2.test.ts uses. */
async function startV2(plugin: (input: RouterPluginInput) => Promise<unknown>, dir: string) {
  const hooks = await plugin({ directory: dir, worktree: dir, routerHost: "v2" } as unknown as RouterPluginInput) as { dispose?: () => Promise<void> };
  await hooks.dispose?.();
}

describe("OpenCode v1 deprecation notice (ADR 0009 D2, #279)", () => {
  it("exports the exact notice text", async () => {
    const { notice } = await freshProcess();
    expect(notice).toBe(NOTICE);
  });

  it("v1: logs the notice once per process, as a warning through the plugin logger, across two plugin instances", async () => {
    const dir = home();
    const { plugin } = await freshProcess();
    const { log, lines } = capture();
    await startV1(plugin, dir, log);
    await startV1(plugin, dir, log);
    const notices = lines().filter((line) => line.message.includes(NOTICE));
    expect(notices).toEqual([{ via: "log", level: "warn", message: NOTICE }]);
  });

  it("v1 without a log endpoint: the console fallback carries it, still once per process", async () => {
    const dir = home();
    const { plugin } = await freshProcess();
    const { lines } = capture();
    await startV1(plugin, dir);
    await startV1(plugin, dir);
    const notices = lines().filter((line) => line.message.includes(NOTICE));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ via: "console", level: "warn" });
    expect(notices[0]!.message.endsWith(` ${NOTICE}`)).toBe(true);
  });

  it("v2: never logs it, and a v2 start does not use up the v1 notice", async () => {
    const dir = home();
    const { plugin } = await freshProcess();
    const { lines } = capture();
    await startV2(plugin, dir);
    await startV2(plugin, dir);
    expect(lines().filter((line) => line.message.includes("OpenCode v1 support ends"))).toEqual([]);
    // Same process: the flag is untouched by v2, so a v1 start still logs it (once).
    await startV1(plugin, dir);
    expect(lines().filter((line) => line.message.includes(NOTICE))).toHaveLength(1);
  });
});
