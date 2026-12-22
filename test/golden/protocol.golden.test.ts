import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { buildDelegationProtocol } from "../../src/router/protocol";
import type { RouterConfig } from "../../src/index";
import { bundledOnUnsetHost, bundledOnV2 } from "../helpers/bundled-config";
import { withLegacyPresets } from "../helpers/legacy-presets";

describe("protocol golden", () => {
  // 2.6.0 dropped `hybrid-2` and `fable-effort` from the bundled tiers.json. Their 2.5.0 blocks are put back here, as a user's
  // `presets` override would, so the `protocol-hybrid-2` and `protocol-fable-effort` snapshots stay pinned byte for byte.
  const raw = withLegacyPresets(
    JSON.parse(readFileSync(join(process.cwd(), "tiers.json"), "utf-8")),
    ["hybrid-2", "fable-effort"],
  );
  // Built as the unset host (and OpenCode v1) builds it: the per-tier defaults fill the bundled tiers that state no costRatio
  // (1x / 5x / 20x), so the original snapshots below stay pinned byte for byte.
  const base = bundledOnUnsetHost(raw);
  // Built as on OpenCode v2: the built-in cost table prices those tiers (the bundled 5.6 tiers are not covered: 5x / 20x, hybrid heavy 20x).
  const v2 = bundledOnV2(raw);

  for (const preset of ["anthropic", "hybrid"]) {
    it(`protocol-v2-${preset}`, () => {
      const cfg: RouterConfig = { ...v2, activePreset: preset, activeMode: undefined };
      expect(buildDelegationProtocol(cfg)).toMatchSnapshot(`protocol-v2-${preset}`);
    });
  }

  for (const m of Object.keys(v2.modes ?? {})) {
    it(`protocol-v2-anthropic-mode-${m}`, () => {
      const cfg: RouterConfig = { ...v2, activePreset: "anthropic", activeMode: m };
      expect(buildDelegationProtocol(cfg)).toMatchSnapshot(`protocol-v2-anthropic-mode-${m}`);
    });
  }

  for (const preset of Object.keys(base.presets)) {
    it(`protocol-${preset}`, () => {
      const cfg: RouterConfig = {
        ...base,
        activePreset: preset,
        activeMode: undefined,
      };
      expect(buildDelegationProtocol(cfg)).toMatchSnapshot(
        `protocol-${preset}`,
      );
    });
  }

  for (const m of Object.keys(base.modes ?? {})) {
    it(`protocol-anthropic-mode-${m}`, () => {
      const cfg: RouterConfig = {
        ...base,
        activePreset: "anthropic",
        activeMode: m,
      };
      expect(buildDelegationProtocol(cfg)).toMatchSnapshot(
        `protocol-anthropic-mode-${m}`,
      );
    });
  }
});
