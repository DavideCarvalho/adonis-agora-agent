import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { type Column, DataTable } from '../agora-kit/blocks/data-table';
import { EmptyState } from '../agora-kit/blocks/empty-state';
import { ErrorBoundary } from '../agora-kit/blocks/error-boundary';
import { MetricCard } from '../agora-kit/blocks/metric-card';
import { PageHeader } from '../agora-kit/blocks/page-header';
import { Panel } from '../agora-kit/blocks/panel';
import { QueryBoundary } from '../agora-kit/blocks/query-boundary';
import { PageBody } from '../agora-kit/shell/app-shell';
import { Badge } from '../agora-kit/ui/badge';
import { Button } from '../agora-kit/ui/button';
import { isUnavailable } from '../client/agent-client.js';
import { formatTimestamp } from '../client/format.js';
import type {
  MemoryBankStatsRow,
  MemoryEntityRow,
  MemoryMentalModelRow,
  MemoryNetworkKind,
  MemoryRecallBudget,
  MemoryRecallDebugResponse,
  MemoryUnitRow,
  RecallableNetworkKind,
} from '../client/types.js';
import { BrainIcon } from './icons.js';
import { ChartSkeleton, fieldClass, Notice, Segmented, TableSkeleton } from './ui.js';
import {
  asQuery,
  useAgentClient,
  useMemoryBanks,
  useMemoryEntities,
  useMemoryMentalModels,
  useMemoryUnits,
} from './use-governance.js';

type MemoryView = 'units' | 'entities' | 'models' | 'sandbox';

function kindBadgeVariant(kind: RecallableNetworkKind) {
  if (kind === 'world') return 'info' as const;
  if (kind === 'experience') return 'teal' as const;
  if (kind === 'observation') return 'violet' as const;
  return 'brand' as const;
}

function fmtScore(value: number): string {
  return value > 0 ? value.toFixed(3) : '—';
}

