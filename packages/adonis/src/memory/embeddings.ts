import { openAiEmbeddings } from '../rag/openai-embeddings.js';
import type { EmbeddingProvider } from '../spi/embedding-provider.js';
import {
  driveModelCache,
  type LocalModelCacheOptions,
  type ModelCacheDisk,
  type TransformersCustomCache,
} from './model-cache.js';

/**
 * Who turns memories into vectors — the memory engine owns this, the way Hindsight does: add
 * `memoryEngine` and recall is semantic out of the box, with no embedder to wire.
 *
 * - `'auto'` (default): `'local'` when `@huggingface/transformers` is installed, else `'openai'`
 *   when `OPENAI_API_KEY` is set, else boot fails saying how to enable one (`false` opts out).
 * - `'local'`: an ONNX model in this process (`Xenova/multilingual-e5-small`, 384 dims,
 *   multilingual) — no API key, no per-call cost. Needs `@huggingface/transformers`; the model is
 *   downloaded from Hugging Face on first use (set `cacheDir` to keep it across deploys).
 * - `'openai'` / `'openrouter'`: the OpenAI-compatible `/embeddings` endpoint
 *   (`text-embedding-3-small` by default), key from `OPENAI_API_KEY` / `OPENROUTER_API_KEY`.
 * - `{ provider: 'tei', url }`: a Hugging Face Text Embeddings Inference server.
 * - any {@link EmbeddingProvider} (or a factory) for everything else; give it a `model` property
 *   (or use `{ provider: 'custom', embedder, model }`) so stored vectors are stamped with it.
 * - `false`: no embeddings — recall runs lexical + graph + temporal only.
 *
 * Every vector is stored with the model that produced it, and recall only compares vectors of the
 * current model: switching models never mixes spaces. `MemoryService.reembed()` migrates the old
 * ones (Hindsight's `hindsight-admin reembed`).
 */
export type MemoryEmbeddingsSetting =
  | 'auto'
  | 'local'
  | 'openai'
  | 'openrouter'
  | false
  | ({ provider: 'local' } & LocalEmbeddingsOptions)
  | ({ provider: 'openai' | 'openrouter' } & RemoteEmbeddingsOptions)
  | { provider: 'tei'; url: string; model?: string; apiKey?: string }
  | { provider: 'custom'; embedder: EmbeddingProvider; model: string }
  | EmbeddingProvider
  | (() => EmbeddingProvider | Promise<EmbeddingProvider>);

export interface RemoteEmbeddingsOptions {
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  dimensions?: number;
  headers?: Record<string, string>;
}

export interface LocalEmbeddingsOptions {
  /** Hugging Face model id with ONNX weights. Default `Xenova/multilingual-e5-small`. */
  model?: string;
  /** Where downloaded models are cached (transformers.js `env.cacheDir`). Shorthand for `cache.dir`. */
  cacheDir?: string;
  /**
   * Keep the model across deploys on an AdonisJS Drive disk (S3, GCS…):
   * `{ disk: 's3', prefix: 'agent-models' }`. Downloaded once from Hugging Face, then pulled
   * from the disk into a local folder (`dir`, default the OS temp dir) on each new container.
   * A disk name needs `@adonisjs/drive`; any flydrive `Disk`-like object works too.
   */
  cache?: LocalModelCacheOptions;
  /** Weight precision (`'fp32'`, `'fp16'`, `'q8'`…). Default `'q8'` — ~4× smaller, near-equal quality. */
  dtype?: string;
  /**
   * Text prepended to every input. Default `'query: '` for E5 models (their documented prefix for
   * symmetric retrieval), `''` otherwise.
   */
  prefix?: string;
  /** Inputs per forward pass. Default 32. */
  batchSize?: number;
}

/** An embedder plus the model id its vectors are stamped with. */
export interface ResolvedMemoryEmbeddings {
  embedder: EmbeddingProvider;
  model: string;
}

export const DEFAULT_LOCAL_EMBEDDING_MODEL = 'Xenova/multilingual-e5-small';
export const DEFAULT_REMOTE_EMBEDDING_MODEL = 'text-embedding-3-small';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export class MemoryEmbeddingsConfigError extends Error {
  constructor(message: string) {
    super(`[@adonis-agora/agent] memoryEngine.embeddings: ${message}`);
    this.name = 'MemoryEmbeddingsConfigError';
  }
}

export interface TransformersEnv {
  cacheDir?: string | null;
  useCustomCache?: boolean;
  customCache?: TransformersCustomCache | null;
}

interface TransformersModuleLike {
  pipeline: (
    task: 'feature-extraction',
    model: string,
    options?: Record<string, unknown>,
  ) => Promise<
    (
      texts: string[],
      options: { pooling: 'mean'; normalize: boolean },
    ) => Promise<{
      tolist(): number[][];
    }>
  >;
  env?: TransformersEnv;
}

