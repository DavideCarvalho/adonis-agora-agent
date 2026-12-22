import { randomBytes } from 'node:crypto';
import { CoalescedWrites } from './coalesced-writes.js';
import { interruptible, untilAborted } from './interruptible.js';
import type { RedisStreamClient } from './redis-stream-client.js';
import type { SinkWriter, StreamFrame, TokenStreamSink } from './spi/token-stream-sink.js';

/** Marker stored at the state key once a run's stream has finished. */
const ENDED = 'ended';

/** Default TTL (seconds) for a run's Redis keys: 1h — a generous reconnect/replay window past finish. */
const DEFAULT_TTL_SECONDS = 3600;

/** Window (ms) consecutive deltas are gathered over before they are pushed as one list element. */
const FLUSH_MS = 50;

/**
 * How long a subscriber waits without a message before it reads the list again on its own: keys
 * that expire publish nothing, and this is how it learns that the run it follows is gone.
 */
const IDLE_CHECK_MS = 60_000;

/**
 * Property of a stored element holding its write id: this process's id and a counter, so no two
 * elements ever written are the same string — a list that started over never reads as the one a
 * subscriber was following, even when it repeats the same frames.
 */
const WRITE_ID = '#';

/** Version of the frame carried in a publish message (see {@link StreamPayload}). */
const PAYLOAD_VERSION = 1;

/**
 * What the writer publishes for a frame: the element's write id (`i`), the element as stored (`e`)
 * and the write id of the element before it in the list (`p`, `null` for the first). A live
 * subscriber whose last read element is `p` yields `e` straight from the message — no `LRANGE` per
 * frame — while one that missed something (attached late, a list that started over, an older writer
 * that publishes plain `'chunk'`) reads the list as before. `e` is exactly the stored element, so
 * the subscriber's write-id bookkeeping is the same either way.
 */
interface StreamPayload {
  v: typeof PAYLOAD_VERSION;
  p: string | null;
  i: string;
  e: string;
}

const processId = randomBytes(6).toString('base64url');
let writeCount = 0;

/** `frame` as a list element, stamped with a write id no other element has. */
function encodeElement(frame: StreamFrame): { encoded: string; id: string } {
  writeCount += 1;
  const id = `${processId}.${writeCount.toString(36)}`;
  return { id, encoded: `${JSON.stringify(frame).slice(0, -1)},"${WRITE_ID}":"${id}"}` };
}

/** The frame a list element holds and its write id (when it has one). */
function decodeStored(encoded: string): { frame: StreamFrame; id: string | undefined } {
  const parsed = JSON.parse(encoded) as StreamFrame & { [WRITE_ID]?: unknown };
  const raw = parsed[WRITE_ID];
  const id = typeof raw === 'string' ? raw : undefined;
  if (raw !== undefined) delete parsed[WRITE_ID];
  return { frame: parsed as StreamFrame, id };
}

/** The frame payload of a publish message, or `null` when it is a legacy/plain message. */
function parsePayload(message: string): StreamPayload | null {
  if (!message.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(message) as Partial<StreamPayload> | null;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      parsed.v !== PAYLOAD_VERSION ||
      typeof parsed.i !== 'string' ||
      typeof parsed.e !== 'string' ||
      (parsed.p !== null && typeof parsed.p !== 'string')
    ) {
      return null;
    }
    return { v: PAYLOAD_VERSION, p: parsed.p, i: parsed.i, e: parsed.e };
  } catch {
    return null;
  }
}

export interface RedisTokenStreamSinkOptions {
  /** Key/channel namespace. Defaults to `agent:stream`. Keys are `${keyPrefix}:${runId}:...`. */
  keyPrefix?: string;
  /**
   * TTL (seconds) applied to a run's `chunks`/`state` keys so they self-expire — the framework never
   * calls {@link RedisTokenStreamSink.close}, so without this the replay buffer would accumulate in
   * Redis forever. The TTL is a sliding window refreshed while the run writes (on its first frame,
   * at most once per half TTL while it keeps writing, and when it ends), so a long run stays alive
   * and a crashed run (that never `end`s) still expires. Defaults to 3600 (1h). Set `0` to disable
   * and retain keys until `close()`/manual cleanup (the pre-TTL behaviour).
   */
  ttlSeconds?: number;
}

