// @vitest-environment node
import { channel } from 'node:diagnostics_channel';
import { afterEach, describe, expect, it } from 'vitest';
import type { AccountExtensionContext, AccountPage } from '../src/account-console/contract.js';
import { agentAccountExtension } from '../src/account-console/extension.js';
import { ACCOUNT_MESSAGES } from '../src/account-console/messages.js';
import { checkMemory } from '../src/doctor/checks.js';
import {
  InMemoryMemoryStore,
  InProcessMemoryDispatcher,
  LucidMemoryStore,
  MemoryService,
  type MemoryServiceDeps,
  memoryFiles,
} from '../src/memory/index.js';
import {
  memoryEmptyRecallRateProvider,
  memoryFactsProvider,
  memoryFailuresProvider,
  memoryTrendProvider,
} from '../src/telescope/memory-data-providers.js';
import { InMemoryAgentStore } from '../src/testing/index.js';
import { makeMemoryDb } from './helpers/make-db.js';

const person = {
  banks: (id: string) => [`user:${id}`],
  tags: (id: string) => [`user:${id}`],
};
async function people(extra: Partial<MemoryServiceDeps> = {}) {
  const memory = new MemoryService({
    store: new InMemoryMemoryStore(),
    person,
    files: memoryFiles.memory(),
    ...extra,
  });
  await memory.remember({
    bankId: 'user:ada',
    key: 'diet',
    content: 'Eats fish',
    occurredAt: '2026-01-01',
  });
  await memory.remember({
    bankId: 'user:ada',
    key: 'diet',
    content: 'Is vegetarian',
    occurredAt: '2026-02-01',
  });
  await memory.remember({
    bankId: 'team',
    key: 'a',
    content: 'Ada leads',
    scopeTags: ['user:ada'],
    occurredAt: '2026-03-01',
  });
  await memory.remember({
    bankId: 'team',
    key: 'b',
    content: 'Bo is away',
    scopeTags: ['user:bo'],
  });
  await memory.remember({ bankId: 'user:bo', key: 'c', content: 'Bo likes tea' });
  return memory;
}
const contents = (units: Array<{ content: string }>) => units.map((unit) => unit.content);

describe('memoriesOf', () => {
  it('finds a person in their own banks and by tag in shared ones, newest first', async () => {
    const memory = await people();
    await memory.retainFile({
      bankId: 'team',
      name: 'cv.txt',
      contentType: 'text/plain',
      bytes: Buffer.from('Ada studied biology'),
      scopeTags: ['user:ada'],
      occurredAt: '2025-01-01',
    });
    const now = await memory.memoriesOf('ada');
    expect(contents(now.units)).toEqual(['Ada leads', 'Is vegetarian', 'Ada studied biology']);
    expect(now.files.map((file) => file.name)).toEqual(['cv.txt']);
    const all = await memory.memoriesOf('ada', { history: true });
    expect(contents(all.units)).toContain('Eats fish');
    expect((await memory.memoriesOf('nobody')).units).toEqual([]);
    const quick = await memory.memoriesOf('ada', { onlyUnits: true });
    expect(quick).toEqual({ units: now.units, mentalModels: [], files: [] });
  });

  it('a summary that outlived its facts is still theirs, and in the export', async () => {
    const memory = new MemoryService({ store: new InMemoryMemoryStore(), person });
    await memory.ensureBank({ id: 'team' });
    await memory.upsertMentalModel({
      id: 'm',
      bankId: 'team',
      key: 'ada',
      title: 'Ada',
      content: 'Leads the team',
      scopeTags: ['user:ada'],
      sourceUnitIds: [],
    } as never);
    expect((await memory.memoriesOf('ada')).mentalModels).toHaveLength(1);
    const { extension, as } = accountFor(memory);
    expect(await extension.exportData!(as('ada'))).toMatchObject({
      memory: { summaries: [{ title: 'Ada' }] },
    });
    expect(await extension.exportData!(as('bo'))).toBeNull();
  });
});

function accountFor(memory: MemoryService) {
  const store = new InMemoryAgentStore();
  const extension = agentAccountExtension({
    tenancy: { enabled: false, nullRows: 'tenantless' },
    memory,
    service: {
      listThreads: (id: string, options: { limit?: number }) =>
        store.listThreads(id, options.limit),
      getThread: (id: string) => store.getThread(id),
    } as never,
  });
  const as = (id: string, query = {}): AccountExtensionContext => ({
    account: { id, email: null, name: null, roles: [] },
    activeOrg: null,
    impersonatedBy: null,
    locale: 'en',
    query,
    url: () => '/',
    make: async () => undefined,
    now: () => new Date(),
  });
  const page = extension.pages.find((entry) => entry.id === 'agent.memory') as AccountPage;
  return { store, extension, as, page };
}
const listOf = (view: Awaited<ReturnType<AccountPage['load']>>) =>
  view.blocks.find((block) => block.kind === 'list') as Extract<
    (typeof view.blocks)[number],
    { kind: 'list' }
  >;

