import { describe, expect, it } from 'vitest';
import { createGovernanceMemoryHandlers } from '../src/memory/governance-routes.js';
import { InMemoryMemoryStore } from '../src/memory/in-memory-store.js';
import { LucidMemoryStore } from '../src/memory/lucid-store.js';
import { MemoryService } from '../src/memory/memory-service.js';
import type { MemoryStore, RecallResult } from '../src/memory/types.js';
import type { AiToolCtx } from '../src/spi/tool.js';
import { makeMemoryDb } from './helpers/make-db.js';

const OPEN = 'The office opens at nine';
const PRIVATE = 'Ada wants the office salary review';

async function seeded(store: MemoryStore) {
  const memory = new MemoryService({ store });
  await memory.remember({ bankId: 'b', key: 'open', content: OPEN });
  await memory.remember({ bankId: 'b', key: 'pay', content: PRIVATE, scopeTags: ['user:ada'] });
  return memory;
}
const contents = (result: RecallResult) => result.hits.map((hit) => hit.content).sort();
const ask = { bankId: 'b', query: 'office' };

describe.each([
  ['in-memory store', () => new InMemoryMemoryStore() as MemoryStore],
  ['Lucid store', () => new LucidMemoryStore(makeMemoryDb() as never) as MemoryStore],
])('recall scope (%s)', (_name, makeStore) => {
  it('hides tagged units when no scopeFilter is given', async () => {
    const memory = await seeded(makeStore());
    expect(contents(await memory.recall(ask))).toEqual([OPEN]);
    expect(contents(await memory.recall({ ...ask, scopeFilter: {} }))).toEqual([OPEN]);
    expect((await memory.reflect(ask)).answer).not.toContain('salary');
  });

  it("shows tagged units to a reader with the tag, or with 'all'", async () => {
    const memory = await seeded(makeStore());
    const both = [PRIVATE, OPEN].sort();
    expect(
      contents(await memory.recall({ ...ask, scopeFilter: { allowedTags: ['user:ada'] } })),
    ).toEqual(both);
    expect(contents(await memory.recall({ ...ask, scopeFilter: 'all' }))).toEqual(both);
  });

  it('lists every unit without a filter, and pages untagged ones with an accurate total', async () => {
    const memory = await seeded(makeStore());
    expect((await memory.listUnits({ bankId: 'b' })).total).toBe(2);
    const untagged = await memory.listUnits({ bankId: 'b', scopeFilter: {} });
    expect([untagged.total, untagged.items.map((unit) => unit.content)]).toEqual([1, [OPEN]]);
    const none = await memory.listUnits({ bankId: 'b', scopeFilter: { strictTagsOnly: true } });
    expect(none).toEqual({ items: [], total: 0 });
  });

  it('memory__recall hides tagged units when the resolver names no scope', async () => {
    const memory = await seeded(makeStore());
    const [recall] = memory.createTools({ resolveScope: () => ({ bankId: 'b' }) });
    const out = await recall!.handler.execute({ query: 'office' }, {
      actor: { id: 'bo' },
      threadId: 't',
    } as AiToolCtx);
    expect(JSON.stringify(out)).toContain(OPEN);
    expect(JSON.stringify(out)).not.toContain('salary');
  });

  it('the console sees the whole bank unless the request narrows it', async () => {
    const handlers = createGovernanceMemoryHandlers(await seeded(makeStore()));
    const all = await handlers.recallDebug('b', { query: 'office' });
    expect(contents(all.body as RecallResult)).toHaveLength(2);
    const narrowed = await handlers.recallDebug('b', { query: 'office', allowedTags: ['x'] });
    expect(contents(narrowed.body as RecallResult)).toEqual([OPEN]);
  });
});
