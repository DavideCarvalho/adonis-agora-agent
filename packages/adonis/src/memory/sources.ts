import { createHash } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { MemoryService } from './memory-service.js';
import type { EmitterLike } from './person-erasure.js';
import type { ForgetInput, RememberInput, RetainInput } from './types.js';

/** One thing to do to memory because something happened in the app. */
export type MemoryAction =
  | { remember: RememberInput }
  /** Extracted here, not by the `dispatcher`, so a `forget` that follows never runs before it. */
  | { retain: RetainInput }
  | { forget: ForgetInput };

export type MemoryActions = MemoryAction | readonly MemoryAction[] | null | undefined;

export interface MemorySourceContext {
  memory: MemoryService;
  /** The app. Absent outside `config/agent.ts`. */
  app?: {
    container: { hasBinding(binding: never): boolean; make(binding: never): Promise<unknown> };
  };
  /**
   * Does what `actions` answers in the background, trying 3 times. Work with the same `key` runs in
   * the order it was asked for. A `null` key is for work that cannot name what it is about: what is
   * done to one bank then follows the order it was asked for, whichever source asked. Answers
   * whether it was done; never rejects.
   */
  apply(
    key: string | null,
    actions: () => MemoryActions | Promise<MemoryActions>,
  ): Promise<boolean>;
}

/** Something in the app that memory follows: a `memorySources.*`, or your own. */
export interface MemorySource {
  name: string;
  /** Starts listening, and answers how to stop. */
  start(
    context: MemorySourceContext,
    // biome-ignore lint/suspicious/noConfusingVoidType: a source with nothing to stop returns nothing.
  ): (() => void | Promise<void>) | void | Promise<(() => void | Promise<void>) | void>;
}

/** The bank (and tags) something belongs to. A plain string is the bank; `null` is none. */
export type MemorySourceTarget =
  | string
  | { bankId: string; tenantId?: string | null; scopeTags?: string[] }
  | null
  | undefined;

const ATTEMPTS = 3;
const AT_ONCE = 4;

/** Starts every source. `stop()` ends them and waits for the work under way. */
export async function startMemorySources(
  sources: readonly MemorySource[],
  memory: MemoryService,
  options: { app?: MemorySourceContext['app']; retryDelayMs?: number } = {},
): Promise<{ stop(): Promise<void> }> {
  const chains = new Map<string, Promise<boolean>>();
  const stops: Array<() => void | Promise<void>> = [];
  const waiting: Array<() => void> = [];
  let running = 0;

  const slot = async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      // The slot goes straight to the next one, so nobody can take it in between.
      if (next) next();
      else running--;
    }
  };

  const chain = (id: string, work: () => Promise<boolean>): Promise<boolean> => {
    const task = (chains.get(id) ?? Promise.resolve(true)).then(work);
    chains.set(id, task);
    void task.then(() => {
      if (chains.get(id) === task) chains.delete(id);
    });
    return task;
  };
  const retryDelayMs = options.retryDelayMs ?? 1000;

  /** Two events can be about one document, so what each wants is asked for in order, across sources. */
  const inBankOrder = async (
    label: string,
    actions: () => MemoryActions | Promise<MemoryActions>,
  ): Promise<boolean> => {
    const done: Promise<boolean>[] = [];
    const asked = await chain('ask', () =>
      attempt(label, retryDelayMs, async () => {
        for (const action of listOf(await actions())) {
          done.push(
            chain(`bank\n${bankOf(action)}`, () =>
              slot(() => attempt(label, retryDelayMs, () => perform(action, memory))),
            ),
          );
        }
      }),
    );
    return asked && (await Promise.all(done)).every(Boolean);
  };

  const applyFor =
    (source: string): MemorySourceContext['apply'] =>
    (key, actions) => {
      if (key === null) return inBankOrder(source, actions);
      return chain(`${source}\n${key}`, () =>
        slot(() =>
          attempt(`${source} (${key})`, retryDelayMs, async () => {
            for (const action of listOf(await actions())) await perform(action, memory);
          }),
        ),
      );
    };

  const stop = async () => {
    // First the sources, which may still hand over what they were holding back.
    for (const end of stops.splice(0)) await end();
    while (chains.size > 0) await Promise.all([...chains.values()]);
  };

  try {
    for (const source of sources) {
      const end = await source.start({
        memory,
        ...(options.app ? { app: options.app } : {}),
        apply: applyFor(source.name),
      });
      if (end) stops.push(end);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { stop };
}

const listOf = (actions: MemoryActions): readonly MemoryAction[] =>
  !actions ? [] : Array.isArray(actions) ? actions : [actions as MemoryAction];

const bankOf = (action: MemoryAction): string =>
  ('remember' in action ? action.remember : 'retain' in action ? action.retain : action.forget)
    .bankId;

async function perform(action: MemoryAction, memory: MemoryService): Promise<void> {
  if ('remember' in action) await memory.remember(action.remember);
  else if ('retain' in action) {
    await memory.retain({ consolidate: true, ...action.retain, async: false });
  } else await memory.forget(action.forget);
}

async function attempt(
  label: string,
  delayMs: number,
  work: () => Promise<void>,
): Promise<boolean> {
  for (let count = 1; ; count++) {
    try {
      await work();
      return true;
    } catch (error) {
      if (count >= ATTEMPTS) {
        console.error(
          `[@adonis-agora/agent] memory source ${label} failed after ${ATTEMPTS} attempts:`,
          error,
        );
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs * count));
    }
  }
}

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