describe('the memory page of the account console', () => {
  it('lists only what is theirs, a page at a time', async () => {
    const memory = await people();
    const { page, as } = accountFor(memory);
    expect(listOf(await page.load(as('ada'))).items.map((item) => item.title)).toEqual([
      'Ada leads',
      'Is vegetarian',
    ]);
    for (let n = 0; n < 25; n++) {
      await memory.remember({ bankId: 'user:ada', key: `k${n}`, content: `Fact ${n}` });
    }
    const first = listOf(await page.load(as('ada')));
    expect([first.items.length, first.nextCursor]).toEqual([20, '20']);
    const second = listOf(await page.load(as('ada', { cursor: '20' })));
    expect([second.items.length, second.nextCursor]).toEqual([7, null]);
  });

  it("forgets one of theirs, never someone else's", async () => {
    const memory = await people();
    const { page, as } = accountFor(memory);
    const [bos] = (await memory.memoriesOf('bo')).units;
    const [adas] = (await memory.memoriesOf('ada')).units;
    const forget = page.actions!.forget!;
    const run = (target: string | null) => forget.handle(as('ada'), { target, fields: {} });
    expect(await run(bos!.id)).toMatchObject({ ok: false, status: 404 });
    expect(await run(null)).toMatchObject({ ok: false, status: 404 });
    expect(await run(adas!.id)).toMatchObject({ ok: true });
    expect(contents((await memory.memoriesOf('ada')).units)).toEqual(['Is vegetarian']);
    expect((await memory.memoriesOf('bo')).units).toHaveLength(2);
  });

  it('forgets everything of theirs, after a fresh sign-in', async () => {
    const memory = await people();
    const { page, as } = accountFor(memory);
    const all = page.actions!.forgetAll!;
    expect(all.sudo).toBe(true);
    await all.handle(as('ada'), { target: null, fields: {} });
    expect((await memory.memoriesOf('ada', { history: true })).units).toEqual([]);
    expect((await memory.memoriesOf('bo')).units).toHaveLength(2);
    expect((await page.load(as('ada'))).blocks.some((block) => block.kind === 'actions')).toBe(
      false,
    );
  });

  it('is there only when the app says where a person is, and has every text in both languages', () => {
    const unknown = new MemoryService({ store: new InMemoryMemoryStore() });
    expect(accountFor(unknown).page).toBeUndefined();
    const keys = (locale: string) =>
      Object.keys(ACCOUNT_MESSAGES[locale]!)
        .filter((key) => key.startsWith('agent.memory.'))
        .sort();
    expect(keys('en')).toEqual(keys('pt-BR'));
    for (const source of ['thread', 'meeting', 'document', 'manual', 'system']) {
      expect(keys('en')).toContain(`agent.memory.source.${source}`);
    }
  });

  it('the data export has conversations and memories, replaced ones too, and nobody else’s', async () => {
    const memory = await people();
    const { store, extension, as } = accountFor(memory);
    const thread = await store.createThread({ actor: { id: 'ada' }, title: 'Dinner' });
    await store.appendMessage({
      threadId: thread.id,
      role: 'user',
      content: 'What should I cook?',
    });
    const data = (await extension.exportData!(as('ada'))) as {
      conversations: Array<{ title: string; messages: Array<{ content: string }> }>;
      memory: { facts: Array<{ content: string; replacedAt: string | null }> };
    };
    expect(data.conversations[0]).toMatchObject({
      title: 'Dinner',
      messages: [{ role: 'user', content: 'What should I cook?' }],
    });
    expect(data.memory.facts.find((fact) => fact.content === 'Eats fish')?.replacedAt).toBeTruthy();
    expect(JSON.stringify(data)).not.toMatch(/Bo |bankId|embedding/);
    expect(await extension.exportData!(as('nobody'))).toBeNull();
  });
});

