import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMemoryService,
  InMemoryMemoryStore,
  InProcessMemoryDispatcher,
  LucidMemoryStore,
  type MemoryStore,
  type MemoryVectorIndex,
} from '../src/memory/index.js';
import { MemoryService } from '../src/memory/memory-service.js';
import type { ModelProvider } from '../src/spi/model-provider.js';
import type { LucidRawRunner } from '../src/stores/lucid.js';
import { asStoreDb, makeStoreDb } from './helpers/make-db.js';

const openDbs: Array<Awaited<ReturnType<typeof makeStoreDb>>> = [];
afterEach(async () => {
  while (openDbs.length > 0) await openDbs.pop()?.manager.closeAll();
});
/** SQLite, or the Postgres / MySQL of the running project. */
async function database(): Promise<LucidRawRunner> {
  const db = await makeStoreDb();
  openDbs.push(db);
  return asStoreDb(db) as unknown as LucidRawRunner;
}

/** Extracts each "Name: fact" line as a fact about Name; consolidates into one model per call. */
function scriptedModel(prompts: string[] = []): ModelProvider {
  return {
    runTurn: async ({ system, messages }) => {
      const user = String(messages[0]!.content);
      let reply: unknown;
      if (system.includes('consolidation engine')) {
        prompts.push(user);
        const { units, entities } = JSON.parse(user);
        reply = {
          entitySummaries: entities.map((e: { id: string }) => ({
            entityId: e.id,
            summary: 'summary',
          })),
          mentalModels: [
            {
              key: 'summary',
              title: 'Summary',
              content: units.map((u: { content: string }) => u.content).join(' / '),
              sourceUnitIds: units.map((u: { id: string }) => u.id),
            },
          ],
        };
      } else {
        const lines = user.split('Content to retain:')[1]!.trim().split('\n');
        reply = {
          facts: lines
            .filter((line) => line.includes(': '))
            .map((line) => ({ kind: 'world', content: line, entities: [line.split(': ')[0]] })),
        };
      }
      return {
        text: JSON.stringify(reply),
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
}

const ada = ['user:ada'];
const thread = (id: string) => ({ type: 'thread' as const, id });

describe.each([
  ['in-memory', async () => new InMemoryMemoryStore() as MemoryStore],
  ['lucid', async () => new LucidMemoryStore(await database()) as MemoryStore],
])('memory audiences and retention (%s)', (_name, makeStore) => {
  async function shared(prompts: string[] = []) {
    const memory = new MemoryService({
      store: await makeStore(),
      modelProvider: scriptedModel(prompts),
    });
    const base = { bankId: 'b', consolidate: true };
    await memory.retain({
      ...base,
      documentId: 'd1',
      source: thread('1'),
      scopeTags: ada,
      content: 'Zoe: is ill',
    });
    await memory.retain({
      ...base,
      documentId: 'd2',
      source: thread('2'),
      content: 'Office: open',
    });
    return memory;
  }
  const modelsOf = async (memory: MemoryService) =>
    (await memory.listMentalModels('b')).map((m) => [m.scopeTags, m.content]).sort();

  it('a mental model carries the tags of its units and reaches only that audience', async () => {
    const prompts: string[] = [];
    const memory = await shared(prompts);
    expect(await modelsOf(memory)).toEqual([
      [[], 'Office: open'],
      [ada, 'Zoe: is ill'],
    ]);
    // Neither the units nor the entities of one audience are in the other's prompt.
    expect(prompts[1]).not.toContain('Zoe');

    const kinds = ['mental_model'] as const;
    const seen = async (scopeFilter?: Parameters<MemoryService['recall']>[0]['scopeFilter']) =>
      (
        await memory.recall({
          bankId: 'b',
          query: 'ill open',
          kinds,
          ...(scopeFilter ? { scopeFilter } : {}),
        })
      ).hits.map((hit) => hit.scopeTags);
    expect(await seen()).toEqual([[]]);
    expect(await seen({ allowedTags: ['user:bo'] })).toEqual([[]]);
    expect(await seen({ allowedTags: ada, strictTagsOnly: true })).toEqual([ada]);
    expect(await seen('all')).toHaveLength(2);
  });

  it('names an entity only to who can see a unit that mentions it', async () => {
    const memory = await shared();
    const names = async (allowedTags: string[]) =>
      (
        await memory.recall({ bankId: 'b', query: 'Zoe Office', scopeFilter: { allowedTags } })
      ).matchedEntities
        .map((entity) => entity.canonicalName)
        .sort();
    expect(await names(['user:bo'])).toEqual(['Office']);
    expect(await names(ada)).toEqual(['Office', 'Zoe']);
    // A summary has no tags, so tagged facts never write one.
    const summaries = (await memory.listEntities('b')).map((e) => [e.canonicalName, e.summary]);
    expect(summaries.sort()).toEqual([
      ['Office', 'summary'],
      ['Zoe', null],
    ]);
  });

  it('a name only another audience uses is never shown, not even as an alias', async () => {
    const reply = (facts: unknown[], entities: unknown[]) => ({
      text: JSON.stringify({ facts, entities }),
      toolCalls: [],
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    const prompts: string[] = [];
    let next: ReturnType<typeof reply>;
    const memory = new MemoryService({
      store: await makeStore(),
      modelProvider: {
        runTurn: async ({ system, messages }) => {
          if (!system.includes('consolidation engine')) return next;
          prompts.push(String(messages[0]!.content));
          return reply([], []);
        },
      },
    });
    const zoe = (name: string, aliases: string[], content: string) =>
      reply([{ kind: 'world', content, entities: [name] }], [{ name, type: 'person', aliases }]);

    // The private fact names the entity; the public one reaches it through the alias they share.
    next = zoe('Zoe Patient', ['Zoe', 'Case 7'], 'Zoe is ill');
    await memory.retain({ bankId: 'b', content: 'x', scopeTags: ada });
    next = zoe('Zoe', [], 'Zoe opens the office');
    const { units } = await memory.retain({ bankId: 'b', content: 'y' });
    expect(await memory.listEntities('b')).toHaveLength(1);

    const seen = async (query: string, allowedTags: string[]) => {
      const result = await memory.recall({ bankId: 'b', query, scopeFilter: { allowedTags } });
      return result.matchedEntities.map((e) => [e.canonicalName, ...e.aliases.toSorted()]);
    };
    expect(await seen('Zoe', ['user:bo'])).toEqual([['Zoe']]);
    expect(await seen('Case 7', ['user:bo'])).toEqual([]);
    expect(await seen('Case 7', ada)).toEqual([['Zoe Patient', 'Case 7', 'Zoe']]);
    const hits = await memory.recall({ bankId: 'b', query: 'office' });
    expect(hits.hits[0]?.entities).toEqual(['Zoe']);
    await memory.consolidate({ bankId: 'b', scopeTags: [] });
    expect(prompts[0]).toContain('Zoe');
    expect(prompts[0]).not.toContain('Patient');

    // Erasing the private fact erases the names only it used.
    await memory.forgetByTag({ tag: 'user:ada' });
    const [left] = await memory.listEntities('b');
    expect([left?.canonicalName, left?.aliases]).toEqual(['Zoe', []]);
    await memory.forget({ bankId: 'b', unitId: units[0]!.id });
    expect(await memory.listEntities('b')).toEqual([]);
  });

  it('matches entity names as whole words', async () => {
    const memory = new MemoryService({ store: await makeStore(), modelProvider: scriptedModel() });
    await memory.retain({ bankId: 'b', content: 'Ana: prefere café\nGPT-4o: é o modelo atual' });
    const named = async (query: string) =>
      (await memory.recall({ bankId: 'b', query })).matchedEntities.map((e) => e.canonicalName);
    expect(await named('o que houve na semana passada?')).toEqual([]);
    expect(await named('o que a Ana prefere?')).toEqual(['Ana']);
    expect(await named("ana's coffee, ÁNA/Bo")).toEqual(['Ana']);
    expect(await named('ainda usamos o gpt-4o?')).toEqual(['GPT-4o']);
  });

  it('consolidating the same key under other tags keeps both facts', async () => {
    const memory = new MemoryService({ store: await makeStore() });
    const fact = (who: string, occurredAt: string) =>
      memory.remember({
        bankId: 'b',
        key: 'drink',
        content: `${who} drinks`,
        scopeTags: [who],
        occurredAt,
      });
    await fact('ada', '2026-01-01');
    await fact('bo', '2026-01-02');
    expect((await memory.consolidate({ bankId: 'b' })).supersededCount).toBe(0);
    expect((await memory.listUnits({ bankId: 'b' })).total).toBe(2);
  });

  it('forgetByTag erases the mental models and entities too', async () => {
    const memory = await shared();
    expect(await memory.forgetByTag({ tag: 'user:ada' })).toBe(1);
    expect(await modelsOf(memory)).toEqual([[[], 'Office: open']]);
    expect((await memory.listEntities('b')).map((e) => e.canonicalName)).toEqual(['Office']);
  });

  it('forgetting a unit drops the models built from it, not another audience’s', async () => {
    const memory = await shared();
    const [unit] = (await memory.listUnits({ bankId: 'b', exactScopeTags: [] })).items;
    await memory.forget({ bankId: 'b', unitId: unit!.id });
    expect(await modelsOf(memory)).toEqual([[ada, 'Zoe: is ill']]);
    expect((await memory.listEntities('b')).map((e) => e.canonicalName)).toEqual(['Zoe']);
  });

  it('retag moves the mental models with the units', async () => {
    const memory = await shared();
    await memory.retag({ from: 'user:ada', to: 'user:ada2' });
    expect((await modelsOf(memory)).map(([tags]) => tags)).toEqual([[], ['user:ada2']]);
  });

  it('a write never changes the tenant of a bank; without one it takes the bank’s', async () => {
    const memory = new MemoryService({ store: await makeStore() });
    await memory.remember({ bankId: 'b', tenantId: 't1', key: 'a', content: 'one' });
    const { unit } = await memory.remember({ bankId: 'b', key: 'b', content: 'two' });
    expect(unit.tenantId).toBe('t1');
    await memory.remember({ bankId: 'b', tenantId: 't2', key: 'c', content: 'three' });
    expect((await memory.getBank('b'))?.tenantId).toBe('t1');
    const mine = await memory.recall({ bankId: 'b', tenantId: 't1', query: 'one two three' });
    expect(mine.hits.map((hit) => hit.content).sort()).toEqual(['one', 'two']);
  });

  it('a new version of a document with nothing to keep drops the old facts', async () => {
    const memory = new MemoryService({ store: await makeStore(), modelProvider: scriptedModel() });
    await memory.retain({ bankId: 'b', documentId: 'd', content: 'Ada: likes tea' });
    await memory.retain({ bankId: 'b', documentId: 'd', content: 'nothing here' });
    expect((await memory.listUnits({ bankId: 'b' })).total).toBe(0);
  });

  it('an emptied document takes its mental models and entities with it', async () => {
    const memory = new MemoryService({ store: await makeStore(), modelProvider: scriptedModel() });
    const retain = (content: string) =>
      memory.retain({ bankId: 'b', documentId: 'd', content, consolidate: true });
    await retain('Ada: likes tea');
    expect(await memory.listMentalModels('b')).toHaveLength(1);
    await retain('Bo: likes milk');
    expect((await memory.listEntities('b')).map((e) => e.canonicalName)).toEqual(['Bo']);
    await retain('nothing here');
    expect(await memory.listMentalModels('b')).toEqual([]);
    expect(await memory.listEntities('b')).toEqual([]);
  });

  it('parallel first writes of two tenants leave the bank with one of them', async () => {
    const store = await makeStore();
    await store.upsertBank({ id: 'b' });
    await store.claimBank!('b', 't1');
    await store.claimBank!('b', 't2');
    expect((await store.getBank('b'))?.tenantId).toBe('t1');
  });

  it('a document retained without a source stays forgotten', async () => {
    const memory = new MemoryService({ store: await makeStore() });
    const retain = () =>
      memory.retain({ bankId: 'b', documentId: 'd', content: 'Ada likes tea a lot' });
    const { units } = await retain();
    expect(units[0]?.sourceType).toBe('document');
    await memory.forget({ bankId: 'b', unitId: units[0]!.id });
    expect((await retain()).unitsCreated).toBe(0);
  });

  it('forget by document takes its later parts, and only those', async () => {
    const memory = new MemoryService({ store: await makeStore() });
    for (const documentId of ['thread:1', 'thread:1#part-2', 'thread:10', 'thread:1#x']) {
      await memory.retain({ bankId: 'b', documentId, content: `Fact from ${documentId}` });
    }
    expect(await memory.forget({ bankId: 'b', documentId: 'thread:1' })).toBe(2);
    const left = (await memory.listUnits({ bankId: 'b' })).items.map((unit) => unit.documentId);
    expect(left.sort()).toEqual(['thread:1#x', 'thread:10']);
    await memory.retain({
      bankId: 'b',
      documentId: 'thread:1#part-2',
      content: 'Fact from thread:1#part-2',
    });
    expect((await memory.listUnits({ bankId: 'b' })).total).toBe(2);
  });

  it('parallel writes of one key leave exactly one current, and keep the rest as history', async () => {
    const memory = new MemoryService({ store: await makeStore() });
    await memory.remember({ bankId: 'b', key: 'k', content: 'first' });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        memory.remember({ bankId: 'b', key: 'k', content: `value ${i}` }),
      ),
    );
    const live = await memory.listUnits({ bankId: 'b', key: 'k' });
    expect(live.total).toBe(1);
    expect(results.filter((r) => r.unit.supersededBy === null).length).toBeGreaterThan(0);
    const all = await memory.listUnits({ bankId: 'b', key: 'k', includeSuperseded: true });
    expect(all.total).toBe(7);
    // The same key under other tags is another fact.
    await memory.remember({ bankId: 'b', key: 'k', content: 'hers', scopeTags: ada });
    expect((await memory.listUnits({ bankId: 'b', key: 'k' })).total).toBe(2);
  });

  it('a server whose clock is behind still replaces the current fact', async () => {
    const store = await makeStore();
    const at = (iso: string) => new MemoryService({ store, now: () => new Date(iso) });
    await at('2026-01-01T00:00:10Z').remember({ bankId: 'b', key: 'k', content: 'old' });
    await at('2026-01-01T00:00:00Z').remember({ bankId: 'b', key: 'k', content: 'new' });
    const live = await at('2026-01-01T00:00:00Z').listUnits({ bankId: 'b', key: 'k' });
    expect(live.items.map((unit) => unit.content)).toEqual(['new']);
  });

  it('reembed covers mental models, and recall ignores their vector until then', async () => {
    const store = await makeStore();
    const service = (name: string, vector: number[]) =>
      new MemoryService({
        store,
        embedder: { embed: async (texts) => texts.map(() => vector) },
        embeddingModel: name,
        modelProvider: scriptedModel(),
      });
    const before = service('old', [1, 0]);
    await before.retain({ bankId: 'b', content: 'Ada: likes tea', consolidate: true });
    await before.upsertMentalModel({
      id: 'hand',
      bankId: 'b',
      tenantId: null,
      key: 'hand',
      title: 'Hand',
      content: 'written',
      confidence: 1,
      sourceUnitIds: [],
      embedding: null,
      autoRefresh: false,
      lastRefreshedAt: '2026-01-01T00:00:00.000Z',
    });
    const after = service('new', [1, 0]);
    const semantic = async () =>
      (await after.recall({ bankId: 'b', query: 'zzz', kinds: ['mental_model'] })).hits.length;
    expect(await semantic()).toBe(0);
    expect(await after.reembed()).toEqual({ reembedded: 1, mentalModels: 2, model: 'new' });
    expect(await semantic()).toBe(2);
    expect(await after.reembed()).toMatchObject({ reembedded: 0, mentalModels: 0 });
  });

  it('parallel first writes to a bank all succeed', async () => {
    const memory = new MemoryService({ store: await makeStore() });
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        memory.remember({ bankId: 'b', key: `k${i}`, content: `fact ${i}` }),
      ),
    );
    expect((await memory.listUnits({ bankId: 'b' })).total).toBe(6);
  });
});

it('tells an external index which units were superseded', async () => {
  const markSuperseded = vi.fn(async () => {});
  const vectorIndex: MemoryVectorIndex = {
    name: 'fake',
    upsert: async () => {},
    remove: async () => {},
    removeBank: async () => {},
    search: async () => [],
    markSuperseded,
  };
  const memory = createMemoryService({ vectorIndex });
  const { unit } = await memory.remember({ bankId: 'b', key: 'k', content: 'old' });
  await memory.remember({ bankId: 'b', key: 'k', content: 'new' });
  expect(markSuperseded).toHaveBeenCalledWith('b', unit.id);
});

it('background consolidation only touches the tags that were retained', async () => {
  const prompts: string[] = [];
  const memory = createMemoryService({ modelProvider: scriptedModel(prompts) });
  await memory.retain({ bankId: 'b', content: 'Bo: is away' });
  memory.setDispatcher(new InProcessMemoryDispatcher(memory));
  await memory.retain({ bankId: 'b', content: 'Zoe: is ill', scopeTags: ada });
  await memory.flush();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toContain('Bo');
});

it('upgrading a table scopes what was consolidated before models had tags', async () => {
  const db = await database();
  const seed = new LucidMemoryStore(db);
  const memory = new MemoryService({ store: seed });
  const model = (bankId: string, key: string, autoRefresh: boolean) =>
    memory.upsertMentalModel({
      id: `${bankId}-${key}`,
      bankId,
      tenantId: null,
      key,
      title: key,
      content: 'text',
      confidence: 1,
      sourceUnitIds: [],
      embedding: null,
      autoRefresh,
      lastRefreshedAt: '2026-01-01T00:00:00.000Z',
    });
  await memory.remember({ bankId: 'open', key: 'k', content: 'x' });
  await memory.remember({ bankId: 'mixed', key: 'k', content: 'x', scopeTags: ada });
  await model('open', 'auto', true);
  await model('mixed', 'auto', true);
  await model('mixed', 'manual', false);
  const [solo, shared] = await seed.upsertEntities('mixed', null, [
    { canonicalName: 'Solo', entityType: 'person', aliases: ['S.'], seenAt: '2026-01-01' },
    { canonicalName: 'Shared', entityType: 'person', aliases: ['Secret'], seenAt: '2026-01-01' },
  ]);
  const { unit: open } = await memory.remember({ bankId: 'mixed', key: 'o', content: 'Open' });
  const [tagged] = (await memory.listUnits({ bankId: 'mixed', key: 'k' })).items;
  await seed.linkUnitEntities('mixed', [
    { unitId: tagged!.id, entityId: solo!.id },
    { unitId: tagged!.id, entityId: shared!.id },
    { unitId: open.id, entityId: shared!.id },
  ]);
  await db.rawQuery('DROP TABLE agent_memory_entity_name');
  await db.rawQuery('ALTER TABLE agent_memory_mental_model DROP COLUMN scope_tags');

  // Another runner object: provisioning is remembered per runner.
  const upgraded = new LucidMemoryStore({
    rawQuery: (sql: string, bindings?: unknown[]) => db.rawQuery(sql, bindings),
    connection: () => (db as unknown as { connection(): unknown }).connection(),
  } as unknown as LucidRawRunner);
  const tags = async (bankId: string) =>
    Object.fromEntries(
      (await upgraded.listMentalModels(bankId)).map((entry) => [entry.key, entry.scopeTags]),
    );
  expect(await tags('open')).toEqual({ auto: [] });
  expect(await tags('mixed')).toEqual({ auto: null, manual: [] });
  const hits = await new MemoryService({ store: upgraded }).recall({
    bankId: 'mixed',
    query: 'text',
  });
  expect(hits.hits.map((hit) => hit.sourceId)).toEqual(['manual']);
  // A name kept where one audience uses the entity; where two do, nobody can say whose it was.
  const names = (allowedTags: string[]) =>
    new MemoryService({ store: upgraded })
      .recall({ bankId: 'mixed', query: 'Solo S. Shared Secret', scopeFilter: { allowedTags } })
      .then((result) => result.matchedEntities.map((entity) => entity.canonicalName));
  expect(await names(ada)).toEqual(['Solo']);
  expect(await names(['user:bo'])).toEqual([]);
});

it('units the caller cannot see do not use up the time search', async () => {
  const store = new LucidMemoryStore(await database());
  const memory = new MemoryService({ store });
  await memory.remember({ bankId: 'b', key: 'open', content: 'x', occurredAt: '2026-01-01' });
  await memory.remember({
    bankId: 'b',
    key: 'hers',
    content: 'y',
    scopeTags: ada,
    occurredAt: '2026-01-02',
  });
  const found = (scopeFilter: { strictTagsOnly?: boolean }) =>
    store.temporalCandidateIds({
      bankId: 'b',
      kinds: ['world'],
      includeSuperseded: false,
      from: '2025-12-31',
      scopeFilter,
      limit: 1,
    });
  const [open] = (await memory.listUnits({ bankId: 'b', key: 'open' })).items;
  expect(await found({})).toEqual([open!.id]);
  expect(await found({ strictTagsOnly: true })).toEqual([]);
});
