import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
import { assembleSystemPrompt, buildDelegationProtocol } from "../../src/router/protocol";
import { bundledOnV2 } from "../helpers/bundled-config";
it("measures shipped prompts", () => {
  // Built as on OpenCode v2: the README's figures are measured there (the built-in cost table prices the bundled tiers).
  const cfg = bundledOnV2(JSON.parse(readFileSync("tiers.json", "utf8")));
  expect({ base: buildDelegationProtocol(cfg).length, claude: assembleSystemPrompt(cfg, "anthropic/claude-sonnet-4-6").length, enforcement: assembleSystemPrompt(cfg, "anthropic/claude-sonnet-4-6", true).length }).toEqual({ base: 3253, claude: 4025, enforcement: 6361 });
});
