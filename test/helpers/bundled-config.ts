import { alignStatedRungPrices, applyTierDefaults, getConfigBuildHost, setConfigBuildHost, validateConfig, type RouterConfig, type RouterHost } from "../../src/router/config";

/**
 * `raw` (a parsed tiers.json) validated and completed the way `loadConfig` builds it for `host`: that build host is set while
 * validating and filling (`undefined` is the unset host, built as on v1), and the host that was set before is restored afterwards,
 * so a test that uses this does not leak v2 behaviour into the next one.
 * `validateConfig` alone fills nothing, which is why the protocol line of such a config would carry no `(Nx)` for the tiers that
 * state no `costRatio`.
 */
function bundledOn(raw: unknown, host: RouterHost | undefined): RouterConfig {
  const previous = getConfigBuildHost();
  setConfigBuildHost(host);
  try {
    const cfg = validateConfig(structuredClone(raw));
    alignStatedRungPrices(cfg);
    applyTierDefaults(cfg);
    return cfg;
  } finally {
    setConfigBuildHost(previous);
  }
}

/** The config as OpenCode v2 builds it: the built-in Anthropic cost table prices the tiers that state no `costRatio`. */
export function bundledOnV2(raw: unknown): RouterConfig {
  return bundledOn(raw, "v2");
}

/** The config as the unset host (and OpenCode v1) builds it: the per-tier defaults price the tiers that state no `costRatio`. */
export function bundledOnUnsetHost(raw: unknown): RouterConfig {
  return bundledOn(raw, undefined);
}
