import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { helperCwd } from "../../src/verify/exec";
import { psCwd } from "../helpers/ps-cwd";

const KEYS = ["LOCALAPPDATA", "SystemRoot"] as const;
type Env = Partial<Record<(typeof KEYS)[number], string | undefined>>;

/** Runs `check` with `env` applied over the current LOCALAPPDATA/SystemRoot (undefined: removed), then restores them. */
function withEnv(env: Env, check: () => void): void {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    check();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("test/helpers/ps-cwd: the tests' PowerShell cwd is exec.ts helperCwd's", () => {
  it.each<[string, () => Env]>([
    ["the environment as it is", () => ({})],
    ["no LOCALAPPDATA", () => ({ LOCALAPPDATA: undefined })],
    ["a LOCALAPPDATA inside the temp dir", () => ({ LOCALAPPDATA: mkdtempSync(join(tmpdir(), "omr-ps-cwd-")) })],
    ["a LOCALAPPDATA that is the temp dir", () => ({ LOCALAPPDATA: tmpdir() })],
    ["a relative LOCALAPPDATA", () => ({ LOCALAPPDATA: "AppData" })],
    ["a LOCALAPPDATA that does not exist", () => ({ LOCALAPPDATA: join(process.cwd(), "omr-no-such-local-app-data") })],
    ["neither LOCALAPPDATA nor SystemRoot", () => ({ LOCALAPPDATA: undefined, SystemRoot: undefined })],
  ])("%s", (_name, env) => {
    withEnv(env(), () => expect(psCwd()).toBe(helperCwd()));
  });

  it.runIf(process.platform === "win32")("is LocalAppData on Windows (where PowerShell 5.1 finds its warm module analysis cache)", () => {
    expect(psCwd()).toBe(process.env.LOCALAPPDATA);
  });
});