/**
 * A multi-replica {@link TokenStreamSink} over Redis — the shared-transport counterpart to the default
 * {@link import('./in-process-sink.js').InProcessTokenStreamSink}. The replica running the model turn
 * `open`s the writer and appends each token chunk to a Redis LIST (`${keyPrefix}:${runId}:chunks`) so
 * ANY replica can replay the whole stream so far (the same late-subscriber/reconnect guarantee the
 * in-process sink gives, but shared across pods), and PUBLISHes to a per-run channel
 * (`${keyPrefix}:${runId}`) to wake live subscribers. The run's terminal state lives in a marker key
 * (`${keyPrefix}:${runId}:state`), so an SSE handler on ANOTHER replica that subscribes after the run
 * finished still sees the ending and closes the stream.
 *
 * Consecutive deltas written within 50 ms — answer text, reasoning, one tool call's argument text —
 * are pushed as ONE frame holding their concatenation, and each push is one round trip when the
 * client offers {@link RedisStreamClient.append}. Every reader appends those deltas, so the text a
 * client renders is unchanged; the list is the run's stream, so every replica numbers its SSE events
 * the same. A process that dies within that window loses the gathered delta from the LIVE stream
 * (the persisted message is unaffected).
 *
 * A subscriber reads the terminal marker once when it attaches and otherwise waits for the `end`
 * message. A published chunk carries the frame, so a live subscriber yields it without reading the
 * list; the list is read when attaching, when a message does not continue what it has (an older
 * writer's plain `'chunk'`, a second writer, a list that started over), when the idle check fires, and
 * once at the end. It ends when the run's keys expired under it, and starts over from the first
 * element when the list was started again (a run parked past its TTL that then wrote again). Each
 * element carries a write id unique to it, which is how a restarted list is told apart from the one
 * being followed; subscribers strip it, so readers get exactly the frames written.
 *
 * The host supplies a {@link RedisStreamClient} adapter over its own Redis driver; `subscribe` needs a
 * connection in subscriber mode (see the client docs). Wire it with `defineConfig({ sink:
 * tokenSinks.redis({...}) })`, which builds the adapter over `@adonisjs/redis` lazily.
 */
export class RedisTokenStreamSink implements TokenStreamSink {
  private readonly keyPrefix: string;
  private readonly ttlSeconds: number;
  private readonly writes: CoalescedWrites;
  /** Write id of the last element each run's writer appended: the `p` of its next payload. */
  private readonly lastElement = new Map<string, string>();
  /** When the chunks key's TTL was last (re)set for a run (epoch ms). */
  private readonly ttlRefreshedAt = new Map<string, number>();

  constructor(
    private readonly client: RedisStreamClient,
    options: RedisTokenStreamSinkOptions = {},
  ) {
    this.keyPrefix = options.keyPrefix ?? 'agent:stream';
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    this.writes = new CoalescedWrites(FLUSH_MS, (runId, frame) => this.append(runId, frame));
  }

  /** Refresh the TTL on `key` (no-op when TTL is disabled or the client can't `expire`). */
  private async touchTtl(key: string): Promise<void> {
    if (this.ttlSeconds > 0) {
      await this.client.expire?.(key, this.ttlSeconds);
    }
  }

  private chunksKey(runId: string): string {
    return `${this.keyPrefix}:${runId}:chunks`;
  }

  private stateKey(runId: string): string {
    return `${this.keyPrefix}:${runId}:state`;
  }

  private channel(runId: string): string {
    return `${this.keyPrefix}:${runId}`;
  }

  /** Push one frame and wake the subscribers, or (`null`) mark the run ended. */
  private async append(runId: string, frame: StreamFrame | null): Promise<void> {
    const chunks = this.chunksKey(runId);
    if (frame === null) {
      const state = this.stateKey(runId);
      const channel = this.channel(runId);
      if (this.client.finish !== undefined) {
        await this.client.finish(state, ENDED, chunks, channel, this.ttlSeconds, 'end');
      } else {
        await this.client.set(state, ENDED);
        await this.touchTtl(state);
        await this.touchTtl(chunks);
        await this.client.publish(channel, 'end');
      }
      this.lastElement.delete(runId);
      this.ttlRefreshedAt.delete(runId);
      return;
    }
    const { encoded, id } = encodeElement(frame);
    const channel = this.channel(runId);
    const payload = JSON.stringify({
      v: PAYLOAD_VERSION,
      p: this.lastElement.get(runId) ?? null,
      i: id,
      e: encoded,
    } satisfies StreamPayload);
    const now = Date.now();
    const lastRefresh = this.ttlRefreshedAt.get(runId);
    // The TTL is a sliding window, but one EXPIRE per frame is a billable command per frame: setting
    // it on the first frame and at most once per half TTL keeps a writing run alive just the same.
    const refreshTtl =
      this.ttlSeconds > 0 &&
      (lastRefresh === undefined || now - lastRefresh >= (this.ttlSeconds * 1000) / 2);
    const ttl = refreshTtl ? this.ttlSeconds : 0;
    if (this.client.append !== undefined) {
      await this.client.append(chunks, encoded, ttl, channel, payload);
    } else {
      await this.client.rpush(chunks, encoded);
      if (ttl > 0) await this.touchTtl(chunks);
      await this.client.publish(channel, payload);
    }
    if (refreshTtl) this.ttlRefreshedAt.set(runId, now);
    this.lastElement.set(runId, id);
  }

