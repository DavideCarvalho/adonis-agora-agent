import { randomUUID } from 'node:crypto';
import { entityAsMentioned, normalizeEntityName } from './entity-names.js';
import type { MemoryFile } from './files.js';
import { matchesScopeFilter } from './retrieval.js';
import { documentPartPrefix, sameScopeTags } from './scope-tags.js';
import type {
  ForgetByTagInput,
  ForgetInput,
  ListUnitsFilter,
  ListUnitsResult,
  MemoryBank,
  MemoryBankStats,
  MemoryCandidateQuery,
  MemoryEntity,
  MemoryEntityMention,
  MemoryEntityType,
  MemoryLink,
  MemoryMentalModel,
  MemoryStore,
  MemorySuppression,
  MemoryUnit,
  MemoryUnitRef,
  RecallScopeFilter,
  RetagInput,
  UpsertMemoryBankInput,
} from './types.js';

function slugify(value: string): string {
  const slug = value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'bank';
}

function matchesTenant(recordTenantId: string | null, filterTenantId?: string | null): boolean {
  if (filterTenantId === undefined) return true;
  return recordTenantId === filterTenantId;
}

function isCandidate(unit: MemoryUnit, query: MemoryCandidateQuery): boolean {
  return (
    unit.bankId === query.bankId &&
    unit.deletedAt === null &&
    matchesTenant(unit.tenantId, query.tenantId) &&
    query.kinds.includes(unit.kind) &&
    (query.includeSuperseded || unit.validUntil === null) &&
    matchesScopeFilter(unit.scopeTags, query.scopeFilter)
  );
}

function isDocumentPart(documentId: string | null, whole: string): boolean {
  return documentId?.startsWith(documentPartPrefix(whole)) === true;
}

/** One model per bank, key and audience (`null` = unknown). */
function modelId(bankId: string, key: string, scopeTags: readonly string[] | null): string {
  return JSON.stringify([bankId, key, scopeTags === null ? null : [...scopeTags].sort()]);
}

/**
 * In-memory implementation of {@link MemoryStore} for unit tests, local prototypes,
 * and zero-database setups. Implements the full bitemporal, entity-graph, and scope-tag contract.
 */
export class InMemoryMemoryStore implements MemoryStore {
  readonly #banks = new Map<string, MemoryBank>();
  readonly #units = new Map<string, MemoryUnit>();
  readonly #entities = new Map<string, MemoryEntity>();
  readonly #unitEntities = new Map<string, Set<string>>(); // unitId -> Set<entityId>
  readonly #entityUnits = new Map<string, Set<string>>(); // entityId -> Set<unitId>
  readonly #names = new Map<string, MemoryEntityMention[]>(); // unitId -> names it uses
  readonly #files = new Map<string, MemoryFile>(); // `${bankId}::${id}`
  readonly #links = new Map<string, MemoryLink>();
  readonly #mentalModels = new Map<string, MemoryMentalModel>(); // modelId()
  readonly #ingests = new Set<string>(); // `${bankId}::${idempotencyKey}`
  readonly #suppressions = new Map<string, MemorySuppression>(); // `${bankId}::${documentId}::${hash}`

  async upsertBank(input: UpsertMemoryBankInput): Promise<MemoryBank> {
    const now = new Date().toISOString();
    const existing = this.#banks.get(input.id);
    if (existing) {
      const updated: MemoryBank = {
        ...existing,
        tenantId: input.tenantId !== undefined ? input.tenantId : existing.tenantId,
        slug: input.slug ?? existing.slug,
        name: input.name ?? existing.name,
        kind: input.kind ?? existing.kind,
        mission: input.mission !== undefined ? input.mission : existing.mission,
        disposition: input.disposition !== undefined ? input.disposition : existing.disposition,
        metadata: input.metadata !== undefined ? { ...input.metadata } : existing.metadata,
        updatedAt: now,
      };
      this.#banks.set(input.id, updated);
      return { ...updated };
    }

    const bank: MemoryBank = {
      id: input.id,
      tenantId: input.tenantId ?? null,
      slug: input.slug ?? slugify(input.name ?? input.id),
      name: input.name ?? input.id,
      kind: input.kind ?? 'custom',
      mission: input.mission ?? null,
      disposition: input.disposition ?? null,
      metadata: input.metadata ? { ...input.metadata } : {},
      createdAt: now,
      updatedAt: now,
    };
    this.#banks.set(bank.id, bank);
    return { ...bank };
  }

