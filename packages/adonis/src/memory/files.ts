import { randomUUID } from 'node:crypto';
import type { MediaRecordLike, MediaStorageLike, MediaStoreLike } from '../media/index.js';

/** A file whose text became memories. */
export interface MemoryFile {
  id: string;
  bankId: string;
  tenantId: string | null;
  scopeTags: string[];
  name: string;
  contentType: string;
  size: number;
  /** What the file store calls it. */
  ref: string;
  createdAt: string;
}

export interface MemoryFileContents {
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

/**
 * Where the files behind memories are kept: `memoryFiles.drive()`, `memoryFiles.media()`, or your
 * own. `ref` is whatever `put` returns.
 */
export interface MemoryFileStore {
  put(file: MemoryFileContents & { id: string; bankId: string }): Promise<string>;
  read(ref: string): Promise<Uint8Array>;
  /** A URL to open the file, for whoever memory already checked may see it. */
  url(ref: string): Promise<string>;
  /** Must not fail when the file is already gone. */
  delete(ref: string): Promise<void>;
}

export interface MemoryFilesContext {
  app?: {
    container: { hasBinding(binding: never): boolean; make(binding: never): Promise<unknown> };
  };
}

export type MemoryFilesSetting =
  | MemoryFileStore
  | ((context: MemoryFilesContext) => MemoryFileStore | Promise<MemoryFileStore>);

/** The part of a Drive disk this uses. */
export interface MemoryDiskLike {
  put(key: string, contents: Uint8Array, options?: { contentType?: string }): Promise<void>;
  getBytes(key: string): Promise<Uint8Array>;
  getSignedUrl(key: string, options?: { expiresIn?: string | number }): Promise<string>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
}

const DEFAULT_URL_TTL = '15 mins';

function keyOf(prefix: string, file: { id: string; bankId: string; name: string }): string {
  const safe = (value: string) =>
    value
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^[.-]+/, '')
      .slice(-120) || 'file';
  return [prefix.replace(/^\/+|\/+$/g, ''), safe(file.bankId), file.id, safe(file.name)]
    .filter(Boolean)
    .join('/');
}

export const memoryFiles = {
  /** On an AdonisJS Drive disk: its name in `config/drive.ts` (default: the default disk), or a disk. */
  drive(
    options: { disk?: string | MemoryDiskLike; prefix?: string; urlExpiresIn?: string } = {},
  ): MemoryFilesSetting {
    return async ({ app }) => {
      let disk = options.disk as MemoryDiskLike;
      if (typeof options.disk !== 'object') {
        if (!app?.container.hasBinding('drive.manager' as never)) {
          throw new Error(
            '[@adonis-agora/agent] memoryFiles.drive() needs @adonisjs/drive (node ace add @adonisjs/drive).',
          );
        }
        const drive = (await app.container.make('drive.manager' as never)) as {
          use(name?: string): MemoryDiskLike;
        };
        disk = drive.use(options.disk);
      }
      return {
        async put(file) {
          const key = keyOf(options.prefix ?? 'agent-memory', file);
          await disk.put(key, file.bytes, { contentType: file.contentType });
          return key;
        },
        read: (key) => disk.getBytes(key),
        url: (key) =>
          disk.getSignedUrl(key, { expiresIn: options.urlExpiresIn ?? DEFAULT_URL_TTL }),
        async delete(key) {
          if (await disk.exists(key)) await disk.delete(key);
        },
      };
    };
  },

  /**
   * In `@adonis-agora/media`, as a media row owned by the bank, so the files show up in its console
   * with the others. `manager` replaces the app's `MediaManager`.
   */
  media(
    options: {
      disk?: string;
      collection?: string;
      ownerType?: string;
      urlExpiresIn?: string;
      manager?: { storage: MediaStorageLike; store: MediaStoreLike };
    } = {},
  ): MemoryFilesSetting {
    return async ({ app }) => {
      let manager = options.manager;
      if (!manager) {
        // A variable specifier: an optional peer, loaded only when selected.
        const mediaPackage = '@adonis-agora/media';
        const media = (await import(mediaPackage)) as { MediaManager: unknown };
        if (!app) throw new Error('[@adonis-agora/agent] memoryFiles.media() needs the app.');
        manager = (await app.container.make(media.MediaManager as never)) as {
          storage: MediaStorageLike;
          store: MediaStoreLike;
        };
      }
      const { storage, store } = manager;
      const find = async (id: string): Promise<MediaRecordLike> => {
        const record = await store.find(id);
        if (!record) throw new Error(`[@adonis-agora/agent] memory file ${id} is not in media.`);
        return record;
      };
      return {
        async put(file) {
          const disk = options.disk ?? storage.defaultDisk;
          const ownerType = options.ownerType ?? 'agent-memory';
          const collection = options.collection ?? 'agent-memory';
          const path = keyOf(ownerType, file);
          await storage.disk(disk).put(path, file.bytes, { contentType: file.contentType });
          const now = new Date();
          await store.save({
            id: file.id,
            ownerType,
            ownerId: file.bankId,
            collection,
            name: file.name,
            fileName: path.split('/').at(-1)!,
            mimeType: file.contentType,
            size: file.bytes.byteLength,
            disk,
            path,
            order: await store.nextOrder(ownerType, file.bankId, collection),
            customProperties: {},
            conversions: {},
            createdAt: now,
            updatedAt: now,
          });
          return file.id;
        },
        async read(id) {
          const record = await find(id);
          return storage.disk(record.disk).getBytes(record.path);
        },
        async url(id) {
          const record = await find(id);
          return storage
            .disk(record.disk)
            .getSignedUrl(record.path, { expiresIn: options.urlExpiresIn ?? DEFAULT_URL_TTL });
        },
        async delete(id) {
          const record = await store.find(id);
          if (!record) return;
          await storage.disk(record.disk).delete(record.path);
          await store.delete(id);
        },
      };
    };
  },

  /** In this process: tests and demos. */
  memory(): MemoryFileStore {
    const files = new Map<string, MemoryFileContents>();
    return {
      async put(file) {
        const ref = randomUUID();
        files.set(ref, file);
        return ref;
      },
      async read(ref) {
        const file = files.get(ref);
        if (!file) throw new Error(`memory file ${ref} not found`);
        return file.bytes;
      },
      async url(ref) {
        const file = files.get(ref);
        if (!file) throw new Error(`memory file ${ref} not found`);
        return `data:${file.contentType};base64,${Buffer.from(file.bytes).toString('base64')}`;
      },
      async delete(ref) {
        files.delete(ref);
      },
    };
  },
};
