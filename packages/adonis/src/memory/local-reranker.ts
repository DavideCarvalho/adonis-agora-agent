import type { Reranker } from '../spi/reranker.js';
import { applyModelCache, isMuslLinux, type TransformersEnv } from './embeddings.js';
import type { LocalModelCacheOptions, ModelCacheDisk } from './model-cache.js';

export interface LocalRerankerOptions {
  /** Hugging Face cross-encoder with ONNX weights. Default `Xenova/bge-reranker-base` (~280 MB). */
  model?: string;
  /** Where downloaded models are cached. Shorthand for `cache.dir`. */
  cacheDir?: string;
  /** Keep the model across deploys on a Drive disk, like `embeddings`' `cache`. */
  cache?: LocalModelCacheOptions;
  /** Weight precision. Default `'q8'`. */
  dtype?: string;
}

/**
 * - `'local'` / `{ provider: 'local' }`: a cross-encoder in this process, no key and no per-call
 *   cost. Needs `@huggingface/transformers`.
 * - any {@link Reranker}, such as `HttpReranker`.
 */
export type MemoryRerankerSetting =
  | 'local'
  | ({ provider: 'local' } & LocalRerankerOptions)
  | Reranker;

export const DEFAULT_LOCAL_RERANKER_MODEL = 'Xenova/bge-reranker-base';

interface RerankerModuleLike {
  AutoTokenizer: {
    from_pretrained(
      model: string,
    ): Promise<
      (
        texts: string[],
        options: { text_pair: string[]; padding: boolean; truncation: boolean },
      ) => unknown
    >;
  };
  AutoModelForSequenceClassification: {
    from_pretrained(
      model: string,
      options: { dtype: string },
    ): Promise<(inputs: unknown) => Promise<{ logits: { tolist(): number[][] } }>>;
  };
  env?: TransformersEnv;
}

type RerankerLoader = () => Promise<RerankerModuleLike>;

const loadTransformers: RerankerLoader = async () =>
  (await import(
    /* @vite-ignore */ '@huggingface/transformers' as string
  )) as unknown as RerankerModuleLike;

/** A cross-encoder over transformers.js (ONNX), loaded on the first rerank. */
export function localReranker(
  options: LocalRerankerOptions = {},
  loader: RerankerLoader = loadTransformers,
): Reranker {
  const model = options.model ?? DEFAULT_LOCAL_RERANKER_MODEL;
  let scorer: Promise<(query: string, texts: string[]) => Promise<number[]>> | undefined;

  const load = async () => {
    const transformers = await loader();
    applyModelCache(transformers.env, options);
    const tokenizer = await transformers.AutoTokenizer.from_pretrained(model);
    const network = await transformers.AutoModelForSequenceClassification.from_pretrained(model, {
      dtype: options.dtype ?? 'q8',
    });
    return async (query: string, texts: string[]) => {
      const inputs = tokenizer(
        texts.map(() => query),
        { text_pair: texts, padding: true, truncation: true },
      );
      const { logits } = await network(inputs);
      return logits.tolist().map((row) => row[0] ?? 0);
    };
  };

  return {
    async rerank(query, passages, { topK = passages.length } = {}) {
      if (passages.length === 0) return [];
      scorer ??= load();
      // A failed load (no network, bad model id) must not poison every later call.
      scorer.catch(() => {
        scorer = undefined;
      });
      const scores = await (await scorer)(
        query,
        passages.map((passage) => passage.text),
      );
      return passages
        .map((passage, index) => ({ ...passage, score: scores[index] ?? 0 }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
    },
  };
}

/** Whether the setting asks for the built-in one; a reranker of yours may have a `provider` too. */
export function isLocalReranker(
  setting: MemoryRerankerSetting,
): setting is 'local' | ({ provider: 'local' } & LocalRerankerOptions) {
  return setting === 'local' || ('provider' in setting && setting.provider === 'local');
}

/** Turns the `reranker` setting into a reranker, failing at boot when `'local'` cannot run. */
export async function resolveMemoryReranker(
  setting: MemoryRerankerSetting | undefined,
  deps: {
    resolveDisk?: (name: string) => Promise<ModelCacheDisk>;
    loader?: RerankerLoader;
    musl?: boolean;
  } = {},
): Promise<Reranker | undefined> {
  if (setting === undefined) return undefined;
  if (!isLocalReranker(setting)) return setting;
  const options: LocalRerankerOptions = setting === 'local' ? {} : setting;
  if (deps.musl ?? isMuslLinux()) {
    throw new Error(
      "[@adonis-agora/agent] memoryEngine.reranker: 'local' cannot run on Alpine/musl: onnxruntime-node ships glibc binaries only. Use a Debian/Ubuntu-based image, or an HttpReranker.",
    );
  }
  const loader = deps.loader ?? loadTransformers;
  try {
    await loader();
  } catch {
    throw new Error(
      "[@adonis-agora/agent] memoryEngine.reranker: 'local' needs @huggingface/transformers (pnpm add @huggingface/transformers).",
    );
  }
  const disk = options.cache?.disk;
  if (typeof disk !== 'string') return localReranker(options, loader);
  if (!deps.resolveDisk) {
    throw new Error(
      `[@adonis-agora/agent] memoryEngine.reranker: cache.disk '${disk}' needs @adonisjs/drive (node ace add @adonisjs/drive), or pass the Disk itself.`,
    );
  }
  return localReranker(
    { ...options, cache: { ...options.cache, disk: await deps.resolveDisk(disk) } },
    loader,
  );
}
