# ADR 0009 — Sunset of OpenCode v1 Support

> **Status:** Proposed **Date:** 2026-12-07
> **Supersedes:** the "Host support policy" of `AGENTS.md` (v1 feature freeze, owner decision 2026-10-09) from the
> removal release on
> **Deciders:** owner (Marco Jardim)
> **Tracking issue:** #279

## Context

### OpenCode's decision

OpenCode moved its development to 2.0 and stopped supporting 1.x:

- **The OpenCode 2.0 release note** ([anoma.ly/notes/opencode-2-0](https://anoma.ly/notes/opencode-2-0)) lists the
  breaking changes "1.0 plugins will not work in 2.0" and "Server API is completely different". Users upgrade with
  `opencode upgrade --major`, guided by the migration doc
  ([opencode.ai/v2/docs/migrate-v1](https://opencode.ai/v2/docs/migrate-v1/)).
- **Upstream triage since October 2026** closes every issue filed against OpenCode 1 with "OpenCode 2.0 is now out and
  development is focused on V2, so we're closing issues filed against OpenCode 1" (label
  `v1-issue-triage-2026-10`). Examples: anomalyco/opencode#49629 and #33905, both v1 bootstrap hangs closed without a
  1.x fix.

### What that means here

- **v1 bugs get no upstream fix.** Since 2026-12-07 every OpenCode 1.x release (1.18.19 and 1.19.6 tested) hangs at
  instance bootstrap whenever any plugin is configured. This is the 1.x dependency install without a timeout described
  in the upstream issues above. Our v1 smoke lane can no longer gate anything, so `smoke-keyless` was made non-blocking
  (#270, #278). The v1 runtime path is now verified only by unit tests, goldens and an unrunnable smoke.
- **v1 already gets no new features.** The feature freeze (2026-10-09) made every new feature v2-only and inert on v1.
  The freeze keeps the cost of v1 but no longer buys anything.
- **The v1 surface is spread through shared code**, not a separate module:
  - entry and packaging: `main: ./src/index.ts` and the `@opencode-ai/plugin` peer range `>=1.0.0 <2.0.0`;
  - about 60 `routerHost` / `host === "v1"` branch sites in `src/`, mainly `src/index.ts`, `src/router/config.ts`,
    `src/routing/commands/v1-roles.ts`, `src/router/plugin-agents.ts`, `src/routing/advisor/findings.ts` and
    `src/routing/engine/protocol-line.ts`;
  - tests: the v1 goldens, the `v1-*` unit and integration tests, `smoke:v1`, `smoke:keyless` with its helpers, and
    `scripts/smoke-v1-preflight.mjs`;
  - CI: the `opencode-ai@1.x` installs in `smoke-keyless.yml`, `smoke.yml` and `smoke-upstream.yml`;
  - docs: v1 sections in README, ROLES, OPENCODE_V2, CONFIG_REFERENCE, VERIFICATION and TUI_STATUS, the policy in
    `AGENTS.md`, and the docs-drift pins of that wording.

  The core routing engine in `src/index.ts` is shared: the v2 adapter (`src/compat/v2-hooks.ts`) drives the same plugin
  function with `routerHost: "v2"`. The sunset removes the v1 branches and the v1 entry, not the engine.

## Decision

### D1 — Three phases

| Phase | Release | What happens |
|---|---|---|
| 1. Deprecation | next minor (2.14.0) | v1 keeps working. The plugin logs one deprecation notice per process on v1, and the docs and CHANGELOG announce the end of support. |
| 2. Removal | 3.0.0, no earlier than 30 days after 2.14.0 | v1 support is removed (D3). The plugin no longer loads on OpenCode 1.x. |
| 3. Maintenance window | 2.x line, until 2027-03-31 | Security fixes only, on a `release/2.x` branch, for users who cannot upgrade OpenCode yet. No regressions, features or v2 fixes are backported. |

### D2 — Deprecation (2.14.0)

- **One notice per process on v1**, through the existing v2-only notice path (`src/index.ts`, next to
  `ROLES_V1_NOTICE`): `OpenCode v1 support ends in opencode-model-router 3.0.0; upgrade OpenCode with "opencode upgrade
  --major" (https://anoma.ly/notes/opencode-2-0)`. It is a log line only: no system-prompt, tool-map or command-output
  change, so the v1 goldens stay byte-identical.
- **Docs:**
  - README "Requirements" and the v1 freeze note name the removal release and the 2.x window;
  - `AGENTS.md` "Host support policy" moves from "feature freeze" to "deprecated, removed in 3.0.0";
  - `docs/ROLES.md` "OpenCode v1 fallback" gets the same notice.
- **CHANGELOG:** a `### Deprecated` entry under `[Unreleased]`.
- **No behavior change on v1** beyond the notice. This is the one exception to the freeze, decided here.

### D3 — Removal (3.0.0)

- **Packaging:**
  - `main` points at the v2 entry (`server.ts`), or is dropped in favor of the entry OpenCode v2 resolves;
  - the `@opencode-ai/plugin` peer range `>=1.0.0 <2.0.0` is replaced with the requirement of the v2 host (see the
    open questions);
  - `main-exports.test.ts` and the v1 cases of `plugin-entrypoints.test.ts` go.
- **Source:**
  - every `routerHost` / `host === "v1"` branch is removed, together with its v1 notices (`ROLES_V1_NOTICE`, the
    `configuredV2OnlyKeys` notice, "requires OpenCode v2" texts, `resolveVariantSteps`'s v1 case, the forced `static`
    engine);
  - files that become dead go: `src/routing/commands/v1-roles.ts`, the `roles-on-legacy-host` advisor finding and
    `toV1Actions`;
  - `RouterHost` collapses to v2.
  - Internal v1-shaped vocabulary translated at the v2 boundary (`src/compat/v2-vocabulary.ts`) is **not** rewritten
    in 3.0.0. That is a refactor, out of scope.
- **Tests:**
  - the v1 goldens (`v1-plugin-maps`, `v1-system-transform`), the `v1-*` unit and integration tests, `smoke:v1`,
    `scripts/smoke-v1-preflight.mjs`, `test/smoke/helpers/v1-isolated-env.ts` and the v1 keyless smoke files are
    removed;
  - a v1-only test that covers shared engine behavior is ported to the v2 harness first, not dropped.
- **CI:** the `opencode-ai@1.x` installs go. `smoke-keyless.yml` and `smoke-upstream.yml` are deleted or moved to an
  OpenCode v2 keyless lane, and `smoke.yml` runs against v2.
- **Docs:**
  - v1 sections and "inert on v1" / "OpenCode v1 is unchanged" phrasing are removed from current docs;
  - released CHANGELOG entries stay as history;
  - `AGENTS.md` "Host support policy" becomes "OpenCode v2 only".
- **Docs-drift pins.** The pins that hold v1 wording are rewritten to pin the 3.0.0 wording. This is not weakening a
  pin: the pinned behavior changes by this decision, and each removed pin gets a replacement that pins the new text.
- **Error on v1.** The plugin does not try to load on OpenCode 1.x after 3.0.0. If OpenCode 1.x still calls the
  package's `main`, the entry throws one clear error naming the 2.x line and the OpenCode upgrade, instead of failing
  somewhere inside the engine.

### D4 — Maintenance window (2.x, until 2027-03-31)

- A `release/2.x` branch is cut from the last 2.x release.
- **Accepted:** security fixes only (the class `AGENTS.md` already allows on v1), published as 2.x patch releases.
- **Not accepted:** regressions, features and v2 fixes; those go to 3.x.
- After 2027-03-31 the branch is archived and the README drops the 2.x note.

## Alternatives rejected

- **Keep the feature freeze indefinitely.** The frozen v1 path is unverifiable (its smoke lane hangs on every 1.x
  release), upstream fixes nothing, and every v2 change still carries v1 branches, notices, goldens and docs pins.
- **Remove v1 immediately in a minor release.** It would break users on 1.x without notice, against semver.
- **Remove v1 in 3.0.0 without a 2.x window.** It leaves users who cannot upgrade OpenCode yet without security fixes.
  A bounded, security-only window costs little.

## Consequences

**Positive**

- One host: about 60 branch sites, a whole command module, two goldens, a smoke lane and three CI installs disappear.
  Every future change gets cheaper to make and to review.
- Docs and the protocol describe one behavior, and the docs-drift pins guard it.
- CI stops carrying a lane that cannot pass for reasons outside this repo.

**Costs and risks**

- **Users on OpenCode 1.x** must upgrade OpenCode, or stay on the 2.x line until 2027-03-31.
- **3.0.0 is a large diff** across `src/`, tests and docs. It ships as a series of PRs (packaging and entry; source
  branches; tests and CI; docs and pins). Each keeps `npm test` and `npm run typecheck` green, and v2 behavior is
  unchanged: the v2 goldens and smokes are the guard.
- **A v1 test may be the only coverage of some shared engine behavior.** That test is ported before it is removed
  (D3).

## Open questions

1. **Dates.** Is 2.14.0 the next release, is 30 days the right deprecation period, and does the 2.x window end on
   2027-03-31?
2. **Peer dependency.** OpenCode v2 loads the plugin through `server.ts` and types against `@opencode/plugin`, but the
   engine still imports `tool` from `@opencode-ai/plugin` at runtime (`src/index.ts`, `src/router/git-tools.ts`,
   `src/router/run-tools.ts`, `src/executor/tool.ts`). Which package and range does the v2 host guarantee? This decides
   whether 3.0.0 replaces the peer range or moves those imports to the v2 package.
3. **v2 keyless lane.** Should `smoke-keyless` be replaced by an OpenCode v2 lane (the scripted-provider harness of
   `test/smoke/helpers/routing-host.ts` already runs a real v2 host keyless), or is the existing v2 coverage enough?