function targetOf(target: MemorySourceTarget) {
  if (!target) return null;
  const { bankId, tenantId, scopeTags } =
    typeof target === 'string'
      ? { bankId: target, tenantId: undefined, scopeTags: undefined }
      : target;
  if (!bankId.trim()) return null;
  return {
    where: { bankId, ...(tenantId !== undefined ? { tenantId } : {}) },
    tags: scopeTags ? { scopeTags } : {},
  };
}

/** The document says `text` now; without any, nothing of it is remembered. */
function documentNow(
  target: MemorySourceTarget,
  documentId: string,
  text: string | null | undefined,
  label: string,
): MemoryActions {
  const to = targetOf(target);
  if (!to) return null;
  // It can come back (published again), and is to be learned again then.
  if (!text?.trim()) return { forget: { ...to.where, documentId, suppress: false } };
  return {
    retain: {
      ...to.where,
      ...to.tags,
      documentId,
      content: text,
      source: { type: 'document', id: documentId, label },
    },
  };
}

// biome-ignore lint/suspicious/noExplicitAny: the payload is whatever the event carries.
type FromPayload = (payload: any) => MemoryActions | Promise<MemoryActions>;

/** A write of `@adonis-agora/cms`. `doc` is absent when it was deleted. */
export interface MemoryCmsEvent {
  collection: string;
  operation: 'create' | 'update' | 'delete';
  documentId: string;
  tenant: string | null;
  userId: string | null;
  doc?: Record<string, unknown>;
}

export interface MemoryCmsOptions {
  /** The bank of a document. Must not depend on `doc`, which a deletion does not have. */
  bank: (event: Omit<MemoryCmsEvent, 'doc'>) => MemorySourceTarget | Promise<MemorySourceTarget>;
  /** What to remember of each collection's documents. Collections left out are ignored. */
  collections: Record<
    string,
    (
      // biome-ignore lint/suspicious/noExplicitAny: the shape of the document is the app's.
      doc: any,
    ) => string | null | Promise<string | null>
  >;
  /** The cms, when it is not the app's. */
  cms?: { events?: { on(listener: (event: MemoryCmsEvent) => void): () => void } | undefined };
}

/** What `@adonis-agora/payments` said about a subscription: the plan it is on, or its state. */
export type MemorySubscriptionEvent = {
  gatewayId: string;
  provider: string;
  customerId: string;
} & ({ about: 'plan'; planId: string } | { about: 'status'; status: string });

export interface MemoryPaymentsOptions {
  /** The bank of a customer, by the id the payment gateway gives them. */
  bank: (customerId: string) => MemorySourceTarget | Promise<MemorySourceTarget>;
  /** The fact, in your words and language. `null` remembers nothing. */
  describe?: (event: MemorySubscriptionEvent) => string | null | Promise<string | null>;
}

