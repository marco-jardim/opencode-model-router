# AGENTS.md

opencode-model-router is an OpenCode plugin that routes delegated tasks to tiered subagents (`fast`/`medium`/`heavy`)
and, on OpenCode v2 with `routing.delegation: "roles"`, to role agents ([Roles mode](docs/ROLES.md)). OpenCode v2
loads `server.ts`, whose adapter is `src/compat/v2-hooks.ts`; OpenCode v1 loads the plugin function from
`src/index.ts` through the legacy hooks. Routing, tool guards and verification use the same engine on both hosts.

## Host support policy

OpenCode v1 support is being **sunset** (owner decision, 2026-12-07,
[ADR 0009](docs/adr/0009-opencode-v1-sunset.md), tracked in #279). OpenCode itself moved to 2.0: 1.0 plugins do not
work in 2.0 ([release note](https://anoma.ly/notes/opencode-2-0)), and upstream closes issues filed against 1.x
without fixes. The v1 feature freeze (2026-10-09) stays in force until the removal:

| Phase | Release | v1 status |
|---|---|---|
| Deprecation | 2.14.0 | Works; one deprecation notice per process (log only) |
| Removal | 3.0.0 (≥30 days after 2.14.0) | Removed; the plugin no longer loads on OpenCode 1.x |
| Maintenance | `release/2.x`, until 2027-03-31 | Security fixes only |

Until 3.0.0:

- Allowed on v1: fixes for regressions, fixes for security issues, the deprecation notice of ADR 0009, and keeping the
  existing tests green.
- Not allowed on v1: new features, new config keys with v1 behaviour, new v1-only code paths.
- A new feature is v2-only and inert on v1: no behaviour there, at most one notice per process, as roles mode does
  (`roles delegation requires OpenCode v2; using tiers`, see [OpenCode v1 fallback](docs/ROLES.md#opencode-v1-fallback)).
- Every change keeps the existing goldens (`test/golden/`) green. `npm run smoke:v1` (it needs an OpenCode 1.x
  executable first on `PATH`) cannot pass on any 1.x release since 2026-12-07 because of an upstream bootstrap hang
  (#270); the `smoke-keyless` lane is non-blocking until the removal.

From 3.0.0 on, this plugin supports OpenCode v2 only; new code takes no `routerHost` / v1 branches.

## Before you change code

- `npm run typecheck` (`tsc --noEmit`) passes.
- Unit tests run with vitest: `npm test` (all), `npm test -- <file>` (one file).
- When docs change, the docs-drift pins in `test/unit/docs-drift.test.ts` stay green: fix the docs, never weaken a pin.
- User-visible changes get an entry under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) (Keep a Changelog).
- Commits follow Conventional Commits, `type(scope): summary` (for example `docs(roles): …`, `test(verify): …`,
  `chore(release): …`), with a `Refs #<issue>` trailer when there is an issue.
