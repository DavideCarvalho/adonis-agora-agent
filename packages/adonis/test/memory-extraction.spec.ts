import { describe, expect, it, vi } from 'vitest';
import {
  createMemoryService,
  InProcessMemoryDispatcher,
  localReranker,
  MemoryExtractionError,
  resolveMemoryReranker,
  splitForExtraction,
} from '../src/memory/index.js';
import type { ModelProvider } from '../src/spi/model-provider.js';
import type { Reranker } from '../src/spi/reranker.js';

/** Answers each extraction with `reply(prompt)`, keeping the prompts. */
function model(reply: (prompt: string, call: number) => string) {
  const prompts: string[] = [];
  const provider: ModelProvider = {
    runTurn: async ({ messages }) => {
      const prompt = String(messages[0]!.content);
      prompts.push(prompt);
      return {
        text: reply(prompt, prompts.length),
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  return { provider, prompts };
}
const facts = (...contents: string[]) =>
  JSON.stringify({ facts: contents.map((content) => ({ kind: 'world', content })) });
const contentOf = (prompt: string) =>
  prompt.split('Content to retain:\n')[1]!.split('\n\nYour previous')[0]!;

describe('memory extraction', () => {
  it('asks again when the reply is not JSON, saying what is wrong', async () => {
    const { provider, prompts } = model((_p, call) => (call === 1 ? 'Sure! Here…' : facts('ok')));
    const memory = createMemoryService({ modelProvider: provider });
    expect((await memory.retain({ bankId: 'b', content: 'User: hi' })).unitsCreated).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Your previous reply could not be read');
  });

  it('fails instead of storing the transcript, and leaves the old version of the document', async () => {
    let broken = false;
    const { provider } = model(() => (broken ? '{"nope": 1}' : facts('Ada likes tea')));
    const memory = createMemoryService({ modelProvider: provider });
    const retain = (idempotencyKey: string) =>
      memory.retain({
        bankId: 'b',
        documentId: 'd',
        idempotencyKey,
        content: 'User: hello there',
      });
    await retain('v1');
    broken = true;
    await expect(retain('v2')).rejects.toThrow(MemoryExtractionError);
    const { items } = await memory.listUnits({ bankId: 'b' });
    expect(items.map((unit) => unit.content)).toEqual(['Ada likes tea']);
    // Not marked as done: a retry extracts it.
    broken = false;
    expect((await retain('v2')).unitsCreated).toBe(1);
  });

  it('an in-process job tries a failed extraction again, then reports it', async () => {
    let failures = 1;
    const { provider } = model(() => (failures-- > 0 ? 'nope' : facts('Ada likes tea')));
    const memory = createMemoryService({ modelProvider: provider });
    const onError = vi.fn();
    memory.setDispatcher(new InProcessMemoryDispatcher(memory, { onError, retryDelaysMs: [1, 1] }));
    failures = 2; // both attempts of the first run
    await memory.retain({ bankId: 'b', content: 'hi', consolidate: false });
    await memory.flush();
    expect((await memory.listUnits({ bankId: 'b' })).total).toBe(1);
    failures = 99;
    await memory.retain({ bankId: 'c', content: 'hi', consolidate: false });
    await memory.flush();
    expect(onError).toHaveBeenCalledOnce();
  });

  it('reads a long text in parts, each with the end of the one before as context', async () => {
    const lines = Array.from({ length: 60 }, (_, n) => `Speaker: statement number ${n}.`);
    const { provider, prompts } = model((prompt) => {
      const own = contentOf(prompt).split('\n').filter(Boolean);
      return JSON.stringify({
        facts: [
          { kind: 'world', content: own[0], entities: ['Speaker'] },
          { kind: 'world', content: own.at(-1), entities: ['Speaker'] },
          { kind: 'world', content: 'Said in every part' },
        ],
        links: [{ fromIndex: 0, toIndex: 2, type: 'supports' }],
      });
    });
    const memory = createMemoryService({ modelProvider: provider, retainChunkSize: 600 });
    const result = await memory.retain({ bankId: 'b', content: lines.join('\n') });
    expect(prompts.length).toBeGreaterThan(2);
    // Every line is in exactly one part.
    expect(prompts.map(contentOf).join('\n')).toBe(lines.join('\n'));
    const second = prompts.find((prompt) => prompt.includes('What came right before'))!;
    const context = second.split('do NOT extract facts from it):\n')[1]!.split('\n\nContent')[0]!;
    expect(lines.join('\n')).toContain(`${context}\n${contentOf(second)}`);
    // The repeated fact is kept once, and links point at the right facts.
    expect(result.unitsCreated).toBe(prompts.length * 2 + 1);
    expect(await memory.listEntities('b')).toHaveLength(1);
  });

  it('cuts a part in two when its replies stay unreadable (an answer cut off)', async () => {
    const text = Array.from({ length: 80 }, (_, n) => `Line ${n} of the meeting notes.`).join('\n');
    const { provider } = model((prompt) =>
      contentOf(prompt).length > 1450
        ? '{"facts": [{"kind"'
        : facts(contentOf(prompt).slice(0, 20)),
    );
    const memory = createMemoryService({ modelProvider: provider });
    expect((await memory.retain({ bankId: 'b', content: text })).unitsCreated).toBe(2);
  });

  it('splits at the best break and never loses text', () => {
    expect(splitForExtraction('short', 100)).toEqual(['short']);
    expect(splitForExtraction(`${'a'.repeat(60)}\n\n${'b'.repeat(60)}`, 100)).toEqual([
      'a'.repeat(60),
      'b'.repeat(60),
    ]);
    const solid = 'x'.repeat(250);
    expect(splitForExtraction(solid, 100).join('')).toBe(solid);
  });

  it('passes the preceding text as context only', async () => {
    const { provider, prompts } = model(() => facts('The blue one was chosen'));
    const memory = createMemoryService({ modelProvider: provider });
    await memory.retain({
      bankId: 'b',
      precedingText: 'Assistant: the blue one or the red one?',
      content: 'User: the first',
    });
    expect(contentOf(prompts[0]!)).toBe('User: the first');
    expect(prompts[0]).toContain('the blue one or the red one?');
  });
});

describe('memory reranking', () => {
  const embedder = {
    embed: async (texts: string[]) =>
      texts.map((t) => (/launch|go live/i.test(t) ? [1, 0] : [0, 1])),
  };
  const keep: Reranker = { rerank: async (_query, passages) => passages };

  it('with a reranker, follows the entities of the closest facts', async () => {
    const { provider } = model(() =>
      JSON.stringify({
        facts: [
          { kind: 'world', content: 'The launch is in May', entities: ['Atlas'] },
          { kind: 'world', content: 'The provider was not certified', entities: ['Atlas'] },
        ],
      }),
    );
    const found = async (reranker?: Reranker) => {
      const memory = createMemoryService({
        modelProvider: provider,
        embeddings: embedder,
        ...(reranker ? { reranker } : {}),
      });
      await memory.retain({ bankId: 'b', content: 'x' });
      const { hits } = await memory.recall({ bankId: 'b', query: 'when do we go live?' });
      return hits.map((hit) => hit.content);
    };
    expect(await found()).toEqual(['The launch is in May']);
    expect(await found(keep)).toEqual(['The launch is in May', 'The provider was not certified']);
  });

  it('without a vector index, the graph still reaches facts older than the scan window', async () => {
    const { provider } = model(() =>
      JSON.stringify({ facts: [{ kind: 'world', content: 'Zoe signed it', entities: ['Zoe'] }] }),
    );
    const memory = createMemoryService({ modelProvider: provider });
    await memory.retain({ bankId: 'b', content: 'x', occurredAt: '2020-01-01' });
    for (let n = 0; n < 500; n++) {
      await memory.remember({ bankId: 'b', key: `k${n}`, content: `Note ${n}` });
    }
    const { hits } = await memory.recall({ bankId: 'b', query: 'what about Zoe?' });
    expect(hits.map((hit) => hit.content)).toEqual(['Zoe signed it']);
  });

  it('keeps a reranker of yours that has a `provider` of its own', async () => {
    const own = { ...keep, provider: 'cohere' };
    expect(await resolveMemoryReranker(own)).toBe(own);
  });

  it('mixes the reranker order with the fusion order', async () => {
    const fused: string[] = [];
    const memory = createMemoryService({
      reranker: {
        rerank: async (_query, passages) => {
          fused.push(...passages.map((passage) => passage.text));
          return [...passages].reverse();
        },
      },
    });
    for (const [key, content] of [
      ['a', 'tea tea house rules'],
      ['b', 'tea'],
      ['c', 'house'],
    ]) {
      await memory.remember({ bankId: 'b', key: key!, content: content! });
    }
    const { hits } = await memory.recall({ bankId: 'b', query: 'tea house rules' });
    expect(hits).toHaveLength(3);
    // First in one order and last in the other beats second in both.
    expect(hits[2]?.content).toBe(fused[1]);
  });

  it("'local' scores query and passage together, and says what it needs", async () => {
    const loader = async () => ({
      AutoTokenizer: {
        from_pretrained: async () => (texts: string[], options: { text_pair: string[] }) =>
          texts.map((text, index) => [text, options.text_pair[index]]),
      },
      AutoModelForSequenceClassification: {
        from_pretrained: async () => async (pairs: unknown) => ({
          logits: {
            tolist: () =>
              (pairs as string[][]).map(([query, text]) => [text!.includes(query!) ? 5 : -5]),
          },
        }),
      },
    });
    const reranker = await resolveMemoryReranker('local', { loader, musl: false });
    const passage = (id: string, text: string) => ({ id, text, score: 0 });
    const out = await reranker!.rerank('tea', [passage('1', 'milk'), passage('2', 'tea')], {
      topK: 1,
    });
    expect(out).toEqual([{ id: '2', text: 'tea', score: 5 }]);
    expect(await localReranker({}, loader).rerank('tea', [])).toEqual([]);
    const missing = async () => {
      throw new Error('not installed');
    };
    await expect(resolveMemoryReranker('local', { loader: missing, musl: false })).rejects.toThrow(
      /@huggingface\/transformers/,
    );
    await expect(resolveMemoryReranker('local', { loader, musl: true })).rejects.toThrow(/Alpine/);
  });
});
