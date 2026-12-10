// src/goal/store.ts
//
// P2 router goal mode: persistence of one goal per session behind a storage port that mirrors the host's `ctx.storage`.
// The key is `omr.goal.<sessionID>`; the value is the state as JSON.

import type { PluginLogger } from "../router/logger";
import { scrubText } from "../guard/scrub";
import { parseGoalState, pause, type GoalState } from "./state";

/** An error as one scrubbed line (log and notice text). */
export function errorText(error: unknown): string {
  return scrubText(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
}

/** The storage port (mirrors `ctx.storage`). Each method may return a promise. */
export interface GoalStorage {
  /** The stored value; `undefined` or `null` when absent. A string is parsed as JSON. */
  get(key: string): unknown;
  set(key: string, value: string): unknown;
  remove(key: string): unknown;
}

export type GoalLogger = Pick<PluginLogger, "warn" | "info">;

export interface GoalStoreDeps {
  readonly storage: GoalStorage;
  /** This process's boot id: an active goal saved by another boot loads paused (`restart`). */
  readonly bootId: string;
  readonly logger: GoalLogger;
}

export interface GoalStore {
  readonly bootId: string;
  /** The session's goal, or null. Malformed stored values load as null (logged). */
  load(sessionID: string): Promise<GoalState | null>;
  /** Saves the goal, stamped with this boot. */
  save(sessionID: string, state: GoalState): Promise<void>;
  remove(sessionID: string): Promise<void>;
}

export const GOAL_KEY_PREFIX = "omr.goal.";

export function goalKey(sessionID: string): string {
  return `${GOAL_KEY_PREFIX}${sessionID}`;
}

export function createGoalStore(deps: GoalStoreDeps): GoalStore {
  const { storage, bootId, logger } = deps;

  async function read(key: string): Promise<GoalState | null> {
    const raw: unknown = await storage.get(key);
    if (raw === undefined || raw === null) return null;
    let value: unknown = raw;
    if (typeof raw === "string") {
      try {
        value = JSON.parse(raw);
      } catch (error) {
        logger.warn(`router goal: ignoring malformed state at ${key} (treated as absent): ${errorText(error)}`);
        return null;
      }
    }
    const state = parseGoalState(value);
    if (state === null) logger.warn(`router goal: ignoring state of unexpected shape at ${key} (treated as absent)`);
    return state;
  }

  async function write(key: string, state: GoalState): Promise<GoalState> {
    // A state this process saves belongs to this boot: a goal resumed after a restart is not paused again on the next load.
    const stamped: GoalState = state.boot === bootId ? state : { ...state, boot: bootId };
    await storage.set(key, JSON.stringify(stamped));
    return stamped;
  }

  return {
    bootId,
    async load(sessionID) {
      const key = goalKey(sessionID);
      const state = await read(key);
      if (state === null || state.status !== "active" || state.boot === bootId) return state;
      // Another boot's active goal: its process is gone, so is its round. Pause it; the user resumes explicitly.
      const paused = { ...pause(state, "restart"), boot: bootId };
      try {
        await write(key, paused);
      } catch (error) {
        logger.warn(`router goal: could not persist the restart pause at ${key}: ${errorText(error)}`);
      }
      return paused;
    },
    async save(sessionID, state) {
      await write(goalKey(sessionID), state);
    },
    async remove(sessionID) {
      await storage.remove(goalKey(sessionID));
    },
  };
}
