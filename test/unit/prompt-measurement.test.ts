import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
import { assembleSystemPrompt, buildDelegationProtocol } from "../../src/router/protocol";
import { bundledOnV2 } from "../helpers/bundled-config";
it("measures shipped prompts", () => {
  // Built as on OpenCode v2: the README's figures are measured there (the cost table does not cover the bundled 5.6 tiers: 5x / 20x).
  const cfg = bundledOnV2(JSON.parse(readFileSync("tiers.json", "utf8")));
  expect({ base: buildDelegationProtocol(cfg).length, claude: assembleSystemPrompt(cfg, "anthropic/claude-sonnet-4-6").length, enforcement: assembleSystemPrompt(cfg, "anthropic/claude-sonnet-4-6", true).length }).toEqual({ base: 3249, claude: 4021, enforcement: 6357 });
});
