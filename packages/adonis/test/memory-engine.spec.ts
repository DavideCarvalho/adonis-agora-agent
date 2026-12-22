import { describe, expect, it, vi } from 'vitest';
import {
  createGovernanceMemoryHandlers,
  createMemoryService,
  InMemoryMemoryStore,
  InProcessMemoryDispatcher,
  type MemoryJobDispatcher,
  MemoryScopeError,
  MemoryService,
  type MemoryUsageEvent,
} from '../src/memory/index.js';
import type { EmbeddingProvider } from '../src/spi/embedding-provider.js';
import type { ModelProvider, ModelTurnArgs, ModelTurnResult } from '../src/spi/model-provider.js';
import type { Reranker } from '../src/spi/reranker.js';
import type { AiToolCtx } from '../src/spi/tool.js';

/** Deterministic bag-of-keywords embedder so semantic similarity tests need no network. */
function makeKeywordEmbedder(vocab: string[]): EmbeddingProvider {
  const encode = (texts: string[]) =>
    texts.map((text) => {
      const lower = text.toLowerCase();
      return vocab.map((word) => (lower.includes(word) ? 1 : 0));
    });
  return {
    async embed(texts: string[]) {
      return encode(texts);
    },
    async embedWithUsage(texts: string[]) {
      return {
        vectors: encode(texts),
        usage: {
          inputTokens: texts.reduce((sum, t) => sum + Math.max(1, Math.ceil(t.length / 4)), 0),
          modelId: 'test-embed-v1',
        },
      };
    },
  };
}

function makeFakeModel(responder: (args: ModelTurnArgs) => string): ModelProvider {
  return {
    async runTurn(args: ModelTurnArgs): Promise<ModelTurnResult> {
      const text = responder(args);
      return {
        text,
        toolCalls: [],
        usage: { inputTokens: 120, outputTokens: 60 },
        modelId: args.model ?? 'test-model',
        costUsd: 0.001,
      };
    },
  };
}

function makeToolCtx(overrides: Partial<AiToolCtx> = {}): AiToolCtx {
  return {
    actor: { id: 'user-1', tenantRef: 'tenant-a' },
    threadId: 'thread-1',
    runId: 'run-1',
    requestId: 'req-1',
    async emitUi() {
      return { id: 'ui-1' };
    },
    ...overrides,
  };
}