export interface MemoryCollaborationOptions {
  /** The bank of a document, by its name. `null` leaves it out. */
  bank: (docName: string) => MemorySourceTarget | Promise<MemorySourceTarget>;
  /** Its text. Default: what the collaboration manager reads. */
  text?: (docName: string) => string | null | Promise<string | null>;
  /** How long nobody must have written before it is read. Default 5 minutes. */
  quietMs?: number;
}

function onChannels(channels: Record<string, (payload: never) => void>): () => void {
  const listeners = Object.entries(channels).map(([name, handle]) => {
    const listener = (message: unknown) => {
      const payload = (message as { payload?: unknown } | null)?.payload;
      if (payload && typeof payload === 'object') handle(payload as never);
    };
    subscribe(name, listener);
    return () => unsubscribe(name, listener);
  });
  return () => {
    for (const off of listeners) off();
  };
}

const describeSubscription = (event: MemorySubscriptionEvent): string =>
  event.about === 'plan'
    ? `The subscription is to the plan "${event.planId}".`
    : `The state of the subscription is "${event.status}".`;

export const memorySources = {
  /** An event your app emits. */
  event(name: string, actions: FromPayload): MemorySource {
    return {
      name: `event:${name}`,
      async start({ app, apply }) {
        if (!app) throw new Error(`[@adonis-agora/agent] memory source '${name}' needs the app.`);
        const emitter = (await app.container.make('emitter' as never)) as EmitterLike;
        const off = emitter.on(name, (payload) => {
          void apply(null, () => actions(payload));
        });
        return () => {
          if (typeof off === 'function') off();
        };
      },
    };
  },

  /** An event another Agora library publishes, `agora:<library>:<event>`. Needs `@adonis-agora/diagnostics`. */
  channel(name: string, actions: FromPayload): MemorySource {
    return {
      name,
      start: ({ apply }) =>
        onChannels({ [name]: (payload) => void apply(null, () => actions(payload)) }),
    };
  },

  /**
   * Forgets what came from a file kept with `memoryFiles.media()` when the file is deleted from the
   * media library. Needs `@adonis-agora/diagnostics`.
   */
  media(): MemorySource {
    return {
      name: 'media',
      start: ({ memory, apply }) =>
        onChannels({
          'agora:media:delete': ({ id }: { id?: unknown }) => {
            if (typeof id !== 'string') return;
            void apply(id, async () => {
              // `memoryFiles.media()` calls a file by the id of its media row. The filter is for a
              // store of the app's that does not know `refs`.
              const files = (await memory.store.listFiles?.({ refs: [id] })) ?? [];
              return files
                .filter((file) => file.ref === id)
                .map((file) => ({
                  forget: {
                    bankId: file.bankId,
                    tenantId: file.tenantId,
                    documentId: `file:${file.id}`,
                    suppress: false,
                  },
                }));
            });
          },
        }),
    };
  },

  /** Remembers what `@adonis-agora/cms` publishes, and forgets what it unpublishes or deletes. */
  cms(options: MemoryCmsOptions): MemorySource {
    return {
      name: 'cms',
      async start({ app, apply }) {
        let cms = options.cms;
        if (!cms) {
          if (!app?.container.hasBinding('cms' as never)) {
            throw new Error(
              '[@adonis-agora/agent] memorySources.cms() needs @adonis-agora/cms, with its provider registered.',
            );
          }
          cms = (await app.container.make('cms' as never)) as NonNullable<MemoryCmsOptions['cms']>;
        }
        if (!cms.events) {
          throw new Error('[@adonis-agora/agent] memorySources.cms(): this cms has no events.');
        }
        return cms.events.on(({ doc, ...event }) => {
          const { collection, documentId } = event;
          const read = Object.hasOwn(options.collections, collection)
            ? options.collections[collection]
            : undefined;
          if (!read) return;
          void apply(`${event.tenant ?? ''}/${collection}/${documentId}`, async () => {
            const hidden = event.operation === 'delete' || !doc || doc._status === 'draft';
            const found = await options.bank(event);
            // Tenants may share a bank, and a document id is unique only inside its tenant.
            const tenant = event.tenant === null ? '' : `${encodeURIComponent(event.tenant)}:`;
            const target =
              found && event.tenant !== null
                ? {
                    tenantId: event.tenant,
                    ...(typeof found === 'string' ? { bankId: found } : found),
                  }
                : found;
            return documentNow(
              target,
              `cms:${tenant}${collection}:${documentId}`,
              hidden ? null : await read(doc),
              collection,
            );
          });
        });
      },
    };
  },

  /**
   * Remembers the plan and the state of each customer's subscription, as `@adonis-agora/payments`
   * reports them. Needs `@adonis-agora/diagnostics`.
   */
  payments(options: MemoryPaymentsOptions): MemorySource {
    return {
      name: 'payments',
      start({ apply }) {
        const describe = options.describe ?? describeSubscription;
        const handle = (payload: Record<string, unknown>) => {
          const { gatewayId, provider, customerId, planId, status } = payload;
          if (!isText(gatewayId) || !isText(customerId)) return;
          const base = { gatewayId, customerId, provider: String(provider) };
          // Two facts: a new state does not replace the plan.
          const said: MemorySubscriptionEvent[] = [];
          if (isText(planId)) said.push({ ...base, about: 'plan', planId });
          if (isText(status)) said.push({ ...base, about: 'status', status });
          const occurredAt = new Date();
          void apply(gatewayId, async () => {
            const to = targetOf(await options.bank(customerId));
            if (!to) return null;
            const actions: MemoryAction[] = [];
            for (const event of said) {
              const content = await describe(event);
              if (!content?.trim()) continue;
              const id = `subscription:${gatewayId}`;
              actions.push({
                remember: {
                  ...to.where,
                  ...to.tags,
                  key: `${id}:${event.about}`,
                  content,
                  occurredAt,
                  source: { type: 'document', id, label: 'payments' },
                },
              });
            }
            return actions;
          });
        };
        return onChannels({
          'agora:payments:subscription.created': handle,
          'agora:payments:subscription.updated': handle,
          'agora:payments:subscription.canceled': (payload: Record<string, unknown>) =>
            handle({ ...payload, status: 'canceled' }),
        });
      },
    };
  },

  /**
   * Remembers what people write together with `@adonis-agora/collaboration`, once they pause. Needs
   * `@adonis-agora/diagnostics`.
   */
  collaboration(options: MemoryCollaborationOptions): MemorySource {
    return {
      name: 'collaboration',
      start({ app, apply }) {
        const quietMs = options.quietMs ?? 5 * 60_000;
        const timers = new Map<string, NodeJS.Timeout>();
        const lastRead = new Map<string, string>();

        const text =
          options.text ??
          (async (docName: string) => {
            // A variable specifier: an optional peer, loaded only when selected.
            const collaborationPackage = '@adonis-agora/collaboration';
            const { CollaborationManager } = (await import(collaborationPackage)) as {
              CollaborationManager: unknown;
            };
            if (!app) {
              throw new Error('[@adonis-agora/agent] memorySources.collaboration() needs the app.');
            }
            const manager = (await app.container.make(CollaborationManager as never)) as {
              getDocumentText(input: { docName: string }): Promise<string>;
            };
            return manager.getDocumentText({ docName });
          });

        const read = (docName: string) => {
          clearTimeout(timers.get(docName));
          timers.delete(docName);
          let hash: string | undefined;
          void apply(docName, async () => {
            const target = await options.bank(docName);
            if (!target) return null;
            const now = (await text(docName)) ?? '';
            hash = createHash('sha256')
              .update(JSON.stringify([target, now]))
              .digest('base64');
            // Formatting changes the document, not what it says: no new extraction for it.
            if (lastRead.get(docName) === hash) return null;
            return documentNow(target, `collaboration:${docName}`, now, docName);
          }).then((done) => {
            if (done && hash !== undefined) lastRead.set(docName, hash);
          });
        };

        const off = onChannels({
          'agora:collaboration:document.stored': ({ docName }: { docName?: unknown }) => {
            if (typeof docName !== 'string') return;
            clearTimeout(timers.get(docName));
            const timer = setTimeout(() => read(docName), quietMs);
            timer.unref();
            timers.set(docName, timer);
          },
        });
        return () => {
          off();
          for (const docName of [...timers.keys()]) read(docName);
        };
      },
    };
  },
};
