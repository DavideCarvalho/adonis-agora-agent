// @vitest-environment node
import { channel } from 'node:diagnostics_channel';
import { InMemoryStateStore, runTick, WorkflowEngine } from '@adonis-agora/durable';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDurableMemoryDispatcher } from '../src/memory/durable-workflows.js';
import {
  createMemoryService,
  InMemoryMemoryStore,
  LucidMemoryStore,
  type MemoryCmsEvent,
  type MemoryFileStore,
  MemoryService,
  type MemoryServiceDeps,
  type MemorySource,
  memoryFiles,
  memorySources,
  startMemorySources,
} from '../src/memory/index.js';
import { makeMemoryDb } from './helpers/make-db.js';

const running: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  while (running.length > 0) await running.pop()!.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function engine(extra: Partial<MemoryServiceDeps> = {}) {
  return new MemoryService({ store: new InMemoryMemoryStore(), ...extra });
}
async function follow(
  memory: MemoryService,
  source: MemorySource,
  app?: Parameters<typeof startMemorySources>[2],
) {
  const started = await startMemorySources([source], memory, { retryDelayMs: 1, ...app });
  running.push(started);
  return started;
}
const publish = (name: string, payload: unknown) => channel(name).publish({ payload });
const facts = async (memory: MemoryService, bankId: string) =>
  (await memory.listUnits({ bankId })).items.map((unit) => unit.content).sort();

