import {
  WEBHOOK_SUBSCRIPTION_ID_HEADER,
  type EventsOptions,
  type WebhookSendRequest,
  type WebhookSubscriptionStore,
  type WebhookRedelivery,
  type WebhookSender,
  type WebhookSendOutcome,
} from "@modelcontextprotocol/server/ext/events";

import type { EventPage, RegisteredEvent } from "../events.ts";
import type { EventCheckContext } from "./reads.ts";
import { eventHeaders, type Grant } from "./webhook.ts";

export interface DispatchJob extends Pick<EventCheckContext, "cursor" | "signal" | "maxEvents"> {
  readonly subscriptionId: string;
}

interface Delivery {
  readonly webhookStore?: Readonly<WebhookSubscriptionStore>;
  readonly webhookSender?: WebhookSender;
  readonly webhookRetryQueue?: EventsOptions["webhookRetryQueue"];
  readonly webhookRetryDelaysMs?: readonly number[];
  readonly openai: boolean;
}

async function retry(
  delivery: Delivery,
  message: Readonly<Omit<WebhookRedelivery, "delayMs" | "attempts">>,
) {
  const { webhookRetryQueue: queue, webhookRetryDelaysMs: delays = [5000] } = delivery;
  const [delayMs] = delays;
  if (!queue || !delayMs) throw new Error("Webhook delivery failed");
  try {
    await queue({ ...message, delayMs, attempts: 1 });
  } catch {
    throw new Error("Webhook retry queue failed");
  }
}

async function active(store: Readonly<WebhookSubscriptionStore>, id: string, createdAt?: number) {
  const grant = await store.get(id);
  if (!grant || grant.expiresAt <= Date.now()) return;
  return createdAt === undefined || grant.createdAt === createdAt ? grant : undefined;
}

function accepted(outcome: Readonly<WebhookSendOutcome>) {
  if (!("status" in outcome)) return false;
  if (outcome.status === 410 || outcome.status === 413) throw new Error("Webhook delivery refused");
  return outcome.status >= 200 && outcome.status < 300;
}

export function* messages(
  page: EventPage<unknown>,
  from: string,
  source: { readonly openai: boolean; readonly name: string },
) {
  const { openai, name } = source;
  for (const [index, event] of page.events.entries()) {
    if (openai && !/^[\x21-\x7E]+$/u.test(event.eventId)) {
      throw new Error("Webhook event IDs must be printable ASCII without spaces");
    }
    // Only the last event can advance past the whole page.
    const cursor = index === page.events.length - 1 ? page.cursor : from;
    const timestamp = event.timestamp ?? new Date().toISOString();
    const body = JSON.stringify({ ...event, name, timestamp, cursor });
    yield { body, webhookId: openai ? event.eventId : crypto.randomUUID(), gap: false };
  }
  if (page.truncated && !openai) {
    const body = JSON.stringify({ type: "gap", cursor: page.cursor });
    yield { body, webhookId: crypto.randomUUID(), gap: true };
  }
}

/**
 * A checkpoint belongs to the scheduler. Never return the next one after a failed hand-off.
 *
 * @param job - One subscription and its last committed position.
 * @param sources - The same checks the live server runs.
 * @param delivery - Store, sender and retry policy shared with the SDK.
 * @returns {Promise} The checked page or backoff, or nothing for an inactive grant.
 */
export async function dispatch(
  job: DispatchJob,
  sources: readonly RegisteredEvent[],
  delivery: Delivery,
) {
  const { webhookStore: store, webhookSender: send, openai } = delivery;
  if (!store || !send) throw new TypeError("Dispatch requires webhook delivery");
  const { subscriptionId, signal, maxEvents, cursor } = job;
  signal.throwIfAborted();
  const record = await active(store, subscriptionId);
  if (!record) return;
  const { name, principal, createdAt } = record;
  const source = sources.find((entry) => entry.name === name);
  if (!source) throw new Error("Unregistered webhook source");
  const page = await source.check(record.arguments, { principal, cursor, maxEvents, signal });
  if (!("events" in page) || cursor === null) return page;
  for (const message of messages(page, cursor, { openai, name })) {
    if (!(await deliver(message, store, send))) return;
  }
  return page;

  async function deliver(
    {
      body,
      webhookId,
      gap,
    }: { readonly body: string; readonly webhookId: string; readonly gap: boolean },
    grants: Readonly<WebhookSubscriptionStore>,
    sender: WebhookSender,
  ) {
    const grant = await active(grants, subscriptionId, createdAt);
    if (!grant) return false;
    if (!fitsWebhook(body)) throw new Error("Webhook body exceeds 256 KiB");
    const post = await preparePost({ body, webhookId }, { grant, signal, sign: !openai });
    signal.throwIfAborted();
    if (!accepted(await sender(post))) {
      signal.throwIfAborted();
      if (gap) throw new Error("Webhook gap delivery failed");
      await retry(delivery, { subscriptionId, createdAt, webhookId, body });
    }
    return true;
  }
}

const encoder = new TextEncoder();

export function fitsWebhook(body: string) {
  return body.length <= 262_144 && encoder.encode(body).length <= 262_144;
}

/**
 * @param message - The body and ID stay fixed through retries.
 * @param delivery - The live OpenAI sender handles its own signatures at egress.
 * @returns {Promise<WebhookSendRequest>} A POST with a fresh timestamp.
 */
export async function preparePost(
  message: { readonly body: string; readonly webhookId: string },
  delivery: {
    readonly grant: Grant & { readonly id: string };
    readonly signal: AbortSignal;
    readonly sign: boolean;
  },
) {
  const { body, webhookId } = message;
  const { grant, signal, sign } = delivery;
  const post: WebhookSendRequest = {
    url: grant.url,
    signal,
    trusted: false,
    body,
    headers: {
      "Content-Type": "application/json",
      "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
      [WEBHOOK_SUBSCRIPTION_ID_HEADER]: grant.id,
    },
  };
  if (sign) post.headers = await eventHeaders(post, { id: webhookId, grant });
  return post;
}
