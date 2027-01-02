import {
  InMemoryWebhookSubscriptionStore,
  WEBHOOK_SUBSCRIPTION_ID_HEADER,
  type EventsOptions,
  type WebhookSender,
  type WebhookSendRequest,
  type WebhookSubscriptionRecord,
  type WebhookSubscriptionStore,
} from "@modelcontextprotocol/server/ext/events";

export interface EventWebhook {
  readonly profile?: "sdk" | "openai";
  readonly ttlMs: number;
  /** Use nodeWebhookSender() or pin public addresses and refuse redirects at the gateway. */
  readonly sender: WebhookSender;
  /** The store holds signing keys. Protect it like the callback itself. */
  readonly store?: Readonly<WebhookSubscriptionStore>;
  readonly retryDelaysMs?: readonly number[];
  readonly retryQueue?: EventsOptions["webhookRetryQueue"];
  readonly onError?: (error: Readonly<Error>) => void;
}

type Post = Readonly<WebhookSendRequest>;
export type Grant = {
  readonly url: string;
  readonly secret: string;
  readonly previousSecret?: Readonly<WebhookSubscriptionRecord["previousSecret"]>;
};

async function signature(secret: string, content: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.fromBase64(secret.slice(6)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(content));
  return `v1,${new Uint8Array(mac).toBase64()}`;
}

/**
 * ChatGPT checks the source event ID, not the SDK's per-message ID.
 *
 * @param post - Exact bytes and signing time from the SDK.
 * @param delivery - Source ID and current grant.
 * @returns {Promise<HeadersInit>} Headers signed with both keys during rotation.
 */
export async function eventHeaders(
  post: Post,
  delivery: { readonly id: string; readonly grant: Grant },
) {
  const { id, grant } = delivery;
  const timestamp = post.headers["webhook-timestamp"];
  const content = `${id}.${timestamp}.${post.body}`;
  const keys = [grant.secret];
  if (grant.previousSecret && grant.previousSecret.expiresAt > Date.now()) {
    keys.push(grant.previousSecret.secret);
  }
  const signatures = await Promise.all(keys.map((key) => signature(key, content)));
  return { ...post.headers, "webhook-id": id, "webhook-signature": signatures.join(" ") };
}

function openAiSender(
  send: WebhookSender,
  store: Readonly<Pick<WebhookSubscriptionStore, "get">>,
): WebhookSender {
  return async (post) => {
    const body = JSON.parse(post.body) as
      | { type: "verification" | "gap" | "terminated" }
      | { eventId: string };
    if ("type" in body) {
      if (body.type === "verification") return await send(post);
      return { status: 204, body: "" };
    }
    const id = body.eventId;
    const subscription = post.headers[WEBHOOK_SUBSCRIPTION_ID_HEADER];
    const grant = subscription && (await store.get(subscription));
    if (!grant || grant.url !== post.url || grant.expiresAt <= Date.now())
      return { status: 410, body: "" };
    const headers = await eventHeaders(post, { id, grant });
    post.signal.throwIfAborted();
    return await send({ ...post, headers });
  };
}

export function guardedSender(send: WebhookSender): WebhookSender {
  return async (post) => {
    try {
      const url = new URL(post.url);
      if (url.protocol !== "https:" || url.username || url.password || url.hash || post.trusted) {
        return { error: "connection_refused" };
      }
      return await send(post);
    } catch {
      return { error: "connection_refused" };
    }
  };
}

/**
 * A database exception can quote the entire subscription, including its secret.
 *
 * @param run - One store operation.
 * @returns {Promise<T>} Its result without exposing driver errors.
 */
async function stored<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch {
    throw new Error("Webhook subscription storage failed");
  }
}

function protectedStore(store: Readonly<WebhookSubscriptionStore>): WebhookSubscriptionStore {
  return {
    get: (id) => stored(() => store.get(id)),
    put: (record) => stored(() => store.put(record)),
    delete: (id) => stored(() => store.delete(id)),
    async *listByName(name) {
      try {
        yield* store.listByName(name);
      } catch {
        throw new Error("Webhook subscription storage failed");
      }
    },
  };
}

export function webhookOptions(
  webhook: EventWebhook | undefined,
  principal: EventsOptions["getPrincipal"],
): EventsOptions {
  if (webhook === undefined) return {};
  if (!principal) throw new TypeError("Webhook delivery requires getPrincipal");
  if (typeof webhook.sender !== "function")
    throw new TypeError("Webhook delivery requires a public HTTPS sender");
  const { profile = "sdk", sender } = webhook;
  const store = webhook.store
    ? protectedStore(webhook.store)
    : new InMemoryWebhookSubscriptionStore();
  if (profile !== "sdk" && profile !== "openai") throw new TypeError("Unknown webhook profile");
  return {
    async getPrincipal(ctx) {
      try {
        const id = await principal(ctx);
        return id?.trim() ? id : null;
      } catch {
        throw new Error("Unable to identify event subscriber");
      }
    },
    webhookTtlMs: webhook.ttlMs,
    webhookSender: guardedSender(profile === "openai" ? openAiSender(sender, store) : sender),
    webhookStore: store,
    webhookRetryDelaysMs: webhook.retryDelaysMs,
    webhookRetryQueue: webhook.retryQueue,
    onerror: () => webhook.onError?.(new Error("Event delivery failed")),
  };
}
