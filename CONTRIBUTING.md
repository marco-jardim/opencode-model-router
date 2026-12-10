# Contributing

Thanks for helping out. This is a small plugin with a large test suite, and the suite is
the contract. If it is green and the docs match, the change is basically done.

## Setup

```bash
npm ci
npm test          # vitest run
npm run typecheck # tsc --noEmit
```

There is no build step — the plugin ships TypeScript sources directly. CI runs the same
two commands on Node 22 and 24 on ubuntu-latest, plus e2e and Bun smoke on Linux. One
Windows job on Node 22 runs typecheck and the full default suite with coverage, without
e2e. It runs on master pushes and manual (`workflow_dispatch`) runs, and on every pull
request that changes code: a file under `src/`, `test/` or `scripts/` (tests, helpers and
fixtures included), a top-level code file (`server.ts`, `tui.ts`, `tiers.json`,
`tsconfig.json`, `.gitattributes`), or a file that defines the gate or the run
(`vitest.config.ts`, `scripts/coverage-merge.mjs`, `scripts/coverage-gate.ts`,
`scripts/coverage-gated-changes.ts`, `package.json`, `package-lock.json`,
`.github/workflows/test.yml`). The gated files and prefixes of `vitest.config.ts` count
too. The opt-in smoke files (`test/smoke/**/*.smoke.test.ts`) do not count: the Windows
job's default suite excludes them. Everything else under `test/smoke/`, the helpers under
`test/smoke/helpers/` included, still counts. Docs-only and other non-code pull requests
(`docs/`, Markdown outside those directories, `.github/` other than `test.yml`,
`vitest.smoke.config.ts`, smoke files only) stay Linux-only.
The `changes` job (`scripts/coverage-gated-changes.ts`) decides it from the whole pull
request against its base. The coverage gate requires Linux unit and e2e inputs and merges
Windows unit coverage. With the Windows input, all gates block. Without it, a pull request
that changes code fails the gate; on a pull request without code changes only
`src/verify/exec.ts` and the `src/executor/` prefix are warn-only, and every other gate
still blocks. A new push to a pull request cancels its run in progress.

### Node versions

`engines.node` (`>=22`) describes the published plugin (`server.ts`, `tui.ts`, `src/`), which
OpenCode loads; it is not the floor for working on this repository. The repository tools
import TypeScript files directly with Node's type stripping, so development needs a newer
Node 22:

- **Node 22.18 / 23.6 or newer** (type stripping on by default) for the coverage merge
  (`scripts/coverage-merge.mjs` imports `vitest.config.ts` and `scripts/coverage-gate.ts`)
  and `npm run routing:stats`. This is the development floor; CI's `node-version: 22`
  installs the latest 22.x, which is above it.
- **Node 22.13 or newer** for `npm run soak:analyze`, whose loader strips types with
  `module.stripTypeScriptTypes` in strip mode (Node 26 removed the transform mode).

Type stripping only erases types, so every TypeScript module these tools import, including
the product modules the soak analyzer reads, must use erasable syntax only: no parameter
properties, enums or namespaces.

## Golden snapshots

The golden tests are parameterized over **every** preset in `tiers.json`. Any edit to
`tiers.json` — a new preset, a model swap, a changed description — will move snapshots.
Regenerate and commit them:

```bash
npx vitest run -u
```

Then read the snapshot diff before committing. A preset addition should only add
snapshot blocks for that preset. If unrelated presets moved, something else changed too,
and that is worth understanding before you push.

`test/unit/docs-drift.test.ts` pins the prompt-size figures quoted in the README against
the sizes the code actually produces. If it fails, the fix is to put the numbers the test
reports into the README, not to relax the test. The same file also asserts that every
top-level key of `tiers.json` appears in `docs/CONFIG_REFERENCE.md`.

## Model references

Model refs are `provider/model` and the format is validated at load. The *contents* are
not: a typo resolves to nothing at runtime. Before you add one, confirm the model exists
in the models.dev catalog **under that exact provider id**. Providers are not aliases of
each other — `glm-5.3` is published under `zai-coding-plan`, not under `zai`, and pointing
at the wrong one produces a preset that loads fine and then fails to route.

The per-tier `variant` field is not validated at load either. Check the model's
`reasoning_options` in models.dev before setting one.

## Adding a preset

A preset is not done when `tiers.json` parses. It is done when all of these are true:

- `fallback.global` has a chain for the new provider ids (keys are provider ids, values
  are preset names). Without it, a provider outage dead-ends instead of failing over.
- The preset table in the README's `### Presets` section lists it.
- The preset count is updated in both the README and `docs/CONFIG_REFERENCE.md`.
- `costRatio` is honest. If two tiers share the same model, the ratio is a token-spend
  multiplier and not a price difference — say so in the description, as the `zai`
  preset does.
- Snapshots regenerated (see above).

## Changelog

Add an entry under `## [Unreleased]` in `CHANGELOG.md`. The format is
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); releases are SemVer. Write what
changed and why it matters, not just the file you touched.

## Commits

Conventional commits, lowercase subject: `fix(logging): ...`, `docs: ...`,
`test(golden): ...`. One logical change per commit.

## A note on CI for first-time contributors

If this is your first PR here, GitHub holds the workflows until I approve them. That is a
repository setting, not a problem with your PR. Ping me if it sits unapproved for a day.
