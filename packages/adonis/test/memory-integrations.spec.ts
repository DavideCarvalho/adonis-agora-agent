import { channel } from 'node:diagnostics_channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authzMemoryPermissions } from '../src/authz/index.js';
import {
  erasePeopleOn,
  InMemoryMemoryStore,
  LucidMemoryStore,
  type MemoryDiskLike,
  type MemoryFileStore,
  MemoryService,
  type MemoryStore,
  memoryFiles,
  memoryScope,
} from '../src/memory/index.js';
import { MimeTextExtractor } from '../src/rag-media/index.js';
import { makeStoreDb } from './helpers/make-db.js';

const openDbs: Array<Awaited<ReturnType<typeof makeStoreDb>>> = [];
afterEach(async () => {
  while (openDbs.length > 0) await openDbs.pop()?.manager.closeAll();
});
async function lucidStore(): Promise<MemoryStore> {
  const db = await makeStoreDb();
  openDbs.push(db);
  return new LucidMemoryStore(db as never);
}
const bytes = (text: string) => new TextEncoder().encode(text);

describe('memoryScope: who may read what', () => {
  const turn = (id: string, tenantRef?: string) => ({
    actor: { id, ...(tenantRef ? { tenantRef } : {}) },
    threadId: 't',
  });
  const read = { 'channel:managers': 'managers.read', 'channel:pay': 'managers.read' };

  it('lets a turn read its own tags and those its person has the permission for', async () => {
    const can = vi.fn(async (actor: { id: string }) => actor.id === 'boss');
    const resolve = memoryScope({
      bank: ({ actor }) => (actor.tenantRef ? `team:${actor.tenantRef}` : null),
      write: ({ actor }) => [`user:${actor.id}`],
      read,
      can,
      describe: { mission: 'Decisions' },
    });
    expect(await resolve(turn('boss', 'acme'))).toEqual({
      bankId: 'team:acme',
      tenantId: 'acme',
      scopeTags: ['user:boss'],
      scopeFilter: { allowedTags: ['user:boss', 'channel:managers', 'channel:pay'] },
      bank: { mission: 'Decisions' },
    });
    expect(can).toHaveBeenCalledTimes(1); // one permission, two tags
    expect((await resolve(turn('bo', 'acme')))?.scopeFilter).toEqual({ allowedTags: ['user:bo'] });
    expect(await resolve(turn('bo'))).toBeNull();
  });

  it('a check that fails or is not a plain yes hides the tag', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const can of [
      () => {
        throw new Error('down');
      },
      () => 'yes' as never,
    ]) {
      const resolve = memoryScope({ bank: () => 'b', read, can, strict: true });
      expect((await resolve(turn('bo')))?.scopeFilter).toEqual({
        allowedTags: [],
        strictTagsOnly: true,
      });
    }
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    expect(() => memoryScope({ bank: () => 'b', read })).toThrow(/needs `can`/);
  });

  it('asks authz in the tenant of the person, resolving the service per check', async () => {
    const can = vi.fn(async () => true);
    const resolve = memoryScope({
      bank: () => 'b',
      read: { x: 'x.read' },
      can: authzMemoryPermissions({ authz: () => ({ can }) }),
    });
    expect((await resolve(turn('bo', 'acme')))?.scopeFilter).toEqual({ allowedTags: ['x'] });
    expect(can).toHaveBeenCalledWith({ id: 'bo' }, 'x.read', { scope: { tenantId: 'acme' } });
  });
});

