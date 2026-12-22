import { describe, expect, it } from 'vitest';
import type {
  AgentLoopDeps,
  AgentLoopHooks,
  ModelProvider,
  ModelTurnArgs,
  ModelTurnResult,
} from '../src/index.js';
import {
  DefaultRolesPolicy,
  runAgentLoop,
  SlidingWindowHistory,
  ToolRegistry,
} from '../src/index.js';
import { InMemoryMemoryStore } from '../src/memory/in-memory-store.js';
import { MemoryService } from '../src/memory/memory-service.js';
import type { MemoryUnit } from '../src/memory/types.js';
import { InMemoryAgentStore, InMemoryTokenStreamSink } from '../src/testing/index.js';
import type { AgentStructuredMemoryConfig } from '../src/types.js';

const ACTOR = { id: 'u1', roles: ['ADMIN'] };

class EchoModel implements ModelProvider {
  readonly systems: string[] = [];
  async runTurn(args: ModelTurnArgs): Promise<ModelTurnResult> {
    this.systems.push(args.system);
    const text = 'A tese terá quatro capítulos, segundo o grupo.';
    await args.sink.write({ t: 'text', v: text });
    return { text, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
  }
}

function unit(
  id: string,
  content: string,
  scopeTags: string[],
): Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'> {
  return {
    id,
    bankId: 'g1',
    tenantId: null,
    kind: 'world',
    key: null,
    content,
    context: null,
    scopeTags,
    sourceType: 'meeting',
    sourceId: null,
    documentId: null,
    actorRef: null,
    occurredAt: '2026-11-01T00:00:00.000Z',
    observedAt: '2026-11-01T00:00:00.000Z',
    validFrom: '2026-11-01T00:00:00.000Z',
    validUntil: null,
    supersededBy: null,
    confidence: 1,
    pinned: false,
    embedding: null,
    embeddingModel: null,
  };
}

async function turn(service: MemoryService, config: AgentStructuredMemoryConfig, text: string) {
  const store = new InMemoryAgentStore();
  const sink = new InMemoryTokenStreamSink();
  const thread = await store.createThread({ actor: ACTOR, persona: 'default' });
  const model = new EchoModel();
  const deps: AgentLoopDeps = {
    model,
    store,
    registry: new ToolRegistry(),
    rolesPolicy: new DefaultRolesPolicy(),
    modelId: 'fake-1',
    day: '2026-12-08',
    systemPrompt: 'Você é o assistente do grupo.',
    structuredMemory: { service, config },
  };
  const hooks: AgentLoopHooks = {
    runId: 'run-1',
    openSink: () => sink.open('run-1'),
    awaitApproval: async () => ({ approved: true }),
    step: (_name, fn) => fn(),
  };
  const result = await runAgentLoop(
    deps,
    { threadId: thread.id, actor: ACTOR, userText: text },
    hooks,
  );
  return { model, result, threadId: thread.id };
}

