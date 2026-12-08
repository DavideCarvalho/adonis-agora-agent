import { describe, expect, it } from 'vitest';
import { InMemoryMemoryStore } from '../src/memory/in-memory-store.js';
import { MemoryService } from '../src/memory/memory-service.js';

function service() {
  const store = new InMemoryMemoryStore();
  return { store, memory: new MemoryService({ store }) };
}

describe('MemoryService.remember (keyed facts, no extraction)', () => {
  it('writes the fact as-is and creates the bank', async () => {
    const { memory } = service();
    const { unit, superseded, unchanged } = await memory.remember({
      bankId: 'familia:1',
      bank: { name: 'Família 1', mission: 'Saúde da família' },
      key: 'alergia',
      content: 'Maria é alérgica a dipirona',
      scopeTags: ['familia:1'],
    });
    expect(unit.key).toBe('alergia');
    expect(unit.content).toBe('Maria é alérgica a dipirona');
    expect(unit.sourceType).toBe('manual');
    expect(superseded).toBeNull();
    expect(unchanged).toBe(false);
    expect((await memory.getBank('familia:1'))?.mission).toBe('Saúde da família');
  });

  it('the same key and tags supersede the previous fact; recall sees only the newest', async () => {
    const { memory } = service();
    const first = await memory.remember({
      bankId: 'b',
      key: 'alergia',
      content: 'Maria é alérgica a dipirona',
      scopeTags: ['familia:1'],
    });
    const second = await memory.remember({
      bankId: 'b',
      key: 'alergia',
      content: 'Maria é alérgica a dipirona e a ibuprofeno',
      scopeTags: ['familia:1'],
    });
    expect(second.superseded?.id).toBe(first.unit.id);

    const live = await memory.listUnits({ bankId: 'b', key: 'alergia' });
    expect(live.items.map((u) => u.content)).toEqual([
      'Maria é alérgica a dipirona e a ibuprofeno',
    ]);
    const history = await memory.listUnits({
      bankId: 'b',
      key: 'alergia',
      includeSuperseded: true,
    });
    expect(history.total).toBe(2);

    const recalled = await memory.recall({
      bankId: 'b',
      query: 'alergia dipirona',
      scopeFilter: { allowedTags: ['familia:1'], strictTagsOnly: true },
    });
    expect(recalled.hits.map((h) => h.id)).toEqual([second.unit.id]);
  });

  it('the same key under different tags is a different fact', async () => {
    const { memory } = service();
    await memory.remember({
      bankId: 'b',
      key: 'rotina',
      content: 'Acorda às 6h',
      scopeTags: ['pessoa:a'],
    });
    const other = await memory.remember({
      bankId: 'b',
      key: 'rotina',
      content: 'A família janta às 19h',
      scopeTags: ['familia:1'],
    });
    expect(other.superseded).toBeNull();
    expect((await memory.listUnits({ bankId: 'b', key: 'rotina' })).total).toBe(2);
  });

  it('the same content again writes nothing', async () => {
    const { memory } = service();
    const first = await memory.remember({
      bankId: 'b',
      key: 'k',
      content: 'Fato',
      scopeTags: ['t'],
    });
    const again = await memory.remember({
      bankId: 'b',
      key: 'k',
      content: ' Fato ',
      scopeTags: ['t'],
    });
    expect(again.unchanged).toBe(true);
    expect(again.unit.id).toBe(first.unit.id);
    expect((await memory.listUnits({ bankId: 'b', includeSuperseded: true })).total).toBe(1);
  });

  it('requires a bank, a key and content', async () => {
    const { memory } = service();
    await expect(memory.remember({ bankId: ' ', key: 'k', content: 'c' })).rejects.toThrow(
      /bankId/,
    );
    await expect(memory.remember({ bankId: 'b', key: '', content: 'c' })).rejects.toThrow(/key/);
    await expect(memory.remember({ bankId: 'b', key: 'k', content: '  ' })).rejects.toThrow(
      /content/,
    );
  });
});
