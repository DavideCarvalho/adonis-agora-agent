import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { MemoryService } from './memory-service.js';

type PerPerson = (personId: string) => readonly string[] | Promise<readonly string[]>;

/** Where one person's memories are, so they can be erased together. */
export interface MemoryPersonConfig {
  /** Banks that are only theirs: purged. */
  banks?: PerPerson;
  /** Tags of what is theirs in banks others use: forgotten. */
  tags?: PerPerson;
}

/**
 * When to erase a person on their own:
 * - `'authkit'`: when `@adonis-agora/authkit` deletes an account (`account.deleted`, by the person,
 *   and `user.deleted`, by an admin), in the app that serves it or one that receives its webhooks.
 * - `{ event, personId }`: when your app emits `event`, for an authentication of your own.
 */
export type MemoryEraseOn =
  | 'authkit'
  | {
      event: string;
      // biome-ignore lint/suspicious/noExplicitAny: the payload is the app's own event.
      personId: (payload: any) => string | null | undefined;
    };

export interface EmitterLike {
  on(event: string, listener: (payload: unknown) => void | Promise<void>): unknown;
}

/** The authkit events that delete an account. In both, `accountId` is the account deleted. */
const AUTHKIT_CHANNELS = ['agora:authkit:account.deleted', 'agora:authkit:user.deleted'];
const ATTEMPTS = 3;

/** Starts listening. `stop()` ends it and waits for the erasures under way. */
export function erasePeopleOn(
  setting: MemoryEraseOn,
  memory: Pick<MemoryService, 'erasePerson'>,
  options: { emitter?: EmitterLike; retryDelayMs?: number } = {},
): { stop(): Promise<void> } {
  const running = new Set<Promise<void>>();
  let off: () => void;

  const erase = (personId: string | null | undefined): Promise<void> => {
    if (typeof personId !== 'string' || !personId.trim()) return Promise.resolve();
    const task = eraseWithRetry(memory, personId, options.retryDelayMs ?? 1000);
    running.add(task);
    void task.finally(() => running.delete(task));
    return task;
  };

  if (setting === 'authkit') {
    const listener = (message: unknown) => {
      const payload = (message as { payload?: { accountId?: unknown } } | null)?.payload;
      void erase(typeof payload?.accountId === 'string' ? payload.accountId : null);
    };
    for (const channel of AUTHKIT_CHANNELS) subscribe(channel, listener);
    off = () => {
      for (const channel of AUTHKIT_CHANNELS) unsubscribe(channel, listener);
    };
  } else {
    if (!options.emitter) {
      throw new Error(
        `[@adonis-agora/agent] memoryEngine.eraseOn '${setting.event}' needs the app's emitter.`,
      );
    }
    const stop = options.emitter.on(setting.event, (payload) => erase(setting.personId(payload)));
    off = () => {
      if (typeof stop === 'function') stop();
    };
  }

  return {
    async stop() {
      off();
      await Promise.all([...running]);
    },
  };
}

async function eraseWithRetry(
  memory: Pick<MemoryService, 'erasePerson'>,
  personId: string,
  delayMs: number,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await memory.erasePerson(personId);
      return;
    } catch (error) {
      if (attempt >= ATTEMPTS) {
        // Said loudly, with the id: someone has to finish it with `memory.erasePerson(id)`.
        console.error(
          `[@adonis-agora/agent] the memories of deleted person "${personId}" were NOT erased after ${ATTEMPTS} attempts. Run memory.erasePerson("${personId}").`,
          error,
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
}
