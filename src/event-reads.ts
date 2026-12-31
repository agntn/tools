import { EventsError } from "@modelcontextprotocol/server/ext/events";

/** Non-secret labels for one authorized view of a source. */
export interface EventReadKey {
  readonly provider: string;
  readonly target: string;
  readonly filters: string;
  readonly scope: string;
}

/** A null cursor asks for the current position. */
export interface EventCheckContext {
  readonly principal: string | null;
  readonly cursor: string | null;
  readonly maxEvents: number;
  readonly maxAgeMs?: number;
  readonly signal: AbortSignal;
}

/** A provider's minimum wait applies even to another page. */
export interface EventBackoff {
  readonly retryAfterMs: number;
}

/** Reserve a backoff slot for each active read, even when they all finish together. */
const MAX_TRACKED_READS = 1024;

type ReadContext = EventCheckContext & { readonly name: string };

function keys(view: EventReadKey | undefined, ctx: ReadContext) {
  if (!view) return undefined;
  const { provider, scope, target, filters } = view;
  const labels = [provider, scope, target, filters];
  if (!labels.every((value) => typeof value === "string" && value.trim() !== "")) return undefined;
  const quota = JSON.stringify([provider, scope, ctx.principal]);
  const page = JSON.stringify([
    ctx.name,
    quota,
    target,
    filters,
    ctx.cursor,
    ctx.maxEvents,
    ctx.maxAgeMs,
  ]);
  return { quota, page };
}

/** Remove a cancelled reader even if the provider never settles. */
class Flight<T> {
  readonly #upstream = new AbortController();
  readonly #readers = new Set<PromiseWithResolvers<T>>();

  join(signal: AbortSignal, release: () => void) {
    const reader = Promise.withResolvers<T>();
    const abort = () => {
      if (!this.#readers.delete(reader)) return;
      reader.reject(signal.reason);
      if (this.#readers.size === 0) {
        release();
        this.#upstream.abort();
      }
    };
    this.#readers.add(reader);
    signal.addEventListener("abort", abort, { once: true });
    return reader.promise.finally(() => signal.removeEventListener("abort", abort));
  }

  async run(start: (signal: AbortSignal) => Promise<T>, release: () => void) {
    try {
      const page = await start(this.#upstream.signal);
      for (const reader of this.#readers) reader.resolve(page);
    } catch (error) {
      for (const reader of this.#readers) reader.reject(error);
    } finally {
      if (!this.#upstream.signal.aborted) release();
      this.#readers.clear();
    }
  }
}

/** No page cache: the same cursor can have new results on the next poll. */
export class EventReads<T extends object> {
  readonly #pending = new Map<string, Flight<T | EventBackoff>>();
  readonly #backoff = new Map<string, number>();
  /** A cancelled read can still return a rate limit before it settles. */
  #active = 0;

  async read(
    view: () => EventReadKey | undefined,
    ctx: ReadContext,
    check: (signal: AbortSignal) => Promise<T | EventBackoff>,
  ): Promise<T | EventBackoff> {
    ctx.signal.throwIfAborted();
    let key;
    try {
      key = keys(view(), ctx);
    } catch {
      ctx.signal.throwIfAborted();
      throw new Error("Event source failed to identify a shared read");
    }
    if (!key) return await check(ctx.signal);
    const { quota, page } = key;
    const release = () => this.#pending.delete(page);
    const pending = this.#pending.get(page);
    if (pending) return await pending.join(ctx.signal, release);
    const retryAfterMs = this.#remaining(quota);
    if (retryAfterMs > 0) return { retryAfterMs };

    const flight = new Flight<T | EventBackoff>();
    this.#pending.set(page, flight);
    const answer = flight.join(ctx.signal, release);
    this.#active++;
    void flight.run(async (signal) => {
      try {
        const result = await check(signal);
        if ("retryAfterMs" in result) {
          const until = Date.now() + result.retryAfterMs;
          this.#backoff.set(quota, Math.max(until, this.#backoff.get(quota) ?? 0));
        }
        return result;
      } finally {
        this.#active--;
      }
    }, release);
    return await answer;
  }

  #remaining(quota: string) {
    const now = Date.now();
    const until = this.#backoff.get(quota);
    if (until !== undefined) {
      if (until > now) return until - now;
      this.#backoff.delete(quota);
    }
    const available = MAX_TRACKED_READS - this.#active;
    if (this.#backoff.size >= available) {
      for (const [key, deadline] of this.#backoff) {
        if (deadline <= now) this.#backoff.delete(key);
      }
      if (this.#backoff.size >= available) {
        throw new EventsError("resourceExhausted", "Event read limit reached", {
          limit: "eventReads",
          max: MAX_TRACKED_READS,
        });
      }
    }
    return 0;
  }
}
