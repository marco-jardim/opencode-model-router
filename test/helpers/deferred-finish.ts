import type * as Wiring from "../../src/verify/wiring";

/**
 * The bound a test gives one deferred finish (`finishDeferred` in src/verify/wiring.ts, production 2 s). The finish runs
 * real `git` processes (head state, commit diff); with the whole suite running in parallel on a loaded Windows machine one of
 * them can miss 2 s, the change set becomes "unavailable" and the verdict under test changes. The bound is a deadline, not a
 * wait: a finish that completes returns at once, so a larger value only delays a genuine hang.
 */
export const TEST_DEFERRED_FINISH_MS = 60_000;

/**
 * For `vi.mock("../../src/verify/wiring", ...)`: the module with `createVerificationWiring` given the test bound (through its
 * `deferredFinishMs` seam). A caller's own `deferredFinishMs` wins.
 */
export function withDeferredFinishBound(actual: typeof Wiring): typeof Wiring {
  return {
    ...actual,
    createVerificationWiring: (deps: Parameters<typeof Wiring.createVerificationWiring>[0]) =>
      actual.createVerificationWiring({ deferredFinishMs: TEST_DEFERRED_FINISH_MS, ...deps }),
  };
}