describe('structured memory engine (Hindsight-style)', () => {
  it('retains facts, entities, and links with documentId upsert and idempotency', async () => {
    const usageEvents: MemoryUsageEvent[] = [];
    const embedder = makeKeywordEmbedder([
      'abnt',
      'citacao',
      'orientador',
      'cronograma',
      'metodologia',
    ]);
    let callCount = 0;
    const model = makeFakeModel(() => {
      callCount++;
      if (callCount === 1) {
        return JSON.stringify({
          facts: [
            {
              kind: 'world',
              content: 'O grupo adotou ABNT NBR 10520 para citacoes da dissertacao.',
              context: 'Reuniao semanal',
              occurredAt: '2026-12-01T14:00:00.000Z',
              confidence: 0.95,
              entities: ['Prof. Ana', 'Dissertacao'],
            },
            {
              kind: 'experience',
              content: 'Prof. Ana revisou o cronograma da metodologia qualitativa.',
              context: 'Reuniao semanal',
              occurredAt: '2026-12-01T14:30:00.000Z',
              confidence: 0.9,
              entities: ['Prof. Ana'],
            },
          ],
          entities: [
            { name: 'Prof. Ana', type: 'person', aliases: ['Ana Silva'] },
            { name: 'Dissertacao', type: 'project', aliases: [] },
          ],
          links: [{ fromIndex: 0, toIndex: 1, type: 'temporal', weight: 0.8 }],
        });
      }
      return JSON.stringify({
        facts: [
          {
            kind: 'world',
            content: 'O grupo atualizou o cronograma final da metodologia para janeiro.',
            context: 'Reuniao atualizada',
            occurredAt: '2026-12-02T10:00:00.000Z',
            confidence: 0.92,
            entities: ['Prof. Ana'],
          },
        ],
        entities: [{ name: 'Prof. Ana', type: 'person', aliases: [] }],
        links: [],
      });
    });

    const memory = new MemoryService({
      store: new InMemoryMemoryStore(),
      embedder,
      modelProvider: model,
      extractionModel: 'extract-mini',
      onUsage: (ev) => {
        usageEvents.push(ev);
      },
    });

    const first = await memory.retain({
      bankId: 'group:1',
      tenantId: 'tenant-a',
      documentId: 'meeting:10',
      idempotencyKey: 'meeting:10:v1',
      content: 'Discutimos ABNT e cronograma com Prof. Ana.',
      source: { type: 'meeting', id: '10', label: 'Reuniao #10' },
      actorRef: 'user-1',
    });

    expect(first.queued).toBe(false);
    expect(first.unitsCreated).toBe(2);
    expect(first.entitiesTouched).toBe(2);
    expect(first.linksCreated).toBeGreaterThanOrEqual(2); // 1 explicit temporal + 1 entity co-mention
    expect(usageEvents.some((e) => e.feature === 'memory_retain')).toBe(true);
    expect(usageEvents.some((e) => e.feature === 'memory_embed')).toBe(true);

    // Same idempotencyKey skips duplicate extraction
    const dup = await memory.retain({
      bankId: 'group:1',
      tenantId: 'tenant-a',
      documentId: 'meeting:10',
      idempotencyKey: 'meeting:10:v1',
      content: 'Discutimos ABNT e cronograma com Prof. Ana.',
    });
    expect(dup.skipped).toBe(true);
    expect(callCount).toBe(1);

    // Re-retaining the SAME documentId with a new snapshot replaces old units cleanly
    const updated = await memory.retain({
      bankId: 'group:1',
      tenantId: 'tenant-a',
      documentId: 'meeting:10',
      content: 'Atualizacao do cronograma para janeiro.',
    });
    expect(updated.unitsCreated).toBe(1);

    const listed = await memory.listUnits({ bankId: 'group:1', tenantId: 'tenant-a' });
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.content).toContain('janeiro');
  });

  it('performs 4-way hybrid recall with entity graph hops, temporal range, reranker, and fail-closed scope isolation', async () => {
    const store = new InMemoryMemoryStore();
    const embedder = makeKeywordEmbedder(['kafka', 'fila', 'redis', 'latencia', 'secreto']);
    const reranker: Reranker = {
      async rerank(_query, passages, opts) {
        return [...passages]
          .reverse()
          .slice(0, opts?.topK ?? passages.length)
          .map((p, idx) => ({ ...p, score: 1 - idx * 0.1 }));
      },
    };
    const now = new Date('2026-12-07T12:00:00.000Z');
    const memory = new MemoryService({
      store,
      embedder,
      reranker,
      now: () => now,
    });

    await memory.ensureBank({ id: 'group:arch', tenantId: 'tenant-a', name: 'Arquitetura' });

    // Seed 3 units:
    // u1 mentions entity "Kafka" (linked to u2 via causal link)
    // u2 does NOT mention "Kafka" lexically, but is 1-hop linked from u1!
    // u3 is tagged with private scopeTag `channel:privado` — must NEVER leak without allowedTags
    const [u1, u2, u3] = await store.insertUnits([
      {
        id: 'u1',
        bankId: 'group:arch',
        tenantId: 'tenant-a',
        kind: 'world',
        key: null,
        content: 'Adotamos Kafka para ingestao de eventos em tempo real.',
        context: null,
        scopeTags: [],
        sourceType: 'manual',
        sourceId: null,
        documentId: null,
        actorRef: null,
        occurredAt: '2026-12-05T10:00:00.000Z',
        observedAt: '2026-12-05T10:00:00.000Z',
        validFrom: '2026-12-05T10:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 0.95,
        pinned: false,
        embedding: [1, 1, 0, 0, 0],
        embeddingModel: null,
      },
      {
        id: 'u2',
        bankId: 'group:arch',
        tenantId: 'tenant-a',
        kind: 'experience',
        key: null,
        content: 'A latencia caiu 40% apos ajustar os consumidores.',
        context: null,
        scopeTags: [],
        sourceType: 'manual',
        sourceId: null,
        documentId: null,
        actorRef: null,
        occurredAt: '2026-12-06T10:00:00.000Z',
        observedAt: '2026-12-06T10:00:00.000Z',
        validFrom: '2026-12-06T10:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 0.9,
        pinned: false,
        embedding: [0, 0, 0, 1, 0],
        embeddingModel: null,
      },
      {
        id: 'u3',
        bankId: 'group:arch',
        tenantId: 'tenant-a',
        kind: 'world',
        key: null,
        content: 'Kafka secreto da diretoria com chave interna.',
        context: null,
        scopeTags: ['channel:privado'],
        sourceType: 'manual',
        sourceId: null,
        documentId: null,
        actorRef: null,
        occurredAt: '2026-12-06T12:00:00.000Z',
        observedAt: '2026-12-06T12:00:00.000Z',
        validFrom: '2026-12-06T12:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 1,
        pinned: false,
        embedding: [1, 0, 0, 0, 1],
        embeddingModel: null,
      },
    ]);

    const [kafkaEntity] = await store.upsertEntities('group:arch', 'tenant-a', [
      { canonicalName: 'Kafka', entityType: 'artifact', seenAt: '2026-12-05T10:00:00.000Z' },
    ]);
    await store.linkUnitEntities('group:arch', [{ unitId: u1!.id, entityId: kafkaEntity!.id }]);
    await store.insertLinks([
      {
        id: 'link-1',
        bankId: 'group:arch',
        fromUnitId: u1!.id,
        toUnitId: u2!.id,
        linkType: 'causal',
        weight: 0.9,
      },
    ]);

    // Recall WITHOUT allowedTags for `channel:privado`: u3 MUST be filtered out before ranking!
    const res = await memory.recall({
      bankId: 'group:arch',
      tenantId: 'tenant-a',
      query: 'o que aconteceu com Kafka semana passada?',
      budget: 'mid',
      scopeFilter: { allowedTags: ['channel:geral'] },
    });

    expect(res.inferredTimeRange).not.toBeNull();
    expect(res.matchedEntities.map((e) => e.canonicalName)).toEqual(['Kafka']);
    const hitIds = res.hits.map((h) => h.id);
    expect(hitIds).toContain(u1!.id);
    expect(hitIds).toContain(u2!.id); // surfaced via 1-hop causal graph link from Kafka!
    expect(hitIds).not.toContain(u3!.id); // fail-closed scope isolation!
    expect(res.hits.some((h) => h.scores.graph > 0)).toBe(true);
    expect(res.hits.some((h) => h.scores.rerank !== undefined)).toBe(true);

    // Recall WITH `channel:privado` allowed sees u3
    const privRes = await memory.recall({
      bankId: 'group:arch',
      tenantId: 'tenant-a',
      query: 'Kafka secreto',
      budget: 'low',
      scopeFilter: { allowedTags: ['channel:privado'] },
    });
    expect(privRes.hits.map((h) => h.id)).toContain(u3!.id);

    // Missing bankId throws MemoryScopeError
    await expect(memory.recall({ bankId: '   ', query: 'x' })).rejects.toThrow(MemoryScopeError);
  });

  it('consolidates contradictions (supersedes), updates entity summaries, builds mental models, and reflects with citations', async () => {
    const store = new InMemoryMemoryStore();
    const model = makeFakeModel((args) => {
      if (args.system.includes('consolidation engine')) {
        const parsed = JSON.parse(args.messages[0]?.content as string) as {
          units: Array<{ id: string }>;
          entities: Array<{ id: string }>;
        };
        const olderId = parsed.units.find((u) => u.id === 'old-deadline')?.id;
        const newerId = parsed.units.find((u) => u.id === 'new-deadline')?.id;
        const entityId = parsed.entities[0]?.id;
        return JSON.stringify({
          supersedes:
            olderId && newerId
              ? [{ olderUnitId: olderId, newerUnitId: newerId, reason: 'Deadline moved' }]
              : [],
          entitySummaries: entityId
            ? [{ entityId, summary: 'TCC sobre IA na educacao com entrega em marco.' }]
            : [],
          mentalModels: [
            {
              key: 'cronograma-tcc',
              title: 'Cronograma atual do TCC',
              content: 'A entrega oficial do TCC foi reagendada para 20 de marco.',
              confidence: 0.92,
              sourceUnitIds: newerId ? [newerId] : [],
            },
          ],
        });
      }
      return 'A entrega do TCC foi movida para 20 de marco [1].';
    });

    const memory = new MemoryService({
      store,
      modelProvider: model,
      reflectionModel: 'reflect-pro',
    });

    await memory.ensureBank({
      id: 'proj:tcc',
      tenantId: 't1',
      name: 'Projeto TCC',
      mission: 'Acompanhar prazos e metodologia do TCC',
      disposition: { skepticism: 4, literalism: 5, empathy: 3 },
    });

    await store.insertUnits([
      {
        id: 'old-deadline',
        bankId: 'proj:tcc',
        tenantId: 't1',
        kind: 'world',
        key: null,
        content: 'A entrega do TCC esta marcada para 10 de fevereiro.',
        context: null,
        scopeTags: [],
        sourceType: 'manual',
        sourceId: null,
        documentId: null,
        actorRef: null,
        occurredAt: '2026-11-01T10:00:00.000Z',
        observedAt: '2026-11-01T10:00:00.000Z',
        validFrom: '2026-11-01T10:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 0.9,
        pinned: false,
        embedding: null,
        embeddingModel: null,
      },
      {
        id: 'new-deadline',
        bankId: 'proj:tcc',
        tenantId: 't1',
        kind: 'world',
        key: null,
        content: 'A entrega do TCC foi adiada para 20 de marco.',
        context: null,
        scopeTags: [],
        sourceType: 'manual',
        sourceId: null,
        documentId: null,
        actorRef: null,
        occurredAt: '2026-12-01T10:00:00.000Z',
        observedAt: '2026-12-01T10:00:00.000Z',
        validFrom: '2026-12-01T10:00:00.000Z',
        validUntil: null,
        supersededBy: null,
        confidence: 0.95,
        pinned: false,
        embedding: null,
        embeddingModel: null,
      },
    ]);
    const [tcc] = await store.upsertEntities('proj:tcc', 't1', [
      { canonicalName: 'TCC', entityType: 'project', seenAt: '2026-12-01T10:00:00.000Z' },
    ]);
    await store.linkUnitEntities('proj:tcc', [{ unitId: 'new-deadline', entityId: tcc!.id }]);

    const consolidated = await memory.consolidate({ bankId: 'proj:tcc', tenantId: 't1' });
    expect(consolidated.supersededCount).toBe(1);
    expect(consolidated.entitiesUpdated).toBe(1);
    expect(consolidated.mentalModelsUpdated).toBe(1);

    // Active units now exclude the superseded February deadline
    const active = await memory.listUnits({ bankId: 'proj:tcc', tenantId: 't1' });
    expect(active.items.map((u) => u.id)).toEqual(['new-deadline']);

    // Reflect synthesizes grounded answer with citations
    const reflection = await memory.reflect({
      bankId: 'proj:tcc',
      tenantId: 't1',
      query: 'Quando e a entrega do TCC?',
    });
    expect(reflection.answer).toContain('20 de marco');
    expect(reflection.citations.length).toBeGreaterThanOrEqual(1);
  });

  it('supports configurable dispatchers: in-process debounced coalescing AND custom queue dispatcher (no durable required)', async () => {
    // 1. InProcessMemoryDispatcher coalesces rapid updates for the same documentId
    const inProcessService = createMemoryService({ store: 'memory' });
    const inProcessDispatcher = new InProcessMemoryDispatcher(inProcessService);
    inProcessService.setDispatcher(inProcessDispatcher);

    const r1 = await inProcessService.retain({
      bankId: 'bank:debounce',
      documentId: 'thread:42',
      content: 'Primeira versao da conversa sobre banco de dados.',
      debounceMs: 10_000,
      consolidate: false,
    });
    const r2 = await inProcessService.retain({
      bankId: 'bank:debounce',
      documentId: 'thread:42',
      content: 'Segunda versao atualizada com decisao final de PostgreSQL.',
      debounceMs: 10_000,
      consolidate: false,
    });

    expect(r1.queued).toBe(true);
    expect(r2.queued).toBe(true);
    expect(inProcessDispatcher.pendingCount).toBe(1); // coalesced into ONE pending timer!

    await inProcessDispatcher.flush();
    const units = await inProcessService.listUnits({ bankId: 'bank:debounce' });
    expect(units.total).toBe(1);
    expect(units.items[0]?.content).toContain('PostgreSQL');

    // 2. Custom MemoryJobDispatcher (e.g. BullMQ / @adonisjs/queue / SQS)
    const enqueueRetain = vi.fn(async () => ({ runId: 'bullmq-job-1' }));
    const enqueueConsolidate = vi.fn(async () => ({ runId: 'bullmq-job-2' }));
    const customDispatcher: MemoryJobDispatcher = { enqueueRetain, enqueueConsolidate };
    const customService = createMemoryService({
      store: 'memory',
      dispatcher: customDispatcher,
    });

    const queuedRetain = await customService.retain({
      bankId: 'bank:custom',
      documentId: 'thread:99',
      content: 'Mensagem enfileirada no BullMQ.',
      debounceMs: 5000,
    });
    expect(queuedRetain.queued).toBe(true);
    expect(queuedRetain.runId).toBe('bullmq-job-1');
    expect(enqueueRetain).toHaveBeenCalledTimes(1);

    const queuedConsolidate = await customService.consolidate({
      bankId: 'bank:custom',
      async: true,
    });
    expect(queuedConsolidate.queued).toBe(true);
    expect(queuedConsolidate.runId).toBe('bullmq-job-2');
    expect(enqueueConsolidate).toHaveBeenCalledTimes(1);
  });

  it('bridges into legacy MemoryProvider via asProvider() and exposes fail-closed memory tools', async () => {
    const memory = createMemoryService({ store: 'memory' });
    const provider = memory.asProvider();
    const scopeCtx = { actor: { id: 'u1', tenantRef: 't1' }, threadId: 'thread-1' };

    const written = await provider.write!({
      key: 'tone',
      text: 'Prefere respostas diretas em portugues.',
      scope: 'actor:u1',
      origin: { author: 'agent', actorRef: 'u1' },
      ctx: scopeCtx,
    });
    expect(written.key).toBe('tone');

    const listed = await provider.list({ scopes: ['actor:u1'], ctx: scopeCtx });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.text).toContain('portugues');

    // Wrong scope returns empty (hard isolation)
    const otherScope = await provider.list({ scopes: ['actor:u2'], ctx: scopeCtx });
    expect(otherScope).toHaveLength(0);

    const forgotten = await provider.forget({ id: written.id, ctx: scopeCtx });
    expect(forgotten).toBe(true);

    // Tools fail closed when resolveScope returns null
    const tools = memory.createTools({ resolveScope: () => null });
    expect(tools.map((t) => t.spec.name)).toEqual(['memory__recall', 'memory__reflect']);
    const denied = await tools[0]!.handler.execute({ query: 'anything' }, makeToolCtx());
    expect(denied).toEqual({ error: 'No memory bank is available for this conversation.' });
  });

  it('serves governance handlers cleanly and answers 501 when unconfigured', async () => {
    const disabled = createGovernanceMemoryHandlers(undefined);
    expect((await disabled.listBanks()).status).toBe(501);

    const memory = createMemoryService({ store: 'memory' });
    const handlers = createGovernanceMemoryHandlers(memory);
    await memory.retain({
      bankId: 'group:lab',
      content: 'Reuniao de laboratorio toda terca as 15h.',
      async: false,
    });

    const banksRes = await handlers.listBanks();
    expect(banksRes.status).toBe(200);
    const banksBody = banksRes.body as { banks: Array<{ bank: { id: string } }> };
    expect(banksBody.banks).toHaveLength(1);

    const unitsRes = await handlers.listUnits('group:lab');
    expect(unitsRes.status).toBe(200);
    const unitsBody = unitsRes.body as { items: Array<{ id: string }> };
    expect(unitsBody.items).toHaveLength(1);

    const recallRes = await handlers.recallDebug('group:lab', { query: 'laboratorio' });
    expect(recallRes.status).toBe(200);

    const delRes = await handlers.deleteUnit('group:lab', unitsBody.items[0]!.id);
    expect(delRes.status).toBe(200);

    const purgeRes = await handlers.purgeBank('group:lab');
    expect(purgeRes.status).toBe(200);
  });
});