describe('erasing a person', () => {
  const person = {
    banks: (id: string) => [`user:${id}`],
    tags: (id: string) => [`user:${id}`],
  };
  async function seeded() {
    const memory = new MemoryService({ store: new InMemoryMemoryStore(), person });
    await memory.remember({ bankId: 'user:ada', key: 'k', content: 'private' });
    await memory.remember({ bankId: 'team', key: 'a', content: 'hers', scopeTags: ['user:ada'] });
    await memory.remember({ bankId: 'team', key: 'b', content: 'his', scopeTags: ['user:bo'] });
    return memory;
  }
  const left = async (memory: MemoryService) =>
    (await memory.listUnits({ bankId: 'team' })).items.map((unit) => unit.content);

  it('purges their banks and forgets their tags; twice is harmless', async () => {
    const memory = await seeded();
    expect(await memory.erasePerson('ada')).toEqual({ banks: 1, units: 1 });
    expect(await memory.erasePerson('ada')).toEqual({ banks: 0, units: 0 });
    expect(await left(memory)).toEqual(['his']);
    await expect(
      new MemoryService({ store: new InMemoryMemoryStore() }).erasePerson('ada'),
    ).rejects.toThrow(/memoryEngine.person/);
  });

  it("'authkit' erases the account deleted, never the admin who did it", async () => {
    const memory = await seeded();
    const erasure = erasePeopleOn('authkit', memory);
    const publish = (event: string, payload: unknown) =>
      channel(`agora:authkit:${event}`).publish({ payload });
    publish('user.disabled', { accountId: 'ada' });
    publish('user.deleted', { actorId: 'bo' });
    publish('user.deleted', { accountId: 'ada', actorId: 'bo' });
    await erasure.stop();
    expect(await left(memory)).toEqual(['his']);
    // Stopped: nothing listens any more.
    publish('account.deleted', { accountId: 'bo' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await left(memory)).toEqual(['his']);
  });

  it('an event of the app works the same, retries, and says so when it gives up', async () => {
    const listeners: Array<(payload: unknown) => unknown> = [];
    const emitter = {
      on: (_event: string, listener: (payload: unknown) => unknown) => {
        listeners.push(listener);
        return () => listeners.splice(0);
      },
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let failures = 1;
    const erasePerson = vi.fn(async () => {
      if (failures-- > 0) throw new Error('database down');
      return { banks: 0, units: 0 };
    });
    const erasure = erasePeopleOn(
      { event: 'user:deleted', personId: (payload) => payload.user.id },
      { erasePerson },
      { emitter: emitter as never, retryDelayMs: 1 },
    );
    await listeners[0]!({ user: { id: 'ada' } });
    expect(erasePerson.mock.calls).toEqual([['ada'], ['ada']]);
    expect(error).not.toHaveBeenCalled();
    failures = 9;
    await listeners[0]!({ user: { id: 'bo' } });
    expect(error.mock.calls[0]?.[0]).toContain('memory.erasePerson("bo")');
    error.mockRestore();
    await erasure.stop();
    expect(listeners).toHaveLength(0);
  });
});

function disk(): MemoryDiskLike & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    put: async (key, contents) => void files.set(key, contents),
    getBytes: async (key) => files.get(key)!,
    getSignedUrl: async (key, options) => `https://disk/${key}?for=${options?.expiresIn}`,
    exists: async (key) => files.has(key),
    delete: async (key) => void files.delete(key),
  };
}

