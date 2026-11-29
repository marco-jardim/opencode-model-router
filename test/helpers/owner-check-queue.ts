/**
 * #221: the real integration queue over doubles that only record, for runtime tests whose slot pool tracks owners. The
 * repo lock, the integration branch read and the history answer; every other git, check, suite, landing, write-guard
 * and saved-release call is recorded in `calls` (and rejects), so a queue that refuses a task at dequeue reaches none.
 */
import { createIntegrationQueue, type IntegrationQueueDeps } from "../../src/executor/integrate/queue";
import type { Clock, IntegrationListener, IntegrationQueue, LeaseService, LedgerWriter, SlotPool } from "../../src/executor/types";

export interface OwnerCheckQueue {
  queue: IntegrationQueue;
  /** `<double>.<method>` of every call that reached a recording double. */
  calls: string[];
  /** The queue's logger warnings. */
  warnings: string[];
}

/** A double whose methods outside `answers` record `<name>.<method>` and reject. */
function recording<T extends object>(name: string, calls: string[], answers: Partial<T> = {}): T {
  return new Proxy(answers, {
    get(target, prop) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop);
      if (typeof prop !== "string" || prop === "then") return undefined;
      return () => {
        calls.push(`${name}.${prop}`);
        return Promise.reject(new Error(`${name}.${prop} is not expected`));
      };
    },
  }) as T;
}

export function ownerCheckQueue(
  i: { writer: LedgerWriter; leases: LeaseService; listener: IntegrationListener },
  pool: SlotPool,
  clock: Clock,
): OwnerCheckQueue {
  const calls: string[] = [];
  const warnings: string[] = [];
  const ledger = (): LedgerWriter["ledger"] => i.writer.ledger;
  const deps: IntegrationQueueDeps = {
    planId: i.writer.planId,
    writer: i.writer,
    history: { steps: async () => [] },
    git: recording<IntegrationQueueDeps["git"]>("git", calls),
    igit: recording<IntegrationQueueDeps["igit"]>("igit", calls, {
      readRef: async (_cwd: string, ref: string) =>
        ref === `refs/heads/${ledger().integration.branch}` ? ledger().integration.head : null,
    }),
    pool,
    leases: i.leases,
    checks: recording<IntegrationQueueDeps["checks"]>("checks", calls),
    suite: recording<IntegrationQueueDeps["suite"]>("suite", calls),
    lander: recording<IntegrationQueueDeps["lander"]>("lander", calls),
    listener: i.listener,
    settle: (id) => {
      calls.push(`settle.${id}`);
    },
    releaseSlot: async (id, slot) => {
      calls.push(`releaseSlot.${id}:${slot}`);
    },
    locks: { acquire: async () => ({ lost: new AbortController().signal, release: async () => undefined }) },
    guard: {
      assertWriteCwd: async (cwd) => {
        calls.push(`guard.${cwd}`);
      },
    },
    clock,
    logger: {
      warn: (m) => {
        warnings.push(m);
      },
    },
  };
  return { queue: createIntegrationQueue(deps), calls, warnings };
}