  async claimBank(bankId: string, tenantId: string): Promise<void> {
    const bank = this.#banks.get(bankId);
    if (bank && bank.tenantId === null) bank.tenantId = tenantId;
  }

  async getBank(bankId: string, tenantId?: string | null): Promise<MemoryBank | null> {
    const bank = this.#banks.get(bankId);
    if (!bank) return null;
    if (!matchesTenant(bank.tenantId, tenantId)) return null;
    return { ...bank };
  }

  async listBanks(filter?: { tenantId?: string | null }): Promise<MemoryBankStats[]> {
    const stats: MemoryBankStats[] = [];
    for (const bank of this.#banks.values()) {
      if (!matchesTenant(bank.tenantId, filter?.tenantId)) continue;
      let total = 0;
      let world = 0;
      let experience = 0;
      let observation = 0;
      let superseded = 0;
      let lastObservedAt: string | null = null;

      for (const unit of this.#units.values()) {
        if (unit.bankId !== bank.id || unit.deletedAt !== null) continue;
        total++;
        if (unit.kind === 'world') world++;
        else if (unit.kind === 'experience') experience++;
        else if (unit.kind === 'observation') observation++;
        if (unit.validUntil !== null) superseded++;
        if (lastObservedAt === null || unit.observedAt > lastObservedAt) {
          lastObservedAt = unit.observedAt;
        }
      }

      let entityCount = 0;
      for (const entity of this.#entities.values()) {
        if (entity.bankId === bank.id) entityCount++;
      }

      let mentalModelCount = 0;
      for (const model of this.#mentalModels.values()) {
        if (model.bankId === bank.id) mentalModelCount++;
      }

      stats.push({
        bank: { ...bank },
        unitCounts: { total, world, experience, observation, superseded },
        entityCount,
        mentalModelCount,
        lastObservedAt,
      });
    }
    return stats.sort((a, b) => b.bank.updatedAt.localeCompare(a.bank.updatedAt));
  }

