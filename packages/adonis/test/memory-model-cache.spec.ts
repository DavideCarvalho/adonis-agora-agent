import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveMemoryEmbeddings } from '../src/memory/embeddings.js';
import { driveModelCache, type ModelCacheDisk, modelCacheKey } from '../src/memory/model-cache.js';

/** An S3 stand-in with the flydrive `Disk` methods the cache uses. */
class FakeDisk implements ModelCacheDisk {
  files = new Map<string, Buffer>();
  failReads = false;
  async exists(key: string) {
    return this.files.has(key);
  }
  async getStream(key: string) {
    if (this.failReads) throw new Error('S3 is down');
    return Readable.from([this.files.get(key) as Buffer]);
  }
  async putStream(key: string, contents: Readable) {
    const chunks: Buffer[] = [];
    for await (const chunk of contents) chunks.push(Buffer.from(chunk as Uint8Array));
    this.files.set(key, Buffer.concat(chunks));
  }
}

const MODEL_URL =
  'https://huggingface.co/Xenova/multilingual-e5-small/resolve/main/onnx/model_quantized.onnx';

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'model-cache-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('model cache on a Drive disk', () => {
  it('first container downloads and uploads; the next one pulls from the disk', async () => {
    const disk = new FakeDisk();
    const first = driveModelCache({ disk, dir: await tempDir(), prefix: 'models' });

    expect(await first.match(MODEL_URL)).toBeUndefined();
    await first.put(MODEL_URL, new Response(new TextEncoder().encode('ONNX-BYTES')));
    expect([...disk.files.keys()]).toEqual([
      'models/huggingface.co/Xenova/multilingual-e5-small/resolve/main/onnx/model_quantized.onnx',
    ]);
    expect(await (await first.match(MODEL_URL))?.text()).toBe('ONNX-BYTES');
    const firstDir = dirs.at(-1) as string;

    // A fresh container: empty local folder, same disk.
    const second = driveModelCache({ disk, dir: await tempDir(), prefix: 'models' });
    const secondDir = dirs.at(-1) as string;
    expect(secondDir).not.toBe(firstDir);
    expect(await (await second.match(MODEL_URL))?.text()).toBe('ONNX-BYTES');
    // Pulled into the new container's folder.
    expect(await readFile(join(secondDir, modelCacheKey(MODEL_URL) as string), 'utf8')).toBe(
      'ONNX-BYTES',
    );
  });

  it('a broken disk never breaks embeddings: reads fall back to download, uploads stay local', async () => {
    const disk = new FakeDisk();
    disk.files.set(`agent-models/${modelCacheKey(MODEL_URL)}`, Buffer.from('x'));
    disk.failReads = true;
    const errors: string[] = [];
    const cache = driveModelCache({
      disk,
      dir: await tempDir(),
      onError: (_error, context) => errors.push(context),
    });
    expect(await cache.match(MODEL_URL)).toBeUndefined();
    expect(errors[0]).toMatch(/falling back to download/);

    disk.putStream = async () => {
      throw new Error('AccessDenied');
    };
    await cache.put(`${MODEL_URL}.json`, new Response('{}'));
    expect(errors[1]).toMatch(/kept locally only/);
    expect(await cache.match(`${MODEL_URL}.json`)).toBeDefined();
  });

  it('keys cannot climb out of the cache folder', () => {
    expect(modelCacheKey('https://huggingface.co/a/../../etc/passwd')).toBe(
      'huggingface.co/etc/passwd',
    );
    expect(modelCacheKey('file:///etc/passwd')).toBeNull();
    expect(modelCacheKey('../../etc/passwd')).toBeNull();
  });

  it('`cache.disk` by name resolves through Drive and turns transformers custom cache on', async () => {
    const env: Record<string, unknown> = {};
    const loader = async () => ({
      env,
      pipeline: async () => async (texts: string[]) => ({ tolist: () => texts.map(() => [1]) }),
    });
    const disk = new FakeDisk();
    const asked: string[] = [];
    const resolved = await resolveMemoryEmbeddings(
      { provider: 'local', cache: { disk: 's3', prefix: 'models' } },
      {
        loader,
        musl: false,
        resolveDisk: async (name) => {
          asked.push(name);
          return disk;
        },
      },
    );
    await resolved?.embedder.embed(['oi']);
    expect(asked).toEqual(['s3']);
    expect(env.useCustomCache).toBe(true);
    expect(typeof (env.customCache as { match?: unknown }).match).toBe('function');

    await expect(
      resolveMemoryEmbeddings(
        { provider: 'local', cache: { disk: 's3' } },
        { loader, musl: false },
      ),
    ).rejects.toThrow(/@adonisjs\/drive/);
  });
});
