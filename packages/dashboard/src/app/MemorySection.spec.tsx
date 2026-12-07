import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentClient } from '../client/agent-client.js';
import { MemorySection } from './MemorySection.js';
import { AgentClientContext } from './use-governance.js';

function makeClient(fetchImpl: typeof fetch): AgentClient {
  return new AgentClient({ baseUrl: '/agent', fetch: fetchImpl });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('<MemorySection>', () => {
  it('shows an empty setup state when memoryEngine returns 501', async () => {
    const client = makeClient(
      vi.fn(
        async () => new Response(JSON.stringify({ message: 'not configured' }), { status: 501 }),
      ),
    );
    render(
      <AgentClientContext.Provider value={client}>
        <MemorySection />
      </AgentClientContext.Provider>,
    );
    await waitFor(() => expect(screen.getByText('Structured memory is not enabled')).toBeTruthy());
  });

  it('renders banks, units, entities, mental models, and runs 4-way recall sandbox', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

      if (url.endsWith('/governance/memory/banks')) {
        return json({
          banks: [
            {
              bank: {
                id: 'group:lab',
                tenantId: null,
                slug: 'group-lab',
                name: 'Lab Pesquisa',
                kind: 'group',
                mission: 'Registrar decisoes do laboratorio',
                disposition: null,
                metadata: {},
                createdAt: '2026-12-01T10:00:00.000Z',
                updatedAt: '2026-12-07T10:00:00.000Z',
              },
              unitCounts: { total: 2, world: 1, experience: 1, observation: 0, superseded: 0 },
              entityCount: 1,
              mentalModelCount: 1,
              lastObservedAt: '2026-12-07T10:00:00.000Z',
            },
          ],
        });
      }
      if (url.includes('/units') && init?.method !== 'DELETE') {
        return json({
          bankId: 'group:lab',
          total: 1,
          items: [
            {
              id: 'u-1',
              bankId: 'group:lab',
              tenantId: null,
              kind: 'world',
              key: null,
              content: 'O laboratorio usa norma ABNT para relatorios.',
              context: 'Reuniao #1',
              scopeTags: ['channel:geral'],
              sourceType: 'meeting',
              sourceId: 'm-1',
              documentId: 'meeting:m-1',
              actorRef: 'user-1',
              occurredAt: '2026-12-05T10:00:00.000Z',
              observedAt: '2026-12-05T10:00:00.000Z',
              validFrom: '2026-12-05T10:00:00.000Z',
              validUntil: null,
              supersededBy: null,
              confidence: 0.95,
              pinned: false,
              createdAt: '2026-12-05T10:00:00.000Z',
              updatedAt: '2026-12-05T10:00:00.000Z',
            },
          ],
        });
      }
      if (url.includes('/entities')) {
        return json({
          bankId: 'group:lab',
          entities: [
            {
              id: 'e-1',
              bankId: 'group:lab',
              tenantId: null,
              canonicalName: 'Prof. Ana',
              entityType: 'person',
              aliases: ['Ana'],
              summary: 'Coordenadora do laboratorio',
              firstSeenAt: '2026-12-01T10:00:00.000Z',
              lastSeenAt: '2026-12-07T10:00:00.000Z',
              mentionCount: 4,
            },
          ],
        });
      }
      if (url.includes('/mental-models')) {
        return json({
          bankId: 'group:lab',
          mentalModels: [
            {
              id: 'mm-1',
              bankId: 'group:lab',
              tenantId: null,
              key: 'padrao-escrita',
              title: 'Padrao de escrita',
              content: 'Todos os documentos seguem ABNT.',
              confidence: 0.9,
              sourceUnitIds: ['u-1'],
              autoRefresh: true,
              lastRefreshedAt: '2026-12-07T10:00:00.000Z',
              updatedAt: '2026-12-07T10:00:00.000Z',
            },
          ],
        });
      }
      if (url.includes('/recall')) {
        return json({
          bankId: 'group:lab',
          query: 'norma ABNT',
          budget: 'mid',
          inferredTimeRange: null,
          matchedEntities: [],
          hits: [
            {
              type: 'unit',
              id: 'u-1',
              kind: 'world',
              content: 'O laboratorio usa norma ABNT para relatorios.',
              context: 'Reuniao #1',
              occurredAt: '2026-12-05T10:00:00.000Z',
              validUntil: null,
              supersededBy: null,
              confidence: 0.95,
              sourceType: 'meeting',
              sourceId: 'm-1',
              scopeTags: ['channel:geral'],
              entities: ['Prof. Ana'],
              scores: { semantic: 0.88, lexical: 1.2, graph: 0.65, temporal: 0.9, rrf: 0.051 },
            },
          ],
          totalCandidates: 1,
          truncatedByTokens: false,
        });
      }
      return json({ ok: true });
    });

    const client = makeClient(fetchMock);
    render(
      <AgentClientContext.Provider value={client}>
        <MemorySection />
      </AgentClientContext.Provider>,
    );

    // Units tab loads by default
    await waitFor(() =>
      expect(screen.getByText('O laboratorio usa norma ABNT para relatorios.')).toBeTruthy(),
    );

    // Switch to Entities tab
    fireEvent.click(screen.getByRole('tab', { name: 'Entities' }));
    await waitFor(() => expect(screen.getByText('Prof. Ana')).toBeTruthy());

    // Switch to Mental models tab
    fireEvent.click(screen.getByRole('tab', { name: 'Mental models' }));
    await waitFor(() => expect(screen.getByText('Padrao de escrita')).toBeTruthy());

    // Switch to Recall sandbox and submit a query
    fireEvent.click(screen.getByRole('tab', { name: 'Recall sandbox' }));
    fireEvent.change(screen.getByLabelText('Recall query'), {
      target: { value: 'norma ABNT' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Run recall' }));
    await waitFor(() => expect(screen.getByText(/rrf 0\.051/)).toBeTruthy());
  });
});