describe('memory events', () => {
  const SLOT = Symbol.for('@agora/diagnostics:emit');
  const before = (globalThis as Record<symbol, unknown>)[SLOT];
  afterEach(() => {
    (globalThis as Record<symbol, unknown>)[SLOT] = before;
  });

  it('say how much and how long, never what', async () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    (globalThis as Record<symbol, unknown>)[SLOT] = (
      _lib: string,
      event: string,
      payload: never,
    ) => {
      events.push([event, payload]);
      channel(`agora:agent:${event}`).publish({ payload });
    };
    const store = new InMemoryMemoryStore();
    const memory = new MemoryService({ store });
    const { units } = await memory.retain({ bankId: 'b', content: 'The secret recipe' });
    await memory.recall({ bankId: 'b', query: 'secret recipe' });
    await memory.recall({ bankId: 'b', query: 'nothing alike' });
    await memory.consolidate({ bankId: 'b' });
    await memory.forget({ bankId: 'b', unitId: units[0]!.id });
    store.listUnits = async () => {
      throw new Error('row "The secret recipe" is broken');
    };
    await expect(memory.recall({ bankId: 'b', query: 'secret' })).rejects.toThrow('broken');
    expect(events.map(([event]) => event)).toEqual([
      'memory.retained',
      'memory.recalled',
      'memory.recalled',
      'memory.consolidated',
      'memory.forgotten',
      'memory.failed',
    ]);
    expect(events[1]![1]).toMatchObject({ bankId: 'b', hits: 1, budget: 'mid', queryLength: 13 });
    expect(events[5]![1]).toMatchObject({ operation: 'recall', error: 'Error' });
    expect(JSON.stringify(events)).not.toContain('recipe');
  });

  it('erasing a person says how many facts went, and nothing when there were none', async () => {
    const memory = await people();
    const seen: unknown[] = [];
    (globalThis as Record<symbol, unknown>)[SLOT] = (
      _lib: string,
      _event: string,
      payload: unknown,
    ) => seen.push(payload);
    await memory.erasePerson('ada');
    await memory.erasePerson('ada');
    expect(seen).toEqual([{ bankId: 'user:ada', units: 2 }, { units: 1 }]);
  });

  it('feed the Telescope panels', async () => {
    const at = '2026-01-01T00:00:00.000Z';
    const entry = (event: string, payload: object) => ({
      id: event,
      type: 'diagnostic',
      createdAt: at,
      content: { event, payload },
    });
    const ctx = {
      store: {
        list: async () => [
          entry('memory.retained', { units: 3 }),
          entry('memory.recalled', { hits: 0 }),
          entry('memory.recalled', { hits: 2 }),
          entry('memory.failed', { operation: 'retain' }),
          entry('run.finished', {}),
        ],
      },
    } as never;
    expect(await memoryFactsProvider().resolve({}, ctx)).toEqual({ value: 3 });
    expect(await memoryEmptyRecallRateProvider().resolve({}, ctx)).toEqual({ value: 0.5 });
    expect(await memoryFailuresProvider().resolve({}, ctx)).toEqual({ value: 1 });
    const { rows } = (await memoryTrendProvider().resolve({ buckets: 1 } as never, ctx)) as {
      rows: unknown[];
    };
    expect(rows).toMatchObject([{ recalls: 2, retains: 1, failures: 1 }]);
  });
});

describe('agent.memory doctor check', () => {
  const embedder = { embed: async (texts: string[]) => texts.map(() => [1, 0]) };

  it('reports memories that a restart loses, jobs too, and stale vectors', async () => {
    expect(await checkMemory(undefined, true)).toMatchObject([{ status: 'skip' }]);
    const volatile = new MemoryService({ store: new InMemoryMemoryStore() });
    volatile.setDispatcher(new InProcessMemoryDispatcher(volatile));
    expect((await checkMemory(volatile, true)).map((result) => result.status)).toEqual([
      'error',
      'warn',
    ]);
    const db = makeMemoryDb();
    try {
      const store = new LucidMemoryStore(db as never);
      const old = new MemoryService({ store, embedder, embeddingModel: 'old' });
      await old.remember({ bankId: 'b', key: 'k', content: 'x' });
      expect(await checkMemory(old, true)).toMatchObject([{ status: 'ok' }]);
      const now = new MemoryService({ store, embedder, embeddingModel: 'new' });
      expect(await checkMemory(now, true)).toMatchObject([
        { status: 'warn', fix: expect.stringContaining('agent:memory:reembed') },
      ]);
      await now.reembed();
      expect(await checkMemory(now, true)).toMatchObject([{ status: 'ok' }]);
    } finally {
      await db.manager.closeAll();
    }
  });
});
