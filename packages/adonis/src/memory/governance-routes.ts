import type { MemoryService } from './memory-service.js';
import type {
  MemoryBudget,
  MemoryNetwork,
  RecallableNetwork,
  UpsertMemoryBankInput,
} from './types.js';

export interface GovernanceMemoryHttpResponse {
  status: number;
  body: unknown;
}

const VALID_UNIT_KINDS = new Set<MemoryNetwork>(['world', 'experience', 'observation']);
const VALID_RECALL_KINDS = new Set<RecallableNetwork>([
  'world',
  'experience',
  'observation',
  'mental_model',
]);

function notConfigured(): GovernanceMemoryHttpResponse {
  return {
    status: 501,
    body: { message: 'memoryEngine is not configured' },
  };
}

function parseLimit(raw: unknown, fallback: number, max = 200): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.floor(n));
}

function parseOffset(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function parseBool(raw: unknown): boolean {
  return raw === true || raw === 'true' || raw === '1';
}

/**
 * Pure HTTP handler helpers for `/agent/governance/memory/*`.
 * Mounted by `AgentProvider` behind the exact same `consoleAuthorize` + write-level gate as all
 * other `/agent/governance/*` routes, and directly unit-testable without booting an HTTP server.
 */
export function createGovernanceMemoryHandlers(service: MemoryService | undefined) {
  return {
    async listBanks(
      query: { tenantId?: string | null } = {},
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const banks = await service.listBanks(
        query.tenantId !== undefined ? { tenantId: query.tenantId } : undefined,
      );
      return { status: 200, body: { banks } };
    },

    async upsertBank(rawBody: unknown): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      if (!rawBody || typeof rawBody !== 'object') {
        return { status: 400, body: { message: 'body must be an object with a non-empty id' } };
      }
      const body = rawBody as Record<string, unknown>;
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) {
        return { status: 400, body: { message: 'id must be a non-empty string' } };
      }
      const input: UpsertMemoryBankInput = {
        id,
        ...(typeof body.tenantId === 'string' || body.tenantId === null
          ? { tenantId: body.tenantId }
          : {}),
        ...(typeof body.slug === 'string' ? { slug: body.slug } : {}),
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(body.kind === 'group' ||
        body.kind === 'project' ||
        body.kind === 'user' ||
        body.kind === 'agent' ||
        body.kind === 'custom'
          ? { kind: body.kind }
          : {}),
        ...(typeof body.mission === 'string' || body.mission === null
          ? { mission: body.mission }
          : {}),
        ...(body.disposition && typeof body.disposition === 'object'
          ? {
              disposition: body.disposition as NonNullable<UpsertMemoryBankInput['disposition']>,
            }
          : {}),
      };
      const bank = await service.ensureBank(input);
      return { status: 200, body: { bank } };
    },

    async purgeBank(
      bankId: string,
      tenantId?: string | null,
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const purged = await service.purgeBank(bankId, tenantId);
      if (!purged) return { status: 404, body: { message: 'memory bank not found' } };
      return { status: 200, body: { ok: true, bankId } };
    },

    async listUnits(
      bankId: string,
      query: {
        tenantId?: string | null;
        kind?: unknown;
        includeSuperseded?: unknown;
        q?: unknown;
        limit?: unknown;
        offset?: unknown;
      } = {},
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const kind =
        typeof query.kind === 'string' && VALID_UNIT_KINDS.has(query.kind as MemoryNetwork)
          ? (query.kind as MemoryNetwork)
          : undefined;
      const page = await service.listUnits({
        bankId,
        ...(query.tenantId !== undefined ? { tenantId: query.tenantId } : {}),
        ...(kind !== undefined ? { kind } : {}),
        includeSuperseded: parseBool(query.includeSuperseded),
        ...(typeof query.q === 'string' ? { query: query.q } : {}),
        limit: parseLimit(query.limit, 50),
        offset: parseOffset(query.offset),
      });
      return {
        status: 200,
        body: {
          bankId,
          total: page.total,
          items: page.items.map(({ embedding: _emb, ...rest }) => rest),
        },
      };
    },

    async deleteUnit(
      bankId: string,
      unitId: string,
      tenantId?: string | null,
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const deleted = await service.forget({
        bankId,
        unitId,
        ...(tenantId !== undefined ? { tenantId } : {}),
      });
      if (deleted === 0) return { status: 404, body: { message: 'memory unit not found' } };
      return { status: 200, body: { ok: true, deleted } };
    },

    async listEntities(
      bankId: string,
      tenantId?: string | null,
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const entities = await service.listEntities(bankId, tenantId);
      return { status: 200, body: { bankId, entities } };
    },

    async listMentalModels(
      bankId: string,
      tenantId?: string | null,
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const models = await service.listMentalModels(bankId, tenantId);
      return {
        status: 200,
        body: {
          bankId,
          mentalModels: models.map(({ embedding: _emb, ...rest }) => rest),
        },
      };
    },

    async recallDebug(
      bankId: string,
      rawBody: unknown,
      tenantId?: string | null,
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const body =
        rawBody && typeof rawBody === 'object' ? (rawBody as Record<string, unknown>) : {};
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (!query) {
        return { status: 400, body: { message: 'query must be a non-empty string' } };
      }
      const budget: MemoryBudget =
        body.budget === 'low' || body.budget === 'mid' || body.budget === 'high'
          ? body.budget
          : 'mid';
      const kinds = Array.isArray(body.kinds)
        ? body.kinds.filter(
            (k): k is RecallableNetwork =>
              typeof k === 'string' && VALID_RECALL_KINDS.has(k as RecallableNetwork),
          )
        : undefined;
      const allowedTags = Array.isArray(body.allowedTags)
        ? body.allowedTags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : undefined;
      const result = await service.recall({
        bankId,
        ...(tenantId !== undefined ? { tenantId } : {}),
        query,
        budget,
        ...(kinds && kinds.length > 0 ? { kinds } : {}),
        includeSuperseded: parseBool(body.includeSuperseded),
        ...(body.limit !== undefined ? { limit: parseLimit(body.limit, 14, 50) } : {}),
        // The console reads the whole bank unless the request narrows it to some tags.
        scopeFilter: allowedTags ? { allowedTags } : 'all',
      });
      return { status: 200, body: result };
    },

    async triggerConsolidate(
      bankId: string,
      rawBody: unknown,
      tenantId?: string | null,
      actorRef?: string | null,
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const body =
        rawBody && typeof rawBody === 'object' ? (rawBody as Record<string, unknown>) : {};
      const mentalModelKeys = Array.isArray(body.mentalModelKeys)
        ? body.mentalModelKeys.filter(
            (k): k is string => typeof k === 'string' && k.trim().length > 0,
          )
        : undefined;
      const result = await service.consolidate({
        bankId,
        ...(tenantId !== undefined ? { tenantId } : {}),
        actorRef: actorRef ?? null,
        ...(mentalModelKeys !== undefined ? { mentalModelKeys } : {}),
        async: body.async === true,
      });
      return { status: 200, body: result };
    },

    /** Re-embeds the bank's units whose vector came from another model (or none) — after switching `embeddings`. */
    async triggerReembed(
      bankId: string,
      tenantId?: string | null,
    ): Promise<GovernanceMemoryHttpResponse> {
      if (!service) return notConfigured();
      const bank = await service.getBank(bankId, tenantId);
      if (!bank) return { status: 404, body: { message: 'memory bank not found' } };
      const result = await service.reembed({ bankId });
      return {
        status: 200,
        body: { bankId, ...result, vectorIndex: service.vectorIndex?.name ?? 'scan' },
      };
    },
  };
}
