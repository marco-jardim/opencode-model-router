// src/goal/builtin-goal.ts
//
// P2 router goal mode: asking the host whether a session has an active built-in `/goal` (plugin `opencode.goal`). That plugin
// publishes an RPC (`@opencode/schema` goal.ts: id `opencode.goal`, method `get({ sessionID })` answering the session's goal or
// null). The definition below is a dependency-free copy of its wire shape (the same id, method and JSON shapes), so the router
// imports nothing from the host at runtime; a host that does not accept the copy makes the probe answer `null`, and the router
// falls back to the `metadata.source: "goal"` flag it sees on the built-in goal's messages (docs/GOAL.md).

/** The wire shape of the built-in goal's RPC, as far as the router reads it. */
export const builtinGoalRpc = {
  id: "opencode.goal",
  methods: {
    get: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        anyOf: [
          { type: "null" },
          {
            type: "object",
            properties: {
              id: { type: "string" },
              objective: { type: "string" },
              status: { enum: ["active", "paused", "complete"] },
              reason: { type: "string" },
              rounds: { type: "number" },
              maxRounds: { type: "number" },
              stalls: { type: "number" },
              boot: { type: "string" },
              updatedAt: { type: "number" },
            },
            required: ["status"],
          },
        ],
      },
    },
  },
  events: {},
} as const;

/** How long a probe waits for the host before it answers `null` (unknown). */
export const BUILTIN_GOAL_TIMEOUT_MS = 2000;

/** The part of the host's `ctx.rpc` the probe uses: `rpc(definition)` is a client with the definition's methods. */
export interface BuiltinGoalRpcHost {
  (definition: typeof builtinGoalRpc): {
    get(input: { readonly sessionID: string }, options?: { readonly signal?: AbortSignal }): Promise<unknown>;
  };
}

export interface BuiltinGoalLog {
  warn(message: string): void;
}

/**
 * `true`: the session has an active built-in goal. `false`: it has none, or it is paused or complete (it does not drive the
 * session). `null`: the host could not tell (no rpc, a refused definition, an error, a timeout, an unreadable answer).
 */
export type BuiltinGoalProbe = (sessionID: string) => Promise<boolean | null>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The probe's reading of the RPC's answer; `undefined` when the answer is not a goal state or null. */
function activeOf(answer: unknown): boolean | undefined {
  if (answer === null) return false;
  if (!isRecord(answer)) return undefined;
  const status = answer.status;
  if (status === "active") return true;
  return status === "paused" || status === "complete" ? false : undefined;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Builds the probe over the host's rpc domain. Feature-detected: anything that is not a function answers `null` silently. A
 * failing call (the host refusing the definition, the plugin absent, an error) answers `null` and is logged once.
 */
export function createBuiltinGoalProbe(rpc: unknown, log: BuiltinGoalLog, timeoutMs: number = BUILTIN_GOAL_TIMEOUT_MS): BuiltinGoalProbe {
  let warned = false;
  const warnOnce = (why: string): void => {
    if (warned) return;
    warned = true;
    const message = `[router] router goal: the built-in /goal could not be read through its rpc (${why}); using the messages it posts instead`;
    try {
      log.warn(message);
    } catch {
      // A failing log sink never fails a round: the console takes the message.
      console.warn(message);
    }
  };
  return async (sessionID) => {
    if (typeof rpc !== "function") return null;
    const host = rpc as BuiltinGoalRpcHost;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      });
      const answer = await Promise.race([host(builtinGoalRpc).get({ sessionID }, { signal: AbortSignal.timeout(timeoutMs) }), timeout]);
      const active = activeOf(answer);
      if (active === undefined) {
        warnOnce("an answer that is not a goal state");
        return null;
      }
      return active;
    } catch (error) {
      warnOnce(messageOf(error));
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