describe('memory sources', () => {
  it('runs work on one thing in order, retries, and says when it gives up', async () => {
    const memory = engine();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let apply!: Parameters<MemorySource['start']>[0]['apply'];
    const started = await follow(memory, {
      name: 'mine',
      start: (context) => {
        apply = context.apply;
      },
    });
    let failures = 2;
    const first = apply('doc', async () => {
      if (failures-- > 0) throw new Error('down');
      return { retain: { bankId: 'b', documentId: 'doc', content: 'The launch is in May' } };
    });
    const second = apply('doc', () => ({ forget: { bankId: 'b', documentId: 'doc' } }));
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(await facts(memory, 'b')).toEqual([]);

    const broken = apply('doc', () => {
      throw new Error('always');
    });
    expect(await broken).toBe(false);
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0]?.[0]).toContain('mine (doc)');

    void apply('late', () => ({ remember: { bankId: 'b', key: 'k', content: 'Kept' } }));
    await started.stop();
    expect(await facts(memory, 'b')).toEqual(['Kept']);
  });

  it('never runs more than four things at once', async () => {
    let now = 0;
    let most = 0;
    let apply!: Parameters<MemorySource['start']>[0]['apply'];
    await follow(engine(), {
      name: 'mine',
      start: (context) => {
        apply = context.apply;
      },
    });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        apply(String(i), async () => {
          most = Math.max(most, ++now);
          await new Promise((resolve) => setTimeout(resolve, 2));
          now--;
          return null;
        }),
      ),
    );
    expect(most).toBe(4);
  });

  it('stops the ones that started when another cannot', async () => {
    const stopped = vi.fn();
    await expect(
      startMemorySources(
        [
          { name: 'ok', start: () => stopped },
          memorySources.cms({ bank: () => 'b', collections: {} }),
        ],
        engine(),
      ),
    ).rejects.toThrow(/needs @adonis-agora\/cms/);
    expect(stopped).toHaveBeenCalledOnce();
    expect(() => createMemoryService({ sources: [memorySources.media()] })).toThrow(/sources/);
  });

  it.each(['in-memory', 'lucid'])(
    'media: a file deleted from the library takes its facts, in its own bank only (%s)',
    async (kind) => {
      const db = kind === 'lucid' ? await makeMemoryDb() : null;
      const store = db ? new LucidMemoryStore(db as never) : new InMemoryMemoryStore();
      const memory = engine({ store, files: memoryFiles.memory() as MemoryFileStore });
      const started = await follow(memory, memorySources.media());
      const file = {
        id: 'same',
        name: 'a.txt',
        contentType: 'text/plain',
        bytes: new TextEncoder().encode('The launch is in May'),
      };
      await memory.retainFile({ bankId: 'one', ...file });
      await memory.retainFile({ bankId: 'two', ...file });
      const [kept] = await store.listFiles({ bankId: 'one' });
      publish('agora:media:delete', { id: kept!.ref, ownerType: 'x', ownerId: 'y' });
      publish('agora:media:delete', { id: 'same' });
      publish('agora:media:delete', null);
      await started.stop();
      expect(await facts(memory, 'one')).toEqual([]);
      expect(await facts(memory, 'two')).toEqual(['The launch is in May']);
      expect((await store.listFiles({})).map((row) => row.bankId)).toEqual(['two']);
      await db?.manager.closeAll();
    },
  );

  it('cms: remembers what is published, forgets drafts and deletions, per tenant', async () => {
    const memory = engine();
    let emit!: (event: MemoryCmsEvent) => void;
    const cms = {
      events: {
        on(listener: typeof emit) {
          emit = listener;
          return () => {};
        },
      },
    };
    const bank = vi.fn((_event: Omit<MemoryCmsEvent, 'doc'>) => ({
      bankId: 'site',
      scopeTags: ['public'],
    }));
    const started = await follow(
      memory,
      memorySources.cms({ cms, bank, collections: { posts: (doc) => doc.body } }),
    );
    const event = (extra: Partial<MemoryCmsEvent>): MemoryCmsEvent => ({
      collection: 'posts',
      operation: 'update',
      documentId: '1',
      tenant: 'acme',
      userId: null,
      ...extra,
    });
    const post = (body: string, _status = 'published') => ({ doc: { body, _status } });
    emit(event({ operation: 'create', ...post('Opens at nine', 'draft') }));
    emit(event(post('Opens at nine')));
    emit(event(post('Opens at ten')));
    emit(event({ documentId: '2', ...post('Closed on Sundays') }));
    emit(event({ documentId: '3', ...post('Sells bread') }));
    emit(event({ documentId: '3', ...post('Sells bread', 'draft') }));
    emit(event({ collection: 'secrets', documentId: '4', ...post('Hidden') }));
    emit(event({ collection: 'constructor', documentId: '5', ...post('Hidden') }));
    emit(event({ documentId: '2', operation: 'delete' }));
    // Unpublished, then published again with the same text.
    emit(event(post('Opens at ten', 'draft')));
    emit(event(post('Opens at ten')));
    await started.stop();
    const { items } = await memory.listUnits({ bankId: 'site' });
    expect(items).toMatchObject([
      {
        content: 'Opens at ten',
        tenantId: 'acme',
        scopeTags: ['public'],
        documentId: 'cms:acme:posts:1',
      },
    ]);
    expect(bank.mock.calls.every(([given]) => !('doc' in given))).toBe(true);
  });

  it('cms: two tenants sharing a bank keep a document with the same id each', async () => {
    const memory = engine();
    let emit!: (event: MemoryCmsEvent) => void;
    const on = (listener: typeof emit) => {
      emit = listener;
      return () => {};
    };
    const cms = { events: { on } };
    const started = await follow(
      memory,
      memorySources.cms({ cms, bank: () => 'site', collections: { posts: (doc) => doc.body } }),
    );
    const base = {
      collection: 'posts',
      operation: 'update',
      documentId: '1',
      userId: null,
    } as const;
    emit({ ...base, tenant: 'acme', doc: { body: 'Acme opens at nine' } });
    emit({ ...base, tenant: 'globex', doc: { body: 'Globex opens at ten' } });
    emit({ ...base, tenant: null, doc: { body: 'Everyone closes at six' } });
    await started.stop();
    expect(await facts(memory, 'site')).toEqual([
      'Acme opens at nine',
      'Everyone closes at six',
      'Globex opens at ten',
    ]);
  });

  it('two events about one document keep their order, however slow the first is', async () => {
    const memory = engine();
    const listeners = new Map<string, (payload: unknown) => void>();
    const emitter = {
      on: (name: string, listener: (payload: unknown) => void) =>
        void listeners.set(name, listener),
    };
    const app = { container: { hasBinding: () => true, make: async () => emitter } };
    const about = (id: string) => ({ bankId: 'team', documentId: `meeting:${id}` });
    const retain = memory.retain.bind(memory);
    const order: string[] = [];
    vi.spyOn(memory, 'retain').mockImplementation(async (input) => {
      if (input.bankId === 'team') await new Promise((resolve) => setTimeout(resolve, 30));
      const result = await retain(input);
      order.push(input.bankId);
      return result;
    });
    const started = await startMemorySources(
      [
        memorySources.event('ended', async ({ id }) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { retain: { ...about(id), content: 'The launch is in May' } };
        }),
        memorySources.event('deleted', ({ id }) => ({ forget: about(id) })),
        memorySources.channel('agora:test:other', () => ({
          retain: { bankId: 'other', content: 'Another bank does not wait' },
        })),
      ],
      memory,
      { app },
    );
    running.push(started);
    listeners.get('ended')!({ id: '1' });
    listeners.get('deleted')!({ id: '1' });
    publish('agora:test:other', {});
    await started.stop();
    expect(await facts(memory, 'team')).toEqual([]);
    expect(order).toEqual(['other', 'team']);
  });

  it('payments: the plan and the state are two facts, and the state replaces itself', async () => {
    const memory = engine();
    const started = await follow(
      memory,
      memorySources.payments({ bank: (id) => (id === 'cus_1' ? 'user:ada' : null) }),
    );
    const base = { gatewayId: 'sub_1', provider: 'stripe', customerId: 'cus_1' };
    publish('agora:payments:subscription.created', { ...base, planId: 'pro' });
    publish('agora:payments:subscription.updated', { ...base, status: 'past_due' });
    // From a webhook, which may not say the plan: what was known stays.
    publish('agora:payments:subscription.created', { ...base, status: 'active' });
    publish('agora:payments:subscription.created', { ...base, customerId: 'cus_2', planId: 'x' });
    publish('agora:payments:subscription.canceled', base);
    // An older payments does not say whose it was.
    publish('agora:payments:subscription.canceled', { gatewayId: 'sub_1', provider: 'stripe' });
    await started.stop();
    expect(await facts(memory, 'user:ada')).toEqual([
      'The state of the subscription is "canceled".',
      'The subscription is to the plan "pro".',
    ]);
  });

  it('collaboration: reads once people pause, and not again for the same text', async () => {
    vi.useFakeTimers();
    const memory = engine();
    const retain = vi.spyOn(memory, 'retain');
    let body = 'The launch is in May';
    const text = vi.fn(async () => body);
    const started = await follow(
      memory,
      memorySources.collaboration({
        bank: (name) => (name.startsWith('notes/') ? 'team' : null),
        text,
        quietMs: 1000,
      }),
    );
    const stored = (docName = 'notes/1') =>
      publish('agora:collaboration:document.stored', { docName });
    stored();
    await vi.advanceTimersByTimeAsync(900);
    stored();
    stored('private/1');
    await vi.advanceTimersByTimeAsync(900);
    expect(text).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(retain).toHaveBeenCalledTimes(1);

    stored();
    await vi.advanceTimersByTimeAsync(1100);
    expect(text).toHaveBeenCalledTimes(2);
    expect(retain).toHaveBeenCalledTimes(1);

    body = 'The launch is in June';
    stored();
    vi.useRealTimers();
    await started.stop(); // what was waiting is read, not lost
    expect(await facts(memory, 'team')).toEqual(['The launch is in June']);
  });

  it('an event of the app, or a channel of another library, does what the app says', async () => {
    const memory = engine();
    let emit!: (payload: unknown) => void;
    const app = {
      container: {
        hasBinding: () => true,
        make: async () => ({
          on: (_name: string, listener: typeof emit) => {
            emit = listener;
          },
        }),
      },
    };
    const event = memorySources.event(
      'meeting:ended',
      (meeting: { id: string; notes: string }) => ({
        retain: { bankId: 'team', documentId: `meeting:${meeting.id}`, content: meeting.notes },
      }),
    );
    const started = await follow(memory, event, { app });
    const other = await follow(
      memory,
      memorySources.channel('agora:flags:changed', ({ key }: { key: string }) => [
        { remember: { bankId: 'team', key: `flag:${key}`, content: `Flag ${key} changed` } },
      ]),
    );
    emit({ id: '1', notes: 'Launch in May' });
    publish('agora:flags:changed', { key: 'beta' });
    await started.stop();
    await other.stop();
    expect(await facts(memory, 'team')).toEqual(['Flag beta changed', 'Launch in May']);
  });
});

