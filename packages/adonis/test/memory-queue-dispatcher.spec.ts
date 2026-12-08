import { describe, expect, it, vi } from 'vitest';
import {
  type AdonisQueueModuleLike,
  createMemoryService,
  memoryDispatchers,
  QueueMemoryDispatcher,
} from '../src/memory/index.js';

interface RecordedDispatch {
  jobName: string;
  jobOptions: Record<string, unknown>;
  payload: unknown;
  delay?: number | string;
  dedup?: { id: string; ttl?: number | string; extend?: boolean; replace?: boolean };
  jobId: string;
}

/** Realistic structural double of `@adonisjs/queue` (`Job`, `Locator`, `exponentialBackoff`). */
function makeFakeAdonisQueue() {
  const registered = new Map<string, unknown>();
  const dispatches: RecordedDispatch[] = [];
  let seq = 0;

  abstract class FakeJob {
    static options: Record<string, unknown> = {};
    payload: unknown;
    context = { jobId: 'job-0', attempt: 1 };

    static dispatch(this: typeof FakeJob, payload: unknown) {
      const record: RecordedDispatch = {
        jobName: String(this.options.name ?? ''),
        jobOptions: { ...this.options },
        payload,
        jobId: `qjob-${++seq}`,
      };
      return {
        in(delay: number | string) {
          record.delay = delay;
          return this;
        },
        dedup(opts: { id: string; ttl?: number | string; extend?: boolean; replace?: boolean }) {
          record.dedup = opts;
          return this;
        },
        async run() {
          dispatches.push(record);
          return { jobId: record.jobId };
        },
      };
    }
  }

  const mod: AdonisQueueModuleLike = {
    Job: FakeJob,
    Locator: {
      register(name, JobClass) {
        registered.set(name, JobClass);
      },
    },
    exponentialBackoff: (cfg) => () => ({ strategy: 'exponential', ...cfg }),
  };

  async function runNextJob(index: number) {
    const rec = dispatches[index];
    if (!rec) throw new Error(`No dispatched job at index ${index}`);
    const JobClass = registered.get(rec.jobName) as new () => {
      payload: unknown;
      context: { jobId: string; attempt: number };
      execute(): Promise<void>;
      failed(error: Error): Promise<void>;
    };
    const instance = new JobClass();
    instance.payload = rec.payload;
    instance.context = { jobId: rec.jobId, attempt: 1 };
    await instance.execute();
    return instance;
  }

  return { mod, registered, dispatches, runNextJob };
}

describe('QueueMemoryDispatcher (@adonisjs/queue)', () => {
  it('registers retain & consolidate jobs, uses native delay + debounce dedup, and chains consolidation', async () => {
    const fake = makeFakeAdonisQueue();
    const service = createMemoryService({ store: 'memory' });
    const dispatcher = new QueueMemoryDispatcher(
      service,
      {
        queue: 'memory',
        adapter: 'redis',
        maxRetries: 3,
        keepFailed: true,
      },
      async () => fake.mod,
    );
    await dispatcher.setup();
    service.setDispatcher(dispatcher);

    // Both jobs registered with Locator
    expect([...fake.registered.keys()]).toEqual([
      'agora_agent_memory_retain',
      'agora_agent_memory_consolidate',
    ]);

    // Enqueue debounced retain by documentId
    const res = await service.retain({
      bankId: 'group:1',
      documentId: 'thread:55',
      content: 'Decidimos usar @adonisjs/queue com Redis para jobs de memoria.',
      debounceMs: 30_000,
    });

    expect(res.queued).toBe(true);
    expect(res.runId).toBe('qjob-1');
    expect(fake.dispatches).toHaveLength(1);
    expect(fake.dispatches[0]).toMatchObject({
      jobName: 'agora_agent_memory_retain',
      delay: 30_000,
      dedup: {
        id: 'group:1:thread:55',
        ttl: 30_000,
        replace: true,
        extend: true,
      },
    });
    expect(fake.dispatches[0]?.jobOptions).toMatchObject({
      queue: 'memory',
      adapter: 'redis',
      maxRetries: 3,
      removeOnFail: false,
    });

    // Execute the retain job (simulating `node ace queue:work`)
    await fake.runNextJob(0);

    // Units persisted AND consolidation job chained automatically onto the queue
    const units = await service.listUnits({ bankId: 'group:1' });
    expect(units.total).toBe(1);
    expect(units.items[0]?.content).toContain('@adonisjs/queue');
    expect(fake.dispatches).toHaveLength(2);
    expect(fake.dispatches[1]?.jobName).toBe('agora_agent_memory_consolidate');

    // Execute chained consolidation job
    await fake.runNextJob(1);
  });

  it('forwards exhausted job failures to onError', async () => {
    const fake = makeFakeAdonisQueue();
    const onError = vi.fn();
    const service = createMemoryService({ store: 'memory' });
    const dispatcher = new QueueMemoryDispatcher(service, { onError }, async () => fake.mod);
    await dispatcher.setup();

    await dispatcher.enqueueConsolidate({ bankId: 'group:err' });
    const JobClass = fake.registered.get('agora_agent_memory_consolidate') as new () => {
      payload: unknown;
      context: { jobId: string; attempt: number };
      failed(error: Error): Promise<void>;
    };
    const job = new JobClass();
    job.payload = { bankId: 'group:err' };
    job.context = { jobId: 'qjob-1', attempt: 5 };
    await job.failed(new Error('redis down'));

    expect(onError).toHaveBeenCalledWith(expect.any(Error), {
      op: 'consolidate',
      bankId: 'group:err',
      jobId: 'qjob-1',
    });
  });

  it('memoryDispatchers.queue() refuses to boot when queue.manager is missing from container', async () => {
    const service = createMemoryService({ store: 'memory' });
    const factory = memoryDispatchers.queue({ queue: 'memory' });
    expect(typeof factory).toBe('function');
    if (typeof factory === 'function') {
      await expect(
        factory(service, {
          app: {
            container: {
              hasBinding: () => false,
              make: async () => undefined,
            },
          },
        }),
      ).rejects.toThrow('@adonisjs/queue');
    }
  });
});