export function MemorySection() {
  const client = useAgentClient();
  const banks = useMemoryBanks();
  const [selectedBankId, setSelectedBankId] = useState<string | null>(null);
  const [view, setView] = useState<MemoryView>('units');
  const [kindFilter, setKindFilter] = useState<MemoryNetworkKind | ''>('');
  const [includeSuperseded, setIncludeSuperseded] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [consolidating, setConsolidating] = useState(false);
  const [reembedding, setReembedding] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Recall sandbox state
  const [recallQuery, setRecallQuery] = useState('');
  const [recallBudget, setRecallBudget] = useState<MemoryRecallBudget>('mid');
  const [recalling, setRecalling] = useState(false);
  const [recallResult, setRecallResult] = useState<MemoryRecallDebugResponse | null>(null);

  const bankList = banks.data ?? [];
  useEffect(() => {
    if (bankList.length === 0) {
      if (selectedBankId !== null) setSelectedBankId(null);
      return;
    }
    if (!selectedBankId || !bankList.some((row) => row.bank.id === selectedBankId)) {
      const first = bankList[0];
      if (first) setSelectedBankId(first.bank.id);
    }
  }, [bankList, selectedBankId]);

  const activeBank: MemoryBankStatsRow | null = useMemo(
    () => bankList.find((row) => row.bank.id === selectedBankId) ?? null,
    [bankList, selectedBankId],
  );

  const units = useMemoryUnits(selectedBankId, {
    kind: kindFilter,
    includeSuperseded,
    q: searchText.trim(),
  });
  const entities = useMemoryEntities(selectedBankId);
  const mentalModels = useMemoryMentalModels(selectedBankId);

  const handleForgetUnit = async (unitId: string) => {
    if (!selectedBankId) return;
    setActionError(null);
    setStatusMessage(null);
    try {
      await client.deleteMemoryUnit(selectedBankId, unitId);
      setStatusMessage('Memory unit forgotten.');
      units.reload();
      banks.reload();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleReembed = async () => {
    if (!selectedBankId) return;
    setReembedding(true);
    setActionError(null);
    setStatusMessage(null);
    try {
      const res = await client.reembedMemoryBank(selectedBankId);
      setStatusMessage(
        res.model === null
          ? 'Embeddings are off for this engine — nothing to re-embed.'
          : res.reembedded + (res.mentalModels ?? 0) === 0
            ? `All vectors already use ${res.model} (${res.vectorIndex}).`
            : `Re-embedded ${res.reembedded} units and ${res.mentalModels ?? 0} mental models with ${res.model} (${res.vectorIndex}).`,
      );
      units.reload();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setReembedding(false);
    }
  };

  const handleConsolidate = async () => {
    if (!selectedBankId) return;
    setConsolidating(true);
    setActionError(null);
    setStatusMessage(null);
    try {
      const res = await client.consolidateMemoryBank(selectedBankId);
      setStatusMessage(
        res.queued
          ? `Consolidation queued (${res.runId ?? 'async'}).`
          : `Consolidated: ${res.entitiesUpdated} entities, ${res.supersededCount} superseded, ${res.mentalModelsUpdated} mental models.`,
      );
      banks.reload();
      units.reload();
      entities.reload();
      mentalModels.reload();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setConsolidating(false);
    }
  };

  const handleRecall = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedBankId || !recallQuery.trim()) return;
    setRecalling(true);
    setActionError(null);
    try {
      const res = await client.recallMemory(selectedBankId, {
        query: recallQuery.trim(),
        budget: recallBudget,
        includeSuperseded,
      });
      setRecallResult(res);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setRecalling(false);
    }
  };

  const unitColumns: Column<MemoryUnitRow>[] = [
    {
      id: 'kind',
      header: 'Network',
      cell: (u) => (
        <div className="flex flex-wrap items-center gap-1">
          <Badge variant={kindBadgeVariant(u.kind)}>{u.kind}</Badge>
          {u.validUntil !== null && <Badge variant="warn">superseded</Badge>}
          {u.pinned && <Badge variant="good">pinned</Badge>}
        </div>
      ),
    },
    {
      id: 'content',
      header: 'Memory unit',
      cell: (u) => (
        <div className="min-w-0 max-w-xl">
          <div className="text-xs text-fg">{u.content}</div>
          {(u.context || u.scopeTags.length > 0) && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-faint">
              {u.context && <span className="truncate">{u.context}</span>}
              {u.scopeTags.map((tag) => (
                <Badge key={tag} variant="neutral">
                  {tag}
                </Badge>
              ))}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'occurred',
      header: 'Occurred',
      align: 'right',
      hideBelow: 'md',
      cell: (u) => <span className="mono tnum text-dim">{formatTimestamp(u.occurredAt)}</span>,
    },
    {
      id: 'confidence',
      header: 'Conf.',
      align: 'right',
      hideBelow: 'lg',
      cell: (u) => <span className="mono tnum text-dim">{Math.round(u.confidence * 100)}%</span>,
    },
    {
      id: 'actions',
      header: '',
      align: 'right',
      cell: (u) => (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => void handleForgetUnit(u.id)}
          aria-label={`Forget memory ${u.id}`}
        >
          Forget
        </Button>
      ),
    },
  ];

  const entityColumns: Column<MemoryEntityRow>[] = [
    {
      id: 'name',
      header: 'Entity',
      cell: (e) => (
        <div>
          <div className="font-medium text-fg">{e.canonicalName}</div>
          {e.aliases.length > 0 && (
            <div className="mono text-[10.5px] text-faint">aka {e.aliases.join(', ')}</div>
          )}
        </div>
      ),
    },
    {
      id: 'type',
      header: 'Type',
      cell: (e) => <Badge variant="neutral">{e.entityType}</Badge>,
    },
    {
      id: 'summary',
      header: 'Summary',
      cell: (e) => <span className="text-xs text-dim">{e.summary ?? 'Not consolidated yet.'}</span>,
    },
    {
      id: 'mentions',
      header: 'Mentions',
      align: 'right',
      cell: (e) => <span className="mono tnum text-fg">{e.mentionCount}</span>,
    },
  ];

  if (banks.error && isUnavailable(banks.error)) {
    return (
      <PageBody>
        <PageHeader
          title="Memory"
          description="Structured agent memory banks, entities, mental models, and 4-way recall"
        />
        <Panel title="Structured memory">
          <EmptyState
            icon={<BrainIcon size={20} />}
            title="Structured memory is not enabled"
            description="Add `memoryEngine: structuredMemory({ ... })` in `config/agent.ts` to inspect memory banks, entities, mental models, and test 4-way hybrid recall."
          />
        </Panel>
      </PageBody>
    );
  }

  return (
    <PageBody>
      <PageHeader
        title="Memory"
        description="Inspect structured memory banks, entities, mental models, and debug 4-way hybrid recall"
        actions={
          selectedBankId ? (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={reembedding}
                onClick={() => void handleReembed()}
                title="Re-embed units whose vectors came from another embedding model"
              >
                {reembedding ? 'Re-embedding…' : 'Re-embed'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={consolidating}
                onClick={() => void handleConsolidate()}
              >
                {consolidating ? 'Consolidating…' : 'Consolidate bank'}
              </Button>
            </div>
          ) : undefined
        }
      />

      {statusMessage && <Notice title="Memory updated">{statusMessage}</Notice>}
      {actionError && <Notice title="Action failed">{actionError}</Notice>}

      <ErrorBoundary label="Memory banks">
        <QueryBoundary
          query={asQuery(banks)}
          label="memory banks"
          skeleton={<ChartSkeleton height={160} />}
          isEmpty={(rows) => rows.length === 0}
          empty={
            <Panel title="Memory banks">
              <EmptyState
                icon={<BrainIcon size={20} />}
                title="No memory banks yet"
                description="Memories appear here as soon as an agent or pipeline retains facts into a bank."
              />
            </Panel>
          }
        >
          {(rows) => (
            <div className="flex flex-col gap-5">
              {/* Bank picker + mission */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-panel px-4 py-3">
                <div className="flex min-w-0 flex-wrap items-center gap-3">
                  <label className="flex items-center gap-2 text-xs text-dim">
                    <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-faint">
                      Bank
                    </span>
                    <select
                      aria-label="Memory bank"
                      className={`${fieldClass} mono min-w-[14rem]`}
                      value={selectedBankId ?? ''}
                      onChange={(e) => {
                        setSelectedBankId(e.target.value);
                        setRecallResult(null);
                      }}
                    >
                      {rows.map((row) => (
                        <option key={row.bank.id} value={row.bank.id}>
                          {row.bank.name} ({row.bank.id})
                        </option>
                      ))}
                    </select>
                  </label>
                  {activeBank && <Badge variant="neutral">{activeBank.bank.kind}</Badge>}
                  {activeBank?.bank.mission && (
                    <span className="truncate text-xs text-dim" title={activeBank.bank.mission}>
                      {activeBank.bank.mission}
                    </span>
                  )}
                </div>
                <Segmented
                  label="Memory view"
                  value={view}
                  onChange={(next) => setView(next)}
                  options={[
                    { key: 'units', label: 'Units' },
                    { key: 'entities', label: 'Entities' },
                    { key: 'models', label: 'Mental models' },
                    { key: 'sandbox', label: 'Recall sandbox' },
                  ]}
                />
              </div>

              {/* KPI cards */}
              {activeBank && (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <MetricCard
                    label="Memory units"
                    value={activeBank.unitCounts.total}
                    caption={`${activeBank.unitCounts.world} world · ${activeBank.unitCounts.experience} exp · ${activeBank.unitCounts.observation} obs`}
                  />
                  <MetricCard
                    label="Entities"
                    value={activeBank.entityCount}
                    tone="info"
                    caption="Tracked canonical entities"
                  />
                  <MetricCard
                    label="Mental models"
                    value={activeBank.mentalModelCount}
                    tone="brand"
                    caption="Consolidated syntheses"
                  />
                  <MetricCard
                    label="Superseded"
                    value={activeBank.unitCounts.superseded}
                    tone={activeBank.unitCounts.superseded > 0 ? 'warn' : 'default'}
                    caption={
                      activeBank.lastObservedAt
                        ? `Last observed ${formatTimestamp(activeBank.lastObservedAt)}`
                        : 'No observations yet'
                    }
                  />
                </div>
              )}

              {/* View 1: Units */}
              {view === 'units' && (
                <Panel
                  title="Memory units"
                  description="Atomic world facts, experiences, and observations stored in this bank"
                  action={
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label="Filter by network"
                        className={`${fieldClass} w-32`}
                        value={kindFilter}
                        onChange={(e) => setKindFilter(e.target.value as MemoryNetworkKind | '')}
                      >
                        <option value="">All networks</option>
                        <option value="world">world</option>
                        <option value="experience">experience</option>
                        <option value="observation">observation</option>
                      </select>
                      <input
                        type="search"
                        aria-label="Filter units"
                        placeholder="Filter text…"
                        className={`${fieldClass} w-44`}
                        value={searchText}
                        onChange={(e) => setSearchText(e.target.value)}
                      />
                      <label className="flex items-center gap-1.5 text-xs text-dim">
                        <input
                          type="checkbox"
                          checked={includeSuperseded}
                          onChange={(e) => setIncludeSuperseded(e.target.checked)}
                        />
                        Superseded
                      </label>
                    </div>
                  }
                >
                  <QueryBoundary
                    query={asQuery(units)}
                    label="memory units"
                    skeleton={<TableSkeleton columns={unitColumns} rows={5} />}
                    isEmpty={(page) => page.items.length === 0}
                    empty={
                      <EmptyState
                        title="No memory units match"
                        description="Try clearing the network or text filters, or retain new content into this bank."
                      />
                    }
                  >
                    {(page) => (
                      <DataTable columns={unitColumns} rows={page.items} rowKey={(row) => row.id} />
                    )}
                  </QueryBoundary>
                </Panel>
              )}

              {/* View 2: Entities */}
              {view === 'entities' && (
                <Panel
                  title="Tracked entities"
                  description="People, projects, concepts, and artifacts linked across memory units"
                >
                  <QueryBoundary
                    query={asQuery(entities)}
                    label="tracked entities"
                    skeleton={<TableSkeleton columns={entityColumns} rows={4} />}
                    isEmpty={(list) => list.length === 0}
                    empty={
                      <EmptyState
                        title="No entities extracted yet"
                        description="Entities are automatically discovered and linked when content is retained."
                      />
                    }
                  >
                    {(list) => (
                      <DataTable columns={entityColumns} rows={list} rowKey={(row) => row.id} />
                    )}
                  </QueryBoundary>
                </Panel>
              )}

              {/* View 3: Mental Models */}
              {view === 'models' && (
                <Panel
                  title="Mental models"
                  description="High-level beliefs synthesized during consolidation with traceable evidence"
                >
                  <QueryBoundary
                    query={asQuery(mentalModels)}
                    label="mental models"
                    skeleton={<ChartSkeleton height={160} />}
                    isEmpty={(models) => models.length === 0}
                    empty={
                      <EmptyState
                        title="No mental models yet"
                        description="Run consolidation on this bank to synthesize durable mental models from its memory units."
                      />
                    }
                  >
                    {(models: MemoryMentalModelRow[]) => (
                      <div className="grid gap-3 md:grid-cols-2">
                        {models.map((model) => (
                          <div
                            key={model.id}
                            className="rounded-lg border border-border bg-panel-2 p-4"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <div className="text-sm font-medium text-fg">{model.title}</div>
                                <div className="mono text-[10.5px] text-faint">{model.key}</div>
                              </div>
                              <Badge variant="brand">{Math.round(model.confidence * 100)}%</Badge>
                            </div>
                            <p className="mt-2 text-xs leading-relaxed text-dim">{model.content}</p>
                            <div className="mono mt-3 flex items-center justify-between text-[10.5px] text-faint">
                              <span>{model.sourceUnitIds.length} evidence units</span>
                              <span>Refreshed {formatTimestamp(model.lastRefreshedAt)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </QueryBoundary>
                </Panel>
              )}

              {/* View 4: Recall Sandbox */}
              {view === 'sandbox' && (
                <Panel
                  title="4-way recall sandbox"
                  description="Test semantic + lexical + entity-graph + temporal RRF scoring against this bank"
                >
                  <form className="flex flex-wrap items-center gap-2" onSubmit={handleRecall}>
                    <input
                      type="text"
                      aria-label="Recall query"
                      placeholder="Ask a question or search a topic (e.g. o que decidimos semana passada sobre a metodologia?)"
                      className={`${fieldClass} min-w-[18rem] flex-1`}
                      value={recallQuery}
                      onChange={(e) => setRecallQuery(e.target.value)}
                    />
                    <select
                      aria-label="Recall budget"
                      className={`${fieldClass} w-28`}
                      value={recallBudget}
                      onChange={(e) => setRecallBudget(e.target.value as MemoryRecallBudget)}
                    >
                      <option value="low">low</option>
                      <option value="mid">mid</option>
                      <option value="high">high</option>
                    </select>
                    <Button type="submit" size="sm" disabled={recalling || !recallQuery.trim()}>
                      {recalling ? 'Searching…' : 'Run recall'}
                    </Button>
                  </form>

                  {recallResult && (
                    <div className="mt-4 flex flex-col gap-3">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-dim">
                        <span className="mono">
                          {recallResult.hits.length} hits / {recallResult.totalCandidates}{' '}
                          candidates
                        </span>
                        {recallResult.matchedEntities.length > 0 && (
                          <span>
                            · Entities:{' '}
                            {recallResult.matchedEntities.map((e) => e.canonicalName).join(', ')}
                          </span>
                        )}
                        {recallResult.inferredTimeRange && (
                          <Badge variant="info">
                            Temporal window:{' '}
                            {recallResult.inferredTimeRange.from?.slice(0, 10) ?? '…'} →{' '}
                            {recallResult.inferredTimeRange.to?.slice(0, 10) ?? '…'}
                          </Badge>
                        )}
                      </div>

                      {recallResult.hits.length === 0 ? (
                        <EmptyState
                          title="No matching memories"
                          description="No candidates scored above threshold for this query."
                        />
                      ) : (
                        <div className="flex flex-col gap-2">
                          {recallResult.hits.map((hit, idx) => (
                            <div
                              key={`${hit.type}:${hit.id}`}
                              className="rounded-lg border border-border bg-panel-2 p-3"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5">
                                  <span className="mono text-[10.5px] text-faint">#{idx + 1}</span>
                                  <Badge variant={kindBadgeVariant(hit.kind)}>{hit.kind}</Badge>
                                  <span className="mono text-[10.5px] text-faint">
                                    {formatTimestamp(hit.occurredAt)}
                                  </span>
                                </div>
                                <div className="mono flex flex-wrap gap-2 text-[10.5px] text-faint">
                                  <span>sem {fmtScore(hit.scores.semantic)}</span>
                                  <span>lex {fmtScore(hit.scores.lexical)}</span>
                                  <span>graph {fmtScore(hit.scores.graph)}</span>
                                  <span>temp {fmtScore(hit.scores.temporal)}</span>
                                  <span className="text-fg">rrf {fmtScore(hit.scores.rrf)}</span>
                                </div>
                              </div>
                              <p className="mt-1.5 text-xs text-fg">{hit.content}</p>
                              {hit.entities.length > 0 && (
                                <div className="mt-1.5 flex flex-wrap gap-1">
                                  {hit.entities.map((ent) => (
                                    <Badge key={ent} variant="neutral">
                                      {ent}
                                    </Badge>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </Panel>
              )}
            </div>
          )}
        </QueryBoundary>
      </ErrorBoundary>
    </PageBody>
  );
}