/** `count` turns of one conversation; turn n says "user statement n". */
async function conversation(service: MemoryService, count: number, extra: Partial<AgentLoopDeps>) {
  const store = new InMemoryAgentStore();
  const sink = new InMemoryTokenStreamSink();
  const thread = await store.createThread({ actor: ACTOR, persona: 'default' });
  for (let n = 0; n < count; n++) {
    const runId = `run-${n}`;
    const text = `assistant answer ${n}.`;
    await runAgentLoop(
      {
        model: {
          runTurn: async () => ({
            text,
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        store,
        registry: new ToolRegistry(),
        rolesPolicy: new DefaultRolesPolicy(),
        modelId: 'fake-1',
        day: '2026-12-08',
        systemPrompt: 'x',
        structuredMemory: {
          service,
          config: { resolveBank: () => ({ bankId: 'long' }), autoRetain: 'after_turn' },
        },
        ...extra,
      },
      { threadId: thread.id, actor: ACTOR, userText: `user statement ${n}.` },
      {
        runId,
        openSink: () => sink.open(runId),
        awaitApproval: async () => ({ approved: true }),
        step: (_name, fn) => fn(),
      },
    );
  }
  return thread.id;
}

async function seeded() {
  const store = new InMemoryMemoryStore();
  await store.upsertBank({ id: 'g1', name: 'Grupo' });
  await store.insertUnits([
    unit('aberto', 'Decidimos que a tese terá quatro capítulos', ['channel:geral']),
    unit('dm', 'Na DM: a tese terá cinco capítulos, segredo', ['channel:dm-1']),
  ]);
  return { store, service: new MemoryService({ store }) };
}

const scoped: AgentStructuredMemoryConfig = {
  // Writes are private to the person; reads see #geral and the person's own memories.
  resolveBank: () => ({
    bankId: 'g1',
    scopeTags: ['user:u1'],
    scopeFilter: { allowedTags: ['channel:geral', 'user:u1'] },
  }),
  autoRetain: 'after_turn',
};

describe('agent loop with structured memory', () => {
  it('recalls into the prompt only what the scope filter allows', async () => {
    const { service } = await seeded();
    const { model } = await turn(service, scoped, 'quantos capítulos a tese terá?');
    const system = model.systems[0] ?? '';
    expect(system).toContain('quatro capítulos');
    expect(system).not.toContain('segredo');
  });

  it('a resolveBank with no tags and no filter does not recall tagged units', async () => {
    const { service } = await seeded();
    const { model } = await turn(
      service,
      { resolveBank: () => ({ bankId: 'g1' }), autoRetain: 'manual' },
      'quantos capítulos a tese terá?',
    );
    expect(model.systems[0]).not.toContain('capítulos');
  });

  it('retains the turn under the write tags (document = the thread)', async () => {
    const { store, service } = await seeded();
    const { threadId } = await turn(service, scoped, 'lembra que a banca é em março');
    const written = await store.listUnits({
      bankId: 'g1',
      scopeFilter: { allowedTags: ['user:u1'], strictTagsOnly: true },
      documentId: `thread:${threadId}`,
    });
    expect(written.items.length).toBeGreaterThan(0);
    expect(written.items.every((u) => u.scopeTags.join() === 'user:u1')).toBe(true);
  });

  it('a recall that fails does not take the turn down', async () => {
    const { store, service } = await seeded();
    store.entityMentions = async () => {
      throw new Error('database hiccup');
    };
    const { result, model } = await turn(service, scoped, 'quantos capítulos?');
    expect(result.text).toContain('quatro capítulos');
    expect(model.systems[0]).not.toContain('Decidimos');
  });

  it('resolveBank returning null skips recall and retain (fail-closed)', async () => {
    const { store, service } = await seeded();
    const { model } = await turn(
      service,
      { resolveBank: () => null, autoRetain: 'after_turn' },
      'quantos capítulos a tese terá?',
    );
    expect(model.systems[0]).not.toContain('quatro capítulos');
    const all = await store.listUnits({ bankId: 'g1', limit: 50 });
    // Only the two seeded units: nothing was retained.
    expect(all.total).toBe(2);
  });

  it('beforeRetain can redact what is retained, and the bank gets its mission', async () => {
    const { store, service } = await seeded();
    const seen: string[] = [];
    const { threadId } = await turn(
      service,
      {
        resolveBank: () => ({
          bankId: 'novo',
          scopeTags: ['user:u1'],
          bank: { name: 'Banco novo', mission: 'Nunca guarde CPF' },
        }),
        autoRetain: 'after_turn',
        beforeRetain: ({ content, scope }) => {
          seen.push(scope.bankId);
          return content.replace(/\d{3}\.\d{3}\.\d{3}-\d{2}/g, '[CPF]');
        },
      },
      'meu CPF é 123.456.789-00 e a banca é em março',
    );
    expect(seen).toEqual(['novo']);
    expect((await store.getBank('novo'))?.mission).toBe('Nunca guarde CPF');
    const written = await store.listUnits({ bankId: 'novo', documentId: `thread:${threadId}` });
    expect(written.items.length).toBeGreaterThan(0);
    expect(written.items.map((u) => u.content).join(' ')).not.toContain('123.456.789-00');
  });

  it('beforeRetain returning null skips the retain', async () => {
    const { store, service } = await seeded();
    await turn(service, { ...scoped, beforeRetain: () => null }, 'lembra que a banca é em março');
    expect((await store.listUnits({ bankId: 'g1', limit: 50 })).total).toBe(2);
  });

  it.each([
    ['whole history', {}],
    ['a bounded history window', { historyWindow: new SlidingWindowHistory({ maxMessages: 6 }) }],
  ])('a long conversation keeps its oldest facts, once each (%s)', async (_name, extra) => {
    const service = new MemoryService({ store: new InMemoryMemoryStore() });
    const threadId = await conversation(service, 25, extra);
    const { items } = await service.listUnits({ bankId: 'long', limit: 500 });
    const statements = items.map((u) => u.content).filter((c) => c.includes('user statement'));
    expect(new Set(statements).size).toBe(25);
    expect(statements).toHaveLength(25);
    expect(new Set(items.map((u) => u.documentId))).toEqual(
      new Set([`thread:${threadId}`, `thread:${threadId}#part-2`, `thread:${threadId}#part-3`]),
    );
    expect(await service.forget({ bankId: 'long', documentId: `thread:${threadId}` })).toBe(
      items.length,
    );
  });

  it('autoRecall as a function decides per turn, and may choose to rerank', async () => {
    const service = new MemoryService({ store: new InMemoryMemoryStore() });
    await service.remember({ bankId: 'flags', key: 'k', content: 'The launch is in May' });
    const recall = vi.spyOn(service, 'recall');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ask = async (autoRecall: NonNullable<AgentStructuredMemoryConfig['autoRecall']>) => {
      recall.mockClear();
      await turn(
        service,
        { resolveBank: () => ({ bankId: 'flags' }), autoRecall, autoRetain: 'manual' },
        'When is the launch?',
      );
      return recall.mock.calls[0]?.[0];
    };
    const decide = vi.fn(async () => false);
    expect(await ask(decide)).toBeUndefined();
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ actor: ACTOR }));
    expect(await ask(() => true)).toMatchObject({ budget: 'low', limit: 8 });
    expect(await ask(() => ({ rerank: true, limit: 3 }))).toMatchObject({ rerank: true, limit: 3 });
    expect(warn).not.toHaveBeenCalled();
    const broken = () => {
      throw new Error('flags down');
    };
    expect(await ask(broken)).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });

  it('a later part of a conversation is read with the messages before it, also reviewed', async () => {
    const service = new MemoryService({ store: new InMemoryMemoryStore() });
    const retained: Array<{ content: string; precedingText?: string }> = [];
    const retain = service.retain.bind(service);
    service.retain = async (input) => {
      retained.push(input);
      return retain(input);
    };
    await conversation(service, 11, {
      structuredMemory: {
        service,
        config: {
          resolveBank: () => ({ bankId: 'long' }),
          autoRetain: 'after_turn',
          beforeRetain: ({ content }) => content.replaceAll('statement', '[redacted]'),
        },
      },
    });
    const last = retained.at(-1)!;
    expect(last.content).toContain('user [redacted] 10.');
    expect(last.precedingText).toContain('user [redacted] 9.');
    expect(last.precedingText).not.toContain('user [redacted] 7.');
    expect(retained[0]!.precedingText).toBeUndefined();
  });
});
