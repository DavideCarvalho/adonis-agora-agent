import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IgnitorFactory } from '@adonisjs/core/factories/core/ignitor';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineConfig, stores } from '../src/index.js';
import {
  LucidMemoryStore,
  type MemoryEngineOptions,
  MemoryService,
  memorySources,
  structuredMemory,
} from '../src/memory/index.js';
import type { LucidRawRunner } from '../src/stores/lucid.js';
import { FakeModelProvider } from '../src/testing/index.js';
import { headerActorResolver } from './helpers/boot-agent-app.js';
import { makeMemoryDb } from './helpers/make-db.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-memory-boot-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function boot(memory: MemoryEngineOptions = {}) {
  const sqlite = (name: string) => ({
    client: 'better-sqlite3' as const,
    connection: { filename: join(dir, `${name}.sqlite`) },
    useNullAsDefault: true,
  });
  const app = new IgnitorFactory()
    .withCoreProviders()
    .withCoreConfig()
    .merge({
      rcFileContents: {
        providers: [
          () => import('@adonisjs/lucid/database_provider'),
          () => import('../providers/agent_provider.js'),
        ],
      },
      config: {
        database: {
          connection: 'app',
          connections: { app: sqlite('app'), domain: sqlite('domain') },
        },
        agent: defineConfig({
          model: new FakeModelProvider(() => ({
            text: '{"facts":[{"kind":"world","content":"Noted right before a deploy"}]}',
          })),
          actorResolver: headerActorResolver,
          pricingStore: false,
          governanceQueries: false,
          // Neither named 'lucid' nor on the default connection.
          store: 'main',
          stores: { main: stores.lucid({ connection: 'domain' }) },
          memoryEngine: structuredMemory({
            embeddings: false,
            dispatcher: 'in-process',
            ...memory,
          }),
        }),
      },
    })
    .create(new URL('../', import.meta.url))
    .createApp('web');
  await app.init();
  await app.boot();
  return app;
}

async function unitsIn(name: string) {
  const db = makeMemoryDb(join(dir, `${name}.sqlite`));
  try {
    const store = new LucidMemoryStore(db as unknown as LucidRawRunner);
    return (await store.listUnits({ bankId: 'b' })).items.map((unit) => unit.content);
  } finally {
    await db.manager.closeAll();
  }
}

describe('memoryEngine at boot and shutdown', () => {
  it('follows the agent store, whatever its name and connection', async () => {
    const app = await boot();
    const memory = await app.container.make(MemoryService);
    expect(memory.store).toBeInstanceOf(LucidMemoryStore);
    await memory.remember({ bankId: 'b', key: 'k', content: 'persisted' });
    await app.terminate();
    expect(await unitsIn('domain')).toEqual(['persisted']);
    expect(await unitsIn('app')).toEqual([]);
  });

  it('runs the waiting in-process jobs before the app stops', async () => {
    const app = await boot();
    const memory = await app.container.make(MemoryService);
    await memory.retain({
      bankId: 'b',
      documentId: 'd',
      content: 'Noted right before a deploy',
      debounceMs: 60_000,
    });
    await app.terminate();
    expect(await unitsIn('domain')).toEqual(expect.arrayContaining([expect.any(String)]));
  });

  it('follows the sources of the app, and finishes what they gave before it stops', async () => {
    const app = await boot({
      sources: [
        memorySources.event('note:written', (note) => ({
          remember: { bankId: 'b', key: note.id, content: note.text },
        })),
      ],
    });
    await app.start(() => {});
    const emitter = await app.container.make('emitter');
    await emitter.emit('note:written' as never, { id: '1', text: 'From an event' } as never);
    await app.terminate();
    expect(await unitsIn('domain')).toEqual(['From an event']);
  });

  it("erases a person when the app says so, through the app's own emitter", async () => {
    const app = await boot({
      person: { tags: (id) => [`user:${id}`] },
      eraseOn: { event: 'user:deleted', personId: (payload) => payload.id },
    });
    const memory = await app.container.make(MemoryService);
    await memory.remember({ bankId: 'b', key: 'k', content: 'hers', scopeTags: ['user:ada'] });
    const emitter = await app.container.make('emitter');
    await emitter.emit('user:deleted' as never, { id: 'ada' } as never);
    expect((await memory.listUnits({ bankId: 'b' })).total).toBe(0);
    await app.terminate();
    await expect(boot({ eraseOn: 'authkit' })).rejects.toThrow(/memoryEngine.person/);
  });
});