type TransformersLoader = () => Promise<TransformersModuleLike>;

const loadTransformers: TransformersLoader = async () =>
  (await import(
    /* @vite-ignore */ '@huggingface/transformers' as string
  )) as unknown as TransformersModuleLike;

/**
 * Linux without glibc (Alpine / musl)? onnxruntime-node ships glibc binaries only, so the local model
 * cannot load there — `'auto'` skips it instead of failing on the first embed.
 */
export function isMuslLinux(): boolean {
  if (process.platform !== 'linux') return false;
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } };
  return !report?.header?.glibcVersionRuntime;
}

/** Is `@huggingface/transformers` installed? (Decides `'auto'`.) */
export async function hasLocalEmbeddingRuntime(
  loader: TransformersLoader = loadTransformers,
): Promise<boolean> {
  try {
    await loader();
    return true;
  } catch {
    return false;
  }
}

/** Points transformers.js at the folder or Drive disk where models are kept. */
export function applyModelCache(
  env: TransformersEnv | undefined,
  options: { cacheDir?: string; cache?: LocalModelCacheOptions },
): void {
  const dir = options.cache?.dir ?? options.cacheDir;
  const disk = options.cache?.disk;
  if (typeof disk === 'string') {
    throw new MemoryEmbeddingsConfigError(
      `cache.disk '${disk}' is a Drive disk name: set it in config/agent.ts (which reads @adonisjs/drive) or pass the Disk itself.`,
    );
  }
  if (!env) return;
  if (disk !== undefined) {
    env.useCustomCache = true;
    env.customCache = driveModelCache({ disk, dir, prefix: options.cache?.prefix });
  } else if (dir) {
    env.cacheDir = dir;
  }
}

/**
 * In-process embeddings over transformers.js (ONNX). The pipeline loads once, lazily, on the first
 * `embed` — boot never downloads a model. Vectors are mean-pooled and L2-normalized.
 */
