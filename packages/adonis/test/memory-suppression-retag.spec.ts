import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryMemoryStore } from '../src/memory/in-memory-store.js';
import { ensureMemoryTables, LucidMemoryStore } from '../src/memory/index.js';
import { MemoryService } from '../src/memory/memory-service.js';
import type { MemoryStore } from '../src/memory/types.js';
import type { EmbeddingProvider } from '../src/spi/embedding-provider.js';
import type { LucidRawRunner } from '../src/stores/lucid.js';
import { asStoreDb, makeMemoryDb } from './helpers/make-db.js';

/** Same vector for anything about the thesis defense ("banca"), another for the rest. */
class TopicEmbedder implements EmbeddingProvider {
  readonly model = 'topic';
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) =>
      /banca/i.test(t) ? [1, 0, 0] : /orientador/i.test(t) ? [0, 1, 0] : [0, 0, 1],
    );
  }
}

const openDbs: Array<ReturnType<typeof makeMemoryDb>> = [];
afterEach(async () => {
  while (openDbs.length > 0) await openDbs.pop()?.manager.closeAll();
});

const stores: Array<[string, () => Promise<MemoryStore>]> = [
  ['in-memory', async () => new InMemoryMemoryStore()],
  [
    'lucid (sqlite)',
    async () => {
      const db = makeMemoryDb();
      openDbs.push(db);
      const runner = asStoreDb(db) as unknown as LucidRawRunner;
      await ensureMemoryTables(runner);
      return new LucidMemoryStore(runner);
    },
  ],
];

async function contents(memory: MemoryService, bankId: string, documentId?: string) {
  const page = await memory.listUnits({
    bankId,
    ...(documentId ? { documentId } : {}),
    limit: 100,
  });
  return page.items.map((u) => u.content).sort();
}