  open(runId: string): SinkWriter {
    return {
      write: (frame: StreamFrame) => this.writes.write(runId, frame),
      flush: () => this.writes.flush(runId),
      end: () => this.writes.end(runId),
    };
  }

  subscribe(runId: string): AsyncIterable<StreamFrame> {
    return interruptible((signal) => this.follow(runId, signal));
  }

  private async *follow(runId: string, signal: AbortSignal): AsyncGenerator<StreamFrame> {
    let resolveWake: (() => void) | null = null;
    const wakeUp = () => {
      const resolve = resolveWake;
      resolveWake = null;
      resolve?.();
    };
    let ended = false;
    let needsDrain = true;
    // Frame payloads received in publish order that have not been yielded or discarded yet.
    const pending: StreamPayload[] = [];
    const onMessage = (message: string) => {
      if (message === 'end') {
        ended = true;
        // One last read of the list, so a frame whose publish was lost (a failed pipeline, an older
        // writer that never put the frame in the message) is still delivered before returning.
        needsDrain = true;
        wakeUp();
        return;
      }
      const payload = parsePayload(message);
      if (payload === null) {
        // An older writer publishes plain `'chunk'`: read the list as before.
        needsDrain = true;
      } else {
        pending.push(payload);
      }
      wakeUp();
    };
    const key = this.chunksKey(runId);
    const unsubscribe = await this.client.subscribe(this.channel(runId), onMessage);
    try {
      // A run that ended before this subscription existed publishes no `end` for it.
      if (await this.hasEnded(runId)) ended = true;
      let index = 0;
      // The last element read, read again with every drain so a list that is not the one read
      // (expired, or started over) is noticed. Elements carry a write id, so the comparison holds
      // even when the restarted run writes the same frames; elements without one are compared as
      // they are.
      let last: string | undefined;
      let lastId: string | undefined;
      while (!signal.aborted) {
        // Arm the wake before any await, so a publish arriving mid-drain is never lost.
        const wake = new Promise<void>((resolve) => {
          resolveWake = resolve;
        });
        let didDrain = false;
        let drainedCount = 0;
        if (needsDrain) {
          didDrain = true;
          needsDrain = false;
          const chunks = await this.client.lrange(key, index === 0 ? 0 : index - 1, -1);
          let fresh = chunks;
          if (index > 0) {
            if (chunks[0] !== last) {
              if ((await this.client.lrange(key, 0, 0)).length === 0) return;
              index = 0;
              last = undefined;
              lastId = undefined;
              continue;
            }
            fresh = chunks.slice(1);
          }
          const drainedIds = new Set<string>();
          for (const encoded of fresh) {
            const { frame, id } = decodeStored(encoded);
            index += 1;
            last = encoded;
            lastId = id;
            if (id !== undefined) drainedIds.add(id);
            drainedCount += 1;
            yield frame;
          }
          // Payloads for elements this drain already yielded have been delivered.
          while (pending.length > 0) {
            const head = pending[0];
            if (head === undefined || !drainedIds.has(head.i)) break;
            pending.shift();
          }
        }
        // A payload that continues exactly from the last element read is yielded without a read.
        while (pending.length > 0) {
          const next = pending[0] as StreamPayload;
          const expected = index === 0 ? null : lastId;
          if (expected === undefined || next.p !== expected) break;
          pending.shift();
          const { frame, id } = decodeStored(next.e);
          index += 1;
          last = next.e;
          lastId = id ?? next.i;
          yield frame;
        }
        if (pending.length > 0) {
          // The next payload does not continue what we have: read the list to catch up. When a
          // drain just read the whole list and found nothing new, the payload is stale (already
          // delivered before this subscription) and is dropped.
          if (didDrain && drainedCount === 0) pending.shift();
          else needsDrain = true;
          continue;
        }
        if (needsDrain) continue;
        if (ended) return;
        if (signal.aborted) break;
        let idle: ReturnType<typeof setTimeout> | undefined;
        const quiet = new Promise<void>((resolve) => {
          idle = setTimeout(() => {
            // Keys that expire publish nothing: look again on our own now and then.
            needsDrain = true;
            resolve();
          }, IDLE_CHECK_MS);
          idle.unref?.();
        });
        await untilAborted(Promise.race([wake, quiet]), signal);
        clearTimeout(idle);
      }
    } finally {
      await unsubscribe();
    }
  }

  async has(runId: string): Promise<boolean> {
    if ((await this.client.get(this.stateKey(runId))) !== null) return true;
    return (await this.client.lrange(this.chunksKey(runId), 0, 0)).length > 0;
  }

  async close(runId: string): Promise<void> {
    await this.writes.discard(runId);
    this.lastElement.delete(runId);
    this.ttlRefreshedAt.delete(runId);
    await this.client.del(this.chunksKey(runId), this.stateKey(runId));
  }

  private async hasEnded(runId: string): Promise<boolean> {
    const raw = await this.client.get(this.stateKey(runId));
    return raw === ENDED;
  }
}
