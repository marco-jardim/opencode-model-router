# Spike: can the plugin continue a background child that has already reported?

Go/no-go measurement for a planned feature: the router continues, once, a held role child that returned
`NEED MORE: budget`. Measured with `test/smoke/continuation-spike.smoke.test.ts`
(`RUN_OC_SMOKE_CONTINUATION_SPIKE=1`), one host per scenario, each scenario in its own process.

- Host: OpenCode 2.5.1 on Windows, the only version available on the machine. Nothing here was measured on 2.4.x.
- Runs: two, on 2026-12-11. The JSON records in this directory are those of the first run. The second run gave the
  same value for every fact in the table below.
- Setup of every scenario: the router is loaded with enforcement off and the engine in shadow. A root dispatches a
  `fast` child through `subagent`; the child answers `R1`; the report reaches the root and both sessions are idle. The
  plugin-side calls are made by a probe plugin from a timer, not from inside a hook.
- The interrupts are made through the host's client API (`session.interrupt`). What the TUI sends for an ESC key was
  not measured.

## What the host did

| Scenario | Call | Observed |
|---|---|---|
| S-A | The native `subagent` tool with `sessionID: child`, in a tool context rebuilt for the root (the call of `src/compat/v2-client.ts`) | Accepted. The answer was `status: "running"` although `background: false` was passed. `session.wait` returned; the child made one new provider request and answered `R2`; `R2` is the answer after the history marker. |
| S-A2 | The product's own runner, `childRunner.run({ resumeSessionID })` | Returned `{ sessionID, text: "R2" }`; `onCreated` and `onConfirmed` fired. |
| S-B | `session.synthetic({ sessionID: child, resume: true })` on the child | Accepted; the child ran one new request and answered `R2`. |
| S-A, S-A2, S-B | Tool hooks for the plugin's own call | None, in either probe. In S-A and S-A2 the router wrote no decision row and no warning for it (not recorded in S-B). |
| S-A, S-A2, S-B | What the root received | One new `<background-result kind="subagent" … state="completed">` carrying `R2`, enqueued when the child's execution succeeded, and it started a root turn (one new root provider request). |
| S-C | Interrupt of the root while it is idle | Answer `{ interrupted: false }`. No event for the root or the child. No new request. |
| S-D | Interrupt of the root while it runs a turn and the child runs the continuation | Answer `{ interrupted: true }`. The root got `session.step.failed` (`aborted`) and `session.execution.interrupted` with `reason: "user"`. The child stayed active (25 of 26 one-second samples), finished about 25 s later and answered `R2`. Its report then started a new root turn. |

## What it means for the feature

- The host accepts a plugin-initiated resume of a child whose parent call was answered `running`, and the product's
  runner reads the continued answer. The plugin's call passes no plugin tool hook, so the router's own refusal of a
  resume of a held child does not apply to it.
- The continued child's result reaches the parent as a second report and starts a parent turn. While a hold is active
  the router replaces such reports with its placeholder, so the turn is spent on a placeholder; it cannot be prevented.
- An interrupt of the parent does not stop a running child (ADR 0007, D14, unchanged on 2.5.1). To stop a
  continuation the router has to abort the run it started itself.
- An interrupt of an idle parent is invisible to the plugin: no event, and the call answers `interrupted: false`. A
  continuation runs while the parent is idle, waiting for the child, so "an interrupt of the parent stops the
  continuation" can hold only while the parent is running a turn. Whether to go ahead with that limit, add an explicit
  way to cancel, or not build the feature is the owner's decision.

## Not measured

- OpenCode 2.4.x, Linux and macOS.
- A role agent as the child, a held dispatch (verification required), and a child that ends on a budget stop: the
  spike used a tier agent that answered normally.
- The ESC key of the TUI.
- More than one continuation of the same child.