export function localEmbeddings(
  options: LocalEmbeddingsOptions = {},
  loader: TransformersLoader = loadTransformers,
): EmbeddingProvider & { readonly model: string } {
  const model = options.model ?? DEFAULT_LOCAL_EMBEDDING_MODEL;
  const prefix = options.prefix ?? (/e5/i.test(model) ? 'query: ' : '');
  const batchSize = Math.max(1, options.batchSize ?? 32);
  let extractor: ReturnType<TransformersModuleLike['pipeline']> | undefined;

  const getExtractor = () => {
    extractor ??= (async () => {
      let transformers: TransformersModuleLike;
      try {
        transformers = await loader();
      } catch (error) {
        throw new MemoryEmbeddingsConfigError(
          `'local' embeddings need @huggingface/transformers (pnpm add @huggingface/transformers). ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      applyModelCache(transformers.env, options);
      return transformers.pipeline('feature-extraction', model, { dtype: options.dtype ?? 'q8' });
    })();
    // A failed load (no network, bad model id) must not poison every later call.
    extractor.catch(() => {
      extractor = undefined;
    });
    return extractor;
  };

  return {
    model,
    async embed(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const run = await getExtractor();
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize).map((text) => `${prefix}${text}`);
        const output = await run(batch, { pooling: 'mean', normalize: true });
        vectors.push(...output.tolist());
      }
      return vectors;
    },
  };
}

function remote(
  kind: 'openai' | 'openrouter' | 'tei',
  options: RemoteEmbeddingsOptions & { url?: string },
  env: Record<string, string | undefined>,
): ResolvedMemoryEmbeddings {
  const model =
    options.model ??
    (kind === 'openrouter'
      ? `openai/${DEFAULT_REMOTE_EMBEDDING_MODEL}`
      : DEFAULT_REMOTE_EMBEDDING_MODEL);
  const apiKey =
    options.apiKey ??
    (kind === 'openai'
      ? env.OPENAI_API_KEY
      : kind === 'openrouter'
        ? env.OPENROUTER_API_KEY
        : undefined);
  if ((kind === 'openai' || kind === 'openrouter') && !apiKey) {
    throw new MemoryEmbeddingsConfigError(
      `'${kind}' needs an API key (${kind === 'openai' ? 'OPENAI_API_KEY' : 'OPENROUTER_API_KEY'} or apiKey).`,
    );
  }
  const baseUrl =
    kind === 'tei'
      ? `${(options.url ?? '').replace(/\/+$/, '')}/v1`
      : (options.baseUrl ?? (kind === 'openrouter' ? OPENROUTER_BASE_URL : undefined));
  return {
    embedder: openAiEmbeddings({
      model,
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(options.dimensions !== undefined ? { dimensions: options.dimensions } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
    }),
    // The dimensions are part of the vector space: two widths of one model are different spaces.
    model: `${kind}:${model}${options.dimensions !== undefined ? `@${options.dimensions}` : ''}`,
  };
}

function modelOf(embedder: EmbeddingProvider): string {
  const candidate = embedder as { model?: unknown; modelId?: unknown };
  const name = typeof candidate.model === 'string' ? candidate.model : candidate.modelId;
  return typeof name === 'string' && name.length > 0 ? `custom:${name}` : 'custom';
}

export interface ResolveMemoryEmbeddingsDeps {
  env?: Record<string, string | undefined>;
  loader?: TransformersLoader;
  /** Override the Alpine/musl detection (tests). */
  musl?: boolean;
  /** Turns a Drive disk name (`cache.disk: 's3'`) into the disk. Wired to `@adonisjs/drive` by the provider. */
  resolveDisk?: (name: string) => Promise<ModelCacheDisk>;
}

/**
 * Turns the `embeddings` setting into an embedder + model id. `null` means embeddings are off
 * (`false`). Throws {@link MemoryEmbeddingsConfigError} when the setting cannot be honored, at boot.
 */
export async function resolveMemoryEmbeddings(
  setting: MemoryEmbeddingsSetting = 'auto',
  deps: ResolveMemoryEmbeddingsDeps = {},
): Promise<ResolvedMemoryEmbeddings | null> {
  const env = deps.env ?? process.env;
  const loader = deps.loader ?? loadTransformers;
  const musl = deps.musl ?? isMuslLinux();
  if (setting === false) return null;

  if (setting === 'auto') {
    if (!musl && (await hasLocalEmbeddingRuntime(loader))) {
      return resolveMemoryEmbeddings('local', deps);
    }
    if (env.OPENAI_API_KEY) return resolveMemoryEmbeddings('openai', deps);
    throw new MemoryEmbeddingsConfigError(
      `no embedder available for 'auto'.${musl ? ' (The local model cannot run on Alpine/musl: onnxruntime-node ships glibc binaries only — use a Debian/Ubuntu-based image for it.)' : ''} Install @huggingface/transformers for local embeddings (no API key), set OPENAI_API_KEY, choose a provider ('openai' | 'openrouter' | { provider: 'tei', url }), pass your own EmbeddingProvider, or set \`embeddings: false\` to recall without semantic search.`,
    );
  }

  if (setting === 'local') return resolveMemoryEmbeddings({ provider: 'local' }, deps);
  if (setting === 'openai' || setting === 'openrouter') return remote(setting, {}, env);

  if (typeof setting === 'function') {
    const embedder = await setting();
    return { embedder, model: modelOf(embedder) };
  }

  if ('provider' in setting && typeof setting.provider === 'string') {
    switch (setting.provider) {
      case 'local': {
        if (musl) {
          throw new MemoryEmbeddingsConfigError(
            "'local' cannot run on Alpine/musl: onnxruntime-node ships glibc binaries only. Use a Debian/Ubuntu-based image, or 'openai' / 'openrouter' / { provider: 'tei', url }.",
          );
        }
        if (!(await hasLocalEmbeddingRuntime(loader))) {
          throw new MemoryEmbeddingsConfigError(
            "'local' needs @huggingface/transformers (pnpm add @huggingface/transformers).",
          );
        }
        let cache = setting.cache;
        if (typeof cache?.disk === 'string') {
          if (!deps.resolveDisk) {
            throw new MemoryEmbeddingsConfigError(
              `cache.disk '${cache.disk}' needs @adonisjs/drive (node ace add @adonisjs/drive), or pass the Disk itself.`,
            );
          }
          cache = { ...cache, disk: await deps.resolveDisk(cache.disk) };
        }
        const embedder = localEmbeddings({ ...setting, ...(cache ? { cache } : {}) }, loader);
        return { embedder, model: `local:${embedder.model}` };
      }
      case 'openai':
      case 'openrouter':
        return remote(setting.provider, setting, env);
      case 'tei':
        if (!setting.url) throw new MemoryEmbeddingsConfigError("'tei' needs a `url`.");
        return remote('tei', { ...setting, model: setting.model ?? 'tei' }, env);
      case 'custom':
        return { embedder: setting.embedder, model: `custom:${setting.model}` };
    }
  }

  const embedder = setting as EmbeddingProvider;
  if (typeof embedder.embed !== 'function') {
    throw new MemoryEmbeddingsConfigError('unrecognized setting.');
  }
  return { embedder, model: modelOf(embedder) };
}