describe.each(stores)('memory suppression, retag, forgetByTag (%s)', (_name, makeStore) => {
  it('a fact forgotten from a conversation does not come back when the conversation is retained again', async () => {
    const store = await makeStore();
    const memory = new MemoryService({ store, embedder: new TopicEmbedder() });
    const retain = (content: string) =>
      memory.retain({
        bankId: 'b',
        content,
        documentId: 'thread:1',
        source: { type: 'thread', id: '1' },
        scopeTags: ['pessoa:a'],
        async: false,
      });
    await retain('A banca é em março de 2027.\nO orientador é o João.');
    const banca = (await memory.listUnits({ bankId: 'b', limit: 10 })).items.find((u) =>
      u.content.includes('banca'),
    )!;
    expect(await memory.forget({ bankId: 'b', unitId: banca.id })).toBe(1);

    // Same wording: the hash catches it.
    await retain('A banca é em março de 2027.\nO orientador é o João.');
    expect(await contents(memory, 'b')).toEqual(['O orientador é o João.']);

    // Other wording, same fact: the vector catches it. New facts still come in.
    await retain(
      'A BANCA ficou marcada para março.\nO orientador é o João.\nO capítulo 2 está pronto.',
    );
    expect(await contents(memory, 'b')).toEqual([
      'O capítulo 2 está pronto.',
      'O orientador é o João.',
    ]);

    // Another conversation is not affected.
    await memory.retain({
      bankId: 'b',
      content: 'A banca é em março de 2027.',
      documentId: 'thread:2',
      source: { type: 'thread', id: '2' },
      async: false,
    });
    expect(await contents(memory, 'b', 'thread:2')).toEqual(['A banca é em março de 2027.']);
  });

  it('forgetting a whole document (or a source) also keeps its facts forgotten', async () => {
    const store = await makeStore();
    const memory = new MemoryService({ store });
    const retain = (content: string) =>
      memory.retain({
        bankId: 'b',
        content,
        documentId: 'thread:1',
        source: { type: 'thread', id: 's1' },
        async: false,
      });
    await retain('A banca é em março.\nO orientador é o João.');
    expect(await memory.forget({ bankId: 'b', documentId: 'thread:1' })).toBe(2);
    await retain('A banca é em março.\nO orientador é o João.\nO capítulo 2 está pronto.');
    expect(await contents(memory, 'b')).toEqual(['O capítulo 2 está pronto.']);

    expect(await memory.forget({ bankId: 'b', sourceId: 's1' })).toBe(1);
    await retain('O capítulo 2 está pronto.');
    expect(await contents(memory, 'b')).toEqual([]);
  });

  it('combined selectors suppress everything they delete (OR, like deleteUnits)', async () => {
    const store = await makeStore();
    const memory = new MemoryService({ store });
    const retain = (documentId: string, content: string) =>
      memory.retain({
        bankId: 'b',
        content,
        documentId,
        source: { type: 'thread', id: documentId },
        async: false,
      });
    await retain('thread:1', 'A banca é em março.');
    await retain('thread:2', 'O orientador é o João.');
    const [one] = (await memory.listUnits({ bankId: 'b', documentId: 'thread:1' })).items;
    expect(await memory.forget({ bankId: 'b', unitId: one!.id, documentId: 'thread:2' })).toBe(2);
    await retain('thread:1', 'A banca é em março.');
    await retain('thread:2', 'O orientador é o João.');
    expect(await contents(memory, 'b')).toEqual([]);
  });

  it('the legacy provider forget suppresses too; a tenant mismatch deletes and records nothing', async () => {
    const store = await makeStore();
    const memory = new MemoryService({ store });
    await memory.retain({
      bankId: 'b',
      tenantId: 't1',
      content: 'A banca é em março.',
      documentId: 'thread:1',
      source: { type: 'thread', id: '1' },
      async: false,
    });
    const [unit] = (await memory.listUnits({ bankId: 'b' })).items;
    expect(await memory.forget({ bankId: 'b', tenantId: 't2', unitId: unit!.id })).toBe(0);
    expect(await store.listSuppressions!('b', 'thread:1')).toEqual([]);

    const provider = memory.asProvider({ resolveBank: () => ({ bankId: 'b', tenantId: 't1' }) });
    expect(await provider.forget!({ id: unit!.id, ctx: { actor: { id: 'u' } } as never })).toBe(
      true,
    );
    expect(await store.listSuppressions!('b', 'thread:1')).toHaveLength(1);
    await memory.retain({
      bankId: 'b',
      tenantId: 't1',
      content: 'A banca é em março.',
      documentId: 'thread:1',
      source: { type: 'thread', id: '1' },
      async: false,
    });
    expect(await contents(memory, 'b')).toEqual([]);
  });

  it('suppress: false forgets without remembering; manual facts are never suppressed', async () => {
    const store = await makeStore();
    const memory = new MemoryService({ store });
    const retain = () =>
      memory.retain({
        bankId: 'b',
        content: 'A banca é em março.',
        documentId: 'thread:1',
        async: false,
      });
    await retain();
    const [unit] = (await memory.listUnits({ bankId: 'b' })).items;
    await memory.forget({ bankId: 'b', unitId: unit!.id, suppress: false });
    await retain();
    expect(await contents(memory, 'b')).toEqual(['A banca é em março.']);
  });

  it('retag moves a tag (and the actor) across banks; forgetByTag erases one person everywhere', async () => {
    const store = await makeStore();
    const memory = new MemoryService({ store });
    for (const bankId of ['familia:1', 'familia:2']) {
      await memory.remember({
        bankId,
        key: 'cafe',
        content: `Café sem açúcar (${bankId})`,
        scopeTags: ['pessoa:old'],
        actorRef: 'old',
      });
      await memory.remember({
        bankId,
        key: 'pediatra',
        content: `Pediatra é a Ana (${bankId})`,
        scopeTags: [`${bankId}`],
        actorRef: 'old',
      });
    }
    expect(
      await memory.retag({
        from: 'pessoa:old',
        to: 'pessoa:new',
        actorRef: { from: 'old', to: 'new' },
      }),
    ).toBe(2);
    const moved = await memory.listUnits({
      bankId: 'familia:1',
      scopeFilter: { allowedTags: ['pessoa:new'], strictTagsOnly: true },
    });
    expect(moved.items.map((u) => [u.scopeTags, u.actorRef])).toEqual([[['pessoa:new'], 'new']]);
    // The family fact keeps its author: only retagged units move actors.
    const family = await memory.listUnits({ bankId: 'familia:1', key: 'pediatra' });
    expect(family.items[0]?.actorRef).toBe('old');

    expect(await memory.forgetByTag({ tag: 'pessoa:new' })).toBe(2);
    expect(await contents(memory, 'familia:1')).toEqual(['Pediatra é a Ana (familia:1)']);
    expect(await contents(memory, 'familia:2')).toEqual(['Pediatra é a Ana (familia:2)']);
  });

  it('renameBank moves a whole bank', async () => {
    const store = await makeStore();
    const memory = new MemoryService({ store });
    await memory.remember({
      bankId: 'pessoa:old',
      key: 'cafe',
      content: 'Café sem açúcar',
      scopeTags: ['pessoa:old'],
    });
    expect(await memory.renameBank('pessoa:old', 'pessoa:new')).toBe(true);
    expect(await memory.getBank('pessoa:old')).toBeNull();
    expect(await contents(memory, 'pessoa:new')).toEqual(['Café sem açúcar']);
    await memory.remember({ bankId: 'outro', key: 'k', content: 'x' });
    await expect(memory.renameBank('pessoa:new', 'outro')).rejects.toThrow(/already exists/);
  });
});