describe('recall rerank', () => {
  it('overrides what the budget says, both ways', async () => {
    const rerank = vi.fn(async (_query: string, passages: never[]) => passages);
    const memory = engine({ reranker: { rerank } as never });
    await memory.remember({ bankId: 'b', key: '1', content: 'The launch is in May' });
    await memory.remember({ bankId: 'b', key: '2', content: 'The launch party is in June' });
    const ask = (extra: object) => memory.recall({ bankId: 'b', query: 'launch', ...extra });
    await ask({ budget: 'low' });
    await ask({ budget: 'high', rerank: false });
    expect(rerank).not.toHaveBeenCalled();
    await ask({ budget: 'low', rerank: true });
    expect(rerank).toHaveBeenCalledOnce();
  });
});

describe('memory.maintain', () => {
  let db: Awaited<ReturnType<typeof makeMemoryDb>>;
  beforeEach(async () => {
    db = await makeMemoryDb();
  });
  afterEach(() => db.manager.closeAll());

  /** Two banks, one of which learned nothing for a while. */
  async function banks() {
    let now = new Date('2026-01-01T00:00:00Z');
    const memory = new MemoryService({
      store: new LucidMemoryStore(db as never),
      embedder: { embed: async (texts: string[]) => texts.map(() => [1, 0]) },
      embeddingModel: 'm2',
      now: () => now,
    });
    await memory.remember({ bankId: 'old', key: 'a', content: 'Old' });
    now = new Date('2026-02-01T00:00:00Z');
    await memory.remember({ bankId: 'new', key: 'a', content: 'New' });
    await memory.remember({ bankId: 'bad', key: 'a', content: 'Bad' });
    const consolidate = memory.executeConsolidate.bind(memory);
    vi.spyOn(memory, 'executeConsolidate').mockImplementation(async (input) => {
      if (input.bankId === 'bad') throw new Error('model down');
      return consolidate(input);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    return memory;
  }

  it('consolidates what changed, and one bank failing does not stop the rest', async () => {
    const memory = await banks();
    const result = await memory.maintain();
    expect(result.consolidated).toEqual(['new']);
    expect(result.failed).toEqual(['bad']);
    const all = await memory.maintain({ changedWithinHours: 24 * 60 });
    expect([...all.consolidated].sort()).toEqual(['new', 'old']);
    expect((await memory.maintain({ bankId: 'old' })).consolidated).toEqual([]);
  });

  it('runs from a schedule of the app, by the name of the workflow', async () => {
    const memory = await banks();
    const store = new InMemoryStateStore();
    const workflows = new WorkflowEngine({ store });
    createDurableMemoryDispatcher(workflows, memory);
    await runTick(workflows, {
      schedules: [{ key: 'memory', workflow: 'agora.agent.memory.maintain', everyMs: 1000 }],
    } as never);
    await vi.waitFor(async () => {
      const runs = await store.listRuns({});
      expect(runs).toMatchObject([
        { status: 'completed', output: { consolidated: ['new'], failed: ['bad'] } },
      ]);
    });
  });
});
