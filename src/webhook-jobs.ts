import {
  EventsError,
  type WebhookSubscriptionStore,
  type WebhookSender,
  type WebhookSendOutcome,
} from "@modelcontextprotocol/server/ext/events";
import {
  createEventRegistry,
  type EventDefinition,
  type EventOptions,
  type EventPage,
  type EventWebhook,
  type RegisteredEvent,
} from "./events.ts";
import { fitsWebhook, messages, preparePost } from "./events/dispatch.ts";
import { jobStore, type Claim, type Database, type Job, type Store } from "./events/job-store.ts";
import { guardedSender } from "./events/webhook.ts";

export interface WebhookJobsOptions {
  readonly database: Readonly<Database>;
  readonly key: CryptoKey;
  readonly events: readonly EventDefinition[];
  readonly getPrincipal: NonNullable<EventOptions["getPrincipal"]>;
  readonly webhook: Pick<EventWebhook, "profile" | "ttlMs" | "sender" | "onError">;
  readonly intervalMs: number;
  readonly retryMs?: number;
  readonly leaseMs?: number;
}

type Checkpoint = Omit<Job, "grant">;
type Run = { readonly limit: number; readonly signal: AbortSignal };

function positive(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`Expected a positive ${name}`);
  return value;
}

/** Leave room for escaped payloads and an SDK gap in a single D1 row. */
const pageSize = 3;

function replay(page: EventPage<unknown>, floor?: number) {
  if (floor === undefined) return page;
  const events = page.events.filter(
    (event) => !event.timestamp || Date.parse(event.timestamp) >= floor,
  );
  return events.length === page.events.length ? page : { ...page, events, truncated: true };
}

function pageState(
  page: EventPage<unknown>,
  from: string | null,
  source: { readonly name: string; readonly openai: boolean; readonly interval: number },
): Checkpoint {
  if (from === null) return { cursor: page.cursor };
  /** A local size refusal ends one delivery, just like a remote 413. */
  const batch = Array.from(messages(page, from, source).filter(({ body }) => fitsWebhook(body)));
  if (!batch.length) return { cursor: page.cursor };
  return {
    cursor: from,
    pending: { cursor: page.cursor, messages: batch, delay: nextDelay(page, source.interval) },
  };
}

/**
 * @param options - The SDK runs the opening check. Cron owns subsequent reads and POSTs.
 * @param store - Shared grants and checkpoints.
 * @returns {EventRegistry} The SDK handlers and the same sources for scheduled reads.
 */
function registration(options: WebhookJobsOptions, store: Store) {
  const starts = new WeakSet<AbortSignal>();
  const pages = new Map<string, Checkpoint>();
  const openai = options.webhook.profile === "openai";
  const events = options.events.map(({ name, register }): EventDefinition => ({
    name,
    register(extension, reads) {
      register(extension, {
        ...reads,
        scheduled: {
          start: (signal) => starts.add(signal),
          first: (signal) => starts.delete(signal),
          maxEvents: pageSize,
          checkpoint(id, page, { cursor, maxAgeMs }) {
            const floor = maxAgeMs === undefined ? undefined : Date.now() - maxAgeMs;
            const filtered = replay(page, floor);
            const state = pageState(filtered, cursor, {
              name,
              openai,
              interval: options.intervalMs,
            });
            pages.set(id, { ...state, floor });
            return filtered.truncated === true;
          },
        },
      });
    },
  }));
  const grants: WebhookSubscriptionStore = {
    async get(id) {
      return (await store.get(id))?.grant;
    },
    put(grant) {
      const page = pages.get(grant.id);
      pages.delete(grant.id);
      return store.put(grant, page && { grant, ...page });
    },
    delete: store.delete,
    listByName: store.listByName,
  };
  return createEventRegistry(events, {
    getPrincipal: options.getPrincipal,
    webhook: { ...options.webhook, store: grants },
  });
}

interface Worker {
  readonly sources: readonly RegisteredEvent[];
  readonly send: WebhookSender;
  readonly openai: boolean;
  readonly interval: number;
  readonly retry: number;
}

function ageSince(floor?: number) {
  return floor === undefined ? undefined : Math.max(0, Date.now() - floor);
}

function nextDelay(page: EventPage<unknown>, interval: number) {
  return page.nextPollMs ?? (page.hasMore ? 0 : interval);
}

function shouldRetry(outcome: Readonly<WebhookSendOutcome>) {
  const status = "status" in outcome ? outcome.status : 0;
  return status !== 410 && status !== 413 && (status < 200 || status >= 300);
}

type LoadedClaim = Claim & { readonly job: Job };

