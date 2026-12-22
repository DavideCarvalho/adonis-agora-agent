import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ActionProposalExecutor } from '../src/action-proposal-executor.js';
import { ActionProposalWorker } from '../src/action-proposal-worker.js';
import { DefaultRolesPolicy, ToolRegistry } from '../src/index.js';
import { InMemoryAgentStore } from '../src/testing/in-memory-store.js';

it('executes approved work once and admits a fact without starting a model run', async () => {
  const store = new InMemoryAgentStore({ clock: () => 1000 });
  await store.createThread({ id: 't', actor: { id: 'a' } });
  const input = {
    id: 'p',
    tenantRef: null,
    actorRef: 'a',
    threadId: 't',
    originRunId: 'r',
    originMessageId: 'm',
    originToolCallId: 'c',
    toolName: 'send',
    input: null,
    confirmation: { title: 'Send', verb: 'Send' },
    approver: 'requester',
    expiresAt: null,
    idempotencyKey: 'key',
  };
  await store.createActionProposal(input);
  await store.decideActionProposal(input, 'p', {
    decision: 'approved',
    actorRef: 'a',
    via: 'button',
  });
  let effects = 0;
  const registry = new ToolRegistry();
  registry.register(
    { name: 'send', kind: 'action', description: 'send', inputSchema: z.null() },
    {
      execute: async () => {
        effects++;
        return 'sent';
      },
    },
  );
  const executor = new ActionProposalExecutor({
    resolver: { resolve: async () => ({ id: 'a' }) },
    resolveExecution: async () => ({ registry, rolesPolicy: new DefaultRolesPolicy() }),
  });
  const worker = new ActionProposalWorker({ store, executor, workerId: 'w' });
  await worker.runOnce();
  await worker.runOnce();
  expect(effects).toBe(1);
  expect((await store.getThread('t'))!.messages).toHaveLength(1);
  expect((await store.getActionProposal(input, 'p'))!.outcomeDelivery!.status).toBe('admitted');
  await worker.stop();
});
it('validates lease and polling configuration before scheduling', () => {
  const store = new InMemoryAgentStore();
  const executor = new ActionProposalExecutor({
    resolver: { resolve: async () => null },
    resolveExecution: async () => {
      throw new Error('unused');
    },
  });
  expect(
    () =>
      new ActionProposalWorker({ store, executor, workerId: 'w', leaseMs: 30, pollIntervalMs: 10 }),
  ).toThrow();
  expect(
    () =>
      new ActionProposalWorker({
        store,
        executor,
        workerId: 'w',
        leaseMs: 3000,
        pollIntervalMs: 10,
        maxIdlePollIntervalMs: 0,
      }),
  ).toThrow();
});

it('backs off the poll interval while idle, capped at maxIdlePollIntervalMs', async () => {
  vi.useFakeTimers();
  try {
    const store = new InMemoryAgentStore({ clock: () => 1000 });
    let ticks = 0;
    const counted = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'expireActionProposals') {
          return (...args: Parameters<typeof target.expireActionProposals>) => {
            ticks += 1;
            return target.expireActionProposals(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const executor = new ActionProposalExecutor({
      resolver: { resolve: async () => null },
      resolveExecution: async () => {
        throw new Error('unused');
      },
    });
    const worker = new ActionProposalWorker({
      store: counted,
      executor,
      workerId: 'w',
      pollIntervalMs: 1000,
      leaseMs: 30_000,
      maxIdlePollIntervalMs: 5000,
    });
    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(ticks).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(ticks).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ticks).toBe(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(ticks).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(ticks).toBe(3);
    await vi.advanceTimersByTimeAsync(4000);
    expect(ticks).toBe(4);
    await vi.advanceTimersByTimeAsync(4999);
    expect(ticks).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(ticks).toBe(5);
    await worker.stop();
  } finally {
    vi.useRealTimers();
  }
});