  async purgeBank(bankId: string, tenantId?: string | null): Promise<boolean> {
    const bank = this.#banks.get(bankId);
    if (!bank || !matchesTenant(bank.tenantId, tenantId)) return false;
    this.#banks.delete(bankId);

    for (const [id, unit] of this.#units.entries()) {
      if (unit.bankId === bankId) {
        this.#units.delete(id);
        this.#removeUnitReferences(id);
      }
    }
    for (const [id, entity] of this.#entities.entries()) {
      if (entity.bankId === bankId) {
        this.#entities.delete(id);
        this.#entityUnits.delete(id);
      }
    }
    for (const [id, link] of this.#links.entries()) {
      if (link.bankId === bankId) this.#links.delete(id);
    }
    for (const [key, model] of this.#mentalModels.entries()) {
      if (model.bankId === bankId) this.#mentalModels.delete(key);
    }
    const prefix = `${bankId}::`;
    for (const key of [...this.#files.keys()]) {
      if (key.startsWith(prefix)) this.#files.delete(key);
    }
    for (const key of [...this.#ingests]) {
      if (key.startsWith(prefix)) this.#ingests.delete(key);
    }
    for (const [key, row] of this.#suppressions.entries()) {
      if (row.bankId === bankId) this.#suppressions.delete(key);
    }
    return true;
  }

  async unitRefsByTag(input: ForgetByTagInput): Promise<MemoryUnitRef[]> {
    return [...this.#units.values()]
      .filter(
        (unit) =>
          unit.deletedAt === null &&
          (input.bankId === undefined || unit.bankId === input.bankId) &&
          unit.scopeTags.includes(input.tag),
      )
      .map((unit) => ({ bankId: unit.bankId, id: unit.id }));
  }

  async retagUnits(input: RetagInput): Promise<MemoryUnit[]> {
    const now = new Date().toISOString();
    const out: MemoryUnit[] = [];
    for (const unit of this.#units.values()) {
      if (input.bankId !== undefined && unit.bankId !== input.bankId) continue;
      if (!unit.scopeTags.includes(input.from)) continue;
      unit.scopeTags = [...new Set(unit.scopeTags.map((t) => (t === input.from ? input.to : t)))];
      if (input.actorRef && unit.actorRef === input.actorRef.from)
        unit.actorRef = input.actorRef.to;
      unit.updatedAt = now;
      out.push({ ...unit, scopeTags: [...unit.scopeTags] });
    }
    for (const row of this.#suppressions.values()) {
      if (input.bankId !== undefined && row.bankId !== input.bankId) continue;
      row.scopeTags = [...new Set(row.scopeTags.map((t) => (t === input.from ? input.to : t)))];
    }
    for (const file of this.#files.values()) {
      if (input.bankId !== undefined && file.bankId !== input.bankId) continue;
      file.scopeTags = [...new Set(file.scopeTags.map((t) => (t === input.from ? input.to : t)))];
    }
    for (const [id, model] of [...this.#mentalModels.entries()]) {
      if (input.bankId !== undefined && model.bankId !== input.bankId) continue;
      if (!model.scopeTags?.includes(input.from)) continue;
      const scopeTags = [...new Set(model.scopeTags.map((t) => (t === input.from ? input.to : t)))];
      this.#mentalModels.delete(id);
      this.#mentalModels.set(modelId(model.bankId, model.key, scopeTags), { ...model, scopeTags });
    }
    return out;
  }

  async renameBank(from: string, to: string): Promise<boolean> {
    const bank = this.#banks.get(from);
    if (!bank || from === to) return false;
    if (this.#banks.has(to)) throw new Error(`memory.renameBank: bank ${to} already exists`);
    this.#banks.delete(from);
    this.#banks.set(to, { ...bank, id: to, updatedAt: new Date().toISOString() });
    for (const unit of this.#units.values()) if (unit.bankId === from) unit.bankId = to;
    for (const entity of this.#entities.values()) if (entity.bankId === from) entity.bankId = to;
    for (const link of this.#links.values()) if (link.bankId === from) link.bankId = to;
    for (const [key, file] of [...this.#files]) {
      if (file.bankId !== from) continue;
      this.#files.delete(key);
      this.#files.set(`${to}::${file.id}`, { ...file, bankId: to });
    }
    for (const [key, model] of [...this.#mentalModels.entries()]) {
      if (model.bankId !== from) continue;
      this.#mentalModels.delete(key);
      this.#mentalModels.set(modelId(to, model.key, model.scopeTags ?? null), {
        ...model,
        bankId: to,
      });
    }
    for (const key of [...this.#ingests]) {
      if (!key.startsWith(`${from}::`)) continue;
      this.#ingests.delete(key);
      this.#ingests.add(`${to}::${key.slice(from.length + 2)}`);
    }
    for (const [key, row] of [...this.#suppressions.entries()]) {
      if (row.bankId !== from) continue;
      this.#suppressions.delete(key);
      this.#suppressions.set(`${to}::${row.documentId}::${row.contentHash}`, {
        ...row,
        bankId: to,
      });
    }
    return true;
  }

  async recordSuppressions(rows: readonly Omit<MemorySuppression, 'createdAt'>[]): Promise<void> {
    const now = new Date().toISOString();
    for (const row of rows) {
      const key = `${row.bankId}::${row.documentId}::${row.contentHash}`;
      if (this.#suppressions.has(key)) continue;
      this.#suppressions.set(key, {
        ...row,
        scopeTags: [...row.scopeTags],
        embedding: row.embedding ? [...row.embedding] : null,
        createdAt: now,
      });
    }
  }

  async listSuppressions(bankId: string, documentId: string): Promise<MemorySuppression[]> {
    return [...this.#suppressions.values()]
      .filter((row) => row.bankId === bankId && row.documentId === documentId)
      .map((row) => ({ ...row, scopeTags: [...row.scopeTags] }));
  }

  async deleteSuppressionsByTag(input: ForgetByTagInput): Promise<number> {
    let n = 0;
    for (const [key, row] of [...this.#suppressions.entries()]) {
      if (input.bankId !== undefined && row.bankId !== input.bankId) continue;
      if (!row.scopeTags.includes(input.tag)) continue;
      this.#suppressions.delete(key);
      n += 1;
    }
    return n;
  }

  async hasIngested(bankId: string, idempotencyKey: string): Promise<boolean> {
    return this.#ingests.has(`${bankId}::${idempotencyKey}`);
  }

  async recordIngest(
    bankId: string,
    idempotencyKey: string,
    _documentId: string | null,
  ): Promise<void> {
    this.#ingests.add(`${bankId}::${idempotencyKey}`);
  }

  async insertUnits(
    units: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>>,
  ): Promise<MemoryUnit[]> {
    const now = new Date().toISOString();
    const created: MemoryUnit[] = [];
    for (const input of units) {
      const unit: MemoryUnit = {
        ...input,
        scopeTags: [...input.scopeTags],
        embedding: input.embedding ? [...input.embedding] : null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      this.#units.set(unit.id, unit);
      created.push({ ...unit });
    }
    return created;
  }

  async replaceDocumentUnits(
    bankId: string,
    documentId: string,
    units: Array<Omit<MemoryUnit, 'createdAt' | 'updatedAt' | 'deletedAt'>>,
  ): Promise<{ units: MemoryUnit[]; removedIds: string[] }> {
    const removedIds: string[] = [];
    for (const [id, unit] of this.#units.entries()) {
      if (unit.bankId === bankId && unit.documentId === documentId) {
        this.#units.delete(id);
        this.#removeUnitReferences(id);
        removedIds.push(id);
      }
    }
    return { units: await this.insertUnits(units), removedIds };
  }

  async listUnits(filter: ListUnitsFilter): Promise<ListUnitsResult> {
    const normalizedQuery = filter.query?.trim().toLowerCase() ?? '';
    const matching: MemoryUnit[] = [];

    for (const unit of this.#units.values()) {
      if (unit.bankId !== filter.bankId) continue;
      if (unit.deletedAt !== null) continue;
      if (!matchesTenant(unit.tenantId, filter.tenantId)) continue;
      if (filter.kind && unit.kind !== filter.kind) continue;
      if (
        filter.documentId !== undefined &&
        unit.documentId !== filter.documentId &&
        !(filter.documentParts && isDocumentPart(unit.documentId, filter.documentId))
      )
        continue;
      if (filter.exactScopeTags && !sameScopeTags(unit.scopeTags, filter.exactScopeTags)) continue;
      if (filter.key !== undefined && unit.key !== filter.key) continue;
      if (filter.sourceId !== undefined && unit.sourceId !== filter.sourceId) continue;
      if (!filter.includeSuperseded && unit.validUntil !== null) continue;
      if (!matchesScopeFilter(unit.scopeTags, filter.scopeFilter)) continue;
      if (normalizedQuery) {
        const hay = `${unit.content} ${unit.context ?? ''}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) continue;
      }
      matching.push({ ...unit });
    }

    matching.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    const offset = Math.max(0, filter.offset ?? 0);
    const limit = Math.max(1, filter.limit ?? 50);
    return {
      items: matching.slice(offset, offset + limit),
      total: matching.length,
    };
  }

  async getUnitsByIds(bankId: string, ids: readonly string[]): Promise<MemoryUnit[]> {
    const out: MemoryUnit[] = [];
    for (const id of ids) {
      const unit = this.#units.get(id);
      if (unit && unit.bankId === bankId && unit.deletedAt === null) {
        out.push({ ...unit });
      }
    }
    return out;
  }

  async supersedeUnit(
    bankId: string,
    unitId: string,
    supersededByUnitId: string,
    validUntil: string,
  ): Promise<void> {
    const unit = this.#units.get(unitId);
    if (!unit || unit.bankId !== bankId) return;
    unit.validUntil = validUntil;
    unit.supersededBy = supersededByUnitId;
    unit.updatedAt = new Date().toISOString();
  }

  async deleteUnits(input: ForgetInput): Promise<string[]> {
    if (!input.unitId && !input.sourceId && !input.documentId) return [];
    const deleted: string[] = [];
    for (const [id, unit] of this.#units.entries()) {
      if (unit.bankId !== input.bankId) continue;
      if (!matchesTenant(unit.tenantId, input.tenantId)) continue;
      const hit =
        (input.unitId !== undefined && unit.id === input.unitId) ||
        (input.sourceId !== undefined && unit.sourceId === input.sourceId) ||
        (input.documentId !== undefined &&
          (unit.documentId === input.documentId ||
            isDocumentPart(unit.documentId, input.documentId)));
      if (!hit) continue;
      this.#units.delete(id);
      this.#removeUnitReferences(id);
      deleted.push(id);
    }
    return deleted;
  }

  async setUnitEmbeddings(
    bankId: string,
    items: ReadonlyArray<{ id: string; embedding: number[] | null; model: string | null }>,
  ): Promise<void> {
    for (const item of items) {
      const unit = this.#units.get(item.id);
      if (!unit || unit.bankId !== bankId) continue;
      unit.embedding = item.embedding ? [...item.embedding] : null;
      unit.embeddingModel = item.model;
      unit.updatedAt = new Date().toISOString();
    }
  }

  async listUnitsForReembed(input: {
    model: string;
    bankId?: string | undefined;
    limit: number;
  }): Promise<MemoryUnit[]> {
    return [...this.#units.values()]
      .filter(
        (unit) =>
          unit.deletedAt === null &&
          (input.bankId === undefined || unit.bankId === input.bankId) &&
          unit.embeddingModel !== input.model,
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .slice(0, Math.max(1, input.limit))
      .map((unit) => ({ ...unit }));
  }

  async upsertEntities(
    bankId: string,
    tenantId: string | null,
    entities: Array<{
      canonicalName: string;
      entityType: MemoryEntityType;
      aliases?: string[];
      summary?: string | null;
      seenAt: string;
    }>,
  ): Promise<MemoryEntity[]> {
    const byNorm = new Map<string, MemoryEntity>();
    for (const existing of this.#entities.values()) {
      if (existing.bankId !== bankId) continue;
      byNorm.set(normalizeEntityName(existing.canonicalName), existing);
      for (const alias of existing.aliases) {
        const normAlias = normalizeEntityName(alias);
        if (normAlias) byNorm.set(normAlias, existing);
      }
    }
    for (const mention of [...this.#names.values()].flat()) {
      const entity = this.#entities.get(mention.entityId);
      if (entity?.bankId === bankId && !byNorm.has(mention.normalized)) {
        byNorm.set(mention.normalized, entity);
      }
    }

    const result: MemoryEntity[] = [];
    for (const entry of entities) {
      const canonical = entry.canonicalName.trim();
      const norm = normalizeEntityName(canonical);
      if (!norm) continue;

      let existing = byNorm.get(norm);
      if (!existing && entry.aliases) {
        for (const alias of entry.aliases) {
          const found = byNorm.get(normalizeEntityName(alias));
          if (found) {
            existing = found;
            break;
          }
        }
      }

      if (existing) {
        const aliasSet = new Set(existing.aliases);
        if (normalizeEntityName(existing.canonicalName) !== norm) {
          aliasSet.add(canonical);
        }
        for (const alias of entry.aliases ?? []) {
          const trimmed = alias.trim();
          if (
            trimmed &&
            normalizeEntityName(trimmed) !== normalizeEntityName(existing.canonicalName)
          ) {
            aliasSet.add(trimmed);
          }
        }
        existing.aliases = [...aliasSet];
        existing.mentionCount += 1;
        if (entry.seenAt > existing.lastSeenAt) existing.lastSeenAt = entry.seenAt;
        if (entry.seenAt < existing.firstSeenAt) existing.firstSeenAt = entry.seenAt;
        if (entry.summary && !existing.summary) existing.summary = entry.summary;
        byNorm.set(norm, existing);
        result.push({ ...existing, aliases: [...existing.aliases] });
      } else {
        const entity: MemoryEntity = {
          id: randomUUID(),
          bankId,
          tenantId,
          canonicalName: canonical,
          entityType: entry.entityType,
          aliases: [
            ...new Set(
              (entry.aliases ?? [])
                .map((a) => a.trim())
                .filter((a) => a && normalizeEntityName(a) !== norm),
            ),
          ],
          summary: entry.summary ?? null,
          firstSeenAt: entry.seenAt,
          lastSeenAt: entry.seenAt,
          mentionCount: 1,
        };
        this.#entities.set(entity.id, entity);
        byNorm.set(norm, entity);
        for (const alias of entity.aliases) {
          const normAlias = normalizeEntityName(alias);
          if (normAlias) byNorm.set(normAlias, entity);
        }
        result.push({ ...entity, aliases: [...entity.aliases] });
      }
    }
    return result;
  }

  async listEntities(bankId: string, tenantId?: string | null): Promise<MemoryEntity[]> {
    const out: MemoryEntity[] = [];
    for (const entity of this.#entities.values()) {
      if (entity.bankId !== bankId) continue;
      if (!matchesTenant(entity.tenantId, tenantId)) continue;
      out.push({ ...entity, aliases: [...entity.aliases] });
    }
    return out.sort((a, b) => b.mentionCount - a.mentionCount);
  }

  async updateEntitySummary(bankId: string, entityId: string, summary: string): Promise<void> {
    const entity = this.#entities.get(entityId);
    if (!entity || entity.bankId !== bankId) return;
    entity.summary = summary;
  }

  async linkUnitEntities(
    _bankId: string,
    entries: Array<{
      unitId: string;
      entityId: string;
      role?: string;
      names?: readonly string[];
    }>,
  ): Promise<void> {
    for (const entry of entries) {
      let ents = this.#unitEntities.get(entry.unitId);
      if (!ents) {
        ents = new Set();
        this.#unitEntities.set(entry.unitId, ents);
      }
      ents.add(entry.entityId);

      let units = this.#entityUnits.get(entry.entityId);
      if (!units) {
        units = new Set();
        this.#entityUnits.set(entry.entityId, units);
      }
      units.add(entry.unitId);

      const used = this.#names.get(entry.unitId) ?? [];
      const entity = this.#entities.get(entry.entityId);
      (entry.names ?? (entity ? [entity.canonicalName] : [])).forEach((name, index) => {
        const normalized = normalizeEntityName(name);
        if (
          !normalized ||
          used.some((m) => m.entityId === entry.entityId && m.normalized === normalized)
        )
          return;
        used.push({
          entityId: entry.entityId,
          unitId: entry.unitId,
          name: name.trim(),
          normalized,
          primary: index === 0,
        });
      });
      this.#names.set(entry.unitId, used);
    }
  }

  async getUnitEntityNames(
    bankId: string,
    unitIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    for (const unitId of unitIds) {
      if (this.#units.get(unitId)?.bankId !== bankId) continue;
      const names = (this.#names.get(unitId) ?? [])
        .filter((mention) => mention.primary)
        .map((mention) => mention.name)
        .sort();
      if (names.length > 0) map.set(unitId, names);
    }
    return map;
  }

  async getUnitIdsByEntityIds(
    bankId: string,
    entityIds: readonly string[],
    candidates?: MemoryCandidateQuery,
  ): Promise<string[]> {
    const unitIds = new Set<string>();
    for (const entityId of entityIds) {
      const entity = this.#entities.get(entityId);
      if (!entity || entity.bankId !== bankId) continue;
      const linked = this.#entityUnits.get(entityId);
      if (!linked) continue;
      for (const uid of linked) {
        const unit = this.#units.get(uid);
        if (unit && unit.bankId === bankId && unit.deletedAt === null) {
          unitIds.add(uid);
        }
      }
    }
    if (!candidates) return [...unitIds];
    return [...unitIds]
      .map((id) => this.#units.get(id)!)
      .filter((unit) => isCandidate(unit, candidates))
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .slice(0, candidates.limit)
      .map((unit) => unit.id);
  }

  async relatedUnitIds(
    seedUnitIds: readonly string[],
    candidates: MemoryCandidateQuery,
  ): Promise<Map<string, number>> {
    const seeds = new Set(seedUnitIds);
    const scores = new Map<string, number>();
    for (const entityId of new Set(
      seedUnitIds.flatMap((id) => [...(this.#unitEntities.get(id) ?? [])]),
    )) {
      const weight = 1 / (1 + (this.#entities.get(entityId)?.mentionCount ?? 0));
      for (const id of this.#entityUnits.get(entityId) ?? []) {
        const unit = this.#units.get(id);
        if (seeds.has(id) || !unit || !isCandidate(unit, candidates)) continue;
        scores.set(id, (scores.get(id) ?? 0) + weight);
      }
    }
    return new Map([...scores].sort((a, b) => b[1] - a[1]).slice(0, candidates.limit));
  }

  async insertLinks(links: Array<Omit<MemoryLink, 'createdAt'>>): Promise<void> {
    const now = new Date().toISOString();
    for (const link of links) {
      if (link.fromUnitId === link.toUnitId) continue;
      this.#links.set(link.id, { ...link, createdAt: now });
    }
  }

  async getLinkedUnitIds(
    bankId: string,
    seedUnitIds: readonly string[],
    maxHops = 2,
  ): Promise<Map<string, number>> {
    const scores = new Map<string, number>();
    if (seedUnitIds.length === 0 || maxHops <= 0) return scores;

    const bankLinks = [...this.#links.values()].filter((link) => link.bankId === bankId);
    const seedSet = new Set(seedUnitIds);
    let frontier = new Map<string, number>(seedUnitIds.map((id) => [id, 1.0]));

    for (let hop = 1; hop <= maxHops; hop++) {
      const next = new Map<string, number>();
      const decay = 0.65 ** hop;
      for (const link of bankLinks) {
        const fromScore = frontier.get(link.fromUnitId);
        if (fromScore !== undefined) {
          const w = Math.min(1, fromScore * link.weight * decay);
          if (!seedSet.has(link.toUnitId)) {
            const prev = scores.get(link.toUnitId) ?? 0;
            if (w > prev) {
              scores.set(link.toUnitId, w);
              next.set(link.toUnitId, Math.max(next.get(link.toUnitId) ?? 0, w));
            }
          }
        }
        const toScore = frontier.get(link.toUnitId);
        if (toScore !== undefined) {
          const w = Math.min(1, toScore * link.weight * decay);
          if (!seedSet.has(link.fromUnitId)) {
            const prev = scores.get(link.fromUnitId) ?? 0;
            if (w > prev) {
              scores.set(link.fromUnitId, w);
              next.set(link.fromUnitId, Math.max(next.get(link.fromUnitId) ?? 0, w));
            }
          }
        }
      }
      if (next.size === 0) break;
      frontier = next;
    }

    return scores;
  }

  async upsertMentalModel(model: Omit<MemoryMentalModel, 'updatedAt'>): Promise<MemoryMentalModel> {
    const now = new Date().toISOString();
    const scopeTags = model.scopeTags === undefined ? [] : model.scopeTags;
    const composite = modelId(model.bankId, model.key, scopeTags);
    const existing = this.#mentalModels.get(composite);
    const saved: MemoryMentalModel = {
      ...model,
      id: existing?.id ?? model.id,
      scopeTags: scopeTags === null ? null : [...scopeTags],
      sourceUnitIds: [...model.sourceUnitIds],
      embedding: model.embedding ? [...model.embedding] : null,
      embeddingModel: model.embeddingModel ?? null,
      updatedAt: now,
    };
    this.#mentalModels.set(composite, saved);
    return { ...saved };
  }

  async saveFile(file: MemoryFile): Promise<void> {
    this.#files.set(`${file.bankId}::${file.id}`, { ...file, scopeTags: [...file.scopeTags] });
  }

  async listFiles(filter: {
    bankId?: string;
    ids?: readonly string[];
    refs?: readonly string[];
    tag?: string;
  }): Promise<MemoryFile[]> {
    return [...this.#files.values()]
      .filter(
        (file) =>
          (filter.bankId === undefined || file.bankId === filter.bankId) &&
          (filter.ids === undefined || filter.ids.includes(file.id)) &&
          (filter.refs === undefined || filter.refs.includes(file.ref)) &&
          (filter.tag === undefined || file.scopeTags.includes(filter.tag)),
      )
      .map((file) => ({ ...file, scopeTags: [...file.scopeTags] }));
  }

  async deleteFile(bankId: string, id: string): Promise<void> {
    this.#files.delete(`${bankId}::${id}`);
  }

  async setMentalModelEmbeddings(
    bankId: string,
    items: ReadonlyArray<{
      id: string;
      updatedAt: string;
      embedding: number[] | null;
      model: string;
    }>,
  ): Promise<void> {
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const model of this.#mentalModels.values()) {
      const item = byId.get(model.id);
      if (!item || model.bankId !== bankId || model.updatedAt !== item.updatedAt) continue;
      model.embedding = item.embedding ? [...item.embedding] : null;
      model.embeddingModel = item.model;
    }
  }

  async listMentalModels(bankId: string, tenantId?: string | null): Promise<MemoryMentalModel[]> {
    const out: MemoryMentalModel[] = [];
    for (const model of this.#mentalModels.values()) {
      if (model.bankId !== bankId) continue;
      if (!matchesTenant(model.tenantId, tenantId)) continue;
      out.push({ ...model, sourceUnitIds: [...model.sourceUnitIds] });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async deleteMentalModel(
    bankId: string,
    key: string,
    scopeTags?: readonly string[] | null,
  ): Promise<boolean> {
    if (scopeTags !== undefined) return this.#mentalModels.delete(modelId(bankId, key, scopeTags));
    let deleted = false;
    for (const [id, model] of [...this.#mentalModels.entries()]) {
      if (model.bankId !== bankId || model.key !== key) continue;
      deleted = this.#mentalModels.delete(id) || deleted;
    }
    return deleted;
  }

  async entityIdsOfUnits(_bankId: string, unitIds: readonly string[]): Promise<string[]> {
    return [...new Set(unitIds.flatMap((id) => [...(this.#unitEntities.get(id) ?? [])]))];
  }

  async entityMentions(input: {
    bankId: string;
    unitIds?: readonly string[];
    normalized?: readonly string[];
    tenantId?: string | null | undefined;
    scopeFilter?: RecallScopeFilter | undefined;
    includeSuperseded?: boolean;
    limit?: number;
  }): Promise<MemoryEntityMention[]> {
    const out = (input.unitIds ?? []).flatMap((id) => this.#names.get(id) ?? []);
    if (input.normalized?.length) {
      const wanted = new Set(input.normalized);
      const matching = [...this.#names.values()].flat().filter((mention) => {
        const unit = this.#units.get(mention.unitId);
        return (
          wanted.has(mention.normalized) &&
          unit?.bankId === input.bankId &&
          matchesTenant(unit.tenantId, input.tenantId) &&
          (input.includeSuperseded === true || unit.validUntil === null) &&
          matchesScopeFilter(unit.scopeTags, input.scopeFilter)
        );
      });
      out.push(...matching.slice(0, input.limit ?? 200));
    }
    return out;
  }

  async getEntitiesByIds(bankId: string, ids: readonly string[]): Promise<MemoryEntity[]> {
    const wanted = new Set(ids);
    return (await this.listEntities(bankId)).filter((entity) => wanted.has(entity.id));
  }

  async pruneEntities(bankId: string, entityIds: readonly string[]): Promise<void> {
    for (const id of entityIds) {
      const entity = this.#entities.get(id);
      if (!entity || entity.bankId !== bankId) continue;
      if (this.#entityUnits.get(id)?.size) {
        const mentions = [...this.#names.values()].flat().filter((m) => m.entityId === id);
        Object.assign(entity, entityAsMentioned(entity, mentions) ?? { aliases: [] }, {
          summary: null,
        });
      } else {
        this.#entities.delete(id);
        this.#entityUnits.delete(id);
      }
    }
  }

  #removeUnitReferences(unitId: string): void {
    this.#names.delete(unitId);
    const ents = this.#unitEntities.get(unitId);
    if (ents) {
      for (const eid of ents) {
        this.#entityUnits.get(eid)?.delete(unitId);
      }
      this.#unitEntities.delete(unitId);
    }
    for (const [linkId, link] of this.#links.entries()) {
      if (link.fromUnitId === unitId || link.toUnitId === unitId) {
        this.#links.delete(linkId);
      }
    }
  }
}