async function terminate(claim: LoadedClaim, worker: Worker, signal: AbortSignal) {
  if (worker.openai) return await claim.remove();
  const { code, message } = new EventsError("forbidden", "Event access denied");
  const body = JSON.stringify({ type: "terminated", error: { code, message } });
  const pending = { cursor: null, delay: 0, messages: [{ body, webhookId: crypto.randomUUID() }] };
  const job = { ...claim.job, pending };
  if (!(await claim.save(job))) return false;
  return await flush(claim, job, { worker, signal });
}

async function deliver(claim: LoadedClaim, worker: Worker, signal: AbortSignal) {
  const { job } = claim;
  const { grant } = job;
  if (grant.expiresAt <= Date.now()) return await claim.remove();
  if (job.pending) return await flush(claim, job, { worker, signal });
  const source = worker.sources.find((entry) => entry.name === grant.name);
  if (!source) throw new Error("Unregistered webhook source");
  const result = await source.check(grant.arguments, {
    principal: grant.principal,
    cursor: job.cursor,
    maxEvents: pageSize,
    maxAgeMs: ageSince(job.floor),
    signal,
  });
  signal.throwIfAborted();
  if ("forbidden" in result) return await terminate(claim, worker, signal);
  if ("retryAfterMs" in result) return await claim.save(job, Date.now() + result.retryAfterMs);
  const next = {
    grant,
    floor: job.floor,
    ...pageState(replay(result, job.floor), job.cursor, {
      name: grant.name,
      openai: worker.openai,
      interval: worker.interval,
    }),
  };
  if (!next.pending) return await claim.save(next, Date.now() + nextDelay(result, worker.interval));
  if (!(await claim.save(next))) return false;
  return await flush(claim, next, { worker, signal });
}

async function flush(
  claim: Claim,
  job: Job,
  { worker, signal }: { readonly worker: Worker; readonly signal: AbortSignal },
) {
  const { grant, pending } = job;
  if (!pending) throw new Error("Missing webhook batch");
  for (const [index, message] of pending.messages.entries()) {
    const post = await preparePost(message, { grant, signal, sign: true });
    if (!(await claim.active()) || grant.expiresAt <= Date.now()) return false;
    signal.throwIfAborted();
    const outcome = await worker.send(post);
    signal.throwIfAborted();
    if (shouldRetry(outcome)) {
      const remaining = { ...pending, messages: pending.messages.slice(index) };
      return await claim.save({ ...job, pending: remaining }, Date.now() + worker.retry);
    }
    if (pending.cursor === null) return await claim.remove();
    const rest = pending.messages.slice(index + 1);
    if (!rest.length)
      return await claim.save(
        { grant, cursor: pending.cursor, floor: job.floor },
        Date.now() + pending.delay,
      );
    const next = { ...job, pending: { ...pending, messages: rest } };
    if (!(await claim.save(next))) return false;
  }
  return false;
}

/**
 * Share the database and key between the MCP endpoint and its scheduled worker.
 *
 * @param options - Event sources, subscriber identity, delivery policy and encrypted storage.
 * @returns {object} Server extensions, migration and a worker that counts claimed subscriptions.
 */
export function createWebhookJobs(options: WebhookJobsOptions) {
  const store = jobStore(options.database, options.key);
  const { extensions, sources } = registration(options, store);
  const lease = positive(options.leaseMs ?? 60_000, "leaseMs");
  const worker: Worker = {
    sources,
    send: guardedSender(options.webhook.sender),
    openai: options.webhook.profile === "openai",
    retry: positive(options.retryMs ?? 5000, "retryMs"),
    interval: positive(options.intervalMs, "intervalMs"),
  };
  return {
    extensions,
    migrate: store.migrate,
    async processDue({ limit, signal }: Run) {
      signal.throwIfAborted();
      const ids = await store.due(positive(limit, "limit"));
      let count = 0;
      const errors: Error[] = [];
      for (const id of ids) {
        signal.throwIfAborted();
        const claim = await store.claim(id, lease);
        if (!claim) continue;
        count++;
        try {
          if (claim.expired) {
            await claim.remove();
            continue;
          }
          const job = await claim.load();
          signal.throwIfAborted();
          await deliver({ ...claim, job }, worker, signal);
        } catch {
          signal.throwIfAborted();
          await claim.defer(Date.now() + worker.retry);
          errors.push(new Error("Webhook job failed"));
        }
      }
      signal.throwIfAborted();
      const { onError } = options.webhook;
      if (errors.length && !onError) throw new AggregateError(errors, "Webhook jobs failed");
      for (const error of errors) onError?.(error);
      return count;
    },
  };
}