describe.each([
  ['in-memory', async () => new InMemoryMemoryStore() as MemoryStore],
  ['lucid', lucidStore],
])('files behind memories (%s)', (_name, makeStore) => {
  async function withDisk() {
    const drive = disk();
    const setting = memoryFiles.drive({ disk: drive }) as (
      context: object,
    ) => Promise<MemoryFileStore>;
    const memory = new MemoryService({ store: await makeStore(), files: await setting({}) });
    return { memory, drive };
  }
  const minutes = {
    bankId: 'team/1',
    name: '../Ata de março.txt',
    contentType: 'text/plain; charset=utf-8',
    bytes: bytes('The launch was moved to May'),
  };

  it('keeps the file, links its facts to it, and opens it for who may see it', async () => {
    const { memory, drive } = await withDisk();
    const { sourceId, units } = await memory.retainFile({
      ...minutes,
      scopeTags: ['user:ada'],
    });
    expect([...drive.files.keys()]).toEqual([
      expect.stringMatching(/^agent-memory\/team-1\/[\w-]{36}\/Ata-de-marco\.txt$/),
    ]);
    expect(units[0]?.context).toBe('../Ata de março.txt');
    const scopeFilter = { allowedTags: ['user:ada'] };
    const { hits } = await memory.recall({ bankId: 'team/1', query: 'launch', scopeFilter });
    expect(hits[0]?.sourceId).toBe(sourceId);

    const open = (filter?: Parameters<MemoryService['openFile']>[0]['scopeFilter']) =>
      memory.openFile({ bankId: 'team/1', sourceId, ...(filter ? { scopeFilter: filter } : {}) });
    expect(await open(scopeFilter)).toMatchObject({
      name: '../Ata de março.txt',
      size: 27,
      url: expect.stringContaining('https://disk/agent-memory/'),
    });
    const read = await memory.readFile({ bankId: 'team/1', sourceId, scopeFilter });
    expect(Buffer.from(read!.bytes).toString()).toBe('The launch was moved to May');
    expect(await memory.readFile({ bankId: 'team/1', sourceId })).toBeNull();
    expect(await open()).toBeNull();
    expect(await open({ allowedTags: ['user:bo'] })).toBeNull();
    expect(await memory.openFile({ bankId: 'other', sourceId, scopeFilter: 'all' })).toBeNull();
  });

  it('a new version replaces the old file and its facts', async () => {
    const { memory, drive } = await withDisk();
    await memory.retainFile({ ...minutes, id: 'm1' });
    await memory.retainFile({ ...minutes, id: 'm1', bytes: bytes('The launch is in June') });
    expect(drive.files.size).toBe(1);
    const { items } = await memory.listUnits({ bankId: 'team/1' });
    expect(items.map((unit) => unit.content)).toEqual(['The launch is in June']);
  });

  it('every way of forgetting deletes the file with its last fact', async () => {
    const { memory, drive } = await withDisk();
    const two = { ...minutes, bytes: bytes('First fact of the file\nSecond fact of the file') };
    const { units } = await memory.retainFile(two);
    await memory.forget({ bankId: 'team/1', unitId: units[0]!.id });
    expect(drive.files.size).toBe(1);
    await memory.forget({ bankId: 'team/1', unitId: units[1]!.id });
    expect(drive.files.size).toBe(0);

    const { sourceId } = await memory.retainFile(two);
    await memory.forget({ bankId: 'team/1', documentId: sourceId });
    expect(drive.files.size).toBe(0);

    await memory.retainFile({ ...two, scopeTags: ['user:ada'] });
    await memory.retag({ from: 'user:ada', to: 'user:ada2' });
    await memory.forgetByTag({ tag: 'user:ada2' });
    expect(drive.files.size).toBe(0);

    await memory.retainFile(two);
    await memory.renameBank('team/1', 'team/2');
    await memory.purgeBank('team/2');
    expect(drive.files.size).toBe(0);
  });

  it('a file that cannot be deleted stays listed, so the erasure can be repeated', async () => {
    const { memory, drive } = await withDisk();
    await memory.retainFile({ ...minutes, scopeTags: ['user:ada'] });
    const remove = drive.delete;
    drive.delete = async () => {
      throw new Error('disk offline');
    };
    await expect(memory.forgetByTag({ tag: 'user:ada' })).rejects.toThrow('disk offline');
    drive.delete = remove;
    await memory.forgetByTag({ tag: 'user:ada' });
    expect(drive.files.size).toBe(0);
  });

  it('refuses what has no readable text, and keeps nothing of it', async () => {
    const { memory, drive } = await withDisk();
    const pdf = { ...minutes, contentType: 'application/pdf' };
    await expect(memory.retainFile(pdf)).rejects.toThrow(/fileText/);
    await expect(memory.retainFile({ ...minutes, bytes: bytes('  ') })).rejects.toThrow(/no text/);
    expect(drive.files.size).toBe(0);
    const reader = new MimeTextExtractor().register('application/pdf', () => 'Text of the PDF');
    const reads = new MemoryService({ store: await makeStore(), fileText: reader });
    // Without `files`, the text is remembered and the file is not kept.
    const { sourceId, unitsCreated } = await reads.retainFile(pdf);
    expect(unitsCreated).toBe(1);
    expect(await reads.openFile({ bankId: 'team/1', sourceId, scopeFilter: 'all' })).toBeNull();
  });

  it('stores through a media library as rows owned by the bank', async () => {
    const drive = disk();
    const rows = new Map<string, { path: string; disk: string }>();
    const setting = memoryFiles.media({
      manager: {
        storage: { defaultDisk: 's3', disk: () => drive },
        store: {
          save: async (record: never) => {
            rows.set((record as { id: string }).id, record);
            return record;
          },
          find: async (id: string) => rows.get(id) ?? null,
          delete: async (id: string) => void rows.delete(id),
          nextOrder: async () => 1,
        },
      } as never,
    }) as (context: object) => Promise<MemoryFileStore>;
    const memory = new MemoryService({ store: await makeStore(), files: await setting({}) });
    const { sourceId } = await memory.retainFile(minutes);
    expect([...rows.values()]).toMatchObject([
      { ownerType: 'agent-memory', ownerId: 'team/1', disk: 's3', mimeType: minutes.contentType },
    ]);
    const file = await memory.openFile({ bankId: 'team/1', sourceId });
    expect(file?.url).toContain('https://disk/');
    await memory.purgeBank('team/1');
    expect([rows.size, drive.files.size]).toEqual([0, 0]);

    // The id is the bank's: another bank's file, or a row of the app's, may have the same.
    rows.set('m1', { path: 'theirs', disk: 's3' });
    await memory.retainFile({ ...minutes, id: 'm1' });
    await memory.retainFile({ ...minutes, bankId: 'team-1', id: 'm1', bytes: bytes('Other') });
    expect([rows.size, drive.files.size]).toEqual([3, 2]);
    const read = async (bankId: string) =>
      Buffer.from(
        (await memory.readFile({ bankId, sourceId: 'file:m1', scopeFilter: 'all' }))!.bytes,
      ).toString();
    expect(await read('team/1')).toBe('The launch was moved to May');
    await memory.purgeBank('team/1');
    expect(await read('team-1')).toBe('Other');
    expect(rows.get('m1')?.path).toBe('theirs');
  });
});
