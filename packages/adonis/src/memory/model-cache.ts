import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * The part of an AdonisJS Drive / flydrive `Disk` the model cache uses — `drive.use('s3')`
 * satisfies it as is. Streams in both directions: an ONNX model is ~100 MB.
 */
export interface ModelCacheDisk {
  exists(key: string): Promise<boolean>;
  getStream(key: string): Promise<Readable>;
  putStream(key: string, contents: Readable): Promise<void>;
}

/**
 * Where the local embedding model's files are kept between restarts:
 * - `dir`: a local directory (the files are loaded from here; a fresh container starts empty).
 * - `disk`: an AdonisJS Drive disk name (`'s3'`, `'gcs'`…) or any {@link ModelCacheDisk}. Files
 *   downloaded from Hugging Face are copied there once; a new container pulls them from the disk
 *   into `dir` instead of from Hugging Face. `prefix` is the folder inside the disk.
 */
export interface LocalModelCacheOptions {
  dir?: string;
  disk?: string | ModelCacheDisk;
  /** Folder inside the disk. Default `'agent-models'`. */
  prefix?: string;
}

/** The `match` / `put` pair transformers.js accepts as `env.customCache` (Web Cache API shape). */
export interface TransformersCustomCache {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
}

export const DEFAULT_MODEL_CACHE_DIR = join(tmpdir(), 'agora-agent-models');

/**
 * `https://huggingface.co/Xenova/m/resolve/main/onnx/model.onnx` → `huggingface.co/Xenova/m/resolve/main/onnx/model.onnx`.
 * Anything that would climb out of the cache folder yields `null` (not cached).
 */
export function modelCacheKey(request: string): string | null {
  let path: string;
  try {
    const url = new URL(request);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    path = `${url.hostname}${decodeURIComponent(url.pathname)}`;
  } catch {
    // A local model path: cache it under `local/`.
    path = `local/${request}`;
  }
  const clean = normalize(path.replace(/^\/+/, '')).split(sep).join('/');
  if (clean.startsWith('..') || clean.split('/').includes('..')) return null;
  return clean;
}

async function fileSize(path: string): Promise<number | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

/**
 * The cached file as a `Response` streamed from disk. transformers.js accepts a path only for model
 * weights and needs a response for the JSON files; a response works for both.
 */
function fileResponse(path: string, size: number): Response {
  const body = Readable.toWeb(createReadStream(path)) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, { status: 200, headers: { 'content-length': String(size) } });
}

/** Write `source` to `target` atomically (tmp file + rename), so a crash never leaves half a model. */
async function writeFileAtomically(target: string, source: Readable): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const partial = `${target}.${process.pid}.${Date.now()}.partial`;
  try {
    await pipeline(source, createWriteStream(partial));
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/**
 * A two-level cache for transformers.js: a local directory (what the model is loaded from) backed
 * by a Drive disk (what survives deploys). `match` answers with the local copy, streamed.
 *
 * Failures of the disk never break embeddings: a disk that cannot be read falls back to Hugging
 * Face, one that cannot be written leaves the model cached locally only (reported via `onError`).
 */
export function driveModelCache(options: {
  disk: ModelCacheDisk;
  dir?: string | undefined;
  prefix?: string | undefined;
  onError?: ((error: unknown, context: string) => void) | undefined;
}): TransformersCustomCache {
  const dir = options.dir ?? DEFAULT_MODEL_CACHE_DIR;
  const prefix = (options.prefix ?? 'agent-models').replace(/^\/+|\/+$/g, '');
  const report =
    options.onError ??
    ((error: unknown, context: string) =>
      process.emitWarning(
        `[@adonis-agora/agent] model cache: ${context}: ${error instanceof Error ? error.message : String(error)}`,
      ));
  const diskKey = (key: string) => (prefix ? `${prefix}/${key}` : key);

  return {
    async match(request: string): Promise<Response | undefined> {
      const key = modelCacheKey(request);
      if (key === null) return undefined;
      const local = join(dir, key);
      const size = await fileSize(local);
      if (size !== null) return fileResponse(local, size);
      try {
        if (!(await options.disk.exists(diskKey(key)))) return undefined;
        await writeFileAtomically(local, await options.disk.getStream(diskKey(key)));
        const pulled = await fileSize(local);
        return pulled === null ? undefined : fileResponse(local, pulled);
      } catch (error) {
        report(error, `could not read ${diskKey(key)} from the disk (falling back to download)`);
        return undefined;
      }
    },

    async put(request: string, response: Response): Promise<void> {
      const key = modelCacheKey(request);
      if (key === null || response.body === null) return;
      const local = join(dir, key);
      await writeFileAtomically(
        local,
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
      );
      try {
        await options.disk.putStream(diskKey(key), createReadStream(local));
      } catch (error) {
        report(error, `could not upload ${diskKey(key)} to the disk (kept locally only)`);
      }
    },
  };
}
