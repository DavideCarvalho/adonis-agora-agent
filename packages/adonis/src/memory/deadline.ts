import type { LucidRawRunner } from '../stores/lucid.js';
import type { RecallLeg } from './types.js';

/** The time a recall has to search; without a `timeoutMs`, there is no limit. */
export class RecallDeadline {
  readonly timedOut: RecallLeg[] = [];
  readonly #endsAt: number | undefined;

  constructor(timeoutMs: number | undefined) {
    if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
      throw new RangeError('memory.recall: timeoutMs must be a positive number of milliseconds');
    }
    this.#endsAt = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  }

  /** What is left, at least 1 ms. */
  remainingMs(): number | undefined {
    if (this.#endsAt === undefined) return undefined;
    return Math.max(1, Math.ceil(this.#endsAt - performance.now()));
  }

  /** `run`, or `fallback` when the time runs out first. Any other failure is thrown. */
  async leg<T>(
    name: RecallLeg,
    fallback: T,
    run: (left: { timeoutMs?: number }) => Promise<T>,
  ): Promise<T> {
    const timeoutMs = this.remainingMs();
    if (timeoutMs === undefined) return run({});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<typeof EXPIRED>((resolve) => {
      timer = setTimeout(() => resolve(EXPIRED), timeoutMs);
    });
    // Through `then`, so a custom store that throws right away is a failure like any other.
    const answer = Promise.resolve()
      .then(() => run({ timeoutMs }))
      .catch((error: unknown) => {
        if (isStatementTimeout(error)) return EXPIRED;
        throw error;
      });
    try {
      const result = await Promise.race([answer, expired]);
      if (result !== EXPIRED) return result as T;
      // Nobody waits for it any more: what it ends in must not surface as an unhandled rejection.
      answer.catch(() => {});
      if (!this.timedOut.includes(name)) this.timedOut.push(name);
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }
}

const EXPIRED = Symbol('expired');

/** Postgres cancelled the statement (`query_canceled`). */
export function isStatementTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '57014';
}

interface TransactionRunner extends LucidRawRunner {
  transaction<T>(callback: (trx: unknown) => Promise<T>): Promise<T>;
}

/**
 * Runs `read` in a transaction with these Postgres settings, which end with it (a plain `SET` would
 * stay on the pooled connection). Without settings, or on a runner without transactions, just `read`.
 */
export async function withLocalSettings<T>(
  db: LucidRawRunner,
  settings: ReadonlyArray<readonly [string, string]>,
  read: (runner: LucidRawRunner) => Promise<T>,
): Promise<T> {
  const { transaction } = db as Partial<TransactionRunner>;
  if (settings.length === 0 || typeof transaction !== 'function') return read(db);
  return transaction.call(db, async (trx) => {
    const runner = trx as Partial<LucidRawRunner>;
    if (typeof runner.rawQuery !== 'function') return read(db);
    await runner.rawQuery(
      `SELECT ${settings.map(() => 'set_config(?, ?, true)').join(', ')}`,
      settings.flatMap(([name, value]) => [name, value]),
    );
    return read(runner as LucidRawRunner);
  }) as Promise<T>;
}
