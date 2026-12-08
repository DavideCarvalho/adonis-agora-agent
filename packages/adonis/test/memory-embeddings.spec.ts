import { describe, expect, it, vi } from 'vitest';
import {
  localEmbeddings,
  MemoryEmbeddingsConfigError,
  resolveMemoryEmbeddings,
} from '../src/memory/embeddings.js';

/** A stand-in for `@huggingface/transformers`: records what the pipeline was asked. */
function fakeTransformers() {
  const calls: Array<{ model: string; options: unknown; texts: string[] }> = [];
  const env: { cacheDir?: string } = {};
  const loader = async () => ({
    env,
    pipeline: async (_task: 'feature-extraction', model: string, options?: unknown) => {
      return async (texts: string[]) => {
        calls.push({ model, options, texts });
        return { tolist: () => texts.map((text) => [text.length, 1]) };
      };
    },
  });
  return { loader, calls, env };
}

const missing = async () => {
  throw new Error("Cannot find package '@huggingface/transformers'");
};

describe('memory embeddings — the engine embeds on its own', () => {
  it("'auto' picks the local ONNX model when @huggingface/transformers is installed", async () => {
    const { loader, calls } = fakeTransformers();
    const resolved = await resolveMemoryEmbeddings('auto', {
      env: {},
      loader: loader,
      musl: false,
    });
    expect(resolved?.model).toBe('local:Xenova/multilingual-e5-small');

    const vectors = await resolved?.embedder.embed(['a tese', 'b']);
    expect(vectors).toEqual([
      ['query: a tese'.length, 1],
      ['query: b'.length, 1],
    ]);
    // E5 models get their documented prefix; weights default to q8.
    expect(calls[0]?.texts).toEqual(['query: a tese', 'query: b']);
    expect(calls[0]?.options).toEqual({ dtype: 'q8' });
  });

  it("'auto' falls back to OpenAI with OPENAI_API_KEY, and fails loudly with neither", async () => {
    const openai = await resolveMemoryEmbeddings('auto', {
      env: { OPENAI_API_KEY: 'sk-x' },
      loader: missing,
    });
    expect(openai?.model).toBe('openai:text-embedding-3-small');

    await expect(
      resolveMemoryEmbeddings('auto', { env: {}, loader: missing }),
    ).rejects.toBeInstanceOf(MemoryEmbeddingsConfigError);
  });

  it('`false` turns semantic recall off; remote providers need their key', async () => {
    expect(await resolveMemoryEmbeddings(false, { env: {}, loader: missing })).toBeNull();
    await expect(
      resolveMemoryEmbeddings('openrouter', { env: {}, loader: missing }),
    ).rejects.toThrow(/OPENROUTER_API_KEY/);
    const openrouter = await resolveMemoryEmbeddings('openrouter', {
      env: { OPENROUTER_API_KEY: 'k' },
      loader: missing,
    });
    expect(openrouter?.model).toBe('openrouter:openai/text-embedding-3-small');
  });

  it('dimensions are part of the model id (two widths are two vector spaces)', async () => {
    const resolved = await resolveMemoryEmbeddings(
      { provider: 'openai', apiKey: 'k', dimensions: 512 },
      { loader: missing },
    );
    expect(resolved?.model).toBe('openai:text-embedding-3-small@512');
  });

  it("on Alpine/musl 'auto' skips the local model and 'local' explains why", async () => {
    const { loader } = fakeTransformers();
    const openai = await resolveMemoryEmbeddings('auto', {
      env: { OPENAI_API_KEY: 'k' },
      loader,
      musl: true,
    });
    expect(openai?.model).toBe('openai:text-embedding-3-small');
    await expect(resolveMemoryEmbeddings('local', { loader, musl: true })).rejects.toThrow(
      /Alpine\/musl/,
    );
  });

  it("'local' without the runtime says how to install it", async () => {
    await expect(resolveMemoryEmbeddings('local', { env: {}, loader: missing })).rejects.toThrow(
      /pnpm add @huggingface\/transformers/,
    );
  });

  it('custom providers are stamped with their model', async () => {
    const embedder = { model: 'bge-m3', embed: vi.fn(async (t: string[]) => t.map(() => [1])) };
    expect((await resolveMemoryEmbeddings(embedder, { env: {}, loader: missing }))?.model).toBe(
      'custom:bge-m3',
    );
    expect(
      (
        await resolveMemoryEmbeddings(
          { provider: 'custom', embedder, model: 'mine' },
          { loader: missing },
        )
      )?.model,
    ).toBe('custom:mine');
    expect(
      (
        await resolveMemoryEmbeddings(
          { provider: 'tei', url: 'http://tei:8080/' },
          { loader: missing },
        )
      )?.model,
    ).toBe('tei:tei');
  });

  it('the local model loads once, lazily, batches, and retries after a failed load', async () => {
    let attempts = 0;
    const { loader: working, env } = fakeTransformers();
    const flaky = async () => {
      attempts++;
      if (attempts === 1) throw new Error('offline');
      return working();
    };
    const embedder = localEmbeddings(
      { model: 'Xenova/all-MiniLM-L6-v2', batchSize: 2, cacheDir: '/models' },
      flaky,
    );
    expect(attempts).toBe(0);
    await expect(embedder.embed(['x'])).rejects.toThrow(/offline/);
    const vectors = await embedder.embed(['a', 'b', 'c']);
    expect(vectors).toHaveLength(3);
    // Non-E5 models get no prefix.
    expect(vectors[0]).toEqual([1, 1]);
    expect(env.cacheDir).toBe('/models');
    expect(attempts).toBe(2);
  });
});
